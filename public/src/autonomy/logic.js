// Pure, DOM-free helpers for the Autonomy (Goals / Runs / Decision Inbox) UI.
// Shared by public/src/autonomy/panel.js and unit tests in tests/.

export const GOAL_STATUS = {
  draft: { label: '草稿', tone: 'muted' },
  planned: { label: '待审批', tone: 'warning' },
  approved: { label: '已批准', tone: 'accent' },
  running: { label: '执行中', tone: 'accent' },
  blocked: { label: '受阻', tone: 'danger' },
  completed: { label: '已完成', tone: 'success' },
  cancelled: { label: '已终止', tone: 'muted' },
};

export const RUN_STATUS = {
  running: { label: '执行中', tone: 'accent' },
  paused: { label: '已暂停', tone: 'warning' },
  blocked: { label: '等待人工', tone: 'danger' },
  completed: { label: '已完成', tone: 'success' },
  cancelled: { label: '已终止', tone: 'muted' },
};

export const STEP_STATUS = {
  pending: { label: '待派发', tone: 'muted' },
  running: { label: '执行中', tone: 'accent' },
  done: { label: '已完成', tone: 'success' },
  escalated: { label: '待决策', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

export const DECISION_KIND = {
  escalation: '人工升级',
  manual_gate: '人工验收',
  budget_override: '预算上限',
  plan: '计划审批',
  plan_replan: '计划重规划',
};

export function autoReplanLabel(value) {
  return { off: '关闭（仅重试/升级）', propose: '生成建议（人工批准）', auto: '自动应用（限次数）' }[value] || '关闭（仅重试/升级）';
}

// L0–L2 keep their existing semantics; L3 adds opt-in local worktree merging.
export const RISK_TIER_OPTIONS = [
  { value: 'L0', label: 'L0（只读探索，人工派发）' },
  { value: 'L1', label: 'L1（常规开发，人工确认合并）' },
  { value: 'L2', label: 'L2（自动验证与修复，合并前停下）' },
  { value: 'L3', label: 'L3（全自主：worktree 内本地合并到集成分支）' },
];

const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const MAX_PROGRESS_CHARS = 500;
const MAX_NDJSON_BUFFER = 1024 * 1024;

function toFlag(value) {
  return value === true || value === 'true' || value === 'on' || value === 1;
}

function checkBranchName(value, label) {
  if (!value) throw new Error(`${label}不能为空`);
  if (!BRANCH_NAME_RE.test(value) || value.includes('..') || value.startsWith('-') || value.startsWith('/') || value.endsWith('/')) {
    throw new Error(`${label}只能包含字母、数字、. _ / -，且不能以 - 或 / 开头或以 / 结尾`);
  }
  return value;
}

/**
 * Build `policy.integration` for L3. Returns null unless the user explicitly
 * opted in. Merging stays local (worktree only) unless `openPr` is checked,
 * which is a separate irreversible remote action.
 */
export function buildIntegrationPolicy(form = {}) {
  if (!toFlag(form.integrationEnabled)) return null;
  const branch = checkBranchName(String(form.integrationBranch || '').trim(), '集成分支名');
  const base = String(form.integrationBase || '').trim();
  return {
    branch,
    base: base ? checkBranchName(base, '基线分支名') : 'main',
    openPr: toFlag(form.integrationOpenPr),
  };
}

export function integrationSummary(policy) {
  const integration = policy?.integration;
  if (!integration || !integration.branch) return '';
  const base = integration.base || 'main';
  return `合并到 ${integration.branch}（基于 ${base}）· ${integration.openPr ? '并创建 PR（需推送远端）' : '仅本地 worktree 合并'}`;
}

export function statusInfo(map, key, fallback = { label: key || '未知', tone: 'muted' }) {
  return map[key] || fallback;
}

export function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatTime(iso, fallback = '—') {
  if (!iso) return fallback;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString('zh-CN', { hour12: false });
}

export function formatDuration(ms) {
  const value = Number(ms) || 0;
  if (value < 1000) return `${value}ms`;
  if (value < 60000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.floor(value / 60000)}m${Math.round((value % 60000) / 1000)}s`;
}

export function formatUsd(value) {
  const num = Number(value) || 0;
  return `$${num.toFixed(2)}`;
}

export function currentPlan(goal) {
  if (!goal || !Array.isArray(goal.plans)) return null;
  return goal.plans.find((item) => item.revision === goal.planRevision) || null;
}

/** Latest run for a goal (preferring activeRunId, then non-terminal runs). */
export function latestRunForGoal(goal, runs = []) {
  if (!goal) return null;
  const mine = runs.filter((run) => run.goalId === goal.id);
  if (goal.activeRunId) {
    const active = mine.find((run) => run.id === goal.activeRunId);
    if (active) return active;
  }
  return mine.find((run) => run.status === 'running' || run.status === 'paused')
    || mine[0]
    || null;
}

export function runProgress(run) {
  const steps = Object.values(run?.steps || {});
  const count = (status) => steps.filter((step) => step.status === status).length;
  const done = count('done');
  return {
    total: steps.length,
    done,
    running: count('running'),
    pending: count('pending'),
    escalated: count('escalated'),
    pct: steps.length ? Math.round((done / steps.length) * 100) : 0,
  };
}

export function goalActions(goal) {
  const status = goal?.status || '';
  const hasPlan = Boolean(currentPlan(goal));
  return {
    canPlan: !['running', 'completed'].includes(status),
    canApprove: status === 'planned' && hasPlan,
    canStart: status === 'approved',
    canAutoStart: status === 'planned' && hasPlan,
  };
}

export function runActions(run) {
  const status = run?.status || '';
  return {
    canPause: status === 'running',
    canResume: status === 'paused' || status === 'blocked',
    canCancel: !['completed', 'cancelled'].includes(status),
    canReconcile: status === 'running',
  };
}

export function decisionKindLabel(decision) {
  if (decision?.kind === 'escalation' && /需要人工验收/.test(decision.title || '')) return '人工验收';
  return DECISION_KIND[decision?.kind] || decision?.kind || '决策';
}

export function stepVerificationSummary(step) {
  const verification = step?.verification;
  if (!verification) return { text: '尚未验证', failed: null };
  if (verification.ok === true) {
    const count = Array.isArray(verification.checks) ? verification.checks.length : 0;
    return { text: verification.mode === 'no-commands' ? '无需命令验证' : `验证通过${count ? `（${count} 项命令）` : ''}`, failed: null };
  }
  const checks = Array.isArray(verification.checks) ? verification.checks : [];
  const failedCheck = checks.find((check) => !check.ok) || null;
  return {
    text: failedCheck ? `验证失败：${failedCheck.command}（exit=${failedCheck.exitCode}）` : '验证未通过',
    failed: failedCheck ? { command: failedCheck.command, outputTail: String(failedCheck.outputTail || '').slice(-1200) } : null,
  };
}

export function isAbsolutePathLike(value) {
  const text = String(value || '').trim();
  return text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text);
}

/** Build and validate POST /api/goals payload from form strings. Throws Error with friendly message. */
export function buildGoalPayload(form = {}) {
  const title = String(form.title || '').trim();
  if (!title) throw new Error('请填写目标标题');
  if (title.length > 200) throw new Error('目标标题不能超过 200 字');
  const projectPath = String(form.projectPath || '').trim();
  if (!isAbsolutePathLike(projectPath)) throw new Error('请填写工程目录的绝对路径');
  const budgetUsd = Number(form.budgetUsd || 0);
  if (!Number.isFinite(budgetUsd) || budgetUsd < 0) throw new Error('预算须为不小于 0 的数字');
  const maxParallel = Number(form.maxParallel || 2);
  const maxAttempts = Number(form.maxAttempts || 3);
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 6) throw new Error('最大并行数须为 1–6 的整数');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error('最大尝试次数须为 1–10 的整数');
  const riskTier = ['L0', 'L1', 'L2', 'L3'].includes(form.riskTier) ? form.riskTier : 'L1';
  const autoReplan = ['off', 'propose', 'auto'].includes(form.autoReplan) ? form.autoReplan : 'off';
  const maxReplans = form.maxReplans === undefined || form.maxReplans === '' || form.maxReplans === null ? 2 : Number(form.maxReplans);
  if (!Number.isInteger(maxReplans) || maxReplans < 0 || maxReplans > 5) throw new Error('自动重规划次数上限须为 0–5 的整数');
  const forbiddenPaths = String(form.forbiddenPaths || '')
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
  let integration = null;
  if (riskTier === 'L3') {
    integration = buildIntegrationPolicy(form);
    if (!integration) throw new Error('L3 全自主需先勾选「允许本地 worktree 合并到集成分支」并填写集成分支名');
  }
  return {
    title,
    brief: String(form.brief || '').slice(0, 4000),
    projectPath,
    constraints: { budgetUsd, forbiddenPaths },
    policy: { riskTier, maxParallel, maxAttempts, autoReplan, maxReplans, ...(integration ? { integration } : {}) },
  };
}

/** Build POST /api/goals/:id/plan body and recommended client HTTP timeout. */
export function buildPlanRequest(form = {}) {
  if (form.mode === 'template') {
    return { body: { planner: 'template' }, timeoutMs: 60000 };
  }
  const provider = ['workbuddy', 'zcode'].includes(form.provider) ? form.provider : 'workbuddy';
  const timeoutMs = Math.max(10000, Math.min(600000, Math.trunc(Number(form.timeoutMs) || 180000)));
  const maxRetries = Math.max(0, Math.min(3, Math.trunc(Number(form.maxRetries) || 0)));
  const httpTimeout = Math.min(10 * 60 * 1000 - 5000, timeoutMs * (maxRetries + 1) + 30000);
  return {
    body: {
      planner: 'llm',
      provider,
      timeoutMs,
      maxRetries,
      fallbackToTemplate: form.fallbackToTemplate === true,
      ...(form.model ? { model: String(form.model).trim().slice(0, 100) } : {}),
    },
    timeoutMs: httpTimeout,
  };
}

/** Same body as the buffered plan call, but streamed as NDJSON by /plan-stream. */
export function buildPlanStreamRequest(form = {}) {
  const request = buildPlanRequest({ ...form, mode: 'llm' });
  return { body: request.body, timeoutMs: request.timeoutMs };
}

/** Display-safe one-line progress text (untrusted model/CLI output). */
export function sanitizeProgressText(value, maxChars = MAX_PROGRESS_CHARS) {
  const limit = Math.max(1, Math.trunc(Number(maxChars) || MAX_PROGRESS_CHARS));
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/**
 * Incremental NDJSON reader: splits complete lines off the buffer and returns
 * parsed `{ type, ... }` events plus the trailing partial line.
 */
export function parseNdjsonChunk(buffer, chunk = '') {
  const text = `${String(buffer || '')}${String(chunk || '')}`;
  const lines = text.split(/\r?\n/);
  let rest = lines.pop() || '';
  if (rest.length > MAX_NDJSON_BUFFER) rest = rest.slice(-MAX_NDJSON_BUFFER);
  const events = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // Skip malformed lines instead of aborting the stream.
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') events.push(parsed);
  }
  return { events, rest };
}

/** Text to append for a progress event; '' for other event types. */
export function streamProgressText(event) {
  if (!event || event.type !== 'progress') return '';
  return sanitizeProgressText(event.text);
}

export function buildDecisionAnswerPayload(optionId, text) {
  return { optionId: String(optionId || ''), text: String(text || '').trim().slice(0, 500), actor: 'ui' };
}

export function plannerProviderLabel(name, statusEntry) {
  const base = name === 'workbuddy' ? 'WorkBuddy AI (CodeBuddy)' : 'ZCode CLI';
  if (!statusEntry) return base;
  return statusEntry.available ? `${base} · 可用` : `${base} · 未检测到`;
}

export function pickDefaultProjectPath(statePayload) {
  if (!statePayload) return '';
  const panes = Array.isArray(statePayload.panes) ? statePayload.panes : [];
  const active = panes.find((pane) => pane.projectPath && !pane.remote) || panes.find((pane) => pane.cwd);
  return String(active?.projectPath || active?.cwd || statePayload.defaultCwd || '').trim();
}
