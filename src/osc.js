import { parseProgramStatus } from './program-status.js';

/**
 * Streaming parser for the handful of OSC sequences AgentSplit needs:
 *   0/1/2  window title
 *   7      current working directory (file:// URI)
 *   9;4    progress state (ConEmu / OSC 9;4)
 *   10/11  foreground/background colour queries (must be answered by the
 *          terminal emulator; xterm.js does not reply, so we do it server-side)
 *   52     clipboard write (base64 payload) and read query (?)
 *   7501   program status report / feature-detection query
 * Sequences may be split across arbitrary PTY chunks.
 */
const MAX_PENDING = 160 * 1024;
const MAX_CLIPBOARD_BASE64 = 96 * 1024;
const EMPTY_LIST = Object.freeze([]);
const EMPTY_EVENTS = Object.freeze({
  title: null,
  progress: null,
  cwd: null,
  colorQueries: EMPTY_LIST,
  clipboardWrites: EMPTY_LIST,
  clipboardReads: EMPTY_LIST,
  programStatuses: EMPTY_LIST,
  programStatusQueries: 0,
});

/**
 * Parse an OSC 7 payload (e.g. `file://host/home/user/project` or a raw
 * Windows path) into a local path string. The host component is ignored:
 * terminals report the local shell's directory, and parsing manually avoids
 * URL normalization breaking `#`, `?` or non-ASCII path characters.
 */
export function parseOsc7Cwd(payload) {
  let text = String(payload ?? '').trim();
  if (!text || text.length > 2048) return null;
  if (/^file:\/\//i.test(text)) {
    const rest = text.slice(7);
    if (/^[A-Za-z]:[\\/]/.test(rest)) {
      text = rest;
    } else {
      const slash = rest.indexOf('/');
      if (slash === -1) return null;
      text = rest.slice(slash);
    }
  } else if (!text.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(text)) {
    return null;
  }
  if (text.includes('%')) {
    try {
      text = decodeURIComponent(text);
    } catch {
      // Keep raw path when the shell emitted a literal percent sign.
    }
  }
  text = text.replace(/[\x00-\x1f\x7f]/g, '');
  if (!text) return null;
  if (/^\/[A-Za-z]:[\\/]/.test(text)) text = text.slice(1);
  if (text.length > 1024) return null;
  return text;
}

export class OscScanner {
  constructor() {
    this.pending = '';
    this.title = '';
    this.progress = '';
    this.cwd = '';
  }

  reset() {
    this.pending = '';
    this.title = '';
    this.progress = '';
    this.cwd = '';
  }

  /**
  * Feed a chunk of PTY output. Returns parsed events:
  * { title, progress, colorQueries, clipboardWrites, clipboardReads }
  */
  push(chunk) {
    const incoming = chunk == null ? '' : String(chunk);
    if (!incoming) return EMPTY_EVENTS;
    if (!this.pending && !incoming.includes('\x1b]')) {
      if (incoming.endsWith('\x1b')) this.pending = '\x1b';
      return EMPTY_EVENTS;
    }
    const result = {
      title: null,
      progress: null,
      cwd: null,
      colorQueries: [],
      clipboardWrites: [],
      clipboardReads: [],
      programStatuses: [],
      programStatusQueries: 0,
    };
    let buf = this.pending + incoming;
    this.pending = '';
    let cursor = 0;

    while (cursor < buf.length) {
      const start = buf.indexOf('\x1b]', cursor);
      if (start === -1) {
        // Keep a trailing ESC in case the next chunk starts with ']'.
        if (buf.endsWith('\x1b')) this.pending = '\x1b';
        break;
      }
      let end = -1;
      let termLen = 0;
      for (let i = start + 2; i < buf.length; i++) {
        const code = buf.charCodeAt(i);
        if (code === 0x07) {
          end = i;
          termLen = 1;
          break;
        }
        if (code === 0x1b && buf[i + 1] === '\\') {
          end = i;
          termLen = 2;
          break;
        }
      }
      if (end === -1) {
        const rest = buf.slice(start);
        this.pending = rest.length > MAX_PENDING ? '' : rest;
        break;
      }
      const payload = buf.slice(start + 2, end);
      this._handlePayload(payload, result);
      cursor = end + termLen;
    }
    return result;
  }

  _handlePayload(payload, result) {
    if (!payload) return;
    const semi = payload.indexOf(';');
    const command = semi === -1 ? payload : payload.slice(0, semi);
    const rest = semi === -1 ? '' : payload.slice(semi + 1);

    if (command === '0' || command === '1' || command === '2') {
      const title = this._sanitizeTitle(rest);
      this.title = title;
      result.title = title;
      return;
    }
    if (command === '7') {
      const cwd = parseOsc7Cwd(rest);
      if (cwd) {
        this.cwd = cwd;
        result.cwd = cwd;
      }
      return;
    }
    if (command === '9' && rest.startsWith('4;')) {
      // Keep e.g. "4;1;50" so herdr manifests' osc_progress rules match.
      const progress = `4;${rest.slice(2)}`;
      this.progress = progress;
      result.progress = progress;
      return;
    }
    if (command === '10' || command === '11') {
      // Colour query format: ESC ] 10 ; ? BEL  (or 11;?)
      const parts = rest.split(';');
      for (let i = 0; i < parts.length; i++) {
        if (parts[i] === '?') {
          const which = command === '10' ? 10 : 11;
          if (!result.colorQueries.includes(which)) result.colorQueries.push(which);
        }
      }
      return;
    }
    if (command === '52') {
      const parsed = this._parseClipboard(rest);
      if (parsed?.kind === 'write') result.clipboardWrites.push({ selection: 'c', text: parsed.text });
      else if (parsed?.kind === 'read') result.clipboardReads.push({ selection: 'c' });
      return;
    }
    if (command === '7501') {
      if (rest.trim() === '?') {
        result.programStatusQueries += 1;
        return;
      }
      const report = parseProgramStatus(rest);
      if (report) result.programStatuses.push(report);
    }
  }

  _parseClipboard(rest) {
    const sep = rest.indexOf(';');
    if (sep === -1) return null;
    const selection = rest.slice(0, sep).trim().toLowerCase();
    // Only the system clipboard selection is supported; primary/other
    // selections are ignored.
    if (selection && selection !== 'c') return null;
    const raw = rest.slice(sep + 1).replace(/\s+/g, '');
    if (raw === '?') return { kind: 'read' };
    if (!raw) return null;
    if (raw.length > MAX_CLIPBOARD_BASE64 || raw.length % 4 === 1) return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return null;
    const text = Buffer.from(raw, 'base64').toString('utf8');
    return { kind: 'write', text };
  }

  _sanitizeTitle(value) {
    // Strip C0/C1 control characters and cap the length.
    return String(value || '')
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
      .trim()
      .slice(0, 512);
  }
}

export const TERMINAL_COLOR_REPLIES = Object.freeze({
  10: '\x1b]10;rgb:e6e6/eded/f3f3\x07',
  11: '\x1b]11;rgb:0d0d/1111/1717\x07',
});
