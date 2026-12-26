import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';

function makeFakeTaskBoard() {
  let nextId = 1;
  const state = { revision: 1, tasks: [], sent: [] };
  const api = async (method, pathname, body = {}, query = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision: state.revision, tasks: structuredClone(state.tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      const task = { id: `t${nextId++}`, status: 'todo', dependencies: [], ...body };
      state.tasks.push(task);
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    const patchMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'PATCH' && patchMatch) {
      const task = state.tasks.find((item) => item.id === decodeURIComponent(patchMatch[1]));
      if (!task) throw Object.assign(new Error('任务不存在'), { status: 404 });
      Object.assign(task, body, { status: body.status || task.status });
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    if (method === 'DELETE' && patchMatch) {
      const index = state.tasks.findIndex((item) => item.id === decodeURIComponent(patchMatch[1]));
      if (index < 0) throw Object.assign(new Error('任务不存在'), { status: 404 });
      if (query.revision !== state.revision) throw Object.assign(new Error('版本冲突'), { status: 409, code: 'TASK_REVISION' });
      state.tasks.splice(index, 1);
      state.revision += 1;
      return { ok: true };
    }
    if (method === 'POST' && pathname === '/api/tasks/dispatch') {
      if (body.action === 'preview') {
        const byId = new Map(state.tasks.map((task) => [task.id, task]));
        for (const item of body.items) {
          const task = byId.get(item.id);
          if (!task || task.status !== 'todo') throw Object.assign(new Error('任务已不在可开工列表，请刷新'), { status: 409, code: 'CONFLICT' });
          if (!task.dependencies.every((dep) => byId.get(dep)?.status === 'done')) {
            throw Object.assign(new Error('依赖任务未完成，请刷新'), { status: 409, code: 'CONFLICT' });
          }
        }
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
        return { revision: state.revision, sent: body.items.map((item) => item.id) };
      }
    }
    throw Object.assign(new Error(`unexpected task board call: ${method} ${pathname}`), { status: 500 });
  };
  api.state = state;
  return api;
}

function makeReplanStep(id, deps = [], extra = {}) {
  return {
    id, title: `重规划步骤 ${id}`, spec: `实现 ${id}`, deps,
    scope: { paths: [`src/${id}.js`], forbidden: [] },
    acceptance: { commands: ['npm test'], manualGate: false, review: 'none' },
    isolation: 'shared', risk: 'low', estimateUsd: 0.2,
    ...extra,
  };
}

async function setup(options = {}) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-replan-orch-'));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-replan-proj-'));
  const taskBoard = makeFakeTaskBoard();
  let verifyOk = false;
  const replanCalls = [];
  const orchestrator = createOrchestrator({
    configDir, taskBoard,
    verifyRunner: async ({ commands }) => ({ ok: verifyOk, cwd: projectPath, durationMs: 1, checks: commands.map((command) => ({ command, ok: verifyOk, exitCode: verifyOk ? 0 : 1 })) }),
    replanRunner: options.replanRunner || (async (args) => {
      replanCalls.push(args);
      return {
        steps: [makeReplanStep('r1')],
        summary: '重规划生成 1 个剩余执行步骤（重规划步骤 r1）',
        provider: 'fake', durationMs: 5, attempts: 1, warnings: [],
      };
    }),
    ...options.orchestratorOptions,
  });
  return { orchestrator, taskBoard, projectPath, replanCalls, setVerify: (value) => { verifyOk = value; } };
}

