import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { HerdrChannel } from '../src/herdr-channel.js';
import { PaneManager } from '../src/pane-manager.js';
import { loadRuntime } from '../src/config.js';
import {
  describeOmp,
  describePi,
  hasAgentSplitExtension,
  hasHerdrExtension,
  installGlobalStateExtensions,
} from '../src/omp-pi.js';
import agentsplitStateExtension from '../src/agentsplit-state-extension.js';

const ENV_KEYS = [
  'HERDR_ENV',
  'HERDR_SOCKET_PATH',
  'HERDR_PANE_ID',
  'AGENTSPLIT_STATE_MODE',
  'AGENTSPLIT_AGENT_ID',
  'AGENTSPLIT_IDLE_DEBOUNCE_MS',
  'AGENTSPLIT_RETRY_GRACE_MS',
];

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function createFakePi() {
  const handlers = new Map();
  const events = new EventEmitter();
  return {
    events,
    on(name, handler) {
      handlers.set(name, handler);
    },
    emit(name, event, ctx) {
      handlers.get(name)?.(event, ctx);
    },
  };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

test('HerdrChannel accepts agent state and session reports over its local socket', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-herdr-'));
  const channel = new HerdrChannel({ tmpDir });
  const reports = [];
  const sessions = [];
  channel.onAgentReport = (params) => reports.push(params);
  channel.onAgentSession = (params) => sessions.push(params);
  try {
    await channel.start();
    assert.equal(channel.listening, true);
    const socket = net.createConnection(channel.socketPath);
    socket.setEncoding('utf8');
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    let reply = '';
    socket.on('data', (chunk) => {
      reply += chunk;
    });
    socket.write(
      `${JSON.stringify({
        id: 'req-1',
        method: 'pane.report_agent',
        params: { pane_id: 'p1', source: 'herdr:omp', agent: 'omp', state: 'working', seq: 1 },
      })}\n`,
    );
    socket.write(
      `${JSON.stringify({
        id: 'req-2',
        method: 'pane.report_agent_session',
        params: { pane_id: 'p1', source: 'herdr:omp', agent: 'omp', agent_session_id: 'sess-9' },
      })}\n`,
    );
    await waitFor(() => reply.split('\n').length >= 3);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].state, 'working');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].agent_session_id, 'sess-9');
    assert.match(reply, /"result":\{"ok":true\}/);
    socket.destroy();
  } finally {
    channel.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PaneManager applies extension reports, messages, session refs and ignores stale seq', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({ runtime, processScan: false, herdrBridge: false, logger: { warn() {} } });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'Test',
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  pane.proc = { write() {}, kill() {} };
  pane.term = {
    write() {},
    dispose() {},
    buffer: { active: { length: 0, baseY: 0 } },
    rows: 24,
    cols: 80,
  };
  pane.running = true;
  manager.panes.set(pane.id, pane);

  manager._onHerdrAgentSession({
    pane_id: 'p1',
    agent: 'omp',
    source: 'herdr:omp',
    agent_session_path: 'C:/sessions/p1.jsonl',
  });
  manager._onHerdrAgentReport({
    pane_id: 'p1',
    agent: 'omp',
    source: 'herdr:omp',
    state: 'working',
    seq: 10,
  });
  let meta = manager.getMeta('p1');
  assert.equal(meta.agent.id, 'omp');
  assert.equal(meta.agent.source, 'extension');
  assert.equal(meta.agent.via, 'herdr:omp');
  assert.equal(meta.status, 'working');
  assert.equal(meta.statusSource, 'extension');
  assert.equal(meta.statusRule, 'herdr:omp');
  assert.equal(meta.agentSession.path, 'C:/sessions/p1.jsonl');

  manager._onHerdrAgentReport({
    pane_id: 'p1',
    agent: 'omp',
    source: 'herdr:omp',
    state: 'blocked',
    message: 'Allow running this tool?',
    seq: 11,
  });
  meta = manager.getMeta('p1');
  assert.equal(meta.status, 'blocked');
  assert.equal(meta.statusVisible, true);
  assert.equal(meta.statusMessage, 'Allow running this tool?');

  // Older sequence must not overwrite a newer state.
  manager._onHerdrAgentReport({ pane_id: 'p1', agent: 'omp', state: 'idle', seq: 9 });
  assert.equal(manager.getMeta('p1').status, 'blocked');

  manager._onHerdrAgentReport({ pane_id: 'p1', agent: 'omp', state: 'idle', seq: 12 });
  meta = manager.getMeta('p1');
  assert.equal(meta.status, 'idle');
  assert.equal(meta.statusMessage, null);

  // Unknown agents and unknown panes are ignored.
  manager._onHerdrAgentReport({ pane_id: 'p1', agent: 'not-an-agent', state: 'blocked', seq: 13 });
  manager._onHerdrAgentReport({ pane_id: 'missing', agent: 'omp', state: 'blocked', seq: 14 });
  assert.equal(manager.getMeta('p1').status, 'idle');

  manager.close();
});

