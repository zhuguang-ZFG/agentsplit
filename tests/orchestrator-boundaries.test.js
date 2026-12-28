import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';
import { setProactiveEventSink } from '../src/proactive-events.js';

function makeTaskBoard({ failSendOnce = false, failDone = false } = {}) {
  let nextId = 0;
  let failSend = failSendOnce;
  const state = { revision: 1, tasks: [], sent: [] };
  const api = async (method, pathname, body = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision: state.revision, tasks: structuredClone(state.tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      const task = { id: `task-${++nextId}`, status: 'todo', dependencies: [], ...body };
      state.tasks.push(task);
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'PATCH' && taskMatch) {
      const task = state.tasks.find((item) => item.id === decodeURIComponent(taskMatch[1]));
      if (!task) throw Object.assign(new Error('task missing'), { status: 404, code: 'TASK_NOT_FOUND' });
      if ((failDone && body.status === 'done') || (state.failReset && body.status === 'todo')) {
        throw Object.assign(new Error('revision conflict'), { status: 409, code: 'TASK_REVISION' });
      }
      if (body.allocateWorktree) {
        task.branch = body.allocateWorktree.branch;
        task.worktreePath = path.join(path.dirname(task.projectPath), '.worktrees', task.branch.replaceAll('/', '-'));
        fs.mkdirSync(task.worktreePath, { recursive: true });
      }
      if (body.status) task.status = body.status;
      if (body.dependencies) {
        assert.equal(body.revision, state.revision);
        task.dependencies = body.dependencies;
      }
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    if (method === 'POST' && pathname === '/api/tasks/dispatch') {
      if (body.action === 'preview') {
        const byId = new Map(state.tasks.map((task) => [task.id, task]));
        for (const item of body.items) {
          const task = byId.get(item.id);
          if (!task || task.status !== 'todo' || !task.dependencies.every((dep) => byId.get(dep)?.status === 'done')) {
            throw Object.assign(new Error('task not dispatchable'), { status: 409, code: 'TASK_REVISION' });
          }
        }
        return { revision: state.revision, plan: body.items.map((item) => ({ id: item.id, target: { id: 'pane-1' }, root: '/repo', branch: 'main', head: 'abc' })) };
      }
      if (body.action === 'send') {
        if (failSend) {
          failSend = false;
          return { revision: state.revision, sent: [], deliveries: Object.fromEntries(body.items.map((item) => [item.id, 'failed'])) };
        }
        for (const item of body.items) {
          const task = state.tasks.find((entry) => entry.id === item.id);
          task.status = 'in_progress';
          state.sent.push({ id: item.id, prompt: item.prompt });
        }
        state.revision += 1;
        return { revision: state.revision, sent: body.items.map((item) => item.id) };
      }
    }
    throw Object.assign(new Error(`unexpected task-board call ${method} ${pathname}`), { status: 500 });
  };
  api.state = state;
  return api;
}

async function setup(options = {}) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-boundary-'));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-boundary-project-'));
  const taskBoard = makeTaskBoard(options);
  const orchestrator = createOrchestrator({
    configDir,
    taskBoard,
    verifyRunner: options.verifyRunner || (async ({ commands }) => ({ ok: true, checks: commands.map((command) => ({ command, ok: true, exitCode: 0 })) })),
  });
  const goal = await orchestrator.createGoal({
    title: '边界验证', projectPath,
    policy: { maxAttempts: 2 },
    steps: options.steps || [{ id: 's1', title: '步骤一', spec: '完成边界验证', acceptance: { commands: ['npm test'] } }],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  return { orchestrator, taskBoard, goal, projectPath };
}

test('worktree isolation allocates a real task-board worktree during plan approval', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-worktree-boundary-'));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-worktree-project-'));
  const taskBoard = makeTaskBoard();
  const orchestrator = createOrchestrator({ configDir, taskBoard, verifyRunner: async () => ({ ok: true, checks: [] }) });
  const goal = await orchestrator.createGoal({
    title: '独立工作区', projectPath,
    steps: [{ id: 'isolated', title: '隔离步骤', spec: '独立修改', isolation: 'worktree', acceptance: { commands: ['npm test'] } }],
  });
  await orchestrator.planGoal(goal.id);
  const approved = await orchestrator.approvePlan(goal.id);
  const task = taskBoard.state.tasks.find((item) => item.id === approved.taskIds.isolated);
  assert.match(task.branch, /^agentsplit\//);
  assert.ok(task.worktreePath);
});

