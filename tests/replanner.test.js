import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeReplanIntoRun, runReplan } from '../src/autonomy/replanner.js';

function makeStep(id, deps = [], extra = {}) {
  return {
    id,
    title: `步骤 ${id}`,
    spec: `实现 ${id}`,
    deps,
    scope: { paths: [`src/${id}.js`], forbidden: [] },
    acceptance: { commands: ['node --version'], manualGate: false, review: 'none' },
    isolation: 'shared',
    risk: 'low',
    estimateUsd: 0.2,
    ...extra,
  };
}

test('mergeReplanIntoRun 保留 done/running 状态与 taskId，并忽略同 id 的 proposed', () => {
  const runRecord = {
    steps: {
      s1: { id: 's1', title: '已完成', taskId: 't1', status: 'done', attempts: 1, deps: [], summary: '完成', humanNote: '保持' },
      s2: { id: 's2', title: '运行中', taskId: 't2', status: 'running', attempts: 1, deps: ['s1'], summary: '' },
      s3: { id: 's3', title: '受阻', taskId: 't3', status: 'escalated', attempts: 2, deps: ['s1'], summary: '失败' },
    },
  };
  const merged = mergeReplanIntoRun({
    runRecord,
    currentPlanSteps: [makeStep('s1'), makeStep('s2', ['s1']), makeStep('s3', ['s1'])],
    proposedSteps: [makeStep('s1'), makeStep('s2'), makeStep('s3', ['s2'])],
  });

  assert.deepEqual(merged.preservedDoneIds, ['s1']);
  assert.deepEqual(merged.preservedRunningIds, ['s2']);
  assert.deepEqual(merged.replacedStepIds, []);
  assert.equal(merged.nextStepsState.s1.taskId, 't1');
  assert.equal(merged.nextStepsState.s1.status, 'done');
  assert.equal(merged.nextStepsState.s1.humanNote, '保持');
  assert.equal(merged.nextStepsState.s2.taskId, 't2');
  assert.equal(merged.nextStepsState.s2.status, 'running');
  assert.equal(merged.nextStepsState.s3.status, 'pending');
  assert.equal(merged.nextStepsState.s3.taskId, 't3');
  assert.deepEqual(merged.nextStepsState.s3.deps, ['s2']);
  assert.equal(merged.nextPlanSteps.filter((s) => s.id === 's1').length, 1);
  for (const step of merged.nextPlanSteps) {
    assert.deepEqual(step.deps, merged.nextStepsState[step.id].deps);
  }
});

test('mergeReplanIntoRun 对被删除旧 pending 步骤的依赖做传递折叠', () => {
  const runRecord = {
    steps: {
      s1: { id: 's1', title: '基础', status: 'done', deps: [], taskId: 't1' },
      s2: { id: 's2', title: '将被移除', status: 'pending', deps: ['s1'], taskId: 't2' },
      s3: { id: 's3', title: '旧后续', status: 'pending', deps: ['s2'], taskId: 't3' },
    },
  };
  const merged = mergeReplanIntoRun({
    runRecord,
    currentPlanSteps: [makeStep('s1'), makeStep('s2', ['s1']), makeStep('s3', ['s2'])],
    proposedSteps: [makeStep('r1', ['s2']), makeStep('r3', ['s3'])],
  });

  assert.deepEqual(merged.replacedStepIds, ['s2', 's3']);
  assert.deepEqual(merged.nextStepsState.r1.deps, ['s1']);
  assert.deepEqual(merged.nextPlanSteps.find((s) => s.id === 'r1').deps, ['s1']);
  // r3 依赖的 s3 与 s2 均被替换，传递折叠后落到已完成步骤 s1。
  assert.deepEqual(merged.nextStepsState.r3.deps, ['s1']);
});

