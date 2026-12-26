import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GOAL_STATUS, statusInfo, escHtml, formatDuration,
  currentPlan, runProgress, goalActions, runActions,
  decisionKindLabel, stepVerificationSummary,
  buildGoalPayload, buildPlanRequest, buildDecisionAnswerPayload,
  plannerProviderLabel, pickDefaultProjectPath,
} from '../public/src/autonomy/logic.js';

test('UI logic: escaping, status metadata and goal/run state machine actions', () => {
  assert.equal(escHtml('<b>"x"</b> & \'y\''), '&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; &#39;y&#39;');
  assert.equal(statusInfo(GOAL_STATUS, 'planned').label, '待审批');
  assert.equal(statusInfo(GOAL_STATUS, 'nope').label, 'nope');
  assert.equal(formatDuration(65000), '1m5s');

  const planned = { id: 'g1', status: 'planned', planRevision: 2, plans: [{ revision: 1 }, { revision: 2 }] };
  assert.equal(currentPlan(planned).revision, 2);
  assert.deepEqual(goalActions(planned), { canPlan: true, canApprove: true, canStart: false, canAutoStart: true });
  assert.equal(goalActions({ status: 'running' }).canPlan, false);
  assert.equal(goalActions({ status: 'approved' }).canStart, true);

  assert.deepEqual(runActions({ status: 'blocked' }), { canPause: false, canResume: true, canCancel: true, canReconcile: false });
  const run = { status: 'running', steps: { s1: { status: 'done' }, s2: { status: 'running' }, s3: { status: 'pending' } } };
  assert.deepEqual(runProgress(run), { total: 3, done: 1, running: 1, pending: 1, escalated: 0, pct: 33 });
});

test('UI logic: decision labels, verification summaries and payload validation', () => {
  assert.equal(decisionKindLabel({ kind: 'escalation', title: '步骤「x」需要人工验收' }), '人工验收');
  assert.equal(decisionKindLabel({ kind: 'budget_override' }), '预算上限');
  assert.equal(stepVerificationSummary({ verification: { ok: true, checks: [1, 2] } }).text, '验证通过（2 项命令）');
  const failed = stepVerificationSummary({ verification: { ok: false, checks: [{ ok: false, command: 'npm test', exitCode: 1, outputTail: 'boom' }] } });
  assert.match(failed.text, /npm test/);
  assert.equal(failed.failed.outputTail, 'boom');

  assert.throws(() => buildGoalPayload({ title: '', projectPath: '/tmp' }), /目标标题/);
  assert.throws(() => buildGoalPayload({ title: 't', projectPath: './rel' }), /绝对路径/);
  assert.throws(() => buildGoalPayload({ title: 't', projectPath: 'D:/repo', budgetUsd: -1 }), /预算/);
  assert.throws(() => buildGoalPayload({ title: 't', projectPath: 'D:/repo', maxParallel: 9 }), /最大并行/);

  const payload = buildGoalPayload({
    title: ' 修复登录 ', projectPath: 'D:/repo', budgetUsd: '4.5',
    forbiddenPaths: 'secrets/, .env\nsrc/legacy', maxParallel: '3', maxAttempts: '2', riskTier: 'L2',
  });
  assert.equal(payload.title, '修复登录');
  assert.deepEqual(payload.constraints.forbiddenPaths, ['secrets/', '.env', 'src/legacy']);
  assert.deepEqual(payload.policy, { riskTier: 'L2', maxParallel: 3, maxAttempts: 2, autoReplan: 'off', maxReplans: 2 });

  const req = buildPlanRequest({ mode: 'llm', provider: 'zcode', timeoutMs: 180000, maxRetries: 1, fallbackToTemplate: true });
  assert.equal(req.body.planner, 'llm');
  assert.equal(req.body.provider, 'zcode');
  assert.equal(req.timeoutMs, 390000);
  assert.equal(buildPlanRequest({ mode: 'template' }).body.planner, 'template');

  assert.deepEqual(buildDecisionAnswerPayload('retry', ' 请小心 '), { optionId: 'retry', text: '请小心', actor: 'ui' });
  assert.equal(plannerProviderLabel('workbuddy', { available: false }), 'WorkBuddy AI (CodeBuddy) · 未检测到');
  assert.equal(pickDefaultProjectPath({ defaultCwd: '/d', panes: [{ cwd: '/w', projectPath: '/p' }] }), '/p');
});
