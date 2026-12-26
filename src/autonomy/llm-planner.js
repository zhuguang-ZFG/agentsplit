import fs from 'node:fs';
import { runExternalAgent } from '../external-agents.js';
import { createProtocolError } from '../protocol.js';
import { normalizePlan } from './plan-schema.js';
import { validatePlan } from './plan-validator.js';

export const LLM_PLANNER_PROVIDERS = ['workbuddy', 'zcode'];
const MAX_PROMPT_CHARS = 7600; // runExternalAgent hard limit is 8000.
const MAX_JSON_PARSE_CHARS = 2 * 1024 * 1024;
const MAX_PROGRESS_CHARS = 400;
const MAX_PROGRESS_EVENTS = 240;
const PROGRESS_HEARTBEAT_MS = 5000;

export function normalizePlannerProvider(value, fallback = 'workbuddy') {
  const name = String(value || '').trim().toLowerCase();
  if (!name) return LLM_PLANNER_PROVIDERS.includes(fallback) ? fallback : 'workbuddy';
  if (!LLM_PLANNER_PROVIDERS.includes(name)) {
    throw createProtocolError('INVALID_ARGUMENTS', `规划模型来源须为 ${LLM_PLANNER_PROVIDERS.join(' / ')}`, 400);
  }
  return name;
}

/** Extract human/assistant text from CLI output (string, {result}, {content}, Claude blocks, or JSONL arrays). */
export function extractAssistantText(rawOutput) {
  if (typeof rawOutput === 'string') return rawOutput;
  if (!rawOutput || typeof rawOutput !== 'object') return '';
  if (Array.isArray(rawOutput)) {
    const parts = rawOutput.map((item) => extractAssistantText(item)).filter(Boolean);
    return parts.join('\n');
  }
  if (typeof rawOutput.result === 'string') return rawOutput.result;
  if (typeof rawOutput.text === 'string') return rawOutput.text;
  if (typeof rawOutput.content === 'string') return rawOutput.content;
  if (Array.isArray(rawOutput.content)) {
    return rawOutput.content
      .map((part) => (typeof part === 'string' ? part : part?.type === 'text' || !part?.type ? String(part?.text || '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (rawOutput.message) {
    const nested = extractAssistantText(rawOutput.message);
    if (nested) return nested;
  }
  if (Array.isArray(rawOutput.steps)) return JSON.stringify(rawOutput);
  return '';
}

/** Parse the first JSON object in text, tolerating markdown fences and surrounding prose. */
export function extractJsonObject(text) {
  const source = String(text || '').slice(0, MAX_JSON_PARSE_CHARS).trim();
  if (!source) throw createProtocolError('LLM_OUTPUT_INVALID', '模型未返回任何文本内容', 502);

  const direct = (() => {
    try { return JSON.parse(source); } catch { return null; }
  })();
  if (direct && typeof direct === 'object') return direct;

  const fenced = [...source.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)].map((m) => m[1].trim());
  for (const block of fenced) {
    try {
      const parsed = JSON.parse(block);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Try next fenced block or balanced scan below.
    }
  }

  // Balanced-brace scan that ignores braces inside JSON strings.
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        const slice = source.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && (Array.isArray(parsed.steps) || Array.isArray(parsed.plan?.steps))) return parsed;
        } catch {
          // Continue scanning for the next candidate object.
        }
        start = -1;
      }
    }
  }
  throw createProtocolError('LLM_OUTPUT_INVALID', '未能从模型输出中解析出包含 steps 的 JSON 对象', 502);
}

export function parsePlanFromOutput(rawOutput) {
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput) && Array.isArray(rawOutput.steps)) {
    return rawOutput;
  }
  if (rawOutput && typeof rawOutput === 'object' && Array.isArray(rawOutput.plan?.steps)) {
    return rawOutput.plan;
  }
  const parsed = extractJsonObject(extractAssistantText(rawOutput));
  if (Array.isArray(parsed.plan?.steps) && !Array.isArray(parsed.steps)) return parsed.plan;
  return parsed;
}

