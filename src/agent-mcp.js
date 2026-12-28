import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveAgentServer } from './agent-discovery.js';
import { prepareAgentMcpConfig, resolveAgentConfigDir } from './agent-mcp-config.js';
import { appendAudit } from './audit.js';
import { SERVER_INSTRUCTIONS } from './mcp-instructions.js';
import { EXTRA_MCP_TOOLS } from './mcp-extra-tools.js';
import { filterToolsForProfile, isToolAllowedForProfile } from './capabilities/profiles.js';
import { describeExternalAgents, runExternalAgent, WORKBUDDY_PERMISSION_MODES, ZCODE_MODES } from './external-agents.js';
import { attentionEvent } from '../public/src/attention-event.js';
import { comparisonTarget, isAvailableAgent } from '../public/src/comparison-target.js';
import { activeTaskHandoffPrefix } from './agents/delegation-handoff.js';
import { waitForSpawnedAgentReady } from './agent-pane-readiness.js';
import { budgetIndeterminateMessage } from './project-budgets.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.resolve(MODULE_DIR, '../package.json'), 'utf8')).version;

// Legacy (initialize handshake) revisions we accept, newest first. The
// handshake-less 2026-07-28 revision can also call tools directly; we expose
// server/discover for it and stay stateless on tools/list and tools/call.
const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_VERSIONS = [...LEGACY_PROTOCOL_VERSIONS, '2026-07-28'];


function toolError(message, status, code = 'INVALID_ARGUMENTS') {
  return Object.assign(new Error(message), { status, code });
}

function budgetExceededError(status) {
  const parts = (status?.periods || [])
    .filter((item) => item.exceeded)
    .map((item) => `${item.label}已用 $${Number(item.spent).toFixed(6)} / 预算 $${Number(item.limit).toFixed(6)}`);
  return toolError(
    `工程预算已达上限：${parts.join('；') || '已超出预算'}。请由用户调整或清除预算；仅在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 后才允许 overrideBudget=true。`,
    409,
    'BUDGET_EXCEEDED',
  );
}

function budgetOverrideForbiddenError() {
  return toolError(
    '工程预算已达上限：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 后使用；请由用户调整或清除预算',
    409,
    'BUDGET_OVERRIDE_FORBIDDEN',
  );
}

function budgetOverrideEnabled(env) {
  return Boolean(env && env.AGENTSPLIT_ALLOW_BUDGET_OVERRIDE === '1');
}

function optionalString(args, key, max = 4000) {
  const value = args?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw toolError(`${key} 必须是字符串`);
  if (value.length > max) throw toolError(`${key} 超过 ${max} 字符`);
  return value;
}

function requireString(args, key, max = 4000) {
  const value = optionalString(args, key, max);
  if (value === undefined || !value.length) throw toolError(`${key} 必须是非空字符串`);
  return value;
}

function optionalInteger(args, key, { min, max }) {
  const value = args?.[key];
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) throw toolError(`${key} 必须是 ${min}–${max} 的整数`);
  return value;
}

function requireInteger(args, key, opts) {
  const value = optionalInteger(args, key, opts);
  if (value === undefined) throw toolError(`${key} 必须是整数`);
  return value;
}

function requireStringArray(args, key, { min = 0, max = 100 } = {}) {
  const value = args?.[key];
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw toolError(`${key} 必须是 ${min}–${max} 项的数组`);
  }
  if (value.some((item) => typeof item !== 'string' || !item)) throw toolError(`${key} 只能包含非空字符串`);
  return value;
}

const FINDING_SEVERITIES = ['P0', 'P1', 'P2', 'P3'];
const REVIEW_VERDICTS = ['approved', 'changes_requested'];
const DECISION_VERDICTS = ['approved', 'returned'];
const FINDING_STATUSES = ['open', 'resolved', 'all'];

const FINDING_SCHEMA = {
  type: 'object',
  properties: {
    severity: { type: 'string', enum: FINDING_SEVERITIES },
    text: { type: 'string', maxLength: 1000 },
  },
  required: ['severity', 'text'],
  additionalProperties: false,
};

const DECISION_SCHEMA = {
  type: 'object',
  properties: {
    findingId: { type: 'string', maxLength: 200 },
    verdict: { type: 'string', enum: DECISION_VERDICTS },
    summary: { type: 'string', maxLength: 1000 },
  },
  required: ['findingId', 'verdict'],
  additionalProperties: false,
};

function reviewFindings(value, label = 'findings') {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) throw toolError(`${label} 必须是 0–50 项的数组`);
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw toolError(`${label}[${index}] 必须是对象`);
    if (!FINDING_SEVERITIES.includes(item.severity)) throw toolError(`${label}[${index}].severity 必须是 P0–P3`);
    if (typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1000) {
      throw toolError(`${label}[${index}].text 必须是 1–1000 字符`);
    }
    return { severity: item.severity, text: item.text };
  });
}

function reviewDecisions(value, label = 'decisions', { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw toolError(`${label} 必须是 0–100 项的数组`);
    return [];
  }
  if (!Array.isArray(value) || value.length > 100) throw toolError(`${label} 必须是 0–100 项的数组`);
  const seen = new Set();
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw toolError(`${label}[${index}] 必须是对象`);
    if (typeof item.findingId !== 'string' || !item.findingId || item.findingId.length > 200) {
      throw toolError(`${label}[${index}].findingId 无效`);
    }
    if (seen.has(item.findingId)) throw toolError(`${label} 包含重复的问题 ID`);
    seen.add(item.findingId);
    if (!DECISION_VERDICTS.includes(item.verdict)) throw toolError(`${label}[${index}].verdict 必须是 approved 或 returned`);
    const summary = optionalString(item, 'summary', 1000);
    if (summary !== undefined && !summary.trim()) throw toolError(`${label}[${index}].summary 不能为空`);
    return summary === undefined
      ? { findingId: item.findingId, verdict: item.verdict }
      : { findingId: item.findingId, verdict: item.verdict, summary };
  });
}

function requireReviewVerdict(args, key = 'verdict') {
  const value = optionalString(args, key, 40);
  if (!REVIEW_VERDICTS.includes(value)) throw toolError(`${key} 必须是 approved 或 changes_requested`);
  return value;
}

