/**
 * Serialize an xterm headless buffer into a self-contained ANSI snapshot.
 * Used as a fallback when a reconnecting client fell behind the raw replay
 * ring buffer: resetting the client terminal and replaying this snapshot
 * restores the visible screen (plus the server-side scrollback) deterministically.
 */

const RESET = '\x1b[0m';

function serializeInputModes(term) {
  const modes = term?.modes;
  if (!modes) return '';
  let data = '';
  for (const [name, code] of [
    ['applicationCursorKeysMode', 1], ['applicationKeypadMode', 66],
    ['bracketedPasteMode', 2004], ['originMode', 6],
    ['reverseWraparoundMode', 45], ['sendFocusMode', 1004],
  ]) {
    if (modes[name]) data += `\x1b[?${code}h`;
  }
  if (modes.insertMode) data += '\x1b[4h';
  if (modes.wraparoundMode === false) data += '\x1b[?7l';
  const mouseCode = { x10: 9, vt200: 1000, drag: 1002, any: 1003 }[modes.mouseTrackingMode];
  if (mouseCode) data += `\x1b[?${mouseCode}h`;
  return data;
}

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

export function serializeTerminalSnapshotWithInfo(
  term,
  { maxLines = 1000, maxChars = 256 * 1024, mainScreenOnly = false, endWithNewline = false } = {},
) {
  const buffer = term?.buffer?.active;
  if (!buffer) return { data: '', startLine: 0, lineCount: 0, omitted: false };
  const cols = Math.max(1, Math.trunc(Number(term.cols) || 80));
  const rows = Math.max(1, Math.trunc(Number(term.rows) || 24));
  const lineLimit = Math.max(1, Math.min(100000, Math.trunc(Number(maxLines) || 1000)));
  const charLimit = Math.max(256, Math.min(4 * 1024 * 1024, Math.trunc(Number(maxChars) || 256 * 1024)));
  const inputModes = serializeInputModes(term);

  const lineText = (y) => {
    const line = buffer.getLine(y);
    return line ? lineToAnsi(line, cols) : '';
  };
  // Find the last non-empty row first so large scrollbacks do not get fully
  // converted to ANSI only to be sliced back to the tail limits below.
  let lastLine = -1;
  let lastText = '';
  for (let y = buffer.length - 1; y >= 0; y -= 1) {
    const text = lineText(y);
    if (text !== '') {
      lastLine = y;
      lastText = text;
      break;
    }
  }
  if (lastLine < 0 && buffer.type !== 'alternate' && !inputModes && !buffer.cursorX && !buffer.cursorY) {
    return { data: '', startLine: 0, lineCount: 0, omitted: false };
  }
  // A scrolled viewport includes blank rows below the last output. Dropping
  // them moves the viewport and makes subsequent writes overwrite old text.
  const requiredLast = buffer.baseY > 0 ? buffer.baseY + rows - 1 : Number(buffer.cursorY) || 0;
  const preservedLast = Math.max(lastLine, Math.min(buffer.length - 1, requiredLast));
  if (preservedLast !== lastLine) {
    lastLine = preservedLast;
    lastText = lineText(lastLine);
  }

  const totalLines = lastLine + 1;
  let omitted = totalLines > lineLimit;
  const baseStart = omitted ? totalLines - lineLimit : 0;
  let used = 0;
  let startLine = lastLine + 1;
  const keptReversed = [];
  for (let y = lastLine; y >= baseStart; y -= 1) {
    const text = y === lastLine ? lastText : lineText(y);
    const cost = text.length + 2;
    if (keptReversed.length > 0 && used + cost > charLimit) {
      omitted = true;
      break;
    }
    used += cost;
    keptReversed.push(text);
    startLine = y;
  }
  const kept = keptReversed.reverse();
  const body = omitted ? ['\x1b[2m[AgentSplit] 较早内容已省略\x1b[0m', ...kept] : kept;

  const cursorX = Math.max(0, Math.min(cols - 1, Number(buffer.cursorX) || 0));
  const cursorY = Math.max(0, Math.min(rows - 1, Number(buffer.cursorY) || 0));
  const header =
    buffer.type === 'alternate' && !mainScreenOnly
      ? '\x1b[?1049h\x1b[2J\x1b[H'
      : '\x1b[2J\x1b[3J\x1b[H';
  let tail = endWithNewline ? '\r\n' : `\x1b[${cursorY + 1};${cursorX + 1}H`;
  if (!endWithNewline && Number(buffer.cursorX) >= cols) {
    // CUP clears pending wrap. Repaint the final character to recreate it,
    // including a wide glyph whose trailing cell has width zero. SGR does not
    // move the cursor, so styling can be reset after the repaint.
    const line = buffer.getLine(buffer.baseY + cursorY);
    let x = cols - 1;
    while (x > 0 && line?.getCell(x)?.getWidth() === 0) x -= 1;
    const cell = line?.getCell(x);
    if (cell) {
      const style = sgrForCell(cell);
      tail = `${term.modes?.insertMode ? '\x1b[4l' : ''}\x1b[${cursorY + 1};${x + 1}H` +
        `${style ? `\x1b[0;${style}m` : RESET}${cell.getChars() || ' '}${RESET}` +
        `${term.modes?.insertMode ? '\x1b[4h' : ''}`;
    }
  }
  return {
    data: `${header}${RESET}${body.join('\r\n')}${RESET}${inputModes}${tail}`,
    startLine,
    lineCount: kept.length,
    omitted,
  };
}

export function serializeTerminalSnapshot(term, options = {}) {
  return serializeTerminalSnapshotWithInfo(term, options).data;
}
