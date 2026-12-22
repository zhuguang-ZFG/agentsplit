import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaneManager } from '../src/pane-manager.js';
import {
  encodeClaudeProjectDir,
  findExternalSessionResume,
  readClaudeSessions,
  readCodexSessionsForProcess,
} from '../src/agent-sessions.js';
import { startServer } from '../src/server.js';

function pad2(value) {
  return String(value).padStart(2, '0');
}

function writeClaudeSession(
  claudeHome,
  sessionId,
  cwd,
  { encoded = null, timestamp = Date.now(), mtime = null, raw = null } = {},
) {
  const dir = path.join(claudeHome, 'projects', encoded || encodeClaudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  const content =
    raw ??
    `${[
      JSON.stringify({ type: 'mode', mode: 'normal', sessionId }),
      JSON.stringify({ type: 'user', cwd, sessionId, timestamp: new Date(timestamp).toISOString() }),
    ].join('\n')}\n`;
  fs.writeFileSync(file, content);
  if (mtime != null) fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

function writeCodexSession(codexHome, sessionId, cwd, { timestamp = Date.now(), mtime = null } = {}) {
  const day = new Date(timestamp);
  const dir = path.join(
    codexHome,
    'sessions',
    String(day.getFullYear()),
    pad2(day.getMonth() + 1),
    pad2(day.getDate()),
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${sessionId}.jsonl`);
  const meta = JSON.stringify({
    type: 'session_meta',
    payload: { id: sessionId, session_id: sessionId, cwd, timestamp: new Date(timestamp).toISOString() },
  });
  fs.writeFileSync(file, `${meta}\n{"type":"event"}\n`);
  if (mtime != null) fs.utimesSync(file, new Date(mtime), new Date(mtime));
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
  return { manager, claude };
}

test('readClaudeSessions matches cwd, filters stale activity and skips malformed files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-claude-sessions-'));
  const claudeHome = path.join(root, 'claude');
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const now = Date.now();
  try {
    assert.equal(encodeClaudeProjectDir('C:\\Users\\demo'), 'C--Users-demo');
    assert.equal(encodeClaudeProjectDir('/home/demo/app'), '-home-demo-app');

    const recentId = '11111111-1111-4111-8111-111111111111';
    const oldId = '22222222-2222-4222-8222-222222222222';
    const foreignId = '33333333-3333-4333-8333-333333333333';
    const recentPath = writeClaudeSession(claudeHome, recentId, project, {
      timestamp: now - 3000,
      mtime: now - 1000,
    });
    const oldPath = writeClaudeSession(claudeHome, oldId, project, {
      timestamp: now - 120000,
      mtime: now - 100000,
    });
    writeClaudeSession(claudeHome, foreignId, other, {
      encoded: encodeClaudeProjectDir(project),
      timestamp: now - 500,
      mtime: now - 500,
    });
    writeClaudeSession(claudeHome, 'not-json', project, { raw: 'not json\n', mtime: now - 500 });
    writeClaudeSession(claudeHome, 'no-cwd', project, {
      raw: `${JSON.stringify({ type: 'mode', sessionId: 'no-cwd' })}\n`,
      mtime: now - 500,
    });

    const env = { CLAUDE_CONFIG_DIR: claudeHome };
    const active = readClaudeSessions(project, env, { sinceMs: now - 5000 });
    assert.deepEqual(
      active.map((session) => [session.sessionId, session.path]),
      [[recentId, recentPath]],
    );
    assert.equal(active[0].cwd, path.resolve(project));

    const all = readClaudeSessions(project, env);
    assert.deepEqual(
      all.map((session) => session.sessionId),
      [recentId, oldId],
    );
    assert.equal(all[1].path, oldPath);
    assert.equal(readClaudeSessions(project, env, { limit: 1 }).length, 1);
    assert.deepEqual(readClaudeSessions(project, { CLAUDE_CONFIG_DIR: path.join(root, 'missing') }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findExternalSessionResume prefers sessions active around process start and skips claimed ids', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-external-resume-'));
  const claudeHome = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const now = Date.now();
  try {
    const env = { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome };
    const startedAt = now - 30000;
    const resumedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherActiveId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const staleId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const resumedPath = writeClaudeSession(claudeHome, resumedId, project, {
      timestamp: now - 86400000,
      mtime: startedAt + 1000,
    });
    writeClaudeSession(claudeHome, otherActiveId, project, {
      timestamp: now - 20000,
      mtime: now - 2000,
    });
    writeClaudeSession(claudeHome, staleId, project, {
      timestamp: now - 86400000,
      mtime: startedAt - 7000,
    });

    const found = findExternalSessionResume({
      adapterId: 'claude',
      cwd: project,
      startedAt,
      env,
      now,
    });
    assert.ok(found);
    assert.deepEqual(found.resumeSession, {
      agent: 'claude',
      id: resumedId,
      path: resumedPath,
      source: 'claude:external',
    });
    assert.equal(found.session.updatedAt, Math.trunc(startedAt + 1000));

    const claimed = findExternalSessionResume({
      adapterId: 'claude',
      cwd: project,
      startedAt,
      env,
      now,
      claimedSessionIds: new Set([resumedId]),
    });
    assert.equal(claimed?.resumeSession.id, otherActiveId);
    assert.equal(findExternalSessionResume({ adapterId: 'gemini', cwd: project, startedAt, env, now }), null);
    assert.equal(findExternalSessionResume({ adapterId: 'claude', cwd: project, startedAt, env, now, claimedSessionIds: [resumedId, otherActiveId, staleId] }), null);

    const codexStartedAt = now - 10000;
    const codexOldCreated = now - 5 * 86400000;
    const resumedCodexId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const freshCodexId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const staleCodexId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const resumedCodexPath = writeCodexSession(codexHome, resumedCodexId, project, {
      timestamp: codexOldCreated,
      mtime: codexStartedAt + 500,
    });
    writeCodexSession(codexHome, freshCodexId, project, {
      timestamp: codexStartedAt + 1000,
      mtime: codexStartedAt + 1000,
    });
    writeCodexSession(codexHome, staleCodexId, project, {
      timestamp: codexOldCreated,
      mtime: codexStartedAt - 8000,
    });

    const codexSessions = readCodexSessionsForProcess(project, env, { startedAt: codexStartedAt, now });
    assert.deepEqual(
      codexSessions.map((session) => session.sessionId).sort(),
      [resumedCodexId, freshCodexId].sort(),
    );
    const codexFound = findExternalSessionResume({
      adapterId: 'codex',
      cwd: project,
      startedAt: codexStartedAt,
      env,
      now,
    });
    assert.deepEqual(codexFound?.resumeSession, {
      agent: 'codex',
      id: resumedCodexId,
      path: resumedCodexPath,
      source: 'codex:external',
    });
    const codexClaimed = findExternalSessionResume({
      adapterId: 'codex',
      cwd: project,
      startedAt: codexStartedAt,
      env,
      now,
      claimedSessionIds: new Set([resumedCodexId]),
    });
    assert.equal(codexClaimed?.resumeSession.id, freshCodexId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PaneManager.resolveExternalSessionResume validates scope and excludes claimed sessions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-external-manager-'));
  const claudeHome = path.join(root, 'claude');
  const project = path.join(root, 'project');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const now = Date.now();
  const { manager } = createManager({ CLAUDE_CONFIG_DIR: claudeHome });
  try {
    const sessionId = '12121212-1212-4212-8212-121212121212';
    writeClaudeSession(claudeHome, sessionId, project, { timestamp: now - 2000, mtime: now - 500 });
    const startedAt = now - 3000;

    const resolved = manager.resolveExternalSessionResume({
      agentId: 'claude',
      cwd: project,
      startedAt,
      projectPath: project,
    });
    assert.equal(resolved.available, true);
    assert.equal(resolved.resumeSession.id, sessionId);
    assert.equal(resolved.resumeSession.agent, 'claude');
    assert.equal(resolved.resumeSession.source, 'claude:external');

    assert.deepEqual(
      manager.resolveExternalSessionResume({ agentId: 'claude', cwd: outside, startedAt, projectPath: project }),
      { available: false, reason: 'outside-project' },
    );
    assert.deepEqual(
      manager.resolveExternalSessionResume({ agentId: 'gemini', cwd: project, startedAt, projectPath: project }),
      { available: false, reason: 'unsupported-agent' },
    );
    assert.throws(
      () => manager.resolveExternalSessionResume({ agentId: 'claude', cwd: path.join(root, 'missing'), startedAt }),
      (err) => err.status === 400 && err.code === 'INVALID_DIR',
    );

    const pane = manager._newPaneRecord({
      id: 'p1',
      title: 'Claude',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'claude',
    });
    pane.agentSession = { agent: 'claude', id: sessionId, path: null, source: 'claude:session-id' };
    manager.panes.set(pane.id, pane);
    assert.equal(manager.claimedSessionIds().has(sessionId), true);
    assert.deepEqual(
      manager.resolveExternalSessionResume({ agentId: 'claude', cwd: project, startedAt, projectPath: project }),
      { available: false },
    );
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external-resume endpoint returns matched session and validates input', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-external-api-'));
  const claudeHome = path.join(root, 'claude');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const now = Date.now();
  const sessionId = '34343434-3434-4434-8434-343434343434';
  writeClaudeSession(claudeHome, sessionId, project, { timestamp: now - 2000, mtime: now - 500 });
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
        CLAUDE_CONFIG_DIR: claudeHome,
        CODEX_HOME: path.join(root, 'codex'),
      },
      logger: { warn() {}, error() {} },
    });
    const params = new URLSearchParams({
      path: project,
      agent: 'claude',
      cwd: project,
      startedAt: String(now - 3000),
    });
    const response = await fetch(`${handle.baseUrl}/api/projects/sessions/external-resume?${params.toString()}`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.available, true);
    assert.equal(data.resumeSession.agent, 'claude');
    assert.equal(data.resumeSession.id, sessionId);
    assert.equal(data.resumeSession.source, 'claude:external');

    const unsupported = await fetch(
      `${handle.baseUrl}/api/projects/sessions/external-resume?agent=gemini&cwd=${encodeURIComponent(project)}`,
    );
    assert.equal(unsupported.status, 200);
    assert.deepEqual(await unsupported.json(), { available: false, reason: 'unsupported-agent' });

    const missing = await fetch(
      `${handle.baseUrl}/api/projects/sessions/external-resume?agent=claude&cwd=${encodeURIComponent(path.join(root, 'missing'))}`,
    );
    assert.equal(missing.status, 400);
    const missingBody = await missing.json();
    assert.equal(missingBody.code, 'INVALID_DIR');
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
