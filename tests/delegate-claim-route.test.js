import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';
import { callTool } from '../src/agent-mcp.js';

async function postJson(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test('delegation input claim is atomic and blocks concurrent delegate_prompt callers', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-delegate-claim-'));
  const configDir = path.join(root, 'config');
  const env = { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0', AGENTSPLIT_TASK_RECALL: '1', AGENTSPLIT_KNOWLEDGE_DIR: path.join(root, 'notes') };
  fs.mkdirSync(env.AGENTSPLIT_KNOWLEDGE_DIR);
  fs.writeFileSync(path.join(env.AGENTSPLIT_KNOWLEDGE_DIR, 'reference.md'), '# Third manual');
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
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      runtime,
      paneManager: manager,
      env,
      logger: { warn() {}, error() {} },
    });

    const first = await postJson(handle.baseUrl, '/api/panes/p1/input', {
      data: 'first prompt', submit: true, requireIdleAgent: true, claimTtlMs: 60000,
    });
    assert.equal(first.status, 200);
    assert.deepEqual(written, ['first prompt\r']);

    const state = await (await fetch(`${handle.baseUrl}/api/state`)).json();
    const meta = state.panes.find((item) => item.id === 'p1');
    assert.equal(meta.delegatePending, true);

    const second = await postJson(handle.baseUrl, '/api/panes/p1/input', {
      data: 'second prompt', submit: true, requireIdleAgent: true,
    });
    assert.equal(second.status, 409);
    assert.ok(['PANE_NOT_READY', 'PANE_BUSY'].includes(second.data.code), JSON.stringify(second.data));
    assert.deepEqual(written, ['first prompt\r'], 'the claimed pane must not receive a second prompt');

    // Ordinary send_input style writes are still allowed while a claim is pending.
    const manual = await postJson(handle.baseUrl, '/api/panes/p1/input', { data: 'manual', submit: false });
    assert.equal(manual.status, 200);
    assert.deepEqual(written, ['first prompt\r', 'manual']);

    // Leaving idle releases the claim.
    manager._setStatus(pane, 'working', 'program-status', null, true);
    manager._setStatus(pane, 'idle', 'program-status', null, false);
    const third = await postJson(handle.baseUrl, '/api/panes/p1/input', {
      data: 'third prompt', submit: true, requireIdleAgent: true,
    });
    assert.equal(third.status, 200);
    assert.match(written.at(-1), /^third prompt .*reference\.md.*\r$/);

    // Two concurrent delegate_prompt calls: exactly one writes and the other is rejected.
    manager._setStatus(pane, 'working', 'program-status', null, true);
    manager._setStatus(pane, 'idle', 'program-status', null, false);
    written.length = 0;
    const mcpEnv = { AGENTSPLIT_URL: handle.baseUrl };
    const [left, right] = await Promise.allSettled([
      callTool('delegate_prompt', { paneId: 'p1', prompt: 'concurrent A', timeoutMs: 1200, startTimeoutMs: 1000, pollMs: 100 }, { env: mcpEnv }),
      callTool('delegate_prompt', { paneId: 'p1', prompt: 'concurrent B', timeoutMs: 1200, startTimeoutMs: 1000, pollMs: 100 }, { env: mcpEnv }),
    ]);
    const fulfilled = [left, right].filter((item) => item.status === 'fulfilled');
    const rejected = [left, right].filter((item) => item.status === 'rejected');
    assert.equal(fulfilled.length, 1, `exactly one delegation must succeed: ${JSON.stringify([left, right].map((r) => r.status === 'fulfilled' ? r.value.outcome : r.reason?.message))}`);
    assert.equal(rejected.length, 1);
    assert.equal(written.length, 1, `only one prompt may reach the pane: ${JSON.stringify(written)}`);
    assert.match(written[0], /^concurrent [AB]\r$/);
  } finally {
    if (handle) await handle.close();
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('delegation claims are released by release-claim, input lock, cancellation and unchanged outcomes', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-claim-release-'));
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
    const metaOf = async () => {
      const state = await (await fetch(`${base}/api/state`)).json();
      return state.panes.find((item) => item.id === 'p1');
    };
    const claim = (data) => postJson(base, '/api/panes/p1/input', { data, submit: true, requireIdleAgent: true, claimTtlMs: 60000 });

    const firstClaim = await claim('held');
    assert.equal(firstClaim.status, 200);
    assert.match(firstClaim.data.claimToken, /^[a-f0-9]{48}$/);
    assert.equal((await metaOf()).delegatePending, true);
    const missingToken = await postJson(base, '/api/panes/p1/release-claim', {});
    assert.equal(missingToken.status, 403);
    assert.equal(missingToken.data.code, 'CLAIM_TOKEN_INVALID');
    const wrongToken = await postJson(base, '/api/panes/p1/release-claim', { claimToken: 'wrong-token' });
    assert.equal(wrongToken.status, 403);
    assert.equal((await metaOf()).delegatePending, true, 'a foreign client must not release another claim');
    const released = await postJson(base, '/api/panes/p1/release-claim', { claimToken: firstClaim.data.claimToken });
    assert.equal(released.status, 200);
    assert.equal(released.data.released, true);
    assert.equal((await metaOf()).delegatePending, false);
    const releasedAgain = await postJson(base, '/api/panes/p1/release-claim', { claimToken: firstClaim.data.claimToken });
    assert.equal(releasedAgain.data.released, false);

    // Locking the pane hands it to the user and drops the delegation claim.
    assert.equal((await claim('held again')).status, 200);
    assert.equal((await metaOf()).delegatePending, true);
    assert.equal((await postJson(base, '/api/panes/p1/input-lock', { locked: true })).status, 200);
    const lockedMeta = await metaOf();
    assert.equal(lockedMeta.inputLocked, true);
    assert.equal(lockedMeta.delegatePending, false);
    assert.equal((await postJson(base, '/api/panes/p1/input-lock', { locked: false })).status, 200);
    assert.equal((await claim('after unlock')).status, 200);

    // Cancelling the MCP call releases the claim immediately instead of waiting for its TTL.
    pane.delegateClaimAt = 0;
    written.length = 0;
    const mcpEnv = { AGENTSPLIT_URL: base };
    const controller = new AbortController();
    const pending = callTool('delegate_prompt', {
      paneId: 'p1', prompt: 'cancel me', timeoutMs: 30000, startTimeoutMs: 20000, pollMs: 100,
    }, { env: mcpEnv, signal: controller.signal });
    for (let i = 0; i < 200 && !written.includes('cancel me\r'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(written.includes('cancel me\r'), true);
    assert.equal((await metaOf()).delegatePending, true);
    controller.abort();
    await assert.rejects(pending, (error) => error?.code === 'CANCELLED' || /取消/.test(error?.message || ''));
    let releasedAfterCancel = false;
    for (let i = 0; i < 60; i += 1) {
      if ((await metaOf()).delegatePending === false) {
        releasedAfterCancel = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(releasedAfterCancel, true, 'cancellation must release the delegation claim');

    // An unchanged outcome releases the claim before returning as well.
    const unchanged = await callTool('delegate_prompt', {
      paneId: 'p1', prompt: 'no response', timeoutMs: 1200, startTimeoutMs: 1000, pollMs: 100,
    }, { env: mcpEnv });
    assert.equal(unchanged.outcome, 'unchanged');
    assert.equal((await metaOf()).delegatePending, false);
    assert.equal((await claim('after unchanged')).status, 200);
  } finally {
    if (handle) await handle.close();
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
