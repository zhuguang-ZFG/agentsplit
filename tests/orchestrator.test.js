import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';
import { listMemoryEntries } from '../src/capabilities/memory-store.js';
import { searchKnowledge } from '../src/capabilities/knowledge-base.js';

function makeFakeTaskBoard() {
  let nextId = 1;
  const state = { revision: 1, tasks: [], sent: [] };
  const api = async (method, pathname, body = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision: state.revision, tasks: structuredClone(state.tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      const task = { id: `t${nextId++}`, status: body.status || 'todo', dependencies: body.dependencies || [], ...body };
      state.tasks.push(task);
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    const patchMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'PATCH' && patchMatch) {
      const task = state.tasks.find((t) => t.id === decodeURIComponent(patchMatch[1]));
      if (!task) throw Object.assign(new Error('任务不存在'), { status: 404 });
      Object.assign(task, body, { status: body.status || task.status });
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    if (method === 'POST' && pathname === '/api/tasks/dispatch') {
      if (body.action === 'preview') {
        return { revision: state.revision, plan: body.items.map((item) => ({ id: item.id, target: { id: 'pane-1' }, root: '/repo', branch: 'main', head: 'abc' })) };
      }
      if (body.action === 'send') {
        for (const item of body.items) {
          const task = state.tasks.find((t) => t.id === item.id);
          if (!task) throw Object.assign(new Error('任务不存在'), { status: 409 });
          task.status = 'in_progress';
          task.paneId = 'pane-1';
          state.sent.push({ id: item.id, prompt: item.prompt });
        }
        state.revision += 1;
        return { revision: state.revision, sent: body.items.map((i) => i.id) };
      }
    }
    throw Object.assign(new Error(`unexpected task board call: ${method} ${pathname}`), { status: 500 });
  };
  api.state = state;
  return api;
}

async function setupOrchestrator(options = {}) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-orch-'));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-proj-'));
  const taskBoard = makeFakeTaskBoard();
  let verifyOk = true;
  const orchestrator = createOrchestrator({
    configDir, projectPath, taskBoard,
    verifyRunner: async ({ commands }) => ({ ok: verifyOk, cwd: projectPath, durationMs: 1, checks: commands.map((command) => ({ command, ok: verifyOk, exitCode: verifyOk ? 0 : 1 })) }),
    ...options,
  });
  return { orchestrator, configDir, taskBoard, projectPath, setVerify: (value) => { verifyOk = value; } };
}

test('orchestrator A0: plan -> approve -> startRun auto-dispatches ready steps and advances DAG on verification', async () => {
  const { orchestrator, taskBoard, projectPath } = await setupOrchestrator();
  const goal = await orchestrator.createGoal({
    title: '实现特性 X', projectPath,
    steps: [
      { id: 's1', title: '第一步', spec: '先做这个', acceptance: { commands: ['npm test'] } },
      { id: 's2', title: '第二步', spec: '再做这个', deps: ['s1'], acceptance: { commands: ['npm test'] } },
    ],
  });
  const planned = await orchestrator.planGoal(goal.id);
  assert.equal(planned.validation.ok, true);
  const approved = await orchestrator.approvePlan(goal.id);
  assert.ok(approved.taskIds.s1 && approved.taskIds.s2);
  assert.deepEqual(taskBoard.state.tasks.find((t) => t.id === approved.taskIds.s2).dependencies, [approved.taskIds.s1]);

  const run = await orchestrator.startRun(goal.id);
  assert.equal(run.steps.s1.status, 'running');
  assert.equal(run.steps.s1.attempts, 1);
  assert.equal(run.steps.s2.status, 'pending');
  assert.equal(taskBoard.state.sent.length, 1);

  // Complete s1 on the board -> orchestrator verifies -> marks done -> dispatches s2.
  const s1Task = taskBoard.state.tasks.find((t) => t.id === approved.taskIds.s1);
  s1Task.status = 'done';
  const afterS1 = await orchestrator.reconcileRun(run.id);
  assert.equal(afterS1.steps.s1.status, 'done');
  assert.equal(afterS1.steps.s2.status, 'running');
  assert.equal(taskBoard.state.sent.length, 2);

  taskBoard.state.tasks.find((t) => t.id === approved.taskIds.s2).status = 'done';
  const completed = await orchestrator.reconcileRun(run.id);
  assert.equal(completed.status, 'completed');
  assert.equal((await orchestrator.getGoal(goal.id)).status, 'completed');
});

