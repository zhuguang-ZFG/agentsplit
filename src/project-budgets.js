import path from 'node:path';
import { renameWithRetry } from './file-store.js';
import { createJsonStore } from './store/json-store.js';
import { collectProjectUsage } from './session-history.js';

// Server-persisted per-project USD budgets and pre-dispatch checks.
// Envelope: { version: 1, revision, projects: { [key]: { projectPath, dayLimitUsd, monthLimitUsd, updatedAt } } }

export const PROJECT_BUDGETS_VERSION = 2;
export const MAX_BUDGET_USD = 1_000_000;
export const BUDGET_OVERRIDE_ENV = 'AGENTSPLIT_ALLOW_BUDGET_OVERRIDE';
const CONTROL_RE = /[\x00-\x1f\x7f]/;

/** Only the operator (environment variable) may permit agents to override a full budget. */
export function budgetOverrideAllowed(env = process.env) {
  return Boolean(env && env[BUDGET_OVERRIDE_ENV] === '1');
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function logWarn(log, message, error) {
  const target = log || console;
  if (target && typeof target.warn === 'function') target.warn(message, error?.message || error || '');
}

function requireProjectPath(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.length > 4096 || !path.isAbsolute(text) || CONTROL_RE.test(text)) {
    throw httpError(400, 'projectPath 必须是绝对路径', 'INVALID_PROJECT_PATH');
  }
  return path.resolve(text);
}

function budgetKey(projectPath) {
  const value = path.resolve(String(projectPath || ''));
  return (process.platform === 'win32' ? value.toLowerCase() : value).replace(/[\\/]+$/, '') || value;
}

function normalizeLimit(value, label) {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > MAX_BUDGET_USD) {
    throw httpError(400, `${label}必须是 0–${MAX_BUDGET_USD} 的正数，留空或 0 关闭`, 'INVALID_BUDGET');
  }
  return Math.round(number * 1_000_000) / 1_000_000;
}

function normalizeStoredBudget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let projectPath;
  try {
    projectPath = requireProjectPath(raw.projectPath);
  } catch {
    return null;
  }
  let dayLimitUsd = null;
  let monthLimitUsd = null;
  try {
    dayLimitUsd = normalizeLimit(raw.dayLimitUsd, 'dayLimitUsd');
    monthLimitUsd = normalizeLimit(raw.monthLimitUsd, 'monthLimitUsd');
  } catch {
    return null;
  }
  return {
    projectPath,
    dayLimitUsd,
    monthLimitUsd,
    updatedAt: Number.isFinite(raw.updatedAt) ? Math.trunc(raw.updatedAt) : 0,
  };
}

function emptyData() {
  return { version: PROJECT_BUDGETS_VERSION, revision: 0, projects: {} };
}

function normalizeData(parsed) {
  const data = emptyData();
  data.revision = Number.isFinite(parsed.revision) && parsed.revision >= 0 ? Math.floor(parsed.revision) : 0;
  for (const [key, raw] of Object.entries(parsed.projects || {})) {
    const budget = normalizeStoredBudget(raw);
    if (!budget || budgetKey(budget.projectPath) !== key) continue;
    if (budget.dayLimitUsd === null && budget.monthLimitUsd === null) continue;
    data.projects[key] = budget;
  }
  return data;
}

async function quarantine(file, log, error) {
  const target = `${file}.corrupt-${Date.now()}`;
  logWarn(log, `[project-budgets] 预算文件损坏，已隔离到 ${target}`, error);
  await renameWithRetry(file, target).catch((renameError) => {
    logWarn(log, `[project-budgets] 无法隔离损坏的预算文件：${file}`, renameError);
  });
}

function budgetStore(file) {
  return createJsonStore({
    file,
    version: PROJECT_BUDGETS_VERSION,
    mode: 0o600,
    defaults: emptyData,
    migrations: {
      1: (data) => ({ revision: data?.revision, projects: data?.projects }),
    },
    quarantine: false,
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          (data.projects !== undefined && (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)))) {
        throw Object.assign(new Error('工程预算文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return normalizeData(data);
    },
  });
}

async function readData(file, { log } = {}) {
  try {
    return await budgetStore(file).read();
  } catch (error) {
    if (error?.code === 'STORE_CORRUPT') {
      await quarantine(file, log, error);
      return emptyData();
    }
    if (error?.code === 'STORE_VERSION_AHEAD') {
      throw httpError(409, `工程预算文件来自较新版本，当前版本拒绝覆盖：${error.message}`, error.code);
    }
    throw httpError(503, `无法读取工程预算：${error?.message || error}`, 'BUDGET_UNREADABLE');
  }
}

