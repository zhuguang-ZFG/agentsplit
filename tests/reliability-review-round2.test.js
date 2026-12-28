import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';
import { cleanupReplanTasks, prepareReplanTasks, releaseRunTasks } from '../src/autonomy/replan-tasks.js';
import { createTaskBoardBridge } from '../src/autonomy/task-board-bridge.js';
import { createAutomationService } from '../src/automation.js';
import { recommendInWorkspace } from '../public/src/task-recommendation.js';

function makeBoard({ failAllocate = null } = {}) {
  let revision = 1;
  let nextId = 1;
  const tasks = [];
  const sent = [];
  const createdBodies = [];
  let shouldFailAllocate = failAllocate;
  const api = async (method, pathname, body = {}, query = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision, tasks: structuredClone(tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      createdBodies.push(structuredClone(body));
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
        if (typeof shouldFailAllocate === 'function' && shouldFailAllocate(task, body)) {
          throw Object.assign(new Error('worktree allocation failed'), { status: 409, code: 'WORKTREE_FAIL' });
        }
        task.branch = body.allocateWorktree.branch;
        task.worktreePath = path.join(task.projectPath, '.worktrees', task.branch.replaceAll('/', '-'));
        fs.mkdirSync(task.worktreePath, { recursive: true });
      }
      if (body.status) task.status = body.status;
      if (body.workspaceReleased !== undefined) task.workspaceReleased = body.workspaceReleased;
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
  return { api, tasks, sent, createdBodies, setFailAllocate: (value) => { shouldFailAllocate = value; } };
}
const temp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const step = (id, extra = {}) => ({ id, title: id, spec: id, acceptance: { commands: ['npm test'] }, ...extra });

test('manual replan keeps a normally running step and its task', async () => {
  const board = makeBoard();
  const projectPath = temp('ag-r2-manual-project-');
  const orchestrator = createOrchestrator({
    configDir: temp('ag-r2-manual-'), taskBoard: board.api,
    verifyRunner: async () => ({ ok: true, checks: [] }),
    replanRunner: async () => ({ steps: [step('r1', { scope: { paths: ['c'], forbidden: [] } })], summary: 'adjust', provider: 'fake', durationMs: 1, attempts: 1, warnings: [] }),
  });
  const goal = await orchestrator.createGoal({
    title: 'manual', projectPath, policy: { maxParallel: 2 },
    steps: [step('s1', { scope: { paths: ['a'], forbidden: [] } }), step('s2', { deps: ['s1'], scope: { paths: ['b'], forbidden: [] } })],
  });
  await orchestrator.planGoal(goal.id);
  const approved = await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  const before = await orchestrator.getRun(run.id);
  assert.equal(before.steps.s1.status, 'running');
  const s1TaskId = before.steps.s1.taskId;
  const after = await orchestrator.runAction(run.id, 'replan', { mode: 'auto', reason: 'adjust remaining work' });
  assert.equal(after.steps.s1.status, 'running');
  assert.equal(after.steps.s1.taskId, s1TaskId);
  assert.ok(after.steps.r1);
  assert.equal(board.tasks.find((task) => task.id === s1TaskId)?.status, 'in_progress');
  assert.equal(board.tasks.find((task) => task.id === approved.taskIds.s2), undefined);
});

test('replan preparation failure rolls back created tasks and allows a clean retry', async () => {
  const board = makeBoard();
  const projectPath = temp('ag-r2-rollback-project-');
  const orchestrator = createOrchestrator({
    configDir: temp('ag-r2-rollback-'), taskBoard: board.api,
    verifyRunner: async () => ({ ok: true, checks: [] }),
    replanRunner: async () => ({ steps: [step('r1', { isolation: 'worktree' })], summary: 'replace', provider: 'fake', durationMs: 1, attempts: 1, warnings: [] }),
  });
  const goal = await orchestrator.createGoal({ title: 'rollback', projectPath, policy: { maxParallel: 1 }, steps: [step('s1')] });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  board.setFailAllocate(() => true);
  const beforeTasks = board.tasks.map((task) => task.id);
  await assert.rejects(orchestrator.runAction(run.id, 'replan', { mode: 'auto', reason: 'retry with worktree' }));
  assert.deepEqual(board.tasks.map((task) => task.id), beforeTasks);
  const unchanged = await orchestrator.getRun(run.id);
  assert.equal(unchanged.steps.s1.status, 'running');
  board.setFailAllocate(null);
  const retried = await orchestrator.runAction(run.id, 'replan', { mode: 'auto', reason: 'retry with worktree' });
  assert.ok(retried.steps.r1);
  assert.equal(board.tasks.filter((task) => task.title === 'r1').length, 1);
});

test('auto replan preparation failure blocks with a decision and keeps old tasks', async () => {
  const board = makeBoard();
  const projectPath = temp('ag-r2-auto-fail-project-');
  let verifyOk = false;
  const orchestrator = createOrchestrator({
    configDir: temp('ag-r2-auto-fail-'), taskBoard: board.api,
    verifyRunner: async ({ commands }) => ({ ok: verifyOk, checks: commands.map((command) => ({ command, ok: verifyOk, exitCode: verifyOk ? 0 : 1 })) }),
    replanRunner: async () => ({ steps: [step('r1', { isolation: 'worktree' })], summary: 'replace', provider: 'fake', durationMs: 1, attempts: 1, warnings: [] }),
  });
  const goal = await orchestrator.createGoal({
    title: 'auto-fail', projectPath, policy: { maxAttempts: 1, autoReplan: 'auto', maxReplans: 2 }, steps: [step('s1')],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  board.setFailAllocate(() => true);
  const blocked = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: 'fail' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.steps.r1, undefined);
  assert.equal(board.tasks.length, 1);
  const open = await orchestrator.listDecisions({ status: 'open' });
  assert.equal(open.length, 1);
  assert.match(open[0].title, /自动重规划准备失败/);
});

test('reusing step ids rebuilds tasks with matching new dependencies', async () => {
  const configDir = temp('ag-r2-deps-');
  const projectPath = temp('ag-r2-deps-project-');
  const bridge = createTaskBoardBridge({ configDir, manager: { listPanes: () => [] }, env: process.env });
  const oldA = await bridge('POST', '/api/tasks', { title: 'A', description: 'old A', projectPath });
  const oldB = await bridge('POST', '/api/tasks', { title: 'B', description: 'old B', projectPath, dependencies: [oldA.task.id] });
  const merged = {
    nextStepsState: {
      B: { id: 'B', title: 'B', status: 'pending', deps: [], attempts: 0, taskId: oldB.task.id, verification: null, lastReport: null, summary: '' },
      A: { id: 'A', title: 'A', status: 'pending', deps: ['B'], attempts: 0, taskId: oldA.task.id, verification: null, lastReport: null, summary: '' },
    },
    nextPlanSteps: [
      { id: 'B', title: 'B2', prompt: 'B2', deps: [], scope: { paths: ['b'], forbidden: [] }, acceptance: { commands: [], manualGate: true }, risk: 'low' },
      { id: 'A', title: 'A2', prompt: 'A2', deps: ['B'], scope: { paths: ['a'], forbidden: [] }, acceptance: { commands: [], manualGate: true }, risk: 'low' },
    ],
    replacedStepIds: ['A', 'B'], preservedDoneIds: [], preservedRunningIds: [],
  };
  const prepared = await prepareReplanTasks({
    bridge, goal: { id: 'g1', projectPath },
    runRecord: { steps: { A: { taskId: oldA.task.id }, B: { taskId: oldB.task.id } } },
    merged, ensureTaskWorktree: async () => {},
  });
  const board = await bridge('GET', '/api/tasks');
  assert.deepEqual(prepared.warnings, []);
  assert.equal(board.tasks.length, 2);
  const taskA = board.tasks.find((task) => task.title === 'A2');
  const taskB = board.tasks.find((task) => task.title === 'B2');
  assert.ok(taskA && taskB);
  assert.deepEqual(taskA.dependencies, [taskB.id]);
  assert.equal(taskA.id, prepared.taskIds.A);
  assert.equal(taskB.id, prepared.taskIds.B);
  assert.ok(!board.tasks.some((task) => task.id === oldA.task.id || task.id === oldB.task.id));
});

test('stale replan result cannot downgrade a step completed while the model ran', async () => {
  const board = makeBoard();
  const projectPath = temp('ag-r2-stale-project-');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const orchestrator = createOrchestrator({
    configDir: temp('ag-r2-stale-'), taskBoard: board.api,
    verifyRunner: async () => ({ ok: true, checks: [] }),
    replanRunner: async () => { started(); await gate; return { steps: [step('r1')], summary: 'stale', provider: 'fake', durationMs: 1, attempts: 1, warnings: [] }; },
  });
  const goal = await orchestrator.createGoal({ title: 'stale', projectPath, steps: [step('s1')] });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  const pending = orchestrator.runAction(run.id, 'replan', { mode: 'propose', reason: 'adjust' });
  await startedPromise;
  const done = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done' });
  assert.equal(done.status, 'completed');
  assert.equal(done.steps.s1.status, 'done');
  release();
  await assert.rejects(pending, (error) => error.code === 'RUN_CONFLICT' || error.code === 'REPLAN_STALE');
  const final = await orchestrator.getRun(run.id);
  assert.equal(final.status, 'completed');
  assert.equal(final.steps.s1.status, 'done');
  assert.equal(board.tasks.filter((task) => task.title === 'r1').length, 0);
});

test('re-approval rejects a worktree path deleted outside the orchestrator', async () => {
  const board = makeBoard();
  const projectPath = temp('ag-r2-wt-missing-project-');
  const orchestrator = createOrchestrator({ configDir: temp('ag-r2-wt-missing-'), taskBoard: board.api, verifyRunner: async () => ({ ok: true, checks: [] }) });
  const goal = await orchestrator.createGoal({ title: 'wt', projectPath, steps: [step('s1', { isolation: 'worktree' })] });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const task = board.tasks[0];
  fs.rmSync(task.worktreePath, { recursive: true, force: true });
  await assert.rejects(orchestrator.approvePlan(goal.id), (error) => error.code === 'WORKTREE_INVALID');
});

test('replan cleanup failure emits a warning instead of silently ignoring it', async () => {
  const bridge = async (method) => {
    if (method === 'GET') return { revision: 1, tasks: [{ id: 'old', title: 'old', status: 'todo', projectPath: '/tmp/x' }] };
    if (method === 'DELETE') throw Object.assign(new Error('linked fix task'), { status: 409, code: 'TASK_LINKED' });
    if (method === 'PATCH') throw Object.assign(new Error('revision conflict'), { status: 409, code: 'TASK_REVISION' });
    throw new Error('unexpected');
  };
  const warnings = await cleanupReplanTasks({ bridge, staleTaskIds: ['old'] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /删除失败且归档失败/);
});

function automationFixture(t, notify, options = {}) {
  const configDir = temp('ag-automation-race-');
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  return createAutomationService({ configDir, autoStart: false, callbacks: { notify }, ...options });
}

const scheduledNotification = {
  name: 'scheduled', enabled: true, trigger: { type: 'schedule', cron: '* * * * *' },
  actions: [{ type: 'notify', title: 'test' }],
};
const createdAt = new Date('2026-01-01T00:00:00Z');
const dueAt = new Date('2026-01-01T00:01:00Z');

test('overlapping ticks execute each due occurrence only once', async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const calls = [];
  const service = await automationFixture(t, async ({ ruleId }) => {
    calls.push(ruleId);
    if (calls.length === 1) {
      entered.resolve();
      await gate.promise;
    }
  });
  for (const name of ['one', 'two']) await service.createRule({ ...scheduledNotification, name }, { now: createdAt });
  const first = service.tick(dueAt);
  await entered.promise;
  try {
    await service.tick(dueAt);
  } finally {
    gate.resolve();
    await first;
  }
  assert.equal(new Set(calls).size, 2);
  assert.equal(calls.length, 2);
});

test('a finishing run preserves the next time computed by a concurrent schedule edit', async (t) => {
  let edited;
  const service = await automationFixture(t, async ({ ruleId }) => {
    edited = await service.updateRule(ruleId, { trigger: { type: 'schedule', cron: '*/15 * * * *' } }, { now: dueAt });
  });
  const rule = await service.createRule(scheduledNotification, { now: createdAt });
  const result = await service.tick(dueAt);
  assert.equal(result.ran[0].status, 'ok');
  const current = await service.getRule(rule.id);
  assert.equal(current.stats.runs, 1);
  assert.equal(current.nextRunAt, edited.nextRunAt);
});

test('long delivery keys distinguish file versions and recognize legacy claims', async (t) => {
  const configDir = temp('ag-long-delivery-');
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  let calls = 0;
  const options = { configDir, autoStart: false, callbacks: { notify() { calls++; } } };
  const service = await createAutomationService(options);
  const type = 'project.file.changed';
  const rule = await service.createRule({ ...scheduledNotification, trigger: { type: 'event', event: type } });
  const projectPath = path.resolve('tmp');
  const event = { type, projectPath, path: 'x'.repeat(490 - projectPath.length - 50) + '.md', hash: 'a'.repeat(40) };
  const first = await service.ingestEvent(event);
  const key = [rule.id, type, first.event.key].join('|');
  assert.ok(key.length > 512);
  const entry = await service.store.getDelivery(key);
  assert.equal(entry.status, 'done');
  await service.stop();
  const file = path.join(configDir, 'automation.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.deliveries = { [key.slice(0, 512)]: entry };
  fs.writeFileSync(file, JSON.stringify(data));
  const restarted = await createAutomationService(options);
  assert.equal((await restarted.ingestEvent(event)).results[0].duplicate, true);
  const changed = { ...event, hash: 'a'.repeat(39) + 'b' };
  assert.equal((await restarted.ingestEvent(changed)).results[0].status, 'ok');
  assert.equal((await restarted.ingestEvent(changed)).results[0].duplicate, true);
  assert.equal(calls, 2);
  await restarted.stop();
});

test('event delivery checks the latest filters after a rule edit', async (t) => {
  const calls = [];
  const service = await automationFixture(t, ({ ruleId }) => calls.push(ruleId));
  const trigger = { type: 'event', event: 'task.completed' };
  const rule = await service.createRule({ ...scheduledNotification, trigger });
  const claim = service.store.claimDelivery;
  service.store.claimDelivery = async (...args) => {
    const result = await claim(...args);
    await service.updateRule(rule.id, { trigger: { ...trigger, filters: { taskId: 'other' } } });
    return result;
  };
  const result = await service.ingestEvent({ type: 'task.completed', taskId: 'original' });
  assert.equal(result.results[0].status, 'skipped');
  assert.deepEqual(calls, []);
});

test('restarting with an unchanged board still detects the first completed task', async (t) => {
  const calls = [];
  const timers = new Map();
  const service = await automationFixture(t, ({ event }) => calls.push(event.taskId), {
    taskPollMs: 1000, tickMs: 60000,
    setIntervalFn(fn, ms) { timers.set(ms, fn); return ms; },
    clearIntervalFn(ms) { timers.delete(ms); },
  });
  const board = path.join(service.configDir, 'task-board.json');
  const writeTask = (status) => fs.writeFileSync(board, JSON.stringify({ tasks: [{ id: 'task1', status }] }));
  await service.createRule({ ...scheduledNotification, trigger: { type: 'event', event: 'task.completed' } });
  writeTask('in_progress');
  await service.start();
  await service.stop();
  await service.start();
  writeTask('done');
  await timers.get(1000)();
  await service.stop();
  assert.deepEqual(calls, ['task1']);
});

test('stop during startup catch-up prevents later rules and timer registration', async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let calls = 0;
  let timers = 0;
  const service = await automationFixture(t, async () => {
    calls += 1;
    entered.resolve();
    await gate.promise;
  }, { setIntervalFn: () => ++timers, clearIntervalFn: () => {} });
  for (const name of ['one', 'two']) await service.createRule({ ...scheduledNotification, name }, { now: createdAt });
  const starting = service.start({ now: dueAt });
  await entered.promise;
  const stopping = service.stop();
  gate.resolve();
  await Promise.all([starting, stopping]);
  assert.equal(timers, 0);
  assert.equal(calls, 1);
  assert.equal((await service.status()).running, false);
});

test('automation preserves strict FIFO order including events arriving during drain', async () => {
  const root = temp('ag-r2-fifo-');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const executed = [];
  let started = 0;
  const service = await createAutomationService({
    configDir: path.join(root, 'config'), autoStart: false, allowedProjectRoots: [project], env: process.env, log: { warn() {} },
    callbacks: {
      resolveScript: async () => ({ command: 'echo ok', script: { command: 'echo ok' } }),
      runScript: async ({ event }) => { executed.push(event.path); started += 1; if (started === 1) await gate; return { ok: true }; },
      audit: async () => {},
    },
  });
  try {
    await service.createRule({
      name: 'fifo', enabled: true, trigger: { type: 'event', event: 'project.file.changed' },
      actions: [{ type: 'run_script', projectPath: project, script: 'echo' }],
    });
    const first = service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'e1', mtimeMs: 1 });
    while (started < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'e2', mtimeMs: 2 });
    const originalGetRule = service.store.getRule;
    let hit;
    const hitPromise = new Promise((resolve) => { hit = resolve; });
    let releaseRead;
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    let delayOnce = true;
    service.store.getRule = async (id) => {
      if (delayOnce) {
        delayOnce = false;
        hit();
        await readGate;
      }
      return originalGetRule(id);
    };
    release();
    await first;
    await hitPromise;
    // Arrives while e2 has been popped but is still awaiting the rule lookup.
    await service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'e3', mtimeMs: 3 });
    releaseRead();
    await service.whenIdle();
    assert.deepEqual(executed, ['e1', 'e2', 'e3']);
    assert.equal((await service.status()).pendingEvents, 0);
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('automation processes queued events after a rule update changes the queue epoch', async () => {
  const root = temp('ag-r2-epoch-');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const executed = [];
  let started = 0;
  const service = await createAutomationService({
    configDir: path.join(root, 'config'), autoStart: false, allowedProjectRoots: [project], env: process.env, log: { warn() {} },
    callbacks: {
      resolveScript: async () => ({ command: 'echo ok', script: { command: 'echo ok' } }),
      runScript: async ({ event }) => { executed.push(event.path); started += 1; if (started === 1) await gate; return { ok: true }; },
      audit: async () => {},
    },
  });
  try {
    const rule = await service.createRule({
      name: 'epoch', enabled: true, trigger: { type: 'event', event: 'project.file.changed' },
      actions: [{ type: 'run_script', projectPath: project, script: 'echo' }],
    });
    const first = service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'e1', mtimeMs: 1 });
    while (started < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'e2', mtimeMs: 2 });
    const originalGetRule = service.store.getRule;
    let hit;
    const hitPromise = new Promise((resolve) => { hit = resolve; });
    let releaseRead;
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    let delayOnce = true;
    service.store.getRule = async (id) => {
      if (delayOnce) {
        delayOnce = false;
        hit();
        await readGate;
      }
      return originalGetRule(id);
    };
    release();
    await first;
    await hitPromise;
    await service.updateRule(rule.id, { name: 'epoch-renamed' });
    await service.ingestEvent({ type: 'project.file.changed', projectPath: project, path: 'e3', mtimeMs: 3 });
    releaseRead();
    await service.whenIdle();
    assert.ok(executed.includes('e1'));
    assert.ok(executed.includes('e3'));
    assert.equal((await service.status()).pendingEvents, 0);
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cancelling a run releases workspace occupancy for inactive agents', async () => {
  const configDir = temp('ag-r2-cancel-');
  const projectPath = temp('ag-r2-cancel-project-');
  const bridge = createTaskBoardBridge({ configDir, manager: { listPanes: () => [] }, env: process.env });
  const created = await bridge('POST', '/api/tasks', { title: 'A', description: 'running', projectPath, status: 'in_progress' });
  const runRecord = { steps: { s1: { status: 'cancelled', taskId: created.task.id } } };
  const warnings = await releaseRunTasks({ bridge, runRecord, manager: null });
  assert.deepEqual(warnings, []);
  const board = await bridge('GET', '/api/tasks');
  const task = board.tasks.find((item) => item.id === created.task.id);
  assert.equal(task.status, 'blocked');
  assert.equal(task.workspaceReleased, true);
  const ctx = {
    isCurrentProject: () => true, sameProject: () => true,
    isPathInsideProject: (a, b) => b === a || b.startsWith(`${a}${path.sep}`),
    samePath: (a, b) => path.resolve(a) === path.resolve(b),
    getProjectPanes: () => [],
  };
  const nextTask = { id: 'new', projectPath, title: 'new' };
  const result = recommendInWorkspace(nextTask, board.tasks, [], ctx, { isGit: false, worktrees: [], gitRoot: projectPath });
  assert.doesNotMatch(result.reason, /工作区与进行中或受阻任务重叠/);
  assert.match(result.reason, /暂无可用 Agent/);
});

test('cancelling a run keeps workspace occupied when its agent is still active', async () => {
  const configDir = temp('ag-r2-cancel-active-');
  const projectPath = temp('ag-r2-cancel-active-project-');
  const activePane = { id: 'p1', createdAt: 1, running: true, status: 'working', agent: { id: 'claude' }, cwd: projectPath, projectPath };
  const manager = { listPanes: () => [], getMeta: (id) => id === 'p1' ? activePane : null };
  const bridge = createTaskBoardBridge({ configDir, manager, env: process.env });
  const created = await bridge('POST', '/api/tasks', { title: 'A', description: 'running', projectPath, status: 'in_progress', paneId: 'p1' });
  const warnings = await releaseRunTasks({ bridge, runRecord: { steps: { s1: { status: 'cancelled', taskId: created.task.id } } }, manager });
  assert.equal(warnings.length, 1);
  const board = await bridge('GET', '/api/tasks');
  const task = board.tasks.find((item) => item.id === created.task.id);
  assert.equal(task.status, 'blocked');
  assert.notEqual(task.workspaceReleased, true);
});
