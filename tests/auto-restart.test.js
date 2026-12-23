import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function managerWithPane(exitCode, { enabled = true, mockRestart = true } = {}) {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    autoRestartPanes: enabled,
    logger: { warn() {} },
  });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'Test',
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  pane.running = false;
  pane.exitCode = exitCode;
  pane.startedAt = Date.now() - 100;
  manager.panes.set('p1', pane);
  const calls = [];
  if (mockRestart) {
    manager.restart = (paneId, options = {}) => {
      calls.push({ paneId, options });
      pane.running = true;
      pane.exitCode = null;
    };
  }
  return { manager, pane, calls };
}

test('autoRestartPanes restarts abnormal exits once per failure', async () => {
  const { manager, pane, calls } = managerWithPane(1);
  try {
    manager._scheduleAutoRestart(pane);
    assert.ok(pane.autoRestartTimer);
    await wait(1150);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { paneId: 'p1', options: { auto: true } });
    assert.equal(pane.autoRestartAttempts, 1);
    manager._scheduleAutoRestart(pane); // running again: must not schedule
    assert.equal(pane.autoRestartTimer, null);
  } finally {
    manager.close();
  }
});

test('autoRestartPanes ignores clean exits, disabled setting and deleted panes', async () => {
  {
    const { manager, pane, calls } = managerWithPane(0);
    manager._scheduleAutoRestart(pane);
    assert.equal(pane.autoRestartTimer, null);
    manager.close();
    assert.equal(calls.length, 0);
  }
  {
    const { manager, pane, calls } = managerWithPane(2, { enabled: false });
    manager._scheduleAutoRestart(pane);
    assert.equal(pane.autoRestartTimer, null);
    manager.close();
    assert.equal(calls.length, 0);
  }
  {
    const { manager, pane, calls } = managerWithPane(2);
    pane.deleted = true;
    manager._scheduleAutoRestart(pane);
    assert.equal(pane.autoRestartTimer, null);
    manager.close();
    assert.equal(calls.length, 0);
  }
});

test('failed restart does not reuse the previous run start time to reset retries', async () => {
  const { manager, pane } = managerWithPane(1, { mockRestart: false });
  try {
    pane.startedAt = Date.now() - 60000;
    pane.rootPid = 4321;
    pane.autoRestartAttempts = 2;
    manager._startPaneProcess = () => {
      throw new Error('spawn failed');
    };
    assert.throws(() => manager.restart(pane.id, { auto: true }), /重启终端失败/);
    assert.equal(pane.startedAt, 0);
    assert.equal(pane.rootPid, null);
    assert.equal(pane.autoRestartAttempts, 2);
    manager._scheduleAutoRestart(pane);
    assert.equal(pane.autoRestartAttempts, 2);
    assert.ok(pane.autoRestartTimer);
  } finally {
    manager.close();
  }
});

test('autoRestartPanes stops after three consecutive failures', async () => {
  const { manager, pane, calls } = managerWithPane(1);
  try {
    for (let i = 0; i < 4; i++) {
      pane.autoRestartTimer = null;
      pane.autoRestartAttempts = i;
      manager._scheduleAutoRestart(pane);
      if (i < 3) assert.ok(pane.autoRestartTimer, `attempt ${i} should schedule`);
      else assert.equal(pane.autoRestartTimer, null);
      if (pane.autoRestartTimer) {
        clearTimeout(pane.autoRestartTimer);
        pane.autoRestartTimer = null;
      }
    }
    assert.equal(calls.length, 0);
  } finally {
    manager.close();
  }
});
