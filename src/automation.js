import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeNotificationPayload } from './notification.js';
import { describeEventSources, summarizeResult } from './automation-reporting.js';
import { resolveProjectScript } from './project-scripts.js';
import { assertSafeVerifyCommand, findUnsafeShellCommand } from './capabilities/verify.js';
import { budgetExceededMessage, budgetIndeterminateMessage } from './project-budgets.js';
import {
  ACTION_TYPES,
  automationError,
  createAutomationStore,
  eventKey,
  eventMatchesRule,
  nextCronOccurrence,
  normalizeEvent,
  normalizeRuleInput,
  requireAbsolutePath,
} from './automation-store.js';

export const AUTOMATION_DEFAULT_TICK_MS = 15000;
export const AUTOMATION_DEFAULT_TASK_POLL_MS = 2000;
export const AUTOMATION_DEFAULT_PR_POLL_MS = 60000;
export const AUTOMATION_DEFAULT_CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
export const AUTOMATION_DEFAULT_FILE_DEBOUNCE_MS = 250;

// A rule that is already running cannot start a second run. Event deliveries
// that arrive meanwhile keep their claim (so duplicates keep deduping) and wait
// in a per-rule FIFO queue until the active run finishes.

const IGNORED_SEGMENTS = new Set([
  'node_modules', '.git', 'dist', 'release', 'build', '.cache', '.next',
  'coverage', 'target', 'venv', '.venv', '__pycache__', '.workbuddy-ai', '.workbuddy', 'tmp',
]);
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const FORBIDDEN_SCRIPT_PATTERNS = [
  /(?:^|[\s;&|])rm\s+(?:-[a-zA-Z]+\s+)*\/(?:\s|$|[;&|])/,
  /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*[fd])/i,
  /\b(?:mkfs|diskpart|bcdedit|shutdown|reboot|poweroff|halt)\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\bdd\s+if=/i,
  /curl\b[^|]*\|\s*(?:sh|bash|zsh|powershell|pwsh)/i,
  /:\(\)\s*\{/,
  /\b(?:del|erase)\s+\/[a-z]*[fsq]/i,
  /\brd\s+\/[a-z]*s/i,
  /\bRemove-Item\b[^\n]*-(?:Recurse|Force)/i,
];

function positiveInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function comparablePath(value) {
  const resolved = path.resolve(String(value)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function insideRoot(root, target) {
  const base = comparablePath(root);
  const value = comparablePath(target);
  return value === base || value.startsWith(`${base}${path.sep}`);
}

export { describeEventSources };

/**
 * Create and (by default) start the local automation service.
 *
 * Rules are user-authored. The scheduler, task-board watcher and file watcher
 * start automatically with safe defaults; no environment toggle is required.
 * Event sources the host cannot observe are reported as explicit-only.
 */
export async function createAutomationService(options = {}) {
  const {
    configDir,
    allowedProjectRoots = [],
    callbacks = {},
    env = process.env,
    log = console,
    now: clock,
    autoStart = true,
    tickMs = AUTOMATION_DEFAULT_TICK_MS,
    taskPollMs = AUTOMATION_DEFAULT_TASK_POLL_MS,
    prPollMs = AUTOMATION_DEFAULT_PR_POLL_MS,
    fileWatch = true,
    taskWatch = true,
    prWatch = true,
    fileWatchDebounceMs = AUTOMATION_DEFAULT_FILE_DEBOUNCE_MS,
    claimTimeoutMs = AUTOMATION_DEFAULT_CLAIM_TIMEOUT_MS,
    ruleLimit,
    runLimit,
    deliveryLimit,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = options;

  if (!configDir || typeof configDir !== 'string') {
    throw automationError(500, 'createAutomationService 需要 configDir', 'AUTOMATION_CONFIG');
  }
  if (typeof setIntervalFn !== 'function' || typeof clearIntervalFn !== 'function') {
    throw automationError(500, '定时器实现无效', 'AUTOMATION_CONFIG');
  }
  const now = typeof clock === 'function' ? clock : () => new Date();
  const cbs = callbacks && typeof callbacks === 'object' ? callbacks : {};
  const roots = [];
  const rootKeys = new Set();
  for (const item of Array.isArray(allowedProjectRoots) ? allowedProjectRoots : []) {
    const root = path.resolve(requireAbsolutePath(item, 'allowedProjectRoots'));
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    if (rootKeys.has(key)) continue;
    rootKeys.add(key);
    roots.push(root);
  }

  const intervalMs = positiveInt(tickMs, AUTOMATION_DEFAULT_TICK_MS, 1000, 3600000);
  const taskIntervalMs = positiveInt(taskPollMs, AUTOMATION_DEFAULT_TASK_POLL_MS, 500, 600000);
  const prIntervalMs = positiveInt(prPollMs, AUTOMATION_DEFAULT_PR_POLL_MS, 5000, 3600000);
  const debounceMs = positiveInt(fileWatchDebounceMs, AUTOMATION_DEFAULT_FILE_DEBOUNCE_MS, 50, 5000);
  const staleMs = positiveInt(claimTimeoutMs, AUTOMATION_DEFAULT_CLAIM_TIMEOUT_MS, 1000, 86400000);

  const store = createAutomationStore({ configDir, ruleLimit, runLimit, deliveryLimit });

  let running = false;
  // Invalidate pending automatic work on stop, including across a quick restart.
  let stopEpoch = 0;
  let startedAt = '';
  let lastTickAt = '';
  let schedulerTimer = null;
  let taskTimer = null;
  let prTimer = null;
  let taskPrimed = false;
  let prPrimed = false;
  let taskPriming = null;
  let prPriming = null;
  let taskBaseline = new Map();
  let taskBoardSignature = '';
  let prBaseline = new Map();
  let cachedRules = [];
  const activeRules = new Map();
  const fileWatchers = new Map();
  const eventQueues = new Map(); // ruleId -> [{ deliveryKey, ruleId, event }]
  const queuedDeliveries = new Set();
  const queueEpochs = new Map();
  const drainingRules = new Map(); // ruleId -> completion of the entire queue drain

  function resolveNow(value) {
    if (value === undefined || value === null) return now();
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (Number.isNaN(date.getTime())) throw automationError(400, 'now 不是有效时间', 'AUTOMATION_INVALID_TIME');
    return date;
  }

  function warn(message, error) {
    const detail = error?.message || error || '';
    try {
      log?.warn?.(`[agentsplit] 自动化：${message}${detail ? `：${detail}` : ''}`);
    } catch {
      // logging must never break automation
    }
  }

  function requireCallback(name, action) {
    const fn = cbs[name];
    if (typeof fn !== 'function') {
      throw automationError(503, `未配置 ${name} 回调，动作 ${action} 已拒绝`, 'AUTOMATION_ACTION_UNAVAILABLE', { callback: name, action });
    }
    return fn;
  }

  function assertDeclaredScope(projectPath, label) {
    const target = requireAbsolutePath(projectPath, label);
    if (roots.length && !roots.some((root) => insideRoot(root, target))) {
      throw automationError(403, `${label} 超出允许的工程根目录`, 'AUTOMATION_PATH_OUT_OF_SCOPE', { projectPath: target, roots });
    }
    return target;
  }

  async function assertRuntimeScope(projectPath, label) {
    const declared = requireAbsolutePath(projectPath, label);
    if (!roots.length) {
      throw automationError(403, '未配置 allowedProjectRoots，派发/脚本动作已拒绝', 'AUTOMATION_SCOPE_REQUIRED');
    }
    let real;
    try {
      real = await fsp.realpath(declared);
    } catch {
      throw automationError(400, `工程目录不存在：${declared}`, 'AUTOMATION_PROJECT_NOT_FOUND', { projectPath: declared });
    }
    const stat = await fsp.stat(real).catch(() => null);
    if (!stat?.isDirectory()) {
      throw automationError(400, `不是目录：${declared}`, 'AUTOMATION_PROJECT_NOT_FOUND', { projectPath: declared });
    }
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = await fsp.realpath(root);
      } catch {
        continue;
      }
      if (insideRoot(realRoot, real)) return real;
    }
    throw automationError(403, `工程路径超出允许范围：${declared}`, 'AUTOMATION_PATH_OUT_OF_SCOPE', { projectPath: declared, roots });
  }

  function assertAutomationCommand(command, label) {
    const value = String(command || '').trim();
    if (!value) return;
    if (value.length > 4000 || CONTROL_RE.test(value)) {
      throw automationError(403, `${label} 包含非法控制字符或长度超限`, 'AUTOMATION_COMMAND_FORBIDDEN', { command: value.slice(0, 200) });
    }
    for (const pattern of FORBIDDEN_SCRIPT_PATTERNS) {
      if (pattern.test(value)) {
        throw automationError(403, `${label} 包含不允许的破坏性操作`, 'AUTOMATION_COMMAND_FORBIDDEN', { command: value.slice(0, 200) });
      }
    }
    const unsafe = findUnsafeShellCommand(value, { allowMultiline: true });
    if (unsafe) {
      throw automationError(403, `${label} 包含不允许的破坏性操作：${unsafe}`, 'AUTOMATION_COMMAND_FORBIDDEN', { command: value.slice(0, 200) });
    }
  }

  async function executeNotify(action, context) {
    const notify = requireCallback('notify', action.type);
    const payload = normalizeNotificationPayload({
      title: action.title || context.rule.name,
      body: action.body,
      silent: action.silent,
    });
    return notify({
      ...payload,
      ruleId: context.ruleId,
      ruleName: context.rule.name,
      event: context.event,
    });
  }

  async function executeCreateTask(action, context) {
    const createTask = requireCallback('createTask', action.type);
    const projectPath = action.projectPath ? assertDeclaredScope(action.projectPath, 'actions.projectPath') : '';
    return createTask({
      title: action.title,
      description: action.description,
      priority: action.priority,
      projectPath,
      source: 'automation',
      ruleId: context.ruleId,
      ruleName: context.rule.name,
      event: context.event,
    });
  }

  async function executeDispatchTask(action, context) {
    const getTask = requireCallback('getTask', action.type);
    const dispatchTask = requireCallback('dispatchTask', action.type);
    const checkBudget = requireCallback('checkBudget', action.type);
    const task = await getTask({ taskId: action.taskId });
    if (!task || typeof task !== 'object') {
      throw automationError(404, `任务不存在：${action.taskId}`, 'AUTOMATION_TASK_NOT_FOUND', { taskId: action.taskId });
    }
    if (task.status !== 'todo') {
      throw automationError(409, `任务未处于待开工状态（${task.status || '未知'}）`, 'AUTOMATION_TASK_NOT_APPROVED', { taskId: action.taskId, status: task.status || '' });
    }
    if (task.dependenciesMet === false) {
      throw automationError(409, `任务依赖尚未完成：${action.taskId}`, 'AUTOMATION_TASK_NOT_APPROVED', { taskId: action.taskId });
    }
    if (!task.projectPath) {
      throw automationError(400, `任务缺少工程目录：${action.taskId}`, 'AUTOMATION_TASK_NOT_APPROVED', { taskId: action.taskId });
    }
    const projectPath = await assertRuntimeScope(task.projectPath, 'task.projectPath');
    const budget = await checkBudget({ projectPath, env });
    if (budget?.exceeded) {
      throw automationError(409, budgetExceededMessage(budget), 'AUTOMATION_BUDGET_EXCEEDED', { budget });
    }
    if (budget?.indeterminate) {
      throw automationError(409, budgetIndeterminateMessage(budget), 'AUTOMATION_BUDGET_INDETERMINATE', { budget });
    }
    return dispatchTask({
      taskId: action.taskId,
      prompt: action.prompt,
      projectPath,
      ruleId: context.ruleId,
      ruleName: context.rule.name,
      event: context.event,
    });
  }

  async function executeRunScript(action, context) {
    const runScript = requireCallback('runScript', action.type);
    const projectPath = await assertRuntimeScope(action.projectPath, 'actions.projectPath');
    let resolved;
    try {
      resolved = typeof cbs.resolveScript === 'function'
        ? await cbs.resolveScript({ projectPath, script: action.script })
        : await resolveProjectScript(projectPath, action.script);
    } catch (error) {
      if (error?.status || error?.code) throw error;
      throw automationError(400, `脚本解析失败：${error?.message || error}`, 'AUTOMATION_SCRIPT_NOT_FOUND', { script: action.script });
    }
    const command = typeof resolved?.command === 'string' ? resolved.command.trim() : '';
    if (!command) {
      throw automationError(400, `脚本没有可执行命令：${action.script}`, 'AUTOMATION_SCRIPT_NOT_FOUND', { script: action.script });
    }
    try {
      assertSafeVerifyCommand(command);
    } catch (error) {
      throw automationError(403, `脚本命令被拒绝：${error?.message || error}`, 'AUTOMATION_COMMAND_FORBIDDEN', { command: command.slice(0, 200) });
    }
    const body = typeof resolved?.script?.command === 'string' ? resolved.script.command : '';
    assertAutomationCommand(body, '脚本内容');
    return runScript({
      projectPath,
      script: action.script,
      command,
      body,
      timeoutMs: action.timeoutMs,
      ruleId: context.ruleId,
      ruleName: context.rule.name,
      event: context.event,
    });
  }

  async function executeRemoteWorker(action, context) {
    const remoteWorker = requireCallback('remoteWorker', action.type);
    const eventDepth = Number.isInteger(context.event?.causationDepth) ? context.event.causationDepth : 0;
    if (context.event?.type === 'remote.job.failed' && eventDepth >= 1) {
      throw automationError(409, '远程失败补救链已达到上限，拒绝再次启动 worker', 'AUTOMATION_CAUSATION_LIMIT', { causationDepth: eventDepth });
    }
    const projectPath = action.projectPath ? await assertRuntimeScope(action.projectPath, 'actions.projectPath') : '';
    const result = await remoteWorker({
      workspaceId: action.workspaceId,
      role: action.role,
      name: action.name,
      command: action.command,
      cwd: action.cwd,
      remotePath: action.remotePath,
      timeoutMs: action.timeoutMs,
      queueTimeoutMs: action.queueTimeoutMs,
      sync: action.sync === true,
      projectPath,
      causationDepth: context.event?.type === 'remote.job.failed' ? eventDepth + 1 : 0,
      ruleId: context.ruleId,
      ruleName: context.rule.name,
      event: context.event,
    });
    if (result && typeof result === 'object' && result.ok === false) {
      throw automationError(
        502,
        result.error || (result.phase === 'sync' ? '远程 worker 同步失败' : '远程 worker 启动失败'),
        'AUTOMATION_REMOTE_WORKER_FAILED',
        { result },
      );
    }
    return result;
  }

  async function executeAction(action, context) {
    if (action.type === 'notify') return executeNotify(action, context);
    if (action.type === 'create_task') return executeCreateTask(action, context);
    if (action.type === 'dispatch_task') return executeDispatchTask(action, context);
    if (action.type === 'remote_worker') return executeRemoteWorker(action, context);
    return executeRunScript(action, context);
  }

  async function audit(entry) {
    const fn = cbs.audit;
    if (typeof fn !== 'function') return;
    try {
      await fn(entry);
    } catch (error) {
      warn('审计写入失败', error);
    }
  }

  function ruleInputFrom(record) {
    return {
      name: record.name,
      description: record.description,
      enabled: record.enabled,
      trigger: record.trigger,
      actions: record.actions,
    };
  }

  async function runRuleInternal(ruleId, { trigger = 'manual', event, now: at, queuedRecord } = {}) {
    const epoch = stopEpoch;
    if (activeRules.has(ruleId)) {
      return { ok: false, status: 'skipped', reason: 'already-running', run: null };
    }
    const atDate = resolveNow(at);
    const atMs = atDate.getTime();
    const task = (async () => {
      // Yield until activeRules is registered even when the queue already read the rule.
      const record = await (queuedRecord ?? store.getRule(ruleId));
      if (trigger !== 'manual' && epoch !== stopEpoch) {
        return { ok: false, status: 'skipped', reason: 'stopped', run: null };
      }
      if (!record) throw automationError(404, `自动化规则不存在：${ruleId}`, 'AUTOMATION_RULE_NOT_FOUND');
      if (trigger !== 'manual' && record.enabled !== true) {
        return { ok: false, status: 'skipped', reason: 'disabled', run: null };
      }
      let rule;
      try {
        rule = normalizeRuleInput(ruleInputFrom(record), { now: atMs });
      } catch (error) {
        await store.setRuleState(ruleId, {
          enabled: false,
          lastStatus: 'invalid',
          lastError: error?.message || String(error),
        }).catch((stateError) => warn(`禁用无效规则失败：${ruleId}`, stateError));
        return { ok: false, status: 'invalid-rule', error: error?.message || String(error), run: null };
      }
      if (trigger === 'schedule' && rule.trigger.type !== 'schedule') {
        return { ok: false, status: 'skipped', reason: 'trigger-mismatch', run: null };
      }
      // Another tick may have advanced the schedule while earlier rules ran.
      if (trigger === 'schedule' && !(Date.parse(record.nextRunAt) <= atMs)) {
        return { ok: false, status: 'skipped', reason: 'not-due', run: null };
      }
      if (trigger === 'event' && !eventMatchesRule(rule, event)) {
        return { ok: false, status: 'skipped', reason: 'trigger-mismatch', run: null };
      }
      const run = {
        id: `run_${crypto.randomUUID()}`,
        ruleId,
        ruleName: rule.name,
        trigger,
        eventType: event?.type || '',
        eventKey: event ? eventKey(event) : '',
        startedAt: atDate.toISOString(),
        finishedAt: '',
        durationMs: 0,
        status: 'running',
        error: '',
        actions: [],
      };
      const actionResults = [];
      let failure = null;
      for (let index = 0; index < rule.actions.length; index += 1) {
        const action = rule.actions[index];
        try {
          const result = await executeAction(action, { rule, ruleId, event });
          actionResults.push({ type: action.type, status: 'ok', result: summarizeResult(result) });
        } catch (error) {
          const status = error?.code === 'AUTOMATION_BUDGET_EXCEEDED' ? 'skipped' : 'failed';
          actionResults.push({
            type: action.type,
            status,
            error: String(error?.message || error).slice(0, 1000),
            code: error?.code || 'AUTOMATION_ACTION_FAILED',
          });
          failure = { error, status };
          for (let rest = index + 1; rest < rule.actions.length; rest += 1) {
            actionResults.push({ type: rule.actions[rest].type, status: 'skipped', error: '前序动作未成功' });
          }
          break;
        }
      }
      const finishedAt = resolveNow();
      run.finishedAt = finishedAt.toISOString();
      run.durationMs = Math.max(0, finishedAt.getTime() - atMs);
      run.actions = actionResults;
      run.status = failure ? failure.status : 'ok';
      run.error = failure?.error?.message ? String(failure.error.message).slice(0, 1000) : '';
      let nextRunAt;
      if (trigger === 'schedule' && rule.trigger.type === 'schedule') {
        const next = nextCronOccurrence(rule.trigger.cron, atDate);
        nextRunAt = next ? next.toISOString() : null;
      }
      try {
        await store.recordRun(run, { nextRunAt, expectedNextRunAt: record.nextRunAt });
      } catch (error) {
        warn(`运行记录写入失败：${ruleId}`, error);
        run.warning = `运行已完成，但记录写入失败：${error?.message || error}`;
      }
      const projectPath = rule.trigger.filters?.projectPath
        || rule.actions.find((action) => action.projectPath)?.projectPath
        || '';
      await audit({
        actor: 'system',
        method: 'AUTOMATION',
        route: `automation:${trigger}`,
        status: run.status === 'ok' ? 200 : run.status === 'skipped' ? 409 : 500,
        result: run.status === 'ok' ? 'ok' : run.status === 'skipped' ? 'denied' : 'error',
        project: projectPath || undefined,
        target: `${rule.name} (${ruleId})`,
        summary: `${rule.name} · ${run.status} · ${actionResults.map((item) => `${item.type}:${item.status}`).join(', ')}`,
      });
      return { ok: run.status === 'ok', status: run.status, run };
    })();
    activeRules.set(ruleId, task);
    try {
      return await task;
    } finally {
      activeRules.delete(ruleId);
      // Deliveries parked behind this rule can run now that it is idle.
      void drainEventQueue(ruleId);
    }
  }

  async function writeDeliveryStatus(deliveryKey, status, atMs, error = '') {
    await store.finishDelivery(deliveryKey, { status, now: atMs, error })
      .catch((finishError) => warn('投递状态写入失败', finishError));
  }

  async function settleEventDelivery(deliveryKey, outcome, atMs) {
    const status = outcome.run?.status === 'ok' ? 'done' : outcome.status === 'skipped' ? 'skipped' : 'failed';
    const error = outcome.run?.error || outcome.error || outcome.reason || '';
    await writeDeliveryStatus(deliveryKey, status, atMs, error);
    return status;
  }

  function pendingEventCount() {
    let count = 0;
    for (const queue of eventQueues.values()) count += queue.length;
    return count;
  }

  function queueBusyEvent(rule, deliveryKey, event) {
    const queued = queueEvent(rule.id, deliveryKey, event);
    return {
      ruleId: rule.id, ruleName: rule.name, duplicate: !queued, ok: false,
      status: 'queued', reason: 'already-running', queued, run: null,
    };
  }

  function queueEvent(ruleId, deliveryKey, event) {
    if (queuedDeliveries.has(deliveryKey)) return false;
    let queue = eventQueues.get(ruleId);
    if (!queue) {
      queue = [];
      eventQueues.set(ruleId, queue);
    }
    queue.push({ deliveryKey, ruleId, event });
    queuedDeliveries.add(deliveryKey);
    return true;
  }

  function requeueEventFront(item) {
    let queue = eventQueues.get(item.ruleId);
    if (!queue) {
      queue = [];
      eventQueues.set(item.ruleId, queue);
    }
    queue.unshift(item);
    queuedDeliveries.add(item.deliveryKey);
  }

  async function drainEventQueue(ruleId) {
    if (drainingRules.has(ruleId) || activeRules.has(ruleId)) return;
    const drained = Promise.withResolvers();
    drainingRules.set(ruleId, drained.promise);
    const epoch = queueEpochs.get(ruleId) || 0;
    try {
      while ((queueEpochs.get(ruleId) || 0) === epoch) {
        if (activeRules.has(ruleId)) return;
        const queue = eventQueues.get(ruleId);
        if (!queue?.length) {
          eventQueues.delete(ruleId);
          return;
        }
        const item = queue.shift();
        if (!queue.length) eventQueues.delete(ruleId);
        queuedDeliveries.delete(item.deliveryKey);
        const atDate = resolveNow();
        let record = null;
        let readError;
        for (let attempt = 0; attempt < 3 && (queueEpochs.get(ruleId) || 0) === epoch; attempt++) {
          try {
            record = await store.getRule(ruleId);
            readError = null;
            break;
          } catch (error) {
            readError = error;
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          }
        }
        if ((queueEpochs.get(ruleId) || 0) !== epoch) {
          await writeDeliveryStatus(item.deliveryKey, 'interrupted', atDate.getTime(), '排队事件已取消');
          return;
        }
        if (readError) {
          await writeDeliveryStatus(item.deliveryKey, 'failed', atDate.getTime(), '读取规则失败：' + readError.message);
          continue;
        }
        if (!record || record.enabled !== true || !eventMatchesRule(record, item.event)) {
          await writeDeliveryStatus(item.deliveryKey, 'skipped', atDate.getTime(), '规则已修改、停用或不再匹配该事件');
          continue;
        }
        try {
          const outcome = await runRuleInternal(ruleId, { trigger: 'event', event: item.event, now: atDate, queuedRecord: record });
          if (outcome.reason === 'already-running') {
            requeueEventFront(item);
            return;
          }
          await settleEventDelivery(item.deliveryKey, outcome, atDate.getTime());
        } catch (error) {
          await writeDeliveryStatus(item.deliveryKey, 'failed', atDate.getTime(), error?.message || String(error));
        }
      }
    } finally {
      drainingRules.delete(ruleId);
      drained.resolve();
      if (!activeRules.has(ruleId) && (eventQueues.get(ruleId)?.length || 0) > 0) {
        void drainEventQueue(ruleId);
      }
    }
  }

  async function cancelQueuedEvents(ruleId, reason) {
    const ids = ruleId
      ? [ruleId]
      : [...new Set([...eventQueues.keys(), ...drainingRules.keys()])];
    for (const id of ids) queueEpochs.set(id, (queueEpochs.get(id) || 0) + 1);
    const entries = [];
    if (ruleId) {
      for (const item of eventQueues.get(ruleId) || []) entries.push(item);
      eventQueues.delete(ruleId);
    } else {
      for (const queue of eventQueues.values()) entries.push(...queue);
      eventQueues.clear();
    }
    for (const item of entries) queuedDeliveries.delete(item.deliveryKey);
    const at = resolveNow().getTime();
    for (const item of entries) {
      await writeDeliveryStatus(item.deliveryKey, 'interrupted', at, reason);
    }
  }

  async function tick(at) {
    const epoch = stopEpoch;
    const atDate = resolveNow(at);
    const atMs = atDate.getTime();
    lastTickAt = atDate.toISOString();
    const summary = { at: lastTickAt, ran: [], skipped: [], invalid: [], rescheduled: [] };
    const rules = await store.listRules();
    const due = [];
    for (const record of rules) {
      if (record.enabled !== true) continue;
      let rule;
      try {
        rule = normalizeRuleInput(ruleInputFrom(record), { now: atMs });
      } catch (error) {
        await store.setRuleState(record.id, {
          enabled: false,
          lastStatus: 'invalid',
          lastError: error?.message || String(error),
        }).catch((stateError) => warn(`禁用无效规则失败：${record.id}`, stateError));
        summary.invalid.push({ id: record.id, error: error?.message || String(error) });
        continue;
      }
      if (rule.trigger.type !== 'schedule') continue;
      const nextMs = Date.parse(record.nextRunAt || '');
      if (!Number.isFinite(nextMs)) {
        const next = nextCronOccurrence(rule.trigger.cron, atDate);
        const nextRunAt = next ? next.toISOString() : null;
        await store.setRuleState(record.id, { nextRunAt }).catch((stateError) => warn(`重排规则失败：${record.id}`, stateError));
        summary.rescheduled.push({ id: record.id, nextRunAt });
        continue;
      }
      if (nextMs <= atMs) due.push({ id: record.id, at: nextMs });
    }
    due.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
    for (const item of due) {
      if (epoch !== stopEpoch) break;
      let outcome;
      try {
        outcome = await runRuleInternal(item.id, { trigger: 'schedule', now: atDate });
      } catch (error) {
        summary.skipped.push({ id: item.id, reason: error?.message || String(error) });
        continue;
      }
      if (outcome.run) summary.ran.push(outcome.run);
      else summary.skipped.push({ id: item.id, reason: outcome.reason || outcome.error || outcome.status });
    }
    return summary;
  }

  async function ingestEvent(rawEvent, { now: at } = {}) {
    const epoch = stopEpoch;
    const event = normalizeEvent(rawEvent);
    const atDate = resolveNow(at);
    const atMs = atDate.getTime();
    const key = eventKey(event);
    const rules = await store.listRules();
    const matched = rules.filter((rule) => rule.enabled === true && eventMatchesRule(rule, event));
    const results = [];
    for (const rule of matched) {
      if (epoch !== stopEpoch) break;
      const deliveryKey = `${rule.id}|${event.type}|${key}`;
      let claim;
      try {
        claim = await store.claimDelivery(deliveryKey, {
          ruleId: rule.id,
          eventType: event.type,
          eventKey: key,
          now: atMs,
          claimTimeoutMs: staleMs,
        });
      } catch (error) {
        results.push({ ruleId: rule.id, ruleName: rule.name, ok: false, status: 'failed', error: error?.message || String(error) });
        continue;
      }
      if (!claim.claimed) {
        results.push({ ruleId: rule.id, ruleName: rule.name, duplicate: true, reason: claim.reason, entry: claim.entry });
        continue;
      }
      if (epoch !== stopEpoch) {
        await writeDeliveryStatus(deliveryKey, 'interrupted', atMs, '自动化服务已停止');
        results.push({ ruleId: rule.id, ruleName: rule.name, ok: false, status: 'interrupted', reason: 'stopped' });
        break;
      }
      if (activeRules.has(rule.id) || drainingRules.has(rule.id) || (eventQueues.get(rule.id)?.length || 0) > 0) {
        results.push(queueBusyEvent(rule, deliveryKey, event));
        continue;
      }
      let outcome;
      try {
        outcome = await runRuleInternal(rule.id, { trigger: 'event', event, now: atDate });
      } catch (error) {
        await writeDeliveryStatus(deliveryKey, 'failed', atMs, error?.message || String(error));
        results.push({ ruleId: rule.id, ruleName: rule.name, ok: false, status: 'failed', error: error?.message || String(error) });
        continue;
      }
      if (outcome.reason === 'already-running') {
        results.push(queueBusyEvent(rule, deliveryKey, event));
        continue;
      }
      await settleEventDelivery(deliveryKey, outcome, atMs);
      results.push({ ruleId: rule.id, ruleName: rule.name, duplicate: false, ...outcome });
    }
    return {
      event: {
        type: event.type,
        key,
        taskId: event.taskId,
        prNumber: event.prNumber,
        path: event.path,
        projectPath: event.projectPath,
        workspaceId: event.workspaceId,
        role: event.role,
        jobId: event.jobId,
        status: event.status,
      },
      matched: matched.length,
      results,
    };
  }

  function hasEventRule(type, rules = cachedRules) {
    return rules.some((rule) => rule.enabled === true && rule.trigger?.type === 'event' && rule.trigger.event === type);
  }

  async function refreshRules() {
    cachedRules = await store.listRules();
    if (!running) return;
    syncFileWatchers();
    syncTaskWatcher();
    syncPrWatcher();
  }

  async function createRule(input, { now: at } = {}) {
    const rule = await store.createRule(input, { now: resolveNow(at).getTime() });
    await refreshRules();
    return rule;
  }

  async function updateRule(id, patch, { now: at } = {}) {
    const rule = await store.updateRule(id, patch, { now: resolveNow(at).getTime() });
    await cancelQueuedEvents(id, '自动化规则已修改，排队事件已取消');
    await refreshRules();
    return rule;
  }

  async function deleteRule(id) {
    const rule = await store.deleteRule(id);
    await cancelQueuedEvents(id, '自动化规则已删除，排队事件已取消');
    await refreshRules();
    return rule;
  }

  async function runRule(id, { now: at } = {}) {
    return runRuleInternal(id, { trigger: 'manual', now: resolveNow(at) });
  }

  async function whenIdle() {
    // Completing one action may start a drain, which can hand off to a new queue.
    while (activeRules.size || drainingRules.size) {
      await Promise.allSettled([...activeRules.values(), ...drainingRules.values()]);
    }
  }

  function stopTaskWatcher() {
    if (taskTimer) {
      clearIntervalFn(taskTimer);
      taskTimer = null;
    }
    taskPrimed = false;
    taskBoardSignature = '';
    taskBaseline = new Map();
  }

  function stopPrWatcher() {
    if (prTimer) {
      clearIntervalFn(prTimer);
      prTimer = null;
    }
    prPrimed = false;
    prBaseline = new Map();
  }

  function stopFileWatchers() {
    for (const [, entry] of fileWatchers) {
      try {
        entry.watcher.close();
      } catch {
        // watcher already closed
      }
      for (const timer of entry.pending.values()) clearTimeout(timer);
    }
    fileWatchers.clear();
  }

  function scheduleFileEvent(root, filename) {
    const entry = fileWatchers.get(root);
    if (!entry) return;
    const relative = String(filename).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relative || relative.includes('\u0000')) return;
    if (relative.split('/').some((segment) => IGNORED_SEGMENTS.has(segment))) return;
    const existing = entry.pending.get(relative);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      entry.pending.delete(relative);
      void emitFileEvent(root, relative);
    }, debounceMs);
    timer.unref?.();
    entry.pending.set(relative, timer);
  }

  async function emitFileEvent(root, relative) {
    const epoch = stopEpoch;
    if (!running || !hasEventRule('project.file.changed')) return;
    const absolute = path.resolve(root, relative);
    if (!insideRoot(root, absolute)) return;
    let stat = null;
    try {
      stat = await fsp.stat(absolute);
    } catch {
      stat = null;
    }
    if (epoch !== stopEpoch || stat?.isDirectory()) return;
    const event = {
      type: 'project.file.changed',
      projectPath: root,
      path: relative,
      changeType: stat ? 'change' : 'deleted',
    };
    if (stat) {
      event.mtimeMs = stat.mtimeMs;
      event.size = stat.size;
    }
    await ingestEvent(event).catch((error) => warn('文件变更事件处理失败', error));
  }

  function startFileWatcher(root) {
    try {
      const entry = { root, watcher: null, pending: new Map() };
      entry.watcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
        if (filename) scheduleFileEvent(root, String(filename));
      });
      entry.watcher.on('error', (error) => {
        warn(`文件监听失败：${root}`, error);
        try {
          entry.watcher.close();
        } catch {
          // watcher already closed
        }
        fileWatchers.delete(root);
      });
      fileWatchers.set(root, entry);
    } catch (error) {
      warn(`无法监听工程目录：${root}`, error);
    }
  }

  function syncFileWatchers() {
    if (!running || !fileWatch) {
      stopFileWatchers();
      return;
    }
    const roots = new Set();
    for (const rule of cachedRules) {
      if (!rule || rule.enabled !== true) continue;
      if (rule.trigger?.type !== 'event' || rule.trigger.event !== 'project.file.changed') continue;
      if (rule.trigger.filters?.projectPath) roots.add(rule.trigger.filters.projectPath);
      for (const action of Array.isArray(rule.actions) ? rule.actions : []) {
        if (action?.projectPath) roots.add(action.projectPath);
      }
    }
    for (const [root, entry] of fileWatchers) {
      if (roots.has(root)) continue;
      try {
        entry.watcher.close();
      } catch {
        // watcher already closed
      }
      for (const timer of entry.pending.values()) clearTimeout(timer);
      fileWatchers.delete(root);
    }
    for (const root of roots) {
      if (!fileWatchers.has(root)) startFileWatcher(root);
    }
  }

  async function pollTaskBoard() {
    if (!running) return;
    const epoch = stopEpoch;
    const file = path.join(configDir, 'task-board.json');
    let stat;
    try {
      stat = await fsp.stat(file);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        taskBaseline = new Map();
        taskBoardSignature = '';
        taskPrimed = true;
        return;
      }
      throw error;
    }
    // The board file can be large and is polled every 2s; skip reading and
    // parsing it while its identity/mtime are unchanged.
    const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
    if (signature === taskBoardSignature) return;
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        taskBaseline = new Map();
        taskBoardSignature = '';
        taskPrimed = true;
        return;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (epoch !== stopEpoch) return;
    taskBoardSignature = signature;
    const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
    const next = new Map();
    const completed = [];
    for (const task of tasks) {
      if (!task || typeof task.id !== 'string') continue;
      next.set(task.id, task.status);
      if (task.status === 'done' && taskBaseline.get(task.id) && taskBaseline.get(task.id) !== 'done') {
        completed.push(task);
      }
    }
    const wasPrimed = taskPrimed;
    taskBaseline = next;
    taskPrimed = true;
    if (!wasPrimed) return;
    for (const task of completed) {
      if (epoch !== stopEpoch) return;
      const event = {
        type: 'task.completed',
        taskId: task.id,
        payload: {
          taskId: task.id,
          title: typeof task.title === 'string' ? task.title.slice(0, 200) : '',
          status: 'done',
        },
      };
      if (typeof task.finishedAt === 'string' && task.finishedAt) event.finishedAt = task.finishedAt;
      if (typeof task.projectPath === 'string' && task.projectPath) event.projectPath = task.projectPath;
      await ingestEvent(event).catch((error) => warn(`任务完成事件处理失败：${task.id}`, error));
    }
  }

  function primeTaskBoard() {
    if (taskPriming) return taskPriming;
    taskPriming = pollTaskBoard().finally(() => {
      taskPriming = null;
    });
    return taskPriming;
  }

  function syncTaskWatcher() {
    if (!running || !taskWatch || !hasEventRule('task.completed')) {
      stopTaskWatcher();
      return;
    }
    if (!taskPrimed && !taskPriming) void primeTaskBoard();
    if (taskTimer) return;
    taskTimer = setIntervalFn(() => {
      return pollTaskBoard().catch((error) => warn('任务看板轮询失败', error));
    }, taskIntervalMs);
    taskTimer.unref?.();
  }

  async function pollPullRequests() {
    if (!running) return;
    const epoch = stopEpoch;
    const listPullRequests = cbs.listPullRequests;
    if (typeof listPullRequests !== 'function') return;
    let result;
    try {
      result = await listPullRequests({ env, configDir });
    } catch (error) {
      warn('PR 轮询失败', error);
      return;
    }
    if (epoch !== stopEpoch) return;
    const items = Array.isArray(result) ? result : Array.isArray(result?.prs) ? result.prs : [];
    const next = new Map();
    for (const item of items) {
      const number = Number(item?.number);
      if (!Number.isInteger(number) || number <= 0) continue;
      const repo = String(item.repo || item.repository || '').slice(0, 200);
      const projectPath = typeof item.projectPath === 'string' ? item.projectPath : '';
      if (!repo && !projectPath) continue;
      const key = `${projectPath || repo}:${number}`;
      const headSha = String(item.headSha || '').slice(0, 100);
      const updatedAt = String(item.updatedAt || item.updated_at || '').slice(0, 100);
      const stamp = headSha || updatedAt || String(item.state || '').slice(0, 100);
      next.set(key, { number, repo, projectPath, headSha, updatedAt, stamp });
    }
    const baselineOnly = new Set(result?.baselineOnly || []);
    const changes = [];
    if (prPrimed) {
      for (const [key, entry] of next) {
        if (baselineOnly.has(entry.projectPath)) continue;
        const old = prBaseline.get(key);
        if (!old || old.stamp !== entry.stamp) changes.push(entry);
      }
    }
    prBaseline = next;
    prPrimed = true;
    for (const entry of changes) {
      if (epoch !== stopEpoch) return;
      const event = { type: 'pr.updated', prNumber: entry.number };
      if (entry.projectPath) event.projectPath = entry.projectPath;
      if (entry.repo) event.repo = entry.repo;
      if (entry.headSha) event.headSha = entry.headSha;
      if (entry.updatedAt) event.updatedAt = entry.updatedAt;
      await ingestEvent(event).catch((error) => warn(`PR 更新事件处理失败：#${entry.number}`, error));
    }
  }

  function primePullRequests() {
    if (prPriming) return prPriming;
    prPriming = pollPullRequests().finally(() => {
      prPriming = null;
    });
    return prPriming;
  }

  function syncPrWatcher() {
    const enabled = running && prWatch && typeof cbs.listPullRequests === 'function' && hasEventRule('pr.updated');
    if (!enabled) {
      stopPrWatcher();
      return;
    }
    if (!prPrimed && !prPriming) void primePullRequests();
    if (prTimer) return;
    prTimer = setIntervalFn(() => {
      pollPullRequests().catch((error) => warn('PR 轮询失败', error));
    }, prIntervalMs);
    prTimer.unref?.();
  }

  async function start({ now: at, catchUp = true } = {}) {
    if (running) return status();
    const epoch = stopEpoch;
    const started = resolveNow(at);
    running = true;
    startedAt = started.toISOString();
    try {
      await store.recoverInflight({ now: started.getTime(), staleMs });
    } catch (error) {
      warn('恢复中断投递失败', error);
    }
    await refreshRules();
    if (taskWatch && hasEventRule('task.completed')) await primeTaskBoard();
    if (prWatch && typeof cbs.listPullRequests === 'function' && hasEventRule('pr.updated')) await primePullRequests();
    if (epoch !== stopEpoch) return status();
    syncFileWatchers();
    syncTaskWatcher();
    syncPrWatcher();
    if (catchUp) {
      try {
        await tick(started);
      } catch (error) {
        warn('启动补跑失败', error);
      }
    }
    if (epoch !== stopEpoch) return status();
    schedulerTimer = setIntervalFn(() => {
      if (epoch !== stopEpoch) return;
      tick().catch((error) => warn('定时调度失败', error));
    }, intervalMs);
    schedulerTimer.unref?.();
    return status();
  }

  async function stop() {
    stopEpoch += 1;
    running = false;
    if (schedulerTimer) {
      clearIntervalFn(schedulerTimer);
      schedulerTimer = null;
    }
    stopTaskWatcher();
    stopPrWatcher();
    stopFileWatchers();
    await cancelQueuedEvents('', '自动化服务已停止，排队中的事件未执行');
    await Promise.allSettled([taskPriming, prPriming].filter(Boolean));
    await whenIdle();
    return status();
  }

  function listEventSources() {
    return describeEventSources({
      taskWatch: running && taskWatch && hasEventRule('task.completed'),
      fileWatch: running && fileWatch && hasEventRule('project.file.changed'),
      prWatch: running && prWatch && typeof cbs.listPullRequests === 'function' && hasEventRule('pr.updated'),
    });
  }

  async function status() {
    const data = await store.read();
    const scheduleRules = data.rules.filter((rule) => rule.enabled === true && rule.trigger?.type === 'schedule' && rule.nextRunAt);
    const nextRunAt = scheduleRules.map((rule) => rule.nextRunAt).sort()[0] || null;
    const lastRunAt = data.rules.map((rule) => rule.lastRunAt).filter(Boolean).sort().at(-1) || null;
    return {
      running,
      startedAt,
      tickMs: intervalMs,
      file: store.file,
      configDir,
      rules: data.rules.length,
      enabled: data.rules.filter((rule) => rule.enabled === true).length,
      activeRules: [...activeRules.keys()],
      nextRunAt,
      lastRunAt,
      lastTickAt,
      pendingEvents: pendingEventCount(),
      actionTypes: [...ACTION_TYPES],
      eventSources: describeEventSources({
        taskWatch: running && taskWatch && hasEventRule('task.completed', data.rules),
        fileWatch: running && fileWatch && hasEventRule('project.file.changed', data.rules),
        prWatch: running && prWatch && typeof cbs.listPullRequests === 'function' && hasEventRule('pr.updated', data.rules),
      }),
      watchers: {
        scheduler: Boolean(schedulerTimer),
        taskBoard: Boolean(taskTimer),
        files: [...fileWatchers.keys()],
        pullRequests: Boolean(prTimer),
      },
    };
  }

  const service = {
    configDir,
    file: store.file,
    store,
    start,
    stop,
    dispose: stop,
    whenIdle,
    tick,
    runDue: tick,
    listRules: (options) => store.listRules(options),
    getRule: (id) => store.getRule(id),
    createRule,
    updateRule,
    deleteRule,
    runRule,
    ingestEvent,
    listRuns: (options) => store.listRuns(options),
    listEventSources,
    status,
    get running() {
      return running;
    },
  };

  if (autoStart) await start();
  return service;
}
