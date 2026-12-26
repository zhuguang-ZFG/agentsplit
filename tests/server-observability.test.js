import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';

async function request(baseUrl, pathname, { method = 'GET', token, headers = {}, body } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, headers: response.headers };
}

async function waitForEntries(baseUrl, token, query, predicate, timeoutMs = 3000) {
  const started = Date.now();
  let last = { entries: [] };
  for (;;) {
    const response = await request(baseUrl, `/api/audit?${query}`, { token });
    last = response.data;
    if (response.status === 200 && predicate(last.entries || [])) return last.entries;
    if (Date.now() - started >= timeoutMs) return last.entries || [];
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('audit log, request ids, read-only token scope and MCP write rate limit', { timeout: 30000 }, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-obs-')));
  const configDir = path.join(root, 'config');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      token: 'full-token',
      readToken: 'read-token',
      mcpWriteLimit: 2,
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    const base = handle.baseUrl;

    const state = await request(base, '/api/state', { token: 'read-token' });
    assert.equal(state.status, 200);
    assert.match(state.headers.get('x-request-id') || '', /^r-[0-9a-f]{8}$/);

    const denied = await request(base, '/api/tasks', {
      method: 'POST', token: 'read-token', body: { title: 'read only', projectPath: project },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'INSUFFICIENT_SCOPE');

    const created = await request(base, '/api/tasks', {
      method: 'POST', token: 'full-token', body: { title: 'ui task', projectPath: project },
    });
    assert.equal(created.status, 201);
    const createdReqId = created.headers.get('x-request-id');
    assert.match(createdReqId || '', /^r-[0-9a-f]{8}$/);

    const mcpHeaders = { 'X-AgentSplit-Client': 'mcp' };
    const mcp1 = await request(base, '/api/tasks', {
      method: 'POST', token: 'full-token', headers: mcpHeaders, body: { title: 'mcp 1', projectPath: project },
    });
    const mcp2 = await request(base, '/api/tasks', {
      method: 'POST', token: 'full-token', headers: mcpHeaders, body: { title: 'mcp 2', projectPath: project },
    });
    const mcp3 = await request(base, '/api/tasks', {
      method: 'POST', token: 'full-token', headers: mcpHeaders, body: { title: 'mcp 3', projectPath: project },
    });
    assert.equal(mcp1.status, 201);
    assert.equal(mcp2.status, 201);
    assert.equal(mcp3.status, 429);
    assert.equal(mcp3.data.code, 'WRITE_RATE_LIMITED');

    const mcpEntries = await waitForEntries(base, 'read-token', 'actor=mcp&limit=10',
      (entries) => entries.length >= 3);
    assert.equal(mcpEntries.length, 3);
    assert.deepEqual(mcpEntries.map((entry) => entry.status), [429, 201, 201]);
    assert.ok(mcpEntries.every((entry) => entry.actor === 'mcp' && entry.route === '/api/tasks'));

    const allEntries = await waitForEntries(base, 'read-token', 'limit=50',
      (entries) => entries.some((entry) => entry.actor === 'read') && entries.some((entry) => entry.actor === 'ui'));
    const readEntry = allEntries.find((entry) => entry.actor === 'read');
    assert.equal(readEntry.status, 403);
    assert.equal(readEntry.result, 'denied');
    const uiEntry = allEntries.find((entry) => entry.reqId === createdReqId);
    assert.ok(uiEntry);
    assert.equal(uiEntry.actor, 'ui');
    assert.equal(uiEntry.status, 201);
    assert.equal(uiEntry.result, 'ok');
    assert.equal(typeof uiEntry.durationMs, 'number');
  } finally {
    await handle?.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('diagnostics bundle route redacts settings and includes audit and adapter metadata', { timeout: 30000 }, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-diag-route-')));
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({
    webhookEnabled: true,
    webhookUrl: 'https://hooks.example.com/x?token=whsecret123',
    theme: 'dark',
  }));
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      token: 'full-token',
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    const base = handle.baseUrl;
    const created = await request(base, '/api/tasks', {
      method: 'POST', token: 'full-token', body: { title: 'bundle task', projectPath: root },
    });
    assert.equal(created.status, 201);

    const started = Date.now();
    let bundle = null;
    for (;;) {
      bundle = await request(base, '/api/diagnostics/bundle', { token: 'full-token' });
      if (bundle.status === 200 && (bundle.data.audit || []).some((entry) => entry.route === '/api/tasks')) break;
      if (Date.now() - started > 3000) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(bundle.status, 200);
    const version = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version;
    assert.equal(bundle.data.app.version, version);
    assert.equal(bundle.data.settings.theme, 'dark');
    assert.equal(String(bundle.data.settings.webhookUrl).includes('whsecret123'), false);
    assert.ok(Array.isArray(bundle.data.panes));
    assert.ok(bundle.data.files.some((file) => file.name === 'settings.json' && file.exists));
    assert.ok(bundle.data.adapters.some((adapter) => adapter.id === 'claude' && adapter.installed === true));
    assert.ok(bundle.data.audit.some((entry) => entry.route === '/api/tasks' && entry.status === 201));
    assert.equal('processScan' in bundle.data, true);
    assert.equal(JSON.stringify(bundle.data).includes('whsecret123'), false);

    const wrongMethod = await request(base, '/api/diagnostics/bundle', { method: 'POST', token: 'full-token' });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await handle?.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
