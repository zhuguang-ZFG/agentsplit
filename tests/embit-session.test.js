import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaneManager } from '../src/pane-manager.js';
import { embitProjectHome } from '../src/embit.js';

function setupSessionFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-session-'));
  const agentRoot = path.join(root, 'Embit');
  const executable = path.join(agentRoot, 'embit-agent.cmd');
  const project = path.join(root, 'project');
  const embitHome = path.join(root, 'embit-home');
  fs.mkdirSync(agentRoot, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(executable, '');
  const env = { EMBIT_HOME: embitHome };
  const home = embitProjectHome(executable, project, env);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.toml'), 'default_model = "embit-default"\n');
  return { root, agentRoot, executable, project, env, home };
}

function createManager(executable, env) {
  const adapter = {
    id: 'embit',
    name: 'Embit',
    command: 'embit-agent',
    executablePath: executable,
    launch: '{executable} chat',
    launchTemplate: '{executable} chat',
    builtin: true,
  };
  const runtime = {
    catalog: { byId: new Map([['embit', adapter]]), index: [] },
  };
  return new PaneManager({
    runtime,
    env: { ...process.env, ...env },
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
}

function appendSession(home, entry) {
  const file = path.join(home, 'session_index.jsonl');
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

test('PaneManager tracks new Embit session index entries and resumes with --session', async () => {
  const fixture = setupSessionFixture();
  const manager = createManager(fixture.executable, fixture.env);
  try {
    const oldDir = path.join(fixture.home, 'sessions', 'wd_test', 'session_old');
    fs.mkdirSync(oldDir, { recursive: true });
    appendSession(fixture.home, {
      sessionId: 'session_old',
      sessionDir: oldDir,
      workDir: fixture.project,
      clientKind: 'cli',
      visibility: ['cli'],
    });
    const pane = manager._newPaneRecord({
      id: 'p1',
      title: 'Embit',
      cwd: fixture.project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'embit',
    });
    pane.running = true;
    pane.startedAt = Date.now() - 1000;
    pane.identity = { agentId: 'embit', source: 'process', via: null, process: null };
    pane.embitSessionBaseline = new Set(['session_old']);
    manager.panes.set(pane.id, pane);

    const newDir = path.join(fixture.home, 'sessions', 'wd_test', 'session_new');
    fs.mkdirSync(newDir, { recursive: true });
    appendSession(fixture.home, {
      sessionId: 'session_new',
      sessionDir: newDir,
      workDir: fixture.project,
      clientKind: 'cli',
      visibility: ['cli'],
    });
    await manager._maybeTrackEmbitSession(pane);
    assert.equal(pane.agentSession.agent, 'embit');
    assert.equal(pane.agentSession.id, 'session_new');
    assert.equal(pane.agentSession.path, newDir);
    assert.equal(pane.agentSession.source, 'embit:session-index');

    const adapter = manager.runtime.catalog.byId.get('embit');
    const resumeCommand = manager._launchCommandFor(adapter, fixture.project, {
      ...pane,
      resumeSession: { ...pane.agentSession },
    });
    assert.match(resumeCommand, /--session/);
    assert.ok(resumeCommand.includes('session_new'));
    const pathOnlyCommand = manager._launchCommandFor(adapter, fixture.project, {
      requestedAdapterId: 'embit',
      identity: { agentId: 'embit' },
      resumeSession: { path: newDir },
    });
    assert.ok(pathOnlyCommand.includes('session_new'));

    const persisted = manager._persistedPaneEntries();
    assert.deepEqual(persisted[0].resumeSession, {
      agent: 'embit',
      path: newDir,
      id: 'session_new',
      source: 'embit:session-index',
    });

    const started = [];
    manager._startPaneProcess = (targetPane) => {
      started.push(targetPane);
      targetPane.running = true;
    };
    manager.seq = 10;
    manager.spawn({
      adapterId: 'embit',
      cwd: fixture.project,
      resumeSession: { path: newDir, source: 'embit:session-index' },
    });
    assert.equal(started.length, 1);
    assert.equal(started[0].resumeSession.agent, 'embit');
    assert.equal(started[0].resumeSession.id, 'session_new');

    // Multiple active Embit panes in the same directory are left untouched
    // instead of assigning new sessions ambiguously.
    pane.lastEmbitSessionCheck = 0;
    pane.agentSession = null;
    const other = manager._newPaneRecord({
      id: 'p2',
      title: 'Embit 2',
      cwd: fixture.project,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'embit',
    });
    other.running = true;
    other.identity = { agentId: 'embit', source: 'process', via: null, process: null };
    manager.panes.set(other.id, other);
    const thirdDir = path.join(fixture.home, 'sessions', 'wd_test', 'session_third');
    fs.mkdirSync(thirdDir, { recursive: true });
    appendSession(fixture.home, {
      sessionId: 'session_third',
      sessionDir: thirdDir,
      workDir: fixture.project,
    });
    await manager._maybeTrackEmbitSession(pane);
    assert.equal(pane.agentSession, null);
  } finally {
    manager.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
