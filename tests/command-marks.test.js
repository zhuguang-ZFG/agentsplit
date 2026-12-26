import test from 'node:test';
import assert from 'node:assert/strict';
import headless from '@xterm/headless';
import { CommandMarkScanner, parseCommandMarkPayload } from '../src/command-marks.js';
import { commandCompletionDecision } from '../public/src/terminal-command-marks.js';
import { PaneManager } from '../src/pane-manager.js';

const { Terminal: HeadlessTerminal } = headless;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(10);
  }
  return false;
}

function createManager(options = {}) {
  return new PaneManager({
    runtime: { catalog: { adapters: [], byId: new Map(), index: [] } },
    processSampler: {
      onSnapshot: null,
      enabled: false,
      snapshot: new Map(),
      updatedAt: 0,
      intervalMs: 1000,
      start() {},
      stop() {},
      async refreshNow() {},
    },
    herdrBridge: false,
    headlessFlushMs: 0,
    ...options,
  });
}

test('commandCompletionDecision distinguishes long commands and failures', () => {
  const settings = { commandNotifyEnabled: true, commandNotifyThresholdMs: 10000 };
  const base = {
    done: true,
    running: false,
    startedAt: 1000,
    exitCode: 0,
    durationMs: 15000,
    command: 'npm test',
  };
  assert.deepEqual(commandCompletionDecision(base, settings), {
    reason: 'long',
    failed: false,
    exitCode: 0,
    durationMs: 15000,
  });
  assert.equal(commandCompletionDecision({ ...base, durationMs: 9999 }, settings), null);
  assert.equal(commandCompletionDecision({ ...base, durationMs: 10000 }, settings).reason, 'long');
  assert.deepEqual(commandCompletionDecision({ ...base, exitCode: 2, durationMs: 500 }, settings), {
    reason: 'failed',
    failed: true,
    exitCode: 2,
    durationMs: 500,
  });
  assert.equal(commandCompletionDecision({ ...base, exitCode: null, durationMs: 15000 }, settings).failed, false);
  assert.equal(commandCompletionDecision({ ...base, exitCode: null, durationMs: 500 }, settings), null);
  assert.equal(commandCompletionDecision({ ...base, exitCode: 2, durationMs: null }, settings).reason, 'failed');
  assert.equal(commandCompletionDecision(base, { ...settings, commandNotifyEnabled: false }), null);
  assert.equal(commandCompletionDecision({ ...base, startedAt: 0 }, settings), null);
  assert.equal(commandCompletionDecision({ ...base, done: false }, settings), null);
  assert.equal(commandCompletionDecision({ ...base, running: true }, settings), null);
  assert.equal(commandCompletionDecision({ ...base, durationMs: 12000 }, {}).reason, 'long');
  assert.equal(commandCompletionDecision({ ...base, durationMs: 5000 }, {}), null);
});

test('CommandMarkScanner splits OSC 133/633 marks across chunks and preserves output', () => {
  assert.deepEqual(parseCommandMarkPayload('133;D;2'), { kind: 'D', exitCode: 2 });
  assert.deepEqual(parseCommandMarkPayload('633;A'), { kind: 'A' });
  assert.equal(parseCommandMarkPayload('133;Z'), null);

  const scanner = new CommandMarkScanner();
  const ops = [];
  ops.push(...scanner.push('hello\x1b]133;A\x07PS> '));
  ops.push(...scanner.push('\x1b]133;B\x07npm test\r\n\x1b]133;C\x07out\x1b]133;D;2\x07'));
  ops.push(...scanner.push('\x1b]63'));
  ops.push(...scanner.push('3;D;0\x07tail'));
  const writes = ops
    .filter((op) => op.type === 'write')
    .map((op) => op.data)
    .join('');
  assert.equal(writes, 'helloPS> npm test\r\nouttail');
  assert.deepEqual(
    ops.filter((op) => op.type === 'mark').map((op) => op.mark),
    [{ kind: 'A' }, { kind: 'B' }, { kind: 'C' }, { kind: 'D', exitCode: 2 }, { kind: 'D', exitCode: 0 }],
  );
  assert.equal(scanner.pending, '');
  assert.deepEqual(scanner.push('\x1b]0;title\x07ok'), [{ type: 'write', data: '\x1b]0;title\x07ok' }]);
  scanner.pending = '\x1b]133;A';
  assert.deepEqual(scanner.flush(), [{ type: 'write', data: '\x1b]133;A' }]);

  const splitEsc = new CommandMarkScanner();
  assert.deepEqual(splitEsc.push('before\x1b'), [{ type: 'write', data: 'before' }]);
  assert.equal(splitEsc.pending, '\x1b');
  const afterEsc = splitEsc.push(']133;A\x07after');
  assert.deepEqual(afterEsc, [
    { type: 'mark', mark: { kind: 'A' } },
    { type: 'write', data: 'after' },
  ]);
  assert.equal(splitEsc.pending, '');
});

