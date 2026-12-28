import fsp from 'node:fs/promises';
import path from 'node:path';

export const AUDIT_FILE = 'audit.jsonl';
export const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
export const AUDIT_MAX_ROTATIONS = 3;
export const AUDIT_DEFAULT_LIMIT = 200;
export const AUDIT_MAX_LIMIT = 1000;
const AUDIT_READ_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_ROUTE_CHARS = 500;
const MAX_SUMMARY_CHARS = 400;
const MAX_PROJECT_CHARS = 1024;
const AUDIT_ACTORS = new Set(['ui', 'mcp', 'read', 'system']);

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const SECRET_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs]|AKIA|AIza)[A-Za-z0-9_-]{8,}\b/g, '[redacted]'],
  [/([?&](?:token|key|api[_-]?key|apikey|secret|password|sig|signature)=)[^&\s#]+/gi, '$1[redacted]'],
  [/\b(token|secret|password|api[_-]?key|apikey)\s*[:=]\s*["']?[^\s"',;]+/gi, '$1=[redacted]'],
];

const writeQueues = new Map();

/** Strip control characters and common secret shapes from a short audit string. */
export function sanitizeAuditText(value, max = 300) {
  let text = String(value ?? '').replace(CONTROL_RE, ' ').trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.slice(0, Math.max(1, max));
}

function sanitizeProject(value) {
  const text = String(value ?? '').replace(CONTROL_RE, '').trim();
  return text ? text.slice(0, MAX_PROJECT_CHARS) : undefined;
}

function comparablePath(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const resolved = path.resolve(text);
    return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
  } catch {
    return process.platform === 'win32' ? text.toLowerCase() : text;
  }
}

export function auditFilePath(configDir) {
  return path.join(path.resolve(String(configDir)), AUDIT_FILE);
}

/** Wait for writes already queued for this configuration directory. */
export async function flushAudit(configDir) {
  if (configDir) await writeQueues.get(auditFilePath(configDir));
}

/** Build one normalized audit record; never includes request/response bodies. */
export function normalizeAuditEntry(entry = {}) {
  const nowMs = Number.isFinite(Number(entry.ms)) && Number(entry.ms) > 0 ? Math.trunc(Number(entry.ms)) : Date.now();
  const status = Number.isInteger(entry.status) ? entry.status : null;
  const method = sanitizeAuditText(entry.method || 'GET', 16).toUpperCase() || 'GET';
  const route = sanitizeAuditText(entry.route || '', MAX_ROUTE_CHARS);
  const actorRaw = String(entry.actor || 'ui').toLowerCase();
  const result = ['ok', 'denied', 'error', 'unknown'].includes(entry.result)
    ? entry.result
    : status === null ? 'unknown' : status >= 200 && status < 400 ? 'ok' : status >= 500 ? 'error' : 'denied';
  const record = {
    ts: new Date(nowMs).toISOString(),
    ms: nowMs,
    actor: AUDIT_ACTORS.has(actorRaw) ? actorRaw : 'ui',
    method,
    route,
    status,
    result,
  };
  const durationMs = Number(entry.durationMs);
  if (Number.isFinite(durationMs) && durationMs >= 0) record.durationMs = Math.round(durationMs);
  const reqId = sanitizeAuditText(entry.reqId || '', 64);
  if (reqId) record.reqId = reqId;
  const project = sanitizeProject(entry.project);
  if (project) record.project = project;
  const target = sanitizeAuditText(entry.target || '', 200);
  if (target) record.target = target;
  const summary = sanitizeAuditText(entry.summary || '', MAX_SUMMARY_CHARS);
  if (summary) record.summary = summary;
  return record;
}

async function rotateIfNeeded(file, maxBytes) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return;
  }
  if (!stat.isFile() || stat.size < maxBytes) return;
  for (let index = AUDIT_MAX_ROTATIONS - 1; index >= 1; index -= 1) {
    try {
      await fsp.rename(`${file}.${index}`, `${file}.${index + 1}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  await fsp.rename(file, `${file}.1`);
}

/**
 * Append one audit record (best-effort: never throws into callers). Writes are
 * serialized per file and rotate at AUDIT_MAX_BYTES keeping 3 older files.
 */
export async function appendAudit(configDir, entry, { maxBytes = AUDIT_MAX_BYTES } = {}) {
  if (!configDir) return null;
  const file = auditFilePath(configDir);
  const record = normalizeAuditEntry(entry);
  const threshold = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : AUDIT_MAX_BYTES;
  const previous = writeQueues.get(file) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await rotateIfNeeded(file, threshold);
    await fsp.appendFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  });
  const settled = task.catch(() => {});
  writeQueues.set(file, settled);
  settled.then(() => {
    if (writeQueues.get(file) === settled) writeQueues.delete(file);
  });
  try {
    await task;
    return record;
  } catch {
    return null;
  }
}

function parseSinceMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.trunc(numeric);
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Read audit entries newest-first with optional filters. Reads only the tail
 * of the current audit.jsonl and silently skips malformed lines.
 */
export async function readAuditLog(configDir, { since, project, actor, limit = AUDIT_DEFAULT_LIMIT } = {}) {
  if (!configDir) return [];
  const file = auditFilePath(configDir);
  let text = '';
  try {
    const handle = await fsp.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size <= 0) return [];
      const length = Math.min(stat.size, AUDIT_READ_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
      text = buffer.subarray(0, bytesRead).toString('utf8');
      if (stat.size > length) {
        const newline = text.indexOf('\n');
        text = newline >= 0 ? text.slice(newline + 1) : '';
      }
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  const sinceMs = parseSinceMs(since);
  const projectKey = project ? comparablePath(project) : '';
  const actorFilter = typeof actor === 'string' && actor.trim() ? actor.trim().toLowerCase() : '';
  const cleaned = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const entry = normalizeAuditEntry(parsed);
    if (sinceMs !== null && entry.ms < sinceMs) continue;
    if (actorFilter && entry.actor !== actorFilter) continue;
    if (projectKey && comparablePath(entry.project) !== projectKey) continue;
    cleaned.push(entry);
  }
  const cap = Math.max(1, Math.min(AUDIT_MAX_LIMIT, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : AUDIT_DEFAULT_LIMIT));
  return cleaned.slice(-cap).reverse();
}
