import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaneManager } from '../src/pane-manager.js';
import {
  findOpenCodeSessionResume,
  readOpenCodeSessions,
} from '../src/agent-sessions.js';
import { startServer } from '../src/server.js';

function makeTempDir(prefix = 'agentsplit-opencode-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

function createManager({ opencodeRun = null, env = {} } = {}) {
  const opencode = {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    launch: 'opencode',
    executablePath: '/usr/bin/opencode',
    builtin: true,
  };
  const runtime = { catalog: { byId: new Map([['opencode', opencode]]), index: [] } };
  const manager = new PaneManager({
    runtime,
    env: { ...process.env, ...env },
    platform: process.platform,
    processScan: false,
    herdrBridge: false,
    opencodeRun,
    logger: { warn() {} },
  });
  return { manager, opencode };
}

test('readOpenCodeSessions parses CLI JSON and filters malformed entries', async () => {
  const project = path.join(os.tmpdir(), 'opencode-project');
  let seen = null;
  const sessions = await readOpenCodeSessions(project, { AGENTSPLIT_OPENCODE: 'custom-oc' }, {
    timeout: 1234,
    run: async (command, args, opts) => {
      seen = { command, args, cwd: opts.cwd, timeout: opts.timeout };
      return {
        stdout: JSON.stringify([
          { id: 'ses_new', title: 'New task', created: 2000, updated: 2500, directory: project },
          { id: 'ses_old', title: 'Old task', created: 1000, updated: 1100, directory: project },
          { id: 'bad id', title: 'Invalid', created: 3000, updated: 3000 },
          { id: 'ses_zero', title: 'No timestamps', created: 0, updated: 0 },
          null,
        ]),
        stderr: '',
      };
    },
  });
  assert.equal(seen.command, 'custom-oc');
  assert.deepEqual(seen.args, ['session', 'list', '-n', '50', '--format', 'json']);
  assert.equal(seen.cwd, project);
  assert.equal(seen.timeout, 1234);
  assert.deepEqual(
    sessions.map((session) => [session.sessionId, session.createdAt, session.updatedAt, session.title]),
    [
      ['ses_new', 2000, 2500, 'New task'],
      ['ses_old', 1000, 1100, 'Old task'],
    ],
  );
  assert.equal(sessions[0].cwd, project);
  assert.equal(sessions[0].path, null);

  let command = '';
  await readOpenCodeSessions(project, {}, {
    executable: 'override-oc',
    run: async (cmd) => {
      command = cmd;
      return { stdout: 'not json', stderr: '' };
    },
  });
  assert.equal(command, 'override-oc');
  assert.deepEqual(await readOpenCodeSessions(project, {}, { run: async () => ({ stdout: '[]', stderr: '' }) }), []);
  assert.deepEqual(
    await readOpenCodeSessions(project, {}, {
      run: async () => {
        throw new Error('CLI failed');
      },
    }),
    [],
  );
  assert.deepEqual(await readOpenCodeSessions('', {}, { run: async () => ({ stdout: '[]' }) }), []);
});

test('findOpenCodeSessionResume selects active unclaimed sessions around process start', async () => {
  const project = path.join(os.tmpdir(), 'opencode-resume-project');
  const startedAt = 1_000_000_000_000;
  const rows = [
    { id: 'ses_stale', title: 'Stale', created: startedAt - 60000, updated: startedAt - 6000 },
    { id: 'ses_resumed', title: 'Resumed', created: startedAt - 86400000, updated: startedAt + 500 },
    { id: 'ses_new', title: 'New', created: startedAt + 800, updated: startedAt + 800 },
    { id: 'ses_claimed', title: 'Claimed', created: startedAt + 100, updated: startedAt + 100 },
  ];
  const run = async () => ({ stdout: JSON.stringify(rows), stderr: '' });

  const found = await findOpenCodeSessionResume({
    cwd: project,
    startedAt,
    env: {},
    run,
    claimedSessionIds: new Set(['ses_claimed']),
  });
  // A session created for this process (ses_new) wins over an older
  // conversation that only happened to be updated after process start.
  assert.deepEqual(found?.resumeSession, {
    agent: 'opencode',
    id: 'ses_new',
    path: null,
    source: 'opencode:session-list',
  });
  assert.equal(found.session.createdAt, startedAt + 800);
  assert.equal(found.session.updatedAt, startedAt + 800);
  assert.equal(found.session.title, 'New');

  const withoutResumed = await findOpenCodeSessionResume({
    cwd: project,
    startedAt,
    env: {},
    run,
    claimedSessionIds: new Set(['ses_claimed', 'ses_resumed']),
  });
  assert.equal(withoutResumed?.resumeSession.id, 'ses_new');

  // Without any session created around start, an older session updated after
  // start is still treated as a resumed conversation.
  const resumedOnly = await findOpenCodeSessionResume({
    cwd: project,
    startedAt,
    env: {},
    run,
    claimedSessionIds: new Set(['ses_claimed', 'ses_new']),
  });
  assert.equal(resumedOnly?.resumeSession.id, 'ses_resumed');

  const none = await findOpenCodeSessionResume({
    cwd: project,
    startedAt,
    env: {},
    run,
    claimedSessionIds: new Set(['ses_claimed', 'ses_resumed', 'ses_new']),
  });
  assert.equal(none, null);
  assert.equal(
    await findOpenCodeSessionResume({
      cwd: project,
      startedAt,
      env: {},
      run: async () => ({ stdout: '{"not":"an array"}', stderr: '' }),
    }),
    null,
  );
});

test('PaneManager prepares, restores and tracks OpenCode sessions', async () => {
  const root = makeTempDir();
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  let runner = async () => ({ stdout: '[]', stderr: '' });
  const { manager, opencode } = createManager({
    opencodeRun: (command, args, opts) => runner(command, args, opts),
  });
  try {
    const fresh = manager._newPaneRecord({
      id: 'p1',
      title: 'OpenCode',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'opencode',
    });
    manager._prepareAgentSession(fresh, opencode);
    assert.equal(fresh.agentSession, null);
    const freshCommand = manager._launchCommandFor(opencode, project, fresh);
    assert.equal(freshCommand.includes('--session'), false);

    const resumeId = 'ses_resume_existing_1234567890';
    const resumed = manager._newPaneRecord({
      id: 'p2',
      title: 'OpenCode resumed',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'opencode',
    });
    resumed.resumeSession = {
      agent: 'opencode',
      id: resumeId,
      path: null,
      source: 'opencode:external',
    };
    manager._prepareAgentSession(resumed, opencode);
    assert.equal(resumed.agentSession.agent, 'opencode');
    assert.equal(resumed.agentSession.id, resumeId);
    assert.equal(resumed.agentSession.source, 'opencode:external');
    const resumedCommand = manager._launchCommandFor(opencode, project, resumed);
    assert.ok(resumedCommand.includes(`--session ${manager._quoteArg(resumeId)}`));
    manager.panes.set(resumed.id, resumed);
    assert.equal(
      manager._persistedPaneEntries().find((entry) => entry.id === 'p2').resumeSession.id,
      resumeId,
    );

    const now = Date.now();
    const trackedId = 'ses_tracked_pane_1234567890';
    let calls = 0;
    runner = async (command, args, opts) => {
      calls += 1;
      assert.equal(command, '/usr/bin/opencode');
      assert.deepEqual(args, ['session', 'list', '-n', '50', '--format', 'json']);
      assert.equal(opts.cwd, project);
      return {
        stdout: JSON.stringify([
          { id: 'ses_unrelated_old_1234567890', created: now - 86400000, updated: now - 86000000 },
          { id: trackedId, title: 'Tracked', created: now - 300, updated: now - 200 },
        ]),
        stderr: '',
      };
    };
    fresh.running = true;
    fresh.startedAt = now - 1000;
    fresh.status = 'working';
    fresh.identity = { agentId: 'opencode', source: 'process', via: null, process: null };
    manager.panes.set(fresh.id, fresh);
    manager._maybeTrackOpenCodeSession(fresh);
    assert.equal(await waitFor(() => fresh.agentSession?.id === trackedId), true);
    assert.equal(fresh.agentSession.agent, 'opencode');
    assert.equal(fresh.agentSession.source, 'opencode:session-list');
    assert.equal(await waitFor(() => fresh.openCodeSessionCheckInFlight === false), true);
    assert.ok(calls >= 1);
    assert.equal(manager.claimedSessionIds().has(trackedId), true);

    const second = manager._newPaneRecord({
      id: 'p3',
      title: 'OpenCode 2',
      cwd: project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'opencode',
    });
    second.running = true;
    second.startedAt = now - 1000;
    second.status = 'working';
    second.identity = { agentId: 'opencode', source: 'process', via: null, process: null };
    manager.panes.set(second.id, second);
    manager._maybeTrackOpenCodeSession(second);
    await waitFor(() => second.openCodeSessionCheckInFlight === false && calls >= 2);
    assert.equal(second.agentSession, null);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external OpenCode resume works through PaneManager and HTTP', { timeout: 20000 }, async () => {
  const root = makeTempDir('agentsplit-opencode-api-');
  const project = path.join(root, 'project');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const now = Date.now();
  const sessionId = 'ses_external_api_1234567890';
  const opencodeRun = async (_command, _args, opts) => {
    assert.equal(opts.cwd, project);
    return {
      stdout: JSON.stringify([
        { id: sessionId, title: 'External', created: now - 3000, updated: now - 500, directory: project },
      ]),
      stderr: '',
    };
  };
  const { manager } = createManager({ opencodeRun });
  let handle = null;
  try {
    const startedAt = now - 1000;
    const resolved = await manager.resolveExternalSessionResumeAsync({
      agentId: 'opencode',
      cwd: project,
      startedAt,
      projectPath: project,
    });
    assert.equal(resolved.available, true);
    assert.equal(resolved.resumeSession.agent, 'opencode');
    assert.equal(resolved.resumeSession.id, sessionId);
    assert.equal(resolved.resumeSession.source, 'opencode:session-list');

    assert.deepEqual(
      await manager.resolveExternalSessionResumeAsync({
        agentId: 'opencode',
        cwd: outside,
        startedAt,
        projectPath: project,
      }),
      { available: false, reason: 'outside-project' },
    );
    assert.deepEqual(
      await manager.resolveExternalSessionResumeAsync({
        agentId: 'gemini',
        cwd: project,
        startedAt,
        projectPath: project,
      }),
      { available: false, reason: 'unsupported-agent' },
    );

    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir: path.join(root, 'config'),
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      opencodeRun,
      logger: { warn() {}, error() {} },
    });
    const params = new URLSearchParams({
      path: project,
      agent: 'opencode',
      cwd: project,
      startedAt: String(startedAt),
    });
    const response = await fetch(`${handle.baseUrl}/api/projects/sessions/external-resume?${params.toString()}`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.available, true);
    assert.deepEqual(data.resumeSession, {
      agent: 'opencode',
      id: sessionId,
      path: null,
      source: 'opencode:session-list',
    });
  } finally {
    await handle?.close();
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