test('failed send receipt leaves the step pending and allows a later dispatch retry', async () => {
  const { orchestrator, taskBoard, goal } = await setup({ failSendOnce: true });
  const run = await orchestrator.startRun(goal.id);
  assert.equal(run.steps.s1.status, 'pending');
  assert.equal(taskBoard.state.tasks[0].status, 'todo');

  const retried = await orchestrator.reconcileRun(run.id);
  assert.equal(retried.steps.s1.status, 'running');
  assert.equal(taskBoard.state.tasks[0].status, 'in_progress');
  assert.equal(taskBoard.state.sent.length, 1);
});

test('late reports after cancellation are rejected without reopening the run', async () => {
  const { orchestrator, goal } = await setup();
  const run = await orchestrator.startRun(goal.id);
  await orchestrator.runAction(run.id, 'cancel');

  await assert.rejects(
    orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'blocked', questions: ['继续吗？'] }),
    (error) => error.code === 'RUN_CONFLICT',
  );
  assert.equal((await orchestrator.getRun(run.id)).status, 'cancelled');
});

test('board completion failure does not mark a run step complete', async () => {
  const { orchestrator, goal } = await setup({ failDone: true });
  const run = await orchestrator.startRun(goal.id);

  await assert.rejects(
    orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '完成' }),
    (error) => error.code === 'TASK_REVISION',
  );
  const after = await orchestrator.getRun(run.id);
  assert.equal(after.steps.s1.status, 'running');
  assert.equal(after.status, 'running');
});

test('a late failed verification cannot reset a cancelled task or trigger automation', async (t) => {
  const events = [];
  setProactiveEventSink((event) => events.push(event.type));
  t.after(() => setProactiveEventSink(null));
  const entered = Promise.withResolvers();
  const verification = Promise.withResolvers();
  const { orchestrator, taskBoard, goal } = await setup({ verifyRunner: () => {
    entered.resolve();
    return verification.promise;
  } });
  const run = await orchestrator.startRun(goal.id);
  taskBoard.state.tasks[0].status = 'done';
  const checking = orchestrator.reconcileRun(run.id);
  await entered.promise;
  try {
    await orchestrator.runAction(run.id, 'cancel');
  } finally {
    verification.resolve({ ok: false, checks: [{ command: 'npm test', exitCode: 1 }] });
  }
  assert.equal((await checking).status, 'cancelled');
  assert.equal(taskBoard.state.tasks[0].status, 'done');
  assert.deepEqual(events, []);
  assert.equal(taskBoard.state.sent.length, 1);
});

test('a current failed verification still retries once and emits one automation event', async (t) => {
  const events = [];
  setProactiveEventSink((event) => events.push(event.type));
  t.after(() => setProactiveEventSink(null));
  const { orchestrator, taskBoard, goal } = await setup({
    verifyRunner: async () => ({ ok: false, checks: [{ command: 'npm test', exitCode: 1 }] }),
  });
  const run = await orchestrator.startRun(goal.id);
  taskBoard.state.tasks[0].status = 'done';
  const retried = await orchestrator.reconcileRun(run.id);
  assert.equal(retried.steps.s1.attempts, 2);
  assert.equal(taskBoard.state.sent.length, 2);
  assert.deepEqual(events, ['verify.failed']);
});

test('retry restores all dependent board edges and preserves unrelated dependencies', async () => {
  const steps = ['s1', 's2', 's3'].map((id) => ({
    id, title: id, spec: id, deps: id === 's1' ? [] : ['s1'], acceptance: { commands: ['npm test'] },
  }));
  const { orchestrator, taskBoard, goal } = await setup({ steps });
  const run = await orchestrator.startRun(goal.id);
  const tasks = taskBoard.state.tasks;
  const [removed] = tasks.splice(0, 1);
  for (const task of tasks) task.dependencies = task.dependencies.filter((id) => id !== removed.id);
  tasks[0].dependencies.push('other');
  await orchestrator.reconcileRun(run.id);
  const [decision] = await orchestrator.listDecisions({ status: 'open' });
  await orchestrator.answerDecision(decision.id, { optionId: 'retry' });
  const replacement = (await orchestrator.getRun(run.id)).steps.s1.taskId;
  assert.notEqual(replacement, removed.id);
  assert.deepEqual(tasks[0].dependencies, ['other', replacement]);
  assert.ok(tasks[1].dependencies.includes(replacement));
});

