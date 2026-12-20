import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  createAgentVersionService,
  defaultRunCommand,
  detectInstallSource,
  extractVersion,
  parseSelfUpdateOutput,
} from '../src/agent-versions.js';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';
import { startServer } from '../src/server.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-agentver-'));
}

function makeMockRuntime(adapters) {
  const byId = new Map(
    adapters.map((adapter) => [
      adapter.id,
      { id: adapter.id, name: adapter.name, update: adapter.update || null },
    ]),
  );
  return {
    publicAdapters: adapters.map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      glyph: adapter.glyph || 'A',
      color: adapter.color || '#60a5fa',
      command: adapter.command || adapter.id,
      installed: true,
      path: adapter.path,
    })),
    catalog: { byId },
  };
}

function makeMockAdapters() {
  return [
    {
      id: 'claude',
      name: 'Claude Code',
      command: 'claude',
      path: '/mock/npm/claude',
      update: { kind: 'npm', package: '@anthropic-ai/claude-code' },
    },
    {
      id: 'omp',
      name: 'Oh My Pi',
      command: 'omp',
      path: '/mock/omp',
      update: { kind: 'self', checkArgs: ['update', '--check'] },
    },
    {
      id: 'manual',
      name: 'Manual Tool',
      command: 'manual',
      path: '/mock/manual',
      update: null,
    },
  ];
}

function makeRunRecorder() {
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args: [...args] });
    if (command.endsWith('claude')) return { stdout: '2.1.351 (Claude Code)\n', stderr: '' };
    if (command.endsWith('omp')) {
      if (args[0] === 'update') {
        return { stdout: 'Current version: 19.8.0\nNew version available: 19.8.1\n', stderr: '' };
      }
      return { stdout: 'omp/19.8.0\n', stderr: '' };
    }
    return { stdout: 'manual 1.0.0\n', stderr: '' };
  };
  return { calls, run };
}

test('extractVersion, compareVersions and parseSelfUpdateOutput handle CLI formats', () => {
  assert.equal(extractVersion('2.1.351 (Claude Code)'), '2.1.351');
  assert.equal(extractVersion('codex-cli 0.178.0'), '0.178.0');
  assert.equal(extractVersion('opencode v2.5.1'), '2.5.1');
  assert.equal(extractVersion('omp/19.8.0'), '19.8.0');
  assert.equal(extractVersion('Embit 0.7.0'), '0.7.0');
  assert.equal(extractVersion('cursor 2026.12.04-3564be9'), '2026.12.04-3564be9');
  assert.equal(extractVersion('no version here'), null);

  assert.equal(compareVersions('2.1.352', '2.1.351'), 1);
  assert.equal(compareVersions('2.1.351', '2.1.351'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.10'), -1);

  assert.equal(parseSelfUpdateOutput('Current version: 19.8.0\nNew version available: 19.8.1'), '19.8.1');
  assert.equal(parseSelfUpdateOutput('Update available: 1.1.108 -> 1.2.0'), '1.2.0');
  assert.equal(parseSelfUpdateOutput('Already up to date', '1.2.3'), '1.2.3');
  assert.equal(parseSelfUpdateOutput('nothing useful'), null);
});

test('detectInstallSource classifies npm, bun and vendor paths', () => {
  assert.equal(detectInstallSource('C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd'), 'npm');
  assert.equal(detectInstallSource('/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js'), 'npm');
  assert.equal(detectInstallSource('/work/project/node_modules/@anthropic-ai/claude-code/cli.js'), 'path');
  assert.equal(detectInstallSource('C:\\Users\\me\\.bun\\bin\\omp.exe'), 'bun');
  assert.equal(detectInstallSource('C:\\Users\\me\\AppData\\Local\\cursor-agent\\cursor-agent.cmd'), 'vendor');
  assert.equal(detectInstallSource('/opt/tools/foo'), 'path');
});

test('defaultRunCommand kills timed-out commands and reports ETIMEDOUT', { timeout: 10000 }, async () => {
  const started = Date.now();
  await assert.rejects(
    defaultRunCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 300 }),
    (err) => err.code === 'ETIMEDOUT' && err.killed === true && /命令超时/.test(err.message),
  );
  assert.ok(Date.now() - started < 5000, 'timeout must settle promptly');
});

