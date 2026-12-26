import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  createMagpieManager,
  magpieQuota,
  magpieUsage,
  magpiePluginsList,
  setMagpiePluginState,
  updateMagpiePlugins,
  installMagpiePlugin,
  removeMagpiePlugin,
  setMagpiePluginAutoUpdate,
  testAllMagpieProviders,
  redactMagpieLogLine,
  listMagpieProviders,
  addMagpieProvider,
  updateMagpieProvider,
  deleteMagpieProvider,
  testMagpieProvider,
  listMagpieProfiles,
  magpieProfileAction,
  getProjectProfileBinding,
  setProjectProfileBinding,
  applyProjectProfileBinding,
  renameProjectProfileBindings,
  parseMagpieModels,
  probeMagpieGateway,
  readBundledVersion,
  resolveMagpieApiKey,
  resolveMagpieExecutable,
  resolveMagpieUrl,
  runMagpieCli,
  selectMagpieModel,
} from '../src/magpie.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-magpie-'));
}

function makeFakeChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killed = true;
    child.killSignals.push(signal || 'SIGTERM');
    setImmediate(() => child.emit('exit', 0, null));
    return true;
  };
  return child;
}

function makeGateway({ reachable = false, models = [] } = {}) {
  const state = {
    reachable,
    statusCode: 200,
    models: models.length
      ? models
      : [
          { id: 'deepseek/deepseek-chat' },
          { id: 'group/daily-coding' },
          { id: 'anthropic/claude-sonnet' },
        ],
  };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (!state.reachable) throw new Error('connect ECONNREFUSED');
    return {
      ok: state.statusCode >= 200 && state.statusCode < 300,
      status: state.statusCode,
      json: async () => ({ object: 'list', data: state.models }),
    };
  };
  return { state, calls, fetchImpl };
}

