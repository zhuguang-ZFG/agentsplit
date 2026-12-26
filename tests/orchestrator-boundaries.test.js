import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';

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
      if (failDone && body.status === 'done') throw Object.assign(new Error('revision conflict'), { status: 409, code: 'TASK_REVISION' });
      if (body.allocateWorktree) {
        task.branch = body.allocateWorktree.branch;
        task.worktreePath = path.join(path.dirname(task.projectPath), '.worktrees', task.branch.replaceAll('/', '-'));
        fs.mkdirSync(task.worktreePath, { recursive: true });
      }
      if (body.status) task.status = body.status;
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
    verifyRunner: async ({ commands }) => ({ ok: true, checks: commands.map((command) => ({ command, ok: true, exitCode: 0 })) }),
  });
  const goal = await orchestrator.createGoal({
    title: '边界验证', projectPath,
    policy: { maxAttempts: 2 },
    steps: [{ id: 's1', title: '步骤一', spec: '完成边界验证', acceptance: { commands: ['npm test'] } }],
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

test('concurrent start requests reuse one active run', async () => {
  const { orchestrator, goal, taskBoard } = await setup();
  const [first, second] = await Promise.all([orchestrator.startRun(goal.id), orchestrator.startRun(goal.id)]);
  assert.equal(first.id, second.id);
  assert.equal((await orchestrator.listRuns(goal.id)).length, 1);
  assert.equal(taskBoard.state.sent.length, 1);
});
