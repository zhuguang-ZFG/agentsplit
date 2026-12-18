/**
 * Serialize an xterm headless buffer into a self-contained ANSI snapshot.
 * Used as a fallback when a reconnecting client fell behind the raw replay
 * ring buffer: resetting the client terminal and replaying this snapshot
 * restores the visible screen (plus the server-side scrollback) deterministically.
 */

const RESET = '\x1b[0m';

function colorCode(cell) {
  if (cell.isFgRGB()) {
    const n = Number(cell.getFgColor()) >>> 0;
    return `38;2;${(n >> 16) & 0xff};${(n >> 8) & 0xff};${n & 0xff}`;
  }
  if (cell.isFgPalette()) {
    const n = Math.max(0, Math.min(255, Number(cell.getFgColor()) || 0));
    return `38;5;${n}`;
  }
  return '';
}

function backgroundColorCode(cell) {
  if (cell.isBgRGB()) {
    const n = Number(cell.getBgColor()) >>> 0;
    return `48;2;${(n >> 16) & 0xff};${(n >> 8) & 0xff};${n & 0xff}`;
  }
  if (cell.isBgPalette()) {
    const n = Math.max(0, Math.min(255, Number(cell.getBgColor()) || 0));
    return `48;5;${n}`;
  }
  return '';
}

function sgrForCell(cell) {
  const parts = [];
  if (cell.isBold()) parts.push('1');
  if (cell.isDim()) parts.push('2');
  if (cell.isItalic()) parts.push('3');
  if (cell.isUnderline()) parts.push('4');
  if (cell.isBlink()) parts.push('5');
  if (cell.isInverse()) parts.push('7');
  if (cell.isInvisible()) parts.push('8');
  const fg = colorCode(cell);
  if (fg) parts.push(fg);
  const bg = backgroundColorCode(cell);
  if (bg) parts.push(bg);
  return parts.join(';');
}

function lineToAnsi(line, cols) {
  const cells = [];
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    if (cell.getWidth() === 0) continue;
    cells.push({
      chars: cell.getChars() || ' ',
      style: sgrForCell(cell),
      hasBg: Boolean(cell.isBgRGB() || cell.isBgPalette()),
    });
  }
  let end = cells.length - 1;
  while (end >= 0 && !cells[end].hasBg && !cells[end].chars.trim()) end -= 1;
  if (end < 0) return '';
  let out = '';
  let active = '';
  for (let i = 0; i <= end; i++) {
    const cell = cells[i];
    if (cell.style !== active) {
      out += cell.style ? `\x1b[0;${cell.style}m` : RESET;
      active = cell.style;
    }
    out += cell.chars;
  }
  if (active) out += RESET;
  return out;
}

export function serializeTerminalSnapshotWithInfo(term, { maxLines = 1000, maxChars = 256 * 1024 } = {}) {
  const buffer = term?.buffer?.active;
  if (!buffer) return { data: '', startLine: 0, lineCount: 0, omitted: false };
  const cols = Math.max(1, Math.trunc(Number(term.cols) || 80));
  const rows = Math.max(1, Math.trunc(Number(term.rows) || 24));
  const lineLimit = Math.max(1, Math.min(100000, Math.trunc(Number(maxLines) || 1000)));
  const charLimit = Math.max(256, Math.min(4 * 1024 * 1024, Math.trunc(Number(maxChars) || 256 * 1024)));

  const lines = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    lines.push(line ? lineToAnsi(line, cols) : '');
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return { data: '', startLine: 0, lineCount: 0, omitted: false };

  let omitted = false;
  let baseStart = 0;
  if (lines.length > lineLimit) {
    baseStart = lines.length - lineLimit;
    lines.splice(0, baseStart);
    omitted = true;
  }
  let used = 0;
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + 2;
    if (start < lines.length && used + cost > charLimit) {
      omitted = true;
      break;
    }
    used += cost;
    start = i;
  }
  const kept = lines.slice(start);
  const body = omitted ? ['\x1b[2m[AgentSplit] 较早内容已省略\x1b[0m', ...kept] : kept;

  const cursorX = Math.max(0, Math.min(cols - 1, Number(buffer.cursorX) || 0));
  const cursorY = Math.max(0, Math.min(rows - 1, Number(buffer.cursorY) || 0));
  const header =
    buffer.type === 'alternate' ? '\x1b[?1049h\x1b[2J\x1b[H' : '\x1b[2J\x1b[3J\x1b[H';
  return {
    data: `${header}${RESET}${body.join('\r\n')}${RESET}\x1b[${cursorY + 1};${cursorX + 1}H`,
    startLine: baseStart + start,
    lineCount: kept.length,
    omitted,
  };
}

export function serializeTerminalSnapshot(term, options = {}) {
  return serializeTerminalSnapshotWithInfo(term, options).data;
}