test('orchestrator A1: report_step_result retries on failed verification then escalates and resumes via decision', async () => {
  const { orchestrator, configDir, taskBoard, projectPath, setVerify } = await setupOrchestrator({ env: {} });
  setVerify(false);
  const goal = await orchestrator.createGoal({
    title: '修复 bug', projectPath, policy: { maxAttempts: 2, autoVerify: true },
    steps: [{ id: 's1', title: '修 bug', spec: '修复', acceptance: { commands: ['npm test'] } }],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  assert.equal(run.steps.s1.status, 'running');

  // First failure retries because attempts(1) < maxAttempts(2).
  const afterFirst = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '改好了但没测过' });
  assert.equal(afterFirst.steps.s1.status, 'running');
  assert.equal(afterFirst.steps.s1.attempts, 2);
  const failed = await listMemoryEntries({ configDir, projectPath });
  assert.equal(failed.entries[0].kind, 'failed-attempt');
  assert.equal(fs.existsSync(path.join(configDir, 'knowledge')), false);

  // Second failure exhausts attempts -> escalation decision and blocked run.
  const afterSecond = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '还是没过' });
  assert.equal(afterSecond.steps.s1.status, 'escalated');
  assert.equal(afterSecond.status, 'blocked');
  const open = await orchestrator.listDecisions({ status: 'open' });
  assert.equal(open.length, 1);

  // Human chooses retry -> step becomes pending and immediately redispatches.
  setVerify(true);
  await orchestrator.answerDecision(open[0].id, { optionId: 'retry', text: '环境已修好' });
  const resumed = await orchestrator.getRun(run.id);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.steps.s1.status, 'running');

  const finalRun = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '测试通过' });
  assert.equal(finalRun.steps.s1.status, 'done');
  assert.equal(finalRun.status, 'completed');
  const verified = await listMemoryEntries({ configDir, projectPath });
  assert.equal(verified.entries.length, 1);
  const docs = await searchKnowledge({ configDir, env: {}, projectPath });
  assert.equal(docs.total, 1);
  assert.match(docs.documents[0].snippet, /npm test/);
  assert.doesNotMatch(docs.documents[0].snippet, /测试通过/);
  assert.ok(taskBoard.state.tasks[0]);
});

test('orchestrator handles agent questions, pause/resume/cancel and run context', async () => {
  const { orchestrator, projectPath } = await setupOrchestrator();
  const goal = await orchestrator.createGoal({
    title: '问答', projectPath,
    steps: [{ id: 's1', title: '探索', spec: '探索', acceptance: { manualGate: true } }],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);

  const blocked = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'blocked', questions: ['用 REST 还是 CLI？'] });
  assert.equal(blocked.status, 'blocked');
  const decision = (await orchestrator.listDecisions({ status: 'open' }))[0];
  await orchestrator.answerDecision(decision.id, { optionId: 'retry' });

  await orchestrator.appendRunContext(run.id, '用户偏好 REST API');
  const context = await orchestrator.getRunContext(run.id);
  assert.ok(context.notes.includes('用户偏好 REST API'));

  const paused = await orchestrator.runAction(run.id, 'pause');
  assert.equal(paused.status, 'paused');
  const resumed = await orchestrator.runAction(run.id, 'resume');
  assert.equal(resumed.status, 'running');
  const cancelled = await orchestrator.runAction(run.id, 'cancel');
  assert.equal(cancelled.status, 'cancelled');
});

test('orchestrator persists state across instances', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-orch-p-'));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-proj-p-'));
  const taskBoard = makeFakeTaskBoard();
  const first = createOrchestrator({ configDir, taskBoard, verifyRunner: async () => ({ ok: true, checks: [] }) });
  const goal = await first.createGoal({ title: '持久化', projectPath });
  await first.planGoal(goal.id);
  const second = createOrchestrator({ configDir, taskBoard, verifyRunner: async () => ({ ok: true, checks: [] }) });
  const loaded = await second.getGoal(goal.id);
  assert.equal(loaded.title, '持久化');
  assert.equal(loaded.status, 'planned');
});
