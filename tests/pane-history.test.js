import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaneManager } from '../src/pane-manager.js';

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
    headlessFlushMs: 0,
    logger: { warn() {} },
    ...options,
  });
}

function makePane(manager, id, cwd, title = 'Shell') {
  const pane = manager._newPaneRecord({
    id,
    title,
    cwd,
    cols: 40,
    rows: 6,
    requestedAdapterId: 'shell',
  });
  pane.term = manager._createHeadlessTerminal(40, 6);
  pane.running = true;
  manager.panes.set(id, pane);
  return pane;
}

test('Codex terminal output follows the thread even when pane ID and directory are reused', async () => {
  const manager = createManager();
  try {
    const pane = makePane(manager, 'p1', process.cwd(), 'Codex');
    pane.requestedAdapterId = 'codex';
    pane.agentSession = { agent: 'codex', id: 'old-thread' };
    await new Promise((resolve) => pane.term.write('old conversation', resolve));
    const history = manager._capturePaneHistory(pane);
    assert.ok(history);
    pane.agentSession = null;
    pane.resumeSession = { agent: 'codex', id: 'new-thread' };
    assert.equal(manager._applyRestoredHistory(pane, history), false);
    pane.resumeSession = null;
    assert.equal(manager._applyRestoredHistory(pane, history), false);
    pane.resumeSession = { agent: 'codex', id: 'old-thread' };
    assert.equal(manager._applyRestoredHistory(pane, history), true);
  } finally {
    manager.close();
  }
});

test('PaneManager saves pane history on close and restores it into replay and mirror', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-history-'));
  const stateFile = path.join(root, 'panes.json');
  const historyDir = path.join(root, 'pane-history');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const first = createManager({ paneStateFile: stateFile, restorePaneHistory: true });
  const second = createManager({ paneStateFile: stateFile, restorePaneHistory: true });
  try {
    const pane = makePane(first, 'p1', project);
    first._onData(pane, 'old line one\r\nold line two\r\n');
    await sleep(30);
    first.close();
    const historyFile = path.join(historyDir, 'p1.json');
    assert.equal(fs.existsSync(historyFile), true);
    const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.paneId, 'p1');
    assert.match(saved.data, /old line one/);
    assert.match(saved.data, /上次会话输出已恢复/);
    assert.equal(saved.data.includes('\x1b[?1049h'), false);

    const restored = [];
    second.spawn = (input, opts) => {
      restored.push({ input, opts });
      return { id: opts.id };
    };
    assert.equal(second.restorePersistedPanes(), 1);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].opts.id, 'p1');
    assert.match(restored[0].opts.restoredHistory.data, /old line one/);
    assert.equal(fs.existsSync(historyFile), false);

    const replayPane = makePane(second, 'p1', project);
    const history = restored[0].opts.restoredHistory;
    assert.equal(second._applyRestoredHistory(replayPane, history), true);
    assert.equal(replayPane.seq, 1);
    assert.equal(replayPane.replay.length, 1);
    assert.equal(replayPane.replay[0].seq, 1);
    const fresh = second.getReplay('p1');
    assert.equal(fresh.reset, true);
    assert.equal(fresh.truncated, false);
    assert.equal(fresh.seq, 1);
    assert.match(fresh.data, /old line one/);
    assert.match(fresh.data, /上次会话输出已恢复/);

    second._onData(replayPane, 'new output\r\n');
    await sleep(30);
    assert.equal(replayPane.seq, 2);
    const incremental = second.getReplay('p1', 1);
    assert.equal(incremental.reset, false);
    assert.equal(incremental.data, 'new output\r\n');
    const full = second.getReplay('p1');
    assert.match(full.data, /old line one/);
    assert.match(full.data, /new output/);
    assert.match(replayPane.term.buffer.active.getLine(0).translateToString(true), /old line one/);
    assert.ok(
      Array.from({ length: 8 }, (_, i) => replayPane.term.buffer.active.getLine(i)?.translateToString(true) || '').some(
        (line) => line.includes('new output'),
      ),
    );

    const otherCwd = path.join(root, 'other');
    fs.mkdirSync(otherCwd, { recursive: true });
    assert.equal(second._applyRestoredHistory(makePane(second, 'p2', otherCwd), history), false);
    assert.equal(second._applyRestoredHistory(replayPane, { ...history, version: 99 }), false);
  } finally {
    first.close();
    second.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pane history is opt-in and cleared on full exit or explicit disable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-history-opt-'));
  const stateFile = path.join(root, 'panes.json');
  const historyDir = path.join(root, 'pane-history');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const disabled = createManager({ paneStateFile: stateFile, restorePaneHistory: false });
  try {
    const pane = makePane(disabled, 'p1', project);
    disabled._onData(pane, 'hidden output\r\n');
    disabled.close();
    assert.equal(fs.existsSync(historyDir), false);
    assert.equal(fs.existsSync(path.join(historyDir, 'p1.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-history-clear-'));
  const stateFile2 = path.join(root2, 'panes.json');
  const historyDir2 = path.join(root2, 'pane-history');
  const project2 = path.join(root2, 'project');
  fs.mkdirSync(project2, { recursive: true });
  const enabled2 = createManager({ paneStateFile: stateFile2, restorePaneHistory: true });
  try {
    const pane2 = makePane(enabled2, 'p1', project2);
    enabled2._onData(pane2, 'opt-in output\r\n');
    await sleep(25);
    enabled2._savePaneHistory();
    assert.equal(fs.existsSync(path.join(historyDir2, 'p1.json')), true);
    enabled2.close({ clearPanes: true });
    assert.equal(fs.existsSync(historyDir2), false);
    assert.equal(fs.existsSync(stateFile2), false);
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }

  const root3 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-history-disable-'));
  const stateFile3 = path.join(root3, 'panes.json');
  const historyDir3 = path.join(root3, 'pane-history');
  const enabled3 = createManager({ paneStateFile: stateFile3, restorePaneHistory: true });
  try {
    const pane3 = makePane(enabled3, 'p1', root3);
    enabled3._onData(pane3, 'disable output\r\n');
    await sleep(25);
    enabled3._savePaneHistory();
    assert.equal(fs.existsSync(path.join(historyDir3, 'p1.json')), true);
    enabled3.setRestorePaneHistory(false);
    assert.equal(fs.existsSync(historyDir3), false);
  } finally {
    enabled3.close();
    fs.rmSync(root3, { recursive: true, force: true });
  }
});

test('pane history captures alternate-screen output on the main screen', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-history-alt-'));
  const stateFile = path.join(root, 'panes.json');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const manager = createManager({ paneStateFile: stateFile, restorePaneHistory: true });
  try {
    const pane = makePane(manager, 'p1', project);
    manager._onData(pane, '\x1b[?1049hALT CONTENT');
    await sleep(25);
    const history = manager._capturePaneHistory(pane);
    assert.ok(history);
    assert.match(history.data, /ALT CONTENT/);
    assert.equal(history.data.includes('\x1b[?1049h'), false);
    assert.match(history.data, /上次会话输出已恢复/);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
