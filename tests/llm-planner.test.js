import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractAssistantText, extractJsonObject, parsePlanFromOutput,
  buildPlannerPrompt, runLlmPlan,
} from '../src/autonomy/llm-planner.js';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';
import { callTool } from '../src/agent-mcp.js';

function makeFakeBoard() {
  let nextId = 1;
  const state = { revision: 1, tasks: [], sent: [] };
  const api = async (method, pathname, body = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision: state.revision, tasks: structuredClone(state.tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      const task = { id: `t${nextId++}`, status: 'todo', dependencies: body.dependencies || [], ...body };
      state.tasks.push(task);
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    const m = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'PATCH' && m) {
      const task = state.tasks.find((t) => t.id === decodeURIComponent(m[1]));
      Object.assign(task, body);
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    if (method === 'POST' && pathname === '/api/tasks/dispatch') {
      if (body.action === 'preview') return { revision: state.revision, plan: body.items.map((i) => ({ id: i.id, target: { id: 'p1' } })) };
      for (const item of body.items) {
        state.tasks.find((t) => t.id === item.id).status = 'in_progress';
        state.sent.push({ id: item.id, prompt: item.prompt });
      }
      state.revision += 1;
      return { revision: state.revision };
    }
    throw new Error(`unexpected ${method} ${pathname}`);
  };
  api.state = state;
  return api;
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const VALID_JSON = JSON.stringify({
  steps: [
    { id: 's1', title: '实现接口', spec: '编写逻辑', scope: { paths: ['src/a.js'] }, acceptance: { commands: ['node --version'] } },
  ],
});

test('extractAssistantText and parsePlanFromOutput handle CLI envelopes, blocks and markdown fences', () => {
  assert.equal(extractAssistantText({ result: 'hello' }), 'hello');
  assert.equal(extractAssistantText({ content: [{ type: 'text', text: 'abc' }] }), 'abc');
  assert.equal(extractAssistantText([{ type: 'assistant', message: { content: [{ type: 'text', text: 'one' }] } }, { type: 'result', result: 'two' }]), 'one\ntwo');

  assert.deepEqual(parsePlanFromOutput(`下面是计划：\n\`\`\`json\n${VALID_JSON}\n\`\`\`\n以上。`).steps[0].id, 's1');
  assert.deepEqual(parsePlanFromOutput({ result: `说明文字 { "note": "brace } inside" } 后接\n${VALID_JSON}` }).steps[0].title, '实现接口');
  assert.deepEqual(parsePlanFromOutput({ steps: [{ title: '直接对象' }] }).steps[0].title, '直接对象');
  assert.throws(() => extractJsonObject('完全没有 JSON'), (err) => err.code === 'LLM_OUTPUT_INVALID');
});

test('buildPlannerPrompt stays under the 8000 char CLI limit and embeds constraints', () => {
  const prompt = buildPlannerPrompt({
    title: '长背景目标', brief: '很长的背景'.repeat(5000), projectPath: '/tmp/proj',
    constraints: { budgetUsd: 5, forbiddenPaths: ['secrets/'] },
  }, { verifyCommands: ['npm test'], feedback: '依赖循环'.repeat(2000) });
  assert.ok(prompt.length <= 7600, `prompt too long: ${prompt.length}`);
  assert.match(prompt, /secrets\//);
  assert.match(prompt, /npm test/);
  assert.match(prompt, /上一次输出未通过校验/);
  assert.match(prompt, /## 输出 JSON 结构/);
  assert.match(prompt, /"steps"/);
});

test('runLlmPlan uses plan permission mode, fills verify commands and retries with validation feedback', async () => {
  const cwd = tempDir('agentsplit-llm-cwd-');
  const calls = [];
  const runner = async (name, input) => {
    calls.push({ name, input });
    if (calls.length === 1) {
      // Cycle + bad dep on first attempt -> should trigger feedback retry.
      return {
        ok: true,
        output: JSON.stringify({ steps: [
          { id: 's1', title: 'A', deps: ['s2'] },
          { id: 's2', title: 'B', deps: ['s1'] },
        ] }),
      };
    }
    return { ok: true, output: { result: VALID_JSON } };
  };

  const result = await runLlmPlan({
    goal: { title: '测试规划', projectPath: cwd, constraints: {} },
    verifyCommands: ['node --version'],
    runExternal: runner,
    timeoutMs: 30000,
    maxRetries: 1,
  });

  assert.equal(result.attempts, 2);
  assert.equal(result.planner, 'llm:workbuddy');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].input.permissionMode, 'plan');
  assert.equal(calls[0].input.cwd, cwd);
  assert.match(calls[1].input.prompt, /上一次输出未通过校验/);
});

test('runLlmPlan supports zcode plan mode and never fakes success when all attempts fail', async () => {
  const cwd = tempDir('agentsplit-llm-z-');
  const seen = [];
  const okResult = await runLlmPlan({
    goal: { title: 'zcode 规划', projectPath: cwd, constraints: {} },
    provider: 'zcode',
    runExternal: async (name, input) => { seen.push([name, input]); return { ok: true, output: VALID_JSON }; },
  });
  assert.equal(okResult.provider, 'zcode');
  assert.equal(seen[0][1].mode, 'plan');
  assert.equal(seen[0][1].permissionMode, undefined);

  await assert.rejects(
    runLlmPlan({
      goal: { title: '失败规划', projectPath: cwd, constraints: {} },
      runExternal: async () => ({ ok: false, hint: '未登录 CLI' }),
      maxRetries: 1,
    }),
    (err) => err.code === 'LLM_PLAN_FAILED' && err.status === 502 && err.details.attempts.length === 2 && /未登录/.test(err.message),
  );
});

test('orchestrator planGoal integrates LLM planner, explicit fallback and human decision feedback in re-dispatch prompt', async () => {
  const configDir = tempDir('agentsplit-orch-cfg-');
  const projectPath = tempDir('agentsplit-orch-proj-');
  const taskBoard = makeFakeBoard();
  let llmShouldFail = false;
  let llmCalls = 0;
  const orchestrator = createOrchestrator({
    configDir, taskBoard,
    verifyRunner: async () => ({ ok: true, checks: [] }),
    llmPlanner: async (goal, opts) => {
      llmCalls += 1;
      if (llmShouldFail) throw new Error('模型超时未返回');
      assert.ok(opts.verifyCommands.includes('node --version'));
      return {
        plan: { steps: [{ id: 's1', title: 'AI 步骤', spec: '做 AI 规划的事', acceptance: { commands: ['node --version'] } }] },
        provider: 'workbuddy', planner: 'llm:workbuddy', durationMs: 123, attempts: 1,
      };
    },
  });

  const goal = await orchestrator.createGoal({ title: 'LLM 目标', projectPath });
  const planned = await orchestrator.planGoal(goal.id, { planner: 'llm' });
  assert.equal(planned.goal.status, 'planned');
  assert.equal(currentEntry(planned.goal).planner, 'llm:workbuddy');
  assert.equal(currentEntry(planned.goal).llm.durationMs, 123);

  // Explicit fallback returns template and records reason (no fake LLM label).
  llmShouldFail = true;
  await assert.rejects(orchestrator.planGoal(goal.id, { planner: 'llm' }), /模型超时未返回/);
  const fallback = await orchestrator.planGoal(goal.id, { planner: 'llm', fallbackToTemplate: true });
  assert.equal(currentEntry(fallback.goal).planner, 'template-fallback');
  assert.match(currentEntry(fallback.goal).llmFallbackReason, /模型超时/);

  // Fresh LLM plan for execution & human decision note propagation.
  llmShouldFail = false;
  await orchestrator.planGoal(goal.id, { planner: 'llm' });
  await orchestrator.approvePlan(goal.id);
  const run = await orchestrator.startRun(goal.id);
  assert.equal(run.steps.s1.status, 'running');
  assert.equal(llmCalls >= 3, true);

  await orchestrator.escalateRun(run.id, { stepId: 's1', question: '选 A 还是 B？', options: [{ id: 'b', label: '使用方案 B' }], recommended: 'b' });
  const decisions = await orchestrator.listDecisions({ status: 'open' });
  assert.equal(decisions.length, 1);
  const answered = await orchestrator.answerDecision(decisions[0].id, { optionId: 'b', text: '后端用 Rust' });
  assert.equal(answered.status, 'answered');

  const after = await orchestrator.getRun(run.id);
  assert.equal(after.steps.s1.humanNote, '使用方案 B：后端用 Rust');
  assert.ok(after.context.some((note) => note.text.includes('后端用 Rust')));
  const lastPrompt = taskBoard.state.sent.at(-1)?.prompt || '';
  assert.ok(lastPrompt.includes('人工决策/补充要求'), `prompt missing humanNote: ${lastPrompt}`);
  assert.ok(lastPrompt.includes('后端用 Rust'), `prompt missing feedback text: ${lastPrompt}`);
});

function currentEntry(goal) {
  return goal.plans.find((item) => item.revision === goal.planRevision);
}

test('MCP plan_goal forwards LLM planner options over REST without needing local CLI directly', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ goal: { id: 'g1' }, plan: { steps: [] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const result = await callTool('plan_goal', {
    goalId: 'g1', planner: 'llm', provider: 'zcode', timeoutMs: 120000, fallbackToTemplate: true,
  }, {
    fetchImpl: fakeFetch,
    serverCache: { server: { baseUrl: 'http://127.0.0.1:9876', token: 'tok' }, at: Date.now() },
  });
  assert.ok(result.goal);
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\/api\/goals\/g1\/plan$/);
  assert.equal(seen[0].body.planner, 'llm');
  assert.equal(seen[0].body.provider, 'zcode');
  assert.equal(seen[0].body.fallbackToTemplate, true);
  assert.equal(seen[0].body.useLlm, true);
});