function optionalBoolean(args, key, fallback) {
  const value = args?.[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw toolError(`${key} 必须是布尔值`);
  return value;
}

// Flatten review findings across the board so agents can pick finding IDs
// without reading every task's review history.
function reviewRows(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const rows = [];
  for (const task of tasks) {
    for (const review of task.reviews || []) {
      for (const finding of review.findings || []) {
        const fix = finding.fixTaskId ? byId.get(finding.fixTaskId) : undefined;
        rows.push({
          taskId: task.id,
          taskTitle: task.title,
          reviewId: review.id,
          round: review.round,
          findingId: finding.id,
          severity: finding.severity,
          text: finding.text,
          fixTaskId: finding.fixTaskId || '',
          fixStatus: fix?.status || '',
          resolvedAt: finding.resolvedAt || '',
          checks: Array.isArray(finding.checks) ? finding.checks : [],
        });
      }
    }
  }
  return rows;
}

function fixTaskFor(data, { taskId, reviewId, findingId }) {
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const linked = (task) => task?.reviewSource?.taskId === taskId &&
    task.reviewSource.reviewId === reviewId && task.reviewSource.findingId === findingId;
  return tasks.find(linked) ||
    tasks.find((task) => task.id !== taskId && task.reviewSource?.findingId === findingId) || null;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toolError('请求已取消', undefined, 'CANCELLED'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(toolError('请求已取消', undefined, 'CANCELLED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function samePath(a, b) {
  if (!a || !b) return false;
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function inside(parent, child) {
  if (!parent || !child) return false;
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function paneInProject(pane, projectPath) {
  return samePath(pane.projectPath, projectPath) || inside(projectPath, pane.cwd);
}

function paneSummary(pane) {
  return {
    id: pane.id,
    title: pane.title,
    cwd: pane.cwd,
    projectPath: pane.projectPath || null,
    agent: pane.agent
      ? { id: pane.agent.id, name: pane.agent.name, source: pane.agent.source, via: pane.agent.via }
      : null,
    status: pane.status,
    statusSource: pane.statusSource || null,
    statusMessage: pane.statusMessage || null,
    programStatus: pane.programStatus || null,
    programStatusChildren: Array.isArray(pane.programStatusChildren) ? pane.programStatusChildren : [],
    running: pane.running,
    exitCode: pane.exitCode,
    inputLocked: pane.inputLocked === true,
    mcpWarning: pane.mcpWarning || null,
    remote: pane.remote || null,
    session: pane.agentSession ? { id: pane.agentSession.id || null, path: pane.agentSession.path || null } : null,
    pid: pane.pid,
    createdAt: pane.createdAt,
    restarts: pane.restarts,
    stateChangedAt: pane.stateChangedAt,
    commandFailure: pane.commandFailure || null,
    idleAgent: isAvailableAgent(pane),
    target: pane.agent ? comparisonTarget(pane) : null,
  };
}

function paneMatches(pane, until) {
  switch (until) {
    case 'working':
      return Boolean(pane.running) && pane.status === 'working';
    case 'blocked':
      return Boolean(pane.running) && pane.status === 'blocked';
    case 'idle':
      // OSC 7501 maps error to status idle but exposes programStatus.state
      // 'error'; that pane failed and must not satisfy an idle wait.
      return Boolean(pane.running) && pane.status === 'idle' &&
        !(pane.statusSource === 'program-status' && pane.programStatus?.state === 'error');
    case 'stopped':
      return !pane.running;
    case 'attention':
      return attentionEvent(pane) !== null;
    default:
      return false;
  }
}

// Event-driven pane watcher backed by GET /api/panes/:id/wait, which holds
// the request until the pane's meta version changes (or the timeout elapses).
// Falls back transparently to /api/state polling against servers that do not
// implement the long-poll endpoint.
function createPaneWatcher(api, paneId, { pollMs = 500 } = {}) {
  let legacy = false;
  let version = null;
  const path = `/api/panes/${encodeURIComponent(paneId)}/wait`;
  const findPane = (state) => (state.panes || []).find((item) => item.id === paneId) || null;
  return {
    async initial(timeoutMs = 0) {
      const opts = timeoutMs > 0 ? { timeoutMs: Math.max(50, Math.ceil(timeoutMs)) } : {};
      if (!legacy) {
        try {
          const data = await api('GET', path, { query: { timeoutMs: 0 }, ...opts });
          version = Number.isInteger(data?.version) ? data.version : 0;
          return data?.pane || null;
        } catch (error) {
          if (error?.status !== 404) throw error;
          legacy = true;
        }
      }
      return findPane(await api('GET', '/api/state', opts));
    },
    async next(waitMs, signal) {
      if (legacy) {
        await delay(Math.max(50, Math.min(pollMs, waitMs)), signal);
        return { pane: findPane(await api('GET', '/api/state')), changed: true };
      }
      const holdMs = Math.max(1, Math.min(600000, Math.ceil(waitMs)));
      const data = await api('GET', path, {
        query: { since: version, timeoutMs: holdMs },
        timeoutMs: holdMs + 1000,
      });
      version = Number.isInteger(data?.version) ? data.version : version;
      return { pane: data?.pane || null, changed: data?.changed === true, timedOut: data?.timedOut === true };
    },
  };
}

async function releaseIdleAgentClaim(server, paneId, claimToken, fetchImpl = fetch) {
  if (!server?.baseUrl || typeof claimToken !== 'string' || !claimToken) return;
  const headers = { 'Content-Type': 'application/json' };
  if (server.token) headers.Authorization = `Bearer ${server.token}`;
  try {
    await fetchImpl(`${server.baseUrl}/api/panes/${encodeURIComponent(paneId)}/release-claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ claimToken }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Best-effort: the claim also expires with its TTL.
  }
}

function createApi(server, fetchImpl = fetch, signal = null) {
  return async function api(method, pathname, { query, body, timeoutMs = 30000 } = {}) {
    const url = new URL(pathname, `${server.baseUrl}/`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      }
    }
    const headers = { 'X-AgentSplit-Client': 'mcp' };
    if (server.token) headers.Authorization = `Bearer ${server.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let response;
    let text;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw toolError('请求已取消', undefined, 'CANCELLED');
      throw Object.assign(new Error(`无法连接 AgentSplit：${error?.message || error}`), { code: 'UNREACHABLE' });
    }
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 4000) };
    }
    if (!response.ok) {
      const error = new Error(data?.error || `HTTP ${response.status}`);
      error.status = response.status;
      if (data?.code) error.code = data.code;
      error.details = data;
      throw error;
    }
    return data;
  };
}

const paneIdSchema = { type: 'string', description: 'Pane id from list_panes, e.g. "p1".' };
const SINGLE_LINE_CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

const BASE_MCP_TOOLS = [
  {
    name: 'list_panes',
    description: 'List AgentSplit panes with agent identity, status (working/blocked/idle), cwd, project, session, input lock, MCP injection warning and dispatch target. Call this before delegating: panes with idleAgent=true are safe idle local agent targets for delegate_prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Only return panes whose projectPath matches or whose cwd is inside this absolute directory.' },
      },
      additionalProperties: false,
    },
    handler: async (args, { server, api }) => {
      const state = server.state || (await api('GET', '/api/state'));
      const projectPath = optionalString(args, 'projectPath', 2048);
      let panes = (state.panes || []).map(paneSummary);
      if (projectPath) panes = panes.filter((pane) => paneInProject(pane, projectPath));
      return {
        version: state.version,
        platform: state.platform,
        defaultCwd: state.defaultCwd,
        configDir: state.configDir,
        maxPanes: state.maxPanes,
        panes,
      };
    },
  },
  {
    name: 'read_pane',
    description: 'Read recent plain-text terminal output from a pane (scrollback tail + visible rows). Useful for observing another agent or a running command.',
    inputSchema: {
      type: 'object',
      properties: {
        paneId: paneIdSchema,
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Buffer rows ending at the last nonblank row (default 120). Blank rows within the output count.' },
      },
      required: ['paneId'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const paneId = requireString(args, 'paneId', 200);
      const lines = optionalInteger(args, 'lines', { min: 1, max: 2000 }) ?? 120;
      return api('GET', `/api/panes/${encodeURIComponent(paneId)}/screen`, { query: { lines } });
    },
  },
  {
    name: 'send_input',
    description: 'Write text or key sequences to a pane terminal (for example a prompt for a peer agent). submit=true appends Enter (\\r). Refuses locked, stopped or missing panes.',
    inputSchema: {
      type: 'object',
      properties: {
        paneId: paneIdSchema,
        data: { type: 'string', minLength: 1, maxLength: 100000, description: 'Raw terminal input; may contain control characters such as \\u0003 for Ctrl+C.' },
        submit: { type: 'boolean', description: 'Append Enter (\\r) unless data already ends with \\r. Default false.' },
      },
      required: ['paneId', 'data'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const paneId = requireString(args, 'paneId', 200);
      const data = requireString(args, 'data', 100000);
      return api('POST', `/api/panes/${encodeURIComponent(paneId)}/input`, { body: { data, submit: args?.submit === true } });
    },
  },
  {
    name: 'spawn_pane',
    description: 'Start a new terminal pane, for example adapterId "claude", "codex", "opencode", "pi", "omp", "shell". Returns the created pane metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        adapterId: { type: 'string', description: 'Agent or shell adapter id (default "shell").' },
        cwd: { type: 'string', description: 'Working directory (absolute). Defaults to projectPath when omitted.' },
        projectPath: { type: 'string', description: 'Project directory to associate with the pane.' },
        title: { type: 'string', maxLength: 80 },
        initialCommand: { type: 'string', maxLength: 2000, description: 'Command to run in a local shell pane instead of the default adapter command (shell only; not with remote).' },
        shellProfileId: { type: 'string' },
        remote: {
          type: 'object',
          description: 'Optional remote shell target (adapterId must be shell): SSH host with optional remote cwd, or Docker container with optional workdir/shell/user.',
          properties: {
            kind: { type: 'string', enum: ['ssh', 'docker'] },
            host: { type: 'string' },
            user: { type: 'string' },
            port: { type: 'integer', minimum: 1, maximum: 65535 },
            identityFile: { type: 'string' },
            cwd: { type: 'string', description: 'SSH remote absolute directory, e.g. /srv/app.' },
            container: { type: 'string' },
            shell: { type: 'string' },
            workdir: { type: 'string' },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        cols: { type: 'integer', minimum: 20, maximum: 400 },
        rows: { type: 'integer', minimum: 5, maximum: 200 },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = {};
      for (const key of ['adapterId', 'cwd', 'projectPath', 'title', 'initialCommand', 'shellProfileId']) {
        const value = optionalString(args, key, key === 'initialCommand' ? 2000 : 2048);
        if (value !== undefined) body[key] = value;
      }
      body.adapterId = body.adapterId || 'shell';
      if (body.title !== undefined && body.title.trim().length > 80) {
        throw toolError('title 超过 80 字符');
      }
      if (args?.remote !== undefined) {
        if (!args.remote || typeof args.remote !== 'object' || Array.isArray(args.remote)) {
          throw toolError('remote 必须是对象');
        }
        if (body.adapterId !== 'shell') {
          throw toolError('remote 仅支持 shell 窗格', 400, 'REMOTE_REQUIRES_SHELL');
        }
        if (body.initialCommand && body.initialCommand.trim()) {
          throw toolError('远程窗格不支持 initialCommand', 400, 'INITIAL_COMMAND_UNSUPPORTED');
        }
        body.remote = args.remote;
      }
      if (body.initialCommand && body.adapterId !== 'shell') {
        throw toolError('仅 shell 窗格支持 initialCommand', 400, 'INITIAL_COMMAND_UNSUPPORTED');
      }
      if (!body.cwd && body.projectPath) body.cwd = body.projectPath;
      const cols = optionalInteger(args, 'cols', { min: 20, max: 400 });
      const rows = optionalInteger(args, 'rows', { min: 5, max: 200 });
      if (cols !== undefined) body.cols = cols;
      if (rows !== undefined) body.rows = rows;
      return api('POST', '/api/panes', { body });
    },
  },
  {
    name: 'close_pane',
    description: 'Terminate and remove a pane. This kills the pane process tree.',
    inputSchema: {
      type: 'object',
      properties: { paneId: paneIdSchema },
      required: ['paneId'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const paneId = requireString(args, 'paneId', 200);
      return api('DELETE', `/api/panes/${encodeURIComponent(paneId)}`);
    },
  },
  {
    name: 'wait_for_pane',
    description: 'Wait until a pane reaches a state: working, blocked (asks for input/approval), idle, stopped (exited), or attention (blocked/error/failed command/non-zero exit). Uses the event-driven /api/panes/:id/wait long-poll (falling back to /api/state polling on older servers) and returns as soon as the pane changes or timeoutMs elapses. With requireChange=true the pane must first leave its current status/stateChangedAt before until can match, which avoids returning immediately after send_input while the status debounce is still pending.',
    inputSchema: {
      type: 'object',
      properties: {
        paneId: paneIdSchema,
        until: { type: 'string', enum: ['working', 'blocked', 'idle', 'stopped', 'attention'] },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 600000, description: 'Default 60000; 0 checks once.' },
        pollMs: { type: 'integer', minimum: 100, maximum: 5000, description: 'Fallback /api/state polling interval on older servers (default 500).' },
        requireChange: { type: 'boolean', description: 'Ignore the initial state; wait until status or stateChangedAt changes before matching until. Default false.' },
      },
      required: ['paneId', 'until'],
      additionalProperties: false,
    },
    handler: async (args, { api, signal }) => {
      const paneId = requireString(args, 'paneId', 200);
      const until = optionalString(args, 'until', 40);
      if (!['working', 'blocked', 'idle', 'stopped', 'attention'].includes(until)) {
        throw toolError('until 必须是 working / blocked / idle / stopped / attention 之一');
      }
      const timeoutMs = optionalInteger(args, 'timeoutMs', { min: 0, max: 600000 }) ?? 60000;
      const pollMs = optionalInteger(args, 'pollMs', { min: 100, max: 5000 }) ?? 500;
      const requireChange = args?.requireChange === true;
      const started = Date.now();
      const watcher = createPaneWatcher(api, paneId, { pollMs });
      let pane = await watcher.initial();
      if (!pane) throw toolError(`窗格不存在：${paneId}`, 404, 'PANE_NOT_FOUND');
      const initial = { status: pane.status, stateChangedAt: pane.stateChangedAt, running: pane.running };
      for (;;) {
        const changed = pane.status !== initial.status || pane.stateChangedAt !== initial.stateChangedAt || pane.running !== initial.running;
        const matched = paneMatches(pane, until) && (!requireChange || changed);
        const elapsedMs = Date.now() - started;
        if (matched || elapsedMs >= timeoutMs) {
          return { matched, until, changed, elapsedMs, pane: paneSummary(pane), attention: attentionEvent(pane) };
        }
        const step = await watcher.next(timeoutMs - elapsedMs, signal);
        if (!step.pane) throw toolError(`窗格不存在：${paneId}`, 404, 'PANE_NOT_FOUND');
        pane = step.pane;
      }
    },
  },
  {
    name: 'delegate_prompt',
    description: 'Delegate a self-contained single-line subtask to an idle local agent pane (idleAgent: true from list_panes): sends the prompt, waits for the agent to leave idle and settle, then returns its final terminal output. Use it when the user asks to hand off/parallelize work, another agent or model is better suited, or an independent subtask can run in parallel; keep quick reads/searches/edits in your own pane. Include goal, files/scope, constraints, acceptance criteria and required evidence. One call replaces send_input + wait_for_pane(requireChange: true) + read_pane. outcome is "idle" when the agent settled back to idle, "attention" when it blocked or reported an error (see attention), "stopped" when the pane exited, "closed" when the pane was removed, "unchanged" when its status never changed within startTimeoutMs, or "timeout" when it was still working at timeoutMs.',
    inputSchema: {
      type: 'object',
      properties: {
        paneId: paneIdSchema,
        prompt: { type: 'string', minLength: 1, maxLength: 6000, description: 'Single-line prompt (no line breaks or control characters).' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Maximum wait after sending (default 120000).' },
        startTimeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'How long to wait for the pane to leave idle before returning unchanged (default 15000).' },
        pollMs: { type: 'integer', minimum: 100, maximum: 5000, description: 'Fallback /api/state polling interval on older servers (default 500).' },
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Terminal lines to return as output (default 200).' },
        overrideBudget: { type: 'boolean', description: 'Only when the operator has set AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1; otherwise rejected with BUDGET_OVERRIDE_FORBIDDEN.' },
      },
      required: ['paneId', 'prompt'],
      additionalProperties: false,
    },
    handler: async (args, { api, signal, server, fetchImpl, env }) => {
      const paneId = requireString(args, 'paneId', 200);
      const prompt = requireString(args, 'prompt', 6000);
      if (!prompt.trim()) throw toolError('prompt 必须是非空字符串');
      if (SINGLE_LINE_CONTROL.test(prompt)) throw toolError('prompt 必须是单行文本，不能包含换行或控制字符');
      const timeoutMs = optionalInteger(args, 'timeoutMs', { min: 1000, max: 600000 }) ?? 120000;
      const startTimeoutMs = optionalInteger(args, 'startTimeoutMs', { min: 1000, max: 120000 }) ?? 15000;
      const pollMs = optionalInteger(args, 'pollMs', { min: 100, max: 5000 }) ?? 500;
      const lines = optionalInteger(args, 'lines', { min: 1, max: 2000 }) ?? 200;
      const state = await api('GET', '/api/state');
      const pane = (state.panes || []).find((item) => item.id === paneId);
      if (!pane) throw toolError(`窗格不存在：${paneId}`, 404, 'PANE_NOT_FOUND');
      if (!pane.running) throw toolError(`窗格未在运行：${paneId}`, 409, 'PANE_NOT_RUNNING');
      if (pane.inputLocked) throw toolError(`窗格输入已锁定：${paneId}`, 409, 'INPUT_LOCKED');
      if (!pane.agent) throw toolError(`窗格不是 Agent：${paneId}`, 409, 'PANE_NOT_AGENT');
      const remoteTrusted = pane.agent?.source === 'program-status'
        && (pane.programStatus?.state === 'idle' || pane.programStatus?.state === 'done');
      if (pane.remote && !remoteTrusted) throw toolError(`远程窗格不支持委派：${paneId}`, 409, 'PANE_REMOTE');
      if (pane.status !== 'idle') throw toolError(`窗格当前状态为 ${pane.status}，请先等待其空闲`, 409, 'PANE_BUSY');
      if (!isAvailableAgent(pane)) {
        throw toolError(`窗格不是可委派的本地空闲 Agent（idleAgent=false）：${paneId}`, 409, 'PANE_NOT_READY');
      }
      const budgetPath = pane.projectPath || pane.cwd || '';
      if (budgetPath) {
        const budget = await api('GET', '/api/project-budgets/check', { query: { path: budgetPath } });
        if (budget?.exceeded || budget?.indeterminate) {
          if (args?.overrideBudget !== true) throw (budget.exceeded ? budgetExceededError(budget) : toolError(budgetIndeterminateMessage(budget), 409, 'BUDGET_INDETERMINATE'));
          if (!budgetOverrideEnabled(env)) throw budgetOverrideForbiddenError();
        }
      }
      const initial = {
        status: pane.status,
        stateChangedAt: pane.stateChangedAt,
        running: pane.running,
        programState: pane.programStatus?.state || '',
        programUpdatedAt: pane.programStatus?.updatedAt ?? null,
      };
      // requireIdleAgent makes the server re-check the pane atomically and
      // claim it before writing so a concurrent delegation cannot interleave.
      const handoff = await activeTaskHandoffPrefix(api, paneId);
      const wirePrompt = `${handoff}${prompt}`;
      const sent = await api('POST', `/api/panes/${encodeURIComponent(paneId)}/input`, {
        body: { data: wirePrompt, submit: true, requireIdleAgent: true, claimTtlMs: startTimeoutMs + 5000 },
      });
      const started = Date.now();
      const watcher = createPaneWatcher(api, paneId, { pollMs });
      let outcome = 'timeout';
      let final = null;
      let next = null;
      try {
        next = await watcher.initial();
        for (;;) {
          if (!next) {
            outcome = 'closed';
            final = null;
            break;
          }
          final = next;
          const elapsedMs = Date.now() - started;
          if (!next.running) {
            outcome = 'stopped';
            break;
          }
          if (next.status === 'blocked') {
            outcome = 'attention';
            break;
          }
          const programState = next.statusSource === 'program-status' ? next.programStatus?.state || '' : '';
          if (programState === 'error') {
            outcome = 'attention';
            break;
          }
          const programUpdated = (next.programStatus?.updatedAt ?? null) !== initial.programUpdatedAt;
          const reportedDone = programState === 'done' && (programState !== initial.programState || programUpdated);
          if (reportedDone) {
            outcome = 'idle';
            break;
          }
          const changed = next.status !== initial.status || next.stateChangedAt !== initial.stateChangedAt ||
            next.running !== initial.running || programUpdated;
          if (changed) {
            if (next.status === 'idle') {
              outcome = 'idle';
              break;
            }
          } else if (elapsedMs >= startTimeoutMs) {
            outcome = 'unchanged';
            break;
          }
          if (elapsedMs >= timeoutMs) {
            outcome = 'timeout';
            break;
          }
          const limit = changed ? timeoutMs : Math.min(timeoutMs, startTimeoutMs);
          const step = await watcher.next(Math.max(50, limit - elapsedMs), signal);
          next = step.pane;
        }
      } catch (error) {
        // Releasing the claim lets the pane be delegated again immediately
        // (e.g. after the MCP caller cancels while the pane is still idle).
        await releaseIdleAgentClaim(server, paneId, sent?.claimToken, fetchImpl);
        throw error;
      }
      // The pane stayed idle (unchanged/timeout): release the claim now instead
      // of waiting for its TTL to expire.
      if (outcome === 'unchanged' || outcome === 'timeout') {
        await releaseIdleAgentClaim(server, paneId, sent?.claimToken, fetchImpl);
      }
      const finishedAt = Date.now();
      const elapsedMs = finishedAt - started;
      let screen = null;
      if (final) {
        try {
          screen = await api('GET', `/api/panes/${encodeURIComponent(paneId)}/screen`, { query: { lines } });
        } catch (error) {
          // The pane may close between the final state snapshot and the screen read.
          if (error?.status !== 404) throw error;
        }
      }
      const finalPane = screen?.pane || final;
      const result = {
        ok: outcome === 'idle',
        outcome,
        elapsedMs,
        bytes: sent.bytes,
        pane: finalPane ? paneSummary(finalPane) : null,
        attention: finalPane ? attentionEvent(finalPane) : null,
        output: screen?.text ?? '',
        totalLines: screen?.totalLines ?? 0,
        truncated: screen?.truncated ?? false,
      };
      const archiveProject = finalPane?.projectPath || finalPane?.cwd || pane.projectPath || pane.cwd || '';
      let archiveId = null;
      let archiveError = null;
      if (archiveProject) {
        const sourcePane = finalPane || pane;
        try {
          const archived = await api('POST', '/api/delegation-archive', {
            body: {
              projectPath: archiveProject,
              record: {
                at: finishedAt,
                projectPath: archiveProject,
                prompt,
                outcome,
                ok: result.ok,
                elapsedMs,
                bytes: sent.bytes,
                output: result.output,
                truncated: result.truncated,
                pane: {
                  id: paneId,
                  title: sourcePane.title,
                  cwd: sourcePane.cwd,
                  projectPath: sourcePane.projectPath,
                  agentId: sourcePane.agent?.id,
                  agentName: sourcePane.agent?.name,
                  status: finalPane ? sourcePane.status : 'closed',
                },
                attention: result.attention,
              },
            },
          });
          archiveId = archived?.record?.id || null;
        } catch (error) {
          // Archiving is best-effort; the delegation outcome itself must still be returned.
          archiveError = error?.message || String(error);
        }
      }
      return { ...result, archiveId, archiveError };
    },
  },
  {
    name: 'delegate_batch',
    description: 'Delegate single-line prompts to 1–6 distinct idle local agent panes concurrently. Each task uses the same validation, atomic idle-pane claim, event-driven wait and archive behavior as delegate_prompt; results are returned in input order with per-target outcome/output or an isolated error (status/code) so one busy or invalid target does not cancel the others.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          description: 'Targets to delegate concurrently: { paneId, prompt } with distinct pane ids.',
          items: {
            type: 'object',
            properties: {
              paneId: paneIdSchema,
              prompt: { type: 'string', minLength: 1, maxLength: 6000, description: 'Single-line prompt (no line breaks or control characters).' },
            },
            required: ['paneId', 'prompt'],
            additionalProperties: false,
          },
        },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Maximum wait per target after sending (default 120000).' },
        startTimeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'How long each target may stay unchanged before returning unchanged (default 15000).' },
        pollMs: { type: 'integer', minimum: 100, maximum: 5000, description: 'Fallback polling interval when the server lacks the wait endpoint (default 500).' },
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Terminal lines to return per target (default 200).' },
        overrideBudget: { type: 'boolean', description: 'Only when the operator has set AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1; otherwise each over-budget target fails with BUDGET_OVERRIDE_FORBIDDEN.' },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
    handler: async (args, { api, signal, server, fetchImpl, env }) => {
      if (!Array.isArray(args?.tasks) || args.tasks.length < 1 || args.tasks.length > 6) {
        throw toolError('tasks 必须是 1–6 项的数组');
      }
      const seen = new Set();
      const tasks = args.tasks.map((task, index) => {
        if (!task || typeof task !== 'object' || Array.isArray(task)) throw toolError(`tasks[${index}] 必须是对象`);
        const paneId = requireString(task, 'paneId', 200);
        if (seen.has(paneId)) throw toolError(`tasks 包含重复窗格：${paneId}`);
        seen.add(paneId);
        const prompt = requireString(task, 'prompt', 6000);
        if (!prompt.trim()) throw toolError(`tasks[${index}].prompt 必须是非空字符串`);
        if (SINGLE_LINE_CONTROL.test(prompt)) throw toolError(`tasks[${index}].prompt 必须是单行文本，不能包含换行或控制字符`);
        return { paneId, prompt };
      });
      const shared = {};
      for (const [key, range] of [
        ['timeoutMs', { min: 1000, max: 600000 }],
        ['startTimeoutMs', { min: 1000, max: 120000 }],
        ['pollMs', { min: 100, max: 5000 }],
        ['lines', { min: 1, max: 2000 }],
      ]) {
        const value = optionalInteger(args, key, range);
        if (value !== undefined) shared[key] = value;
      }
      if (args?.overrideBudget !== undefined) {
        if (typeof args.overrideBudget !== 'boolean') throw toolError('overrideBudget 必须是布尔值');
        shared.overrideBudget = args.overrideBudget;
      }
      const delegate = TOOL_BY_NAME.get('delegate_prompt');
      // Every target is validated and written independently in parallel; each
      // uses the same atomic claim as delegate_prompt, so one busy or invalid
      // target stays isolated and results keep the input order.
      const results = await Promise.all(tasks.map(async (task) => {
        try {
          const result = await delegate.handler({ ...shared, ...task }, { api, signal, server, fetchImpl, env });
          return {
            paneId: task.paneId,
            ok: result.ok,
            outcome: result.outcome,
            elapsedMs: result.elapsedMs,
            pane: result.pane,
            attention: result.attention,
            output: result.output,
            totalLines: result.totalLines,
            truncated: result.truncated,
            archiveId: result.archiveId,
            archiveError: result.archiveError,
          };
        } catch (error) {
          return {
            paneId: task.paneId,
            ok: false,
            outcome: 'error',
            error: error?.message || String(error),
            ...(error?.status !== undefined ? { status: error.status } : {}),
            ...(error?.code !== undefined ? { code: error.code } : {}),
          };
        }
      }));
      return {
        count: results.length,
        succeeded: results.filter((item) => item.ok === true).length,
        results,
      };
    },
  },
  {
    name: 'call_agent',
    description: 'Autonomously call another agent by adapter id: reuses an idle matching pane or spawns a new pane in cwd/projectPath (one of them is required unless paneId is given, so prompts are never sent to an arbitrary project), waits until the agent is ready, delegates a single-line prompt and returns outcome/output, detected model and pane info. Use probe_agents or agent_catalog first to verify the agent is installed and delegatable. Spawned panes are closed after an idle outcome unless keepPane=true, and kept open when the agent needs attention (login/approval/error) or times out so you can inspect it.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 6000, description: 'Single-line prompt (no line breaks or control characters).' },
        agentId: { type: 'string', description: 'Agent adapter id from probe_agents / agent_catalog (e.g. claude, codex, opencode, omp, pi, cursor, embit). Required unless paneId is given.' },
        paneId: { type: 'string', description: 'Existing idle agent pane to call instead of spawning a new pane.' },
        cwd: { type: 'string', description: 'Absolute working directory for a spawned pane (defaults to projectPath or the server default).' },
        projectPath: { type: 'string', description: 'Absolute project directory used to match idle panes and associate a spawned pane.' },
        title: { type: 'string', maxLength: 80 },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Maximum wait after sending the prompt (default 120000).' },
        startTimeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Wait limit: for a spawned pane to become ready (default 30000) and after sending for the agent to leave idle (default 15000).' },
        pollMs: { type: 'integer', minimum: 100, maximum: 5000, description: 'Fallback state polling interval on older servers (default 500).' },
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Terminal lines to return as output (default 200).' },
        keepPane: { type: 'boolean', description: 'Keep a spawned pane open after an idle outcome (default false: close it after reading output).' },
        overrideBudget: { type: 'boolean', description: 'Only when the operator has set AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1; otherwise rejected with BUDGET_OVERRIDE_FORBIDDEN.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    handler: async (args, { api, signal, server, fetchImpl, env }) => {
      const prompt = requireString(args, 'prompt', 6000);
      if (!prompt.trim()) throw toolError('prompt 必须是非空字符串');
      if (SINGLE_LINE_CONTROL.test(prompt)) throw toolError('prompt 必须是单行文本，不能包含换行或控制字符');
      const paneIdInput = optionalString(args, 'paneId', 200);
      const agentIdInput = optionalString(args, 'agentId', 80);
      if (!paneIdInput && !agentIdInput) throw toolError('需要提供 agentId 或 paneId');
      const cwd = optionalString(args, 'cwd', 2048);
      const projectPath = optionalString(args, 'projectPath', 2048);
      if (!paneIdInput && !cwd && !projectPath) {
        throw toolError('通过 agentId 调用时需要提供 cwd 或 projectPath（或改为指定 paneId），避免把提示发到错误的工程');
      }
      const title = optionalString(args, 'title', 80);
      const timeoutMs = optionalInteger(args, 'timeoutMs', { min: 1000, max: 600000 }) ?? 120000;
      const startTimeoutMsArg = optionalInteger(args, 'startTimeoutMs', { min: 1000, max: 120000 });
      const pollMs = optionalInteger(args, 'pollMs', { min: 100, max: 5000 }) ?? 500;
      const lines = optionalInteger(args, 'lines', { min: 1, max: 2000 }) ?? 200;
      const keepPane = args?.keepPane === true;
      if (args?.overrideBudget !== undefined && typeof args.overrideBudget !== 'boolean') {
        throw toolError('overrideBudget 必须是布尔值');
      }
      const delegate = TOOL_BY_NAME.get('delegate_prompt');
      const delegateCtx = { api, signal, server, fetchImpl, env };
      const probeQuery = paneIdInput ? {} : { path: projectPath || cwd || undefined };
      const probe = await api('GET', '/api/agents/probe', { query: probeQuery });
      const adapters = Array.isArray(probe?.adapters) ? probe.adapters : [];
      const panes = Array.isArray(probe?.panes) ? probe.panes : [];
      let paneId = paneIdInput || '';
      let agentId = agentIdInput || '';
      let spawned = false;
      let spawnedMeta = null;

      if (paneId) {
        const entry = panes.find((item) => item.id === paneId);
        if (!entry) throw toolError(`窗格不存在：${paneId}`, 404, 'PANE_NOT_FOUND');
        if (agentId && entry.agentId && entry.agentId !== agentId) {
          throw toolError(`窗格 ${paneId} 正在运行 ${entry.agentId}，不是请求的 ${agentId}`, 409, 'PANE_AGENT_MISMATCH');
        }
        agentId = agentId || entry.agentId || '';
        if (!entry.delegation?.ready) {
          throw toolError(`窗格不是可委派的空闲 Agent：${paneId}（${entry.delegation?.reason || 'not-ready'}）`, 409, 'PANE_NOT_READY');
        }
      } else {
        const adapter = adapters.find((item) => item.id === agentId);
        if (!adapter) throw toolError(`未知的 Agent 适配器：${agentId}`, 404, 'AGENT_UNKNOWN');
        if (!adapter.capabilities?.installed) throw toolError(`Agent 未安装：${agentId}`, 409, 'AGENT_NOT_INSTALLED');
        const matchesScope = (entry) => {
          if (projectPath && !(samePath(entry.projectPath, projectPath) || inside(projectPath, entry.cwd))) return false;
          if (cwd && !samePath(entry.cwd, cwd)) return false;
          return true;
        };
        const candidates = panes
          .filter((entry) => entry.agentId === agentId && entry.delegation?.ready && matchesScope(entry))
          .sort((a, b) => (Number(a.stateChangedAt) || 0) - (Number(b.stateChangedAt) || 0));
        if (candidates.length) {
          paneId = candidates[0].id;
        } else {
          if (!adapter.capabilities?.delegatable) {
            throw toolError(
              `Agent ${agentId} 没有可自动检测的状态来源（${adapter.capabilities?.delegationBlocker || 'manifest missing'}），无法安全等待空闲；请改用 probe_agents 中 delegatable=true 的 agent`,
              409,
              'AGENT_NOT_DELEGATABLE',
            );
          }
          const body = { adapterId: agentId };
          if (cwd) body.cwd = cwd;
          if (projectPath) body.projectPath = projectPath;
          if (!body.cwd && body.projectPath) body.cwd = body.projectPath;
          if (title) body.title = title;
          const created = await api('POST', '/api/panes', { body });
          spawnedMeta = created?.pane || created || null;
          paneId = spawnedMeta?.id || '';
          if (!paneId) throw toolError('创建窗格失败：响应缺少窗格 id', 502, 'SPAWN_FAILED');
          spawned = true;
          const waitLimit = startTimeoutMsArg ?? 30000;
          const watcher = createPaneWatcher(api, paneId, { pollMs });
          const readyState = await waitForSpawnedAgentReady({ api, paneId, watcher, waitLimit, pollMs, signal });
          const { ready, waitOutcome, current, elapsedMs } = readyState;
          if (!ready) {
            const note = waitOutcome === 'attention'
              ? '新窗格需要处理（登录/审批/错误），已保留窗格供检查'
              : waitOutcome === 'timeout'
                ? `等待新窗格就绪超时（${waitLimit}ms）${probe?.processScan?.enabled === false ? '；进程识别已关闭，无法确认 Agent 身份' : ''}`
                : '新窗格在就绪前退出';
            return {
              ok: false,
              outcome: waitOutcome,
              reason: note,
              agentId,
              elapsedMs,
              spawned: true,
              closed: false,
              paneKept: true,
              pane: current ? paneSummary(current) : spawnedMeta ? paneSummary(spawnedMeta) : null,
              attention: current ? attentionEvent(current) : null,
            };
          }
        }
      }

      const delegateArgs = {
        paneId,
        prompt,
        timeoutMs,
        startTimeoutMs: startTimeoutMsArg ?? 15000,
        pollMs,
        lines,
        ...(args?.overrideBudget === true ? { overrideBudget: true } : {}),
      };
      let result;
      try {
        result = await delegate.handler(delegateArgs, delegateCtx);
      } catch (error) {
        // Clean up a pane we spawned only when delegation failed before any input was written.
        if (spawned && (error?.status === 400 || error?.status === 404 || error?.status === 409)) {
          try {
            await api('DELETE', `/api/panes/${encodeURIComponent(paneId)}`);
          } catch {
            // best-effort cleanup
          }
        }
        throw error;
      }
      let model = null;
      try {
        const probed = await api('GET', '/api/agents/probe', { query: { paneId } });
        model = (probed?.panes || []).find((entry) => entry.id === paneId)?.model || null;
      } catch {
        model = null;
      }
      let closed = false;
      if (spawned && result?.ok === true && !keepPane) {
        try {
          await api('DELETE', `/api/panes/${encodeURIComponent(paneId)}`);
          closed = true;
        } catch {
          closed = false;
        }
      }
      return {
        ...result,
        agentId,
        model,
        spawned,
        closed,
        paneKept: spawned && !closed,
      };
    },
  },
  {
    name: 'list_attention',
    description: 'List panes that currently need attention (blocked prompts, errors, failed shell commands, non-zero exits). With timeoutMs > 0, waits via the attention long-poll (falling back to polling on older servers) until at least one item appears.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Filter to panes in this absolute project directory.' },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 600000, description: 'Default 0 (return immediately); >0 waits for an item.' },
        pollMs: { type: 'integer', minimum: 100, maximum: 5000, description: 'Default 500.' },
      },
      additionalProperties: false,
    },
    handler: async (args, { api, signal }) => {
      const projectPath = optionalString(args, 'projectPath', 2048);
      const timeoutMs = optionalInteger(args, 'timeoutMs', { min: 0, max: 600000 }) ?? 0;
      const pollMs = optionalInteger(args, 'pollMs', { min: 100, max: 5000 }) ?? 500;
      const started = Date.now();
      let version = null;
      for (;;) {
        const state = await api('GET', '/api/state');
        const items = [];
        for (const pane of state.panes || []) {
          const summary = paneSummary(pane);
          if (projectPath && !paneInProject(summary, projectPath)) continue;
          const event = attentionEvent(pane);
          if (event) items.push({ ...event, pane: summary });
        }
        items.sort((a, b) => Number(b.kind === 'error') - Number(a.kind === 'error') || a.since - b.since);
        const elapsedMs = Date.now() - started;
        if (items.length || elapsedMs >= timeoutMs) {
          return { items, elapsedMs, timedOut: timeoutMs > 0 && !items.length && elapsedMs >= timeoutMs };
        }
        const remain = Math.max(1, timeoutMs - elapsedMs);
        if (!Number.isInteger(state.attentionVersion)) {
          // Older server without the attention long-poll: fall back to polling.
          await delay(Math.min(pollMs, remain), signal);
          continue;
        }
        // The version came from the state snapshot itself, so a change that
        // lands before the wait call below is reported immediately.
        version = state.attentionVersion;
        const holdMs = Math.min(600000, Math.ceil(remain));
        try {
          const step = await api('GET', '/api/state/wait', {
            query: { attention: 1, since: version, timeoutMs: holdMs },
            timeoutMs: holdMs + 15000,
          });
          version = Number.isInteger(step?.version) ? step.version : version;
        } catch (error) {
          if (error?.status !== 404) throw error;
          await delay(Math.min(pollMs, remain), signal);
        }
      }
    },
  },
  {
    name: 'agent_comparison',
    description: 'Send the same single-line prompt + Enter to 2–6 idle agent panes in one project to compare their work. All targets are re-validated before the first write.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Absolute project directory; all target panes must belong to it.' },
        prompt: { type: 'string', minLength: 1, maxLength: 6000, description: 'Single-line prompt (no control characters or line breaks).' },
        paneIds: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6, description: 'Pane ids of idle local agents from list_panes.' },
        overrideBudget: { type: 'boolean', description: 'Only when the operator has set AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1; otherwise rejected with BUDGET_OVERRIDE_FORBIDDEN.' },
      },
      required: ['projectPath', 'prompt', 'paneIds'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const projectPath = requireString(args, 'projectPath', 2048);
      const prompt = requireString(args, 'prompt', 6000);
      const paneIds = requireStringArray(args, 'paneIds', { min: 2, max: 6 });
      const state = await api('GET', '/api/state');
      const byId = new Map((state.panes || []).map((pane) => [pane.id, pane]));
      const targets = paneIds.map((id) => {
        const pane = byId.get(id);
        if (!pane?.agent) throw toolError(`窗格不存在或不是 Agent：${id}`, 404, 'PANE_NOT_FOUND');
        return comparisonTarget(pane);
      });
      return api('POST', '/api/agent-comparison', {
        body: { projectPath, prompt, targets, ...(args?.overrideBudget === true ? { overrideBudget: true } : {}) },
      });
    },
  },
  {
    name: 'comparison_archive',
    description: 'List or clear automatically persisted parallel-agent comparison rounds for a project. Rounds are archived by the UI with up to 8 per project; action="clear" deletes that project archive.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Absolute project directory.' },
        action: { type: 'string', enum: ['list', 'clear'], description: 'Default list.' },
        limit: { type: 'integer', minimum: 1, maximum: 8, description: 'Max rounds to list (default 8).' },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const projectPath = requireString(args, 'projectPath', 2048);
      const action = optionalString(args, 'action', 20) ?? 'list';
      if (!['list', 'clear'].includes(action)) throw toolError('action 必须是 list 或 clear');
      if (action === 'clear') return api('DELETE', '/api/agent-comparison/archive', { query: { projectPath } });
      return api('GET', '/api/agent-comparison/archive', {
        query: { projectPath, limit: optionalInteger(args, 'limit', { min: 1, max: 8 }) },
      });
    },
  },
  {
    name: 'delegation_history',
    description: 'List or clear automatically archived delegate_prompt results for a project (prompt, outcome, elapsed time, final output, pane and attention metadata). action="clear" deletes that project archive.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Absolute project directory.' },
        action: { type: 'string', enum: ['list', 'clear'], description: 'Default list.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max results to list (default 50).' },
      },
      required: ['projectPath'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const projectPath = requireString(args, 'projectPath', 2048);
      const action = optionalString(args, 'action', 20) ?? 'list';
      if (!['list', 'clear'].includes(action)) throw toolError('action 必须是 list 或 clear');
      if (action === 'clear') return api('DELETE', '/api/delegation-archive', { query: { projectPath } });
      return api('GET', '/api/delegation-archive', {
        query: { projectPath, limit: optionalInteger(args, 'limit', { min: 1, max: 100 }) },
      });
    },
  },
  {
    name: 'remote_workspaces',
    description: 'Manage saved remote development workspaces (SSH host + optional remote directory, or Docker container + optional workdir/shell/user). action list is read-only and includes queue/health status; save creates/updates a preset (role, maxConcurrent, project mappings enable autonomous routing/sync); remove deletes one; open starts a remote shell pane from a saved preset (optional projectPath associates the pane).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'remove', 'open'], description: 'Default list.' },
        id: { type: 'string', maxLength: 200, description: 'Workspace id for remove/open.' }, maxConcurrent: { type: 'integer', minimum: 1, maximum: 16, description: 'Per-workspace concurrency limit (1-16, default 1).' },
        name: { type: 'string', maxLength: 80, description: 'Display name for save.' }, localProjectPath: { type: 'string', maxLength: 2048, description: 'Optional absolute local project path for remote_sync.' },
        role: { type: 'string', maxLength: 40, description: 'Optional role for remote_exec selection (e.g. build, test, review, knowledge).' }, remoteProjectPath: { type: 'string', maxLength: 4096, description: 'Optional absolute remote project path for remote_sync.' },
        projectPath: { type: 'string', description: 'Optional absolute local project path to associate when opening.' },
        remote: {
          type: 'object',
          description: 'Remote target for save.',
          properties: {
            kind: { type: 'string', enum: ['ssh', 'docker'] },
            host: { type: 'string' },
            user: { type: 'string' },
            port: { type: 'integer', minimum: 1, maximum: 65535 },
            identityFile: { type: 'string' },
            cwd: { type: 'string' },
            container: { type: 'string' },
            shell: { type: 'string' },
            workdir: { type: 'string' },
          },
          required: ['kind'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const action = optionalString(args, 'action', 40) ?? 'list';
      if (!['list', 'save', 'remove', 'open'].includes(action)) {
        throw toolError('action 必须是 list / save / remove / open');
      }
      if (action === 'list') return api('GET', '/api/remote-workspaces');
      if (action === 'save') {
        if (!args?.remote || typeof args.remote !== 'object' || Array.isArray(args.remote)) {
          throw toolError('remote 必须是对象');
        }
        return api('POST', '/api/remote-workspaces', {
          body: {
            id: optionalString(args, 'id', 200), maxConcurrent: args.maxConcurrent,
            name: optionalString(args, 'name', 80), role: optionalString(args, 'role', 40),
            localProjectPath: optionalString(args, 'localProjectPath', 2048), remoteProjectPath: optionalString(args, 'remoteProjectPath', 4096), remote: args.remote,
          },
        });
      }
      const id = requireString(args, 'id', 200);
      if (action === 'remove') {
        return api('DELETE', '/api/remote-workspaces', { query: { id } });
      }
      const list = await api('GET', '/api/remote-workspaces');
      const workspace = (list.workspaces || []).find((item) => item.id === id);
      if (!workspace) throw toolError(`远程工作区不存在：${id}`, 404, 'WORKSPACE_NOT_FOUND');
      const body = { adapterId: 'shell', title: workspace.name, remote: workspace.remote };
      const projectPath = optionalString(args, 'projectPath', 2048);
      if (projectPath) {
        body.projectPath = projectPath;
        body.cwd = projectPath;
      }
      return api('POST', '/api/panes', { body });
    },
  },
  {
    name: 'project_budget',
    description: 'Read server-persisted per-project USD budgets (read-only): action get (default) reads limits, check evaluates current local session usage. Budgets are changed by the user in the UI/API, not by agents. At 100%, task dispatch, agent comparison and delegation return 409 BUDGET_EXCEEDED; overrideBudget is accepted only when the operator has set AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'check'], description: 'Default get.' },
        path: { type: 'string', description: 'Absolute project directory.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const projectPath = requireString(args, 'path', 2048);
      const action = optionalString(args, 'action', 20) ?? 'get';
      if (action === 'get') return api('GET', '/api/project-budgets', { query: { path: projectPath } });
      if (action === 'check') return api('GET', '/api/project-budgets/check', { query: { path: projectPath } });
      throw toolError('action 必须是 get 或 check；预算只能由用户在界面或 API 中修改');
    },
  },
  {
    name: 'agent_catalog',
    description: 'List installed agents with install/update capability flags and resource support (skills, MCP, plugins). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/agents/catalog'),
  },
  {
    name: 'agent_resources',
    description: 'Inspect one installed agent resources: skills, MCP servers and plugins. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { agentId: { type: 'string', description: 'Agent id from agent_catalog or list_panes.' } },
      required: ['agentId'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/agents/resources', {
      query: { agentId: requireString(args, 'agentId', 80) },
    }),
  },
  {
    name: 'probe_agents',
    description: 'Probe agent panes and installed adapters: detected model per pane (Claude/Codex/Pi/OMP session files, OpenCode DB, Embit config), why a pane is or is not delegatable (delegation.ready/reason), and per-adapter capabilities (tool injection mcp/cli-hint/none, status detection manifest/extension/program-status, installed, resumable, sessionHistory, usage, remote). Read-only; call before delegate_prompt/delegate_batch/call_agent to choose an agent or model. Combine with agent_catalog (install/update) and agent_resources (skills/MCP/plugins) for the full agent capability surface.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional absolute project directory: limit panes to this project and include it in the result.' },
        paneId: { type: 'string', description: 'Optional pane id: probe only this pane (still returns the adapter list).' },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/agents/probe', {
      query: { path: optionalString(args, 'path', 2048), paneId: optionalString(args, 'paneId', 200) },
    }),
  },
  {
    name: 'audit_log',
    description: 'Read the local audit log of mutating requests newest-first (actor ui/mcp/read, method, route, status, durationMs, reqId, project). Entries contain summaries only (no bodies or secrets). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'ISO timestamp or epoch ms; only newer entries.' },
        project: { type: 'string', description: 'Filter by project path (query path/projectPath).' },
        actor: { type: 'string', enum: ['ui', 'mcp', 'read', 'system'] },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Default 200.' },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/audit', {
      query: {
        since: optionalString(args, 'since', 64),
        project: optionalString(args, 'project', 2048),
        actor: optionalString(args, 'actor', 20),
        limit: optionalInteger(args, 'limit', { min: 1, max: 1000 }),
      },
    }),
  },
  {
    name: 'diagnostics_bundle',
    description: 'Export a redacted diagnostics bundle as JSON: app/version/platform, settings (secrets redacted), data file inventory, pane metadata (no terminal output), process-scan health, installed adapters, recent audit entries and server log ring buffer. Read-only; safe to attach to a bug report (contains local paths).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async (args, { api }) => api('GET', '/api/diagnostics/bundle'),
  },
  {
    name: 'list_tasks',
    description: 'List task-board tasks (id, title, status, priority, projectPath, dependencies, acceptance, reviews...). Use projectPath to focus on one project.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'] },
        projectPath: { type: 'string', description: 'Exact task projectPath filter.' },
        includeActivity: { type: 'boolean', description: 'Include per-task activity log (default false).' },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const data = await api('GET', '/api/tasks');
      const status = optionalString(args, 'status', 40);
      const projectPath = optionalString(args, 'projectPath', 2048);
      const includeActivity = args?.includeActivity === true;
      let tasks = Array.isArray(data.tasks) ? data.tasks : [];
      if (status) tasks = tasks.filter((task) => task.status === status);
      if (projectPath) tasks = tasks.filter((task) => samePath(task.projectPath, projectPath));
      if (!includeActivity) tasks = tasks.map(({ activity, ...rest }) => rest);
      return { revision: data.revision, tasks };
    },
  },
  {
    name: 'create_task',
    description: 'Create a task on the board. Returns the new task and the updated board revision (needed for later updates/dispatch).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 300 },
        description: { type: 'string', maxLength: 12000 },
        acceptance: { type: 'string', maxLength: 4000 },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'] },
        projectPath: { type: 'string' },
        branch: { type: 'string' },
        issue: { type: 'string' },
        dependencies: { type: 'array', items: { type: 'string' } },
        agentId: { type: 'string' },
        sessionId: { type: 'string' },
        paneId: { type: 'string' },
        model: { type: 'string' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = { title: requireString(args, 'title', 300) };
      for (const key of ['description', 'acceptance', 'priority', 'status', 'projectPath', 'branch', 'issue', 'agentId', 'sessionId', 'paneId', 'model']) {
        const value = optionalString(args, key, 12000);
        if (value !== undefined) body[key] = value;
      }
      if (args?.dependencies !== undefined) body.dependencies = requireStringArray(args, 'dependencies', { min: 0, max: 100 });
      const data = await api('POST', '/api/tasks', { body });
      return { revision: data.revision, task: data.task, readyTasks: data.readyTasks || [] };
    },
  },
  {
    name: 'update_task',
    description: 'Update a task (status, priority, title, description, acceptance, dependencies, worktree allocation/detach). Requires the current board revision; stale revisions return 409.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        revision: { type: 'integer', minimum: 0 },
        title: { type: 'string' },
        description: { type: 'string' },
        acceptance: { type: 'string' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'] },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        projectPath: { type: 'string' },
        branch: { type: 'string' },
        dependencies: { type: 'array', items: { type: 'string' } },
        paneId: { type: 'string' },
        agentId: { type: 'string' },
        sessionId: { type: 'string' },
        detachWorktree: { type: 'boolean' },
        workspaceReleased: { type: 'boolean', description: 'Release this task workspace occupancy (for a cancelled run after confirming its Agent stopped).' },
        allocateWorktree: { type: 'object', properties: { branch: { type: 'string' }, base: { type: 'string' } } },
      },
      required: ['id', 'revision'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const id = requireString(args, 'id', 200);
      const revision = requireInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      const body = { revision };
      for (const key of ['title', 'description', 'acceptance', 'status', 'priority', 'projectPath', 'branch', 'paneId', 'agentId', 'sessionId']) {
        const value = optionalString(args, key, 12000);
        if (value !== undefined) body[key] = value;
      }
      if (args?.dependencies !== undefined) body.dependencies = requireStringArray(args, 'dependencies', { min: 0, max: 100 });
      if (args?.detachWorktree !== undefined) {
        if (typeof args.detachWorktree !== 'boolean') throw toolError('detachWorktree 必须是布尔值');
        body.detachWorktree = args.detachWorktree;
      }
      if (args?.workspaceReleased !== undefined) {
        if (typeof args.workspaceReleased !== 'boolean') throw toolError('workspaceReleased 必须是布尔值');
        body.workspaceReleased = args.workspaceReleased;
      }
      if (args?.allocateWorktree !== undefined) {
        if (!args.allocateWorktree || typeof args.allocateWorktree !== 'object' || Array.isArray(args.allocateWorktree)) {
          throw toolError('allocateWorktree 必须是对象');
        }
        body.allocateWorktree = args.allocateWorktree;
      }
      const data = await api('PATCH', `/api/tasks/${encodeURIComponent(id)}`, { body });
      return { revision: data.revision, task: data.task, readyTasks: data.readyTasks || [], worktree: data.worktree };
    },
  },
  {
    name: 'delete_task',
    description: 'Delete a task by id. Requires the current board revision.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        revision: { type: 'integer', minimum: 0 },
      },
      required: ['id', 'revision'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const id = requireString(args, 'id', 200);
      const revision = requireInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      const data = await api('DELETE', `/api/tasks/${encodeURIComponent(id)}`, { query: { revision } });
      return { revision: data.revision, deleted: id };
    },
  },
  {
    name: 'preview_dispatch',
    description: 'Preview assigning 1–6 ready todo tasks to idle agents. Pass the returned revision and plan (as items) to dispatch_tasks. No terminal input is sent.',
    inputSchema: {
      type: 'object',
      properties: {
        taskIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 6 },
      },
      required: ['taskIds'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const taskIds = requireStringArray(args, 'taskIds', { min: 1, max: 6 });
      const board = await api('GET', '/api/tasks');
      const items = taskIds.map((id) => ({ id }));
      return api('POST', '/api/tasks/dispatch', { body: { action: 'preview', revision: board.revision, items } });
    },
  },
  {
    name: 'dispatch_tasks',
    description: 'Pass revision and plan (as items) from preview_dispatch. Assigns panes and marks tasks in_progress. send=true also writes each prompt + Enter (irreversible). Check deliveries by task ID (assigned/written/skipped/failed) and warning before proceeding. A write is not acceptance; never automatically retry uncertain input.',
    inputSchema: {
      type: 'object',
      properties: {
        revision: { type: 'integer', minimum: 0 },
        items: { type: 'array', items: { type: 'object' }, minItems: 1, maxItems: 6, description: 'Plan items from preview_dispatch (id, target, root, branch, head).' },
        send: { type: 'boolean', description: 'Also write prompts to the panes. Requires prompts for every item.' },
        prompts: { type: 'object', additionalProperties: { type: 'string' }, description: 'Map of task id to single-line prompt (1–6000 chars).' },
        overrideBudget: { type: 'boolean', description: 'Only when the operator has set AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1; otherwise rejected with BUDGET_OVERRIDE_FORBIDDEN.' },
      },
      required: ['revision', 'items'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const revision = requireInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      if (!Array.isArray(args?.items) || args.items.length < 1 || args.items.length > 6) {
        throw toolError('items 必须是 1–6 项的数组');
      }
      const prompts = args?.prompts;
      if (prompts !== undefined && (!prompts || typeof prompts !== 'object' || Array.isArray(prompts))) {
        throw toolError('prompts 必须是任务 ID 到提示文本的对象');
      }
      const items = args.items.map((item) => {
        if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) throw toolError('items 每项必须包含任务 id');
        const next = { id: item.id, target: item.target, root: item.root, branch: item.branch, head: item.head };
        const prompt = prompts?.[item.id];
        if (prompt !== undefined) {
          if (typeof prompt !== 'string') throw toolError(`prompts[${item.id}] 必须是字符串`);
          next.prompt = prompt;
        }
        return next;
      });
      return api('POST', '/api/tasks/dispatch', {
        body: {
          action: args?.send === true ? 'send' : 'assign',
          revision,
          items,
          ...(args?.overrideBudget === true ? { overrideBudget: true } : {}),
        },
      });
    },
  },
  {
    name: 'task_monitor',
    description: 'Read live signals (id, tone, label, needsAction, optional progress and delivery) for active tasks, even if the board revision is unchanged. The full dispatch/active task summary is included unless revision matches. A delivery of unknown means verify the pane before sending anything. Idle is not completion.',
    inputSchema: {
      type: 'object',
      properties: { revision: { type: 'integer', minimum: 0, description: 'Last seen board revision.' } },
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const revision = optionalInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      return api('GET', '/api/tasks/monitor', { query: { revision, live: 1 } });
    },
  },
  {
    name: 'record_task_review',
    description: 'Record one review round on a task (reviewer, summary, verdict, findings, optional recheck decisions) and, by default, create a linked fix task for every new finding. Fix tasks can only be created after the source task is marked done (otherwise the fix-task write fails with 409 SOURCE_NOT_DONE and the recorded findings stay). Fetches the current board revision when omitted. Verdict must match the server expectation (changes_requested while any finding stays open). A failed fix-task write stops the loop and returns errors plus the last revision.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', maxLength: 200 },
        reviewer: { type: 'string', maxLength: 200 },
        summary: { type: 'string', maxLength: 4000 },
        verdict: { type: 'string', enum: REVIEW_VERDICTS },
        findings: { type: 'array', maxItems: 50, items: FINDING_SCHEMA, description: 'New findings for this round.' },
        recheckDecisions: { type: 'array', maxItems: 100, items: DECISION_SCHEMA, description: 'Verdicts for previously reported findings whose fix tasks are done.' },
        revision: { type: 'integer', minimum: 0, description: 'Board revision; fetched when omitted.' },
        autoCreateFixTasks: { type: 'boolean', description: 'Create a linked fix task for each new finding (default true).' },
      },
      required: ['taskId', 'reviewer', 'summary', 'verdict'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const taskId = requireString(args, 'taskId', 200);
      const reviewer = requireString(args, 'reviewer', 200);
      const summary = requireString(args, 'summary', 4000);
      const verdict = requireReviewVerdict(args);
      const findings = reviewFindings(args?.findings);
      const decisions = reviewDecisions(args?.recheckDecisions, 'recheckDecisions');
      const requestedRevision = optionalInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      const autoCreateFixTasks = optionalBoolean(args, 'autoCreateFixTasks', true);
      let revision = requestedRevision;
      if (revision === undefined) {
        const board = await api('GET', '/api/tasks');
        if (!(board.tasks || []).some((task) => task.id === taskId)) {
          throw toolError(`任务不存在：${taskId}`, 404, 'TASK_NOT_FOUND');
        }
        revision = board.revision;
      }
      const reviewAction = { action: 'record', reviewer, summary, verdict, findings };
      if (decisions.length) reviewAction.recheckDecisions = decisions;
      const recorded = await api('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { body: { revision, reviewAction } });
      let task = recorded.task;
      let review = task.reviews.at(-1);
      revision = recorded.revision;
      const fixTasks = [];
      const errors = [];
      const pending = autoCreateFixTasks ? review.findings.filter((finding) => !finding.fixTaskId) : [];
      for (const finding of pending) {
        try {
          const fixed = await api('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
            body: { revision, reviewAction: { action: 'createFix', reviewId: review.id, findingId: finding.id } },
          });
          revision = fixed.revision;
          task = fixed.task;
          const fixTask = fixTaskFor(fixed, { taskId, reviewId: review.id, findingId: finding.id });
          fixTasks.push({ findingId: finding.id, taskId: fixTask?.id, task: fixTask });
        } catch (error) {
          const message = error?.message || String(error);
          errors.push({ findingId: finding.id, error: message, status: error?.status, code: error?.code });
          fixTasks.push({ findingId: finding.id, error: message });
          break;
        }
      }
      review = task.reviews?.find((entry) => entry.id === review.id) || review;
      return { revision, task, review, reviewId: review.id, findings: review.findings, fixTasks, errors };
    },
  },
  {
    name: 'create_task_fix',
    description: 'Create a linked fix task for one recorded finding. Requires the current board revision and a done source task (otherwise 409 SOURCE_NOT_DONE); duplicate or already-resolved findings return 409.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', maxLength: 200 },
        revision: { type: 'integer', minimum: 0 },
        reviewId: { type: 'string', maxLength: 200 },
        findingId: { type: 'string', maxLength: 200 },
      },
      required: ['taskId', 'revision', 'reviewId', 'findingId'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const taskId = requireString(args, 'taskId', 200);
      const revision = requireInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      const reviewId = requireString(args, 'reviewId', 200);
      const findingId = requireString(args, 'findingId', 200);
      const data = await api('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
        body: { revision, reviewAction: { action: 'createFix', reviewId, findingId } },
      });
      return { revision: data.revision, task: data.task, fixTask: fixTaskFor(data, { taskId, reviewId, findingId }) };
    },
  },
  {
    name: 'recheck_task_findings',
    description: 'Record a recheck round for open findings. Approving a finding requires its fix task to be done; returning reopens the fix task. Computes the verdict (changes_requested while any decision is returned, any new finding is reported or any finding stays open) and returns the open findings after the round.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', maxLength: 200 },
        reviewer: { type: 'string', maxLength: 200 },
        summary: { type: 'string', maxLength: 4000 },
        decisions: { type: 'array', maxItems: 100, items: DECISION_SCHEMA },
        findings: { type: 'array', maxItems: 50, items: FINDING_SCHEMA, description: 'New findings discovered during the recheck.' },
        revision: { type: 'integer', minimum: 0, description: 'Expected board revision; a mismatch returns 409.' },
      },
      required: ['taskId', 'reviewer', 'summary', 'decisions'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const taskId = requireString(args, 'taskId', 200);
      const reviewer = requireString(args, 'reviewer', 200);
      const summary = requireString(args, 'summary', 4000);
      const decisions = reviewDecisions(args?.decisions, 'decisions', { required: true });
      const findings = reviewFindings(args?.findings);
      const requestedRevision = optionalInteger(args, 'revision', { min: 0, max: Number.MAX_SAFE_INTEGER });
      const board = await api('GET', '/api/tasks');
      const task = (board.tasks || []).find((entry) => entry.id === taskId);
      if (!task) throw toolError(`任务不存在：${taskId}`, 404, 'TASK_NOT_FOUND');
      if (requestedRevision !== undefined && requestedRevision !== board.revision) {
        throw toolError('任务列表已被其他窗口修改，请刷新后重试', 409, 'TASK_REVISION');
      }
      const openIds = new Set(reviewRows([task]).filter((row) => !row.resolvedAt).map((row) => row.findingId));
      for (const decision of decisions) {
        if (!openIds.has(decision.findingId)) throw toolError(`问题不存在或不在待复审状态：${decision.findingId}`, 409, 'FINDING_NOT_OPEN');
      }
      const remaining = new Set(openIds);
      for (const decision of decisions) {
        if (decision.verdict === 'approved') remaining.delete(decision.findingId);
      }
      const verdict = remaining.size || findings.length ? 'changes_requested' : 'approved';
      const reviewAction = { action: 'record', reviewer, summary, verdict, findings };
      if (decisions.length) reviewAction.recheckDecisions = decisions;
      const data = await api('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { body: { revision: board.revision, reviewAction } });
      return {
        revision: data.revision,
        task: data.task,
        review: data.task.reviews.at(-1),
        verdict,
        openFindings: reviewRows([data.task]).filter((row) => !row.resolvedAt),
      };
    },
  },
  {
    name: 'list_task_findings',
    description: 'List review findings across the task board (taskId, reviewId, round, severity, text, fix task and status, checks) filtered by projectPath, taskId and status. Read-only; pending counts open findings in scope.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Exact task projectPath filter.' },
        taskId: { type: 'string', maxLength: 200 },
        status: { type: 'string', enum: FINDING_STATUSES, description: 'open (default), resolved or all.' },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const projectPath = optionalString(args, 'projectPath', 2048);
      const taskId = optionalString(args, 'taskId', 200);
      const status = optionalString(args, 'status', 20) ?? 'open';
      if (!FINDING_STATUSES.includes(status)) throw toolError('status 必须是 open/resolved/all');
      const data = await api('GET', '/api/tasks');
      let tasks = Array.isArray(data.tasks) ? data.tasks : [];
      if (projectPath) tasks = tasks.filter((task) => samePath(task.projectPath, projectPath));
      if (taskId) tasks = tasks.filter((task) => task.id === taskId);
      const rows = reviewRows(tasks);
      return {
        revision: data.revision,
        status,
        pending: rows.filter((row) => !row.resolvedAt).length,
        findings: status === 'all' ? rows : rows.filter((row) => (status === 'open' ? !row.resolvedAt : Boolean(row.resolvedAt))),
      };
    },
  },
  {
    name: 'session_history',
    description: 'List local Claude/Codex/Pi/OMP sessions for a project (metadata + preview, no full text). Use session_detail to read one session conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        q: { type: 'string', description: 'Search id, title, tags, preview or full text.' },
        tool: { type: 'string', enum: ['Claude', 'Codex', 'Pi', 'OMP'] },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/session-history', {
      query: { path: requireString(args, 'path', 2048), q: optionalString(args, 'q', 200), tool: optionalString(args, 'tool', 40) },
    }),
  },
  {
    name: 'session_detail',
    description: 'Read up to the last 100 user/assistant messages of one project session (for context handoff between agents).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        id: { type: 'string' },
        tool: { type: 'string', enum: ['Claude', 'Codex', 'Pi', 'OMP'] },
      },
      required: ['path', 'id', 'tool'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/session-history/detail', {
      query: { path: requireString(args, 'path', 2048), id: requireString(args, 'id', 200), tool: requireString(args, 'tool', 40) },
    }),
  },
  {
    name: 'session_usage',
    description: 'Summarize token and reported/estimated cost usage for a project from local session files, grouped by session, model and day.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Absolute project directory.' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/session-history/usage', { query: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'worktree_risks',
    description: 'Check whether parallel git worktrees of a repository changed the same files (same-file or line-overlap risks). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository or worktree path.' },
        active: { type: 'boolean', description: 'Include uncommitted changes of active worktrees.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/worktree-risks', {
      query: { path: requireString(args, 'path', 2048), active: args?.active === true ? 1 : undefined },
    }),
  },
  {
    name: 'merge_preflight',
    description: 'Preview merging committed changes from a source worktree/branch into a destination worktree in isolated git storage: unique commits, changed files, conflicts and uncommitted files. Does not merge.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository or any worktree path.' },
        source: { type: 'string', description: 'Absolute source worktree path.' },
        destination: { type: 'string', description: 'Absolute destination worktree path.' },
      },
      required: ['path', 'source', 'destination'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/worktree-risks/preflight', {
      query: {
        path: requireString(args, 'path', 2048),
        source: requireString(args, 'source', 2048),
        destination: requireString(args, 'destination', 2048),
      },
    }),
  },
  {
    name: 'worktree_prune',
    description: 'Clean stale Git worktree administration records whose directories no longer exist (for example after manual deletion). Never removes live worktrees, branches or locked entries; pass dryRun=true to preview candidates.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository or worktree path.' },
        dryRun: { type: 'boolean', description: 'Only list stale records without pruning (default false).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/worktrees/prune', {
      body: { path: requireString(args, 'path', 2048), dryRun: args?.dryRun === true },
    }),
  },
  {
    name: 'list_checkpoints',
    description: 'List named workspace checkpoints for a git repository.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/checkpoints', { query: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'create_checkpoint',
    description: 'Save a named snapshot of the current working-tree changes (not a commit or off-machine backup).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        label: { type: 'string', maxLength: 80 },
      },
      required: ['path', 'label'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/checkpoints', {
      body: { path: requireString(args, 'path', 2048), label: requireString(args, 'label', 80) },
    }),
  },
  {
    name: 'checkpoint_diff',
    description: 'Compare a checkpoint with the current working tree (or another checkpoint via compareTo). Returns changed files and preview hashes.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        id: { type: 'string' },
        compareTo: { type: 'string', description: 'Optional second checkpoint id to compare against.' },
      },
      required: ['path', 'id'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const query = { path: requireString(args, 'path', 2048), id: requireString(args, 'id', 200) };
      const compareTo = optionalString(args, 'compareTo', 200);
      if (compareTo) return api('GET', '/api/checkpoints/compare', { query: { ...query, compare: compareTo } });
      return api('GET', '/api/checkpoints/diff', { query });
    },
  },
  {
    name: 'restore_checkpoint',
    description: 'Restore selected files from a checkpoint into the working tree. Requires the checkpoint HEAD to still match; live file hashes are re-checked. Files are taken from checkpoint_diff changes.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        id: { type: 'string' },
        files: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 500 },
        confirmRemove: { type: 'boolean', description: 'Required to delete files that do not exist in the checkpoint.' },
        hunk: { type: 'integer', minimum: 0, description: 'Restore only one change hunk (single file only).' },
      },
      required: ['path', 'id', 'files'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const pathArg = requireString(args, 'path', 2048);
      const id = requireString(args, 'id', 200);
      const files = requireStringArray(args, 'files', { min: 1, max: 500 });
      const diff = await api('GET', '/api/checkpoints/diff', { query: { path: pathArg, id } });
      const preview = {};
      for (const change of diff.changes || []) preview[change.path] = change.currentHash ?? null;
      const body = { path: pathArg, id, files, preview };
      if (args?.confirmRemove !== undefined) {
        if (typeof args.confirmRemove !== 'boolean') throw toolError('confirmRemove 必须是布尔值');
        body.confirmRemove = args.confirmRemove;
      }
      const hunk = optionalInteger(args, 'hunk', { min: 0, max: 100000 });
      if (hunk !== undefined) body.hunk = hunk;
      return api('POST', '/api/checkpoints/restore', { body });
    },
  },
  {
    name: 'search_project',
    description: 'Search project file names and text content (ripgrep when available, Node worker fallback). Supports case sensitivity, regex, include/exclude path globs, type filters and offset pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        q: { type: 'string', description: 'Search query.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 100.' },
        offset: { type: 'integer', minimum: 0, maximum: 100000 },
        caseSensitive: { type: 'boolean' },
        regex: { type: 'boolean', description: 'Regular expression (content only).' },
        include: { type: 'string', description: 'Comma-separated include path globs, e.g. "src/**,**/*.ts".' },
        exclude: { type: 'string', description: 'Comma-separated exclude path globs.' },
        type: { type: 'string', description: 'Comma-separated file extensions, e.g. "js,ts".' },
      },
      required: ['path', 'q'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/project/search', {
      query: {
        path: requireString(args, 'path', 2048),
        q: requireString(args, 'q', 400),
        limit: optionalInteger(args, 'limit', { min: 1, max: 200 }),
        offset: optionalInteger(args, 'offset', { min: 0, max: 100000 }),
        case: args?.caseSensitive === true ? 1 : undefined,
        regex: args?.regex === true ? 1 : undefined,
        include: optionalString(args, 'include', 1000),
        exclude: optionalString(args, 'exclude', 1000),
        type: optionalString(args, 'type', 500),
      },
    }),
  },
  {
    name: 'list_project_files',
    description: 'List one directory level of a project tree (ignored directories skipped, directories first).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        dir: { type: 'string', description: 'Relative subdirectory (default project root).' },
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/project/tree', {
      query: {
        path: requireString(args, 'path', 2048),
        dir: optionalString(args, 'dir', 1024),
        limit: optionalInteger(args, 'limit', { min: 1, max: 1000 }),
      },
    }),
  },
  {
    name: 'read_file',
    description: 'Read a text file inside a project (returns content, sha256 hash, truncated/binary flags). Paths outside the project are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        file: { type: 'string', description: 'Project-relative file path.' },
        maxBytes: { type: 'integer', minimum: 1, maximum: 2097152 },
      },
      required: ['path', 'file'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/project/file', {
      query: {
        path: requireString(args, 'path', 2048),
        file: requireString(args, 'file', 1024),
        maxBytes: optionalInteger(args, 'maxBytes', { min: 1, max: 2097152 }),
      },
    }),
  },
  {
    name: 'write_file',
    description: 'Write a text file inside a project (atomic replace, 2 MB limit). Pass expectedHash from read_file to reject concurrent edits (409 FILE_CHANGED); force=true overwrites without a hash.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        file: { type: 'string', description: 'Project-relative file path.' },
        content: { type: 'string' },
        expectedHash: { type: 'string', description: 'sha256 from read_file.' },
        force: { type: 'boolean' },
      },
      required: ['path', 'file', 'content'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      if (typeof args?.content !== 'string') throw toolError('content 必须是字符串');
      const body = { path: requireString(args, 'path', 2048), file: requireString(args, 'file', 1024), content: args.content, autoCheck: true };
      const expectedHash = optionalString(args, 'expectedHash', 128);
      if (expectedHash !== undefined) body.expectedHash = expectedHash;
      if (args?.force === true) body.force = true;
      return api('PUT', '/api/project/file', { body });
    },
  },
  {
    name: 'list_scripts',
    description: 'List runnable project tasks from package.json, deno.json, Makefile and justfile, with the detected package manager.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Absolute project directory.' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/project/scripts', { query: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'run_script',
    description: 'Run a project script/task (from list_scripts) in a new shell pane; returns the created pane.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        name: { type: 'string', description: 'Script name or prefixed id from list_scripts (e.g. "test", "make:build").' },
      },
      required: ['path', 'name'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/project/run-script', {
      body: { path: requireString(args, 'path', 2048), name: requireString(args, 'name', 200) },
    }),
  },
  {
    name: 'list_ports',
    description: 'Detect TCP ports listened on by pane process trees of a project.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute project directory.' },
        paneId: { type: 'string' },
        refresh: { type: 'boolean' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/project/ports', {
      query: {
        path: requireString(args, 'path', 2048),
        paneId: optionalString(args, 'paneId', 200),
        refresh: args?.refresh === true ? 1 : undefined,
      },
    }),
  },
  {
    name: 'git_status',
    description: 'Show working-tree changes (staged/unstaged/untracked/conflicted) for a git repository.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Repository or project path.' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/git/changes', { query: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'git_diff',
    description: 'Show the unified diff of one project file (staged=true for the index; untracked text is synthesized as an added file).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        file: { type: 'string', description: 'Repository-relative file path.' },
        staged: { type: 'boolean' },
      },
      required: ['path', 'file'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/git/diff', {
      query: {
        path: requireString(args, 'path', 2048),
        file: requireString(args, 'file', 1024),
        staged: args?.staged === true ? 1 : 0,
      },
    }),
  },
  {
    name: 'git_log',
    description: 'List commits (paginated) with optional search, file history, author and branch filters.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0, maximum: 100000 },
        search: { type: 'string' },
        file: { type: 'string' },
        author: { type: 'string' },
        branch: { type: 'string' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/git/commits', {
      query: {
        path: requireString(args, 'path', 2048),
        limit: optionalInteger(args, 'limit', { min: 1, max: 100 }),
        offset: optionalInteger(args, 'offset', { min: 0, max: 100000 }),
        search: optionalString(args, 'search', 200),
        file: optionalString(args, 'file', 1024),
        author: optionalString(args, 'author', 200),
        branch: optionalString(args, 'branch', 300),
      },
    }),
  },
  {
    name: 'git_branches',
    description: 'List local and remote branches with current branch, ahead/behind and dirty state.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/git/branches', { query: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'git_stage',
    description: 'Stage one file (git add) in a repository. Mutates the index; verify the path and file first.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, file: { type: 'string', description: 'Repository-relative file path.' } },
      required: ['path', 'file'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/stage', {
      body: { path: requireString(args, 'path', 2048), file: requireString(args, 'file', 1024) },
    }),
  },
  {
    name: 'git_unstage',
    description: 'Unstage one file (git restore --staged, or rm --cached on an unborn branch). Mutates the index.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, file: { type: 'string', description: 'Repository-relative file path.' } },
      required: ['path', 'file'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/unstage', {
      body: { path: requireString(args, 'path', 2048), file: requireString(args, 'file', 1024) },
    }),
  },
  {
    name: 'git_stage_all',
    description: 'Stage all changes (git add -A) in a repository. Mutates the index.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/stage-all', { body: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'git_commit',
    description: 'Commit staged changes with a message (git commit -m, non-interactive). Returns the new hash and updated changes; nothing staged returns 409 NOTHING_TO_COMMIT. Mutates the repository; not retried automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        message: { type: 'string', minLength: 1, maxLength: 5000 },
      },
      required: ['path', 'message'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/commit', {
      body: { path: requireString(args, 'path', 2048), message: requireString(args, 'message', 5000) },
    }),
  },
  {
    name: 'git_push',
    description: 'Push the current branch to its remote (auto-sets upstream on first push; non-interactive). Network + repository mutation; not retried automatically.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/push', { body: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'git_branch',
    description: 'Create and check out a new branch in a repository. Validates the branch name; mutates Git refs and the working tree.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, name: { type: 'string', description: 'New branch name.' } },
      required: ['path', 'name'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/branch', {
      body: { path: requireString(args, 'path', 2048), name: requireString(args, 'name', 300) },
    }),
  },
  {
    name: 'git_switch',
    description: 'Switch to an existing local branch in a repository. Refuses when uncommitted changes would be lost.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, name: { type: 'string', description: 'Existing branch name.' } },
      required: ['path', 'name'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('POST', '/api/git/switch', {
      body: { path: requireString(args, 'path', 2048), name: requireString(args, 'name', 300) },
    }),
  },
  {
    name: 'git_fetch',
    description: 'Fetch from a Git remote (default remote with prune enabled). Network access; updates remote-tracking refs.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        remote: { type: 'string', description: 'Remote name (optional).' },
        prune: { type: 'boolean', description: 'Prune deleted remote branches (default true).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = { path: requireString(args, 'path', 2048) };
      const remote = optionalString(args, 'remote', 200);
      if (remote !== undefined) body.remote = remote;
      const prune = optionalBoolean(args, 'prune');
      if (prune !== undefined) body.prune = prune;
      return api('POST', '/api/git/fetch', { body });
    },
  },
  {
    name: 'git_pull',
    description: 'Pull the current branch from its upstream (fast-forward only by default; optional rebase). Mutates the working tree and history.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        rebase: { type: 'boolean', description: 'Rebase instead of merge (default false).' },
        ffOnly: { type: 'boolean', description: 'Fast-forward only (default true).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = { path: requireString(args, 'path', 2048) };
      const rebase = optionalBoolean(args, 'rebase');
      if (rebase !== undefined) body.rebase = rebase;
      const ffOnly = optionalBoolean(args, 'ffOnly');
      if (ffOnly !== undefined) body.ffOnly = ffOnly;
      return api('POST', '/api/git/pull', { body });
    },
  },
  {
    name: 'git_merge',
    description: 'Merge a branch, commit or worktree into the current checkout (git merge --no-edit; optional --no-ff/-m). Refuses uncommitted tracked changes (409 WORKTREE_DIRTY); expectedHead guards concurrent HEAD moves (409 HEAD_CHANGED); conflicts return 409 MERGE_CONFLICT with conflicts[] and abort the merge by default (abortOnConflict=false leaves the conflict state). Run merge_preflight first. Mutates the repository; not retried automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Destination repository or worktree path.' },
        source: { type: 'string', description: 'Branch name, worktree branch or commit hash to merge.' },
        expectedHead: { type: 'string', description: 'Optional HEAD hash prefix guard (409 HEAD_CHANGED when it moved).' },
        noFf: { type: 'boolean', description: 'Always create a merge commit (--no-ff).' },
        message: { type: 'string', maxLength: 5000, description: 'Optional merge commit message.' },
        abortOnConflict: { type: 'boolean', description: 'Abort the merge on conflicts (default true).' },
      },
      required: ['path', 'source'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = { path: requireString(args, 'path', 2048), source: requireString(args, 'source', 200) };
      const expectedHead = optionalString(args, 'expectedHead', 64);
      if (expectedHead !== undefined) body.expectedHead = expectedHead;
      const noFf = optionalBoolean(args, 'noFf');
      if (noFf !== undefined) body.noFf = noFf;
      const message = optionalString(args, 'message', 5000);
      if (message !== undefined) body.message = message;
      const abortOnConflict = optionalBoolean(args, 'abortOnConflict');
      if (abortOnConflict !== undefined) body.abortOnConflict = abortOnConflict;
      return api('POST', '/api/git/merge', { body });
    },
  },
  {
    name: 'worktree_list',
    description: 'List Git worktrees of a repository (path, branch, head, locked, prunable, isMain, isCurrent). Read-only.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/git/worktrees', { query: { path: requireString(args, 'path', 2048) } }),
  },
  {
    name: 'worktree_create',
    description: 'Create a Git worktree for a branch (checks out an existing local branch or creates a new one from base/HEAD) at targetPath or the default sibling directory. Returns the new worktree path and branch.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository or project path.' },
        branch: { type: 'string' },
        base: { type: 'string', description: 'Optional base ref for a new branch.' },
        targetPath: { type: 'string', description: 'Optional absolute target directory (default sibling <repo>-worktrees/<branch>).' },
      },
      required: ['path', 'branch'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = { path: requireString(args, 'path', 2048), branch: requireString(args, 'branch', 300) };
      const base = optionalString(args, 'base', 200);
      if (base !== undefined) body.base = base;
      const targetPath = optionalString(args, 'targetPath', 2048);
      if (targetPath !== undefined) body.targetPath = targetPath;
      return api('POST', '/api/git/worktrees', { body });
    },
  },
  {
    name: 'worktree_remove',
    description: 'Remove a linked Git worktree (the branch itself is kept). Dirty worktrees return 409 WORKTREE_DIRTY unless force=true. Mutates the filesystem and Git metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository or current project path.' },
        worktreePath: { type: 'string', description: 'Absolute path of the linked worktree to remove.' },
        force: { type: 'boolean', description: 'Force removal even with uncommitted changes.' },
      },
      required: ['path', 'worktreePath'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const body = {
        path: requireString(args, 'path', 2048),
        worktreePath: requireString(args, 'worktreePath', 2048),
      };
      const force = optionalBoolean(args, 'force');
      if (force !== undefined) body.force = force;
      return api('DELETE', '/api/git/worktrees', { body });
    },
  },
  {
    name: 'list_project_sessions',
    description: 'Discover running agents for a project, including in-app panes and external terminals (with process identity and resume metadata).',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, refresh: { type: 'boolean' } },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => api('GET', '/api/projects/sessions', {
      query: { path: requireString(args, 'path', 2048), refresh: args?.refresh === true ? 1 : undefined },
    }),
  },
  {
    name: 'restart_pane',
    description: 'Restart a pane process (same pane id, terminal reset).',
    inputSchema: {
      type: 'object',
      properties: { paneId: paneIdSchema },
      required: ['paneId'],
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const paneId = requireString(args, 'paneId', 200);
      return api('POST', `/api/panes/${encodeURIComponent(paneId)}/restart`, { body: {} });
    },
  },
  {
    name: 'webhook_outbox',
    description: 'Inspect or act on the durable webhook retry outbox. Failed deliveries persist without URLs or secrets and retry automatically; action list (default) is read-only, drain retries due entries now, retry revives one dead/pending entry by id, purge-dead deletes dead entries.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'drain', 'retry', 'purge-dead'], description: 'Default list.' },
        id: { type: 'string', maxLength: 200, description: 'Outbox entry id (required for retry).' },
      },
      additionalProperties: false,
    },
    handler: async (args, { api }) => {
      const action = optionalString(args, 'action', 40) ?? 'list';
      if (!['list', 'drain', 'retry', 'purge-dead'].includes(action)) {
        throw toolError('action 必须是 list / drain / retry / purge-dead');
      }
      if (action === 'list') return api('GET', '/api/webhook/outbox');
      if (action === 'retry') {
        const id = requireString(args, 'id', 200);
        return api('POST', '/api/webhook/outbox', { body: { action, id } });
      }
      return api('POST', '/api/webhook/outbox', { body: { action } });
    },
  },
  {
    name: 'run_workbuddy',
    standalone: true,
    description: 'Run WorkBuddy AI (its bundled CodeBuddy CLI) headless on one prompt in a working directory and return its JSON/text output. Uses the local WorkBuddy AI installation and its CLI login; failures include a hint when login or setup is missing.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 8000 },
        cwd: { type: 'string', description: 'Working directory (defaults to the MCP server cwd).' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Default 180000.' },
        permissionMode: { type: 'string', enum: WORKBUDDY_PERMISSION_MODES },
        model: { type: 'string' },
        expert: { type: 'string', description: 'Local WorkBuddy expert agent name (for example frontend-developer or ui-designer); auto-loads its expert plugin and selects --agent.' },
        agent: { type: 'string', description: 'Explicit CodeBuddy agent name passed as --agent.' },
        pluginDir: { type: 'string', description: 'Explicit plugin directory passed as --plugin-dir.' },
        resume: { type: 'string', description: 'Resume a previous CodeBuddy session id.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    handler: async (args, { env, configDir, signal }) => {
      let mcpConfigFile;
      try {
        mcpConfigFile = prepareAgentMcpConfig({ env, configDir }).claudeFile;
      } catch {
        // MCP injection into the external agent is best-effort.
      }
      return runExternalAgent('workbuddy', {
        prompt: requireString(args, 'prompt', 8000),
        cwd: optionalString(args, 'cwd', 2048),
        timeoutMs: optionalInteger(args, 'timeoutMs', { min: 1000, max: 600000 }),
        permissionMode: optionalString(args, 'permissionMode', 40),
        model: optionalString(args, 'model', 100),
        expert: optionalString(args, 'expert', 100),
        agent: optionalString(args, 'agent', 100),
        pluginDir: optionalString(args, 'pluginDir', 2048),
        resume: optionalString(args, 'resume', 100),
      }, { env, configDir, mcpConfigFile, signal });
    },
  },
  {
    name: 'run_zcode',
    standalone: true,
    description: 'Run ZCode CLI headless on one prompt in a working directory and return its JSON/text output. Uses the local ZCode installation; if ZCode has no model selected, the result includes a hint.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 8000 },
        cwd: { type: 'string', description: 'Working directory (defaults to the MCP server cwd).' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Default 180000.' },
        mode: { type: 'string', enum: ZCODE_MODES },
        resume: { type: 'string', description: 'Resume a previous ZCode session id.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    handler: async (args, { env, configDir, signal }) => runExternalAgent('zcode', {
      prompt: requireString(args, 'prompt', 8000),
      cwd: optionalString(args, 'cwd', 2048),
      timeoutMs: optionalInteger(args, 'timeoutMs', { min: 1000, max: 600000 }),
      mode: optionalString(args, 'mode', 40),
      resume: optionalString(args, 'resume', 100),
    }, { env, configDir, signal }),
  },
];

