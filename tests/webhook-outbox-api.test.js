import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { createWebhookOutbox } from '../src/webhook-outbox.js';

const PUBLIC_RESOLVER = async () => [{ address: '93.184.216.34', family: 4 }];

async function api(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test('server drains persisted webhook outbox, exposes status, retry and drain API', { timeout: 30000 }, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-webhook-outbox-api-')));
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'settings.json'),
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      webhookEnabled: true,
      webhookUrl: 'https://example.com/hook',
      webhookFormat: 'json',
    }),
  );
  const outbox = createWebhookOutbox({ file: path.join(configDir, 'webhook-outbox.json'), logger: { warn() {} } });
  await outbox.init();
  const queued = await outbox.enqueue({
    type: 'agent_idle',
    paneId: 'p-queued',
    paneTitle: 'Queued agent',
    agent: 'codex',
    projectPath: root,
    cwd: root,
    title: 'Agent idle',
    body: 'Queued before restart',
  });
  assert.equal(queued.queued, true);

  const calls = [];
  let respond = 500;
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
      webhookResolveHost: PUBLIC_RESOLVER,
      webhookFetch: async (url, init) => {
        calls.push({ url, body: init?.body });
        return { status: respond };
      },
    });

    const drained = await waitFor(async () => {
      const state = await api(handle.baseUrl, '/api/webhook/outbox');
      return state.status === 200 && state.data.entries.length === 1 && state.data.entries[0].attempts === 1;
    });
    assert.equal(drained, true, 'startup drain should attempt the persisted entry and schedule backoff');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.com/hook');
    assert.match(String(calls[0].body), /Queued before restart/);

    const pending = await api(handle.baseUrl, '/api/webhook/outbox');
    assert.equal(pending.data.pending, 1);
    assert.equal(pending.data.dead, 0);
    const entry = pending.data.entries[0];
    assert.equal(entry.state, 'pending');
    assert.equal(entry.lastStatus, 500);
    assert.ok(entry.nextAttemptAt > Date.now());
    const stored = fs.readFileSync(path.join(configDir, 'webhook-outbox.json'), 'utf8');
    assert.equal(stored.includes('https://example.com/hook'), false, 'outbox must never persist webhook URLs');

    const missing = await api(handle.baseUrl, '/api/webhook/outbox', { method: 'POST', body: { action: 'retry', id: 'nope' } });
    assert.equal(missing.status, 404);
    const badAction = await api(handle.baseUrl, '/api/webhook/outbox', { method: 'POST', body: { action: 'bogus' } });
    assert.equal(badAction.status, 400);

    respond = 204;
    const retried = await api(handle.baseUrl, '/api/webhook/outbox', { method: 'POST', body: { action: 'retry', id: entry.id } });
    assert.equal(retried.status, 200);
    assert.equal(retried.data.retried, true);
    assert.equal(retried.data.entries[0].attempts, 0);

    const replay = await api(handle.baseUrl, '/api/webhook/outbox', { method: 'POST', body: { action: 'drain' } });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.delivered, 1);
    assert.equal(replay.data.entries.length, 0);
    assert.equal(calls.length, 2);
    assert.match(String(calls[1].body), /Queued before restart/);

    const empty = await api(handle.baseUrl, '/api/webhook/outbox');
    assert.equal(empty.data.pending, 0);
    assert.deepEqual(empty.data.entries, []);
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
