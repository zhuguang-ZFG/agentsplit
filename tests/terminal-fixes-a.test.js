import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KittyGraphicsBridge } from '../src/kitty.js';
import { PaneManager } from '../src/pane-manager.js';
import { buildSpawnSpec, quoteFish, quotePowerShellLiteral } from '../src/shell.js';
import { quoteBatchArgument, resolveCommandInvocation, runCommandCapture } from '../src/command-launch.js';
import { readOpenCodeSessions } from '../src/agent-sessions.js';
import { ProcessSampler } from '../src/processes.js';

function fakeSampler(overrides = {}) {
  return {
    onSnapshot: null,
    enabled: false,
    snapshot: new Map(),
    updatedAt: 0,
    intervalMs: 1000,
    start() {},
    stop() {},
    async refreshNow() {},
    ...overrides,
  };
}

function createManager(options = {}) {
  return new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processSampler: options.processSampler || fakeSampler(),
    herdrBridge: false,
    headlessFlushMs: 0,
    logger: { warn() {}, log() {} },
    ...options,
  });
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const RGB_PIXEL = Buffer.from([255, 0, 0]).toString('base64');

test('Kitty replies never echo a non-numeric image number back into PTY input', () => {
  const bridge = new KittyGraphicsBridge();
  const injected = bridge.push(`\x1b_Ga=t,f=24,s=1,v=1,I=7\rcalc\r;${RGB_PIXEL}\x1b\\`);
  for (const reply of injected.responses) {
    assert.equal(/[\r\n]/.test(reply), false, JSON.stringify(reply));
    assert.equal(reply.includes('calc'), false);
  }

  const numeric = new KittyGraphicsBridge().push(`\x1b_Ga=t,f=24,s=1,v=1,I=42;${RGB_PIXEL}\x1b\\`);
  assert.deepEqual(numeric.responses, ['\x1b_Gi=1,I=42;OK\x1b\\']);

  const alpha = new KittyGraphicsBridge().push(`\x1b_Ga=t,f=24,s=1,v=1,I=abc;${RGB_PIXEL}\x1b\\`);
  assert.deepEqual(alpha.responses, []);
});

test('Kitty discard mode finds an ST terminator split across chunks', () => {
  const bridge = new KittyGraphicsBridge({ maxApcPending: 16 });
  assert.equal(bridge.push(`\x1b_Ga=t,f=24,s=1,v=1;${'A'.repeat(64)}`).data, '');
  assert.equal(bridge.discardApc, true);
  assert.equal(bridge.push(`${'A'.repeat(8)}\x1b`).data, '');
  const after = bridge.push('\\visible output');
  assert.equal(after.data, 'visible output');
  assert.equal(bridge.discardApc, false);
});

test('session ids that look like CLI options are never used for resume', () => {
  const manager = createManager({ platform: 'linux' });
  manager.shell = { kind: 'posix', basename: 'bash', executable: '/bin/bash' };
  try {
    const cases = [
      { adapter: 'claude', resume: { agent: 'claude', id: '--dangerously-skip-permissions' } },
      { adapter: 'codex', resume: { agent: 'codex', id: '--dangerously-bypass-approvals-and-sandbox' } },
      { adapter: 'opencode', resume: { agent: 'opencode', id: '-x' } },
      { adapter: 'pi', resume: { agent: 'pi', id: '--evil', path: 'relative/session.jsonl' } },
      { adapter: 'omp', resume: { agent: 'omp', id: "x'; touch /tmp/pwn; '" } },
    ];
    for (const { adapter, resume } of cases) {
      const launch = manager._launchCommandFor(
        { id: adapter, command: adapter, launch: adapter },
        process.cwd(),
        { resumeSession: resume, identity: {} },
      );
      assert.equal(launch.includes(resume.id), false, `${adapter}: ${launch}`);
    }
    const ok = manager._launchCommandFor({ id: 'pi', command: 'pi', launch: 'pi' }, process.cwd(), {
      resumeSession: { agent: 'pi', id: 'sess-1' },
      identity: {},
    });
    assert.match(ok, /--session-id 'sess-1'$/);

    const pane = manager._newPaneRecord({ id: 'p1', title: 't', cwd: process.cwd(), cols: 80, rows: 24 });
    manager._applyHerdrSessionRef(pane, { agent: 'codex', agent_session_id: '--yolo' });
    assert.equal(pane.agentSession?.id || null, null);
    manager._applyHerdrSessionRef(pane, { agent: 'codex', agent_session_id: 'abc-123' });
    assert.equal(pane.agentSession.id, 'abc-123');
  } finally {
    manager.close();
  }
});