test('AgentSplit state extension reports working/blocked/idle, prompts, retries and sessions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ext-full-'));
  const saved = snapshotEnv();
  const channel = new HerdrChannel({ tmpDir: dir });
  const reports = [];
  const sessions = [];
  channel.onAgentReport = (params) => reports.push(params);
  channel.onAgentSession = (params) => sessions.push(params);
  try {
    await channel.start();
    process.env.HERDR_ENV = '1';
    process.env.HERDR_SOCKET_PATH = channel.envSocketValue;
    process.env.HERDR_PANE_ID = 'p1';
    process.env.AGENTSPLIT_STATE_MODE = 'full';
    process.env.AGENTSPLIT_AGENT_ID = 'pi';
    process.env.AGENTSPLIT_IDLE_DEBOUNCE_MS = '20';
    process.env.AGENTSPLIT_RETRY_GRACE_MS = '30';
    const fake = createFakePi();
    agentsplitStateExtension(fake);
    const ctx = {
      mode: 'tui',
      hasUI: true,
      isIdle: () => true,
      sessionManager: { getSessionFile: () => '/tmp/session-pi.jsonl', getSessionId: () => 'sess-1' },
    };
    fake.emit('session_start', { reason: 'startup' }, ctx);
    assert.equal(await waitFor(() => sessions.length >= 1 && reports.some((r) => r.state === 'idle')), true);
    assert.equal(sessions[0].agent_session_path, '/tmp/session-pi.jsonl');
    assert.equal(sessions[0].agent_session_id, 'sess-1');
    assert.equal(reports[0].source, 'agentsplit:pi');
    assert.equal(reports[0].agent_session_id, 'sess-1');

    fake.emit('agent_start', {}, ctx);
    assert.equal(await waitFor(() => reports.some((r) => r.state === 'working')), true);

    fake.emit('ui_prompt_start', { kind: 'select', title: 'Allow bash?' }, ctx);
    assert.equal(await waitFor(() => reports.some((r) => r.state === 'blocked' && r.message === 'Allow bash?')), true);
    fake.emit('ui_prompt_end', {}, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'working'), true);

    fake.emit('tool_approval_requested', { reason: 'Run command?', toolName: 'bash' }, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'blocked' && reports.at(-1)?.message === 'Run command?'), true);
    fake.emit('tool_approval_resolved', {}, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'working'), true);

    fake.emit('tool_execution_start', { toolName: 'ask', args: { questions: [{ question: 'Pick one?' }] } }, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.message === 'Pick one?'), true);
    fake.emit('tool_execution_end', { toolName: 'ask' }, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'working'), true);

    fake.events.emit('permissions:ui_prompt', { requestId: 'r1', surface: 'bash', value: 'git push' });
    assert.equal(await waitFor(() => reports.at(-1)?.message === 'bash: git push'), true);
    fake.events.emit('permissions:decision', { requestId: 'r1' });
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'working'), true);

    fake.emit('agent_end', {
      messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'rate limit exceeded' }],
    }, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'blocked' && reports.at(-1)?.message === 'rate limit exceeded'), true);

    fake.emit('agent_start', {}, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'working'), true);
    fake.emit('agent_end', { messages: [] }, ctx);
    assert.equal(await waitFor(() => reports.at(-1)?.state === 'idle', 1000), true);
  } finally {
    channel.close();
    restoreEnv(saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentSplit bridge mode forwards Pi permission/UI prompts as herdr:blocked', () => {
  const saved = snapshotEnv();
  try {
    process.env.HERDR_ENV = '1';
    process.env.HERDR_SOCKET_PATH = 'unused-pipe';
    process.env.HERDR_PANE_ID = 'p1';
    process.env.AGENTSPLIT_STATE_MODE = 'bridge';
    process.env.AGENTSPLIT_AGENT_ID = 'pi';
    const fake = createFakePi();
    agentsplitStateExtension(fake);
    const emitted = [];
    fake.events.on('herdr:blocked', (data) => emitted.push(data));
    fake.events.emit('permissions:ui_prompt', { requestId: 'r1', surface: 'bash', value: 'git push' });
    fake.emit('ui_prompt_start', { kind: 'confirm', title: 'Continue?' }, {});
    fake.events.emit('permissions:decision', { requestId: 'r1' });
    fake.emit('ui_prompt_end', {}, {});
    assert.deepEqual(emitted, [
      { active: true, label: 'bash: git push' },
      { active: false },
    ]);
  } finally {
    restoreEnv(saved);
  }
});

