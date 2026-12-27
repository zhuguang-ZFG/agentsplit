import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  handleRemoteWorkspaces,
  listRemoteWorkspaces,
  REMOTE_WORKSPACES_VERSION,
  saveRemoteWorkspace,
} from '../src/remote-workspaces.js';
import { buildRemoteSpawnSpec, normalizeRemoteTarget } from '../src/remote-terminals.js';
import { normalizeSettings } from '../src/settings.js';
import { startServer } from '../src/server.js';

function makeDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-remote-workspaces-')));
}

function makeHandler(configDir) {
  return async function request(requestPath, method = 'GET', body) {
    const url = new URL(`http://localhost${requestPath}`);
    let response;
    const handled = await handleRemoteWorkspaces({
      pathname: url.pathname,
      method,
      url,
      req: {},
      res: {},
      configDir,
      readJsonBody: async () => body,
      sendJson: (_res, status, data) => { response = { status, data }; },
      log: { warn() {} },
    });
    assert.equal(handled, true);
    assert.ok(response);
    return response;
  };
}

test('SSH targets support a quoted remote working directory', () => {
  const ssh = normalizeRemoteTarget({ kind: 'ssh', host: 'example.com', user: 'deploy', cwd: '/srv/app' });
  assert.deepEqual(ssh, { kind: 'ssh', host: 'example.com', user: 'deploy', port: null, identityFile: '', cwd: '/srv/app' });
  const spec = buildRemoteSpawnSpec(ssh, { env: { AGENTSPLIT_SSH: '/usr/bin/ssh' } });
  assert.equal(spec.file, '/usr/bin/ssh');
  assert.deepEqual(spec.args, [
    '-t',
    'deploy@example.com',
    'cd -- \'/srv/app\' && exec "${SHELL:-/bin/sh}" -l',
  ]);

  const quoted = normalizeRemoteTarget({ kind: 'ssh', host: 'example.com', cwd: "/srv/a'b" });
  const quotedSpec = buildRemoteSpawnSpec(quoted, { env: {} });
  assert.equal(quotedSpec.args.at(-1), 'cd -- \'/srv/a\'\\\'\'b\' && exec "${SHELL:-/bin/sh}" -l');

  assert.throws(() => normalizeRemoteTarget({ kind: 'ssh', host: 'example.com', cwd: 'relative/path' }), (err) => err.code === 'INVALID_REMOTE');
  assert.throws(() => normalizeRemoteTarget({ kind: 'ssh', host: 'example.com', cwd: '/bad\npath' }), (err) => err.code === 'INVALID_REMOTE');

  const settings = normalizeSettings({ sshHosts: [{ name: 'Dev', host: 'example.com', user: 'deploy', cwd: '/srv/app' }] });
  assert.equal(settings.sshHosts.length, 1);
  assert.equal(settings.sshHosts[0].cwd, '/srv/app');
});