export const MCP_TOOLS = [...BASE_MCP_TOOLS, ...EXTRA_MCP_TOOLS];
const TOOL_BY_NAME = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

// Standalone tools (run_workbuddy / run_zcode) bypass REST, so audit them here.
async function recordStandaloneAudit(name, args, { env, configDir, started, ok, status }) {
  try {
    const dir = resolveAgentConfigDir({ env, configDir });
    const project = typeof args?.path === 'string' && args.path
      ? args.path
      : typeof args?.cwd === 'string' ? args.cwd : '';
    await appendAudit(dir, {
      actor: 'mcp',
      method: 'TOOL',
      route: name,
      status: ok ? 200 : Number.isInteger(status) ? status : 500,
      durationMs: Date.now() - started,
      project,
      target: name,
      summary: `${name} ${ok ? 'ok' : 'failed'}`,
    });
  } catch {
    // Audit writes are best-effort and must never fail the tool call.
  }
}

// Tools whose handlers only read state. Only these may be retried automatically
// after a cached server connection becomes unreachable: a dropped response on a
// mutating tool (send_input, delegate_prompt, write_file, ...) may already have
// been executed by the server, so replaying it could duplicate side effects.
const RETRY_SAFE_TOOLS = new Set([
  'list_panes', 'read_pane', 'wait_for_pane', 'list_attention',
  'agent_catalog', 'agent_resources', 'probe_agents', 'audit_log', 'diagnostics_bundle', 'project_budget',
  'list_tasks', 'preview_dispatch', 'task_monitor', 'list_task_findings',
  'session_history', 'session_detail', 'session_usage',
  'worktree_risks', 'merge_preflight',
  'list_checkpoints', 'checkpoint_diff',
  'search_project', 'list_project_files', 'read_file', 'knowledge_search', 'knowledge_read',
  'list_scripts', 'list_ports',
  'git_status', 'git_diff', 'git_log', 'git_branches',
  'list_project_sessions',
]);