test('PowerShell quoting doubles typographic single quotes and fish quoting escapes backslashes', () => {
  assert.equal(quotePowerShellLiteral("a'b\u2019c\u2018d\u201ae\u201bf"), "'a''b\u2019\u2019c\u2018\u2018d\u201a\u201ae\u201b\u201bf'");
  assert.equal(quoteFish("a\\';evil;#"), "'a\\\\\\';evil;#'");

  const manager = createManager({ platform: 'win32' });
  try {
    manager.shell = { kind: 'powershell', basename: 'pwsh', executable: 'pwsh.exe' };
    assert.equal(manager._quoteArg('x\u2019; calc; \u2019'), "'x\u2019\u2019; calc; \u2019\u2019'");
    assert.equal(manager._quoteExecutable('C:\\a\u2019b\\c.exe'), "& 'C:\\a\u2019\u2019b\\c.exe'");
    manager.shell = { kind: 'posix', basename: 'fish', executable: '/usr/bin/fish' };
    assert.equal(manager._quoteArg("\\';evil;#"), "'\\\\\\';evil;#'");
  } finally {
    manager.close();
  }

  const ps = buildSpawnSpec(
    { kind: 'powershell', executable: 'pwsh.exe', basename: 'pwsh' },
    null,
    { env: {}, shellIntegration: { scriptPath: 'C:\\Users\\O\u2019Neil\\osc.ps1' } },
  );
  assert.equal(ps.args.at(-1), ". 'C:\\Users\\O\u2019\u2019Neil\\osc.ps1'");
  const fish = buildSpawnSpec(
    { kind: 'posix', executable: '/usr/bin/fish', basename: 'fish' },
    null,
    { env: {}, shellIntegration: { scriptPath: "/home/a'b/osc.fish" } },
  );
  assert.equal(fish.args.at(-1), "source '/home/a\\'b/osc.fish'");
});

test('process tree kill ignores stale snapshots and reused parent PIDs', () => {
  const now = Date.now();
  const snapshot = new Map([
    [100, { pid: 100, ppid: 1, createdAt: now - 1000 }],
    [101, { pid: 101, ppid: 100, createdAt: now - 500 }],
    [102, { pid: 102, ppid: 100, createdAt: now - 60 * 60 * 1000 }],
  ]);
  const sampler = fakeSampler({ enabled: true, snapshot, updatedAt: now });
  const manager = createManager({ processSampler: sampler });
  try {
    const pane = { startedAt: now - 1000 };
    assert.deepEqual(manager._killablePaneDescendants(pane, 100), [101]);

    sampler.updatedAt = now - 10 * 60 * 1000;
    assert.deepEqual(manager._killablePaneDescendants(pane, 100), []);

    sampler.updatedAt = now;
    assert.deepEqual(manager._killablePaneDescendants({ startedAt: now - 5 * 60 * 1000 }, 100), []);
    assert.deepEqual(manager._killablePaneDescendants(pane, 999), []);
  } finally {
    manager.close();
  }
});