function listProjectTopEntries(projectPath) {
  try {
    const skip = new Set(['node_modules', '.git', 'release', 'dist', 'build', '.cache']);
    return fs.readdirSync(projectPath, { withFileTypes: true })
      .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name)
      .filter((name) => !skip.has(name.replace(/\/$/, '')))
      .slice(0, 80);
  } catch {
    return [];
  }
}

/** One display-safe progress line: no control characters, single line, bounded length. */
export function sanitizeProgressText(value, maxChars = MAX_PROGRESS_CHARS) {
  const limit = Math.max(1, Math.trunc(Number(maxChars) || MAX_PROGRESS_CHARS));
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/**
 * Progress reporter for the live planning overlay. `onProgress(text)` receives
 * one sanitized plain-text line per event; every line is emitted at most once
 * (consecutive duplicates are dropped) and the total is capped.
 */
export function createProgressReporter(onProgress, { maxEvents = MAX_PROGRESS_EVENTS, maxChars = MAX_PROGRESS_CHARS } = {}) {
  const enabled = typeof onProgress === 'function';
  let count = 0;
  let last = '';
  let bytes = 0;
  const pending = new Map();
  const emit = (text) => {
    if (!enabled || count >= maxEvents) return;
    const clean = sanitizeProgressText(text, maxChars);
    if (!clean || clean === last) return;
    last = clean;
    count += 1;
    try {
      onProgress(clean);
    } catch {
      // A broken live consumer must never break planning.
    }
  };
  const feed = (stream, chunk) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
    if (!text) return;
    bytes += text.length;
    const buffer = `${pending.get(stream) || ''}${text}`;
    const lines = buffer.split(/\r\n|\r|\n/);
    pending.set(stream, lines.pop() || '');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length < 2) continue;
      if (/^[[{]/.test(trimmed)) {
        emit(`[${stream}] 已接收结构化输出 ${trimmed.length} 字节，结束后统一解析`);
      } else {
        emit(`[${stream}] ${trimmed}`);
      }
    }
  };
  return {
    emit,
    feed,
    bytes: () => bytes,
    /** Flush buffered partial lines when a CLI call ends. */
    flush: () => {
      for (const [stream, rest] of pending) {
        const trimmed = String(rest || '').trim();
        if (trimmed.length >= 2) emit(`[${stream}] ${trimmed}`);
      }
      pending.clear();
    },
  };
}

const PROMPT_SCHEMA_HINT = `{
  "steps": [
    {
      "id": "s1",
      "title": "简短步骤名",
      "spec": "具体做什么、边界与注意事项",
      "deps": [],
      "scope": { "paths": ["src/..."], "forbidden": [] },
      "acceptance": { "commands": ["npm test"], "manualGate": false },
      "isolation": "shared",
      "risk": "low",
      "estimateUsd": 0.5,
      "preferredAgent": ""
    }
  ],
  "openQuestions": []
}`;

