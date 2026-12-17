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
    assert.deepEqual(manager.getReplay('p1'), {
      data: 'cde',
      seq: 5,
      reset: true,
      truncated: false,
    });
    assert.equal(manager.getReplay('missing', 1), null);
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
