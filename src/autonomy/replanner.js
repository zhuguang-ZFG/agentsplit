import { createProtocolError } from '../protocol.js';
import { runLlmPlan } from './llm-planner.js';
import { normalizeStep, topologicalOrder } from './plan-schema.js';
import { validatePlan } from './plan-validator.js';

function minimalStepDefinition(id, runtimeEntry, planDef) {
  const title = String(planDef?.title || runtimeEntry?.title || id);
  const deps = Array.isArray(runtimeEntry?.deps)
    ? runtimeEntry.deps
    : Array.isArray(planDef?.deps) ? planDef.deps : [];
  return {
    id,
    title,
    spec: planDef?.spec || title,
    prompt: planDef?.prompt || title,
    deps: [...deps],
    scope: planDef?.scope || { paths: [], forbidden: [] },
    acceptance: planDef?.acceptance || { commands: [], manualGate: true, review: 'none' },
    isolation: planDef?.isolation || 'shared',
    risk: planDef?.risk || 'low',
    estimateUsd: Number(planDef?.estimateUsd) || 0,
  };
}

export function mergeReplanIntoRun({ runRecord, currentPlanSteps = [], proposedSteps = [], failedStepId = '' } = {}) {
  const oldState = runRecord?.steps && typeof runRecord.steps === 'object' ? runRecord.steps : {};
  const oldById = new Map(Object.entries(oldState).map(([key, entry]) => [entry?.id || key, entry || {}]));
  const planById = new Map((Array.isArray(currentPlanSteps) ? currentPlanSteps : []).map((step) => [step.id, step]));
  const preservedIds = new Set();
  const preservedDoneIds = [];
  const preservedRunningIds = [];
  const failedId = String(failedStepId || '');

  for (const [id, entry] of oldById) {
    if (entry.status !== 'done' && entry.status !== 'running') continue;
    // The step whose failure triggered re-planning must not stay "running" and
    // block completion or consume a parallel slot; replace it like any pending step.
    if (entry.status === 'running' && failedId && String(id) === failedId) continue;
    if (preservedIds.has(id)) continue;
    preservedIds.add(id);
    if (entry.status === 'done') preservedDoneIds.push(id);
    else preservedRunningIds.push(id);
  }

  const normalizedProposed = (Array.isArray(proposedSteps) ? proposedSteps : []).map((step, index) => normalizeStep(step, index));
  const seenProposed = new Set();
  for (const step of normalizedProposed) {
    if (seenProposed.has(step.id)) {
      throw createProtocolError('REPLAN_INVALID', `重规划步骤 ID 重复：${step.id}`, 422);
    }
    seenProposed.add(step.id);
  }

  // Collisions with preserved done/running steps are ignored so they are never rerun or duplicated.
  const validProposed = normalizedProposed.filter((step) => !preservedIds.has(step.id));
  const proposedIds = new Set(validProposed.map((step) => step.id));
  const allIds = new Set([...preservedIds, ...proposedIds]);

  const replacedStepIds = [...oldById.keys()].filter((id) => !preservedIds.has(id) && !proposedIds.has(id));

  const resolveDep = (dep, visiting) => {
    if (allIds.has(dep)) return [dep];
    const oldEntry = oldById.get(dep);
    if (!oldEntry || preservedIds.has(dep)) {
      throw createProtocolError('REPLAN_INVALID', `重规划依赖了不存在的步骤：${dep}`, 422);
    }
    if (visiting.has(dep)) return [];
    visiting.add(dep);
    const rawDeps = Array.isArray(oldEntry.deps) ? oldEntry.deps : (planById.get(dep)?.deps || []);
    const expanded = rawDeps.flatMap((nextDep) => resolveDep(String(nextDep), visiting));
    visiting.delete(dep);
    return expanded;
  };

  const nextPlanById = new Map();
  const nextStepsState = {};
  for (const id of preservedIds) {
    const oldEntry = oldById.get(id) || {};
    const def = planById.get(id);
    const rawDeps = Array.isArray(oldEntry.deps) ? oldEntry.deps : (def?.deps || []);
    // Keep preserved runtime fields intact; drop only references outside the merged graph.
    const deps = [...new Set(rawDeps.map(String))].filter((dep) => allIds.has(dep));
    nextStepsState[id] = { ...oldEntry, id, deps: [...deps] };
    nextPlanById.set(id, { ...(def || minimalStepDefinition(id, oldEntry, null)), id, deps: [...deps] });
  }

  for (const step of validProposed) {
    const deps = [...new Set(step.deps.flatMap((dep) => resolveDep(dep, new Set([step.id]))))];
    const previous = oldById.get(step.id);
    nextStepsState[step.id] = {
      id: step.id,
      title: step.title,
      taskId: previous?.taskId || '',
      status: 'pending',
      attempts: 0,
      deps: [...deps],
      verification: null,
      lastReport: null,
      summary: '',
      ...(previous?.humanNote !== undefined ? { humanNote: previous.humanNote } : {}),
    };
    nextPlanById.set(step.id, { ...step, deps: [...deps] });
  }

  const graph = [...allIds].map((id) => ({ id, deps: nextPlanById.get(id).deps }));
  const order = topologicalOrder(graph);
  if (!order) {
    throw createProtocolError('REPLAN_INVALID', '重规划后依赖存在环或缺失', 422);
  }

  const orderedState = {};
  for (const id of order) orderedState[id] = nextStepsState[id];
  return {
    nextPlanSteps: order.map((id) => nextPlanById.get(id)),
    nextStepsState: orderedState,
    preservedDoneIds,
    preservedRunningIds,
    replacedStepIds,
  };
}

