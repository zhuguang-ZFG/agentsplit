/**
 * Streaming splitter for OSC 133 / 633 shell-integration command marks.
 * It yields ordered `write` and `mark` operations so the headless terminal
 * mirror can register markers at the exact buffer line where the sequence
 * occurred, even when sequences are split across PTY chunks.
 */

const MAX_PENDING_CHARS = 4096;
const PREFIXES = ['133;', '633;'];

export function parseCommandMarkPayload(payload) {
  const text = String(payload || '');
  const semi = text.indexOf(';');
  if (semi === -1) return null;
  const ident = text.slice(0, semi);
  if (ident !== '133' && ident !== '633') return null;
  const rest = text.slice(semi + 1);
  const parts = rest.split(';');
  const kind = String(parts[0] || '').trim().toUpperCase();
  if (kind !== 'A' && kind !== 'B' && kind !== 'C' && kind !== 'D') return null;
  if (kind === 'D') {
    const codeText = String(parts[1] ?? '').trim();
    let exitCode = null;
    // Reject overflowing or precision-losing codes instead of turning them
    // into Infinity or silently rounding. Signed 32-bit covers POSIX and
    // Windows exit statuses while remaining a safe integer.
    if (/^-?\d{1,10}$/.test(codeText)) {
      const parsed = Number(codeText);
      if (Number.isSafeInteger(parsed) && parsed >= -2147483648 && parsed <= 2147483647) exitCode = parsed;
    }
    return { kind, exitCode };
  }
  return { kind };
}

export class CommandMarkScanner {
  constructor() {
    this.pending = '';
  }

  reset() {
    this.pending = '';
  }

  flush() {
    if (!this.pending) return [];
    const data = this.pending;
    this.pending = '';
    return [{ type: 'write', data }];
  }

  push(chunk) {
    const ops = [];
    const incoming = chunk == null ? '' : String(chunk);
    if (!incoming) return ops;
    if (!this.pending && !incoming.includes('\x1b]')) {
      if (incoming.endsWith('\x1b')) {
        if (incoming.length > 1) ops.push({ type: 'write', data: incoming.slice(0, -1) });
        this.pending = '\x1b';
      } else {
        ops.push({ type: 'write', data: incoming });
      }
      return ops;
    }
    const buf = this.pending + incoming;
    this.pending = '';
    let textStart = 0;
    let cursor = 0;

    while (cursor < buf.length) {
      const start = buf.indexOf('\x1b]', cursor);
      if (start === -1) break;
      const after = start + 2;
      const available = buf.slice(after, after + 4);
      const isCandidate = PREFIXES.some((prefix) =>
        available.length < prefix.length ? prefix.startsWith(available) : available.startsWith(prefix),
      );
      if (!isCandidate) {
        cursor = after;
        continue;
      }
      if (available.length < 4) {
        if (start > textStart) ops.push({ type: 'write', data: buf.slice(textStart, start) });
        const rest = buf.slice(start);
        if (rest.length > MAX_PENDING_CHARS) ops.push({ type: 'write', data: rest });
        else this.pending = rest;
        return ops;
      }
      let end = -1;
      let termLen = 0;
      for (let i = after + 4; i < buf.length; i += 1) {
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
        if (start > textStart) ops.push({ type: 'write', data: buf.slice(textStart, start) });
        const rest = buf.slice(start);
        if (rest.length > MAX_PENDING_CHARS) ops.push({ type: 'write', data: rest });
        else this.pending = rest;
        return ops;
      }
      if (start > textStart) ops.push({ type: 'write', data: buf.slice(textStart, start) });
      const mark = parseCommandMarkPayload(buf.slice(after, end));
      if (mark) ops.push({ type: 'mark', mark });
      textStart = end + termLen;
      cursor = textStart;
    }
    if (textStart < buf.length) {
      if (buf.endsWith('\x1b') && textStart < buf.length - 1) {
        ops.push({ type: 'write', data: buf.slice(textStart, buf.length - 1) });
        this.pending = '\x1b';
      } else if (buf.endsWith('\x1b') && textStart === buf.length - 1) {
        this.pending = '\x1b';
      } else {
        ops.push({ type: 'write', data: buf.slice(textStart) });
      }
    }
    return ops;
  }
}