function publicBudget(budget) {
  if (!budget) return { dayLimitUsd: null, monthLimitUsd: null, updatedAt: null };
  return { dayLimitUsd: budget.dayLimitUsd, monthLimitUsd: budget.monthLimitUsd, updatedAt: budget.updatedAt || null };
}

/** Aggregate reported + estimated USD for one project period from a usage response. */
export function budgetPeriodSpent(usage, { month = false, today = usage?.today } = {}) {
  const day = String(today || '');
  const monthPrefix = day.slice(0, 7);
  let spent = 0;
  for (const row of Array.isArray(usage?.rows) ? usage.rows : []) {
    if (!row?.day || row.day > day) continue;
    if (month ? !row.day.startsWith(monthPrefix) : row.day !== day) continue;
    spent += (Number(row.reportedUsd) || 0) + (Number(row.estimatedUsd) || 0);
  }
  return Math.round(spent * 1_000_000) / 1_000_000;
}

function periodStatus(label, limit, spent) {
  const ratio = limit ? spent / limit : 0;
  const level = ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : 0;
  return { label, limit, spent, ratio, level, exceeded: ratio >= 1 };
}

/** Pure status calculation for a stored budget and collected usage rows. */
export function evaluateBudgetStatus(budget, usage) {
  const today = usage?.today || '';
  const periods = [];
  if (budget?.dayLimitUsd) periods.push(periodStatus('今日', budget.dayLimitUsd, budgetPeriodSpent(usage, { month: false, today })));
  if (budget?.monthLimitUsd) periods.push(periodStatus('本月', budget.monthLimitUsd, budgetPeriodSpent(usage, { month: true, today })));
  const level = periods.reduce((max, item) => Math.max(max, item.level), 0);
  // Usage coverage that may hide spend makes a below-limit result indeterminate
  // rather than an all-clear.
  const coverageIncomplete = Boolean(usage) && (
    usage.limited === true
    || (Number(usage.truncated) || 0) > 0
    || (Number(usage.unreadable) || 0) > 0
    || usage.incomplete === true
  );
  return {
    enabled: periods.length > 0,
    exceeded: periods.some((item) => item.exceeded),
    coverageIncomplete,
    indeterminate: coverageIncomplete && periods.length > 0 && !periods.some((item) => item.exceeded),
    warning: level >= 80,
    level,
    today,
    periods,
    usage: usage
      ? {
          today,
          scanned: usage.scanned || 0,
          truncated: usage.truncated || 0,
          unreadable: usage.unreadable || 0,
          limited: usage.limited === true,
          coverage: usage.coverage || null,
        }
      : null,
  };
}

function budgetFile(configDir) {
  return typeof configDir === 'string' && configDir.trim()
    ? path.join(configDir, 'project-budgets.json')
    : null;
}

/** Read a stored project budget. */
export async function getProjectBudget({ configDir, projectPath, log } = {}) {
  const file = budgetFile(configDir);
  const target = requireProjectPath(projectPath);
  if (!file) return { revision: 0, projectPath: target, budget: publicBudget(null) };
  const data = await readData(file, { log });
  return { revision: data.revision, projectPath: target, budget: publicBudget(data.projects[budgetKey(target)]) };
}

/** Save or clear one project budget. Both null limits remove the budget. */
export async function saveProjectBudget({ configDir, projectPath, dayLimitUsd, monthLimitUsd, log, now = Date.now() } = {}) {
  const file = budgetFile(configDir);
  if (!file) throw httpError(503, '未配置数据目录，无法保存工程预算', 'BUDGET_UNAVAILABLE');
  const target = requireProjectPath(projectPath);
  const day = normalizeLimit(dayLimitUsd, 'dayLimitUsd');
  const month = normalizeLimit(monthLimitUsd, 'monthLimitUsd');
  const data = await budgetStore(file).update((current) => {
    const next = { ...current, projects: { ...current.projects } };
    const key = budgetKey(target);
    if (day === null && month === null) {
      if (next.projects[key]) {
        delete next.projects[key];
        next.revision += 1;
      }
      return next;
    }
    next.projects[key] = { projectPath: target, dayLimitUsd: day, monthLimitUsd: month, updatedAt: now };
    next.revision += 1;
    return next;
  });
  return { revision: data.revision, projectPath: target, budget: publicBudget(data.projects[budgetKey(target)]) };
}

/** Remove one project budget. */
export async function clearProjectBudget({ configDir, projectPath, log } = {}) {
  const file = budgetFile(configDir);
  const target = requireProjectPath(projectPath);
  if (!file) return { revision: 0, projectPath: target, cleared: false };
  let cleared = false;
  const data = await budgetStore(file).update((current) => {
    const key = budgetKey(target);
    if (!current.projects[key]) return current;
    cleared = true;
    const projects = { ...current.projects };
    delete projects[key];
    return { ...current, projects, revision: current.revision + 1 };
  });
  return { revision: data.revision, projectPath: target, cleared };
}