export async function callTool(name, args, { env = process.env, configDir, fetchImpl = fetch, signal, serverCache } = {}) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) throw toolError(`未知工具：${name}`, undefined, 'UNKNOWN_TOOL');
  if (!isToolAllowedForProfile(name, env.AGENTSPLIT_MCP_PROFILE)) throw toolError(`工具 ${name} 不在当前工具集（profile=${env.AGENTSPLIT_MCP_PROFILE}）内`, 403, 'TOOL_NOT_IN_PROFILE');
  if (signal?.aborted) throw toolError('请求已取消', undefined, 'CANCELLED');
  const normalized = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  // Standalone tools (external agent CLIs) do not need a running AgentSplit server.
  if (tool.standalone) {
    const started = Date.now();
    try {
      const result = await tool.handler(normalized, { env, configDir, signal });
      await recordStandaloneAudit(name, normalized, { env, configDir, started, ok: true });
      return result;
    } catch (error) {
      await recordStandaloneAudit(name, normalized, {
        env, configDir, started, ok: false, status: Number(error?.status) || 500, error,
      });
      throw error;
    }
  }
  const cache = serverCache && typeof serverCache === 'object' ? serverCache : null;
  const ttlMs = Math.max(0, Number(cache?.ttlMs) || 30000);
  const cached = cache?.server && Date.now() - (Number(cache.at) || 0) < ttlMs ? { ...cache.server } : null;
  const remember = (resolved) => {
    if (!cache) return;
    // Never cache the probe's state snapshot: list_panes must read fresh state.
    cache.server = { baseUrl: resolved.baseUrl, token: resolved.token, source: resolved.source };
    cache.at = Date.now();
  };
  const run = (target) => tool.handler(normalized, {
    server: target,
    api: createApi(target, fetchImpl, signal),
    env,
    configDir,
    signal,
    fetchImpl,
  });
  let server = cached;
  if (!server) {
    server = await resolveAgentServer({ env, configDir, fetchImpl });
    remember(server);
  }
  const forget = () => {
    if (!cache) return;
    cache.server = null;
    cache.at = 0;
  };
  try {
    return await run(server);
  } catch (error) {
    if (signal?.aborted) throw error;
    // A 401 means the server rejected the request before running it (token rotated
    // or a different instance took the port), so re-resolving once is always safe.
    if (cached && error?.status === 401) {
      forget();
      const resolved = await resolveAgentServer({ env, configDir, fetchImpl });
      remember(resolved);
      return run(resolved);
    }
    if (error?.code === 'UNREACHABLE') {
      // A cached server may have restarted on a different port. Mutating tools
      // are never replayed: surface the error and let the next call re-resolve.
      forget();
      if (cached && RETRY_SAFE_TOOLS.has(name)) {
        const resolved = await resolveAgentServer({ env, configDir, fetchImpl });
        remember(resolved);
        return run(resolved);
      }
    }
    throw error;
  }
}

