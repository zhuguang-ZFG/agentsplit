import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attachCodexReporter } from '../src/agents/codex-session.js';
import { HerdrChannel } from '../src/herdr-channel.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaneManager } from '../src/pane-manager.js';
import { paneDescriptorFromMeta } from '../public/src/workspace-model.js';
import { readCodexSessions, readCodexSessionsAsync } from '../src/agent-sessions.js';
import { embitProjectHome } from '../src/embit.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function writeCodexSession(codexHome, timestamp, id, cwd, { day = new Date(timestamp), body = null } = {}) {
  const dir = path.join(
    codexHome,
    'sessions',
    String(day.getFullYear()),
    pad2(day.getMonth() + 1),
    pad2(day.getDate()),
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${id}.jsonl`);
  const meta = body ?? JSON.stringify({ type: 'session_meta', payload: { id, session_id: id, cwd, timestamp: new Date(timestamp).toISOString() } });
  fs.writeFileSync(file, `${meta}\n{"type":"event"}\n`);
  return file;
}

function createManager(env = {}) {
  const claude = {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    launch: 'claude',
    executablePath: '/usr/bin/claude',
    builtin: true,
  };
  const codex = {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    launch: 'codex',
    executablePath: '/usr/bin/codex',
    builtin: true,
  };
  const runtime = { catalog: { byId: new Map([['claude', claude], ['codex', codex]]), index: [] } };
  const manager = new PaneManager({
    runtime,
    env: { ...process.env, ...env },
    platform: process.platform,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  return { manager, claude, codex };
}

test('Codex session switch replaces the restored ID and path even before process detection', () => {
  const { manager, codex } = createManager();
  const pane = manager._newPaneRecord({ id: 'p3', cwd: process.cwd(), requestedAdapterId: 'codex' });
  manager.panes.set(pane.id, pane);
  pane.running = true;
  pane.codexReporterId = 'current';
  pane.resumeSession = { agent: 'codex', id: 'old', path: 'old.jsonl' };
  manager._prepareAgentSession(pane, codex);
  const report = (id, seq, reporter = 'current') => manager._onHerdrAgentSession({
    pane_id: pane.id, reporter_id: reporter, agent: 'codex', agent_session_id: id, seq,
  });
  try {
    let meta;
    manager.on('pane', (value) => { meta = value; });
    report('new', '639000000000000001');
    report('latest', '639000000000000002');
    report('late', '639000000000000001');
    report('other', '639000000000000003', 'previous');
    assert.equal(meta.agentSession.id, 'latest');
    assert.equal(meta.agentSession.path, null);
    assert.equal(pane.resumeSession, null);
    const [saved] = manager._persistedPaneEntries();
    assert.equal(saved.resumeSession.id, 'latest');
    assert.ok(manager._launchCommandFor(codex, pane.cwd, saved).includes('resume ' + manager._quoteArg('latest')));
  } finally { manager.close(); }
});

test('continuous pane updates share a pending save and persist the newest Codex ID', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-persist-'));
  const paneStateFile = path.join(root, 'panes.json');
  const manager = new PaneManager({ runtime: { catalog: { byId: new Map(), index: [] } }, paneStateFile, processScan: false, herdrBridge: false });
  try {
    const pane = manager._newPaneRecord({ id: 'p3', cwd: root, requestedAdapterId: 'codex' });
    manager.panes.set(pane.id, pane);
    pane.resumeSession = { agent: 'codex', id: 'old' };
    manager._schedulePersist();
    const pending = manager.persistTimer;
    pane.agentSession = { agent: 'codex', id: 'new' };
    manager._schedulePersist();
    assert.equal(manager.persistTimer, pending);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(JSON.parse(fs.readFileSync(paneStateFile, 'utf8')).panes[0].resumeSession.id, 'new');
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows Codex reporter forwards Herdr SessionStart arguments to the pane socket', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit codex '));
  const channel = new HerdrChannel();
  try {
    await channel.start();
    const pane = {};
    const env = { ...process.env, CODEX_HOME: root, HERDR_SOCKET_PATH: channel.envSocketValue, HERDR_PANE_ID: 'p3' };
    fs.writeFileSync(path.join(root, 'herdr-agent-state.ps1'), '');
    attachCodexReporter(env, pane, root);
    let report;
    channel.onAgentSession = (params) => { report = params; };
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', env.HERDR_BIN_PATH,
      'pane', 'report-agent-session', 'p3', '--source', 'herdr:codex', '--agent', 'codex', '--seq', '639000000000000002',
      '--agent-session-id', 'new-session', '--session-start-source', 'resume'], { env, windowsHide: true, timeout: 10000 });
    assert.equal(report?.reporter_id, pane.codexReporterId);
    assert.equal(report?.agent_session_id, 'new-session');
    assert.equal(report?.seq, '639000000000000002');
  } finally {
    channel.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readCodexSessions filters by cwd, creation window and reads only session_meta', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-codex-sessions-'));
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'project');
  const otherProject = path.join(root, 'other');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(otherProject, { recursive: true });
  const env = { CODEX_HOME: codexHome };
  const now = Date.now();
  try {
    const recentId = '11111111-1111-4111-8111-111111111111';
    const otherId = '22222222-2222-4222-8222-222222222222';
    const oldCreatedId = '33333333-3333-4333-8333-333333333333';
    const oldMtimeId = '44444444-4444-4444-8444-444444444444';
    const invalidPath = writeCodexSession(codexHome, now - 1000, recentId, project);
    writeCodexSession(codexHome, now - 1000, otherId, otherProject);
    writeCodexSession(codexHome, now - 60000, oldCreatedId, project);
    const oldMtimePath = writeCodexSession(codexHome, now - 1000, oldMtimeId, project);
    fs.utimesSync(oldMtimePath, new Date(2000, 0, 1), new Date(2000, 0, 1));
    fs.writeFileSync(path.join(path.dirname(invalidPath), 'rollout-bad.jsonl'), 'not json\n');

    const sessions = readCodexSessions(project, env, { sinceMs: now - 5000, now });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, recentId);
    assert.equal(sessions[0].path, invalidPath);
    assert.equal(sessions[0].cwd, path.resolve(project));

    const all = readCodexSessions(project, env, { now });
    assert.deepEqual(
      all.map((session) => session.sessionId).sort(),
      [recentId, oldCreatedId, oldMtimeId].sort(),
    );
    assert.equal(readCodexSessions(project, env, { now, limit: 1 }).length, 1);
    assert.deepEqual(readCodexSessions(project, { CODEX_HOME: path.join(root, 'missing') }, { now }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PaneManager prepares Claude session IDs and resumes Claude/Codex commands', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-agent-resume-'));
  const { manager, claude, codex } = createManager({ CODEX_HOME: path.join(root, 'codex') });
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir, { recursive: true });
  try {
    const claudePane = manager._newPaneRecord({
      id: 'p1',
      title: 'Claude',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'claude',
    });
    manager._prepareAgentSession(claudePane, claude);
    assert.equal(claudePane.agentSession.agent, 'claude');
    assert.match(claudePane.agentSession.id, UUID_RE);
    assert.equal(claudePane.agentSession.source, 'claude:session-id');
    assert.equal(claudePane.claudeSessionId, claudePane.agentSession.id);
    const freshClaude = manager._launchCommandFor(claude, dir, claudePane);
    assert.ok(freshClaude.includes(`--session-id ${manager._quoteArg(claudePane.claudeSessionId)}`));

    const resumeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const resumedClaudePane = manager._newPaneRecord({
      id: 'p2',
      title: 'Claude resumed',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'claude',
    });
    resumedClaudePane.resumeSession = {
      agent: 'claude',
      id: resumeId,
      path: null,
      source: 'claude:session-id',
    };
    manager._prepareAgentSession(resumedClaudePane, claude);
    assert.equal(resumedClaudePane.agentSession.id, resumeId);
    assert.equal(resumedClaudePane.agentSession.source, 'claude:session-id');
    const resumedClaude = manager._launchCommandFor(claude, dir, resumedClaudePane);
    assert.ok(resumedClaude.includes(`--resume ${manager._quoteArg(resumeId)}`));
    assert.equal(resumedClaude.includes('--session-id'), false);

    const codexId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const codexPane = manager._newPaneRecord({
      id: 'p3',
      title: 'Codex',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'codex',
    });
    codexPane.resumeSession = { agent: 'codex', id: codexId, path: null, source: 'codex:rollout' };
    manager._prepareAgentSession(codexPane, codex);
    assert.equal(codexPane.agentSession.id, codexId);
    const resumedCodex = manager._launchCommandFor(codex, dir, codexPane);
    assert.ok(resumedCodex.includes(`resume ${manager._quoteArg(codexId)}`));

    claudePane.identity = { agentId: 'claude', source: 'process', via: null, process: null };
    codexPane.identity = { agentId: 'codex', source: 'process', via: null, process: null };
    manager.panes.set(claudePane.id, claudePane);
    manager.panes.set(codexPane.id, codexPane);
    const persisted = manager._persistedPaneEntries();
    assert.equal(persisted.find((entry) => entry.id === 'p1').resumeSession.id, claudePane.agentSession.id);
    assert.equal(persisted.find((entry) => entry.id === 'p3').resumeSession.id, codexId);

    const started = [];
    manager._startPaneProcess = (targetPane) => {
      started.push(targetPane);
      targetPane.running = true;
    };
    manager.seq = 10;
    manager.spawn({
      adapterId: 'claude',
      cwd: dir,
      resumeSession: { agent: 'claude', id: resumeId, source: 'claude:session-id' },
    });
    assert.equal(started.length, 1);
    assert.equal(started[0].resumeSession.agent, 'claude');
    assert.equal(started[0].resumeSession.id, resumeId);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex survives a missing process sample before restart and clean exit', async () => {
  const { manager, codex } = createManager();
  try {
    const pane = manager._newPaneRecord({ id: 'p1', title: 'Codex', cwd: process.cwd(), cols: 80, rows: 24, requestedAdapterId: 'codex' });
    manager.panes.set(pane.id, pane);
    pane.running = true;
    pane.identity = { agentId: 'codex', source: 'process' };
    pane.agentSession = { agent: 'codex', id: 'keep-me', source: 'codex:rollout' };
    manager._resolveIdentity = () => ({ agentId: null, source: 'none' });
    manager._evaluatePane(pane);
    assert.equal(manager.getMeta(pane.id).agentSession, null);
    assert.equal(manager.getMeta(pane.id).resumeSession?.id, 'keep-me');
    assert.equal(manager._persistedPaneEntries()[0].resumeSession?.id, 'keep-me');
    manager._startPaneProcess = (record) => {
      manager._prepareAgentSession(record, codex);
      record.running = true;
    };
    manager.restart(pane.id);
    assert.equal(pane.agentSession?.id, 'keep-me');
    pane.identity = { agentId: 'codex', source: 'process' };
    manager._evaluatePane(pane);
    manager._onExit(pane, { exitCode: 0 });
    assert.equal(manager.getMeta(pane.id).resumeSession?.id, 'keep-me');
    assert.ok(manager.claimedSessionIds().has('keep-me'));
  } finally {
    manager.close();
  }
});

test('a delayed Codex scan cannot claim a later launch or a result from a previous directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-codex-delayed-'));
  const { manager } = createManager({ CODEX_HOME: root });
  try {
    const now = Date.now();
    const [idle, fresh] = ['p1', 'p2'].map((id, index) => {
      const pane = manager._newPaneRecord({ id, title: id, cwd: root, cols: 80, rows: 24, requestedAdapterId: 'codex' });
      pane.running = true;
      pane.startedAt = now - (index ? 1000 : 60000);
      manager.panes.set(id, pane);
      return pane;
    });
    writeCodexSession(root, now - 500, 'fresh', root);
    await manager._maybeTrackCodexSession(idle);
    assert.equal(idle.agentSession, null);
    const pending = manager._maybeTrackCodexSession(fresh);
    fresh.cwd = path.join(root, 'sessions');
    await pending;
    assert.equal(fresh.agentSession, null);
    fresh.cwd = root;
    fresh.lastCodexSessionCheck = 0;
    await manager._maybeTrackCodexSession(fresh);
    assert.equal(fresh.agentSession?.id, 'fresh');
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex tracking selects the oldest eligible rollout before limiting a busy directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-codex-limit-'));
  const { manager } = createManager({ CODEX_HOME: root });
  try {
    const pane = manager._newPaneRecord({ id: 'p1', title: 'Codex', cwd: root, cols: 80, rows: 24, requestedAdapterId: 'codex' });
    pane.running = true;
    pane.startedAt = Date.now() - 3000;
    manager.panes.set(pane.id, pane);
    for (let i = 0; i < 55; i++) writeCodexSession(root, pane.startedAt - 100 + i, 'stale-' + i, root);
    for (let i = 0; i < 25; i++) writeCodexSession(root, pane.startedAt + 10 + i, 'thread-' + i, root);
    await manager._maybeTrackCodexSession(pane);
    assert.equal(pane.agentSession?.id, 'thread-0');
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex restore keeps the original CLI thread through exit and project snapshots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-codex-restore-'));
  const { manager, codex } = createManager({ CODEX_HOME: root });
  const start = Date.now() - 2000;
  function createPane(id) {
    const pane = manager._newPaneRecord({ id, title: id, cwd: root, cols: 80, rows: 24, requestedAdapterId: 'codex' });
    pane.running = true;
    pane.startedAt = start;
    pane.identity = { agentId: 'codex', source: 'process' };
    manager.panes.set(id, pane);
    return pane;
  }
  try {
    const pane = createPane('p1');
    writeCodexSession(root, start - 10, 'previous', root);
    for (const [id, source] of [['child', { subagent: 'review' }], ['editor', 'vscode'], ['batch', 'exec'], ['original', 'cli']]) {
      const timestamp = start + (id === 'original' ? 500 : 100);
      const body = JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source, timestamp: new Date(timestamp).toISOString() } });
      writeCodexSession(root, timestamp, id, root, { body });
    }
    await manager._maybeTrackCodexSession(pane);
    assert.equal(pane.agentSession?.id, 'original');
    manager._onExit(pane, { exitCode: 0 }, null);
    const meta = manager.getMeta(pane.id);
    assert.equal(meta.agentSession, null);
    const descriptor = paneDescriptorFromMeta(meta);
    assert.equal(descriptor.resumeSession?.id, 'original');
    assert.deepEqual(manager._persistedPaneEntries()[0].resumeSession, descriptor.resumeSession);
    assert.ok(manager._launchCommandFor(codex, root, descriptor).includes('resume ' + manager._quoteArg('original')));
    const second = createPane('p2');
    writeCodexSession(root, start + 1000, 'second', root);
    await manager._maybeTrackCodexSession(second);
    assert.equal(second.agentSession?.id, 'second');
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PaneManager tracks a new Codex rollout and claims it for only one pane', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-codex-track-'));
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const { manager, codex } = createManager({ CODEX_HOME: codexHome });
  try {
    const now = Date.now();
    const firstId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const secondId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const pane1 = manager._newPaneRecord({
      id: 'p1',
      title: 'Codex 1',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'codex',
    });
    pane1.running = true;
    pane1.startedAt = now - 1000;
    pane1.identity = { agentId: 'codex', source: 'process', via: null, process: null };
    manager.panes.set(pane1.id, pane1);
    const pane2 = manager._newPaneRecord({
      id: 'p2',
      title: 'Codex 2',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'codex',
    });
    pane2.running = true;
    pane2.startedAt = now - 1000;
    pane2.identity = { agentId: 'codex', source: 'process', via: null, process: null };
    manager.panes.set(pane2.id, pane2);

    const firstPath = writeCodexSession(codexHome, now - 500, firstId, project);
    // The later pane's scan can complete first, before its own file exists.
    await manager._maybeTrackCodexSession(pane2);
    assert.equal(pane2.agentSession, null);
    const secondPath = writeCodexSession(codexHome, now, secondId, project);
    pane2.lastCodexSessionCheck = 0;
    await manager._maybeTrackCodexSession(pane2);
    assert.equal(pane2.agentSession?.id, secondId);
    assert.equal(pane2.agentSession.path, secondPath);
    await manager._maybeTrackCodexSession(pane1);
    assert.equal(pane1.agentSession.agent, 'codex');
    assert.equal(pane1.agentSession.id, firstId);
    assert.equal(pane1.agentSession.path, firstPath);
    assert.equal(pane1.agentSession.source, 'codex:rollout');
    assert.equal(manager._launchCommandFor(codex, project, { ...pane1, resumeSession: { ...pane1.agentSession } }).includes(`resume ${manager._quoteArg(firstId)}`), true);
    assert.equal(manager._persistedPaneEntries().find((entry) => entry.id === 'p1').resumeSession.id, firstId);

    // Both threads are taken. Attempts are capped for an unmatched pane.
    const pane3 = manager._newPaneRecord({
      id: 'p3',
      title: 'Codex 3',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'codex',
    });
    pane3.running = true;
    pane3.startedAt = now - 1000;
    pane3.identity = { agentId: 'codex', source: 'process', via: null, process: null };
    manager.panes.set(pane3.id, pane3);
    await manager._maybeTrackCodexSession(pane3);
    assert.equal(pane3.agentSession, null);
    pane3.codexSessionAttempts = 80;
    pane3.lastCodexSessionCheck = 0;
    writeCodexSession(codexHome, now + 1000, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', project);
    await manager._maybeTrackCodexSession(pane3);
    assert.equal(pane3.agentSession, null);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PaneManager tracks Embit sessions asynchronously and honors the attempt cap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-track-'));
  const executable = path.join(root, 'embit-agent.cmd');
  fs.writeFileSync(executable, '');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const env = { ...process.env, EMBIT_HOME: path.join(root, 'embit-home') };
  const embit = {
    id: 'embit',
    name: 'Embit',
    command: 'embit',
    executablePath: executable,
    builtin: true,
  };
  const runtime = { catalog: { byId: new Map([['embit', embit]]), index: [] } };
  const manager = new PaneManager({
    runtime,
    env,
    platform: process.platform,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    const home = embitProjectHome(executable, project, env);
    fs.mkdirSync(home, { recursive: true });
    const sessionDir = path.join(home, 'sessions', 'session_one');
    fs.mkdirSync(sessionDir, { recursive: true });
    const indexLine = JSON.stringify({
      sessionId: 'session_one',
      sessionDir,
      workDir: project,
      clientKind: 'cli',
    });
    fs.writeFileSync(path.join(home, 'session_index.jsonl'), `${indexLine}\n`);

    const pane = manager._newPaneRecord({
      id: 'p1',
      title: 'Embit',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'embit',
    });
    pane.running = true;
    pane.startedAt = Date.now() - 1000;
    pane.identity = { agentId: 'embit', source: 'process', via: null, process: null };
    pane.embitSessionBaseline = new Set();
    manager.panes.set(pane.id, pane);
    await manager._maybeTrackEmbitSession(pane);
    assert.equal(pane.agentSession.agent, 'embit');
    assert.equal(pane.agentSession.id, 'session_one');
    assert.equal(pane.agentSession.path, sessionDir);

    pane.running = false;
    const capped = manager._newPaneRecord({
      id: 'p2',
      title: 'Embit capped',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'embit',
    });
    capped.running = true;
    capped.startedAt = Date.now() - 1000;
    capped.identity = { agentId: 'embit', source: 'process', via: null, process: null };
    capped.embitSessionBaseline = new Set();
    capped.embitSessionAttempts = 80;
    manager.panes.set(capped.id, capped);
    await manager._maybeTrackEmbitSession(capped);
    assert.equal(capped.agentSession, null);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readCodexSessionsAsync matches synchronous filtering', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-codex-async-'));
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'project');
  const otherProject = path.join(root, 'other');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(otherProject, { recursive: true });
  const env = { CODEX_HOME: codexHome };
  const now = Date.now();
  try {
    const firstId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const secondId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    writeCodexSession(codexHome, now - 1000, firstId, project);
    writeCodexSession(codexHome, now - 500, secondId, project);
    writeCodexSession(codexHome, now - 500, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', otherProject);
    const sync = readCodexSessions(project, env, { sinceMs: now - 5000, now });
    const asyncResult = await readCodexSessionsAsync(project, env, { sinceMs: now - 5000, now });
    assert.deepEqual(
      asyncResult.map((session) => session.sessionId).sort(),
      sync.map((session) => session.sessionId).sort(),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
