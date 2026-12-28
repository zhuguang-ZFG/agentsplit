import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';
import { callTool } from '../src/agent-mcp.js';

async function getJson(url) {
  const response = await fetch(url);
  return { status: response.status, data: await response.json() };
}

test('pane long-poll wait responds to status changes immediately and ignores title noise', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-wait-'));
  const configDir = path.join(root, 'config');
  const env = { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' };
  const runtime = loadRuntime({ env, configDir });
  if (!runtime.catalog.byId.has('claude')) {
    runtime.catalog.byId.set('claude', { id: 'claude', name: 'Claude', glyph: 'C', color: '#fff', command: 'claude', executablePath: '/bin/claude' });
  }
  const manager = new PaneManager({ runtime, env, processScan: false, herdrBridge: false, logger: { warn() {} } });
  manager._scheduleEval = () => {};
  manager._flushHeadless = () => {};
  const written = [];
  const pane = manager._newPaneRecord({
    id: 'p1', title: 'Claude', cwd: root, cols: 80, rows: 24, requestedAdapterId: 'shell',
  });
  pane.proc = { write(data) { written.push(data); }, kill() {} };
  pane.running = true;
  pane.rootPid = 4242;
  pane.identity = { agentId: 'claude', source: 'process', via: 'process', process: { pid: 4243 } };
  pane.status = 'idle';
  pane.statusSource = 'process';
  manager.panes.set(pane.id, pane);
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1', port: 0, initialPane: false, processScan: false, configDir, runtime, paneManager: manager, env,
      logger: { warn() {}, error() {} },
    });
    const base = handle.baseUrl;
    // Emit the initial pane so the server registers its status signature.
    manager._emitPane(pane);
    const state = await getJson(`${base}/api/state`);
    assert.equal(Number.isInteger(state.data.stateVersion), true);
    assert.equal(Number.isInteger(state.data.attentionVersion), true);

    // Snapshot returns the current meta and version without waiting.
    const snap = await getJson(`${base}/api/panes/p1/wait?timeoutMs=0`);
    assert.equal(snap.status, 200);
    assert.equal(snap.data.exists, true);
    assert.equal(snap.data.changed, false);
    assert.equal(snap.data.pane.status, 'idle');
    const startVersion = snap.data.version;

    // A title-only meta change must not wake the waiter (status signature unchanged).
    const noiseStarted = Date.now();
    const noise = await getJson(`${base}/api/panes/p1/wait?since=${startVersion}&timeoutMs=150`);
    assert.equal(noise.data.timedOut, true);
    assert.equal(noise.data.changed, false);
    assert.equal(noise.data.version, startVersion);
    assert.ok(Date.now() - noiseStarted >= 120, 'title/progress noise must not bump the pane status version');

    // A status change wakes the pending long-poll immediately.
    const pending = fetch(`${base}/api/panes/p1/wait?since=${startVersion}&timeoutMs=5000`).then(async (response) => await response.json());
    await new Promise((resolve) => setTimeout(resolve, 40));
    const changedAt = Date.now();
    pane.terminalTitle = 'spinner 1';
    manager._emitPane(pane);
    await new Promise((resolve) => setTimeout(resolve, 30));
    manager._setStatus(pane, 'blocked', 'program-status', null, true, 'Approval required');
    manager._emitPane(pane);
    const woken = await pending;
    const latency = Date.now() - changedAt;
    assert.equal(woken.changed, true);
    assert.equal(woken.timedOut, false);
    assert.equal(woken.pane.status, 'blocked');
    assert.ok(woken.version !== startVersion);
    assert.ok(latency < 500, `long-poll wake took ${latency}ms`);

    // wait_for_pane uses the long-poll: resolves far faster than the 2000ms pollMs.
    const mcpEnv = { AGENTSPLIT_URL: base };
    manager._setStatus(pane, 'working', 'program-status', null, true);
    manager._emitPane(pane);
    const waitStarted = Date.now();
    const waitPromise = callTool('wait_for_pane', { paneId: 'p1', until: 'idle', requireChange: true, timeoutMs: 5000, pollMs: 2000 }, { env: mcpEnv });
    await new Promise((resolve) => setTimeout(resolve, 60));
    manager._setStatus(pane, 'idle', 'program-status', null, false);
    manager._emitPane(pane);
    const waited = await waitPromise;
    assert.equal(waited.matched, true);
    assert.equal(waited.changed, true);
    assert.ok(Date.now() - waitStarted < 600, `wait_for_pane should wake on the event, took ${Date.now() - waitStarted}ms`);

    // list_attention long-polls the attention signal rather than polling state.
    manager._setStatus(pane, 'idle', 'process', null, false);
    manager._emitPane(pane);
    const attentionStarted = Date.now();
    const attentionPromise = callTool('list_attention', { timeoutMs: 5000, pollMs: 2000 }, { env: mcpEnv });
    await new Promise((resolve) => setTimeout(resolve, 60));
    manager._setStatus(pane, 'blocked', 'program-status', null, true, 'Approval required');
    manager._emitPane(pane);
    const attention = await attentionPromise;
    assert.equal(attention.items.length, 1);
    assert.equal(attention.items[0].kind, 'permission');
    assert.ok(Date.now() - attentionStarted < 600, `list_attention should wake on attention change, took ${Date.now() - attentionStarted}ms`);

    // delegate_prompt settles as soon as the pane transitions working -> idle.
    manager._setStatus(pane, 'idle', 'process', null, false);
    manager._emitPane(pane);
    written.length = 0;
    const delegateStarted = Date.now();
    const delegatePromise = callTool('delegate_prompt', {
      paneId: 'p1', prompt: 'run the checks', timeoutMs: 5000, startTimeoutMs: 4000, pollMs: 2000,
    }, { env: mcpEnv });
    for (let i = 0; i < 100 && written.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(written, ['run the checks\r']);
    const workingAt = Date.now();
    manager._setStatus(pane, 'working', 'program-status', null, true);
    manager._emitPane(pane);
    await new Promise((resolve) => setTimeout(resolve, 80));
    manager._setStatus(pane, 'idle', 'program-status', null, false);
    manager._emitPane(pane);
    const delegated = await delegatePromise;
    assert.equal(delegated.ok, true);
    assert.equal(delegated.outcome, 'idle');
    const settle = Date.now() - workingAt;
    assert.ok(settle < 600, `delegate_prompt should settle on the event, took ${settle}ms`);
    assert.ok(Date.now() - delegateStarted < 1200);
  } finally {
    if (handle) await handle.close();
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing pane returns immediately from the wait endpoint and stays consistent', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-wait-missing-'));
  const configDir = path.join(root, 'config');
  const env = { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' };
  const runtime = loadRuntime({ env, configDir });
  const manager = new PaneManager({ runtime, env, processScan: false, herdrBridge: false, logger: { warn() {} } });
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1', port: 0, initialPane: false, processScan: false, configDir, runtime, paneManager: manager, env,
      logger: { warn() {}, error() {} },
    });
    const started = Date.now();
    const missing = await getJson(`${handle.baseUrl}/api/panes/nope/wait?timeoutMs=5000`);
    assert.equal(missing.status, 200);
    assert.equal(missing.data.exists, false);
    assert.equal(missing.data.pane, null);
    assert.ok(Date.now() - started < 500, 'missing pane must not hold the long-poll');
    const missingSince = await getJson(`${handle.baseUrl}/api/panes/nope/wait?since=0&timeoutMs=5000`);
    assert.equal(missingSince.data.exists, false);
    assert.equal(missingSince.data.changed, false);
    const wrongMethod = await fetch(`${handle.baseUrl}/api/panes/nope/wait`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    await handle.close();
    handle = null;
    const audit = fs.readFileSync(path.join(configDir, 'audit.jsonl'), 'utf8').trim().split('\n');
    assert.ok(audit.map((line) => JSON.parse(line)).some((entry) =>
      entry.route === '/api/panes/nope/wait' && entry.method === 'POST' && entry.status === 405));
  } finally {
    if (handle) await handle.close();
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
