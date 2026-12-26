import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createJsonStore } from '../store/json-store.js';
import { createProtocolError } from '../protocol.js';
import { normalizePlan, topologicalOrder } from './plan-schema.js';
import { validatePlan } from './plan-validator.js';
import { buildTemplatePlan } from './planner.js';
import { createTaskBoardBridge } from './task-board-bridge.js';
import { runReplan, mergeReplanIntoRun } from './replanner.js';
import { buildStepPrompt as buildPrompt } from './prompt.js';
import { resolveFailedStepId, resetTaskToTodo, markTaskDone, prepareReplanTasks, buildReplanEffect } from './replan-tasks.js';
import { buildPlannerRepoContext } from '../capabilities/repo-map.js';
import { runVerification, suggestVerifyCommands } from '../capabilities/verify.js';
import { integrateRun } from './integration.js';

const DEFAULT_POLICY = {
  maxParallel: 2,
  maxAttempts: 3,
  autoVerify: true,
  send: true,
  autoReplan: 'off',
  maxReplans: 2,
};

const AUTO_REPLAN_MODES = new Set(['off', 'propose', 'auto']);

function normalizePolicy(input, base = DEFAULT_POLICY) {
  const merged = { ...base, ...(input && typeof input === 'object' ? input : {}) };
  merged.maxParallel = Math.max(1, Math.min(6, Number(merged.maxParallel) || base.maxParallel || 2));
  merged.maxAttempts = Math.max(1, Math.min(10, Number(merged.maxAttempts) || base.maxAttempts || 3));
  const fallbackMode = AUTO_REPLAN_MODES.has(base.autoReplan) ? base.autoReplan : 'off';
  merged.autoReplan = AUTO_REPLAN_MODES.has(merged.autoReplan) ? merged.autoReplan : fallbackMode;
  const replans = Number(merged.maxReplans);
  merged.maxReplans = Number.isFinite(replans) ? Math.max(0, Math.min(5, Math.trunc(replans))) : 2;
  return merged;
}

const DECISION_DEFAULT_OPTIONS = [
  { id: 'retry', label: '重试该步骤', effect: 'retry' },
  { id: 'skip', label: '跳过（视为完成）', effect: 'skip' },
  { id: 'cancel', label: '终止本次运行', effect: 'cancel' },
];

function iso(now) {
  return new Date(now()).toISOString();
}