function compact(text, max) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function buildReplanContext({ goal, runRecord, currentPlanSteps, failedStepId, reason }) {
  const runtimeSteps = runRecord?.steps || {};
  const failedId = String(failedStepId || '');
  const entries = Object.entries(runtimeSteps).map(([key, value]) => ({ key, entry: value || {} }));
  const done = entries.filter(({ entry }) => entry.status === 'done');
  const running = entries.filter(({ entry }) => entry.status === 'running' && String(entry.id || '') !== failedId);
  const unfinished = entries.filter(({ entry }) => !['done', 'running'].includes(entry.status));
  const failedEntry = runtimeSteps[failedStepId] || {};
  const failedDef = currentPlanSteps.find((step) => step.id === failedStepId) || {};
  const checks = (failedEntry.verification?.checks || [])
    .filter((check) => check && check.ok === false)
    .slice(0, 4)
    .map((check) => `命令 ${compact(check.command, 160)} (exit=${check.exitCode}): ${String(check.outputTail || '').slice(-600)}`);
  const forbidden = goal?.constraints?.forbiddenPaths || [];
  const notes = (Array.isArray(runRecord?.context) ? runRecord.context : [])
    .slice(-12)
    .map((note) => compact(note?.text, 160))
    .filter(Boolean);

  const lines = [
    `触发原因：${compact(reason, 500) || '运行步骤失败或受阻'}`,
    `禁止修改路径：${forbidden.length ? forbidden.join(', ') : '（无额外指定）'}`,
    '已完成步骤（不要放进输出 steps，可作为 deps）：',
    ...done.map(({ key, entry }) => `- ${entry.id || key}：${compact(entry.title, 100)}；摘要：${compact(entry.summary, 160)}`),
    '运行中步骤（不要放进输出 steps，可作为 deps）：',
    ...running.map(({ key, entry }) => `- ${entry.id || key}：${compact(entry.title, 100)}`),
    `失败/受阻步骤 ${failedStepId || '（未指定）'}：`,
    `- 标题：${compact(failedEntry.title || failedDef.title, 120)}`,
    `- 原方案：${compact(failedDef.spec || failedEntry.spec, 500)}`,
    `- 最近汇报：${compact(failedEntry.lastReport?.summary, 300)}`,
    ...checks.map((line) => `- 验证失败：${line}`),
    '旧未完成步骤（可沿用 id 修复或废弃重排）：',
    ...unfinished.map(({ key, entry }) => `- ${entry.id || key}（${entry.status || 'pending'}）：${compact(entry.title, 100)}，deps=[${(entry.deps || []).join(', ')}]`),
    `近期上下文笔记：${notes.join(' | ') || '（无）'}`,
  ];
  return lines.join('\n').slice(0, 2600);
}

function buildReplanRules({ runRecord, failedStepId = '' }) {
  const failedId = String(failedStepId || '');
  const preserved = Object.values(runRecord?.steps || {})
    .filter((entry) => entry?.status === 'done' || (entry?.status === 'running' && String(entry.id || '') !== failedId))
    .map((entry) => entry.id);
  return [
    '本次是运行失败后的重规划，优先级高于默认条数与 id 命名规则：',
    '1. 输出 JSON 的 steps 只包含 1–8 个需要新执行或替换的剩余步骤；绝对不要包含已完成（done）或仍需保留的运行中（running）步骤本身。失败/受阻的原步骤如果已被排除，可以沿用其 id 重新给出修复步骤。',
    `2. 已完成/需保留运行中步骤 id（${preserved.join(', ') || '无'}）可以写进 deps 作为前置条件，但不得出现在 steps 数组里。`,
    '3. 新步骤 id 用 r1、r2…，或沿用待修复的原未完成步骤 id（不可与已完成/运行中 id 冲突）。deps 只能引用本次输出其他步骤 id，或补充上下文列出的已完成/运行中步骤 id。',
    '4. 针对失败根因调整方案（更换实现策略、补充测试、缩小或拆分修改范围），不要原样重复已失败的做法。保持 scope.paths 为工程内相对路径且避开禁改路径，验收命令安全只读。',
    '5. 可重新调整后续未完成步骤的顺序与依赖；若 openQuestions 有内容，请简述本次重规划策略。',
  ].join('\n').slice(0, 1200);
}