test('resolveMagpieExecutable prefers override, then bundled resources, then PATH', () => {
  const root = makeTempDir();
  try {
    const repoRoot = path.join(root, 'repo');
    const resourcesPath = path.join(root, 'resources');
    const bundled = path.join(resourcesPath, 'magpie', 'win32-x64', 'magpie.exe');
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.writeFileSync(bundled, '');
    fs.writeFileSync(
      path.join(resourcesPath, 'magpie', 'version.json'),
      JSON.stringify({ version: '0.1.6649' }),
    );
    const repoBundled = path.join(repoRoot, 'assets', 'magpie', 'win32-x64', 'magpie.exe');
    fs.mkdirSync(path.dirname(repoBundled), { recursive: true });
    fs.writeFileSync(repoBundled, '');

    assert.deepEqual(
      resolveMagpieExecutable({ env: {}, platform: 'win32', arch: 'x64', resourcesPath, repoRoot }),
      { path: bundled, bundled: true },
    );
    assert.equal(readBundledVersion({ resourcesPath, repoRoot }), '0.1.6649');

    const override = path.join(root, 'custom-magpie.exe');
    fs.writeFileSync(override, '');
    assert.deepEqual(
      resolveMagpieExecutable({
        env: { AGENTSPLIT_MAGPIE: override },
        platform: 'win32',
        arch: 'x64',
        resourcesPath,
        repoRoot,
      }),
      { path: override, bundled: false },
    );

    const emptyRepo = path.join(root, 'empty-repo');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const pathExe = path.join(binDir, 'magpie.exe');
    fs.writeFileSync(pathExe, '');
    assert.deepEqual(
      resolveMagpieExecutable({
        env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
        platform: 'win32',
        arch: 'x64',
        resourcesPath: path.join(root, 'empty-resources'),
        repoRoot: emptyRepo,
      }),
      { path: pathExe, bundled: false },
    );
    assert.equal(
      resolveMagpieExecutable({
        env: { AGENTSPLIT_MAGPIE: path.join(root, 'missing.exe'), PATH: '' },
        platform: 'win32',
        arch: 'x64',
        resourcesPath: path.join(root, 'empty-resources'),
        repoRoot: emptyRepo,
      }),
      null,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveMagpieUrl derives the gateway URL from env overrides and MAGPIE_ADDR', () => {
  assert.equal(resolveMagpieUrl({}), 'http://127.0.0.1:3425');
  assert.equal(resolveMagpieUrl({ MAGPIE_ADDR: '127.0.0.1:4000' }), 'http://127.0.0.1:4000');
  assert.equal(resolveMagpieUrl({ MAGPIE_ADDR: '0.0.0.0:3425' }), 'http://127.0.0.1:3425');
  assert.equal(resolveMagpieUrl({ AGENTSPLIT_MAGPIE_URL: 'http://127.0.0.1:5000/' }), 'http://127.0.0.1:5000');
  assert.equal(
    resolveMagpieUrl({ AGENTSPLIT_MAGPIE_URL: 'http://10.0.0.2:3425', MAGPIE_ADDR: '127.0.0.1:4000' }),
    'http://10.0.0.2:3425',
  );
  assert.equal(resolveMagpieUrl({ AGENTSPLIT_MAGPIE_URL: '127.0.0.1:5000/' }), 'http://127.0.0.1:5000');
});

test('resolveMagpieApiKey prefers env overrides and reads Magpie local-key files', () => {
  const root = makeTempDir();
  try {
    const home = path.join(root, 'home');
    const keyFile = path.join(home, '.config', 'magpie', 'local-key');
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, 'local-secret\n');
    assert.equal(resolveMagpieApiKey({ env: {}, home }), 'local-secret');
    assert.equal(resolveMagpieApiKey({ env: { MAGPIE_API_KEY: 'env-key' }, home }), 'env-key');
    assert.equal(
      resolveMagpieApiKey({ env: { AGENTSPLIT_MAGPIE_KEY: 'split-key', MAGPIE_API_KEY: 'env-key' }, home }),
      'split-key',
    );
    assert.equal(resolveMagpieApiKey({ env: {}, home: path.join(root, 'empty') }), 'magpie');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseMagpieModels and probeMagpieGateway classify groups/providers and report errors', async () => {
  const parsed = parseMagpieModels({
    data: [
      { id: 'group/daily' },
      { id: 'deepseek/deepseek-chat' },
      { id: 'anthropic/claude-sonnet' },
      { id: 'bare-model' },
    ],
  });
  assert.equal(parsed.count, 4);
  assert.deepEqual(parsed.groups, ['group/daily']);
  assert.deepEqual(parsed.providers, ['anthropic', 'deepseek']);
  assert.deepEqual(parsed.sample, ['group/daily', 'deepseek/deepseek-chat', 'anthropic/claude-sonnet', 'bare-model']);

  const gateway = makeGateway({ reachable: true });
  const ok = await probeMagpieGateway({ url: 'http://127.0.0.1:3425', fetchImpl: gateway.fetchImpl });
  assert.equal(ok.reachable, true);
  assert.equal(ok.models.count, 3);
  assert.equal(gateway.calls[0].url, 'http://127.0.0.1:3425/v1/models');
  assert.equal(gateway.calls[0].options.headers.Authorization, 'Bearer magpie');

  const withKey = await probeMagpieGateway({
    url: 'http://127.0.0.1:3425',
    fetchImpl: gateway.fetchImpl,
    apiKey: 'local-secret',
  });
  assert.equal(withKey.reachable, true);
  assert.equal(gateway.calls[1].options.headers.Authorization, 'Bearer local-secret');

  gateway.state.statusCode = 403;
  const denied = await probeMagpieGateway({ url: 'http://127.0.0.1:3425', fetchImpl: gateway.fetchImpl });
  assert.equal(denied.reachable, false);
  assert.equal(denied.status, 403);
  assert.equal(denied.authRequired, true);
  assert.match(denied.error, /拒绝访问/);

  gateway.state.statusCode = 200;
  const refused = await probeMagpieGateway({
    url: 'http://127.0.0.1:3425',
    fetchImpl: async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  });
  assert.equal(refused.reachable, false);
  assert.match(refused.error, /超时/);
});

test('manager starts the bundled CLI, probes the gateway, parses the web link and stops it', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const gateway = makeGateway();
    const spawnCalls = [];
    const spawn = (command, args, options) => {
      const child = makeFakeChild(7777);
      spawnCalls.push({ command, args, options, child });
      queueMicrotask(() => {
        gateway.state.reachable = true;
        child.stdout.write('● magpie gateway on http://127.0.0.1:3425\n');
        child.stdout.write('● magpie web on http://127.0.0.1:60001/?k=test-token\n');
      });
      const originalKill = child.kill;
      child.kill = (signal) => {
        gateway.state.reachable = false;
        return originalKill(signal);
      };
      return child;
    };
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      resourcesPath: path.join(root, 'empty-resources'),
      fetchImpl: gateway.fetchImpl,
      spawn,
      timeoutMs: 1500,
    });

    const initial = await manager.status();
    assert.equal(initial.available, true);
    assert.equal(initial.bundled, false);
    assert.equal(initial.executable, exe);
    assert.equal(initial.url, 'http://127.0.0.1:3425');
    assert.equal(initial.running, false);
    assert.equal(initial.managed, false);

    const started = await manager.start();
    assert.equal(started.running, true);
    assert.equal(started.managed, true);
    assert.equal(started.pid, 7777);
    assert.equal(started.webUrl, 'http://127.0.0.1:60001/?k=test-token');
    assert.ok(started.logs.some((line) => line.includes('magpie web on http://127.0.0.1:60001/?k=<redacted>')));
    assert.equal(started.logs.some((line) => line.includes('test-token')), false);
    assert.equal(started.models.count, 3);
    assert.deepEqual(started.models.groups, ['group/daily-coding']);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].command, exe);
    assert.deepEqual(spawnCalls[0].args, ['serve', '--web=127.0.0.1:0']);

    const again = await manager.start();
    assert.equal(again.running, true);
    assert.equal(spawnCalls.length, 1);

    const stopped = await manager.stop();
    assert.equal(stopped.running, false);
    assert.equal(stopped.managed, false);
    assert.equal(stopped.webUrl, null);
    assert.equal(stopped.error, null);
    assert.equal(spawnCalls[0].child.killed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager reuses an external gateway without spawning and refuses to stop it', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const gateway = makeGateway({ reachable: true });
    let spawnCount = 0;
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      spawn: () => {
        spawnCount++;
        return makeFakeChild();
      },
    });
    const started = await manager.start();
    assert.equal(started.running, true);
    assert.equal(started.managed, false);
    assert.equal(started.webUrl, null);
    assert.equal(spawnCount, 0);

    const stopped = await manager.stop();
    assert.equal(stopped.running, true);
    assert.equal(stopped.managed, false);
    assert.equal(stopped.external, true);
    assert.equal(spawnCount, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager stop cancels an in-flight start before spawning', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    let release = null;
    let fetchCalls = 0;
    const fetchImpl = () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return new Promise((resolve, reject) => {
          release = reject;
        });
      }
      return Promise.reject(new Error('connect ECONNREFUSED'));
    };
    let spawns = 0;
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      resourcesPath: path.join(root, 'empty-resources'),
      fetchImpl,
      spawn: () => {
        spawns += 1;
        return makeFakeChild();
      },
      timeoutMs: 1000,
    });
    const startOutcome = manager.start({ waitMs: 5000 }).then(
      () => null,
      (err) => err,
    );
    const deadline = Date.now() + 2000;
    while (!release && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(typeof release, 'function');
    const stopPromise = manager.stop();
    release(new Error('probe interrupted'));
    const err = await startOutcome;
    assert.equal(err?.code, 'MAGPIE_STOPPED');
    const stopped = await stopPromise;
    assert.equal(stopped.running, false);
    assert.equal(stopped.starting, false);
    assert.equal(spawns, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager stop cancels an in-flight start and kills its spawned child', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const gateway = makeGateway();
    const children = [];
    const spawn = () => {
      const child = makeFakeChild(7100 + children.length);
      children.push(child);
      const originalKill = child.kill;
      child.kill = (signal) => {
        gateway.state.reachable = false;
        return originalKill(signal);
      };
      return child;
    };
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      resourcesPath: path.join(root, 'empty-resources'),
      fetchImpl: gateway.fetchImpl,
      spawn,
      timeoutMs: 1000,
    });
    const startOutcome = manager.start({ waitMs: 5000 }).then(
      () => null,
      (err) => err,
    );
    const deadline = Date.now() + 2000;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(children.length, 1);
    const stopPromise = manager.stop();
    const err = await startOutcome;
    assert.equal(err?.code, 'MAGPIE_STOPPED');
    const stopped = await stopPromise;
    assert.equal(stopped.running, false);
    assert.equal(stopped.managed, false);
    assert.equal(children[0].killed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runMagpieCli timeout terminates an interactive CLI process', { timeout: 10000 }, async () => {
  const started = Date.now();
  await assert.rejects(
    runMagpieCli(process.execPath, ['-e', 'process.stdin.resume(); setTimeout(() => {}, 30000)'], {
      timeout: 300,
      input: 'secret\n',
    }),
    (err) => err.code === 'ETIMEDOUT' && err.killed === true && /CLI timeout/.test(err.message),
  );
  assert.ok(Date.now() - started < 5000, 'timeout must settle promptly');
});