test('pane state is written 0600, locked to one instance and survives a peer clearing it', () => {
  const root = tempDir('agentsplit-pane-lock-');
  const stateFile = path.join(root, 'panes.json');
  const historyDir = path.join(root, 'pane-history');
  const first = createManager({ paneStateFile: stateFile, restorePaneHistory: true });
  const second = createManager({ paneStateFile: stateFile, restorePaneHistory: true });
  try {
    const pane = first._newPaneRecord({ id: 'p1', title: 'Shell', cwd: root, cols: 80, rows: 24, requestedAdapterId: 'shell' });
    first.panes.set('p1', pane);
    first._savePersistedPanes();
    assert.equal(fs.existsSync(stateFile), true);
    assert.equal(fs.existsSync(`${stateFile}.lock`), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

    fs.mkdirSync(historyDir, { recursive: true });
    fs.writeFileSync(path.join(historyDir, 'p1.json'), '{}');
    const restored = [];
    second.spawn = (input, opts) => restored.push(opts.id);
    assert.equal(second.restorePersistedPanes(), 0);
    second.close({ clearPanes: true });
    assert.equal(fs.existsSync(stateFile), true);
    assert.equal(fs.existsSync(path.join(historyDir, 'p1.json')), true);

    first.close();
    assert.equal(fs.existsSync(`${stateFile}.lock`), false);
    const third = createManager({ paneStateFile: stateFile });
    third.spawn = (input, opts) => restored.push(opts.id);
    try {
      assert.equal(third.restorePersistedPanes(), 1);
      assert.deepEqual(restored, ['p1']);
    } finally {
      third.close();
    }
  } finally {
    first.close();
    second.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stale pane state lock from a dead process is taken over', () => {
  const root = tempDir('agentsplit-pane-stale-lock-');
  const stateFile = path.join(root, 'panes.json');
  fs.writeFileSync(`${stateFile}.lock`, JSON.stringify({ pid: 2147483646, token: 'dead' }));
  const manager = createManager({ paneStateFile: stateFile });
  try {
    assert.equal(manager._ownsPaneState(), true);
    assert.equal(JSON.parse(fs.readFileSync(`${stateFile}.lock`, 'utf8')).pid, process.pid);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a crashed agent session is persisted for resume after an app restart', () => {
  const root = tempDir('agentsplit-exited-session-');
  const stateFile = path.join(root, 'panes.json');
  const manager = createManager({ paneStateFile: stateFile });
  try {
    const pane = manager._newPaneRecord({ id: 'p3', title: 'Codex', cwd: root, cols: 80, rows: 24, requestedAdapterId: 'codex' });
    pane.agentSession = { agent: 'codex', id: 'sess-crash', path: null, source: 'codex:resume' };
    pane.identity = { agentId: 'codex', source: 'process', via: null, process: null };
    manager.panes.set('p3', pane);
    manager._onExit(pane, { exitCode: 1 });
    pane.identity = { agentId: null, source: 'none', via: null, process: null };
    manager._savePersistedPanes();
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(saved.panes[0].resumeSession, {
      agent: 'codex',
      path: null,
      id: 'sess-crash',
      source: 'codex:resume',
    });
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('OpenCode session listing only runs a PATH-resolved executable', async () => {
  const root = tempDir('agentsplit-opencode-path-');
  try {
    fs.writeFileSync(path.join(root, 'opencode.cmd'), '@echo [{"id":"ses_cwd","created":1,"updated":1}]\r\n');
    fs.writeFileSync(path.join(root, 'opencode'), '#!/bin/sh\necho \'[{"id":"ses_cwd","created":1,"updated":1}]\'\n', { mode: 0o755 });
    const env = { ...process.env, PATH: path.join(root, 'empty-bin'), Path: path.join(root, 'empty-bin') };
    const sessions = await readOpenCodeSessions(root, env, { executable: 'opencode', timeout: 5000 });
    assert.deepEqual(sessions, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('process sampler does not write to a closed worker stdin', async () => {
  const { EventEmitter } = await import('node:events');
  const sampler = new ProcessSampler({ platform: 'win32', enabled: true, logger: { warn() {} } });
  const stdin = new EventEmitter();
  stdin.writable = false;
  stdin.destroyed = true;
  stdin.write = () => {
    throw new Error('must not write');
  };
  sampler.worker = { stdin, killed: false, kill() {} };
  sampler.workerReady = true;
  sampler.stopped = false;
  sampler.hasStarted = true;
  sampler._ensureWorker = () => {};
  await assert.rejects(sampler._workerRequest('snapshot', '@@SNAP@@', 1000), /not available/);
  sampler._killWorker();
});

test('process sampler survives an asynchronous worker stdin EPIPE', { skip: process.platform !== 'win32' }, async () => {
  const sampler = new ProcessSampler({ platform: 'win32', enabled: true, logger: { warn() {} } });
  sampler.stopped = false;
  sampler.hasStarted = true;
  sampler._ensureWorker();
  const worker = sampler.worker;
  assert.ok(worker.stdin.listenerCount('error') > 0);
  worker.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(sampler.worker, null);
  sampler.stopped = true;
  try {
    worker.kill();
  } catch {
    // already gone
  }
});

test('runCommandCapture kills the process tree when output exceeds maxBuffer', async () => {
  const script = 'setInterval(() => process.stdout.write("x".repeat(4096)), 1)';
  const started = Date.now();
  await assert.rejects(
    runCommandCapture(process.execPath, ['-e', script], { maxBuffer: 16 * 1024, timeoutMs: 10000 }),
    (err) => err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && err.stdout.length > 0,
  );
  assert.ok(Date.now() - started < 8000);
  const ok = await runCommandCapture(process.execPath, ['-e', 'process.stdout.write("hi")']);
  assert.equal(ok.stdout, 'hi');
  await assert.rejects(runCommandCapture(process.execPath, ['-e', 'process.exit(3)']), (err) => err.code === 3);
});

test('batch argument quoting keeps cmd metacharacters and %VAR% literal', () => {
  assert.equal(quoteBatchArgument('a%PATH%b'), '"a%%cd:~,%PATH%%cd:~,%b"');
  assert.equal(quoteBatchArgument('x\\"y'), '"x\\\\""y"');
  assert.throws(() => quoteBatchArgument('a\nb'));
  const invocation = resolveCommandInvocation('C:\\tools\\a b.cmd', ['%X%'], {
    platform: 'win32',
    env: { ComSpec: 'cmd.exe' },
  });
  assert.deepEqual(invocation.args.slice(0, 5), ['/d', '/s', '/e:ON', '/v:OFF', '/c']);
});

test('batch argument quoting round-trips through a real .cmd shim', { skip: process.platform !== 'win32' }, async () => {
  const root = tempDir('agentsplit batch ');
  try {
    fs.writeFileSync(path.join(root, 'echo.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const shim = path.join(root, 'echo args.cmd');
    fs.writeFileSync(shim, `@"${process.execPath}" "%~dp0echo.js" %*\r\n`);
    const args = [
      'a&calc',
      'b|more',
      '%PATH%',
      '%%',
      '%~dp0',
      'q"&echo PWN"',
      'c^d',
      'e!PATH!f',
      'trail\\',
      'x\\"&echo PWN2',
      '',
      'semi;colon, comma',
      '(paren) <lt> >gt',
      '"',
    ];
    const { stdout } = await runCommandCapture(shim, args, { timeoutMs: 15000 });
    assert.deepEqual(JSON.parse(stdout.trim().split(/\r?\n/).pop()), args);
    const invocation = resolveCommandInvocation(shim, args);
    const direct = execFileSync(invocation.command, invocation.args, {
      windowsVerbatimArguments: true,
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(direct.trim().split(/\r?\n/).pop()), args);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