test('Pi/OMP launch injects the built-in state extension and resumes reported sessions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-launch-'));
  const agentDir = path.join(dir, 'agent-config');
  fs.mkdirSync(agentDir, { recursive: true });
  const runtime = loadRuntime({
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    configDir: path.join(dir, 'agentsplit-home'),
  });
  const manager = new PaneManager({
    runtime,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    platform: process.platform,
    processScan: false,
    logger: { warn() {} },
  });
  try {
    const pi = runtime.catalog.byId.get('pi');
    const omp = runtime.catalog.byId.get('omp');
    assert.equal(hasHerdrExtension('pi', { ...process.env, PI_CODING_AGENT_DIR: agentDir }), false);
    const piCmd = manager._launchCommandFor(pi, dir, { identity: { agentId: 'pi' }, resumeSession: null });
    assert.match(piCmd, /--extension\s+"?.*agentsplit-state-extension\.ts"?$/);
    const extPath = path.join(runtime.configDir, 'extensions', 'agentsplit-state-extension.ts');
    assert.equal(fs.existsSync(extPath), true);

    const piSessionFile = path.join(dir, 'pi-session.jsonl');
    const ompSessionFile = path.join(dir, 'omp-session.jsonl');
    fs.writeFileSync(piSessionFile, '{}\n');
    fs.writeFileSync(ompSessionFile, '{}\n');
    const piResume = manager._launchCommandFor(pi, dir, {
      identity: { agentId: 'pi' },
      resumeSession: { agent: 'pi', path: piSessionFile },
    });
    assert.ok(piResume.includes(`--session ${manager._quoteArg(piSessionFile)}`));
    assert.match(piResume, /--extension/);

    const ompResume = manager._launchCommandFor(omp, dir, {
      identity: { agentId: 'omp' },
      resumeSession: { agent: 'omp', path: ompSessionFile },
    });
    assert.ok(ompResume.includes(`--resume=${manager._quoteArg(ompSessionFile)}`));
    assert.match(ompResume, /--extension/);

    const piIdResume = manager._launchCommandFor(pi, dir, {
      identity: { agentId: 'pi' },
      resumeSession: { agent: 'pi', path: path.join(dir, 'missing.jsonl'), id: 'sess-uuid' },
    });
    assert.ok(piIdResume.includes('--session-id "sess-uuid"'));
    const ompIdResume = manager._launchCommandFor(omp, dir, {
      identity: { agentId: 'omp' },
      resumeSession: { agent: 'omp', path: path.join(dir, 'missing.jsonl'), id: 'sess-uuid' },
    });
    assert.ok(ompIdResume.includes('--session-id="sess-uuid"'));

    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const ompHome = manager._launchCommandFor(omp, home, { identity: { agentId: 'omp' }, resumeSession: null });
    assert.match(ompHome, /--allow-home/);
  } finally {
    manager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installGlobalStateExtensions writes only standalone extension files into existing config dirs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-install-ext-'));
  try {
    const home = dir;
    const piAgent = path.join(home, '.pi', 'agent');
    const ompAgent = path.join(home, '.omp', 'agent');
    fs.mkdirSync(piAgent, { recursive: true });
    fs.mkdirSync(ompAgent, { recursive: true });
    const env = { ...process.env, USERPROFILE: home, HOME: home };
    delete env.PI_CODING_AGENT_DIR;
    delete env.AGENTSPLIT_INSTALL_EXTENSIONS;
    const result = installGlobalStateExtensions(env, { warn() {} });
    assert.equal(result.installed.length, 2);
    assert.equal(hasAgentSplitExtension('pi', env), true);
    assert.equal(hasAgentSplitExtension('omp', env), true);
    assert.equal(fs.existsSync(path.join(piAgent, 'extensions', 'agentsplit-state-extension.ts')), true);
    assert.equal(fs.existsSync(path.join(ompAgent, 'extensions', 'agentsplit-state-extension.ts')), true);
    // Settings files are not created or modified.
    assert.equal(fs.existsSync(path.join(piAgent, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(ompAgent, 'config.yml')), false);
    const disabled = installGlobalStateExtensions({ ...env, AGENTSPLIT_INSTALL_EXTENSIONS: '0' }, { warn() {} });
    assert.deepEqual(disabled.installed, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PaneManager persists pane state and restores IDs/titles/resume session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pane-state-'));
  const stateFile = path.join(dir, 'panes.json');
  const runtime = loadRuntime({
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(dir, 'agent-config') },
    configDir: path.join(dir, 'agentsplit-home'),
  });
  const first = new PaneManager({
    runtime,
    platform: process.platform,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
    paneStateFile: stateFile,
  });
  try {
    const piPane = first._newPaneRecord({
      id: 'p2',
      title: 'Pi project',
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      requestedAdapterId: 'pi',
    });
    piPane.agentSession = {
      agent: 'pi',
      path: 'C:/sessions/p2.jsonl',
      id: 'sess-p2',
      source: 'agentsplit:pi',
      updatedAt: Date.now(),
    };
    first.panes.set('p2', piPane);
    const shellPane = first._newPaneRecord({
      id: 'p1',
      title: 'My Shell',
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
    });
    first.panes.set('p1', shellPane);
    first._savePersistedPanes();
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.panes.length, 2);
    const savedPi = saved.panes.find((entry) => entry.id === 'p2');
    assert.equal(savedPi.title, 'Pi project');
    assert.deepEqual(savedPi.resumeSession, {
      agent: 'pi',
      path: 'C:/sessions/p2.jsonl',
      id: 'sess-p2',
      source: 'agentsplit:pi',
    });
    first.close();

    const second = new PaneManager({
      runtime,
      platform: process.platform,
      processScan: false,
      herdrBridge: false,
      logger: { warn() {} },
      paneStateFile: stateFile,
    });
    const spawned = [];
    second.spawn = (input, opts) => {
      spawned.push({ input, opts });
      return { id: opts.id };
    };
    try {
      assert.equal(second.restorePersistedPanes(), 2);
      const restoredPi = spawned.find((item) => item.opts.id === 'p2');
      assert.equal(restoredPi.input.adapterId, 'pi');
      assert.equal(restoredPi.input.title, 'Pi project');
      assert.equal(restoredPi.input.resumeSession.agent, 'pi');
      assert.equal(restoredPi.input.resumeSession.path, 'C:/sessions/p2.jsonl');
      assert.equal(restoredPi.input.resumeSession.id, 'sess-p2');
      const restoredShell = spawned.find((item) => item.opts.id === 'p1');
      assert.equal(restoredShell.input.adapterId, 'shell');
      assert.equal(restoredShell.input.title, 'My Shell');
      assert.equal(restoredShell.input.resumeSession, null);
    } finally {
      second.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('describeOmp and describePi report config, model, extensions and herdr integration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-omp-pi-'));
  try {
    const project = path.join(dir, 'project');
    const ompConfig = path.join(dir, 'omp-agent');
    const piConfig = path.join(dir, 'pi-agent');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(ompConfig, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(piConfig, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(piConfig, 'install'), { recursive: true });

    fs.writeFileSync(
      path.join(ompConfig, 'config.yml'),
      'modelRoles:\n  default: zg-newapi/deepseek-v4.1-flash:max\n  smol: small-model\ntheme:\n  dark: titanium\n',
    );
    fs.writeFileSync(path.join(ompConfig, 'extensions', 'herdr-omp-agent-state.ts'), '');
    fs.writeFileSync(path.join(ompConfig, 'extensions', 'helper.js'), '');
    fs.writeFileSync(path.join(ompConfig, 'mcp.json'), JSON.stringify({ mcpServers: { a: {}, b: {} } }));

    fs.writeFileSync(
      path.join(piConfig, 'settings.json'),
      JSON.stringify({ defaultProvider: 'newapi', defaultModel: 'model-x', packages: ['pkg-a'] }),
    );
    fs.writeFileSync(path.join(piConfig, 'auth.json'), JSON.stringify({ provider: { type: 'api_key', key: 'secret' } }));
    fs.writeFileSync(path.join(piConfig, 'extensions', 'herdr-agent-state.ts'), '');
    fs.writeFileSync(path.join(piConfig, 'mcp.json'), JSON.stringify({ mcpServers: { one: {} } }));
    fs.writeFileSync(path.join(piConfig, 'install', 'current-version'), '1.10.0\n');

    const omp = describeOmp(process.execPath, project, { ...process.env, PI_CODING_AGENT_DIR: ompConfig });
    assert.equal(omp.installed, true);
    assert.equal(omp.configExists, true);
    assert.equal(omp.modelLabel, 'zg-newapi/deepseek-v4.1-flash:max');
    assert.equal(omp.herdrExtension, true);
    assert.equal(omp.extensionCount, 2);
    assert.equal(omp.mcpServers, 2);
    assert.equal(omp.isHomeDir, false);

    const pi = describePi(process.execPath, project, { ...process.env, PI_CODING_AGENT_DIR: piConfig });
    assert.equal(pi.installed, true);
    assert.equal(pi.version, '1.10.0');
    assert.equal(pi.configExists, true);
    assert.equal(pi.modelLabel, 'newapi/model-x');
    assert.equal(pi.credentialProviders, 1);
    assert.equal(pi.credentialsPresent, true);
    assert.equal(pi.extensionCount, 2);
    assert.equal(pi.herdrExtension, true);
    assert.equal(pi.mcpServers, 1);
    assert.equal(JSON.stringify(pi).includes('secret'), false);

    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    assert.equal(describePi(process.execPath, home, { ...process.env, PI_CODING_AGENT_DIR: piConfig }).isHomeDir, true);
    assert.equal(describeOmp(null, project, {}).installed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