test('manager does not send the local Magpie key to a remote gateway URL', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const localKeyDir = path.join(root, '.config', 'magpie');
    fs.mkdirSync(localKeyDir, { recursive: true });
    fs.writeFileSync(path.join(localKeyDir, 'local-key'), 'local-secret\n');
    const gateway = makeGateway({ reachable: false });
    const manager = createMagpieManager({
      env: {
        USERPROFILE: root,
        HOME: root,
        AGENTSPLIT_MAGPIE: exe,
        AGENTSPLIT_MAGPIE_URL: 'http://192.168.1.20:3425',
      },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      spawn: () => makeFakeChild(),
      timeoutMs: 1000,
    });
    await assert.rejects(
      manager.start({ waitMs: 1000 }),
      (err) => err.status === 400 && err.code === 'MAGPIE_REMOTE',
    );
    assert.ok(gateway.calls.length > 0);
    for (const call of gateway.calls) {
      assert.equal(call.options.headers.Authorization, undefined);
    }

    // An explicitly configured remote key is still sent.
    const gateway2 = makeGateway({ reachable: false });
    const manager2 = createMagpieManager({
      env: {
        USERPROFILE: root,
        HOME: root,
        AGENTSPLIT_MAGPIE: exe,
        AGENTSPLIT_MAGPIE_URL: 'http://192.168.1.20:3425',
        AGENTSPLIT_MAGPIE_KEY: 'explicit-remote-key',
      },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway2.fetchImpl,
      spawn: () => makeFakeChild(),
      timeoutMs: 1000,
    });
    await assert.rejects(manager2.start({ waitMs: 1000 }), (err) => err.status === 400 && err.code === 'MAGPIE_REMOTE');
    assert.equal(gateway2.calls[0].options.headers.Authorization, 'Bearer explicit-remote-key');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager reports missing executable, remote URLs and early exits as errors', async () => {
  const root = makeTempDir();
  try {
    const noExeManager = createMagpieManager({
      env: { PATH: '', AGENTSPLIT_MAGPIE: path.join(root, 'missing.exe') },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      resourcesPath: path.join(root, 'empty-resources'),
      fetchImpl: makeGateway().fetchImpl,
      spawn: () => makeFakeChild(),
      timeoutMs: 1000,
    });
    await assert.rejects(
      noExeManager.start({ waitMs: 1000 }),
      (err) => err.status === 400 && err.code === 'MAGPIE_UNAVAILABLE',
    );

    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const remoteManager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe, AGENTSPLIT_MAGPIE_URL: 'http://192.168.1.20:3425' },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: makeGateway().fetchImpl,
      spawn: () => makeFakeChild(),
      timeoutMs: 1000,
    });
    await assert.rejects(
      remoteManager.start({ waitMs: 1000 }),
      (err) => err.status === 400 && err.code === 'MAGPIE_REMOTE',
    );

    const failingManager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: makeGateway().fetchImpl,
      spawn: () => {
        const child = makeFakeChild();
        child.stderr.write('bind: address already in use\n');
        setImmediate(() => child.emit('exit', 1, null));
        return child;
      },
      timeoutMs: 1000,
    });
    await assert.rejects(
      failingManager.start({ waitMs: 1000 }),
      (err) => err.status === 502 && err.code === 'MAGPIE_START_FAILED',
    );
    const failedStatus = await failingManager.status();
    assert.equal(failedStatus.running, false);
    assert.match(failedStatus.error, /退出码 1|启动后退出/);
    assert.ok(failedStatus.logs.some((line) => line.includes('address already in use')));

    let disposedSpawn = 0;
    const disposedManager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: makeGateway().fetchImpl,
      spawn: () => {
        disposedSpawn++;
        return makeFakeChild();
      },
    });
    disposedManager.dispose();
    await assert.rejects(
      disposedManager.start({ waitMs: 1000 }),
      (err) => err.status === 503 && err.code === 'MAGPIE_DISPOSED',
    );
    assert.equal(disposedSpawn, 0);

    let authSpawn = 0;
    const authManager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
      spawn: () => {
        authSpawn++;
        return makeFakeChild();
      },
    });
    await assert.rejects(
      authManager.start({ waitMs: 1000 }),
      (err) => err.status === 403 && err.code === 'MAGPIE_AUTH_REQUIRED',
    );
    assert.equal(authSpawn, 0);
    const authStatus = await authManager.status();
    assert.equal(authStatus.running, false);
    assert.equal(authStatus.authRequired, true);
    assert.match(authStatus.error, /访问被拒绝/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('magpieQuota, magpieUsage and selectMagpieModel invoke the CLI and validate inputs', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const calls = [];
    const run = async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'quota') {
        return {
          stdout: JSON.stringify([
            {
              provider: 'kiro',
              name: 'Kiro',
              kind: 'subscription',
              user: 'Kiro account',
              windows: [{ label: '5h', used: 2, limit: 5, resetsAt: '2026-01-01T00:00:00Z' }],
              error: 'sign-in expired',
            },
          ]),
          stderr: 'log line on stderr',
        };
      }
      if (args[0] === 'usage') {
        return { stdout: '\x1b[32mno calls last 7 days\x1b[0m\n', stderr: '' };
      }
      return { stdout: 'Claude Code → deepseek/deepseek-chat\n', stderr: '' };
    };
    const quota = await magpieQuota({ env: {}, executable: exe, run });
    assert.equal(quota.available, true);
    assert.equal(quota.error, null);
    assert.equal(quota.entries.length, 1);
    assert.equal(quota.entries[0].name, 'Kiro');
    assert.equal(quota.entries[0].windows[0].used, 2);
    assert.equal(calls[0].args.join(' '), 'quota --json');

    const usage = await magpieUsage({ env: {}, executable: exe, run, range: '7d' });
    assert.equal(usage.available, true);
    assert.equal(usage.text, 'no calls last 7 days');
    assert.equal(calls[1].args.join(' '), 'usage 7d');

    const selected = await selectMagpieModel({
      env: {},
      executable: exe,
      run,
      agent: 'claude',
      model: 'deepseek/deepseek-chat',
    });
    assert.equal(selected.ok, true);
    assert.equal(selected.agent, 'claude');
    assert.equal(selected.model, 'deepseek/deepseek-chat');
    assert.deepEqual(calls[2].args, ['claude', 'deepseek/deepseek-chat']);

    await assert.rejects(
      selectMagpieModel({ env: {}, executable: exe, run, agent: 'bad agent', model: 'x' }),
      (err) => err.status === 400 && err.code === 'INVALID_AGENT',
    );
    await assert.rejects(
      selectMagpieModel({ env: {}, executable: exe, run, agent: 'claude', model: 'bad model' }),
      (err) => err.status === 400 && err.code === 'INVALID_MODEL',
    );
    const failingRun = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'failed to update config' });
    };
    await assert.rejects(
      selectMagpieModel({ env: {}, executable: exe, run: failingRun, agent: 'claude', model: 'm' }),
      (err) => err.status === 502 && err.code === 'MAGPIE_MODEL_FAILED' && /failed to update config/.test(err.message),
    );
    const failingQuota = await magpieQuota({
      env: {},
      executable: exe,
      run: async () => {
        throw Object.assign(new Error('exit 1'), { stderr: 'quota unavailable' });
      },
    });
    assert.equal(failingQuota.available, true);
    assert.deepEqual(failingQuota.entries, []);
    assert.match(failingQuota.error, /quota unavailable/);
    const failingUsage = await magpieUsage({
      env: {},
      executable: exe,
      run: async () => {
        throw Object.assign(new Error('exit 1'), { stderr: 'usage unavailable' });
      },
    });
    assert.match(failingUsage.error, /usage unavailable/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('magpiePluginsList, setMagpiePluginState and updateMagpiePlugins manage community plugins', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const calls = [];
    const run = async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            loaded: [{ spec: '@magpie-community/foo@latest', provides: ['foo'] }],
            middleware: {},
            plugins: [
              { spec: '@magpie-community/foo@latest', addedAt: '2026-01-01T00:00:00Z' },
              { spec: '@magpie-community/bar@latest', addedAt: '2026-01-02T00:00:00Z' },
            ],
            providers: [
              { id: 'foo', name: 'Foo', spec: '@magpie-community/foo@latest', methods: [{ label: 'Login', labels: { zh: '登录' } }] },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'plugin' && args[1] === 'dump') {
        return {
          stdout: JSON.stringify({
            file: '/tmp/plugins.yml',
            preset: 'all',
            plugins: [
              { id: 'budget', enabled: true, state: 'active', source: 'default' },
              { id: 'warmups', enabled: false, state: 'off', source: 'default' },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'plugins') {
        return { stdout: '\x1b[32m@magpie-community/foo@latest  on\x1b[0m\n@magpie-community/bar@latest  off\n', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'off') return { stdout: 'disabled', stderr: '' };
      if (args[0] === 'plugin' && args[1] === 'on') return { stdout: 'enabled', stderr: '' };
      if (args[0] === 'plugin' && args[1] === 'update') return { stdout: 'updated', stderr: '' };
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    };
    const info = await magpiePluginsList({ env: {}, executable: exe, run });
    assert.equal(info.available, true);
    assert.equal(info.error, null);
    assert.equal(info.installed.length, 2);
    assert.equal(info.installed[0].enabled, true);
    assert.equal(info.installed[0].loaded, true);
    assert.deepEqual(info.installed[0].provides, ['foo']);
    assert.equal(info.installed[1].enabled, false);
    assert.equal(info.builtins.find((item) => item.id === 'budget').enabled, true);
    assert.equal(info.builtins.find((item) => item.id === 'warmups').enabled, false);
    assert.equal(info.providers[0].id, 'foo');
    assert.equal(info.providers[0].methods[0], '登录');

    const off = await setMagpiePluginState({ env: {}, executable: exe, run, action: 'off', spec: '@magpie-community/foo@latest' });
    assert.equal(off.ok, true);
    assert.equal(off.action, 'off');
    const on = await setMagpiePluginState({ env: {}, executable: exe, run, action: 'on', spec: '@magpie-community/bar@latest' });
    assert.equal(on.ok, true);
    await assert.rejects(
      setMagpiePluginState({ env: {}, executable: exe, run, action: 'rm', spec: 'foo' }),
      (err) => err.status === 400 && err.code === 'INVALID_PLUGIN_ACTION',
    );
    await assert.rejects(
      setMagpiePluginState({ env: {}, executable: exe, run, action: 'off', spec: '--bad' }),
      (err) => err.status === 400 && err.code === 'INVALID_PLUGIN',
    );
    const updated = await updateMagpiePlugins({ env: {}, executable: exe, run });
    assert.equal(updated.ok, true);
    assert.equal(updated.output, 'updated');

    const failingRun = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'plugin failed' });
    };
    await assert.rejects(
      setMagpiePluginState({ env: {}, executable: exe, run: failingRun, action: 'on', spec: 'foo' }),
      (err) => err.status === 502 && err.code === 'MAGPIE_PLUGIN_FAILED' && /plugin failed/.test(err.message),
    );
    const failedList = await magpiePluginsList({ env: {}, executable: exe, run: failingRun });
    assert.equal(failedList.available, true);
    assert.match(failedList.error, /plugin failed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listMagpieProviders hides keys and provider CRUD/test invoke Magpie CLI safely', async () => {
  const root = makeTempDir();
  try {
    const xdg = path.join(root, 'xdg');
    const cfgDir = path.join(xdg, 'magpie');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'providers.json'),
      JSON.stringify({
        providers: [
          {
            id: 'existing',
            name: 'Existing',
            anthropic: 'https://existing.example.com',
            key: 'sk-existing-secret',
            models: ['claude-x'],
          },
        ],
      }),
    );
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const env = { XDG_CONFIG_HOME: xdg, AGENTSPLIT_MAGPIE: exe };
    const list = listMagpieProviders({ env });
    assert.equal(list.providers.length, 1);
    assert.equal(list.providers[0].protocol, 'anthropic');
    assert.equal(list.providers[0].baseUrl, 'https://existing.example.com');
    assert.equal(list.providers[0].hasKey, true);
    assert.equal(list.providers[0].modelCount, 1);
    assert.equal(JSON.stringify(list).includes('sk-existing-secret'), false);

    const calls = [];
    const run = async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'provider' && args[1] === 'add') return { stdout: `✓ added (${args[2]})\n`, stderr: '' };
      if (args[0] === 'provider' && args[1] === 'key') return { stdout: '✓ key set\n', stderr: '' };
      if (args[0] === 'provider' && args[1] === 'set') return { stdout: '✓ saved\n', stderr: '' };
      if (args[0] === 'provider' && args[1] === 'rm') return { stdout: '✓ removed\n', stderr: '' };
      if (args[0] === 'provider' && args[1] === 'test') return { stdout: '  ✗ chat dial tcp refused\n', stderr: '' };
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    const added = await addMagpieProvider({
      name: 'My Relay',
      protocol: 'responses',
      baseUrl: 'https://relay.example.com/v1/',
      apiKey: 'sk-new-secret',
      models: 'gpt-5, o3',
      env,
      run,
    });
    assert.equal(added.ok, true);
    assert.equal(added.provider.protocol, 'responses');
    assert.equal(added.provider.baseUrl, 'https://relay.example.com/v1');
    assert.equal(JSON.stringify(added).includes('sk-new-secret'), false);
    const addCall = calls.find((call) => call.args[1] === 'add');
    assert.ok(addCall.args.includes('responses=https://relay.example.com/v1'));
    assert.ok(addCall.args.includes('models=gpt-5,o3'));
    assert.ok(addCall.args.includes('key=__agentsplit_pending__'));
    assert.equal(addCall.args.some((arg) => arg.includes('sk-new-secret')), false);
    const addKeyCall = calls.find((call) => call.args[1] === 'key');
    assert.equal(addKeyCall.options.input, 'sk-new-secret\n');

    const updated = await updateMagpieProvider({
      id: 'existing',
      name: 'Renamed',
      baseUrl: 'https://existing2.example.com',
      apiKey: 'sk-rotated',
      models: 'claude-y',
      env,
      run,
    });
    assert.equal(updated.ok, true);
    const setCall = calls.find((call) => call.args[1] === 'set');
    assert.ok(setCall.args.includes('name=Renamed'));
    assert.ok(setCall.args.includes('anthropic=https://existing2.example.com'));
    assert.ok(setCall.args.includes('models=claude-y'));
    const rotated = calls.filter((call) => call.args[1] === 'key')[1];
    assert.equal(rotated.options.input, 'sk-rotated\n');

    const tested = await testMagpieProvider({ id: 'existing', env, run });
    assert.equal(tested.ok, false);
    assert.match(tested.output, /✗/);
    const deleted = await deleteMagpieProvider({ id: 'existing', env, run });
    assert.equal(deleted.ok, true);

    await assert.rejects(
      addMagpieProvider({ name: 'x', baseUrl: 'ftp://bad', apiKey: 'k', env, run }),
      (err) => err.code === 'INVALID_BASE_URL',
    );
    await assert.rejects(
      addMagpieProvider({ name: 'x', baseUrl: 'https://a.example', apiKey: '', env, run }),
      (err) => err.code === 'INVALID_API_KEY',
    );
    await assert.rejects(
      deleteMagpieProvider({ id: 'missing', env, run }),
      (err) => err.status === 404 && err.code === 'PROVIDER_NOT_FOUND',
    );

    const cleanup = [];
    const failKeyRun = async (command, args) => {
      cleanup.push(args);
      if (args[1] === 'add') return { stdout: '✓ added\n', stderr: '' };
      if (args[1] === 'key') throw Object.assign(new Error('failed'), { stderr: 'boom key=sk-fail-secret' });
      if (args[1] === 'rm') return { stdout: 'ok', stderr: '' };
      return { stdout: 'no provider', stderr: '' };
    };
    await assert.rejects(
      addMagpieProvider({
        name: 'Fail Relay',
        baseUrl: 'https://fail.example.com',
        apiKey: 'sk-fail-secret',
        env,
        run: failKeyRun,
      }),
      (err) => err.code === 'MAGPIE_PROVIDER_KEY_FAILED' && !err.message.includes('sk-fail-secret'),
    );
    assert.ok(cleanup.some((args) => args[1] === 'rm'));

    // When the CLI rollback also fails, the placeholder provider is removed from providers.json directly.
    let pendingId = '';
    const failAllRun = async (command, args) => {
      if (args[0] === 'provider' && args[1] === 'add') {
        pendingId = args[2];
        const providersFile = path.join(cfgDir, 'providers.json');
        const doc = JSON.parse(fs.readFileSync(providersFile, 'utf8'));
        doc.providers.push({ id: pendingId, name: 'Stuck Relay', chat: 'https://stuck.example.com', key: '__agentsplit_pending__' });
        fs.writeFileSync(providersFile, JSON.stringify(doc, null, 2), 'utf8');
        return { stdout: '✓ added\n', stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'key') throw Object.assign(new Error('failed'), { stderr: 'boom' });
      if (args[0] === 'provider' && args[1] === 'rm') throw new Error('rm unavailable');
      return { stdout: '', stderr: '' };
    };
    await assert.rejects(
      addMagpieProvider({
        name: 'Stuck Relay',
        baseUrl: 'https://stuck.example.com',
        apiKey: 'sk-stuck-secret',
        env,
        run: failAllRun,
      }),
      (err) => err.code === 'MAGPIE_PROVIDER_KEY_FAILED' && /已清理占位 Provider/.test(err.message),
    );
    assert.ok(pendingId);
    const providersAfter = JSON.parse(fs.readFileSync(path.join(cfgDir, 'providers.json'), 'utf8')).providers;
    assert.equal(providersAfter.some((item) => item.id === pendingId), false);
    assert.equal(providersAfter.some((item) => item.id === 'existing'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('profile actions and project profile binding persist and apply via magpie use', async () => {
  const root = makeTempDir();
  try {
    const xdg = path.join(root, 'xdg');
    const cfgDir = path.join(xdg, 'magpie');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'profiles.json'), JSON.stringify({ work: {}, home: {} }));
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const env = { XDG_CONFIG_HOME: xdg, AGENTSPLIT_MAGPIE: exe };
    const listed = listMagpieProfiles({ env });
    assert.deepEqual(
      listed.profiles.map((item) => item.name),
      ['home', 'work'],
    );
    const calls = [];
    const run = async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'use' && args[1] === 'missing') {
        throw Object.assign(new Error('failed'), { stderr: 'no profile missing' });
      }
      return { stdout: `✓ ${args[0]} ${args[1]}\n`, stderr: '' };
    };
    await magpieProfileAction({ action: 'save', name: 'new profile', env, run });
    await magpieProfileAction({ action: 'use', name: 'work', env, run });
    await magpieProfileAction({ action: 'rm', name: 'home', env, run });
    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ['save', 'new profile'],
        ['use', 'work'],
        ['rm', 'home'],
      ],
    );
    await magpieProfileAction({ action: 'rename', name: 'work', newName: 'work2', env, run });
    assert.deepEqual(calls.at(-1).args, ['rename', 'work', 'work2']);
    await assert.rejects(
      magpieProfileAction({ action: 'rename', name: 'work', newName: 'work', env, run }),
      (err) => err.code === 'INVALID_PROFILE_NAME',
    );
    await assert.rejects(
      magpieProfileAction({ action: 'rm', name: '-bad', env, run }),
      (err) => err.code === 'INVALID_PROFILE_NAME',
    );
    await assert.rejects(
      magpieProfileAction({ action: 'bogus', name: 'work', env, run }),
      (err) => err.code === 'INVALID_PROFILE_ACTION',
    );
    await assert.rejects(
      magpieProfileAction({ action: 'use', name: 'missing', env, run }),
      (err) => err.status === 502 && err.code === 'MAGPIE_PROFILE_FAILED',
    );

    const file = path.join(root, 'bindings.json');
    const projectPath = path.join(root, 'App');
    assert.equal(getProjectProfileBinding(file, projectPath, { platform: 'win32' }), null);
    setProjectProfileBinding(file, projectPath, 'work', { platform: 'win32' });
    const bound = getProjectProfileBinding(file, projectPath.toUpperCase(), { platform: 'win32' });
    assert.equal(bound.profile, 'work');
    renameProjectProfileBindings(file, 'work', 'work2');
    assert.equal(getProjectProfileBinding(file, projectPath, { platform: 'win32' }).profile, 'work2');
    const other = path.join(root, 'Other');
    assert.equal(getProjectProfileBinding(file, other, { platform: 'win32' }), null);
    const applied = await applyProjectProfileBinding({ file, projectPath, env, run, platform: 'win32' });
    assert.equal(applied.applied, true);
    assert.equal(applied.profile, 'work2');
    renameProjectProfileBindings(file, 'work2', 'work');
    setProjectProfileBinding(file, projectPath, null, { platform: 'win32' });
    assert.equal(getProjectProfileBinding(file, projectPath, { platform: 'win32' }), null);
    const none = await applyProjectProfileBinding({ file, projectPath, env, run, platform: 'win32' });
    assert.equal(none.applied, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('redactMagpieLogLine strips tokens and API keys from log output', () => {
  assert.equal(
    redactMagpieLogLine('web http://127.0.0.1:60001/?k=secret-token&x=1'),
    'web http://127.0.0.1:60001/?k=<redacted>&x=1',
  );
  assert.equal(redactMagpieLogLine('Authorization: Bearer abc.def-123'), 'Authorization: Bearer <redacted>');
  assert.equal(redactMagpieLogLine('key sk-1234567890abcdef'), 'key <redacted>');
  assert.equal(redactMagpieLogLine('api_key: "super-secret-value"'), 'api_key: "<redacted>"');
  assert.equal(redactMagpieLogLine('embit_abcdefghijklmnop'), '<redacted>');
});

test('manager writes redacted persistent logs, caches probes, and exposes logs', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const logFile = path.join(root, 'config', 'magpie.log');
    const gateway = makeGateway();
    let child = null;
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      logFile,
      probeCacheMs: 5000,
      spawn: () => {
        child = makeFakeChild(9999);
        queueMicrotask(() => {
          gateway.state.reachable = true;
          child.stdout.write('● magpie web on http://127.0.0.1:60003/?k=web-secret\n');
          child.stderr.write('Authorization: Bearer bearer-secret sk-1234567890abcdef\n');
        });
        const originalKill = child.kill;
        child.kill = (signal) => {
          gateway.state.reachable = false;
          return originalKill(signal);
        };
        return child;
      },
      timeoutMs: 1000,
    });
    const first = await manager.status();
    assert.equal(first.running, false);
    assert.equal(manager.setAutoStart(true), true);
    const started = await manager.start();
    assert.equal(started.running, true);
    assert.equal(started.logFile, logFile);
    const cached = await manager.status();
    assert.equal(cached.probeCached, true);
    const logText = fs.readFileSync(logFile, 'utf8');
    assert.match(logText, /magpie web on http:\/\/127\.0\.0\.1:60003\/\?k=<redacted>/);
    assert.equal(logText.includes('web-secret'), false);
    assert.equal(logText.includes('bearer-secret'), false);
    assert.equal(logText.includes('sk-1234567890abcdef'), false);
    const loaded = manager.getLogs({ lines: 100 });
    assert.equal(loaded.logFile, logFile);
    assert.ok(loaded.lines.some((line) => line.includes('magpie web on')));
    await manager.stop();
    manager.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager auto-restarts a healthy managed gateway after an unexpected exit', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const gateway = makeGateway();
    const children = [];
    const spawn = () => {
      const child = makeFakeChild(7000 + children.length);
      children.push(child);
      queueMicrotask(() => {
        gateway.state.reachable = true;
      });
      const originalKill = child.kill;
      child.kill = (signal) => {
        gateway.state.reachable = false;
        return originalKill(signal);
      };
      return child;
    };
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      spawn,
      restartDelaysMs: [20, 40],
      maxRestartAttempts: 3,
      timeoutMs: 1000,
    });
    const started = await manager.start();
    assert.equal(started.managed, true);
    assert.equal(children.length, 1);
    gateway.state.reachable = false;
    children[0].emit('exit', 1, null);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && children.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(children.length, 2);
    const restarted = await manager.status();
    assert.equal(restarted.managed, true);
    assert.equal(restarted.restartCount, 1);
    assert.ok(restarted.logs.some((line) => line.includes('自动重启')));
    await manager.stop();
    manager.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager stops auto-restarting after the retry limit during a crash loop', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const gateway = makeGateway();
    const children = [];
    const spawn = () => {
      const child = makeFakeChild(7400 + children.length);
      children.push(child);
      gateway.state.reachable = true;
      queueMicrotask(() => {
        child.stdout.write('● magpie web on http://127.0.0.1:60004/?k=test\n');
      });
      const originalKill = child.kill;
      child.kill = (signal) => {
        gateway.state.reachable = false;
        return originalKill(signal);
      };
      setTimeout(() => {
        gateway.state.reachable = false;
        child.emit('exit', 1, null);
      }, 80);
      return child;
    };
    const manager = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      spawn,
      restartDelaysMs: [10, 10, 10],
      maxRestartAttempts: 2,
      timeoutMs: 300,
    });
    await manager.start();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && children.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    let finalStatus = await manager.status();
    while (Date.now() < deadline && (finalStatus.running || finalStatus.restartCount < 2)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      finalStatus = await manager.status();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    finalStatus = await manager.status();
    assert.equal(children.length, 3);
    assert.equal(finalStatus.restartCount, 2);
    assert.equal(finalStatus.running, false);
    assert.match(finalStatus.error, /退出码 1|自动重启/);
    manager.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin install/remove/autoupdate helpers validate and invoke Magpie CLI', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const calls = [];
    const run = async (command, args) => {
      calls.push(args);
      return { stdout: `ok ${args.join(' ')}`, stderr: '' };
    };
    const env = { AGENTSPLIT_MAGPIE: exe };
    const installed = await installMagpiePlugin({ spec: 'npm:my-plugin', env, run });
    assert.equal(installed.ok, true);
    assert.deepEqual(calls.at(-1), ['plugin', 'add', 'npm:my-plugin']);
    const removed = await removeMagpiePlugin({ spec: 'my-plugin', env, run });
    assert.equal(removed.ok, true);
    assert.deepEqual(calls.at(-1), ['plugin', 'rm', 'my-plugin']);
    const auto = await setMagpiePluginAutoUpdate({ spec: 'my-plugin', mode: 'on', env, run });
    assert.equal(auto.mode, 'on');
    assert.deepEqual(calls.at(-1), ['plugin', 'autoupdate', 'my-plugin', 'on']);
    await assert.rejects(() => installMagpiePlugin({ spec: '--bad', env, run }), /不合法/);
    await assert.rejects(() => setMagpiePluginAutoUpdate({ spec: 'foo', mode: 'bogus', env, run }), /自动更新/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testAllMagpieProviders aggregates OK/failed provider tests', async () => {
  const root = makeTempDir();
  try {
    const xdg = path.join(root, 'xdg');
    fs.mkdirSync(path.join(xdg, 'magpie'), { recursive: true });
    fs.writeFileSync(
      path.join(xdg, 'magpie', 'providers.json'),
      JSON.stringify({
        providers: [
          { id: 'p-ok', name: 'OK', chat: 'https://ok.example/v1', key: 'k1', models: ['m1'] },
          { id: 'p-bad', name: 'Bad', chat: 'https://bad.example/v1', key: 'k2', models: ['m2'] },
        ],
      }),
    );
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const env = { AGENTSPLIT_MAGPIE: exe, XDG_CONFIG_HOME: xdg };
    const run = async (_command, args) => {
      assert.deepEqual(args.slice(0, 2), ['provider', 'test']);
      if (args[2] === 'p-bad') throw Object.assign(new Error('boom'), { stderr: 'failed network' });
      return { stdout: '✓ chat ok', stderr: '' };
    };
    const result = await testAllMagpieProviders({ env, run });
    assert.equal(result.total, 2);
    assert.equal(result.passed, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.ok, false);
    assert.equal(result.results.find((item) => item.id === 'p-ok').ok, true);
    assert.equal(result.results.find((item) => item.id === 'p-bad').ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manager autoStart respects AGENTSPLIT_MAGPIE_AUTOSTART=0', async () => {
  const root = makeTempDir();
  try {
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const gateway = makeGateway();
    let spawnCount = 0;
    const disabled = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      spawn: () => {
        spawnCount++;
        return makeFakeChild();
      },
    });
    const result = await disabled.autoStart();
    assert.equal(result.running, false);
    assert.equal(spawnCount, 0);

    let lastChild = null;
    const enabled = createMagpieManager({
      env: { AGENTSPLIT_MAGPIE: exe },
      platform: 'win32',
      arch: 'x64',
      repoRoot: path.join(root, 'empty'),
      fetchImpl: gateway.fetchImpl,
      spawn: () => {
        spawnCount++;
        lastChild = makeFakeChild(8888);
        queueMicrotask(() => {
          gateway.state.reachable = true;
          lastChild.stdout.write('● magpie web on http://127.0.0.1:60002/?k=abc\n');
        });
        const originalKill = lastChild.kill;
        lastChild.kill = (signal) => {
          gateway.state.reachable = false;
          return originalKill(signal);
        };
        return lastChild;
      },
      timeoutMs: 1000,
    });
    const started = await enabled.autoStart();
    assert.equal(started.running, true);
    assert.equal(started.managed, true);
    assert.equal(started.webUrl, 'http://127.0.0.1:60002/?k=abc');
    assert.equal(spawnCount, 1);
    enabled.dispose();
    assert.equal(lastChild.killed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
