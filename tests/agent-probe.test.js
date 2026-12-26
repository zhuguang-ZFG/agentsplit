import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adapterCapabilities, describePaneDelegation, detectPaneModel, probeAgents } from '../src/agent-probe.js';
import { encodeClaudeProjectDir } from '../src/agent-sessions.js';
import { embitProjectHome } from '../src/embit.js';

function makeEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    PI_CODING_AGENT_DIR: path.join(home, '.pi-agent'),
    EMBIT_HOME: path.join(root, 'embit-state'),
  };
  return { root, home, cwd, env };
}

function writeFile(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`, 'utf8');
  return file;
}

test('detectPaneModel reads the latest model from Claude, Codex and Pi/OMP session files', async (t) => {
  const { cwd, env } = makeEnv(t);
  // Claude: file located by encoded cwd + session id, latest assistant model wins.
  const claudeFile = writeFile(
    path.join(env.CLAUDE_CONFIG_DIR, 'projects', encodeClaudeProjectDir(cwd), 'claude-sess-1.jsonl'),
    [
      { type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-old' } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-new' } },
    ],
  );
  const claude = await detectPaneModel({
    pane: { cwd, agent: { id: 'claude' }, agentSession: { agent: 'claude', id: 'claude-sess-1', path: null } },
    env,
    adapter: { id: 'claude' },
  });
  assert.deepEqual(claude, { name: 'claude-new', source: 'claude-session' });
  assert.ok(fs.existsSync(claudeFile));

  // Codex: turn_context / token_usage_record / session_meta model fields.
  const codexFile = writeFile(path.join(env.CODEX_HOME, 'sessions', 'rollout-x.jsonl'), [
    { type: 'session_meta', payload: { id: 'codex-sess-1', cwd } },
    { type: 'turn_context', payload: { model: 'gpt-old' } },
    { type: 'turn_context', payload: { model: 'gpt-new' } },
  ]);
  const codex = await detectPaneModel({
    pane: { cwd, agent: { id: 'codex' }, agentSession: { agent: 'codex', id: 'codex-sess-1', path: codexFile } },
    env,
    adapter: { id: 'codex' },
  });
  assert.deepEqual(codex, { name: 'gpt-new', source: 'codex-session' });

  // OMP: assistant message carries message.model.
  const ompFile = writeFile(path.join(env.PI_CODING_AGENT_DIR, 'sessions', 'omp-sess-1.jsonl'), [
    { type: 'message', message: { role: 'assistant', model: 'deepseek-omp' } },
  ]);
  const omp = await detectPaneModel({
    pane: { cwd, agent: { id: 'omp' }, agentSession: { agent: 'omp', id: 'omp-sess-1', path: ompFile } },
    env,
    adapter: { id: 'omp' },
  });
  assert.deepEqual(omp, { name: 'deepseek-omp', source: 'omp-session' });

  // Pi: model_change row, file located by id under the Pi sessions root.
  const piFile = writeFile(path.join(env.PI_CODING_AGENT_DIR, 'sessions', 'pi-sess-1.jsonl'), [
    { type: 'model_change', model: 'pi-model-1' },
  ]);
  const pi = await detectPaneModel({
    pane: { cwd, agent: { id: 'pi' }, agentSession: { agent: 'pi', id: 'pi-sess-1', path: null } },
    env,
    adapter: { id: 'pi' },
  });
  assert.deepEqual(pi, { name: 'pi-model-1', source: 'pi-session' });
  assert.ok(fs.existsSync(piFile));

  // Unknown session data returns nulls instead of throwing.
  const unknown = await detectPaneModel({
    pane: { cwd, agent: { id: 'claude' }, agentSession: { agent: 'claude', id: 'missing', path: null } },
    env,
    adapter: { id: 'claude' },
  });
  assert.deepEqual(unknown, { name: null, source: null });
});

test('detectPaneModel reads OpenCode SQLite models and Embit config models', async (t) => {
  const { root, cwd, env } = makeEnv(t);
  let sqlite = null;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    sqlite = null;
  }
  if (sqlite && typeof sqlite.DatabaseSync === 'function') {
    const dbFile = path.join(root, 'opencode.db');
    env.OPENCODE_DB = dbFile;
    const db = new sqlite.DatabaseSync(dbFile);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, model TEXT, directory TEXT)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER, data TEXT)');
    db.prepare('INSERT INTO session (id, model, directory) VALUES (?, ?, ?)').run(
      'ses-1', JSON.stringify({ id: 'beam-free', providerID: 'opencode' }), cwd,
    );
    db.prepare('INSERT INTO session (id, model, directory) VALUES (?, ?, ?)').run('ses-2', '', cwd);
    db.prepare('INSERT INTO message (id, session_id, time_updated, data) VALUES (?, ?, ?, ?)').run(
      'msg-1', 'ses-2', 10, JSON.stringify({ role: 'assistant', modelID: 'msg-model', providerID: 'openai' }),
    );
    db.close();
    const fromSession = await detectPaneModel({
      pane: { cwd, agent: { id: 'opencode' }, agentSession: { agent: 'opencode', id: 'ses-1', path: null } },
      env,
      adapter: { id: 'opencode' },
    });
    assert.deepEqual(fromSession, { name: 'beam-free', provider: 'opencode', source: 'opencode-db' });
    const fromMessage = await detectPaneModel({
      pane: { cwd, agent: { id: 'opencode' }, agentSession: { agent: 'opencode', id: 'ses-2', path: null } },
      env,
      adapter: { id: 'opencode' },
    });
    assert.deepEqual(fromMessage, { name: 'msg-model', provider: 'openai', source: 'opencode-db' });
  }

  const exe = path.join(root, 'embit', 'embit-agent.cmd');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  const embitHome = embitProjectHome(path.resolve(exe), cwd, env);
  writeFile(path.join(embitHome, 'config.toml'), [
    'telemetry = false',
    'default_model = "embit-default"',
    '[providers.embit]',
    'type = "openai"',
    'base_url = "https://old.example/v1"',
    'api_key_env = "EMBIT_API_KEY"',
    '[models.embit-default]',
    'provider = "embit"',
    'model = "embit-model-x"',
  ]);
  const embit = await detectPaneModel({
    pane: { cwd, agent: { id: 'embit' }, agentSession: null },
    env,
    adapter: { id: 'embit', executablePath: exe },
  });
  assert.deepEqual(embit, { name: 'embit-model-x', source: 'embit-config' });
});

test('adapterCapabilities explains tool injection, status detection and delegation readiness', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-probe-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const isolatedEnv = { HOME: home, USERPROFILE: home };
  const claude = adapterCapabilities({ id: 'claude', executablePath: 'C:/bin/claude', manifestDef: { rules: [] } }, { mcpConfig: {} });
  assert.equal(claude.installed, true);
  assert.equal(claude.toolInjection.mode, 'mcp');
  assert.equal(claude.canSelfReport, true);
  assert.equal(claude.statusDetection.manifest, true);
  assert.equal(claude.delegatable, true);
  assert.equal(claude.resumable, true);
  assert.equal(claude.sessionHistory, true);
  assert.equal(claude.usage, true);

  const codexNoProfile = adapterCapabilities({ id: 'codex', executablePath: 'C:/bin/codex', manifestDef: { rules: [] } }, { mcpConfig: {} });
  assert.equal(codexNoProfile.toolInjection.mode, 'none');
  assert.match(codexNoProfile.toolInjection.detail, /CODEX_HOME/);
  const codexWithProfile = adapterCapabilities(
    { id: 'codex', executablePath: 'C:/bin/codex', manifestDef: { rules: [] } },
    { mcpConfig: { codexProfile: 'C:/codex/agentsplit-mcp.config.toml' } },
  );
  assert.equal(codexWithProfile.toolInjection.mode, 'mcp');

  const opencode = adapterCapabilities({ id: 'opencode', executablePath: 'C:/bin/opencode', manifestDef: { rules: [] } }, { mcpConfig: {} });
  assert.equal(opencode.toolInjection.mode, 'mcp');
  assert.equal(opencode.sessionHistory, false);
  assert.equal(opencode.usage, true);

  const omp = adapterCapabilities({ id: 'omp', executablePath: 'C:/bin/omp', manifestDef: null }, { mcpConfig: {}, extensionEnabled: false, env: isolatedEnv });
  assert.equal(omp.toolInjection.mode, 'cli-hint');
  assert.equal(omp.statusDetection.extension, false);
  assert.equal(omp.delegatable, false);
  assert.equal(omp.delegationBlocker, 'extension-not-enabled');
  const ompExt = adapterCapabilities({ id: 'omp', executablePath: 'C:/bin/omp', manifestDef: null }, { mcpConfig: {}, extensionEnabled: true, env: isolatedEnv });
  assert.equal(ompExt.delegatable, true);
  assert.equal(ompExt.resumable, true);
  assert.equal(ompExt.sessionHistory, true);

  const aider = adapterCapabilities({ id: 'aider', executablePath: 'C:/bin/aider', manifestDef: null }, { mcpConfig: {}, env: isolatedEnv });
  assert.equal(aider.toolInjection.mode, 'none');
  assert.equal(aider.delegatable, false);
  assert.equal(aider.delegationBlocker, 'no-status-detector');
});

test('describePaneDelegation mirrors isAvailableAgent with stable reason codes', () => {
  const base = {
    id: 'p1', running: true, remote: null, inputLocked: false, delegatePending: false,
    agent: { id: 'claude', name: 'Claude', source: 'process' },
    status: 'idle', statusSource: 'manifest', programStatus: null,
  };
  assert.deepEqual(describePaneDelegation(base), { ready: true, reason: null });
  assert.equal(describePaneDelegation({ ...base, status: 'working' }).reason, 'status-working');
  assert.equal(describePaneDelegation({ ...base, inputLocked: true }).reason, 'input-locked');
  assert.equal(describePaneDelegation({ ...base, remote: { kind: 'ssh' } }).reason, 'remote');
  assert.equal(describePaneDelegation({ ...base, delegatePending: true }).reason, 'delegate-pending');
  assert.equal(describePaneDelegation({ ...base, running: false }).reason, 'not-running');
  assert.equal(describePaneDelegation({ ...base, agent: null }).reason, 'not-an-agent');
  assert.equal(describePaneDelegation({ ...base, agent: { id: 'claude', source: 'signal' } }).reason, 'identity-signal-only');
  assert.equal(describePaneDelegation({ ...base, agent: { id: 'claude', source: 'manual' } }).reason, 'identity-manual');
  // OSC 7501 error panes map to status idle but must not be delegation targets.
  assert.deepEqual(
    describePaneDelegation({
      ...base,
      agent: { id: 'claude', source: 'program-status' },
      statusSource: 'program-status',
      programStatus: { state: 'error' },
    }),
    { ready: false, reason: 'identity-program-status' },
  );
  const aiderCaps = { delegatable: false, delegationBlocker: 'no-status-detector' };
  const aiderPane = {
    ...base,
    agent: { id: 'aider', source: 'process' },
    status: 'unknown',
  };
  assert.equal(
    describePaneDelegation(aiderPane, aiderCaps).reason,
    'no-status-detector (no-status-detector)',
  );
});

test('probeAgents reports pane models, delegation reasons, adapter capabilities and filters', async (t) => {
  const { root, cwd, env } = makeEnv(t);
  const projectB = path.join(root, 'other');
  fs.mkdirSync(projectB, { recursive: true });
  const claudeFile = writeFile(
    path.join(env.CLAUDE_CONFIG_DIR, 'projects', encodeClaudeProjectDir(cwd), 'sess-probe.jsonl'),
    [{ type: 'assistant', message: { role: 'assistant', model: 'claude-probe-model' } }],
  );
  const adapters = [
    { id: 'claude', name: 'Claude Code', executablePath: 'C:/bin/claude', manifestDef: { version: '1', rules: [] } },
    { id: 'codex', name: 'Codex', executablePath: 'C:/bin/codex', manifestDef: { version: '1', rules: [] } },
    { id: 'omp', name: 'Oh My Pi', executablePath: 'C:/bin/omp', manifestDef: null },
    { id: 'aider', name: 'Aider', executablePath: 'C:/bin/aider', manifestDef: null },
  ];
  const claudePane = {
    id: 'p1', title: 'Claude', cwd, projectPath: cwd,
    agent: { id: 'claude', name: 'Claude Code', source: 'process' },
    status: 'idle', statusSource: 'manifest', programStatus: null,
    running: true, remote: null, inputLocked: false, delegatePending: false, stateChangedAt: 100,
    agentSession: { agent: 'claude', id: 'sess-probe', path: claudeFile },
  };
  const workingPane = {
    id: 'p2', title: 'Codex', cwd, projectPath: cwd,
    agent: { id: 'codex', name: 'Codex', source: 'process' },
    status: 'working', statusSource: 'manifest', programStatus: null,
    running: true, remote: null, inputLocked: false, delegatePending: false, stateChangedAt: 200,
    agentSession: null,
  };
  const otherPane = {
    id: 'p3', title: 'Aider', cwd: projectB, projectPath: projectB,
    agent: { id: 'aider', name: 'Aider', source: 'process' },
    status: 'unknown', statusSource: 'identity', programStatus: null,
    running: true, remote: null, inputLocked: false, delegatePending: false, stateChangedAt: 300,
    agentSession: null,
  };
  const manager = {
    runtime: { catalog: { adapters, byId: new Map(adapters.map((item) => [item.id, item])) } },
    listPanes: () => [claudePane, workingPane, otherPane],
    herdrBridge: null,
    _agentMcp: () => ({ claudeFile: 'x', codexProfile: null, hintFile: 'h', spec: {} }),
    sampler: { enabled: true },
  };

  const filtered = await probeAgents({ manager, env, projectPath: cwd });
  assert.equal(filtered.projectPath, path.resolve(cwd));
  assert.deepEqual(filtered.panes.map((item) => item.id), ['p1', 'p2']);
  assert.equal(filtered.processScan.enabled, true);
  const readyPane = filtered.panes.find((item) => item.id === 'p1');
  assert.equal(readyPane.idleAgent, true);
  assert.deepEqual(readyPane.delegation, { ready: true, reason: null });
  assert.deepEqual(readyPane.model, { name: 'claude-probe-model', source: 'claude-session' });
  assert.equal(readyPane.capabilities.toolInjection.mode, 'mcp');
  const busyPane = filtered.panes.find((item) => item.id === 'p2');
  assert.equal(busyPane.idleAgent, false);
  assert.equal(busyPane.delegation.reason, 'status-working');
  assert.deepEqual(busyPane.model, { name: null, source: null });

  const codexAdapter = filtered.adapters.find((item) => item.id === 'codex');
  assert.equal(codexAdapter.capabilities.toolInjection.mode, 'none');
  assert.equal(codexAdapter.capabilities.delegatable, true);
  const ompAdapter = filtered.adapters.find((item) => item.id === 'omp');
  assert.equal(ompAdapter.capabilities.toolInjection.mode, 'cli-hint');
  assert.equal(ompAdapter.capabilities.delegatable, false);
  const aiderAdapter = filtered.adapters.find((item) => item.id === 'aider');
  assert.equal(aiderAdapter.capabilities.delegatable, false);
  assert.equal(aiderAdapter.capabilities.delegationBlocker, 'no-status-detector');

  const byPane = await probeAgents({ manager, env, paneId: 'p3' });
  assert.deepEqual(byPane.panes.map((item) => item.id), ['p3']);
  assert.match(byPane.panes[0].delegation.reason, /^no-status-detector/);
  assert.equal(byPane.adapters.length, 4);
});