export async function runReplan({
  goal,
  runRecord,
  currentPlanSteps = [],
  failedStepId = '',
  reason = '',
  verifyCommands = [],
  provider,
  timeoutMs = 180000,
  maxRetries = 1,
  model = '',
  env = process.env,
  configDir,
  signal,
  llmRunner = null,
  runExternal,
} = {}) {
  const extraContext = buildReplanContext({ goal, runRecord, currentPlanSteps, failedStepId, reason });
  const extraRules = buildReplanRules({ runRecord, failedStepId });

  const validatePlanFn = (normalized, ctx = {}) => {
    try {
      if (!Array.isArray(normalized?.steps) || normalized.steps.length === 0) {
        return { ok: false, errors: [{ code: 'REPLAN_INVALID', message: '重规划未给出任何剩余执行步骤' }], warnings: [] };
      }
      const oldIds = new Set(Object.keys(runRecord?.steps || {}));
      const proposedIds = new Set(normalized.steps.map((step) => step.id));
      const unknownErrors = [];
      for (const step of normalized.steps) {
        for (const dep of step.deps) {
          if (dep === step.id || proposedIds.has(dep) || oldIds.has(dep)) continue;
          unknownErrors.push({ code: 'REPLAN_INVALID', stepId: step.id, message: `步骤 ${step.id} 依赖不存在的步骤：${dep}` });
        }
      }
      if (unknownErrors.length) return { ok: false, errors: unknownErrors, warnings: [] };
      // Intra-plan validation only sees deps among proposed steps; external deps (done/running/old steps)
      // are validated and folded by mergeReplanIntoRun below, then restored onto the final steps.
      const originalDeps = new Map(normalized.steps.map((step) => [step.id, step.deps]));
      const filteredSteps = normalized.steps.map((step) => {
        return { ...step, deps: step.deps.filter((dep) => dep === step.id || proposedIds.has(dep)) };
      });
      const intra = validatePlan(
        { ...normalized, steps: filteredSteps },
        { budgetUsd: ctx.budgetUsd, forbiddenPaths: ctx.forbiddenPaths, autoSerialize: true },
      );
      if (!intra.ok) return { ok: false, errors: intra.errors, warnings: intra.warnings || [] };

      const merged = mergeReplanIntoRun({
        runRecord,
        currentPlanSteps,
        proposedSteps: intra.plan.steps.map((step) => {
          const base = originalDeps.get(step.id) || [];
          const added = step.deps.filter((dep) => !base.includes(dep));
          return { ...step, deps: [...base, ...added] };
        }),
        failedStepId,
      });
      const preservedCount = merged.preservedDoneIds.length + merged.preservedRunningIds.length;
      if (merged.nextPlanSteps.length <= preservedCount) {
        return { ok: false, errors: [{ code: 'REPLAN_INVALID', message: '重规划未给出任何剩余执行步骤' }], warnings: intra.warnings || [] };
      }
      return {
        ok: true,
        plan: { ...intra.plan, steps: merged.nextPlanSteps },
        errors: [],
        warnings: intra.warnings || [],
        estimateUsd: intra.estimateUsd || 0,
      };
    } catch (error) {
      return { ok: false, errors: [{ code: 'REPLAN_INVALID', message: String(error?.message || error) }], warnings: [] };
    }
  };

  const runner = llmRunner || ((opts) => runLlmPlan(opts));
  const result = await runner({
    goal,
    verifyCommands,
    provider,
    timeoutMs,
    maxRetries,
    model,
    env,
    configDir,
    signal,
    runExternal,
    extraContext,
    extraRules,
    validatePlanFn,
  });

  const merged = mergeReplanIntoRun({
    runRecord,
    currentPlanSteps,
    proposedSteps: result.plan.steps,
    failedStepId,
  });
  const mergedPreserved = new Set([...merged.preservedDoneIds, ...merged.preservedRunningIds]);
  const resultIds = new Set(result.plan.steps.map((step) => step.id));
  const steps = merged.nextPlanSteps.filter((step) => resultIds.has(step.id) && !mergedPreserved.has(step.id));
  const strategy = (result.plan.openQuestions || []).slice(0, 2).map((item) => compact(item, 160)).filter(Boolean).join('；');
  const titles = steps.slice(0, 4).map((step) => step.title).join('、');
  const summary = `重规划生成 ${steps.length} 个剩余执行步骤（${titles}${steps.length > 4 ? ' 等' : ''}）${strategy ? `；策略说明：${strategy}` : ''}`;

  return {
    steps,
    summary,
    provider: result.provider,
    durationMs: result.durationMs,
    attempts: result.attempts,
    warnings: result.warnings || [],
  };
}