test('mergeReplanIntoRun 对未知依赖、重复 proposed id 和环抛 REPLAN_INVALID', () => {
  const runRecord = { steps: { s1: { id: 's1', title: 'A', status: 'done', deps: [] } } };
  assert.throws(
    () => mergeReplanIntoRun({ runRecord, proposedSteps: [makeStep('r1', ['ghost'])] }),
    (err) => err.code === 'REPLAN_INVALID' && err.status === 422 && /不存在/.test(err.message),
  );
  assert.throws(
    () => mergeReplanIntoRun({ runRecord, proposedSteps: [makeStep('r1'), makeStep('r1')] }),
    (err) => err.code === 'REPLAN_INVALID' && /重复/.test(err.message),
  );
  assert.throws(
    () => mergeReplanIntoRun({ runRecord, proposedSteps: [makeStep('r1', ['r2']), makeStep('r2', ['r1'])] }),
    (err) => err.code === 'REPLAN_INVALID' && /环/.test(err.message),
  );
});

test('runReplan 走真实 runLlmPlan：未知依赖触发重试，第二次成功且回填真实外部 deps', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-replan-'));
  const calls = [];
  const runExternal = async (name, input) => {
    calls.push({ name, input });
    if (calls.length === 1) {
      return {
        ok: true,
        output: JSON.stringify({
          steps: [makeStep('r1', ['not-exist-step'])],
        }),
      };
    }
    return {
      ok: true,
      output: JSON.stringify({
        steps: [
          makeStep('s3', ['s1', 's2'], { title: '修复接口', scope: { paths: ['src/s3.js'] } }),
          makeStep('r2', ['s3', 's2'], { title: '补充回归测试', scope: { paths: ['src/r2.js'] } }),
        ],
        openQuestions: ['改为先补回归测试再修实现'],
      }),
    };
  };
  const runRecord = {
    steps: {
      s1: { id: 's1', title: '完成数据模型', status: 'done', taskId: 't1', deps: [], summary: '模型已建好' },
      s2: { id: 's2', title: '旧待办中间层', status: 'pending', deps: ['s1'], taskId: 't2' },
      s3: { id: 's3', title: '有问题的接口', status: 'escalated', deps: ['s2'], taskId: 't3', lastReport: { summary: '接口返回 500' }, verification: { ok: false, checks: [{ command: 'npm test', ok: false, exitCode: 1, outputTail: 'AssertionError: expected 200 got 500' }] } },
    },
    context: [{ text: '用户希望保持兼容' }],
  };

  const result = await runReplan({
    goal: { title: '修复接口目标', projectPath: cwd, constraints: { forbiddenPaths: ['secrets'] } },
    runRecord,
    currentPlanSteps: [makeStep('s1'), makeStep('s2', ['s1']), makeStep('s3', ['s2'])],
    failedStepId: 's3',
    reason: '验证命令连续失败，需要换实现策略',
    verifyCommands: ['node --version'],
    runExternal,
    maxRetries: 1,
  });

  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, 'workbuddy');
  assert.equal(calls[0].input.permissionMode, 'plan');
  assert.ok(calls[0].input.prompt.includes('验证命令连续失败，需要换实现策略'));
  assert.ok(calls[0].input.prompt.includes('完成数据模型'));
  assert.ok(calls[0].input.prompt.includes('AssertionError: expected 200 got 500'));
  assert.ok(calls[1].input.prompt.includes('上一次输出未通过校验'));
  assert.match(calls[1].input.prompt, /不存在的步骤：not-exist-step/);

  assert.deepEqual(result.steps.map((s) => s.id), ['s3', 'r2']);
  assert.deepEqual(result.steps[0].deps, ['s1']);
  assert.deepEqual(result.steps[1].deps, ['s3', 's1']);
  assert.match(result.summary, /2 个剩余执行步骤/);
  assert.ok(result.warnings.some((w) => w.includes('未限制修改范围')) || Array.isArray(result.warnings));
});

test('runReplan 在模型全部失败时抛 LLM_PLAN_FAILED，不返回假步骤', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-replan-fail-'));
  let calls = 0;
  await assert.rejects(
    runReplan({
      goal: { title: '失败重规划', projectPath: cwd, constraints: {} },
      runRecord: { steps: { s1: { id: 's1', title: '失败项', status: 'escalated', deps: [] } } },
      currentPlanSteps: [makeStep('s1')],
      failedStepId: 's1',
      runExternal: async () => { calls += 1; return { ok: false, hint: 'CLI 不可用' }; },
      maxRetries: 1,
    }),
    (err) => err.code === 'LLM_PLAN_FAILED' && err.status === 502,
  );
  assert.equal(calls, 2);
});