test('PaneManager tracks OSC 133 headers and includes marks in replay snapshots', async () => {
  const manager = createManager();
  const term = new HeadlessTerminal({ cols: 40, rows: 6, scrollback: 50, allowProposedApi: true });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'marks',
    cwd: process.cwd(),
    cols: 40,
    rows: 6,
    requestedAdapterId: 'shell',
  });
  pane.term = term;
  pane.proc = { write() {}, kill() {} };
  pane.running = true;
  manager.panes.set(pane.id, pane);
  try {
    manager._onData(pane, '\r\n\x1b]133;A\x07PS> \x1b]133;B\x07npm test\r\n\x1b]133;C\x07');
    await sleep(20);
    manager._onData(pane, 'ok\r\n\x1b]133;D;0\x07PS> ');
    assert.equal(
      await waitFor(
        () =>
          pane.commandMarks.length === 1 &&
          !pane.headlessWriting &&
          !pane.headlessPending &&
          pane.headlessQueue.length === 0,
      ),
      true,
    );
    const mark = pane.commandMarks[0];
    assert.equal(mark.command, 'npm test');
    assert.equal(mark.exitCode, 0);
    assert.ok(mark.durationMs >= 0);
    assert.ok(manager._commandMarkEntryLine(mark) >= 0);

    const mapped = manager._commandMarksForSnapshot(pane, 0, 10, true);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0].command, 'npm test');
    assert.equal(mapped[0].line, manager._commandMarkEntryLine(mark) + 1);
    assert.equal(mapped[0].endLine, manager._commandMarkEndLine(mark) + 1);
    assert.equal(manager._commandMarksForSnapshot(pane, 100, 10, false)[0].line, null);
    assert.equal(manager._commandMarksForSnapshot(pane, 100, 10, false)[0].endLine, null);

    pane.seq = 9;
    pane.replay = [{ seq: 9, data: 'tail' }];
    const replay = manager.getReplay(pane.id, 3);
    assert.equal(replay.snapshot, true);
    assert.equal(replay.reset, true);
    assert.equal(replay.truncated, true);
    assert.equal(replay.commandMarks.length, 1);
    assert.equal(replay.commandMarks[0].command, 'npm test');
    assert.equal(replay.commandMarks[0].line, manager._commandMarkEntryLine(mark));
    assert.equal(replay.commandMarks[0].endLine, manager._commandMarkEndLine(mark));
  } finally {
    manager.panes.clear();
    manager.close();
    term.dispose();
  }
});

test('PaneManager retires an active command mark when a new prompt arrives without OSC 133 D', async () => {
  const manager = createManager();
  const term = new HeadlessTerminal({ cols: 40, rows: 6, scrollback: 50, allowProposedApi: true });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'marks',
    cwd: process.cwd(),
    cols: 40,
    rows: 6,
    requestedAdapterId: 'shell',
  });
  pane.term = term;
  pane.proc = { write() {}, kill() {} };
  pane.running = true;
  manager.panes.set(pane.id, pane);
  try {
    manager._onData(pane, '\r\n\x1b]133;A\x07PS> \x1b]133;B\x07sleep 100\r\n\x1b]133;C\x07');
    await sleep(20);
    const first = pane.activeCommandMark;
    assert.ok(first);
    assert.equal(first.command, 'sleep 100');
    // No `D` between commands (e.g. Ctrl+C then a new prompt): the running mark
    // must be retired into history instead of being overwritten and leaked.
    manager._onData(pane, '^C\r\n\x1b]133;A\x07PS> \x1b]133;B\x07echo ok\r\n\x1b]133;C\x07');
    await sleep(20);
    assert.equal(pane.commandMarks.includes(first), true);
    assert.equal(first.running, false);
    assert.ok(first.endedAt > 0);
    assert.ok(pane.activeCommandMark);
    assert.notEqual(pane.activeCommandMark, first);
    assert.equal(pane.activeCommandMark.command, 'echo ok');
    // A duplicate `C` for the same pending entry must not retire it.
    const second = pane.activeCommandMark;
    manager._onData(pane, '\x1b]133;C\x07');
    await sleep(20);
    assert.equal(pane.activeCommandMark, second);
    assert.equal(pane.commandMarks.length, 1);
    manager._onData(pane, '\x1b]133;D;0\x07PS> ');
    await sleep(20);
    assert.equal(pane.commandMarks.length, 2);
    assert.equal(pane.activeCommandMark, null);
  } finally {
    manager.panes.clear();
    manager.close();
    term.dispose();
  }
});
