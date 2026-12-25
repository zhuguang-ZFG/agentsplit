import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';

async function api(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

test('server exposes persisted comparison and delegation archive routes', { timeout: 30000 }, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-archive-routes-')));
  const configDir = path.join(root, 'config');
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });

    const comparisonRecord = {
      id: 'round-1',
      at: 1000,
      updatedAt: 1500,
      prompt: 'compare agents',
      panes: [{
        name: 'Claude',
        target: { id: 'p1', agentId: 'claude', cwd: root, projectPath: root },
        session: 's1',
        output: 'done',
        usage: '',
        stopped: 1500,
      }],
    };
    const savedComparison = await api(handle.baseUrl, '/api/agent-comparison/archive', {
      method: 'PUT',
      body: { projectPath: root, records: [comparisonRecord] },
    });
    assert.equal(savedComparison.status, 200);
    assert.equal(savedComparison.data.records.length, 1);
    const listedComparison = await api(handle.baseUrl, `/api/agent-comparison/archive?projectPath=${encodeURIComponent(root)}`);
    assert.equal(listedComparison.status, 200);
    assert.equal(listedComparison.data.records[0].prompt, 'compare agents');

    const delegationRecord = {
      at: 2000,
      prompt: 'run tests',
      outcome: 'idle',
      ok: true,
      elapsedMs: 100,
      output: 'passed',
      pane: { id: 'p1', title: 'Claude', cwd: root, projectPath: root, agentId: 'claude' },
    };
    const savedDelegation = await api(handle.baseUrl, '/api/delegation-archive', {
      method: 'POST',
      body: { projectPath: root, record: delegationRecord },
    });
    assert.equal(savedDelegation.status, 200);
    assert.ok(savedDelegation.data.record.id);
    const listedDelegation = await api(handle.baseUrl, `/api/delegation-archive?projectPath=${encodeURIComponent(root)}`);
    assert.equal(listedDelegation.status, 200);
    assert.equal(listedDelegation.data.records[0].prompt, 'run tests');
    assert.equal(listedDelegation.data.records[0].output, 'passed');

    const clearedDelegation = await api(handle.baseUrl, `/api/delegation-archive?projectPath=${encodeURIComponent(root)}`, { method: 'DELETE' });
    assert.equal(clearedDelegation.status, 200);
    assert.equal(clearedDelegation.data.cleared, true);
    const clearedComparison = await api(handle.baseUrl, `/api/agent-comparison/archive?projectPath=${encodeURIComponent(root)}`, { method: 'DELETE' });
    assert.equal(clearedComparison.status, 200);
    assert.equal(clearedComparison.data.cleared, true);

    assert.equal(fs.existsSync(path.join(configDir, 'agent-comparison.json')), true);
    assert.equal(fs.existsSync(path.join(configDir, 'delegation-archive.json')), true);
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
