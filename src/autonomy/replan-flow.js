import { createProtocolError } from '../protocol.js';
import { captureRunSnapshot, buildReplanEffect, resolveFailedStepId } from './replan-tasks.js';

function compactText(value, max = 600) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Replan orchestration: stale-result guards plus staged task preparation/cleanup. */
export function createReplanFlow({
  store, findRun, findGoal, currentPlan, computeReplan, mergeReplanIntoRun,
  makeDecision, applyEffects, applyToStore, reconcileRun, getRun, getDecision,
  serializeRun, bridge, ensureTaskWorktree, stageReplanTasks, cleanupReplanTasks, iso, now,
}) {
  async function syncCleanupWarnings(runId, staged) {
    const warnings = await cleanupReplanTasks({ bridge, staleTaskIds: staged.staleTaskIds });
    if (warnings.length) {
      await applyEffects(runId, [{ kind: 'event', type: 'task-cleanup-warning', text: warnings.join('；') }]);
    }
  }

  async function answerReplanDecision(decision, option, optionId, body = {}) {
    const payload = decision.payload || {};
    if (!Array.isArray(payload.steps) || !payload.steps.length) {
      throw createProtocolError('INVALID_ARGUMENTS', '该重规划决策缺少新步骤数据', 422);
    }
    const data = await store.read();
    const runRecord = findRun(data, decision.runId);
    if (['completed', 'cancelled'].includes(runRecord.status)) {
      throw createProtocolError('RUN_CONFLICT', '运行已结束，无法应用重规划', 409);
    }
    const failedStepId = payload.failedStepId || decision.stepId || '';
    if (failedStepId && runRecord.steps?.[failedStepId]?.status === 'done') {
      throw createProtocolError('REPLAN_STALE', '原步骤已完成，该重规划建议已过期', 409);
    }
    const goal = findGoal(data, runRecord.goalId);
    const plan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
    if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '运行缺少对应计划，无法应用重规划');
    const merged = mergeReplanIntoRun({
      runRecord, currentPlanSteps: plan.steps,
      proposedSteps: payload.steps, failedStepId,
    });
    const staged = await stageReplanTasks({ bridge, goal, runRecord, merged, ensureTaskWorktree });
    const noteText = compactText(body.text || '', 300);
    const humanNote = `人工批准重规划${noteText ? `：${noteText}` : ''}`;
    await applyToStore((current) => {
      const target = current.decisions.find((item) => item.id === decision.id);
      target.status = 'answered';
      target.answer = { optionId, effect: 'apply_replan', text: noteText, actor: body.actor || 'user', at: iso(now) };
      const run = findRun(current, decision.runId);
      run.context = [...(run.context || []), { text: `人工决定（${target.title.slice(0, 60)}）：${option.label}${noteText ? ` — ${noteText}` : ''}`.slice(0, 600), at: iso(now) }].slice(-40);
    });
    await applyEffects(decision.runId, [
      { kind: 'decision-close' },
      buildReplanEffect({
        merged, prepared: staged,
        meta: {
          summary: payload.summary || '人工批准应用重规划', failedStepId, reason: payload.reason || '',
          provider: payload.provider || '', mode: 'propose', humanNote,
        },
      }),
      { kind: 'run', patch: { status: 'running' } },
    ]);
    await syncCleanupWarnings(decision.runId, staged);
    const openForRun = (await store.read()).decisions.filter((d) => d.runId === decision.runId && d.status === 'open').length;
    if (!openForRun) await reconcileRun(decision.runId);
    return getDecision(decision.id);
  }

  async function replanRun(runId, body = {}) {
    const data = await store.read();
    const runRecord = findRun(data, runId);
    if (['completed', 'cancelled'].includes(runRecord.status)) {
      throw createProtocolError('RUN_CONFLICT', `运行已${runRecord.status === 'completed' ? '完成' : '终止'}，无法重规划`, 409);
    }
    const mode = body.mode === 'auto' ? 'auto' : 'propose';
    const reason = compactText(body.reason || '', 500) || '人工请求重新规划剩余步骤';
    const failedStepId = String(body.failedStepId || '') || resolveFailedStepId(runRecord);
    const snapshot = captureRunSnapshot(runRecord);
    const computed = await computeReplan(runId, {
      failedStepId, reason, provider: body.provider, model: body.model,
      timeoutMs: body.timeoutMs, maxRetries: body.maxRetries,
    });
    return serializeRun(runId, async () => {
      const data = await store.read();
      const fresh = findRun(data, runId);
      if (['completed', 'cancelled'].includes(fresh.status)) {
        throw createProtocolError('RUN_CONFLICT', `运行已${fresh.status === 'completed' ? '完成' : '终止'}，无法重规划`, 409);
      }
      if (captureRunSnapshot(fresh) !== snapshot) {
        throw createProtocolError('REPLAN_STALE', '运行状态已变化，重规划建议已过期，请重新发起', 409);
      }
      const goal = findGoal(data, fresh.goalId);
      const plan = (goal.plans || []).find((item) => item.revision === fresh.planRevision) || currentPlan(goal);
      if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '运行缺少对应计划，无法重规划');
      const merged = mergeReplanIntoRun({
        runRecord: fresh, currentPlanSteps: plan.steps,
        proposedSteps: computed.result.steps, failedStepId,
      });
      const replanIndex = (fresh.replans || 0) + 1;
      const meta = { summary: computed.result.summary, failedStepId, reason, provider: computed.result.provider || '', mode };
      if (mode === 'auto') {
        const staged = await stageReplanTasks({ bridge, goal, runRecord: fresh, merged, ensureTaskWorktree });
        await applyEffects(runId, [{ kind: 'decision-close' }, buildReplanEffect({ merged, prepared: staged, meta })]);
        await syncCleanupWarnings(runId, staged);
        await reconcileRun(runId);
        return getRun(runId);
      }
      const decision = makeDecision({
        runId, stepId: failedStepId, kind: 'plan_replan',
        title: `AI 重规划建议：${computed.result.summary}`,
        detail: `触发原因：${reason}；${computed.result.summary}`,
        options: [
          { id: 'apply_replan', label: '应用新计划并继续', effect: 'apply_replan' },
          { id: 'retry', label: '不采用，重试原步骤', effect: 'retry' },
          { id: 'skip', label: '跳过该步骤（视为完成）', effect: 'skip' },
          { id: 'cancel', label: '终止本次运行', effect: 'cancel' },
        ],
        recommended: 'apply_replan',
        payload: { failedStepId, replanIndex, reason, summary: computed.result.summary, provider: computed.result.provider || '', steps: computed.result.steps },
      });
      const effects = [
        { kind: 'decision-close' },
        { kind: 'decision', decision },
        { kind: 'event', type: 'replan-proposed', text: `重规划建议 #${replanIndex}：${computed.result.summary}` },
      ];
      if (failedStepId && fresh.steps[failedStepId]) effects.push({ kind: 'step', stepId: failedStepId, patch: { status: 'escalated' } });
      effects.push({ kind: 'run', patch: { status: 'blocked' } });
      await applyEffects(runId, effects);
      return getRun(runId);
    });
  }

  return { answerReplanDecision, replanRun };
}
