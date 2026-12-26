import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';
import { mergeReplanIntoRun } from '../src/autonomy/replanner.js';
import { prepareReplanTasks } from '../src/autonomy/replan-tasks.js';
import { createTaskBoardBridge } from '../src/autonomy/task-board-bridge.js';
import { createAutomationService } from '../src/automation.js';
import { handleSessionHistory } from '../src/session-history.js';
import { waitForSpawnedAgentReady } from '../src/agent-pane-readiness.js';

function makeBoard({ failAllocateOnce = false, enforceOverlap = false } = {}) {
  let revision = 1;
  let nextId = 1;
  let failAllocate = failAllocateOnce;
  const tasks = [];
  const sent = [];
  const api = async (method, pathname, body = {}, query = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision, tasks: structuredClone(tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      const task = { id: `t${nextId++}`, status: 'todo', dependencies: [], ...body };
      tasks.push(task);
      revision += 1;
      return { revision, task: structuredClone(task) };
    }
    const match = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (match && method === 'PATCH') {
      const task = tasks.find((item) => item.id === decodeURIComponent(match[1]));
      if (!task) throw Object.assign(new Error('missing'), { status: 404, code: 'TASK_NOT_FOUND' });
      if (body.revision !== revision) throw Object.assign(new Error('revision conflict'), { status: 409, code: 'TASK_REVISION' });
      if (body.allocateWorktree) {
        if (failAllocate) {
          failAllocate = false;
          throw Object.assign(new Error('alloc fail'), { status: 409, code: 'WORKTREE_FAIL' });
        }
        task.branch = body.allocateWorktree.branch;
        task.worktreePath = path.join(task.projectPath, '.worktrees', task.branch.replaceAll('/', '-'));
        fs.mkdirSync(task.worktreePath, { recursive: true });
      }
      if (body.status) task.status = body.status;
      revision += 1;
      return { revision, task: structuredClone(task) };
    }
    if (match && method === 'DELETE') {
      const task = tasks.find((item) => item.id === decodeURIComponent(match[1]));
      if (!task) throw Object.assign(new Error('missing'), { status: 404, code: 'TASK_NOT_FOUND' });
      if (query.revision !== revision) throw Object.assign(new Error('revision conflict'), { status: 409, code: 'TASK_REVISION' });
      tasks.splice(tasks.indexOf(task), 1);
      revision += 1;
      return { ok: true };
    }
    if (method === 'POST' && pathname === '/api/tasks/dispatch') {
      if (body.revision !== revision) throw Object.assign(new Error('revision conflict'), { status: 409, code: 'TASK_REVISION' });
      if (body.action === 'preview') {
        if (enforceOverlap) {
          const selected = body.items.map((item) => tasks.find((task) => task.id === item.id));
          const workspaces = selected.map((task) => task.worktreePath || task.projectPath);
          if (new Set(workspaces).size < workspaces.length) {
            throw Object.assign(new Error('工作区重叠'), { status: 409, code: 'TASK_WORKSPACE_OVERLAP' });
          }
        }
        return { revision, plan: body.items.map((item) => ({ id: item.id, target: { id: 'pane1' }, root: '/repo', branch: 'main', head: 'abc' })) };
      }
      if (body.action === 'send') {
        for (const item of body.items) {
          const task = tasks.find((entry) => entry.id === item.id);
          task.status = 'in_progress';
          sent.push(item.id);
        }
        revision += 1;
        return { revision, sent: body.items.map((item) => item.id) };
      }
    }
    throw Object.assign(new Error(`unexpected ${method} ${pathname}`), { status: 500 });
  };
  return { api, tasks, sent };
}
const temp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const step = (id, extra = {}) => ({ id, title: id, spec: id, acceptance: { commands: ['npm test'] }, ...extra });

test('replan excludes the failed running step but preserves other running steps', () => {
  const runRecord = { steps: {
    failed: { id: 'failed', status: 'running', taskId: 't1', deps: [] },
    other: { id: 'other', status: 'running', taskId: 't2', deps: [] },
    done: { id: 'done', status: 'done', taskId: 't3', deps: [] },
  } };
  const merged = mergeReplanIntoRun({ runRecord, currentPlanSteps: [], proposedSteps: [step('r1')], failedStepId: 'failed' });
  assert.deepEqual(merged.preservedRunningIds, ['other']);
  assert.deepEqual(merged.preservedDoneIds, ['done']);
  assert.deepEqual(Object.keys(merged.nextStepsState).sort(), ['done', 'other', 'r1']);
});