export function createMcpServer({ env = process.env, configDir, fetchImpl = fetch, version = VERSION } = {}) {
  const serverCache = { server: null, at: 0 };
  async function handleMessage(message, { signal } = {}) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = message;
    if (id === undefined) return null; // notifications (initialized, cancelled) omit id and need no response
    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'agentsplit', version },
            instructions: SERVER_INSTRUCTIONS,
          },
        };
      }
      case 'server/discover':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: SUPPORTED_VERSIONS,
            capabilities: { tools: {} },
            instructions: SERVER_INSTRUCTIONS,
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          // 2026-07-28 requires resultType/ttlMs/cacheScope on cacheable
          // results; earlier revisions ignore the extra fields.
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            tools: filterToolsForProfile(MCP_TOOLS, env.AGENTSPLIT_MCP_PROFILE).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          },
        };
      case 'tools/call': {
        const name = params?.name;
        const tool = TOOL_BY_NAME.get(name);
        if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
        const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
        try {
          const result = await callTool(name, args, { env, configDir, fetchImpl, signal, serverCache });
          return { jsonrpc: '2.0', id, result: { resultType: 'complete', isError: false, content: [{ type: 'text', text: JSON.stringify(result) }] } };
        } catch (error) {
          if (error?.code === 'CANCELLED') {
            return { jsonrpc: '2.0', id, error: { code: -32800, message: 'Request cancelled' } };
          }
          const payload = { error: error?.message || String(error) };
          if (error?.status !== undefined) payload.status = error.status;
          if (error?.code !== undefined) payload.code = error.code;
          return {
            jsonrpc: '2.0',
            id,
            result: { resultType: 'complete', isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] },
          };
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }
  return { handleMessage };
}

