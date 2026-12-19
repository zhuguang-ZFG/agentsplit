import test from 'node:test';
import assert from 'node:assert/strict';
import headless from '@xterm/headless';
import { PaneManager } from '../src/pane-manager.js';

const { Terminal: HeadlessTerminal } = headless;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createManager(options = {}) {
  const sampler = {
    onSnapshot: null,
    enabled: false,
    snapshot: new Map(),
    updatedAt: 0,
    intervalMs: 1000,
    start() {},
    stop() {},
    async refreshNow() {},
  };
  return new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processSampler: sampler,
    herdrBridge: false,
    ...options,
  });
}

function createTestPane(manager, term) {
  const pane = manager._newPaneRecord({
    id: 'pane-test',
    title: 'test',
    cwd: process.cwd(),
    cols: 40,
    rows: 5,
    requestedAdapterId: 'shell',
  });
  pane.term = term;
  return pane;
}

test('headless replay mirrors preserve configured scrollback and follow setting changes', () => {
  const manager = createManager({ terminalScrollback: 2400 });
  const term = manager._createHeadlessTerminal(40, 5);
  const pane = createTestPane(manager, term);
  manager.panes.set(pane.id, pane);
  try {
    assert.equal(term.options.scrollback, 2400);
    assert.equal(manager.setTerminalScrollback(5000), 5000);
    assert.equal(term.options.scrollback, 5000);
    assert.equal(manager.setTerminalScrollback(90000), 50000);
    assert.equal(term.options.scrollback, 50000);
  } finally {
    manager.panes.clear();
    manager._resetHeadless(pane);
    term.dispose();
    manager.close();
  }
});

test('headless mirror coalesces rapid output into one parser write', async () => {
  const manager = createManager({ headlessFlushMs: 10 });
  const term = new HeadlessTerminal({ cols: 40, rows: 5, scrollback: 100, allowProposedApi: true });
  const pane = createTestPane(manager, term);
  let writes = 0;
  const originalWrite = term.write.bind(term);
  term.write = (data, callback) => {
    writes += 1;
    return originalWrite(data, callback);
  };
  try {
    manager._queueHeadlessWrite(pane, 'first\r\n');
    manager._queueHeadlessWrite(pane, 'second\r\n');
    manager._queueHeadlessWrite(pane, 'third');
    assert.equal(writes, 0);
    await sleep(60);
    assert.equal(writes, 1);
    assert.equal(term.buffer.active.getLine(0).translateToString(true), 'first');
    assert.equal(term.buffer.active.getLine(1).translateToString(true), 'second');
    assert.equal(term.buffer.active.getLine(2).translateToString(true), 'third');
  } finally {
    manager._resetHeadless(pane);
    term.dispose();
    manager.close();
  }
});

test('headless mirror flushes immediately when pending output exceeds the threshold', async () => {
  const manager = createManager({ headlessFlushMs: 1000, headlessFlushChars: 4096 });
  const term = new HeadlessTerminal({ cols: 40, rows: 5, scrollback: 100, allowProposedApi: true });
  const pane = createTestPane(manager, term);
  let writes = 0;
  const originalWrite = term.write.bind(term);
  term.write = (data, callback) => {
    writes += 1;
    return originalWrite(data, callback);
  };
  try {
    manager._queueHeadlessWrite(pane, 'x'.repeat(5000));
    assert.equal(writes, 1);
    await sleep(30);
    assert.equal(term.buffer.active.getLine(0).translateToString(true), 'x'.repeat(40));
  } finally {
    manager._resetHeadless(pane);
    term.dispose();
    manager.close();
  }
});

test('replay buffer caps chunk count under tiny PTY reads', async () => {
  const manager = createManager({ replayChunkLimit: 64, headlessFlushMs: 10 });
  const term = new HeadlessTerminal({ cols: 40, rows: 5, scrollback: 100, allowProposedApi: true });
  const pane = createTestPane(manager, term);
  pane.proc = { write() {}, kill() {}, pause() {}, resume() {} };
  pane.running = true;
  manager.panes.set(pane.id, pane);
  try {
    for (let i = 0; i < 80; i += 1) manager._onData(pane, 'x');
    assert.equal(pane.replay.length, 64);
    assert.equal(pane.replayChars, 64);
    assert.equal(pane.replay[0].seq, 17);
    assert.equal(pane.replay.at(-1).seq, 80);
  } finally {
    manager.panes.clear();
    manager._resetHeadless(pane);
    manager._clearTimers(pane);
    manager._resetCommandMarks(pane);
    term.dispose();
    manager.close();
  }
});

test('headless backpressure pauses and resumes the PTY under backlog', async () => {
  const manager = createManager({
    headlessFlushMs: 0,
    headlessMaxPendingChars: 4096,
  });
  const term = new HeadlessTerminal({ cols: 40, rows: 5, scrollback: 100, allowProposedApi: true });
  const pane = createTestPane(manager, term);
  const releases = [];
  const originalWrite = term.write.bind(term);
  term.write = (data, callback) => {
    releases.push(() => originalWrite(data, callback));
  };
  let pauses = 0;
  let resumes = 0;
  pane.proc = {
    write() {},
    kill() {},
    pause() {
      pauses += 1;
    },
    resume() {
      resumes += 1;
    },
  };
  try {
    manager._queueHeadlessWrite(pane, 'a'.repeat(3000));
    manager._queueHeadlessWrite(pane, 'b'.repeat(2000));
    assert.equal(pane.headlessPaused, true);
    assert.equal(pauses, 1);
    assert.equal(releases.length, 1);
    releases.shift()();
    await sleep(20);
    assert.equal(pane.headlessPaused, false);
    assert.equal(resumes, 1);
    assert.equal(releases.length, 1);
    releases.shift()();
    await sleep(20);
    const text = term.buffer.active.getLine(0).translateToString(true);
    assert.ok(text.startsWith('a'.repeat(40)));
    assert.equal(pane.headlessPending, '');
    assert.equal(pane.headlessQueue.length, 0);
  } finally {
    manager._resetHeadless(pane);
    term.dispose();
    manager.close();
  }
});

test('pane evaluation waits until buffered headless output has been parsed', async () => {
  const manager = createManager({ headlessFlushMs: 200 });
  const term = new HeadlessTerminal({ cols: 40, rows: 5, scrollback: 100, allowProposedApi: true });
  const pane = createTestPane(manager, term);
  const originalWrite = term.write.bind(term);
  let releaseWrite = null;
  term.write = (data, callback) => {
    releaseWrite = () => originalWrite(data, callback);
  };
  let evaluations = 0;
  let seenLine = '';
  manager._evaluatePane = (target) => {
    evaluations += 1;
    seenLine = target.term.buffer.active.getLine(0).translateToString(true);
  };
  try {
    manager._queueHeadlessWrite(pane, 'prompt-ready');
    manager._scheduleEval(pane, 0);
    await sleep(10);
    assert.equal(evaluations, 0);
    assert.equal(typeof releaseWrite, 'function');
    releaseWrite();
    await sleep(20);
    assert.equal(evaluations, 1);
    assert.equal(seenLine, 'prompt-ready');
  } finally {
    manager._resetHeadless(pane);
    term.dispose();
    manager.close();
  }
});