test('自动重规划 propose：失败后生成 plan_replan 决策，人工批准后应用新步骤并带人工要求派发', async () => {
  const { orchestrator, taskBoard, projectPath, replanCalls } = await setup();
  const goal = await orchestrator.createGoal({
    title: '修复接口', projectPath,
    policy: { maxAttempts: 1, autoReplan: 'propose', maxReplans: 2 },
    steps: [{ id: 's1', title: '修 bug', spec: '修复接口', acceptance: { commands: ['npm test'] } }],
  });
  await orchestrator.planGoal(goal.id);
  const approved = await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  assert.equal(run.steps.s1.status, 'running');

  const failed = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '改完但验证失败' });
  assert.equal(failed.status, 'blocked');
  assert.equal(replanCalls.length, 1);
  assert.equal(replanCalls[0].failedStepId, 's1');
  const open = await orchestrator.listDecisions({ status: 'open' });
  assert.equal(open.length, 1);
  assert.equal(open[0].kind, 'plan_replan');
  assert.equal(open[0].recommended, 'apply_replan');
  assert.deepEqual(open[0].payload.steps.map((step) => step.id), ['r1']);

  const answered = await orchestrator.answerDecision(open[0].id, { optionId: 'apply_replan', text: '优先补回归测试' });
  assert.equal(answered.status, 'answered');
  const resumed = await orchestrator.getRun(run.id);
  assert.equal(resumed.replans, 1);
  assert.equal(resumed.steps.s1, undefined);
  assert.equal(resumed.steps.r1.status, 'running');
  assert.equal(resumed.steps.r1.attempts, 1);
  assert.match(resumed.steps.r1.humanNote, /人工批准重规划：优先补回归测试/);
  assert.equal(resumed.status, 'running');

  const updatedGoal = await orchestrator.getGoal(goal.id);
  const planEntry = updatedGoal.plans.find((item) => item.revision === resumed.planRevision);
  assert.deepEqual(planEntry.steps.map((step) => step.id), ['r1']);
  assert.ok(updatedGoal.taskIds.r1 && updatedGoal.taskIds.r1 !== approved.taskIds.s1);
  const r1Task = taskBoard.state.tasks.find((task) => task.id === updatedGoal.taskIds.r1);
  assert.equal(r1Task.status, 'in_progress');
  assert.ok(taskBoard.state.sent.at(-1).prompt.includes('人工批准重规划：优先补回归测试'));
});

test('自动重规划 auto：失败后直接应用新计划，超过 maxReplans 后降级为人工升级', async () => {
  const { orchestrator, taskBoard, projectPath, replanCalls } = await setup();
  const goal = await orchestrator.createGoal({
    title: '自动重规划', projectPath,
    policy: { maxAttempts: 1, autoReplan: 'auto', maxReplans: 1 },
    steps: [{ id: 's1', title: '修 bug', spec: '修复', acceptance: { commands: ['npm test'] } }],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  const afterReplan = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '失败' });
  assert.equal(replanCalls.length, 1);
  assert.equal(afterReplan.replans, 1);
  assert.equal(afterReplan.status, 'running');
  assert.equal(afterReplan.steps.r1.status, 'running');
  assert.equal((await orchestrator.listDecisions({ status: 'open' })).length, 0);
  assert.ok(taskBoard.state.sent.some((item) => item.id === afterReplan.steps.r1.taskId));

  // 第二次失败时已达到 maxReplans=1，不再重规划而是升级给人工。
  const second = await orchestrator.reportStepResult(run.id, { stepId: 'r1', status: 'done', summary: '还是失败' });
  assert.equal(replanCalls.length, 1);
  assert.equal(second.status, 'blocked');
  const open = await orchestrator.listDecisions({ status: 'open' });
  assert.equal(open.length, 1);
  assert.equal(open[0].kind, 'escalation');
});