/** Build the planner prompt. `feedback` carries previous validation errors on retry; `extraContext` carries repo/replan facts. */
export function buildPlannerPrompt(goal, { verifyCommands = [], topEntries = [], feedback = '', extraContext = '', extraRules = '' } = {}) {
  const budget = Number(goal.constraints?.budgetUsd) || 0;
  const forbidden = Array.isArray(goal.constraints?.forbiddenPaths) ? goal.constraints.forbiddenPaths : [];
  const checks = verifyCommands.length ? verifyCommands.join(' / ').slice(0, 800) : '（未检测到标准脚本，可填 node --version 等安全的只读检查命令）';
  const cleanFeedback = String(feedback || '').trim().slice(0, 1800);
  const tailFor = (text) => (text ? `\n\n## 上一次输出未通过校验，请修正后重新输出完整 JSON\n${text}` : '');
  const forbiddenText = (forbidden.join(', ').length > 500 ? `${forbidden.join(', ').slice(0, 500)}…` : forbidden.join(', '));
  const topText = topEntries.join(' ').slice(0, 500);
  const cleanExtraRules = String(extraRules || '').trim().slice(0, 1200);
  const integration = goal.policy?.integration && typeof goal.policy.integration === 'object' ? goal.policy.integration : null;
  const integrationBranch = integration && typeof integration.branch === 'string' ? integration.branch.trim().slice(0, 100) : '';
  const integrationBase = integration && typeof integration.base === 'string' ? integration.base.trim().slice(0, 100) : '';
  const integrationText = integrationBranch
    ? `集成方式：合并到集成分支 ${integrationBranch}${integrationBase ? `（基于 ${integrationBase}）` : ''}${integration?.openPr ? '，合并后创建 PR' : '，仅本地合并、不推送远端'}；步骤不得包含 git push --force、直接改保护分支或删除目录。`
    : '';
  const compose = (briefSlice, extraSlice) => [
    '你是软件项目的任务规划器。只输出一个 JSON 对象，不要输出解释文字，不要使用工具修改任何文件。',
    '## 目标',
    `标题：${String(goal.title || '').slice(0, 200)}`,
    briefSlice ? `背景与要求：${briefSlice}${String(goal.brief || '').length > briefSlice.length ? '（背景过长已截断）' : ''}` : '',
    `工程目录：${goal.projectPath}`,
    budget > 0 ? `预算上限：$${budget}（所有步骤 estimateUsd 之和 ×1.5 不得超过预算）` : '',
    forbidden.length ? `禁止修改路径（任何步骤 scope.paths 都不得包含或重叠这些路径）：${forbiddenText}` : '',
    `工程推荐验收命令：${checks}`,
    topText ? `工程顶层条目（参考用于规划 scope.paths）：${topText}` : '',
    extraSlice ? `## 补充上下文（仓库地图 / 运行现状）\n${extraSlice}` : '',
    integrationText,
    '## 规划规则',
    '1. 输出 2–12 个可执行步骤，id 用 s1、s2…，deps 填前置步骤 id 数组（表示依赖 DAG，不得循环依赖）。',
    '2. 修改代码的步骤必须写 acceptance.commands（优先选上面的推荐验收命令，且命令必须安全只读，禁止 git push/reset 等）；纯分析调研步骤可设 acceptance.manualGate=true 与 commands:[]。',
    '3. 每个步骤 scope.paths 填工程内相对路径数组（如 ["src/server.js"] 或 ["src/autonomy"]），不要填绝对路径或 ..；不同并行步骤尽量不要改同一批文件，若重叠请显式加 deps 串行。',
    '4. 会修改同一批文件的步骤 isolation 建议填 worktree，纯阅读或轻量步骤填 shared。risk 取 low/medium/high，estimateUsd 为预估美元成本数字。',
    '5. openQuestions 放仍需人类拍板的问题（没有则空数组），不要用步骤假装已回答。',
    cleanExtraRules ? `## 本轮附加要求（优先级最高，覆盖上面冲突的默认条数等说明）\n${cleanExtraRules}` : '',
    '## 输出 JSON 结构',
    PROMPT_SCHEMA_HINT,
  ].filter(Boolean).join('\n');

  // Shrink free-text brief, extra context and retry feedback before ever
  // cutting rules or the JSON schema block.
  let briefChars = 3000;
  let extraChars = 3200;
  let feedbackChars = cleanFeedback.length;
  const briefSource = String(goal.brief || '');
  const extraSource = String(extraContext || '');
  let prompt = '';
  for (let pass = 0; pass < 16; pass += 1) {
    prompt = `${compose(briefSource.slice(0, briefChars), extraSource.slice(0, extraChars))}${tailFor(cleanFeedback.slice(0, feedbackChars))}`;
    if (prompt.length <= MAX_PROMPT_CHARS) break;
    const overflow = prompt.length - MAX_PROMPT_CHARS + 40;
    const shrink = (value, amount) => Math.max(0, value - Math.ceil(amount / 3));
    briefChars = shrink(briefChars, overflow);
    extraChars = shrink(extraChars, overflow);
    feedbackChars = shrink(feedbackChars, overflow);
  }
  // The schema/rules block fits on its own; this guard only trims pathological
  // goal metadata while keeping the final segment intact.
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(-MAX_PROMPT_CHARS) : prompt;
}