function compactText(value, max = 600) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function createOrchestrator({ configDir, manager = null, env = process.env, run, githubRun = run, taskBoard, verifyRunner, llmPlanner = null, replanRunner = null, now = () => Date.now(), logger = console } = {}) {
  const bridge = taskBoard || createTaskBoardBridge({ configDir, manager, env, run });
  const verify = verifyRunner || runVerification;
  const runLlmPlanner = llmPlanner || (async (goal, opts) => (await import('./llm-planner.js')).runLlmPlan({ goal, ...opts }));
  const store = createJsonStore({
    file: path.join(configDir, 'autonomy', 'state.json'),
    version: 1,
    defaults: () => ({ goals: [], runs: [], decisions: [] }),
    validate(data) {
      return {
        goals: Array.isArray(data?.goals) ? data.goals.filter((g) => g && g.id) : [],
        runs: Array.isArray(data?.runs) ? data.runs.filter((r) => r && r.id) : [],
        decisions: Array.isArray(data?.decisions) ? data.decisions.filter((d) => d && d.id) : [],
      };
    },
  });

  let mutex = Promise.resolve();
  function withLock(task) {
    const next = mutex.then(task, task);
    mutex = next.then(() => {}, () => {});
    return next;
  }

  const runLocks = new Map();
  const runContext = new AsyncLocalStorage();
  function serializeRun(runId, task) {
    const active = runContext.getStore();
    if (active?.has(runId)) return Promise.resolve().then(task);
    const prev = runLocks.get(runId) || Promise.resolve();
    const execute = () => runContext.run(new Set([...(active || []), runId]), task);
    const next = prev.then(execute, execute);
    const queued = next.catch(() => {});
    runLocks.set(runId, queued);
    return next.finally(() => {
      if (runLocks.get(runId) === queued) runLocks.delete(runId);
    });
  }

  const goalStartLocks = new Map();
  function serializeGoalStart(goalId, task) {
    const prev = goalStartLocks.get(goalId) || Promise.resolve();
    const next = prev.then(task, task);
    const queued = next.catch(() => {});
    goalStartLocks.set(goalId, queued);
    return next.finally(() => {
      if (goalStartLocks.get(goalId) === queued) goalStartLocks.delete(goalId);
    });
  }

  function findGoal(data, goalId) {
    const goal = data.goals.find((item) => item.id === goalId);
    if (!goal) throw createProtocolError('GOAL_NOT_FOUND', `目标不存在：${goalId}`);
    return goal;
  }

  function findRun(data, runId) {
    const runRecord = data.runs.find((item) => item.id === runId);
    if (!runRecord) throw createProtocolError('RUN_NOT_FOUND', `运行实例不存在：${runId}`);
    return runRecord;
  }

  function pushEvent(runRecord, type, text) {
    runRecord.events = [...(runRecord.events || []), { at: iso(now), type, text: compactText(text) }].slice(-400);
    runRecord.updatedAt = iso(now);
  }

  function makeDecision({ runId, stepId = '', kind = 'escalation', title, detail = '', options = DECISION_DEFAULT_OPTIONS, recommended = options[0]?.id || '', source = 'system', payload = null }) {
    return {
      id: newId('dec'), runId, stepId, kind, title: compactText(title, 300), detail: compactText(detail, 2000),
      options: options.map((option) => ({ id: String(option.id), label: String(option.label || option.id), effect: option.effect || 'retry' })),
      recommended, status: 'open', source, createdAt: iso(now),
      ...(payload ? { payload } : {}),
    };
  }

  async function applyToStore(mutator) {
    return withLock(() => store.update((current) => {
      mutator(current);
      current.updatedAt = iso(now);
      return current;
    }));
  }

  function currentPlan(goal) {
    return goal.plans?.find((item) => item.revision === goal.planRevision) || null;
  }

  async function createGoal(input = {}) {
    const title = compactText(input.title, 200);
    if (!title) throw createProtocolError('INVALID_ARGUMENTS', '目标标题不能为空');
    const projectPath = path.resolve(String(input.projectPath || ''));
    if (!path.isAbsolute(String(input.projectPath || '')) || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
      throw createProtocolError('INVALID_ARGUMENTS', `目标工程目录无效：${input.projectPath || ''}`);
    }
    const constraints = {
      budgetUsd: Math.max(0, Number(input.constraints?.budgetUsd) || 0),
      forbiddenPaths: Array.isArray(input.constraints?.forbiddenPaths) ? input.constraints.forbiddenPaths.map((p) => String(p)) : [],
      protectedBranches: Array.isArray(input.constraints?.protectedBranches) ? input.constraints.protectedBranches.map((p) => String(p)).filter(Boolean) : [],
    };
    const policy = normalizePolicy(input.policy, DEFAULT_POLICY);
    policy.riskTier = ['L0', 'L1', 'L2', 'L3'].includes(input.policy?.riskTier) ? input.policy.riskTier : 'L1';
    if (policy.riskTier === 'L3') {
      const integration = policy.integration && typeof policy.integration === 'object' ? policy.integration : null;
      const branch = String(integration?.branch || '').trim();
      const base = String(integration?.base || 'main').trim() || 'main';
      if (!integration || !branch) throw createProtocolError('INVALID_ARGUMENTS', 'L3 目标需要显式填写集成分支');
      if (!/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,100}$/.test(branch)) throw createProtocolError('INVALID_ARGUMENTS', `集成分支名不合法：${branch}`);
      if (branch === base) throw createProtocolError('INVALID_ARGUMENTS', '集成分支不能与基线分支相同');
      const protectedNames = new Set(['main', 'master', 'develop', 'release', ...constraints.protectedBranches]);
      if (protectedNames.has(branch.toLowerCase())) throw createProtocolError('PROTECTED_BRANCH', `集成分支 ${branch} 属于保护分支`, 403);
      policy.integration = { ...integration, branch, base, openPr: integration.openPr === true };
    }
    const goal = {
      id: newId('goal'), title, brief: String(input.brief || input.description || '').slice(0, 4000),
      projectPath, constraints, policy,
      steps: Array.isArray(input.steps) ? input.steps : null,
      status: 'draft', planRevision: 0, approvedRevision: 0, plans: [], taskIds: {}, activeRunId: '',
      createdAt: iso(now), updatedAt: iso(now),
    };
    await applyToStore((data) => {
      data.goals.push(goal);
      data.goals = data.goals.slice(-100);
    });
    return goal;
  }

  async function planGoal(goalId, input = {}) {
    const data = await store.read();
    const goal = findGoal(data, goalId);
    if (['running', 'completed'].includes(goal.status)) {
      throw createProtocolError('RUN_CONFLICT', `目标当前状态为 ${goal.status}，请通过 steer/重新创建目标调整`);
    }
    const verifyCommands = await suggestVerifyCommands(goal.projectPath);
    const wantLlm = input.planner === 'llm' || input.useLlm === true;
    let rawPlan = input.plan || (Array.isArray(input.steps) ? { steps: input.steps, openQuestions: input.openQuestions } : null);
    if (!rawPlan && goal.steps && !wantLlm) rawPlan = buildTemplatePlan(goal, { verifyCommands });
    let plannerLabel = input.planner || 'template';
    let llmMeta = null;
    let llmError = '';
    if (wantLlm && !(input.plan || Array.isArray(input.steps))) {
      try {
        const repoContext = buildPlannerRepoContext(goal.projectPath, { focusText: `${goal.title} ${goal.brief || ''}`, maxChars: 2400 });
        const llmResult = await runLlmPlanner(goal, {
          verifyCommands, configDir, env, signal: input.signal,
          provider: input.provider, model: input.model,
          timeoutMs: input.timeoutMs, maxRetries: input.maxRetries,
          autoSerialize: input.autoSerialize !== false,
          onProgress: input.onProgress,
          extraContext: repoContext,
        });
        rawPlan = llmResult.plan;
        plannerLabel = llmResult.planner || `llm:${llmResult.provider || 'model'}`;
        llmMeta = {
          provider: llmResult.provider || '', model: llmResult.model || '',
          durationMs: llmResult.durationMs || 0, attempts: llmResult.attempts || 1,
        };
      } catch (error) {
        if (input.fallbackToTemplate !== true) {
          if (error?.code && error?.status) throw error;
          throw createProtocolError('LLM_PLAN_FAILED', error?.message || 'LLM 规划失败', 502);
        }
        llmError = compactText(error?.message || String(error), 300);
        plannerLabel = 'template-fallback';
      }
    }
    if (!rawPlan) rawPlan = buildTemplatePlan(goal, { verifyCommands });
    const plan = normalizePlan(rawPlan);
    const validation = validatePlan(plan, {
      budgetUsd: goal.constraints.budgetUsd,
      forbiddenPaths: goal.constraints.forbiddenPaths,
      autoSerialize: input.autoSerialize !== false,
    });
    if (!validation.ok) {
      await applyToStore((current) => {
        const target = findGoal(current, goalId);
        target.lastValidation = { errors: validation.errors, warnings: validation.warnings, checkedAt: iso(now) };
      });
      throw createProtocolError('PLAN_INVALID', `计划校验失败：${validation.errors[0]?.message || '未知原因'}`, 422, validation);
    }
    let savedGoal;
    await applyToStore((current) => {
      const target = findGoal(current, goalId);
      const revision = (target.planRevision || 0) + 1;
      const entry = {
        revision, createdAt: iso(now), planner: plannerLabel,
        steps: validation.plan.steps, openQuestions: validation.plan.openQuestions || [],
        validation: { warnings: validation.warnings, estimateUsd: validation.estimateUsd || 0 },
        ...(llmMeta ? { llm: llmMeta } : {}),
        ...(llmError ? { llmFallbackReason: llmError } : {}),
      };
      target.plans = [...(target.plans || []), entry].slice(-10);
      target.planRevision = revision;
      target.status = 'planned';
      target.taskIds = {};
      target.lastValidation = null;
      savedGoal = target;
    });
    return { goal: savedGoal, plan: validation.plan, validation: { ...validation, plan: undefined } };
  }

  async function ensureTaskWorktree(goal, step, taskId) {
    if (step.isolation !== 'worktree') return;
    const board = await bridge('GET', '/api/tasks');
    const task = board.tasks.find((item) => item.id === taskId);
    if (!task) throw createProtocolError('TASK_NOT_FOUND', `工作区任务不存在：${taskId}`, 409);
    if (task.worktreePath) return;
    await bridge('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      revision: board.revision,
      allocateWorktree: { branch: step.branch || task.branch || `agentsplit/${goal.id}/${step.id}`, base: 'HEAD' },
    });
  }

  async function ensureTasks(goal, plan) {
    const order = topologicalOrder(plan.steps);
    const taskIds = { ...(goal.taskIds || {}) };
    for (const stepId of order) {
      if (taskIds[stepId]) continue;
      const step = plan.steps.find((item) => item.id === stepId);
      const priority = step.risk === 'high' ? 'high' : 'normal';
      const body = {
        title: step.title.slice(0, 300),
        description: step.prompt.slice(0, 4000),
        projectPath: goal.projectPath,
        priority,
        acceptance: (step.acceptance.commands.join(' && ') || (step.acceptance.manualGate ? '人工确认' : '')).slice(0, 3900),
        dependencies: step.deps.map((dep) => taskIds[dep]).filter(Boolean),
      };
      if (step.isolation === 'worktree') body.branch = step.branch || `agentsplit/${goal.id}/${step.id}`;
      let taskId = taskIds[stepId];
      if (!taskId) {
        const result = await bridge('POST', '/api/tasks', body);
        taskId = result.task.id;
        taskIds[stepId] = taskId;
        await applyToStore((current) => {
          const target = findGoal(current, goal.id);
          target.taskIds = { ...(target.taskIds || {}), [stepId]: taskId };
        });
      }
      await ensureTaskWorktree(goal, step, taskId);
    }
    return taskIds;
  }

  async function approvePlan(goalId, options = {}) {
    const data = await store.read();
    const goal = findGoal(data, goalId);
    if (!['planned', 'approved'].includes(goal.status)) {
      throw createProtocolError('RUN_CONFLICT', `目标状态 ${goal.status} 不能批准计划，请先生成计划`);
    }
    const plan = currentPlan(goal);
    if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '目标还没有可批准的计划');
    if (Array.isArray(goal.lastValidation?.errors) && goal.lastValidation.checkedAt > plan.createdAt) {
      // Last validation belongs to a rejected newer attempt; current plan was already validated.
    }
    const taskIds = await ensureTasks(goal, plan);
    await applyToStore((current) => {
      const target = findGoal(current, goalId);
      target.approvedRevision = target.planRevision;
      target.status = 'approved';
      if (options.policy && typeof options.policy === 'object') {
        target.policy = normalizePolicy(options.policy, target.policy);
      }
      target.updatedAt = iso(now);
    });
    const updated = findGoal(await store.read(), goalId);
    return { goal: updated, taskIds };
  }

  async function startRunUnlocked(goalId, options = {}) {
    let data = await store.read();
    let goal = findGoal(data, goalId);
    if (goal.activeRunId) {
      const existing = data.runs.find((item) => item.id === goal.activeRunId);
      if (existing && ['running', 'paused'].includes(existing.status)) return getRun(existing.id);
    }
    if (goal.status !== 'approved') {
      if (options.autoApprove && goal.status === 'planned') {
        await approvePlan(goalId);
        data = await store.read();
        goal = findGoal(data, goalId);
      } else {
        throw createProtocolError('PLAN_NOT_APPROVED', `目标状态 ${goal.status} 尚未批准计划`);
      }
    }
    const plan = currentPlan(goal);
    if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '目标缺少已批准的计划');
    const steps = {};
    for (const step of plan.steps) {
      steps[step.id] = {
        id: step.id, title: step.title, taskId: goal.taskIds[step.id] || '', status: 'pending',
        attempts: 0, deps: step.deps, verification: null, lastReport: null, summary: '',
      };
    }
    const runRecord = {
      id: newId('run'), goalId, projectPath: goal.projectPath, title: goal.title,
      planRevision: goal.planRevision, status: 'running',
      policy: normalizePolicy({ ...goal.policy, ...(options.policy || {}) }, DEFAULT_POLICY),
      steps, events: [], context: [], replans: 0,
      createdAt: iso(now), updatedAt: iso(now),
    };
    pushEvent(runRecord, 'run-started', `运行已启动（计划版本 v${runRecord.planRevision}）`);
    await applyToStore((current) => {
      current.runs.push(runRecord);
      current.runs = current.runs.slice(-100);
      const target = findGoal(current, goalId);
      target.activeRunId = runRecord.id;
      target.status = 'running';
      target.updatedAt = iso(now);
    });
    await reconcileRun(runRecord.id);
    return getRun(runRecord.id);
  }

  async function startRun(goalId, options = {}) {
    return serializeGoalStart(goalId, () => startRunUnlocked(goalId, options));
  }

  async function computeReplan(runId, { failedStepId = '', reason = '', provider, model, timeoutMs, maxRetries, signal } = {}) {
    const data = await store.read();
    const runRecord = findRun(data, runId);
    const goal = findGoal(data, runRecord.goalId);
    const plan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
    if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '运行缺少对应计划，无法重规划');
    const verifyCommands = await suggestVerifyCommands(goal.projectPath).catch(() => []);
    const args = { goal, runRecord, currentPlanSteps: plan.steps, failedStepId, reason, verifyCommands, provider, model, timeoutMs, maxRetries, env, configDir, signal };
    const result = replanRunner
      ? await replanRunner(args)
      : await runReplan({ ...args, llmRunner: (opts) => runLlmPlanner(opts.goal, opts) });
    if (!result || !Array.isArray(result.steps) || !result.steps.length) {
      throw createProtocolError('LLM_PLAN_FAILED', '重规划未返回任何剩余执行步骤', 502);
    }
    const merged = mergeReplanIntoRun({ runRecord, currentPlanSteps: plan.steps, proposedSteps: result.steps });
    return { result, merged, plan, goal, runRecord };
  }

  function applyEffects(runId, effects) {
    return applyToStore((data) => {
      const runRecord = data.runs.find((item) => item.id === runId);
      if (!runRecord) return;
      for (const effect of effects) {
        if (effect.kind === 'step') {
          const step = runRecord.steps[effect.stepId];
          if (!step) continue;
          Object.assign(step, effect.patch);
        } else if (effect.kind === 'run') {
          Object.assign(runRecord, effect.patch);
        } else if (effect.kind === 'goal' && effect.goalId) {
          const goal = data.goals.find((item) => item.id === effect.goalId);
          if (goal) Object.assign(goal, effect.patch);
        } else if (effect.kind === 'decision') {
          data.decisions.push(effect.decision);
          data.decisions = data.decisions.slice(-500);
        } else if (effect.kind === 'event') {
          pushEvent(runRecord, effect.type || 'info', effect.text);
        } else if (effect.kind === 'context') {
          runRecord.context = [...(runRecord.context || []), { text: compactText(effect.text, 800), at: iso(now) }].slice(-40);
        } else if (effect.kind === 'decision-close') {
          for (const item of data.decisions) {
            if (item.runId === runRecord.id && item.status === 'open' && (!effect.decisionKind || item.kind === effect.decisionKind)) item.status = 'superseded';
          }
        } else if (effect.kind === 'replan') {
          const goal = data.goals.find((item) => item.id === runRecord.goalId);
          const plan = (goal?.plans || []).find((item) => item.revision === runRecord.planRevision);
          if (plan) plan.steps = effect.planSteps;
          runRecord.steps = effect.steps;
          runRecord.replans = (runRecord.replans || 0) + 1;
          runRecord.status = 'running';
          if (goal) goal.taskIds = { ...(effect.taskIds || {}) };
          if (effect.humanNote) {
            for (const step of Object.values(runRecord.steps)) {
              if (step.status === 'pending' && !step.humanNote) step.humanNote = effect.humanNote;
            }
          }
          runRecord.context = [...(runRecord.context || []), { text: `重规划 #${runRecord.replans}：${effect.summary}`.slice(0, 600), at: iso(now) }].slice(-40);
          pushEvent(runRecord, 'replanned', `重规划 #${runRecord.replans}（${effect.mode === 'auto' ? '自动应用' : '人工批准'}）：${effect.summary}`);
        }
      }
    });
  }

  async function verifyStep(runRecord, goal, stepDef, stepState) {
    const commands = stepDef?.acceptance.commands || [];
    if (!commands.length) {
      if (stepDef?.acceptance.manualGate) {
        const decision = makeDecision({
          runId: runRecord.id, stepId: stepState.id, kind: 'escalation',
          title: `步骤「${stepState.title}」需要人工验收`,
          detail: '该步骤未配置机器验收命令，请确认结果或选择跳过。',
          options: [{ id: 'skip', label: '验收通过', effect: 'skip' }, { id: 'retry', label: '退回重做', effect: 'retry' }, { id: 'cancel', label: '终止运行', effect: 'cancel' }],
        });
        return {
          passed: false,
          effects: [
            { kind: 'decision', decision },
            { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } },
          ],
        };
      }
      return { passed: true, effects: [{ kind: 'step', stepId: stepState.id, patch: { status: 'done', verification: { ok: true, mode: 'no-commands', at: iso(now) } } }] };
    }
    const cwd = goal.projectPath;
    const result = await verify({ cwd, commands, timeoutMs: stepDef.verifyTimeoutMs || 120000, env });
    return { passed: result.ok, result };
  }

  async function handleStepFailure(runRecord, stepDef, stepState, reason) {
    const effects = [{ kind: 'event', type: 'step-failed', text: `步骤「${stepState.title}」未通过：${compactText(reason, 200)}` }];
    if (stepState.attempts < runRecord.policy.maxAttempts && stepState.taskId) {
      try {
        await resetTaskToTodo(bridge, stepState.taskId);
        effects.push({ kind: 'step', stepId: stepState.id, patch: { status: 'pending' } });
        return { retrying: true, effects };
      } catch (err) {
        effects.push({ kind: 'event', type: 'retry-failed', text: `重置任务失败：${err.message}` });
      }
    }
    const policy = normalizePolicy(runRecord.policy, DEFAULT_POLICY);
    const replanIndex = (runRecord.replans || 0) + 1;
    if (policy.autoReplan !== 'off' && replanIndex <= policy.maxReplans) {
      try {
        const computed = await computeReplan(runRecord.id, {
          failedStepId: stepState.id,
          reason: `步骤「${stepState.title}」连续失败：${compactText(reason, 300)}`,
        });
        const meta = { summary: computed.result.summary, failedStepId: stepState.id, reason: compactText(reason, 300), provider: computed.result.provider || '', mode: policy.autoReplan };
        if (policy.autoReplan === 'auto') {
          return {
            retrying: false,
            effects: [{ kind: 'decision-close' }],
            autoReplan: { proposedSteps: computed.result.steps, meta },
          };
        }
        const decision = makeDecision({
          runId: runRecord.id, stepId: stepState.id, kind: 'plan_replan',
          title: `AI 重规划建议：${computed.result.summary}`,
          detail: `触发原因：${compactText(reason, 600)}`,
          options: [
            { id: 'apply_replan', label: '应用新计划并继续', effect: 'apply_replan' },
            { id: 'retry', label: '不采用，重试原步骤', effect: 'retry' },
            { id: 'skip', label: '跳过该步骤（视为完成）', effect: 'skip' },
            { id: 'cancel', label: '终止本次运行', effect: 'cancel' },
          ],
          recommended: 'apply_replan',
          payload: { failedStepId: stepState.id, replanIndex, reason: compactText(reason, 300), summary: computed.result.summary, provider: computed.result.provider || '', steps: computed.result.steps },
        });
        effects.push(
          { kind: 'decision-close' },
          { kind: 'decision', decision },
          { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } },
          { kind: 'run', patch: { status: 'blocked' } },
          { kind: 'event', type: 'replan-proposed', text: `重规划建议 #${replanIndex}：${computed.result.summary}` },
        );
        return { retrying: false, effects };
      } catch (err) {
        effects.push({ kind: 'event', type: 'replan-failed', text: `自动重规划失败，转为人工升级：${compactText(err?.message || err, 200)}` });
      }
    }
    const decision = makeDecision({
      runId: runRecord.id, stepId: stepState.id, kind: 'escalation',
      title: `步骤「${stepState.title}」尝试 ${stepState.attempts} 次仍未通过`,
      detail: compactText(reason, 1500),
    });
    effects.push({ kind: 'decision', decision }, { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } });
    return { retrying: false, effects };
  }

  const reconcilingRuns = new Map();
  const integrationInFlight = new Set();

  async function applyAutoReplan(runId, autoReplan) {
    return serializeRun(runId, async () => {
      const data = await store.read();
      const fresh = findRun(data, runId);
      if (['completed', 'cancelled'].includes(fresh.status)) return false;
      const goal = findGoal(data, fresh.goalId);
      const plan = (goal.plans || []).find((item) => item.revision === fresh.planRevision) || currentPlan(goal);
      if (!plan) return false;
      const merged = mergeReplanIntoRun({ runRecord: fresh, currentPlanSteps: plan.steps, proposedSteps: autoReplan.proposedSteps });
      const prepared = await prepareReplanTasks({ bridge, goal, runRecord: fresh, merged, ensureTaskWorktree });
      await applyEffects(runId, [
        { kind: 'decision-close' },
        buildReplanEffect({ merged, prepared, meta: autoReplan.meta }),
      ]);
      return true;
    });
  }

  async function collectStepWork(runId) {
    return serializeRun(runId, async () => {
      const data = await store.read();
      const runRecord = findRun(data, runId);
      if (runRecord.status !== 'running') return { stopped: true, jobs: [] };
      const goal = findGoal(data, runRecord.goalId);
      const plan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
      const planSteps = new Map((plan?.steps || []).map((step) => [step.id, step]));
      const board = await bridge('GET', '/api/tasks');
      const tasksById = new Map(board.tasks.map((task) => [task.id, task]));
      const jobs = [];
      for (const stepState of Object.values(runRecord.steps)) {
        if (stepState.status !== 'running') continue;
        const task = stepState.taskId ? tasksById.get(stepState.taskId) : null;
        if (task && task.status !== 'done') continue;
        jobs.push({
          kind: task ? 'verify' : 'missing',
          stepId: stepState.id,
          planRevision: runRecord.planRevision,
          runSnapshot: structuredClone(runRecord),
          goalSnapshot: structuredClone(goal),
          stepDef: planSteps.get(stepState.id) ? structuredClone(planSteps.get(stepState.id)) : null,
          stepState: structuredClone(stepState),
        });
      }
      return { stopped: false, jobs };
    });
  }

  async function runStepWork(job) {
    if (job.kind === 'missing') {
      const failure = await handleStepFailure(job.runSnapshot, job.stepDef, job.stepState, '关联任务已被删除');
      return { kind: 'failure', failure };
    }
    const verification = await verifyStep(job.runSnapshot, job.goalSnapshot, job.stepDef, job.stepState);
    if (verification.passed) return { kind: 'passed', verification };
    if (verification.effects) return { kind: 'effects', effects: verification.effects };
    const reason = verification.result?.checks?.map((c) => `${c.command}(exit=${c.exitCode})`).join('; ') || '验证失败';
    const failure = await handleStepFailure(job.runSnapshot, job.stepDef, job.stepState, reason);
    return { kind: 'failure', failure };
  }

  async function applyStepOutcome(runId, job, outcome) {
    return serializeRun(runId, async () => {
      const data = await store.read();
      const runRecord = findRun(data, runId);
      if (runRecord.status !== 'running' || runRecord.planRevision !== job.planRevision) return { applied: false, replanned: false };
      const step = runRecord.steps[job.stepId];
      if (!step || step.status !== 'running') return { applied: false, replanned: false };
      if (outcome.kind === 'passed') {
        await applyEffects(runId, [
          {
            kind: 'step', stepId: job.stepId,
            patch: {
              status: 'done', verification: outcome.verification.result || { ok: true },
              summary: outcome.verification.result ? `验证通过（${outcome.verification.result.checks.length} 项命令）` : '人工/无命令验收',
            },
          },
          { kind: 'event', type: 'step-done', text: `步骤「${job.stepState.title}」验收通过` },
        ]);
        return { applied: true, replanned: false };
      }
      if (outcome.kind === 'effects') {
        await applyEffects(runId, outcome.effects);
        return { applied: true, replanned: false };
      }
      await applyEffects(runId, outcome.failure.effects || []);
      if (outcome.failure.autoReplan) {
        const replanned = await applyAutoReplan(runId, outcome.failure.autoReplan);
        return { applied: true, replanned };
      }
      return { applied: true, replanned: false };
    });
  }

  async function reconcileDispatch(runId) {
    await serializeRun(runId, async () => {
      const data = await store.read();
      const runRecord = findRun(data, runId);
      if (runRecord.status !== 'running') return;
      const goal = findGoal(data, runRecord.goalId);
      const freshPlan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
      const planSteps = new Map((freshPlan?.steps || []).map((step) => [step.id, step]));
      const runningCount = Object.values(runRecord.steps).filter((s) => s.status === 'running').length;
      const capacity = Math.max(0, Math.min(6, Number(runRecord.policy.maxParallel) || 2) - runningCount);
      const ready = Object.values(runRecord.steps)
        .filter((s) => s.status === 'pending' && s.deps.every((dep) => runRecord.steps[dep]?.status === 'done'))
        .slice(0, Math.min(capacity, 6));
      if (!ready.length) return;
      try {
        const freshBoard = await bridge('GET', '/api/tasks');
        let boardRevision = freshBoard.revision;
        const items = ready.map((s) => {
          const stepDef = planSteps.get(s.id);
          return { id: s.taskId, prompt: buildPrompt(goal, stepDef || { title: s.title, spec: '', scope: {}, acceptance: { commands: [] } }, runId, runRecord) };
        }).filter((item) => item.id);
        if (!items.length) return;
        const preview = await bridge('POST', '/api/tasks/dispatch', { action: 'preview', revision: boardRevision, items });
        boardRevision = preview.revision;
        const planById = new Map(preview.plan.map((p) => [p.id, p]));
        const sendItems = items.filter((item) => planById.has(item.id)).map((item) => ({ ...planById.get(item.id), prompt: item.prompt }));
        if (!sendItems.length) return;
        const result = await bridge('POST', '/api/tasks/dispatch', { action: 'send', revision: preview.revision, items: sendItems });
        boardRevision = result.revision || boardRevision;
        const dispatched = new Set(Array.isArray(result.sent)
          ? result.sent
          : result.deliveries && typeof result.deliveries === 'object'
            ? Object.entries(result.deliveries).filter(([, delivery]) => delivery === 'written').map(([id]) => id)
            : sendItems.map((item) => item.id));
        const effects = [];
        for (const s of ready) {
          if (!dispatched.has(s.taskId)) continue;
          effects.push({ kind: 'step', stepId: s.id, patch: { status: 'running', attempts: s.attempts + 1, dispatchedAt: iso(now) } });
        }
        if (effects.length) effects.push({ kind: 'event', type: 'dispatch', text: `已派发 ${effects.length} 个步骤` });
        const failed = sendItems.filter((item) => !dispatched.has(item.id));
        if (failed.length) effects.push({ kind: 'event', type: 'dispatch-deferred', text: `${failed.length} 个任务未确认写入，保留为待办并等待重派` });
        if (effects.length) await applyEffects(runId, effects);
      } catch (err) {
        const effects = [{ kind: 'event', type: 'dispatch-deferred', text: `暂不派发：${compactText(err.message, 200)}` }];
        if (err.code === 'BUDGET_EXCEEDED') {
          const decision = makeDecision({
            runId, kind: 'budget_override',
            title: '工程预算已达上限，运行暂停',
            detail: err.message,
            options: [{ id: 'cancel', label: '终止运行（请调整预算后新建）', effect: 'cancel' }, { id: 'retry', label: '我已调整预算，继续尝试', effect: 'retry' }],
          });
          effects.push({ kind: 'decision', decision }, { kind: 'run', patch: { status: 'blocked' } });
        }
        await applyEffects(runId, effects);
      }
    });
  }

  async function reconcileCompletion(runId) {
    let integrationInput = null;
    await serializeRun(runId, async () => {
      const data = await store.read();
      const runRecord = findRun(data, runId);
      if (!['running', 'blocked'].includes(runRecord.status)) return;
      const statuses = Object.values(runRecord.steps).map((s) => s.status);
      if (!statuses.every((status) => status === 'done')) {
        if (statuses.some((status) => status === 'escalated') && runRecord.status === 'running') {
          await applyEffects(runId, [{ kind: 'run', patch: { status: 'blocked' } }]);
        }
        return;
      }
      if (!runRecord.integration && runRecord.policy?.riskTier === 'L3' && runRecord.policy?.integration?.branch && !integrationInFlight.has(runId)) {
        const goal = findGoal(data, runRecord.goalId);
        const plan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
        const freshBoard = await bridge('GET', '/api/tasks');
        integrationInFlight.add(runId);
        integrationInput = {
          goal: structuredClone(goal), runRecord: structuredClone(runRecord),
          plan: structuredClone(plan), tasks: structuredClone(freshBoard.tasks), title: goal.title,
        };
        return;
      }
      await applyEffects(runId, [
        { kind: 'run', patch: { status: 'completed', endedAt: iso(now) } },
        { kind: 'goal', goalId: runRecord.goalId, patch: { status: 'completed', activeRunId: '', endedAt: iso(now) } },
        { kind: 'event', type: 'run-completed', text: '全部步骤已完成' },
      ]);
    });
    if (!integrationInput) return;
    let integrated = null;
    let integrationError = null;
    try {
      integrated = await integrateRun({ ...integrationInput, env, configDir, run, githubRun, verify });
    } catch (error) {
      integrationError = error;
    }
    try {
      await serializeRun(runId, async () => {
        const data = await store.read();
        const runRecord = findRun(data, runId);
        if (integrated) {
          await applyEffects(runId, [
            { kind: 'run', patch: { integration: integrated, integrationError: null } },
            { kind: 'event', type: 'integrated', text: `L3 已集成到 ${integrated.branch}（${String(integrated.head || '').slice(0, 8)}）` },
          ]);
          if (runRecord.status !== 'cancelled' && !runRecord.endedAt) {
            await applyEffects(runId, [
              { kind: 'run', patch: { status: 'completed', endedAt: iso(now) } },
              { kind: 'goal', goalId: runRecord.goalId, patch: { status: 'completed', activeRunId: '', endedAt: iso(now) } },
              { kind: 'event', type: 'run-completed', text: '全部步骤已完成' },
            ]);
          }
          return;
        }
        const error = integrationError || new Error('L3 集成失败');
        if (runRecord.status === 'cancelled') {
          await applyEffects(runId, [{ kind: 'event', type: 'integration-failed', text: `L3 集成未完成：${compactText(error?.message || error, 240)}` }]);
          return;
        }
        const decision = makeDecision({
          runId, kind: 'integration',
          title: 'L3 自动集成需要人工处理',
          detail: error?.message || '集成失败',
          options: [
            { id: 'retry', label: '重试集成', effect: 'retry' },
            { id: 'cancel', label: '终止并保留手工处理', effect: 'cancel' },
          ],
        });
        await applyEffects(runId, [
          { kind: 'decision', decision },
          { kind: 'run', patch: { status: 'blocked', integrationError: { code: error?.code || 'INTEGRATION_FAILED', message: error?.message || String(error), details: error?.details || null } } },
          { kind: 'event', type: 'integration-failed', text: `L3 集成未完成：${compactText(error?.message || error, 240)}` },
        ]);
      });
    } finally {
      integrationInFlight.delete(runId);
    }
  }

  async function reconcileRunPass(runId) {
    const snapshot = await collectStepWork(runId);
    if (snapshot.stopped) return;
    for (const job of snapshot.jobs) {
      const outcome = await runStepWork(job);
      const applied = await applyStepOutcome(runId, job, outcome);
      if (applied.replanned) break;
      if (!applied.applied) break;
    }
    await reconcileDispatch(runId);
    await reconcileCompletion(runId);
  }

  function reconcileRun(runId) {
    const active = reconcilingRuns.get(runId);
    if (active) {
      active.rerun = true;
      return runContext.getStore()?.has(runId) ? getRun(runId) : active.promise;
    }
    const entry = { rerun: false, promise: null };
    reconcilingRuns.set(runId, entry);
    entry.promise = (async () => {
      try {
        do {
          entry.rerun = false;
          await reconcileRunPass(runId);
        } while (entry.rerun);
        return await getRun(runId);
      } finally {
        if (reconcilingRuns.get(runId) === entry) reconcilingRuns.delete(runId);
      }
    })();
    return entry.promise;
  }

  async function reportStepResult(runId, body = {}) {
    return serializeRun(runId, () => reportStepResultUnlocked(runId, body));
  }

  async function applyFailureOutcome(runId, effects, failure) {
    await applyEffects(runId, [...effects, ...(failure.effects || [])]);
    if (failure.autoReplan) {
      const applied = await applyAutoReplan(runId, failure.autoReplan);
      if (applied) return reconcileRun(runId);
    }
    if (failure.retrying || failure.replanned) return reconcileRun(runId);
    await applyEffects(runId, [{ kind: 'run', patch: { status: 'blocked' } }]);
    return getRun(runId);
  }

  async function reportStepResultUnlocked(runId, body = {}) {
    const data = await store.read();
    const runRecord = findRun(data, runId);
    const step = runRecord.steps[String(body.stepId || '')];
    if (!step) throw createProtocolError('INVALID_ARGUMENTS', `运行 ${runId} 中不存在步骤 ${body.stepId || ''}`);
    if (!['running', 'paused', 'blocked'].includes(runRecord.status) || step.status !== 'running') {
      throw createProtocolError('RUN_CONFLICT', '步骤当前不接受执行回报', 409);
    }
    const status = ['done', 'failed', 'blocked'].includes(body.status) ? body.status : null;
    if (!status) throw createProtocolError('INVALID_ARGUMENTS', 'status 须为 done、failed 或 blocked');
    const summary = compactText(body.summary || '', 1000);
    const effects = [
      { kind: 'step', stepId: step.id, patch: { lastReport: { status, summary, evidence: body.evidence || '', at: iso(now) } } },
      { kind: 'context', text: `步骤「${step.title}」汇报：${summary || status}` },
    ];
    if (status === 'blocked' || (Array.isArray(body.questions) && body.questions.length)) {
      const questions = Array.isArray(body.questions) ? body.questions.map((q) => compactText(q, 300)).filter(Boolean) : [];
      const decision = makeDecision({
        runId, stepId: step.id, kind: 'escalation',
        title: `Agent 在执行「${step.title}」时请求人工判断`,
        detail: [summary, ...questions].filter(Boolean).join('；') || 'Agent 遇到阻塞',
      });
      effects.push({ kind: 'decision', decision }, { kind: 'step', stepId: step.id, patch: { status: 'escalated' } }, { kind: 'run', patch: { status: 'blocked' } });
      await applyEffects(runId, effects);
      return getRun(runId);
    }

    const goal = findGoal(data, runRecord.goalId);
    const plan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
    const stepDef = plan?.steps.find((item) => item.id === step.id);
    if (status === 'done') {
      const verification = await verifyStep(runRecord, goal, stepDef, { ...step, status: 'done' });
      if (verification.passed) {
        effects.push({ kind: 'step', stepId: step.id, patch: { status: 'done', verification: verification.result || { ok: true } } }, { kind: 'event', type: 'step-done', text: `步骤「${step.title}」验收通过` });
        await markTaskDone(bridge, step.taskId);
        await applyEffects(runId, effects);
        return reconcileRun(runId);
      }
      if (verification.effects) {
        await applyEffects(runId, [...effects, ...verification.effects, { kind: 'run', patch: { status: 'blocked' } }]);
        return getRun(runId);
      }
      const failure = await handleStepFailure(runRecord, stepDef, step, summary || '验收命令未通过');
      return applyFailureOutcome(runId, effects, failure);
    }

    const failure = await handleStepFailure(runRecord, stepDef, step, summary || 'Agent 报告失败');
    return applyFailureOutcome(runId, effects, failure);
  }

  async function escalateRun(runId, body = {}) {
    return serializeRun(runId, () => escalateRunUnlocked(runId, body));
  }

  async function escalateRunUnlocked(runId, body = {}) {
    const question = compactText(body.question || body.title, 500);
    if (!question) throw createProtocolError('INVALID_ARGUMENTS', '升级问题不能为空');
    const data = await store.read();
    const runRecord = findRun(data, runId);
    if (['completed', 'cancelled'].includes(runRecord.status)) {
      throw createProtocolError('RUN_CONFLICT', '已结束的运行不能接受新的升级', 409);
    }
    const options = Array.isArray(body.options) && body.options.length ? body.options : DECISION_DEFAULT_OPTIONS;
    const decision = makeDecision({
      runId, stepId: body.stepId || '', kind: body.kind || 'escalation',
      title: question, detail: body.detail || '', options, recommended: body.recommended || '',
    });
    const effects = [{ kind: 'decision', decision }];
    if (decision.stepId && runRecord.steps[decision.stepId]) {
      effects.push({ kind: 'step', stepId: decision.stepId, patch: { status: 'escalated' } });
    }
    effects.push({ kind: 'run', patch: { status: 'blocked' } }, { kind: 'event', type: 'escalation', text: `升级：${question}` });
    await applyEffects(runId, effects);
    return getRun(runId);
  }

  async function answerDecision(decisionId, body = {}) {
    const data = await store.read();
    const decision = data.decisions.find((item) => item.id === decisionId);
    if (!decision) throw createProtocolError('DECISION_NOT_FOUND', `决策不存在：${decisionId}`);
    if (decision.status !== 'open') throw createProtocolError('DECISION_CLOSED', '该决策已被处理');
    return serializeRun(decision.runId, () => answerDecisionUnlocked(decisionId, body));
  }

  async function answerDecisionUnlocked(decisionId, body = {}) {
    const data = await store.read();
    const decision = data.decisions.find((item) => item.id === decisionId);
    if (!decision) throw createProtocolError('DECISION_NOT_FOUND', `决策不存在：${decisionId}`);
    if (decision.status !== 'open') throw createProtocolError('DECISION_CLOSED', '该决策已被处理');
    const run = findRun(data, decision.runId);
    if (['completed', 'cancelled'].includes(run.status)) {
      throw createProtocolError('RUN_CONFLICT', '已结束的运行不能接受决策', 409);
    }
    const optionId = String(body.optionId || decision.recommended || 'retry');
    const option = decision.options.find((item) => item.id === optionId);
    if (!option) throw createProtocolError('INVALID_ARGUMENTS', `未知选项：${optionId}`);
    const effectType = option.effect || 'retry';
    if (effectType === 'apply_replan') return answerReplanDecision(decision, option, optionId, body);
    if (effectType === 'skip' && decision.stepId) {
      await markTaskDone(bridge, findRun(data, decision.runId).steps[decision.stepId]?.taskId);
    }

    await applyToStore((current) => {
      const target = current.decisions.find((item) => item.id === decisionId);
      target.status = 'answered';
      target.answer = { optionId, effect: effectType, text: compactText(body.text, 500), actor: body.actor || 'user', at: iso(now) };
      const runRecord = findRun(current, decision.runId);
      if (effectType === 'cancel') {
        runRecord.status = 'cancelled';
        runRecord.endedAt = iso(now);
        for (const step of Object.values(runRecord.steps)) {
          if (step.status !== 'done') step.status = 'cancelled';
        }
        const goal = findGoal(current, runRecord.goalId);
        goal.status = 'cancelled';
        goal.activeRunId = '';
        pushEvent(runRecord, 'decision', `人工决定：${option.label}（${target.answer.text || '无补充'}）`);
      } else {
        runRecord.status = 'running';
        if (decision.stepId && runRecord.steps[decision.stepId]) {
          const step = runRecord.steps[decision.stepId];
          if (effectType === 'skip') {
            step.status = 'done';
            step.summary = target.answer.text || '人工标记通过';
          } else if (effectType === 'retry') {
            step.status = 'pending';
            if (optionId === 'retry' && step.attempts >= runRecord.policy.maxAttempts) {
              // A deliberate human retry extends budget for one more attempt.
              step.attempts = Math.max(0, runRecord.policy.maxAttempts - 1);
            }
          }
        }
        if (decision.stepId && runRecord.steps[decision.stepId]) {
          runRecord.steps[decision.stepId].humanNote = `${option.label}${target.answer.text ? `：${target.answer.text}` : ''}`.slice(0, 500);
        }
        runRecord.context = [...(runRecord.context || []), { text: `人工决定（${target.title.slice(0, 60)}）：${option.label}${target.answer.text ? ` — ${target.answer.text}` : ''}`.slice(0, 600), at: iso(now) }].slice(-40);
        pushEvent(runRecord, 'decision', `人工决定：${option.label}（${target.answer.text || '无补充'}）`);
      }
    });

    const updatedRun = findRun(await store.read(), decision.runId);
    if (effectType === 'retry' && decision.stepId) {
      const runRecord = updatedRun;
      if (runRecord.steps[decision.stepId]?.taskId) {
        await resetTaskToTodo(bridge, runRecord.steps[decision.stepId].taskId).catch(() => {});
      }
    }
    if (effectType !== 'cancel') {
      const openForRun = (await store.read()).decisions.filter((d) => d.runId === decision.runId && d.status === 'open').length;
      if (!openForRun) await reconcileRun(decision.runId);
    }
    return getDecision(decisionId);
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
    const goal = findGoal(data, runRecord.goalId);
    const plan = (goal.plans || []).find((item) => item.revision === runRecord.planRevision) || currentPlan(goal);
    if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '运行缺少对应计划，无法应用重规划');
    const merged = mergeReplanIntoRun({ runRecord, currentPlanSteps: plan.steps, proposedSteps: payload.steps });
    const prepared = await prepareReplanTasks({ bridge, goal, runRecord, merged, ensureTaskWorktree });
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
        merged, prepared,
        meta: { summary: payload.summary || '人工批准应用重规划', failedStepId: payload.failedStepId || decision.stepId, reason: payload.reason || '', provider: payload.provider || '', mode: 'propose', humanNote },
      }),
      { kind: 'run', patch: { status: 'running' } },
    ]);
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
    const computed = await computeReplan(runId, {
      failedStepId, reason, provider: body.provider, model: body.model, timeoutMs: body.timeoutMs, maxRetries: body.maxRetries,
    });
    return serializeRun(runId, async () => {
      const data = await store.read();
      const fresh = findRun(data, runId);
      if (['completed', 'cancelled'].includes(fresh.status)) {
        throw createProtocolError('RUN_CONFLICT', `运行已${fresh.status === 'completed' ? '完成' : '终止'}，无法重规划`, 409);
      }
      const goal = findGoal(data, fresh.goalId);
      const plan = (goal.plans || []).find((item) => item.revision === fresh.planRevision) || currentPlan(goal);
      if (!plan) throw createProtocolError('PLAN_NOT_APPROVED', '运行缺少对应计划，无法重规划');
      const merged = mergeReplanIntoRun({ runRecord: fresh, currentPlanSteps: plan.steps, proposedSteps: computed.result.steps });
      const replanIndex = (fresh.replans || 0) + 1;
      const meta = { summary: computed.result.summary, failedStepId, reason, provider: computed.result.provider || '', mode };
      if (mode === 'auto') {
        const prepared = await prepareReplanTasks({ bridge, goal, runRecord: fresh, merged, ensureTaskWorktree });
        await applyEffects(runId, [{ kind: 'decision-close' }, buildReplanEffect({ merged, prepared, meta })]);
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

  function getDecision(id) {
    return store.read().then((data) => {
      const found = data.decisions.find((item) => item.id === id);
      if (!found) throw createProtocolError('DECISION_NOT_FOUND', `决策不存在：${id}`);
      return found;
    });
  }

  async function runAction(runId, action, body = {}) {
    if (action === 'report') return reportStepResult(runId, body);
    if (action === 'escalate') return escalateRun(runId, body);
    if (action === 'reconcile') return reconcileRun(runId);
    if (action === 'replan') return replanRun(runId, body);
    if (!['pause', 'resume', 'cancel'].includes(action)) throw createProtocolError('NOT_FOUND', `不支持的运行操作：${action}`);
    return serializeRun(runId, async () => {
      await applyToStore((data) => {
        const runRecord = findRun(data, runId);
        if (action === 'pause' && runRecord.status === 'running') {
          runRecord.status = 'paused';
          pushEvent(runRecord, 'paused', '人工暂停（不再派发新步骤，运行中的 Agent 不强制终止）');
        } else if (action === 'resume' && ['paused', 'blocked'].includes(runRecord.status)) {
          runRecord.status = 'running';
          pushEvent(runRecord, 'resumed', '继续运行');
        } else if (action === 'cancel' && !['cancelled', 'completed'].includes(runRecord.status)) {
          runRecord.status = 'cancelled';
          runRecord.endedAt = iso(now);
          for (const step of Object.values(runRecord.steps)) {
            if (step.status !== 'done') step.status = 'cancelled';
          }
          for (const decision of data.decisions) {
            if (decision.runId === runId && decision.status === 'open') decision.status = 'superseded';
          }
          const goal = findGoal(data, runRecord.goalId);
          goal.status = 'cancelled';
          goal.activeRunId = '';
          pushEvent(runRecord, 'cancelled', '运行已终止');
        }
      });
      if (action === 'resume') await reconcileRun(runId);
      return getRun(runId);
    });
  }

  async function listGoals() {
    const data = await store.read();
    return [...data.goals].reverse();
  }

  async function getGoal(id) {
    const data = await store.read();
    return findGoal(data, id);
  }

  async function getRun(id) {
    const data = await store.read();
    return findRun(data, id);
  }

  async function listRuns(goalId) {
    const data = await store.read();
    return data.runs.filter((r) => !goalId || r.goalId === goalId).reverse();
  }

  async function listDecisions({ status = '' } = {}) {
    const data = await store.read();
    return data.decisions.filter((d) => !status || d.status === status).reverse();
  }

  async function appendRunContext(runId, text) {
    const note = compactText(text, 800);
    if (!note) throw createProtocolError('INVALID_ARGUMENTS', '上下文内容不能为空');
    await applyEffects(runId, [{ kind: 'context', text: note }]);
    return getRunContext(runId);
  }

  async function getRunContext(runId) {
    const runRecord = await getRun(runId);
    const done = Object.values(runRecord.steps).filter((s) => s.status === 'done');
    return {
      runId, status: runRecord.status, title: runRecord.title,
      completedSteps: done.map((s) => ({ id: s.id, title: s.title, summary: s.summary })),
      openEscalations: runRecord.status === 'blocked',
      notes: (runRecord.context || []).slice(-20).map((n) => n.text),
    };
  }

  let timer = null;
  let onPane = null;
  let debounceTimer = null;
  return {
    store,
    createGoal, getGoal, listGoals,
    planGoal, approvePlan, startRun, replanRun,
    reconcileRun, reportStepResult, escalateRun, answerDecision, runAction,
    listRuns, getRun, listDecisions,
    getRunContext, appendRunContext,
    startDriver({ intervalMs = 5000 } = {}) {
      if (timer) return;
      let tickRunning = false;
      const tick = async () => {
        if (tickRunning) return;
        tickRunning = true;
        try {
          const data = await store.read();
          const queue = data.runs.filter((r) => r.status === 'running').map((r) => r.id);
          const worker = async () => {
            while (queue.length) {
              const id = queue.shift();
              try { await reconcileRun(id); } catch (err) {
                logger.warn?.(`[autonomy] reconcile ${id} failed: ${err?.message || err}`);
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker()));
        } catch (err) {
          logger.warn?.(`[autonomy] reconcile failed: ${err?.message || err}`);
        } finally {
          tickRunning = false;
        }
      };
      timer = setInterval(tick, Math.max(1000, intervalMs));
      timer.unref?.();
      if (manager?.on) {
        onPane = () => {
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => { tick(); }, 800);
          debounceTimer.unref?.();
        };
        manager.on('pane', onPane);
      }
    },
    stopDriver() {
      if (timer) clearInterval(timer);
      timer = null;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      if (onPane && manager?.off) manager.off('pane', onPane);
      onPane = null;
    },
  };
}
