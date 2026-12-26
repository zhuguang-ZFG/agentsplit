import test from 'node:test';
import assert from 'node:assert/strict';
import headless from '@xterm/headless';
import { PaneManager } from '../src/pane-manager.js';
import { loadRuntime } from '../src/config.js';

const { Terminal: HeadlessTerminal } = headless;

test('getReplay resets to the retained buffer when missed chunks were dropped', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    manager.panes.set('p1', {
      seq: 5,
      replay: [
        { seq: 3, data: 'c' },
        { seq: 4, data: 'd' },
        { seq: 5, data: 'e' },
      ],
    });

    // Client last saw seq 1; chunks 2 fell out of the ring buffer.
    assert.deepEqual(manager.getReplay('p1', 1), {
      data: 'cde',
      seq: 5,
      reset: true,
      truncated: true,
    });
    // Client only missed chunks still present: incremental append is safe.
    assert.deepEqual(manager.getReplay('p1', 3), {
      data: 'de',
      seq: 5,
      reset: false,
      truncated: false,
    });
    assert.deepEqual(manager.getReplay('p1', 5), {
      data: '',
      seq: 5,
      reset: false,
      truncated: false,
    });
    // A fresh attach with dropped chunks must be marked truncated (and use a
    // snapshot when the headless mirror is available).
    assert.deepEqual(manager.getReplay('p1'), {
      data: 'cde',
      seq: 5,
      reset: true,
      truncated: true,
    });
    assert.deepEqual(manager.getReplay('p1', -1), {
      data: 'cde',
      seq: 5,
      reset: true,
      truncated: true,
    });
    assert.equal(manager.getReplay('missing', 1), null);

    // A complete replay ring from the first chunk still resets without being
    // marked truncated.
    manager.panes.set('fresh', {
      seq: 2,
      restartSeq: null,
      replay: [
        { seq: 1, data: 'a' },
        { seq: 2, data: 'b' },
      ],
    });
    assert.deepEqual(manager.getReplay('fresh'), {
      data: 'ab',
      seq: 2,
      reset: true,
      truncated: false,
    });
    // A restart boundary changes the expected baseline for a fresh replay.
    manager.panes.set('restarted', {
      seq: 12,
      restartSeq: 10,
      replay: [
        { seq: 11, data: 'new1' },
        { seq: 12, data: 'new2' },
      ],
    });
    assert.deepEqual(manager.getReplay('restarted'), {
      data: 'new1new2',
      seq: 12,
      reset: true,
      truncated: false,
    });
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('getReplay resets clients whose seq is ahead of a restored-history stream', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    // Restored history starts at seq 1; a client reconnecting with a stale seq
    // from before the restore must receive the restored output with reset:true.
    manager.panes.set('restored', {
      seq: 1,
      restartSeq: null,
      replay: [{ seq: 1, data: 'restored output' }],
    });
    assert.deepEqual(manager.getReplay('restored', 120), {
      data: 'restored output',
      seq: 1,
      reset: true,
      truncated: false,
    });
    // A trimmed ring (first retained chunk after seq 1) uses the reset snapshot path.
    manager.panes.set('trimmed', {
      seq: 5,
      restartSeq: null,
      replay: [
        { seq: 3, data: 'c' },
        { seq: 5, data: 'e' },
      ],
    });
    assert.deepEqual(manager.getReplay('trimmed', 9), {
      data: 'ce',
      seq: 5,
      reset: true,
      truncated: true,
    });
    // A pane with no output yet resets a stale client cursor too.
    manager.panes.set('empty', { seq: 0, restartSeq: null, replay: [] });
    assert.deepEqual(manager.getReplay('empty', 4), {
      data: '',
      seq: 0,
      reset: true,
      truncated: false,
    });
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('getReplay treats a tail-sliced single chunk as truncated for lagging clients', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    manager.panes.set('p1', {
      seq: 1,
      restartSeq: null,
      replay: [{ seq: 1, data: 'tail', sliced: true }],
    });
    assert.deepEqual(manager.getReplay('p1', 0), {
      data: 'tail',
      seq: 1,
      reset: true,
      truncated: true,
    });
    // A client that already received chunk 1 must not be told to reset.
    assert.deepEqual(manager.getReplay('p1', 1), {
      data: '',
      seq: 1,
      reset: false,
      truncated: false,
    });
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('getReplay resets clients whose last seq predates a pane restart', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    manager.panes.set('p1', {
      seq: 12,
      restartSeq: 10,
      replay: [
        { seq: 11, data: 'new1' },
        { seq: 12, data: 'new2' },
      ],
    });
    assert.deepEqual(manager.getReplay('p1', 10), {
      data: 'new1new2',
      seq: 12,
      reset: true,
      truncated: true,
    });
    assert.deepEqual(manager.getReplay('p1', 11), {
      data: 'new2',
      seq: 12,
      reset: false,
      truncated: false,
    });
    // Reconnecting right after restart before any new output arrives still resets.
    manager.panes.set('p1', { seq: 10, restartSeq: 10, replay: [] });
    assert.deepEqual(manager.getReplay('p1', 10), {
      data: '',
      seq: 10,
      reset: true,
      truncated: false,
    });
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('getReplay uses an ANSI screen snapshot when the replay ring overflowed', async () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  const term = new HeadlessTerminal({ cols: 40, rows: 4, scrollback: 5, allowProposedApi: true });
  await new Promise((resolve) => term.write('\x1b[32mgreen\x1b[0m snapshot line', resolve));
  try {
    manager.panes.set('p1', {
      seq: 9,
      term,
      replay: [
        { seq: 8, data: 'old' },
        { seq: 9, data: 'tail' },
      ],
    });
    const replay = manager.getReplay('p1', 3);
    assert.equal(replay.reset, true);
    assert.equal(replay.truncated, true);
    assert.equal(replay.snapshot, true);
    assert.equal(replay.seq, 9);
    assert.match(replay.data, /green/);
    assert.ok(replay.data.includes('\x1b[2J'));

    // Fresh attach also gets the snapshot instead of a partial raw tail.
    const freshReplay = manager.getReplay('p1');
    assert.equal(freshReplay.reset, true);
    assert.equal(freshReplay.truncated, true);
    assert.equal(freshReplay.snapshot, true);
    assert.equal(freshReplay.seq, 9);
    assert.match(freshReplay.data, /green/);

    // Client only missed retained chunks: incremental tail is still used.
    assert.deepEqual(manager.getReplay('p1', 8), {
      data: 'tail',
      seq: 9,
      reset: false,
      truncated: false,
    });
  } finally {
    manager.panes.clear();
    manager.close();
    term.dispose();
  }
});

test('replay snapshots retain configured history beyond the old 1000-line cap', async () => {
  const manager = new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processScan: false,
    herdrBridge: false,
    terminalScrollback: 1600,
    replayLimit: 4096,
    headlessFlushMs: 0,
    logger: { warn() {} },
  });
  const pane = manager._newPaneRecord({
    id: 'history',
    title: 'history',
    cwd: process.cwd(),
    cols: 40,
    rows: 5,
    requestedAdapterId: 'shell',
  });
  pane.term = manager._createHeadlessTerminal(pane.cols, pane.rows);
  manager.panes.set(pane.id, pane);
  try {
    const output = Array.from({ length: 1200 }, (_, index) => `row${String(index).padStart(4, '0')}`).join('\r\n') + '\r\n';
    manager._onData(pane, output);
    for (let attempt = 0; attempt < 50 && pane.headlessWriting; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const replay = manager.getReplay(pane.id, 0);
    assert.equal(replay.snapshot, true);
    assert.match(replay.data, /row0000/);
    assert.match(replay.data, /row1199/);
  } finally {
    manager.panes.clear();
    manager._resetHeadless(pane);
    pane.term.dispose();
    manager.close();
  }
});

test('getReplay treats a tail-sliced single chunk as truncated on fresh attach', () => {
  const manager = new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    manager.panes.set('p1', {
      seq: 1,
      restartSeq: null,
      replay: [{ seq: 1, data: 'tail', sliced: true }],
    });
    assert.deepEqual(manager.getReplay('p1'), {
      data: 'tail',
      seq: 1,
      reset: true,
      truncated: true,
    });
  } finally {
    manager.panes.clear();
    manager.close();
  }
});
