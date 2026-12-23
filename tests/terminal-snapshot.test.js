import test from 'node:test';
import assert from 'node:assert/strict';
import headless from '@xterm/headless';
import { serializeTerminalSnapshot } from '../src/terminal-snapshot.js';

const { Terminal } = headless;

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

test('serializeTerminalSnapshot emits clear/home, styled lines and cursor position', async () => {
  const term = new Terminal({ cols: 24, rows: 5, scrollback: 10, allowProposedApi: true });
  try {
    await write(term, '\x1b[31mred\x1b[0m plain\r\n\x1b[1;44mbluebg\x1b[0m\r\nlast');
    const snapshot = serializeTerminalSnapshot(term);
    assert.ok(snapshot.startsWith('\x1b[2J\x1b[3J\x1b[H\x1b[0m'));
    assert.match(snapshot, /\x1b\[0;38;5;1mred\x1b\[0m plain/);
    assert.match(snapshot, /\x1b\[0;1;48;5;4mbluebg\x1b\[0m/);
    assert.match(snapshot, /last\x1b\[0m\x1b\[3;5H$/);
    assert.equal(snapshot.includes('\r\n\r\n'), false);
  } finally {
    term.dispose();
  }
});

test('serializeTerminalSnapshot respects maxLines/maxChars and trims trailing blanks', async () => {
  const term = new Terminal({ cols: 30, rows: 4, scrollback: 20, allowProposedApi: true });
  try {
    await write(term, 'line1\r\nline2\r\nline3\r\nline4\r\nline5');
    const full = serializeTerminalSnapshot(term);
    assert.match(full, /line1/);
    assert.match(full, /line5/);

    const limited = serializeTerminalSnapshot(term, { maxLines: 2 });
    assert.equal(limited.includes('line1'), false);
    assert.match(limited, /较早内容已省略/);
    assert.match(limited, /line4/);
    assert.match(limited, /line5/);
  } finally {
    term.dispose();
  }

  const wide = new Terminal({ cols: 200, rows: 3, scrollback: 30, allowProposedApi: true });
  try {
    const content = Array.from({ length: 12 }, (_, i) => `row-${i}-${'x'.repeat(80)}`).join('\r\n');
    await write(wide, content);
    const capped = serializeTerminalSnapshot(wide, { maxChars: 256 });
    assert.match(capped, /较早内容已省略/);
    assert.match(capped, /row-11-/);
    assert.equal(capped.includes('row-0-'), false);
  } finally {
    wide.dispose();
  }
});

test('serializeTerminalSnapshot returns an empty string for an empty terminal', () => {
  const term = new Terminal({ cols: 20, rows: 3, allowProposedApi: true });
  try {
    assert.equal(serializeTerminalSnapshot(term), '');
  } finally {
    term.dispose();
  }
});

test('serializeTerminalSnapshot switches to the alternate screen when the pane uses it', async () => {
  const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  try {
    await write(term, '\x1b[?1049hALT-SCREEN');
    const snapshot = serializeTerminalSnapshot(term);
    assert.ok(snapshot.startsWith('\x1b[?1049h\x1b[2J\x1b[H'));
    assert.match(snapshot, /ALT-SCREEN/);
    assert.equal(snapshot.includes('\x1b[3J'), false);
  } finally {
    term.dispose();
  }
});

test('serializeTerminalSnapshot preserves blank viewport rows and input modes for reconnects', async () => {
  const term = new Terminal({ cols: 30, rows: 4, scrollback: 30, allowProposedApi: true });
  const replay = new Terminal({ cols: 30, rows: 4, scrollback: 30, allowProposedApi: true });
  const write = (target, data) => new Promise((resolve) => target.write(data, resolve));
  try {
    await write(term, Array.from({ length: 8 }, (_, i) => `line-${i}`).join('\r\n') + '\r\n');
    await write(term, '\x1b[?2004h\x1b[?1h\x1b[?66h\x1b[?1004h\x1b[?1002h');
    await write(replay, serializeTerminalSnapshot(term));
    assert.equal(replay.modes.bracketedPasteMode, true);
    assert.equal(replay.modes.applicationCursorKeysMode, true);
    assert.equal(replay.modes.applicationKeypadMode, true);
    assert.equal(replay.modes.sendFocusMode, true);
    assert.equal(replay.modes.mouseTrackingMode, 'drag');
    await write(term, 'NEXT');
    await write(replay, 'NEXT');
    assert.equal(term.buffer.active.getLine(term.buffer.active.baseY + term.buffer.active.cursorY).translateToString(true), 'NEXT');
    assert.equal(replay.buffer.active.getLine(replay.buffer.active.baseY + replay.buffer.active.cursorY).translateToString(true), 'NEXT');
  } finally { term.dispose(); replay.dispose(); }
});

test('an empty alternate screen snapshot preserves the screen and paste mode', async () => {
  const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  const replay = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  try {
    await write(term, '\x1b[?1049h');
    await write(replay, serializeTerminalSnapshot(term));
    assert.equal(replay.buffer.active.type, 'alternate');
    await write(term, '\x1b[?2004h');
    await write(replay, serializeTerminalSnapshot(term));
    assert.equal(replay.modes.bracketedPasteMode, true);
    await write(term, 'NEXT'); await write(replay, 'NEXT');
    assert.equal(replay.buffer.active.getLine(0).translateToString(true), term.buffer.active.getLine(0).translateToString(true));
  } finally { term.dispose(); replay.dispose(); }
});
