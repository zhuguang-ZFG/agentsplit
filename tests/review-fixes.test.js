import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureShellIntegrationScripts, syncClinkUserScript } from '../src/shell-integration.js';
import { buildSpawnSpec } from '../src/shell.js';
import { isPathInsideProject } from '../src/sessions.js';
import { describeOmpAsync } from '../src/omp-pi.js';
import { ProcessSampler, fillLinuxProcessCwds, parsePosixPs } from '../src/processes.js';
import { searchProjectFiles } from '../src/project-files.js';
import { DEFAULT_SHORTCUTS as CLIENT_SHORTCUTS } from '../public/src/shortcuts.js';
import { DEFAULT_SHORTCUTS as SERVER_SHORTCUTS } from '../src/settings.js';
import { OscScanner } from '../src/osc.js';

test('shell integration materializes Bash/Zsh bootstraps and Clink script', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-auto-'));
  try {
    const result = ensureShellIntegrationScripts(root);
    assert.equal(result.files.length, 3);
    assert.ok(fs.existsSync(result.fishScript));
    assert.ok(fs.existsSync(result.bashBootstrap));
    assert.ok(fs.existsSync(path.join(result.zshDir, '.zshenv')));
    assert.ok(fs.existsSync(path.join(result.zshDir, '.zprofile')));
    assert.ok(fs.existsSync(path.join(result.zshDir, '.zshrc')));
    assert.ok(fs.existsSync(result.clinkScript));
    const bash = fs.readFileSync(result.bashBootstrap, 'utf8');
    assert.match(bash, /\.bash_profile/);
    assert.match(bash, /AGENTSPLIT_OSC133_SCRIPT/);
    const zshrc = fs.readFileSync(path.join(result.zshDir, '.zshrc'), 'utf8');
    assert.match(zshrc, /AGENTSPLIT_ZDOTDIR_BASE/);
    assert.match(zshrc, /AGENTSPLIT_OSC133_SCRIPT/);
    const clink = fs.readFileSync(result.clinkScript, 'utf8');
    assert.match(clink, /clink\.promptfilter/);
    assert.match(clink, /\]133;/);
    assert.match(clink, /local function osc7\(payload\) return esc \.\. '\]7;' \.\. payload \.\. bel end/);
    assert.match(clink, /\(cwd and osc7\(cwd\) or ''\)/);
    assert.doesNotMatch(clink, /osc\('7;/);
    const scanner = new OscScanner();
    const cwdEvent = scanner.push('\x1b]7;file:///D:/review\x07');
    assert.equal(cwdEvent.cwd, 'D:/review');
    assert.equal(scanner.cwd, 'D:/review');
    // The Clink helper appends BEL directly after the OSC 7 payload without 133.
    const generated = '\x1b' + ']7;' + 'file:///D:/review' + '\x07';
    assert.equal(new OscScanner().push(generated).cwd, 'D:/review');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildSpawnSpec injects Bash rcfile and Zsh ZDOTDIR without editing profiles', () => {
  const bash = buildSpawnSpec(
    { executable: '/bin/bash', kind: 'posix', basename: 'bash' },
    null,
    {
      env: { HOME: '/home/me' },
      shellIntegration: { kind: 'bash', scriptPath: '/cfg/posix.sh', bootstrapPath: '/cfg/bash-rc.sh' },
    },
  );
  assert.deepEqual(bash.args, ['--rcfile', '/cfg/bash-rc.sh', '-i']);
  assert.equal(bash.env.AGENTSPLIT_OSC133_SCRIPT, '/cfg/posix.sh');

  const zsh = buildSpawnSpec(
    { executable: '/bin/zsh', kind: 'posix', basename: 'zsh' },
    null,
    {
      env: { HOME: '/home/me' },
      shellIntegration: { kind: 'zsh', scriptPath: '/cfg/posix.sh', zdotdir: '/cfg/zsh' },
    },
  );
  assert.deepEqual(zsh.args, ['-l']);
  assert.equal(zsh.env.ZDOTDIR, '/cfg/zsh');
  assert.equal(zsh.env.AGENTSPLIT_ZDOTDIR_BASE, '');
  assert.equal(zsh.env.AGENTSPLIT_OSC133_SCRIPT, '/cfg/posix.sh');

  const userZdot = buildSpawnSpec(
    { executable: '/bin/zsh', kind: 'posix', basename: 'zsh' },
    null,
    {
      env: { ZDOTDIR: '/my/zdot' },
      shellIntegration: { kind: 'zsh', scriptPath: '/cfg/posix.sh', zdotdir: '/cfg/zsh' },
    },
  );
  assert.equal(userZdot.env.AGENTSPLIT_ZDOTDIR_BASE, '/my/zdot');
});

test('isPathInsideProject treats dot-prefixed sibling names correctly', () => {
  assert.equal(isPathInsideProject('/work/project/..cache', '/work/project', { platform: 'linux' }), true);
  assert.equal(isPathInsideProject('/work/project/../other', '/work/project', { platform: 'linux' }), false);
  assert.equal(isPathInsideProject('/work/project2', '/work/project', { platform: 'linux' }), false);
  assert.equal(isPathInsideProject('C:\\work\\project\\..cache', 'C:\\work\\project', { platform: 'win32' }), true);
  assert.equal(isPathInsideProject('C:\\work\\project', 'c:\\WORK\\project', { platform: 'win32' }), true);
});

test('describeOmpAsync reports a non-installed status without spawning', async () => {
  const info = await describeOmpAsync(null, process.cwd(), {});
  assert.equal(info.installed, false);
  assert.equal(info.herdrExtension, false);
});

test('fillLinuxProcessCwds reads /proc cwd only for candidate processes', () => {
  const map = parsePosixPs(
    [' 101 1 node claude-code/cli.js', ' 102 1 bash', ' 103 1 claude --resume'].join('\n'),
  );
  const checked = [];
  const reads = [];
  fillLinuxProcessCwds(
    map,
    (proc) => {
      checked.push(proc.pid);
      return proc.pid !== 102;
    },
    (pid) => {
      reads.push(pid);
      if (pid === 103) throw new Error('permission denied');
      return `/work/${pid}`;
    },
  );
  assert.deepEqual(checked, [101, 102, 103]);
  assert.deepEqual(reads, [101, 103]);
  assert.equal(map.get(101).cwd, '/work/101');
  assert.equal(map.get(102).cwd, '');
  assert.equal(map.get(103).cwd, '');
});

test('ProcessSampler refreshes expired cwd cache entries and reuses fresh ones', async () => {
  const sampler = new ProcessSampler({
    platform: 'win32',
    enabled: true,
    cwdCacheTtlMs: 1000,
    cwdNeed: () => true,
  });
  const calls = [];
  sampler._workerRequest = async (command) => {
    calls.push(command);
    if (command === 'snapshot') {
      return new Map([[10, { pid: 10, createdAt: 5, name: 'agent', commandLine: 'agent', cwd: '' }]]);
    }
    return { 10: '/fresh' };
  };
  sampler.cwdCache.set('10:5', { cwd: '/stale', at: Date.now() - 5000 });
  const first = await sampler._windowsSnapshot();
  assert.equal(first.get(10).cwd, '/fresh');
  assert.ok(calls.some((command) => command.startsWith('cwds 10')));
  calls.length = 0;
  sampler.cwdCache.set('10:5', { cwd: '/fresh', at: Date.now() });
  const second = await sampler._windowsSnapshot();
  assert.equal(second.get(10).cwd, '/fresh');
  assert.deepEqual(calls, ['snapshot']);
});

test('regex search runs in a bounded worker and returns matches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-search-worker-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'CaseNeedle\nother\n');
    const result = await searchProjectFiles(root, 'Case(Needle|Other)', {
      regex: true,
      useRg: false,
      searchTimeoutMs: 5000,
    });
    assert.equal(result.engine, 'node');
    assert.ok(result.results.some((item) => item.path === 'a.txt'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncClinkUserScript only manages its own script in an existing Clink profile', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-clink-'));
  try {
    const clink = path.join(root, 'clink');
    fs.mkdirSync(clink);
    const userScript = path.join(clink, 'user.lua');
    fs.writeFileSync(userScript, '-- user script\n');
    const env = { LOCALAPPDATA: root, AGENTSPLIT_FORCE_CLINK: '1' };
    const target = syncClinkUserScript({ enabled: true, env, home: root });
    assert.equal(target, path.join(clink, 'agentsplit-osc133.lua'));
    assert.ok(fs.existsSync(target));
    assert.equal(fs.readFileSync(userScript, 'utf8'), '-- user script\n');
    assert.equal(syncClinkUserScript({ enabled: false, env, home: root }), '');
    assert.equal(fs.existsSync(target), false);
    assert.ok(fs.existsSync(userScript));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Quick Open shortcut is defined consistently on client and server', () => {
  assert.equal(CLIENT_SHORTCUTS.quickOpen, 'Ctrl+Shift+O');
  assert.equal(SERVER_SHORTCUTS.quickOpen, 'Ctrl+Shift+O');
});

test('ProcessSampler marks worker warmed up on response and handles Windows C# snapshot/usage cleanly', async () => {
  const sampler = new ProcessSampler({ platform: 'win32', enabled: true, intervalMs: 60000 });
  assert.equal(sampler.workerWarmedUp, false);
  let resolved = null;
  sampler.pendingRequest = {
    prefix: '@@SNAP@@',
    timer: setTimeout(() => {}, 10000),
    resolve: (value) => {
      resolved = value;
    },
    reject: () => {},
  };
  sampler._onWorkerStdout('@@SNAP@@[{"pid":42,"ppid":1,"name":"node.exe","commandLine":"node app.js","createdAt":123,"cwd":""}]\n');
  assert.equal(sampler.workerWarmedUp, true);
  assert.equal(resolved?.get(42)?.name, 'node.exe');
  sampler.stop();
  assert.equal(sampler.workerWarmedUp, false);

  if (process.platform === 'win32') {
    const live = new ProcessSampler({
      platform: 'win32',
      enabled: true,
      intervalMs: 60000,
      cwdNeed: (proc) => proc.pid === process.pid,
    });
    try {
      const snap = await live._windowsSnapshot();
      assert.equal(live.workerWarmedUp, true);
      const self = snap.get(process.pid);
      assert.ok(self, 'live Windows snapshot should include current Node process');
      assert.ok(self.cwd.length > 0, 'C# PEB reader should populate cwd for current process');
      const usage = await live.queryUsage([process.pid]);
      const selfUsage = usage.get(process.pid);
      assert.ok(selfUsage && selfUsage.memoryBytes > 0, 'C# usage query should return workingSetBytes');
    } finally {
      live.stop();
    }
  }
});

test('ProcessSampler stop rejects an in-flight worker request instead of leaving it pending', () => {
  const sampler = new ProcessSampler({ platform: 'win32', enabled: true, intervalMs: 60000 });
  let rejected = null;
  sampler.pendingRequest = {
    prefix: '@@SNAP@@',
    timer: setTimeout(() => {}, 10000),
    resolve: () => {},
    reject: (err) => {
      rejected = err;
    },
  };
  sampler.stop();
  assert.equal(sampler.pendingRequest, null);
  assert.ok(rejected, 'pending request must be rejected on stop');
  assert.match(rejected.message, /stopped/);
});

test('ProcessSampler stop prevents queued worker requests from respawning', async () => {
  const sampler = new ProcessSampler({
    platform: 'win32',
    enabled: true,
    intervalMs: 60000,
    logger: { warn() {} },
  });
  let ensured = 0;
  sampler._ensureWorker = () => {
    ensured += 1;
    throw new Error('spawn attempted after stop');
  };
  sampler.start();
  sampler.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ensured, 0, 'stopped sampler must not start a worker from its queued initial tick');
  assert.equal(sampler.worker, null);
});