/** Fill missing acceptance commands with project defaults when possible, then run schema validation. */
export function normalizeLlmCandidate(rawPlan, verifyCommands = []) {
  const source = rawPlan && typeof rawPlan === 'object' ? rawPlan : {};
  const defaults = (Array.isArray(verifyCommands) ? verifyCommands : []).filter(Boolean).slice(0, 2);
  const rawSteps = Array.isArray(source.steps) ? source.steps : [];
  const steps = rawSteps.map((step) => {
    if (!step || typeof step !== 'object') return step;
    const acceptance = step.acceptance && typeof step.acceptance === 'object' && !Array.isArray(step.acceptance)
      ? { ...step.acceptance }
      : { commands: Array.isArray(step.acceptance) ? step.acceptance : [] };
    const hasCommands = Array.isArray(acceptance.commands) && acceptance.commands.length > 0;
    if (!hasCommands && !acceptance.manualGate && defaults.length) {
      acceptance.commands = defaults;
    }
    return { ...step, acceptance };
  });
  return normalizePlan({ steps, openQuestions: source.openQuestions || [] });
}

function describeFailure(result, provider) {
  if (result?.timedOut) return `${provider} 无头规划超时`;
  if (result?.cancelled) return `${provider} 无头规划已取消`;
  const detail = String(result?.error || result?.hint || (typeof result?.output === 'string' ? result.output.slice(0, 200) : '') || result?.stderr || '').trim();
  return `${provider} 无头调用失败${detail ? `：${detail.slice(0, 300)}` : ''}`;
}

/**
 * Run a headless model planner (WorkBuddy / ZCode) in read-only plan mode, extract
 * a JSON plan, and validate it. Retries with validation feedback on failure.
 * Never silently returns a template plan as if it were LLM-authored.
 *
 * `onProgress(text)` receives one sanitized plain-text line per real event:
 * the real CLI stdout/stderr tapped while it runs, plus attempt/validation
 * milestones. Duplicate consecutive lines are dropped; nothing is invented.
 */