test('remote workspace store saves, dedupes, removes and quarantines corrupt data', async () => {
  const root = makeDir();
  try {
    const request = makeHandler(root);
    const empty = await request('/api/remote-workspaces');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.workspaces, []);

    const ssh = await request('/api/remote-workspaces', 'POST', {
      name: 'Backend',
      remote: { kind: 'ssh', host: 'example.com', user: 'deploy', cwd: '/srv/app' },
    });
    assert.equal(ssh.status, 200);
    assert.match(ssh.data.workspace.id, /^rw_/);
    assert.equal(ssh.data.workspace.name, 'Backend');
    assert.equal(ssh.data.workspace.remote.cwd, '/srv/app');
    assert.equal(ssh.data.workspaces.length, 1);

    const duplicate = await request('/api/remote-workspaces', 'POST', {
      name: 'Backend renamed',
      remote: { kind: 'ssh', host: 'example.com', user: 'deploy', cwd: '/srv/app' },
    });
    assert.equal(duplicate.data.workspace.id, ssh.data.workspace.id);
    assert.equal(duplicate.data.workspace.name, 'Backend renamed');
    assert.equal(duplicate.data.workspaces.length, 1);

    const docker = await request('/api/remote-workspaces', 'POST', {
      remote: { kind: 'docker', container: 'dev-box', workdir: '/workspace', shell: '/bin/bash', user: 'root' },
    });
    assert.equal(docker.status, 200);
    assert.equal(docker.data.workspace.name, 'Docker · dev-box');
    assert.equal(docker.data.workspaces.length, 2);

    const bad = await request('/api/remote-workspaces', 'POST', { remote: { kind: 'ssh', host: 'bad host' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.code, 'INVALID_REMOTE');

    const listed = await request('/api/remote-workspaces');
    assert.equal(listed.data.workspaces.length, 2);
    const removed = await request(`/api/remote-workspaces?id=${encodeURIComponent(ssh.data.workspace.id)}`, 'DELETE');
    assert.equal(removed.status, 200);
    assert.equal(removed.data.deleted, true);
    assert.equal(removed.data.workspaces.length, 1);
    const removedByPath = await request(`/api/remote-workspaces/${encodeURIComponent(docker.data.workspace.id)}`, 'DELETE');
    assert.equal(removedByPath.data.workspaces.length, 0);

    const file = path.join(root, 'remote-workspaces.json');
    await saveRemoteWorkspace(file, { name: 'Persisted', remote: { kind: 'ssh', host: 'box.local', cwd: '/work' } }, { log: { warn() {} } });
    assert.equal((await listRemoteWorkspaces(file, { log: { warn() {} } })).workspaces[0].name, 'Persisted');
    fs.writeFileSync(file, 'corrupt');
    assert.deepEqual((await listRemoteWorkspaces(file, { log: { warn() {} } })).workspaces, []);
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('remote-workspaces.json.corrupt-')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server exposes saved remote workspaces through the workbench route', { timeout: 30000 }, async () => {
  const root = makeDir();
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
    const saved = await fetch(`${handle.baseUrl}/api/remote-workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Remote API', remote: { kind: 'docker', container: 'api-box', workdir: '/workspace' } }),
    });
    assert.equal(saved.status, 200);
    const savedData = await saved.json();
    assert.equal(savedData.workspace.remote.container, 'api-box');
    const listed = await (await fetch(`${handle.baseUrl}/api/remote-workspaces`)).json();
    assert.equal(listed.workspaces.length, 1);
    assert.equal(listed.workspaces[0].name, 'Remote API');
    const deleted = await fetch(`${handle.baseUrl}/api/remote-workspaces?id=${encodeURIComponent(savedData.workspace.id)}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).workspaces.length, 0);
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses future-version and oversized workspace files without quarantining or overwriting them', async () => {
  const root = makeDir();
  const file = path.join(root, 'remote-workspaces.json');
  try {
    const request = makeHandler(root);
    const future = `${JSON.stringify({ version: REMOTE_WORKSPACES_VERSION + 1, revision: 5, workspaces: [] })}\n`;
    fs.writeFileSync(file, future);
    for (const [method, body] of [
      ['GET'],
      ['POST', { name: 'Future', remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' } }],
    ]) {
      const response = await request('/api/remote-workspaces', method, body);
      assert.equal(response.status, 409);
      assert.equal(response.data.code, 'STORE_VERSION_AHEAD');
      assert.match(response.data.error, /拒绝覆盖/);
      assert.equal(fs.readFileSync(file, 'utf8'), future);
    }
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('remote-workspaces.json.corrupt-')), false);

    fs.writeFileSync(file, '{');
    fs.truncateSync(file, 32 * 1024 * 1024 + 1);
    const oversizedSize = fs.statSync(file).size;
    for (const [method, body] of [
      ['GET'],
      ['POST', { name: 'Oversized', remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' } }],
    ]) {
      const response = await request('/api/remote-workspaces', method, body);
      assert.equal(response.status, 413);
      assert.equal(response.data.code, 'STORE_TOO_LARGE');
      assert.equal(fs.statSync(file).size, oversizedSize);
    }
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('remote-workspaces.json.corrupt-')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