/** Serve MCP over stdio: newline-delimited JSON-RPC on stdin/stdout, logs only on stderr. */
export function runMcpStdio({ input = process.stdin, output = process.stdout, env = process.env, configDir, fetchImpl = fetch } = {}) {
  const server = createMcpServer({ env, configDir, fetchImpl });
  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Map();
  const pending = new Set();
  const send = (message) => {
    if (message) output.write(`${JSON.stringify(message)}\n`);
  };
  const track = (promise) => {
    const tracked = promise.catch((error) => {
      process.stderr.write(`[agentsplit-mcp] ${error?.stack || error}\n`);
    }).finally(() => {
      pending.delete(tracked);
    });
    pending.add(tracked);
    return tracked;
  };
  const handleItem = async (message) => {
    if (message && typeof message === 'object' && message.method === 'notifications/cancelled') {
      const controller = inFlight.get(message.params?.requestId);
      if (controller) controller.abort();
      return undefined;
    }
    const id = message && typeof message === 'object' ? message.id : undefined;
    const isRequest = id !== undefined;
    const controller = isRequest ? new AbortController() : null;
    if (controller) inFlight.set(id, controller);
    try {
      const response = await server.handleMessage(message, { signal: controller?.signal });
      // MCP cancellation: a cancelled request must not emit a response.
      return controller?.signal.aborted ? undefined : response;
    } finally {
      if (controller && inFlight.get(id) === controller) inFlight.delete(id);
    }
  };
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    track((async () => {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      if (Array.isArray(message)) {
        const responses = (await Promise.all(message.map((item) => handleItem(item)))).filter(Boolean);
        if (responses.length) output.write(`${JSON.stringify(responses)}\n`);
        return;
      }
      send(await handleItem(message));
    })());
  });
  return new Promise((resolve) => {
    rl.on('close', () => {
      for (const controller of inFlight.values()) controller.abort();
      Promise.allSettled([...pending]).finally(resolve);
    });
  });
}