export async function runLlmPlan({
  goal,
  verifyCommands = [],
  provider: providerInput,
  timeoutMs = 180000,
  maxRetries = 1,
  model = '',
  autoSerialize = true,
  env = process.env,
  configDir,
  signal,
  runExternal,
  extraContext = '',
  extraRules = '',
  validatePlanFn = null,
  onProgress = null,
} = {}) {
  if (!goal || !goal.projectPath) throw createProtocolError('INVALID_ARGUMENTS', '缺少目标工程目录');
  const provider = normalizePlannerProvider(providerInput, env.AGENTSPLIT_LLM_PLANNER || 'workbuddy');
  const perCallTimeout = Math.max(5000, Math.min(600000, Math.trunc(Number(timeoutMs) || 180000)));
  const retries = Math.max(0, Math.min(3, Math.trunc(Number(maxRetries) || 0)));
  const topEntries = listProjectTopEntries(goal.projectPath);
  const runner = runExternal || ((name, input, options) => runExternalAgent(name, input, { ...options, env, configDir }));

  const startedAt = Date.now();
  const attempts = [];
  let feedback = '';
  const progress = createProgressReporter(onProgress);
  const totalAttempts = retries + 1;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    progress.emit(`第 ${attempt + 1}/${totalAttempts} 次尝试：${provider} 只读 plan 模式生成计划`);
    const prompt = buildPlannerPrompt(goal, { verifyCommands, topEntries, feedback, extraContext, extraRules });
    progress.emit(`提示词已发送（${prompt.length} 字符），等待 ${provider} 返回…`);
    const input = provider === 'workbuddy'
      ? { prompt, cwd: goal.projectPath, timeoutMs: perCallTimeout, permissionMode: 'plan', ...(model ? { model: String(model).slice(0, 100) } : {}) }
      : { prompt, cwd: goal.projectPath, timeoutMs: perCallTimeout, mode: 'plan' };

    try {
      const callStarted = Date.now();
      let heartbeat = null;
      if (typeof onProgress === 'function') {
        heartbeat = setInterval(() => {
          progress.emit(`仍在等待 ${provider} 输出… 已用 ${Math.round((Date.now() - callStarted) / 1000)}s`);
        }, PROGRESS_HEARTBEAT_MS);
        heartbeat.unref?.();
      }
      let result;
      try {
        result = await runner(provider, input, {
          signal,
          onOutput: (chunk, stream) => progress.feed(stream === 'stderr' ? 'stderr' : 'stdout', chunk),
        });
      } finally {
        clearInterval(heartbeat);
        progress.flush();
      }
      if (!result || !result.ok) throw createProtocolError('LLM_PROVIDER_ERROR', describeFailure(result, provider), 502);
      progress.emit(`模型返回（${Date.now() - callStarted}ms，输出 ${progress.bytes()} 字节），正在解析 JSON 计划…`);
      const rawPlan = parsePlanFromOutput(result.output);
      const normalized = normalizeLlmCandidate(rawPlan, verifyCommands);
      const validation = validatePlanFn
        ? validatePlanFn(normalized, { budgetUsd: goal.constraints?.budgetUsd, forbiddenPaths: goal.constraints?.forbiddenPaths })
        : validatePlan(normalized, {
          budgetUsd: goal.constraints?.budgetUsd,
          forbiddenPaths: goal.constraints?.forbiddenPaths,
          autoSerialize,
        });
      if (!validation.ok) {
        const err = new Error(validation.errors.map((item) => item.message).slice(0, 8).join('；'));
        err.code = 'PLAN_INVALID';
        throw err;
      }
      attempts.push({ attempt: attempt + 1, ok: true });
      progress.emit(`计划已通过校验：${validation.plan.steps.length} 步，预估成本 $${(Number(validation.estimateUsd) || 0).toFixed(2)}`);
      return {
        plan: validation.plan,
        provider,
        model: model ? String(model) : '',
        planner: `llm:${provider}`,
        durationMs: Date.now() - startedAt,
        attempts: attempt + 1,
        warnings: validation.warnings || [],
        estimateUsd: validation.estimateUsd || 0,
      };
    } catch (error) {
      const message = String(error?.message || error || '未知错误').slice(0, 800);
      attempts.push({ attempt: attempt + 1, ok: false, code: error?.code || 'LLM_PLAN_FAILED', error: message });
      progress.emit(`本次尝试未通过：${message}`);
      if (signal?.aborted) {
        progress.emit('规划已取消');
        throw createProtocolError('LLM_PLAN_FAILED', `${provider} 规划已取消`, 502, { provider, attempts, cancelled: true });
      }
      feedback = `错误码：${error?.code || 'PLAN_INVALID'}\n问题：${message}\n请严格遵守 JSON 结构与路径/验收/预算规则，只输出修正后的 JSON。`;
      if (attempt < retries) progress.emit(`将把校验错误反馈给模型重试（还剩 ${retries - attempt} 次）`);
    }
  }

  throw createProtocolError(
    'LLM_PLAN_FAILED',
    `${provider} 规划在 ${attempts.length} 次尝试后仍未产出合法计划：${attempts.at(-1)?.error || '未知错误'}`,
    502,
    { provider, attempts },
  );
}
