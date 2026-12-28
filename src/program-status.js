/**
 * OSC 7501 Program Status Protocol: a program reports what it is doing over
 * its own PTY (idle / working / done / blocked / error / clear) plus optional
 * app, kind, progress, title and message fields.
 *
 * AgentSplit consumes root-record reports (empty/absent id) and child
 * sub-records (a valid `id`), keeping child state separate from the root
 * record, and answers feature-detection queries so reporting programs know the
 * terminal understands the protocol.
 */
const MAX_SEQUENCE_BYTES = 4096;
const OSC_PREFIX = '\x1b]7501;';
const ST = '\x1b\\';
const MAX_PAYLOAD_BYTES = MAX_SEQUENCE_BYTES - Buffer.byteLength(OSC_PREFIX) - Buffer.byteLength(ST);
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/;
const KEY_RE = /^[a-z]+$/;
const APP_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const PROGRESS_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const BIDI_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const STATES = new Set(['idle', 'working', 'done', 'blocked', 'error']);
const VALID_STATES = new Set([...STATES, 'clear']);
const VALID_KINDS = new Set(['permission', 'question', 'auth']);
const EMPTY_PADDING_RE = /^[A-Za-z0-9+/]*={0,2}$/;
export const PROGRAM_STATUS_CHILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

export const PROGRAM_STATUS_QUERY_REPLY =
  '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';

function decodeBase64Text(raw, maxEncodedBytes, maxDecodedBytes) {
  if (typeof raw !== 'string' || raw.length > maxEncodedBytes) return null;
  if (!raw) return '';
  if (!EMPTY_PADDING_RE.test(raw) || raw.length % 4 === 1) return null;
  let bytes;
  try {
    bytes = Buffer.from(raw, 'base64');
  } catch {
    return null;
  }
  if (!bytes || bytes.length > maxDecodedBytes) return null;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (CONTROL_RE.test(text)) return null;
  // Disarm invisible direction/format controls before showing text outside
  // the terminal grid.
  return text.replace(BIDI_RE, '').trim();
}

/**
 * Parse an OSC 7501 report payload (the part after `ESC ] 7501;` and before
 * BEL/ST). Returns:
 *   { type: 'clear' }
 *   { type: 'clear', id }                       (child clear)
 *   { type: 'report', state, app, kind, progress, title, message }
 *   { type: 'report', id, state, app, kind, progress, title, message }
 * or null when the report must be ignored per the protocol limits/grammar.
 * Root reports never carry an `id` property.
 */
export function parseProgramStatus(payload) {
  if (typeof payload !== 'string' || !payload) return null;
  if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) return null;
  if (CONTROL_RE.test(payload)) return null;

  let id = null;
  const fields = new Map();
  for (const part of payload.split(':')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!key) continue;
    if (key.length > 16) return null;
    if (!KEY_RE.test(key)) continue;
    // An empty id is the root record; a non-empty id must satisfy the child
    // grammar before any other field is trusted. Rejecting the whole payload
    // keeps malformed ids from silently becoming root reports.
    if (key === 'id') {
      if (!value) {
        id = null;
        continue;
      }
      if (!PROGRAM_STATUS_CHILD_ID_RE.test(value)) return null;
      id = value;
      continue;
    }
    if (!VALUE_RE.test(value)) continue;
    fields.set(key, value);
  }

  const state = fields.get('state');
  if (!state || !VALID_STATES.has(state)) return null;
  if (state === 'clear') return id ? { type: 'clear', id } : { type: 'clear' };

  let app = null;
  const rawApp = fields.get('app');
  if (rawApp && APP_RE.test(rawApp)) app = rawApp.toLowerCase();

  let kind = null;
  if (state === 'blocked') {
    const rawKind = fields.get('kind');
    if (rawKind && VALID_KINDS.has(rawKind)) kind = rawKind;
  }

  let progress = null;
  if (state === 'working' || state === 'blocked') {
    const rawProgress = fields.get('progress');
    if (rawProgress && PROGRESS_RE.test(rawProgress)) {
      const numeric = Number(rawProgress);
      if (numeric >= 0 && numeric <= 100) progress = numeric;
    }
  }

  let title = null;
  if (fields.has('title')) {
    title = decodeBase64Text(fields.get('title'), 256, 192);
    if (title === null) return null;
  }
  let message = null;
  if (fields.has('msg')) {
    message = decodeBase64Text(fields.get('msg'), 2732, 2048);
    if (message === null) return null;
  }

  // Optional advisory data only. Never use a report to grant access, send
  // input, or open a path. Invalid hints leave the core report intact.
  const hints = {};
  for (const key of ['context', 'quota']) {
    const value = fields.get(key);
    if (value && PROGRESS_RE.test(value) && Number(value) <= 100) hints[key] = Number(value);
  }
  const file = decodeBase64Text(fields.get('file'), 684, 512)?.replaceAll('\\', '/');
  if (file && !file.includes(':') && file.split('/').every((part) => part && part !== '.' && part !== '..')) hints.file = file;
  const report = {
    ...(!id && Object.keys(hints).length ? { hints } : {}),
    type: 'report',
    state,
    app,
    kind,
    progress,
    title: title || null,
    message: message || null,
  };
  return id ? { type: 'report', id, ...report } : report;
}

export const PROGRAM_STATUS_STATES = Object.freeze(Array.from(STATES));

// Only recognize explicit UI lines. Re-evaluating an unchanged screen must
// never renew a hint, nor should editing a file renew an old quota reading.
export function screenHints(screen, previous, now = Date.now()) {
  const found = {};
  for (const row of screen.split('\n').slice(-32)) {
    const line = row.trim().replace(/^[│•●⏺]\s*/, '').replace(/\s*│$/, '');
    const quota = /^(?:quota remaining|remaining quota|剩余额度)\s*[:：]?\s*(\d{1,3})%$/i.exec(line)
      || /^(?:5h|weekly) limit:\s*(?:\[[^\]]{1,40}\]\s*)?(\d{1,3})% left(?: \(resets [^)]*\))?$/i.exec(line);
    if (quota && Number(quota[1]) <= 100) found.quota = Math.min(found.quota ?? 100, Number(quota[1]));
    const edit = /^(?:(?:Editing|Edited|正在编辑)\s+([^\s()]+)(?: \(\+\d+ -\d+\))?|(?:Update|Write|Edit)\(([^()]+)\))$/i.exec(line);
    const file = (edit?.[1] || edit?.[2])?.replaceAll('\\', '/').replace(/^\.\//, '');
    if (file && file.length <= 512 && /^[\p{L}\p{N}_./@ -]+$/u.test(file) &&
        file.split('/').every((p) => p.trim() && p !== '.' && p !== '..')) found.file = file;
  }
  const result = {};
  for (const [key, value] of Object.entries(found)) {
    result[key] = previous?.[key]?.value === value ? previous[key] : { value, updatedAt: now };
  }
  return Object.keys(result).length ? result : null;
}

export function programStatusMeta(status) {
  if (!status) return null;
  return {
    state: status.rawState,
    app: status.app || null,
    kind: status.kind || null,
    progress: status.progress,
    title: status.title || null,
    message: status.message || null,
    updatedAt: status.receivedAt || 0,
    ...(status.hints ? { hints: { ...status.hints } } : {}),
  };
}