for (const optionId of ['retry', 'skip']) {
  test('deleted task can be resolved by human ' + optionId, async () => {
    const { orchestrator, taskBoard, goal } = await setup();
    const run = await orchestrator.startRun(goal.id);
    const [removed] = taskBoard.state.tasks.splice(0);
    await orchestrator.reconcileRun(run.id);
    const [decision] = await orchestrator.listDecisions({ status: 'open' });
    await orchestrator.answerDecision(decision.id, { optionId });
    const current = await orchestrator.getRun(run.id);
    const updated = await orchestrator.getGoal(goal.id);
    assert.equal((await orchestrator.listDecisions({ status: 'open' })).length, 0);
    if (optionId === 'skip') {
      assert.equal(current.status, 'completed');
      assert.equal(updated.taskIds.s1, undefined);
      assert.equal(taskBoard.state.tasks.length, 0);
    } else {
      const [replacement] = taskBoard.state.tasks;
      assert.notEqual(replacement.id, removed.id);
      assert.equal(replacement.acceptance, removed.acceptance);
      assert.equal(current.steps.s1.taskId, replacement.id);
      assert.equal(updated.taskIds.s1, replacement.id);
      assert.equal(taskBoard.state.sent.at(-1).id, replacement.id);
    }
  });
}

test('a rejected task reset leaves the retry decision open for another attempt', async () => {
  const { orchestrator, taskBoard, goal } = await setup();
  const run = await orchestrator.startRun(goal.id);
  await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'blocked' });
  const [decision] = await orchestrator.listDecisions({ status: 'open' });
  taskBoard.state.failReset = true;
  await assert.rejects(orchestrator.answerDecision(decision.id, { optionId: 'retry' }), { code: 'TASK_REVISION' });
  const blocked = await orchestrator.getRun(run.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.steps.s1.status, 'escalated');
  assert.equal((await orchestrator.listDecisions({ status: 'open' }))[0].id, decision.id);
  taskBoard.state.failReset = false;
  await orchestrator.answerDecision(decision.id, { optionId: 'retry' });
  assert.equal(taskBoard.state.sent.length, 2);
});

test('starting or resuming a blocked run cannot bypass an unanswered decision', async () => {
  const { orchestrator, goal } = await setup();
  const run = await orchestrator.startRun(goal.id);
  await orchestrator.escalateRun(run.id, { question: 'Proceed?' });
  await assert.rejects(orchestrator.runAction(run.id, 'resume'), { code: 'RUN_CONFLICT', status: 409 });
  assert.equal((await orchestrator.getRun(run.id)).status, 'blocked');
  assert.equal((await orchestrator.startRun(goal.id)).id, run.id);
});

test('answering one decision keeps the run blocked until the last answer', async () => {
  const { orchestrator, goal, taskBoard } = await setup();
  const run = await orchestrator.startRun(goal.id);
  await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'blocked' });
  await orchestrator.escalateRun(run.id, { question: 'Proceed?' });
  const open = await orchestrator.listDecisions({ status: 'open' });
  await orchestrator.answerDecision(open.find((item) => item.stepId === 's1').id, { optionId: 'retry' });
  assert.equal((await orchestrator.reconcileRun(run.id)).status, 'blocked');
  assert.equal(taskBoard.state.sent.length, 1);
  await orchestrator.answerDecision(open.find((item) => !item.stepId).id, { optionId: 'retry' });
  assert.equal(taskBoard.state.sent.length, 2);
});

test('cancel by decision closes the remaining questions for the same run', async () => {
  const { orchestrator, goal } = await setup();
  const run = await orchestrator.startRun(goal.id);
  await orchestrator.escalateRun(run.id, { question: 'First?' });
  await orchestrator.escalateRun(run.id, { question: 'Second?' });
  const [decision] = await orchestrator.listDecisions({ status: 'open' });
  await orchestrator.answerDecision(decision.id, { optionId: 'cancel' });
  assert.equal((await orchestrator.listDecisions({ status: 'open' })).length, 0);
  assert.equal((await orchestrator.getRun(run.id)).status, 'cancelled');
  assert.equal((await orchestrator.getGoal(goal.id)).activeRunId, '');
});

test('concurrent start requests reuse one active run', async () => {
  const { orchestrator, goal, taskBoard } = await setup();
  const [first, second] = await Promise.all([orchestrator.startRun(goal.id), orchestrator.startRun(goal.id)]);
  assert.equal(first.id, second.id);
  assert.equal((await orchestrator.listRuns(goal.id)).length, 1);
  assert.equal(taskBoard.state.sent.length, 1);
});