test('worktree verification runs in the task worktree and blocks when it is missing', async () => {
  const board = makeBoard();
  const configDir = temp('ag-wt-verify-');
  const projectPath = temp('ag-wt-project-');
  const cwds = [];
  const orchestrator = createOrchestrator({
    configDir, taskBoard: board.api,
    verifyRunner: async ({ cwd }) => { cwds.push(cwd); return { ok: true, checks: [{ command: 'npm test', ok: true, exitCode: 0 }] }; },
  });
  const goal = await orchestrator.createGoal({ title: 'wt', projectPath, steps: [step('s1', { isolation: 'worktree' })] });
  await orchestrator.planGoal(goal.id);
  const approved = await orchestrator.approvePlan(goal.id);
  const task = board.tasks.find((item) => item.id === approved.taskIds.s1);
  const run = await orchestrator.startRun(goal.id);
  const done = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done' });
  assert.equal(done.status, 'completed');
  assert.equal(cwds.at(-1), task.worktreePath);

  // Use a second orchestrator to avoid plan state overlap.
  const board2 = makeBoard();
  const cwds2 = [];
  const orchestrator2 = createOrchestrator({
    configDir: temp('ag-wt-verify2-'), taskBoard: board2.api,
    verifyRunner: async ({ cwd }) => { cwds2.push(cwd); return { ok: true, checks: [] }; },
  });
  const goal2 = await orchestrator2.createGoal({ title: 'wt2', projectPath, steps: [step('s1', { isolation: 'worktree' })] });
  await orchestrator2.planGoal(goal2.id);
  const approved2 = await orchestrator2.approvePlan(goal2.id);
  const task2 = board2.tasks.find((item) => item.id === approved2.taskIds.s1);
  delete task2.worktreePath;
  const run2Real = await orchestrator2.startRun(goal2.id);
  const blocked = await orchestrator2.reportStepResult(run2Real.id, { stepId: 's1', status: 'done' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.steps.s1.status, 'escalated');
  assert.equal(cwds2.length, 0);
});

test('re-approval retries missing worktree allocation', async () => {
  const board = makeBoard({ failAllocateOnce: true });
  const projectPath = temp('ag-wt-retry-project-');
  const orchestrator = createOrchestrator({
    configDir: temp('ag-wt-retry-'), taskBoard: board.api, verifyRunner: async () => ({ ok: true, checks: [] }),
  });
  const goal = await orchestrator.createGoal({ title: 'retry', projectPath, steps: [step('s1', { isolation: 'worktree' })] });
  await orchestrator.planGoal(goal.id);
  await assert.rejects(orchestrator.approvePlan(goal.id));
  assert.equal(board.tasks[0].worktreePath, undefined);
  await orchestrator.approvePlan(goal.id);
  assert.ok(path.isAbsolute(board.tasks[0].worktreePath));
});

test('shared-workspace parallel steps dispatch serially and complete', async () => {
  const board = makeBoard({ enforceOverlap: true });
  const projectPath = temp('ag-shared-project-');
  const orchestrator = createOrchestrator({
    configDir: temp('ag-shared-'), taskBoard: board.api, verifyRunner: async () => ({ ok: true, checks: [] }),
  });
  const goal = await orchestrator.createGoal({
    title: 'shared', projectPath, policy: { maxParallel: 2 },
    steps: [step('s1', { scope: { paths: ['a'], forbidden: [] } }), step('s2', { scope: { paths: ['b'], forbidden: [] } })],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  assert.equal(board.sent.length, 1);
  const mid = await orchestrator.getRun(run.id);
  assert.equal(mid.steps.s1.status, 'running');
  assert.equal(mid.steps.s2.status, 'pending');
  await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done' });
  const final = await orchestrator.reportStepResult(run.id, { stepId: 's2', status: 'done' });
  assert.equal(board.sent.length, 2);
  assert.equal(final.status, 'completed');
});

test('auto replan removes failed step and run completes with one slot', async () => {
  const board = makeBoard();
  const projectPath = temp('ag-auto-replan-project-');
  let verifyOk = false;
  const orchestrator = createOrchestrator({
    configDir: temp('ag-auto-replan-'), taskBoard: board.api,
    verifyRunner: async ({ commands }) => ({ ok: verifyOk, checks: commands.map((command) => ({ command, ok: verifyOk, exitCode: verifyOk ? 0 : 1 })) }),
    replanRunner: async () => ({ steps: [step('r1')], summary: 'replan r1', provider: 'fake', durationMs: 1, attempts: 1, warnings: [] }),
  });
  const goal = await orchestrator.createGoal({
    title: 'auto', projectPath,
    policy: { maxAttempts: 1, autoReplan: 'auto', maxReplans: 2, maxParallel: 1 },
    steps: [step('s1')],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  const afterFail = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: 'fail' });
  assert.equal(afterFail.status, 'running');
  assert.equal(afterFail.steps.s1, undefined);
  assert.equal(afterFail.steps.r1.status, 'running');
  verifyOk = true;
  const afterDone = await orchestrator.reportStepResult(run.id, { stepId: 'r1', status: 'done', summary: 'pass' });
  assert.equal(afterDone.status, 'completed');
  assert.equal(board.tasks.length, 1);
});

test('automation queues 16 events FIFO and cancels queued events on rule update', async () => {
  const root = temp('ag-automation-');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started = 0;
  const service = await createAutomationService({
    configDir: path.join(root, 'config'), autoStart: false, allowedProjectRoots: [project], env: process.env, log: { warn() {} },
    callbacks: {
      resolveScript: async () => ({ command: 'echo ok', script: { command: 'echo ok' } }),
      runScript: async () => { started += 1; if (started === 1) await gate; return { ok: true }; },
      audit: async () => {},
    },
  });
  try {
    await service.createRule({
      name: 'old', enabled: true, trigger: { type: 'event', event: 'project.file.changed' },
      actions: [{ type: 'run_script', projectPath: project, script: 'echo' }],
    });
    const first = service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'a.txt', mtimeMs: 1 });
    while (started < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const queued = [];
    for (let i = 2; i <= 16; i += 1) {
      const result = await service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: `f${i}.txt`, mtimeMs: i });
      queued.push(result.results[0].status);
    }
    assert.equal((await service.status()).pendingEvents, 15);
    release();
    await first;
    const deadline = Date.now() + 8000;
    while (started < 16 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(queued.filter((status) => status === 'queued').length, 15);
    assert.equal(started, 16);
    assert.equal((await service.status()).pendingEvents, 0);
    assert.equal((await service.listRuns({ limit: 50 })).filter((run) => run.status === 'ok').length, 16);

    let release2;
    const gate2 = new Promise((resolve) => { release2 = resolve; });
    let secondStarted = 0;
    const root2 = temp('ag-automation-edit-');
    const project2 = path.join(root2, 'project');
    fs.mkdirSync(project2);
    const calls = [];
    const service2 = await createAutomationService({
      configDir: path.join(root2, 'config'), autoStart: false, allowedProjectRoots: [project2], env: process.env, log: { warn() {} },
      callbacks: {
        resolveScript: async () => ({ command: 'echo ok', script: { command: 'echo ok' } }),
        runScript: async ({ ruleName }) => { calls.push(ruleName); secondStarted += 1; if (secondStarted === 1) await gate2; return { ok: true }; },
        audit: async () => {},
      },
    });
    try {
      const rule2 = await service2.createRule({
        name: 'old-rule', enabled: true, trigger: { type: 'event', event: 'project.file.changed' },
        actions: [{ type: 'run_script', projectPath: project2, script: 'echo' }],
      });
      const running = service2.ingestEvent({ type: 'project.file.changed', projectPath: project2, path: 'a.txt', mtimeMs: 1 });
      while (secondStarted < 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const queuedEvent = await service2.ingestEvent({ type: 'project.file.changed', projectPath: project2, path: 'b.txt', mtimeMs: 2 });
      assert.equal(queuedEvent.results[0].status, 'queued');
      await service2.updateRule(rule2.id, { name: 'new-rule', trigger: { type: 'event', event: 'pr.updated' } });
      release2();
      await running;
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(calls, ['old-rule']);
      const deliveries = Object.values((await service2.store.read()).deliveries).map((entry) => entry.status).sort();
      assert.deepEqual(deliveries, ['done', 'interrupted']);
    } finally {
      await service2.stop();
      fs.rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session history finds the current project behind 80 newer other-project sessions', async () => {
  const root = temp('ag-sess-');
  const home = path.join(root, 'home');
  const agentDir = path.join(root, 'agent');
  const project = path.join(root, 'wanted-project');
  const other = path.join(root, 'other-project');
  const sessionsRoot = path.join(agentDir, 'sessions');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const wantedDir = path.join(sessionsRoot, '--wanted--');
  const otherDir = path.join(sessionsRoot, '--other--');
  fs.mkdirSync(wantedDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  const writeSession = (dir, id, cwd) => {
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'title', title: id })}\n${JSON.stringify({ type: 'session', id, cwd })}\n${JSON.stringify({ type: 'message', role: 'user', content: 'hi' })}\n`);
    return file;
  };
  const wanted = writeSession(wantedDir, 'wanted', project);
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(wanted, old, old);
  for (let i = 0; i < 80; i += 1) writeSession(otherDir, `other-${i}`, other);
  const env = { ...process.env, USERPROFILE: home, HOME: home, PI_CODING_AGENT_DIR: agentDir, CODEX_HOME: path.join(root, 'codex'), OMP_PROFILE: '' };
  let status = 0;
  let payload = null;
  await handleSessionHistory({
    pathname: '/api/session-history', method: 'GET',
    url: new URL(`http://127.0.0.1/api/session-history?path=${encodeURIComponent(project)}`),
    req: {}, res: { writableEnded: false }, env, configDir: path.join(root, 'config'), defaultCwd: project,
    sendJson: (_res, code, data) => { status = code; payload = data; },
    readJsonBody: async () => ({}),
  });
  assert.equal(status, 200);
  assert.deepEqual(payload.sessions.map((session) => session.id), ['wanted']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('spawned agent readiness waits until the TUI screen is painted twice', async () => {
  const checks = [];
  let screen = '';
  const readyPane = { id: 'p9', running: true, status: 'idle', statusSource: 'manifest', agent: { id: 'codex', source: 'process' }, idleAgent: true };
  const api = async (method, pathname) => {
    checks.push(`${method} ${pathname}`);
    if (pathname === '/api/panes/p9/screen') return { text: screen };
    if (pathname === '/api/state') return { panes: [readyPane] };
    throw new Error(`unexpected ${pathname}`);
  };
  const watcher = { initial: async () => readyPane, next: async () => ({ pane: readyPane }) };
  setTimeout(() => { screen = 'banner'; }, 120);
  const result = await waitForSpawnedAgentReady({ api, paneId: 'p9', watcher, waitLimit: 3000, pollMs: 100 });
  assert.equal(result.ready, true);
  assert.ok(checks.filter((entry) => entry === 'GET /api/panes/p9/screen').length >= 2);
});

test('prepareReplanTasks deletes obsolete tasks with revision against the real bridge', async () => {
  const configDir = temp('ag-task-delete-');
  const projectPath = temp('ag-task-delete-project-');
  const bridge = createTaskBoardBridge({ configDir, manager: { listPanes: () => [] }, env: process.env });
  try {
    const created = await bridge('POST', '/api/tasks', { title: 'obsolete', description: 'old', projectPath });
    const merged = {
      nextStepsState: { r1: { id: 'r1', title: 'new', status: 'pending', deps: [], attempts: 0, taskId: '', verification: null, lastReport: null, summary: '' } },
      nextPlanSteps: [{ id: 'r1', title: 'new', prompt: 'new', deps: [], scope: { paths: ['src'], forbidden: [] }, acceptance: { commands: [], manualGate: true }, risk: 'low' }],
      replacedStepIds: ['s1'], preservedDoneIds: [], preservedRunningIds: [],
    };
    const prepared = await prepareReplanTasks({
      bridge, goal: { id: 'g1', projectPath },
      runRecord: { steps: { s1: { taskId: created.task.id } } }, merged, ensureTaskWorktree: async () => {},
    });
    const board = await bridge('GET', '/api/tasks');
    assert.deepEqual(prepared.warnings, []);
    assert.deepEqual(board.tasks.map((task) => task.title), ['new']);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(projectPath, { recursive: true, force: true });
  }
});