test('手动重规划：runAction(replan) 生成建议并关闭旧升级决策，批准后按依赖创建新看板任务', async () => {
  const { orchestrator, taskBoard, projectPath } = await setup({
    replanRunner: async () => ({
      steps: [makeReplanStep('r1'), makeReplanStep('r2', ['r1'])],
      summary: '重规划生成 2 个剩余执行步骤',
      provider: 'fake', durationMs: 5, attempts: 1, warnings: [],
    }),
  });
  const goal = await orchestrator.createGoal({
    title: '手动重规划', projectPath,
    policy: { maxAttempts: 1, autoReplan: 'off' },
    steps: [{ id: 's1', title: '旧步骤', spec: '旧方案', acceptance: { commands: ['npm test'] } }],
  });
  await orchestrator.planGoal(goal.id);
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  const escalated = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '失败' });
  assert.equal(escalated.status, 'blocked');
  assert.equal((await orchestrator.listDecisions({ status: 'open' }))[0].kind, 'escalation');

  const proposed = await orchestrator.runAction(run.id, 'replan', { reason: '改成两步实现', mode: 'propose' });
  assert.equal(proposed.status, 'blocked');
  const open = await orchestrator.listDecisions({ status: 'open' });
  assert.equal(open.length, 1);
  assert.equal(open[0].kind, 'plan_replan');
  assert.deepEqual(open[0].payload.steps.map((step) => step.id), ['r1', 'r2']);

  await orchestrator.answerDecision(open[0].id, { optionId: 'apply_replan', text: '先做 r1' });
  const resumed = await orchestrator.getRun(run.id);
  assert.equal(resumed.replans, 1);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.steps.r1.status, 'running');
  assert.equal(resumed.steps.r2.status, 'pending');
  const updatedGoal = await orchestrator.getGoal(goal.id);
  const r1Task = taskBoard.state.tasks.find((task) => task.id === updatedGoal.taskIds.r1);
  const r2Task = taskBoard.state.tasks.find((task) => task.id === updatedGoal.taskIds.r2);
  assert.ok(r1Task && r2Task);
  assert.deepEqual(r2Task.dependencies, [r1Task.id]);
  assert.equal(r2Task.status, 'todo');
});

test('步骤验收通过时同步看板任务为 done，保证后续依赖步骤可派发', async () => {
  const { orchestrator, taskBoard, projectPath, setVerify } = await setup();
  const goal = await orchestrator.createGoal({
    title: '同步看板', projectPath,
    steps: [
      { id: 's1', title: '第一步', spec: 'a', acceptance: { commands: ['npm test'] } },
      { id: 's2', title: '第二步', spec: 'b', deps: ['s1'], acceptance: { commands: ['npm test'] } },
    ],
  });
  await orchestrator.planGoal(goal.id);
  const approved = await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  setVerify(true);
  const after = await orchestrator.reportStepResult(run.id, { stepId: 's1', status: 'done', summary: '测试通过' });
  assert.equal(after.steps.s1.status, 'done');
  assert.equal(after.steps.s2.status, 'running');
  assert.equal(taskBoard.state.tasks.find((task) => task.id === approved.taskIds.s1).status, 'done');
  assert.equal(taskBoard.state.tasks.find((task) => task.id === approved.taskIds.s2).status, 'in_progress');
});

test('planGoal 调用 LLM 规划时注入仓库地图上下文', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-repo-ctx-'));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-repo-ctx-proj-'));
  fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
  fs.mkdirSync(path.join(projectPath, 'src'));
  fs.writeFileSync(path.join(projectPath, 'src', 'billing.js'), 'export function charge() {}\nexport const TAX = 0.1;\n');
  let seenContext = '';
  const orchestrator = createOrchestrator({
    configDir, taskBoard: makeFakeTaskBoard(),
    verifyRunner: async () => ({ ok: true, checks: [] }),
    llmPlanner: async (goal, opts) => {
      seenContext = opts.extraContext || '';
      return {
        plan: { steps: [{ id: 's1', title: '改造计费', spec: '改 billing', acceptance: { commands: ['node --version'] } }] },
        provider: 'workbuddy', planner: 'llm:workbuddy', durationMs: 10, attempts: 1,
      };
    },
  });
  const goal = await orchestrator.createGoal({ title: '改造计费 billing', brief: '调整 billing 模块', projectPath });
  await orchestrator.planGoal(goal.id, { planner: 'llm' });
  assert.ok(seenContext.length > 0);
  assert.match(seenContext, /billing\.js/);
  assert.match(seenContext, /charge/);
});