test('defaultRunCommand timeout terminates Windows cmd shim descendants', { timeout: 15000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows cmd shim behavior');
    return;
  }
  const dir = makeTempDir();
  const marker = path.join(dir, 'child.pid');
  const script = path.join(dir, 'slow.cmd');
  try {
    fs.writeFileSync(
      script,
      `@echo off\r\n"${process.execPath}" -e "require('fs').writeFileSync(process.env.MARKER_FILE, String(process.pid)); setTimeout(() => {}, 30000)"\r\n`,
    );
    await assert.rejects(
      defaultRunCommand(script, ['--version'], {
        timeoutMs: 1200,
        env: { ...process.env, MARKER_FILE: marker },
      }),
      (err) => err.code === 'ETIMEDOUT' && err.killed === true,
    );
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      assert.ok(Number.isInteger(pid) && pid > 0);
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (alive) {
        try {
          process.kill(pid);
        } catch {
          // ignore cleanup
        }
      }
      assert.equal(alive, false, 'wrapped cmd descendant must be terminated on timeout');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog exposes verified update metadata for built-in agents', () => {
  const tempDir = makeTempDir();
  try {
    const runtime = loadRuntime({ env: { ...process.env, AGENTSPLIT_HOME: tempDir } });
    assert.deepEqual(runtime.catalog.byId.get('claude').update, {
      kind: 'npm',
      package: '@anthropic-ai/claude-code',
    });
    assert.deepEqual(runtime.catalog.byId.get('omp').update, {
      kind: 'self',
      checkArgs: ['update', '--check'],
    });
    assert.equal(runtime.catalog.byId.get('aider').update, null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('agent version service probes versions, checks npm/self updates, caches and persists results', async () => {
  const configDir = makeTempDir();
  const failingDir = makeTempDir();
  const disabledDir = makeTempDir();
  try {
    let nowMs = 1_700_000_000_000;
    const runtime = makeMockRuntime(makeMockAdapters());
    const recorder = makeRunRecorder();
    const fetchCalls = [];
    const fetchImpl = async (url) => {
      fetchCalls.push(url);
      return { ok: true, status: 200, json: async () => ({ version: '2.1.352' }) };
    };
    const options = {
      runtime,
      configDir,
      env: { ...process.env },
      fetchImpl,
      run: recorder.run,
      now: () => nowMs,
      versionTtlMs: 60_000,
      updateTtlMs: 60_000,
    };
    const service = createAgentVersionService(options);

    const status1 = await service.getStatus();
    assert.equal(status1.updateCheck.enabled, true);
    assert.equal(status1.agents.length, 3);
    const claude = status1.agents.find((agent) => agent.id === 'claude');
    assert.equal(claude.version, '2.1.351');
    assert.equal(claude.update.kind, 'npm');
    assert.equal(claude.update.package, '@anthropic-ai/claude-code');
    assert.equal(claude.update.latestVersion, null);
    assert.equal(claude.update.updateAvailable, null);
    const omp = status1.agents.find((agent) => agent.id === 'omp');
    assert.equal(omp.version, '19.8.0');
    assert.equal(omp.update.kind, 'self');
    assert.equal(omp.update.canCheck, true);
    const manual = status1.agents.find((agent) => agent.id === 'manual');
    assert.equal(manual.version, '1.0.0');
    assert.equal(manual.update.kind, 'manual');
    assert.equal(manual.update.canCheck, false);

    const versionCalls = () => recorder.calls.filter((call) => call.args[0] === '--version').length;
    const selfCalls = () => recorder.calls.filter((call) => call.args[0] === 'update').length;
    assert.equal(versionCalls(), 3);

    await service.getStatus();
    assert.equal(versionCalls(), 3, 'version probes are cached');
    await service.getStatus({ refresh: true });
    assert.equal(versionCalls(), 6, 'refresh re-probes versions');

    const checked = await service.checkUpdates();
    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0], /registry\.npmjs\.org\/@anthropic-ai%2fclaude-code\/latest$/);
    assert.equal(selfCalls(), 1);
    const updatedClaude = checked.agents.find((agent) => agent.id === 'claude');
    assert.equal(updatedClaude.update.latestVersion, '2.1.352');
    assert.equal(updatedClaude.update.updateAvailable, true);
    assert.equal(updatedClaude.update.latestCheckedAt, nowMs);
    const updatedOmp = checked.agents.find((agent) => agent.id === 'omp');
    assert.equal(updatedOmp.update.latestVersion, '19.8.1');
    assert.equal(updatedOmp.update.updateAvailable, true);
    const updatedManual = checked.agents.find((agent) => agent.id === 'manual');
    assert.equal(updatedManual.update.latestVersion, null);
    assert.equal(updatedManual.update.updateAvailable, null);

    await service.checkUpdates();
    assert.equal(fetchCalls.length, 1, 'npm result cached within TTL');
    assert.equal(selfCalls(), 1, 'self-check result cached within TTL');

    nowMs += 60_001;
    await service.checkUpdates();
    assert.equal(fetchCalls.length, 2, 'expired cache refreshes');
    assert.equal(selfCalls(), 2);
    await service.checkUpdates({ refresh: true });
    assert.equal(fetchCalls.length, 3, 'refresh bypasses cache');
    assert.equal(selfCalls(), 3);

    const cacheFile = path.join(configDir, 'agent-updates.json');
    assert.equal(fs.existsSync(cacheFile), true);
    const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(persisted.entries['npm:@anthropic-ai/claude-code'].latestVersion, '2.1.352');
    assert.equal(persisted.entries['self:omp'].latestVersion, '19.8.1');

    // A fresh service instance reuses the persisted cache without network calls.
    let fetchCallsAfterRestart = 0;
    const restarted = createAgentVersionService({
      ...options,
      fetchImpl: async () => {
        fetchCallsAfterRestart += 1;
        throw new Error('should not fetch');
      },
    });
    const fromCache = await restarted.checkUpdates();
    assert.equal(fetchCallsAfterRestart, 0);
    assert.equal(fromCache.agents.find((agent) => agent.id === 'claude').update.latestVersion, '2.1.352');
    assert.equal(fromCache.agents.find((agent) => agent.id === 'claude').update.updateAvailable, true);

    // Failures are soft and reported per agent.
    const failing = createAgentVersionService({
      ...options,
      configDir: failingDir,
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    const failed = await failing.checkUpdates();
    const failedClaude = failed.agents.find((agent) => agent.id === 'claude');
    assert.match(failedClaude.update.error, /HTTP 503/);
    assert.equal(failedClaude.update.latestVersion, null);

    // Environment variable disables network/self update checks but keeps local versions.
    const disabledCalls = [];
    const disabled = createAgentVersionService({
      ...options,
      configDir: disabledDir,
      env: { ...process.env, AGENTSPLIT_AGENT_UPDATE_CHECK: '0' },
      fetchImpl: async () => {
        disabledCalls.push('fetch');
        return { ok: true, status: 200, json: async () => ({ version: '9.9.9' }) };
      },
      run: makeRunRecorder().run,
    });
    const disabledResult = await disabled.checkUpdates();
    assert.equal(disabledResult.updateCheck.enabled, false);
    assert.equal(disabledResult.updateCheck.reason, 'disabled');
    assert.equal(disabledCalls.length, 0);
    assert.equal(disabledResult.agents.find((agent) => agent.id === 'claude').update.latestVersion, null);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(failingDir, { recursive: true, force: true });
    fs.rmSync(disabledDir, { recursive: true, force: true });
  }
});

test('forced update checks supersede stale in-flight npm requests', { timeout: 5000 }, async () => {
  const runtime = makeMockRuntime([makeMockAdapters()[0]]);
  const pending = [];
  const service = createAgentVersionService({
    runtime,
    cacheFile: null,
    env: { ...process.env },
    run: async () => ({ stdout: '2.1.351', stderr: '' }),
    fetchImpl: () => new Promise((resolve) => pending.push(resolve)),
  });
  const waitForCalls = async (count) => {
    while (pending.length < count) await new Promise((resolve) => setImmediate(resolve));
  };
  const respond = (resolve, version) => resolve({
    ok: true,
    status: 200,
    json: async () => ({ version }),
  });

  const initialCheck = service.checkUpdates();
  await waitForCalls(1);
  const forcedCheck = service.checkUpdates({ refresh: true });
  await waitForCalls(2);

  respond(pending[1], '2.1.353');
  const forcedResult = await forcedCheck;
  respond(pending[0], '2.1.352');
  await initialCheck;

  assert.equal(forcedResult.agents[0].update.latestVersion, '2.1.353');
  const cachedResult = await service.checkUpdates();
  assert.equal(cachedResult.agents[0].update.latestVersion, '2.1.353');
  assert.equal(pending.length, 2, 'the stale response must not replace the forced result');
});

test('failed forced update check keeps an in-flight npm result', { timeout: 5000 }, async () => {
  const runtime = makeMockRuntime([makeMockAdapters()[0]]);
  const pending = [];
  const service = createAgentVersionService({
    runtime,
    cacheFile: null,
    env: { ...process.env },
    run: async () => ({ stdout: '2.1.351', stderr: '' }),
    fetchImpl: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });
  const waitForCalls = async (count) => {
    while (pending.length < count) await new Promise((resolve) => setImmediate(resolve));
  };
  const respond = (entry, version) => entry.resolve({
    ok: true,
    status: 200,
    json: async () => ({ version }),
  });

  const initialCheck = service.checkUpdates();
  await waitForCalls(1);
  const forcedCheck = service.checkUpdates({ refresh: true });
  await waitForCalls(2);

  pending[1].reject(new Error('network down'));
  const forcedResult = await forcedCheck;
  respond(pending[0], '2.1.352');
  const initialResult = await initialCheck;

  assert.equal(forcedResult.agents[0].update.error, 'network down');
  assert.equal(initialResult.agents[0].update.latestVersion, '2.1.352');
  assert.equal(initialResult.agents[0].update.error, null);
  const cachedResult = await service.checkUpdates();
  assert.equal(cachedResult.agents[0].update.latestVersion, '2.1.352');
  assert.equal(pending.length, 2);
});

test('forced update checks supersede stale in-flight self checks', { timeout: 5000 }, async () => {
  const runtime = makeMockRuntime([makeMockAdapters()[1]]);
  const pending = [];
  const service = createAgentVersionService({
    runtime,
    cacheFile: null,
    env: { ...process.env },
    run: async (command, args) => {
      if (args[0] === '--version') return { stdout: 'omp/19.8.0\n', stderr: '' };
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
  });
  const waitForCalls = async (count) => {
    while (pending.length < count) await new Promise((resolve) => setImmediate(resolve));
  };

  const initialCheck = service.checkUpdates();
  await waitForCalls(1);
  const forcedCheck = service.checkUpdates({ refresh: true });
  await waitForCalls(2);

  pending[1].resolve({ stdout: 'New version available: 19.8.2\n', stderr: '' });
  const forcedResult = await forcedCheck;
  pending[0].resolve({ stdout: 'New version available: 19.8.1\n', stderr: '' });
  const initialResult = await initialCheck;

  assert.equal(forcedResult.agents[0].update.latestVersion, '19.8.2');
  assert.equal(initialResult.agents[0].update.latestVersion, '19.8.2');
  const cachedResult = await service.checkUpdates();
  assert.equal(cachedResult.agents[0].update.latestVersion, '19.8.2');
  assert.equal(pending.length, 2);
});

test('version probes coalesce and stale probes cannot overwrite newer results', { timeout: 5000 }, async () => {
  const runtime = makeMockRuntime([makeMockAdapters()[0]]);
  const pending = [];
  const service = createAgentVersionService({
    runtime,
    cacheFile: null,
    env: { ...process.env },
    run: async (command, args) => {
      if (args[0] === '--version') return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      throw new Error('unexpected command');
    },
  });
  const waitForCalls = async (count) => {
    while (pending.length < count) await new Promise((resolve) => setImmediate(resolve));
  };

  const first = service.getStatus();
  await waitForCalls(1);
  const joined = service.getStatus();
  const forced = service.getStatus({ refresh: true });
  await waitForCalls(2);
  assert.equal(pending.length, 2, 'normal calls coalesce while refresh starts a new probe');

  pending[1].resolve({ stdout: '2.0.0 (Claude Code)\n', stderr: '' });
  const forcedStatus = await forced;
  pending[0].resolve({ stdout: '1.0.0 (Claude Code)\n', stderr: '' });
  const [firstStatus, joinedStatus] = await Promise.all([first, joined]);

  assert.equal(forcedStatus.agents[0].version, '2.0.0');
  assert.equal(firstStatus.agents[0].version, '2.0.0');
  assert.equal(joinedStatus.agents[0].version, '2.0.0');
  const cachedResult = await service.getStatus();
  assert.equal(cachedResult.agents[0].version, '2.0.0');
  assert.equal(pending.length, 2);
});

test('server exposes agent version and update-check endpoints', async () => {
  const tempDir = makeTempDir();
  let handle = null;
  try {
    const env = { ...process.env, AGENTSPLIT_HOME: tempDir };
    const runtime = loadRuntime({ env });
    const manager = new PaneManager({
      runtime,
      processScan: false,
      herdrBridge: false,
      logger: { warn() {} },
    });
    const calls = [];
    const fakeService = {
      getStatus: async (options) => {
        calls.push(['status', options]);
        return { checkedAt: 1, updateCheck: { enabled: true, ttlMs: 43200000, checkedAt: null }, agents: [] };
      },
      checkUpdates: async (options) => {
        calls.push(['check', options]);
        return { checkedAt: 2, updateCheck: { enabled: true, ttlMs: 43200000, checkedAt: 2 }, agents: [] };
      },
    };
    handle = await startServer({
      runtime,
      paneManager: manager,
      agentVersions: fakeService,
      host: '127.0.0.1',
      port: 0,
      token: 'status-token',
      initialPane: false,
      restorePanes: false,
      processScan: false,
      env,
    });
    const headers = { Authorization: 'Bearer status-token' };
    const unauth = await fetch(`${handle.baseUrl}/api/agents/status`);
    assert.equal(unauth.status, 401);

    const statusRes = await fetch(`${handle.baseUrl}/api/agents/status?refresh=1`, { headers });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).checkedAt, 1);
    const methodRes = await fetch(`${handle.baseUrl}/api/agents/status`, { method: 'POST', headers });
    assert.equal(methodRes.status, 405);

    const checkRes = await fetch(`${handle.baseUrl}/api/agents/check-updates`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh: true }),
    });
    assert.equal(checkRes.status, 200);
    assert.equal((await checkRes.json()).checkedAt, 2);
    assert.deepEqual(calls, [
      ['status', { refresh: true }],
      ['check', { refresh: true }],
    ]);
  } finally {
    await handle?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
