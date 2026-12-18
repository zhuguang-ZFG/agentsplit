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

test('Magpie API exposes logs, batch provider tests, plugin install/remove and profile rename', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-magpie-api-'));
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(path.join(xdg, 'magpie'), { recursive: true });
  fs.writeFileSync(
    path.join(xdg, 'magpie', 'providers.json'),
    JSON.stringify({
      providers: [
        { id: 'api-one', name: 'API One', chat: 'https://one.example/v1', key: 'secret-one', models: ['m1'] },
        { id: 'api-two', name: 'API Two', chat: 'https://two.example/v1', key: 'secret-two', models: ['m2'] },
      ],
    }),
  );
  fs.writeFileSync(path.join(xdg, 'magpie', 'profiles.json'), JSON.stringify({ work: {} }));
  const magpieBin = path.join(root, process.platform === 'win32' ? 'magpie.exe' : 'magpie');
  fs.writeFileSync(magpieBin, '');
  if (process.platform !== 'win32') fs.chmodSync(magpieBin, 0o755);
  const cliCalls = [];
  const magpieCliRun = async (command, args) => {
    cliCalls.push(args);
    if (args[0] === 'provider' && args[1] === 'test') return { stdout: `✓ ${args[2]} ok`, stderr: '' };
    if (args[0] === 'plugin') return { stdout: `plugin ${args[1]} ok`, stderr: '' };
    if (args[0] === 'rename') return { stdout: 'renamed', stderr: '' };
    return { stdout: 'ok', stderr: '' };
  };
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir: path.join(root, 'config'),
      env: {
        ...process.env,
        AGENTSPLIT_MAGPIE_AUTOSTART: '0',
        AGENTSPLIT_MAGPIE: magpieBin,
        XDG_CONFIG_HOME: xdg,
      },
      magpieCliRun,
      logger: { warn() {}, error() {} },
    });
    const status = await api(handle.baseUrl, '/api/magpie/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.autoRestart, true);
    assert.equal(status.data.autoStart, false);
    assert.match(status.data.logFile, /magpie\.log$/);

    const logs = await api(handle.baseUrl, '/api/magpie/logs?lines=20');
    assert.equal(logs.status, 200);
    assert.ok(Array.isArray(logs.data.lines));
    assert.equal(logs.data.logFile, status.data.logFile);

    const tested = await api(handle.baseUrl, '/api/magpie/provider', {
      method: 'POST',
      body: { action: 'test-all' },
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.data.total, 2);
    assert.equal(tested.data.passed, 2);
    assert.equal(tested.data.failed, 0);
    assert.deepEqual(cliCalls.filter((args) => args[1] === 'test').length, 2);

    const added = await api(handle.baseUrl, '/api/magpie/plugin', {
      method: 'POST',
      body: { action: 'add', spec: 'npm:demo-plugin' },
    });
    assert.equal(added.status, 200);
    assert.equal(added.data.action, 'add');
    const removed = await api(handle.baseUrl, '/api/magpie/plugin', {
      method: 'POST',
      body: { action: 'rm', spec: 'demo-plugin' },
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.action, 'rm');
    const autoUpdate = await api(handle.baseUrl, '/api/magpie/plugin', {
      method: 'POST',
      body: { action: 'autoupdate', spec: 'demo-plugin', mode: 'off' },
    });
    assert.equal(autoUpdate.status, 200);
    assert.equal(autoUpdate.data.mode, 'off');
    const badPlugin = await api(handle.baseUrl, '/api/magpie/plugin', {
      method: 'POST',
      body: { action: 'add', spec: '--bad' },
    });
    assert.equal(badPlugin.status, 400);

    const renamed = await api(handle.baseUrl, '/api/magpie/profile', {
      method: 'POST',
      body: { action: 'rename', name: 'work', newName: 'work-2' },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.action, 'rename');
    assert.equal(renamed.data.newName, 'work-2');
    assert.ok(cliCalls.some((args) => args[0] === 'rename' && args[1] === 'work' && args[2] === 'work-2'));
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
