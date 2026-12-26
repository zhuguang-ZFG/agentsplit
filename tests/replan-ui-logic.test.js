import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_KIND, autoReplanLabel, buildGoalPayload, decisionKindLabel,
} from '../public/src/autonomy/logic.js';

test('replan UI logic: autoReplanLabel and DECISION_KIND.plan_replan', () => {
  assert.equal(DECISION_KIND.plan_replan, '计划重规划');
  assert.equal(decisionKindLabel({ kind: 'plan_replan' }), '计划重规划');
  assert.equal(autoReplanLabel('off'), '关闭（仅重试/升级）');
  assert.equal(autoReplanLabel('propose'), '生成建议（人工批准）');
  assert.equal(autoReplanLabel('auto'), '自动应用（限次数）');
  assert.equal(autoReplanLabel('unknown'), '关闭（仅重试/升级）');
  assert.equal(autoReplanLabel(undefined), '关闭（仅重试/升级）');
});

test('replan UI logic: buildGoalPayload autoReplan and maxReplans normalization and validation', () => {
  const base = { title: 't', projectPath: 'D:/repo' };
  assert.deepEqual(
    { autoReplan: buildGoalPayload(base).policy.autoReplan, maxReplans: buildGoalPayload(base).policy.maxReplans },
    { autoReplan: 'off', maxReplans: 2 },
  );
  assert.equal(buildGoalPayload({ ...base, autoReplan: 'invalid' }).policy.autoReplan, 'off');
  for (const value of ['off', 'propose', 'auto']) {
    assert.equal(buildGoalPayload({ ...base, autoReplan: value }).policy.autoReplan, value);
  }
  for (const value of [0, '0', 5, '5']) {
    assert.equal(buildGoalPayload({ ...base, maxReplans: value }).policy.maxReplans, Number(value));
  }
  for (const value of [-1, 6, '2.5', 1.5, 'abc']) {
    assert.throws(() => buildGoalPayload({ ...base, maxReplans: value }), /自动重规划次数上限须为 0–5 的整数/);
  }
});