/** Evaluate a project's budget against current local session usage. */
export async function checkProjectBudget({ configDir, projectPath, env = process.env, log } = {}) {
  const target = requireProjectPath(projectPath);
  const file = budgetFile(configDir);
  if (!file) {
    return { projectPath: target, budget: publicBudget(null), ...evaluateBudgetStatus(null, null) };
  }
  const data = await readData(file, { log });
  const stored = data.projects[budgetKey(target)] || null;
  if (!stored || (!stored.dayLimitUsd && !stored.monthLimitUsd)) {
    return { projectPath: target, budget: publicBudget(null), ...evaluateBudgetStatus(null, null) };
  }
  const usage = await collectProjectUsage(target, env, { configDir });
  return { projectPath: target, budget: publicBudget(stored), ...evaluateBudgetStatus(stored, usage) };
}

export function budgetIndeterminateMessage(status) {
  const usage = status?.usage || {};
  const reasons = [];
  if (usage.limited) reasons.push('会话数量或扫描预算受限');
  if (Number(usage.truncated) > 0) reasons.push(`${usage.truncated} 个会话被截断`);
  if (Number(usage.unreadable) > 0) reasons.push(`${usage.unreadable} 个会话不可读`);
  if (usage.coverage?.openCode === 'partial') reasons.push('OpenCode 用量仅部分覆盖');
  return `工程用量统计不完整（${reasons.join('；') || '覆盖范围不完整'}），无法确认是否超出预算，已暂停派发；请修复/清理会话数据，或由操作者设置 ${BUDGET_OVERRIDE_ENV}=1 后使用 overrideBudget=true。`;
}

export function budgetExceededMessage(status) {
  const parts = (status?.periods || [])
    .filter((item) => item.exceeded)
    .map((item) => `${item.label}已用 $${item.spent.toFixed(6)} / 预算 $${item.limit.toFixed(6)}（${Math.round(item.ratio * 100)}%）`);
  return `工程预算已达上限：${parts.join('；') || '已超出预算'}。请由用户调整或清除预算；仅在操作者设置 ${BUDGET_OVERRIDE_ENV}=1 后才允许 overrideBudget=true。`;
}

/** Throw 409 BUDGET_EXCEEDED when any configured budget period is at/over 100%. */
export async function assertProjectBudget(options = {}) {
  const status = await checkProjectBudget(options);
  if (status.exceeded) {
    const error = httpError(409, budgetExceededMessage(status), 'BUDGET_EXCEEDED');
    error.details = { budget: status };
    throw error;
  }
  if (status.indeterminate) {
    const error = httpError(409, budgetIndeterminateMessage(status), 'BUDGET_INDETERMINATE');
    error.details = { budget: status };
    throw error;
  }
  return status;
}

/** HTTP handler mounted at /api/project-budgets (with /check subroute). */
export async function handleProjectBudgets({
  pathname, method, url, req, res, env = process.env, configDir, readJsonBody, sendJson, log = console,
}) {
  if (pathname !== '/api/project-budgets' && pathname !== '/api/project-budgets/check') return false;
  try {
    if (pathname === '/api/project-budgets/check') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: '预算检查仅支持 GET' });
        return true;
      }
      const projectPath = url?.searchParams?.get('path') || url?.searchParams?.get('projectPath') || '';
      const status = await checkProjectBudget({ configDir, projectPath, env, log });
      sendJson(res, 200, status);
      return true;
    }
    if (method === 'GET') {
      const projectPath = url?.searchParams?.get('path') || url?.searchParams?.get('projectPath') || '';
      sendJson(res, 200, await getProjectBudget({ configDir, projectPath, log }));
      return true;
    }
    if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
      const body = (await readJsonBody(req)) || {};
      sendJson(res, 200, await saveProjectBudget({
        configDir,
        projectPath: body.projectPath ?? body.path,
        dayLimitUsd: body.dayLimitUsd,
        monthLimitUsd: body.monthLimitUsd,
        log,
      }));
      return true;
    }
    if (method === 'DELETE') {
      const projectPath = url?.searchParams?.get('path') || url?.searchParams?.get('projectPath') || '';
      sendJson(res, 200, await clearProjectBudget({ configDir, projectPath, log }));
      return true;
    }
    sendJson(res, 405, { error: '不支持的请求方法' });
  } catch (error) {
    sendJson(res, Number(error?.status) || 500, { error: error?.message || '工程预算操作失败', code: error?.code });
  }
  return true;
}
