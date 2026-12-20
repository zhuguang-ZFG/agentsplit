import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

test('snippet, project workspace and resource endpoints work over HTTP', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-features-api-'));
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
    const snippets = await api(handle.baseUrl, '/api/snippets');
    assert.equal(snippets.status, 200);
    assert.deepEqual(snippets.data.snippets, []);
    const created = await api(handle.baseUrl, '/api/snippets', {
      method: 'POST',
      body: { title: 'Test command', command: 'npm test', description: 'run tests' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.snippet.title, 'Test command');
    const updated = await api(handle.baseUrl, '/api/snippets', {
      method: 'PUT',
      body: { id: created.data.snippet.id, title: 'Test updated', command: 'npm run test' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.snippet.title, 'Test updated');
    const bad = await api(handle.baseUrl, '/api/snippets', {
      method: 'POST',
      body: { title: '', command: 'x' },
    });
    assert.equal(bad.status, 400);
    const removed = await api(handle.baseUrl, `/api/snippets?id=${encodeURIComponent(created.data.snippet.id)}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data.snippets, []);

    const workspaceSaved = await api(handle.baseUrl, '/api/project/workspace', {
      method: 'PUT',
      body: {
        path: root,
        panes: [{ id: 'p1', cwd: root, adapterId: 'shell', title: 'Shell', shellProfileId: 'default' }],
        layout: { type: 'leaf', paneId: 'p1' },
        focusedPaneId: 'p1',
      },
    });
    assert.equal(workspaceSaved.status, 200);
    assert.equal(workspaceSaved.data.workspace.panes.length, 1);
    const workspaceRead = await api(handle.baseUrl, `/api/project/workspace?path=${encodeURIComponent(root)}`);
    assert.equal(workspaceRead.status, 200);
    assert.deepEqual(workspaceRead.data.workspace.layout, { type: 'leaf', paneId: 'p1' });
    const allWorkspaces = await api(handle.baseUrl, '/api/projects/workspaces');
    assert.equal(allWorkspaces.data.workspaces.length, 1);
    const removedWorkspace = await api(
      handle.baseUrl,
      `/api/project/workspace?path=${encodeURIComponent(root)}`,
      { method: 'DELETE' },
    );
    assert.equal(removedWorkspace.status, 200);
    const missingWorkspace = await api(handle.baseUrl, `/api/project/workspace?path=${encodeURIComponent(root)}`);
    assert.equal(missingWorkspace.data.workspace, null);

    const resources = await api(handle.baseUrl, '/api/panes/resources');
    assert.equal(resources.status, 200);
    assert.deepEqual(resources.data.panes, {});
    const settings = await api(handle.baseUrl, '/api/settings', {
      method: 'PUT',
      body: { autoRestartPanes: true },
    });
    assert.equal(settings.status, 200);
    assert.equal(settings.data.settings.autoRestartPanes, true);
    assert.equal(handle.manager.autoRestartPanes, true);
    const oversized = await fetch(`${handle.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 1) }),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), { error: '请求体过大', code: 'BODY_TOO_LARGE' });
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('malformed Host headers return 400 without stopping the server', { timeout: 10000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-bad-host-'));
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir: path.join(root, 'config'),
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    const response = await new Promise((resolve, reject) => {
      const socket = net.connect(handle.port, '127.0.0.1');
      let text = '';
      socket.on('connect', () => {
        socket.write('GET / HTTP/1.1\r\nHost: example.com:abc\r\nConnection: close\r\n\r\n');
      });
      socket.on('data', (chunk) => { text += chunk.toString('utf8'); });
      socket.on('error', reject);
      socket.on('end', () => resolve(text));
    });
    assert.match(response, /^HTTP\/1\.1 400 /);
    const health = await fetch(`${handle.baseUrl}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startServer releases panes and Magpie when the port is already in use', { timeout: 10000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-bind-fail-'));
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;
  let started = 0;
  let closed = 0;
  let disposed = 0;
  const manager = {
    defaultCwd: root,
    maxPanes: 6,
    idleSettleMs: 0,
    sampler: { enabled: false },
    shell: { label: 'Shell', kind: 'posix', basename: 'sh' },
    count: () => 1,
    on: () => {},
    start: () => {
      started += 1;
    },
    setClientPresence: () => {},
    close: () => {
      closed += 1;
    },
    listPanes: () => [],
    listShellProfiles: () => [],
  };
  const magpie = {
    dispose: () => {
      disposed += 1;
    },
  };
  const runtime = {
    configDir: path.join(root, 'config'),
    catalog: { byId: new Map(), adapters: [] },
    publicAdapters: [],
    errors: [],
    shellAdapter: {},
  };
  try {
    await assert.rejects(
      startServer({
        host: '127.0.0.1',
        port,
        token: '',
        initialPane: false,
        processScan: false,
        runtime,
        paneManager: manager,
        magpieManager: magpie,
        env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
        logger: { warn() {}, error() {} },
      }),
      (err) => err?.code === 'EADDRINUSE',
    );
    assert.equal(started, 1);
    assert.equal(closed, 1, 'manager must be closed when listen fails');
    assert.equal(disposed, 1, 'Magpie must be disposed when listen fails');
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('websocket presence broadcasts connected clients and recent pane input to peers', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-presence-api-'));
  let handle = null;
  let ws1 = null;
  let ws2 = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir: path.join(root, 'config'),
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    const wsUrl = `${handle.baseUrl.replace(/^http/, 'ws')}/ws`;
    const openClient = () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const messages = [];
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          messages.push(msg);
          ws.emit('msg', msg);
        });
        ws.once('open', () => resolve({ ws, messages }));
        ws.once('error', reject);
      });
    const waitMsg = (client, predicate, timeoutMs = 4000) =>
      new Promise((resolve, reject) => {
        const existing = client.messages.find(predicate);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => {
          client.ws.off('msg', onMsg);
          reject(new Error('timeout waiting for websocket message'));
        }, timeoutMs);
        const onMsg = (msg) => {
          if (!predicate(msg)) return;
          clearTimeout(timer);
          client.ws.off('msg', onMsg);
          resolve(msg);
        };
        client.ws.on('msg', onMsg);
      });

    const c1 = await openClient();
    ws1 = c1.ws;
    const hello1 = await waitMsg(c1, (m) => m.type === 'hello');
    assert.equal(typeof hello1.clientId, 'string');
    c1.ws.send(JSON.stringify({ type: 'attach', seqs: {} }));
    await waitMsg(c1, (m) => m.type === 'sync');

    const c2 = await openClient();
    ws2 = c2.ws;
    await waitMsg(c2, (m) => m.type === 'hello');
    c2.ws.send(JSON.stringify({ type: 'attach', seqs: {} }));
    await waitMsg(c2, (m) => m.type === 'sync');

    const presence = await waitMsg(c1, (m) => m.type === 'presence' && m.clients?.length === 2);
    assert.equal(presence.clients.length, 2);
    const ids = presence.clients.map((item) => item.id).sort();
    assert.deepEqual(ids, [hello1.clientId, (await waitMsg(c2, (m) => m.type === 'hello')).clientId].sort());

    // Sending input for a non-existent pane still marks the client as active on it
    // in presence (input itself is rejected by the manager).
    c1.ws.send(JSON.stringify({ type: 'input', paneId: 'p1', data: 'a' }));
    const active = await waitMsg(c2, (m) => m.type === 'presence' && m.activeInputs?.some((entry) => entry.paneId === 'p1'));
    assert.equal(active.activeInputs[0].clientId, hello1.clientId);
    await sleep(50);
  } finally {
    try {
      ws1?.close();
      ws2?.close();
    } catch {
      // ignore
    }
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