function readArgJson(raw) {
  if (raw === undefined || raw === '') return {};
  let text = raw;
  if (raw === '-') text = fs.readFileSync(0, 'utf8');
  else if (raw.startsWith('@')) text = fs.readFileSync(raw.slice(1), 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw toolError(`参数不是有效 JSON：${error.message}`);
  }
}

export async function runCli(argv, { env = process.env, configDir, fetchImpl = fetch, stdout = process.stdout, stderr = process.stderr } = {}) {
  const [command, ...rest] = argv;
  if (!command || command === 'serve') {
    await runMcpStdio({ env, configDir, fetchImpl });
    return 0;
  }
  if (command === 'list') {
    const tools = filterToolsForProfile(MCP_TOOLS, env.AGENTSPLIT_MCP_PROFILE).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    stdout.write(`${JSON.stringify({ tools }, null, 2)}\n`);
    return 0;
  }
  if (command === 'status') {
    const externalAgents = describeExternalAgents({ env, configDir });
    try {
      const server = await resolveAgentServer({ env, configDir, fetchImpl });
      stdout.write(`${JSON.stringify({
        baseUrl: server.baseUrl,
        source: server.source,
        version: server.state?.version ?? null,
        panes: Array.isArray(server.state?.panes) ? server.state.panes.length : null,
        externalAgents,
      }, null, 2)}\n`);
      return 0;
    } catch (error) {
      stderr.write(`${JSON.stringify({ error: error?.message || String(error), externalAgents }, null, 2)}\n`);
      return 1;
    }
  }
  if (command === 'call') {
    const name = rest[0];
    if (!name) {
      stderr.write('用法：agentsplit-mcp call <tool> [JSON 参数 | @file | -]\n');
      return 2;
    }
    let args;
    try {
      args = readArgJson(rest[1]);
    } catch (error) {
      stderr.write(`${error.message}\n`);
      return 2;
    }
    try {
      const result = await callTool(name, args, { env, configDir, fetchImpl });
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    } catch (error) {
      const payload = { error: error?.message || String(error) };
      if (error?.status !== undefined) payload.status = error.status;
      if (error?.code !== undefined) payload.code = error.code;
      stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 1;
    }
  }
  stderr.write(`未知命令：${command}\n`);
  return 2;
}
