import { xtermPaletteColor } from './terminal-export.js';

export function collectPaneBufferLines(view) {
  const buffer = view?.term?.buffer?.active;
  if (!buffer) return [];
  const lines = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    lines.push({ number: i + 1, text: line.translateToString(true) });
  }
  while (lines.length && !lines[lines.length - 1].text.trim()) lines.pop();
  return lines;
}

export function snapshotPaneText(view) {
  const buffer = view?.term?.buffer?.active;
  if (!buffer) return '';
  const lines = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    lines.push(line ? line.translateToString(true) : '');
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

export function snapshotVisiblePaneText(view) {
  const term = view?.term;
  const buffer = term?.buffer?.active;
  if (!term || !buffer) return '';
  const rows = Math.max(1, Number(term.rows) || 24);
  const viewportY = Math.max(0, Number(buffer.viewportY) || 0);
  const end = Math.min(viewportY + rows, buffer.length);
  const lines = [];
  for (let i = viewportY; i < end; i++) {
    const line = buffer.getLine(i);
    lines.push(line ? line.translateToString(true) : '');
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

const recordingViews = new Set();
let recordingTimer = null;

function stopRecordingView(view) {
  if (!view) return;
  recordingViews.delete(view);
  clearTimeout(view.recordInitTimer);
  view.recordInitTimer = null;
  view.recordTimer = null;
  if (!recordingViews.size && recordingTimer) {
    clearInterval(recordingTimer);
    recordingTimer = null;
  }
}

/** Stop the shared recording timer membership for one pane view. */
export function stopPaneRecording(view) {
  stopRecordingView(view);
}

function tickRecordingViews() {
  if (typeof document !== 'undefined' && document.hidden) return;
  for (const view of Array.from(recordingViews)) {
    if (!view || view.disposed || !view.term || view.recordLimited) {
      stopRecordingView(view);
      continue;
    }
    if (!view.recordDirty) continue;
    capturePaneFrame(view);
  }
}

export function capturePaneFrame(view) {
  if (!view?.term || view.disposed || view.recordLimited) return false;
  const text = snapshotVisiblePaneText(view);
  if (!view.recordFrames.length) {
    view.recordStart = Date.now();
    view.recordFrames.push({ t: 0, text });
    view.recordLastText = text;
    view.recordChars = text.length;
    view.recordDirty = false;
    return true;
  }
  if (text === view.recordLastText) {
    view.recordDirty = false;
    return false;
  }
  if (view.recordFrames.length >= 300 || view.recordChars + text.length > 2 * 1024 * 1024) {
    view.recordLimited = true;
    view.recordDirty = false;
    stopRecordingView(view);
    return false;
  }
  view.recordFrames.push({ t: Math.max(0, Date.now() - view.recordStart), text });
  view.recordLastText = text;
  view.recordChars += text.length;
  view.recordDirty = false;
  return true;
}

export function startPaneRecording(view) {
  if (!view || recordingViews.has(view)) return;
  recordingViews.add(view);
  view.recordStart = Date.now();
  view.recordInitTimer = setTimeout(() => {
    view.recordInitTimer = null;
    if (!view.disposed && view.term) capturePaneFrame(view);
  }, 250);
  if (!recordingTimer) {
    recordingTimer = setInterval(tickRecordingViews, 1000);
    if (typeof recordingTimer?.unref === 'function') recordingTimer.unref();
  }
}

export function collectPaneStyledLines(view) {
  const buffer = view?.term?.buffer?.active;
  if (!buffer) return [];
  const lines = [];
  try {
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (!line) continue;
      const runs = [];
      let current = null;
      let currentKey = '';
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell) break;
        if (cell.getWidth() === 0) continue;
        const fg = cell.isFgRGB()
          ? `#${Number(cell.getFgColor()).toString(16).padStart(6, '0')}`
          : cell.isFgPalette()
            ? xtermPaletteColor(cell.getFgColor())
            : null;
        const bg = cell.isBgRGB()
          ? `#${Number(cell.getBgColor()).toString(16).padStart(6, '0')}`
          : cell.isBgPalette()
            ? xtermPaletteColor(cell.getBgColor())
            : null;
        const style = {
          fg,
          bg,
          bold: Boolean(cell.isBold()),
          italic: Boolean(cell.isItalic()),
          underline: Boolean(cell.isUnderline()),
          dim: Boolean(cell.isDim()),
          inverse: Boolean(cell.isInverse()),
        };
        const key = `${fg}|${bg}|${style.bold ? 1 : 0}${style.italic ? 1 : 0}${style.underline ? 1 : 0}${style.dim ? 1 : 0}${style.inverse ? 1 : 0}`;
        const chars = cell.getChars() || ' ';
        if (current && key === currentKey) {
          current.text += chars;
        } else {
          current = { text: chars, ...style };
          currentKey = key;
          runs.push(current);
        }
      }
      while (runs.length && !runs[runs.length - 1].bg && !runs[runs.length - 1].text.trim()) runs.pop();
      if (runs.length && !runs[runs.length - 1].bg) {
        runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/\s+$/, '');
      }
      const text = runs.map((run) => run.text).join('');
      lines.push({
        number: i + 1,
        text,
        runs: runs.map(({ text: runText, ...style }) => ({ text: runText, ...style })),
      });
    }
  } catch {
    return collectPaneBufferLines(view);
  }
  while (lines.length && !lines[lines.length - 1].text.trim()) lines.pop();
  return lines;
}
