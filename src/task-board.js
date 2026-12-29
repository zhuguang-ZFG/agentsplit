import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { addWorktree, listWorktrees } from './worktrees.js';
import { createJsonStore } from './store/json-store.js';
import { serializeFileMutation } from './file-store.js';
import { enrichDispatch } from './capabilities/task-context.js';
import { workspaceKey } from './project-workspaces.js';
import { isPathInsideProject } from './sessions.js';
import { comparisonTarget, isAvailableAgent, matchesTarget } from '../public/src/comparison-target.js';
import { recommendInWorkspace, workspacesOverlap } from '../public/src/task-recommendation.js';
import { deliveryLabel, taskPane, taskSignal } from '../public/src/task-execution.js';
import { budgetExceededMessage, budgetIndeterminateMessage, budgetOverrideAllowed, checkProjectBudget } from './project-budgets.js';
import { readWorkbenchFocus } from './workbench-focus.js';

const TASK_BOARD_VERSION = 2;
const MAX_TASKS = 5000;
const MAX_ACTIVITY = 100;
const STATUSES = new Set(['todo', 'in_progress', 'blocked', 'done']);
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const FIX_PRIORITY = new Map([['P0', 'urgent'], ['P1', 'high'], ['P2', 'normal'], ['P3', 'low']]);
const TEXT_FIELDS = {
  title: 300,
  description: 12000,
  projectPath: 2048,
  branch: 300,
  issue: 500,
  paneId: 200,
  paneCreatedAt: 40,
  sessionId: 300,
  agentId: 300,
  acceptance: 4000,
  model: 200,
  usage: 200,
  checkpointId: 200,
};
const locks = new Map();

const STARTER_TEMPLATES = [
  {
    id: 'parallel', name: '前后端并行交付', builtin: true,
    steps: [
      { title: '约定接口与验收范围', priority: 'high', description: '列明请求、响应、错误分支和边界条件。', acceptance: '前后端可依据同一份示例独立开发。', dependencies: [] },
      { title: '实现服务端', priority: 'normal', description: '按接口约定实现数据处理与校验。', acceptance: '正常和异常请求均有验证结果。', dependencies: [0] },
      { title: '实现客户端', priority: 'normal', description: '按接口约定完成界面和交互。', acceptance: '加载、空结果和失败状态可操作。', dependencies: [0] },
      { title: '联调与交叉审阅', priority: 'high', description: '核对两端契约和集成结果，记录遗留问题。', acceptance: '关键路径实测通过，审阅问题均已处理。', dependencies: [1, 2] },
    ],
  },
  {
    id: 'repair', name: '缺陷修复与复核', builtin: true,
    steps: [
      { title: '定位根因', priority: 'high', description: '整理触发条件、受影响范围和预期行为。', acceptance: '有可重复的复现步骤和根因证据。', dependencies: [] },
      { title: '实施修复', priority: 'high', description: '修复根因并覆盖相邻场景。', acceptance: '复现步骤和相关回归检查通过。', dependencies: [0] },
      { title: '独立复核', priority: 'normal', description: '由另一位 Agent 核对变更及验证证据。', acceptance: '记录复核结论和待解决的问题。', dependencies: [1] },
    ],
  },
];

function cleanText(value, limit = 4000) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}
function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function taskFile(configDir) { return path.join(configDir, 'task-board.json'); }

function taskBoardStore(file) {
  return createJsonStore({
    file,
    version: TASK_BOARD_VERSION,
    mode: 0o600,
    defaults: () => ({ revision: 0, tasks: [], templates: [] }),
    migrations: { 1: (data) => data },
    quarantine: false,
    validate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          !Array.isArray(value.tasks) || !Array.isArray(value.templates)) {
        throw Object.assign(new Error('任务板文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return {
        revision: Number.isSafeInteger(value?.revision) && value.revision >= 0 ? value.revision : 0,
        tasks: value.tasks.filter((task) => task && typeof task.id === 'string'),
        templates: value.templates,
      };
    },
  });
}

async function load(file) {
  return taskBoardStore(file).read();
}

async function writeBoard(file, data) {
  return taskBoardStore(file).write(data);
}

export async function readTaskBoardTasks(configDir) {
  const board = await load(taskFile(configDir));
  return board.tasks;
}

function pickText(input, old) {
  const result = {};
  for (const [field, limit] of Object.entries(TEXT_FIELDS)) {
    result[field] = cleanText(input[field] ?? old[field], limit);
  }
  return result;
}

function normalize(input, old, tasks) {
  const fields = pickText(input, old);
  if (input.workspaceReleased !== undefined && typeof input.workspaceReleased !== 'boolean') {
    throw fail('workspaceReleased 必须是布尔值');
  }
  const status = input.status ?? old.status ?? 'todo';
  const workspaceReleased = input.workspaceReleased !== undefined
    ? input.workspaceReleased === true
    : status === 'in_progress' && old?.status !== 'in_progress'
      ? false
      : old?.workspaceReleased === true;
  const task = {
    ...old,
    ...fields,
    status,
    priority: input.priority ?? old.priority ?? 'normal',
    workspaceReleased,
  };
  if (!task.title) throw fail('任务标题不能为空');
  if (!STATUSES.has(task.status)) throw fail('任务状态无效');
  if (!PRIORITIES.has(task.priority)) throw fail('任务优先级无效');
  const deps = input.dependencies === undefined ? (old.dependencies || []) : input.dependencies;
  if (!Array.isArray(deps)) throw fail('任务依赖格式无效');
  const unique = [...new Set(deps)];
  const ids = unique.length && new Set(tasks.map((t) => t.id));
  if (unique.length > 100) throw fail('依赖数量过多');
  for (const dep of unique) {
    if (typeof dep !== 'string' || !dep) throw fail('任务依赖 ID 无效');
    if (dep === task.id) throw fail('任务不能依赖自身');
    if (!ids.has(dep)) throw fail(`依赖的任务不存在：${dep}`);
  }
  task.dependencies = unique;
  if (old.worktreePath && (task.projectPath !== old.projectPath || task.branch !== old.branch)) {
    throw fail('请先解除独立工作区关联，再修改工程或分支');
  }
  if (task.checkpointId !== old.checkpointId) task.checkpointPath = old.worktreePath || task.projectPath;
  return task;
}

function assertNoCycle(tasks, byId) {
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependencies || []) {
      if (byId.has(dependency) && visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if (tasks.some((task) => visit(task.id))) throw fail('任务依赖不能形成循环');
}

function withActivity(task, text, at = new Date().toISOString()) {
  return { ...task, activity: [...(task.activity || []), { at, text: cleanText(text, 500) }].slice(-MAX_ACTIVITY) };
}

function newTask(input, tasks, now) {
  if (tasks.length >= MAX_TASKS) throw fail('任务数量已达上限', 413);
  const task = normalize(input, {
    id: crypto.randomUUID(), createdAt: now, updatedAt: now, activity: [], startedAt: '', finishedAt: '', elapsedMs: 0,
  }, tasks);
  if (task.status === 'in_progress' && !task.startedAt) task.startedAt = now;
  task.finishedAt = task.status === 'done' ? now : '';
  if (task.startedAt) task.elapsedMs = Math.max(0, Date.parse(task.finishedAt || now) - Date.parse(task.startedAt));
  return withActivity(task, '创建任务', now);
}

// Templates reference steps by position, never by IDs from another board or run.
function templateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) throw fail('模板需要 1–20 项任务');
  const result = steps.map((step, index) => {
    const { priority = 'normal', dependencies = [] } = step || {};
    if (!PRIORITIES.has(priority)) throw fail('任务优先级无效');
    if (!Array.isArray(dependencies) || dependencies.length >= steps.length ||
        dependencies.some((id) => !Number.isInteger(id) || id < 0 || id >= steps.length || id === index) ||
        new Set(dependencies).size !== dependencies.length) throw fail(`第 ${index + 1} 项任务的依赖无效`);
    const fields = {};
    for (const [key, max] of Object.entries({ title: 200, agentId: 200, description: 4000, acceptance: 2000 })) {
      const value = step?.[key] ?? '';
      if (typeof value !== 'string' || value.length > max) throw fail(`第 ${index + 1} 项任务的字段无效或过长`);
      fields[key] = value.trim();
    }
    if (!fields.title) throw fail(`请填写第 ${index + 1} 项任务的标题`);
    return { ...fields, priority, dependencies };
  });
  const nodes = result.map((step, id) => ({ id, dependencies: step.dependencies }));
  assertNoCycle(nodes, new Map(nodes.map((node) => [node.id, node])));
  return result;
}

function projectTemplates(data, projectKey) {
  return { revision: data.revision, templates: [...STARTER_TEMPLATES, ...data.templates.filter((item) => item.projectKey === projectKey)] };
}

function changeTemplates(data, projectPath, body, now) {
  const projectKey = workspaceKey(projectPath);
  const { templates } = projectTemplates(data, projectKey);
  const current = templates.find((item) => item.id === body.id);
  const { action } = body;
  if (!['create', 'update', 'delete', 'apply'].includes(action)) throw fail('模板操作无效');
  if (action !== 'create' && !current) throw fail('本工程中没有此模板', 404);
  if (action === 'apply') {
    const goal = body.goal ?? '';
    if (typeof goal !== 'string' || goal.length > 80) throw fail('本次目标最多 80 个字符');
    const prefix = goal.trim() ? `${goal.trim()} · ` : '';
    const steps = templateSteps(current.steps);
    if (data.tasks.length + steps.length > MAX_TASKS) throw fail('任务数量已达上限，未创建任务', 413);
    const created = steps.map((step) => newTask({ ...step, title: prefix + step.title, projectPath, dependencies: [] }, data.tasks, now));
    for (const [index, task] of created.entries()) task.dependencies = steps[index].dependencies.map((id) => created[id].id);
    data.tasks.push(...created);
    return { createdIds: created.map((task) => task.id) };
  }
  if (action !== 'create' && current.builtin) throw fail('内置模板只能复制，不能修改或删除', 403);
  if (action === 'delete') {
    data.templates.splice(data.templates.indexOf(current), 1);
    return {};
  }
  const name = body.name;
  if (typeof name !== 'string' || !name.trim() || name.length > 80) throw fail('请填写 1–80 个字符的模板名称');
  if (templates.some((item) => item.name === name.trim() && (action === 'create' || item !== current))) throw fail('本工程已有同名模板', 409);
  const steps = templateSteps(body.steps);
  if (action === 'update') {
    Object.assign(current, { name: name.trim(), steps });
    return { id: current.id };
  }
  if (templates.length - STARTER_TEMPLATES.length >= 30 || data.templates.length >= 150) throw fail('已达模板上限（每工程 30 个，本机共 150 个）', 413);
  const id = crypto.randomUUID();
  data.templates.push({ id, projectKey, name: name.trim(), steps });
  return { id };
}

function reviewText(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw fail(`${label}须为 1–${limit} 字符`);
  return value.trim();
}

// Only these commands can create review links or record a verdict. Generic task
// edits never accept review history, resolution flags or child IDs from clients.
function applyReview(source, command, tasks, byId, now) {
  const reviews = source.reviews || [];
  const note = (text) => withActivity({ ...source, reviews, updatedAt: now }, text, now);
  if (command.action === 'record') {
    if (reviews.length >= 100) throw fail('每项任务最多保存 100 次审阅', 413);
    const items = command.findings;
    if (!Array.isArray(items) || items.length > 50) throw fail('每次审阅最多记录 50 个问题');
    const seen = new Set();
    const findings = items.map((item) => {
      if (!FIX_PRIORITY.has(item?.severity)) throw fail('问题级别须为 P0–P3');
      const text = reviewText(item?.text, 1000, '问题描述');
      if (seen.has(text)) throw fail('问题清单包含重复项');
      seen.add(text);
      return { id: crypto.randomUUID(), severity: item.severity, text, fixTaskId: '', resolvedAt: '', checks: [] };
    });
    const reviewer = reviewText(command.reviewer, 200, '审阅人');
    const summary = reviewText(command.summary, 4000, '审阅结论');
    const round = reviews.length + 1;
    const { recheckDecisions: decisions = [] } = command;
    if (!Array.isArray(decisions)) throw fail('复审决定格式无效');
    const pending = new Map();
    for (const review of reviews) {
      for (const finding of review.findings) {
        if (!finding.resolvedAt) pending.set(finding.id, finding);
      }
    }
    const decisionIds = new Set();
    for (const decision of decisions) {
      if (!decision || !['approved', 'returned'].includes(decision.verdict) || typeof decision.findingId !== 'string' || decisionIds.has(decision.findingId)) {
        throw fail('复审决定格式无效');
      }
      decisionIds.add(decision.findingId);
      const finding = pending.get(decision.findingId);
      const fix = finding?.fixTaskId && byId.get(finding.fixTaskId);
      if (!fix || fix.status !== 'done') throw fail('只有已完成的修复任务才能提交复审决定', 409);
      const feedback = decision.summary === undefined ? summary : reviewText(decision.summary, 1000, '单项复审意见');
      finding.checks = Array.isArray(finding.checks) ? finding.checks : [];
      finding.checks.push({ round, at: now, reviewer, summary: feedback, verdict: decision.verdict, fixTaskId: fix.id });
      if (decision.verdict === 'approved') {
        finding.resolvedAt = now;
        pending.delete(finding.id);
      } else {
        finding.resolvedAt = '';
        const index = tasks.indexOf(fix);
        tasks[index] = withActivity({ ...fix, dispatch: undefined, status: 'todo', startedAt: '', finishedAt: '', elapsedMs: 0, updatedAt: now,
          reviewFeedback: feedback }, `复审退回：${feedback}`, now);
      }
    }
    const unresolved = pending.size;
    const expectedVerdict = unresolved + findings.length ? 'changes_requested' : 'approved';
    if (command.verdict !== expectedVerdict) throw fail('请先完成既有问题复审，或核对本轮审阅结论');
    const review = { id: crypto.randomUUID(), round, parentReviewId: reviews.at(-1)?.id || '', at: now, reviewer, summary, verdict: expectedVerdict, findings };
    return withActivity({ ...source, reviews: [...reviews, review], updatedAt: now },
      `审阅第 ${review.round} 轮 · ${review.reviewer}：${findings.length ? `${findings.length} 个新问题` : unresolved ? '仍有问题待修复' : '本轮通过'}`, now);
  }

  const review = reviews.find((entry) => entry.id === command.reviewId);
  const finding = review?.findings.find((entry) => entry.id === command.findingId);
  if (!finding) throw fail('审阅问题不存在', 404);
  if (finding.resolvedAt) throw fail('该问题已复审通过', 409);
  if (command.action === 'createFix') {
    if (finding.fixTaskId) throw fail('该问题已有修复任务', 409);
    if (source.status !== 'done') {
      throw Object.assign(fail('来源任务尚未完成，请先将其标记为完成后再创建修复任务', 409), { code: 'SOURCE_NOT_DONE' });
    }
    const fix = newTask({
      title: `修复 [${finding.severity}] ${finding.text}`,
      description: `来源任务：${source.title}\n审阅人：${review.reviewer}\n问题：${finding.text}\n审阅结论：${review.summary}`,
      acceptance: `验证问题已修复并提供证据，提交复审。${source.acceptance ? `\n原验收标准：${source.acceptance}` : ''}`,
      priority: FIX_PRIORITY.get(finding.severity), projectPath: source.worktreePath || source.projectPath,
      branch: source.branch, issue: source.issue, dependencies: [source.id],
    }, tasks, now);
    fix.reviewSource = { taskId: source.id, reviewId: review.id, findingId: finding.id };
    tasks.push(fix);
    finding.fixTaskId = fix.id;
    return note(`已创建修复任务：${fix.title}`);
  }
  throw fail('未知的审阅操作');
}

function updateFixLink(tasks, byId, old, next, now) {
  const link = old.reviewSource;
  const source = byId.get(link.taskId);
  const review = source.reviews.find((item) => item.id === link.reviewId);
  const finding = review.findings.find((item) => item.id === link.findingId);
  let label;
  if (!next) {
    finding.fixTaskId = '';
    label = '删除修复任务';
  } else if (next.status === 'done') {
    label = '修复完成，待复审';
  } else if (old.status === 'done') {
    finding.resolvedAt = '';
    label = '重新打开修复任务';
  } else return;
  tasks[tasks.indexOf(source)] = withActivity({ ...source, updatedAt: now }, `${label}：${old.title}`, now);
}

function dependenciesMet(task, byId) {
  return task.dependencies.every((id) => byId.get(id)?.status === 'done');
}

// Compare actual edges, not client-supplied flags. Reopening a prerequisite
// must re-arm the notification without changing a dependent's manual status.
function updateReadiness(tasks, before, after, now) {
  const ready = [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const old = before.get(task.id);
    const isReady = task.status !== 'done' && task.dependencies.length && dependenciesMet(task, after);
    if (!isReady) {
      if (task.dependenciesReadyAt) tasks[i] = { ...task, dependenciesReadyAt: '', updatedAt: now };
      continue;
    }
    if (old && old.status !== 'done' && old.dependencies.length && dependenciesMet(old, before)) continue;
    tasks[i] = withActivity({ ...task, dependenciesReadyAt: now, updatedAt: now }, '所有前置任务均已完成，可以开始', now);
    ready.push({ id: task.id, title: task.title, projectPath: task.projectPath, dependenciesReadyAt: now });
  }
  return ready;
}

async function allocateWorktree(task, options, git) {
  // Todo tasks can own an isolated worktree and still go through preview_dispatch /
  // dispatch_tasks (which only accept todo tasks); in_progress stays supported.
  if (task.status !== 'todo' && task.status !== 'in_progress') {
    throw fail('请先将任务设为待办或进行中再分配工作区');
  }
  if (!path.isAbsolute(task.projectPath)) throw fail('任务必须关联有效工程路径');
  const branch = String(options.branch || task.branch || '').trim();
  if (!branch) throw fail('请输入分支名');
  if (task.worktreePath) {
    const { worktrees } = await listWorktrees(task.projectPath, git);
    const linked = worktrees.find((item) => item.exists && !item.isMain && !item.prunable &&
      item.branch === task.branch && path.relative(task.worktreePath, item.path) === '');
    if (!linked || branch !== task.branch) throw fail('关联工作区或分支已变化，请先检查并解除关联', 409);
    return linked;
  }
  const result = await addWorktree(task.projectPath, { branch, base: options.base }, git);
  const target = result.worktree;
  if (!target?.exists || target.isMain || target.branch !== branch) {
    throw fail(`请检查 Git 工作区 ${result.projectPath}，身份核对失败，未更改任务记录`);
  }
  return target;
}

const samePath = (a, b) => workspaceKey(a) === workspaceKey(b);

const paneContext = {
  samePath,
  isPathInsideProject: (child, parent) => path.isAbsolute(child) && path.isAbsolute(parent) && isPathInsideProject(child, parent),
  paneBelongsToProject(pane, project) {
    if (!project) return true;
    return pane.projectPath ? samePath(pane.projectPath, project) : isPathInsideProject(pane.cwd, project);
  },
};

function bindPane(task, old, body, manager) {
  if (!task.paneId) {
    task.paneCreatedAt = '';
    return;
  }
  const pane = manager.getMeta(task.paneId);
  // MCP can specify just the ID. Never inherit the timestamp of a different pane,
  // or silently rebind the same ID after a restart of the server.
  const expected = body.paneCreatedAt ?? (old?.paneId === task.paneId ? old.paneCreatedAt : '');
  if (!pane || (expected && String(pane.createdAt) !== String(expected)) ||
      !paneContext.paneBelongsToProject(pane, task.worktreePath || task.projectPath)) {
    throw fail('所选窗格已变化或不属于该工作区，请重新选择或取消关联。', 409);
  }
  task.paneCreatedAt = String(pane.createdAt);
}

function monitorSnapshot(data, params, manager) {
  const result = { revision: data.revision };
  // Board revisions do not track PTY events. The UI already has a WebSocket;
  // stateless callers can request fresh signals even on a revision hit.
  if (params.get('revision') !== String(data.revision)) result.tasks = [];
  const panes = params.get('live') === '1' ? new Map() : null;
  if (panes) result.signals = [];
  if (!result.tasks && !panes) return result;
  for (const task of data.tasks) {
    const { id, status, dispatch, paneId } = task;
    if (!dispatch && status !== 'in_progress' && status !== 'blocked') continue;
    if (result.tasks) {
      const { title, projectPath, worktreePath, agentId, sessionId, paneCreatedAt, startedAt, finishedAt } = task;
      result.tasks.push({ id, title, status, projectPath, worktreePath, agentId, sessionId, paneId, paneCreatedAt, dispatch, startedAt, finishedAt });
    }
    if (panes && status !== 'done') {
      if (paneId && !panes.has(paneId)) panes.set(paneId, manager.getMeta(paneId));
      const pane = taskPane(task, panes.get(paneId), paneContext);
      result.signals.push({ id, delivery: dispatch?.delivery, ...taskSignal(task, pane, true) });
    }
  }
  return result;
}

async function dispatchTasks(data, body, manager, git, file, configDir) {
  const { action, items } = body;
  const sending = action === 'send';
  if (!['preview', 'assign', 'send'].includes(action) || !Array.isArray(items) || !items.length || items.length > 6 ||
      items.some((item) => !item?.id || typeof item.id !== 'string') || new Set(items.map((item) => item.id)).size !== items.length) {
    throw fail('请选择 1–6 项不同的待办任务');
  }
  if (sending && items.some(({ prompt }) => typeof prompt !== 'string' || !prompt.trim() || prompt.length > 6000 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(prompt))) {
    throw fail('每项任务需要 1–6000 字符的单行提示');
  }
  const byId = new Map(data.tasks.map((task) => [task.id, task]));
  const selected = items.map(({ id }) => {
    const task = byId.get(id);
    if (task?.status !== 'todo' || !dependenciesMet(task, byId)) throw fail('任务已不在可开工列表，请刷新', 409);
    if (!task.projectPath || !path.isAbsolute(task.projectPath)) throw fail(`请先为「${task.title}」指定工程目录`);
    return task;
  });
  const repos = new Map();
  const checkouts = await Promise.all(selected.map(async (task) => {
    const key = workspaceKey(task.projectPath);
    if (!repos.has(key)) repos.set(key, listWorktrees(task.projectPath, git));
    const info = await repos.get(key);
    const dir = task.worktreePath || info.gitRoot || info.projectPath;
    const checkout = info.worktrees.find((wt) => samePath(wt.path, dir));
    if (info.isGit && (!checkout?.exists || checkout.prunable || checkout.locked || checkout.bare)) {
      throw fail(`「${task.title}」工作区已失效或锁定`, 409);
    }
    let root;
    try {
      root = await fs.realpath(dir);
    } catch {
      throw fail(`「${task.title}」的工作区不存在或不可访问：${dir}`, 409);
    }
    return { info, root, branch: checkout?.branch ?? null, head: checkout?.head ?? null };
  }));
  const panes = manager.listPanes().filter(isAvailableAgent);
  const targets = new Set();
  const plan = selected.map((task, i) => {
    const { info, root, branch, head } = checkouts[i];
    if (checkouts.some((other, j) => j < i && workspacesOverlap(other.root, root, paneContext))) {
      throw fail(`「${task.title}」与其他所选任务的工作区重叠，请分配独立 Worktree`, 409);
    }
    const dir = task.worktreePath || task.projectPath;
    const local = panes.filter((pane) => samePath(pane.projectPath || pane.cwd, dir));
    const { pane, reason } = recommendInWorkspace(task, data.tasks, local, paneContext, info, root);
    if (!pane) throw fail(`「${task.title}」：${reason}`, 409);
    const previous = items[i];
    if (action !== 'preview' && (!matchesTarget(pane, previous.target) || root !== previous.root || branch !== previous.branch || head !== previous.head)) {
      throw fail(`「${task.title}」的 Agent、会话或工作区已变化，请重新预览`, 409);
    }
    if (targets.has(pane.id)) throw fail('不能重复分配同一窗格', 409);
    targets.add(pane.id);
    return { id: task.id, target: comparisonTarget(pane), reason, root, branch, head };
  });
  const budgetProjects = [...new Map(selected.map((task) => [workspaceKey(task.projectPath), task.projectPath])).values()];
  const budgetChecks = await Promise.all(budgetProjects.map((projectPath) => checkProjectBudget({
    configDir,
    projectPath,
    env: git.env,
  })));
  const budget = {
    projects: budgetChecks,
    exceeded: budgetChecks.some((item) => item.exceeded),
    indeterminate: budgetChecks.some((item) => item.indeterminate),
    warning: budgetChecks.some((item) => item.warning),
  };
  if (action === 'preview') return { revision: data.revision, plan, budget };
  const exceeded = budgetChecks.find((item) => item.exceeded);
  const indeterminate = budgetChecks.find((item) => item.indeterminate);
  if (indeterminate && body.overrideBudget === true && !budgetOverrideAllowed(git.env)) {
    const error = fail('工程用量统计不完整：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 时使用；请修复/清理会话数据', 409);
    error.code = 'BUDGET_OVERRIDE_FORBIDDEN';
    error.details = { budget };
    throw error;
  }
  if (indeterminate && body.overrideBudget !== true) {
    const error = fail(budgetIndeterminateMessage(indeterminate), 409);
    error.code = 'BUDGET_INDETERMINATE';
    error.details = { budget };
    throw error;
  }
  if (exceeded && body.overrideBudget === true && !budgetOverrideAllowed(git.env)) {
    const error = fail('工程预算已达上限：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 时使用；请由用户调整或清除预算', 409);
    error.code = 'BUDGET_OVERRIDE_FORBIDDEN';
    error.details = { budget };
    throw error;
  }
  if (exceeded && body.overrideBudget !== true) {
    const error = fail(budgetExceededMessage(exceeded), 409);
    error.code = 'BUDGET_EXCEEDED';
    error.details = { budget };
    throw error;
  }

  const prompts = sending ? await enrichDispatch(configDir, git.env, selected, items) : [];
  const now = new Date().toISOString();
  const batchId = crypto.randomUUID();
  const assignments = plan.map(({ id, target }) => {
    const task = byId.get(id);
    const startedAt = task.startedAt || now;
    const index = data.tasks.indexOf(task);
    data.tasks[index] = withActivity({
      ...task, status: 'in_progress', workspaceReleased: false, startedAt, finishedAt: '', updatedAt: now,
      elapsedMs: Math.max(0, Date.parse(now) - Date.parse(startedAt)),
      paneId: target.id, paneCreatedAt: String(target.createdAt), agentId: target.agentId, sessionId: target.sessionId || '',
      dispatch: { batchId, at: now, restarts: target.restarts, pid: target.pid, delivery: sending ? 'unknown' : 'assigned' },
    }, `调度开工：${target.agentId} · ${target.id}${sending ? '' : ' · 仅关联，未发送'}`, now);
    return index;
  });
  data.revision++;
  await writeBoard(file, data);

  // Crash after assignment must leave an uncertain receipt, never an implicit
  // success or an invitation to replay the input. Do not store the prompts.
  const result = { revision: data.revision, batchId, sent: [], deliveries: {}, budget };
  const live = ({ target }) => {
    const pane = manager.getMeta(target.id);
    return isAvailableAgent(pane) && matchesTarget(pane, target);
  };
  const batchReady = sending && plan.every(live);
  for (const [i, entry] of plan.entries()) {
    const index = assignments[i];
    const task = data.tasks[index];
    if (sending) {
      const prompt = manager.getMeta(entry.target.id)?.remote ? items[i].prompt : prompts[i];
      const delivery = !batchReady || !live(entry) ? 'skipped'
        : manager.write(entry.target.id, prompt + '\r') ? 'written' : 'failed';
      if (delivery === 'written') result.sent.push(entry.id);
      task.dispatch.delivery = delivery;
      if (delivery !== 'written') {
        task.status = 'todo';
        task.startedAt = '';
        task.finishedAt = '';
        task.elapsedMs = 0;
        task.paneId = '';
        task.paneCreatedAt = '';
        task.agentId = '';
        task.sessionId = '';
      }
      data.tasks[index] = withActivity(task, `调度写入：${deliveryLabel(delivery)}`);
    }
    result.deliveries[entry.id] = task.dispatch.delivery;
  }
  if (sending) {
    // A reader may already have observed the assignment revision.
    data.revision++;
    try {
      await writeBoard(file, data);
      result.revision = data.revision;
    } catch (error) {
      result.warning = `分配已保存，但写入回执保存失败（${error.code || '存储错误'}）。请核对窗格，勿重复发送。`;
    }
  }
  return result;
}

export async function handleTaskBoard({ pathname, method, url, req, res, configDir, manager, env = process.env, run, readJsonBody, sendJson, onMutated }) {
  if (pathname !== '/api/tasks' && !pathname.startsWith('/api/tasks/')) return false;
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    sendJson(res, 405, { error: '不支持的方法' });
    return true;
  }
  const file = taskFile(configDir);
  try {
    await fs.mkdir(configDir, { recursive: true });
    const workbenchFile = path.join(configDir, 'workbench.json');
    const withWorkbenchLock = (fn) => serializeFileMutation(workbenchFile, fn);
    const runLocked = (fn) => {
      const previous = locks.get(file) || Promise.resolve();
      const current = previous.catch(() => {}).then(fn);
      locks.set(file, current);
      return current.finally(() => { if (locks.get(file) === current) locks.delete(file); });
    };
    const templates = pathname === '/api/tasks/templates';
    const dispatch = pathname === '/api/tasks/dispatch';
    const monitor = pathname === '/api/tasks/monitor';
    if (monitor && method !== 'GET') throw fail('执行监控只支持 GET', 405);
    if (dispatch && method !== 'POST') throw fail('调度仅支持 POST', 405);
    const project = templates && url.searchParams.get('path')?.trim();
    if (templates && (!project || !path.isAbsolute(project) || project.length > TEXT_FIELDS.projectPath || project.includes('\0'))) {
      throw fail('请选择有效工程目录');
    }
    if (method === 'GET') {
      const data = await load(file);
      if (monitor) {
        sendJson(res, 200, monitorSnapshot(data, url.searchParams, manager));
      } else {
        sendJson(res, 200, templates ? projectTemplates(data, workspaceKey(project)) : { revision: data.revision, tasks: data.tasks });
      }
      return true;
    }
    if (templates && method !== 'POST') throw fail('不支持的模板请求方法', 405);
    const route = /^\/api\/tasks(?:\/([^/]+)(\/worktree)?)?$/.exec(pathname);
    if (!route || (route[2] && method !== 'POST') || (!templates && !dispatch && route[1] && !route[2] && method === 'POST')) throw fail('任务接口不存在', 404);
    let id;
    try { id = !templates && !dispatch && route[1] ? decodeURIComponent(route[1]) : ''; } catch { throw fail('任务 ID 无效'); }
    if (method !== 'POST' && !id) throw fail('缺少任务 ID');
    const body = method === 'DELETE' ? {} : await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('任务格式无效');
    const allocation = route[2] ? body : body.allocateWorktree;
    const review = body.reviewAction;
    if (review !== undefined && (!id || !review || typeof review !== 'object' || Array.isArray(review) || allocation ||
        method !== 'PATCH' || review.action === undefined)) throw fail('审阅请求格式无效');
    if (allocation && (typeof allocation !== 'object' || Array.isArray(allocation))) throw fail('工作区参数格式无效');
    const result = await runLocked(async () => {
      const data = await load(file);
      const rawRevision = body.revision ?? url.searchParams.get('revision');
      const revision = typeof rawRevision === 'string' && /^\d+$/.test(rawRevision) ? Number(rawRevision) : rawRevision ?? undefined;
      if ((templates || dispatch || id || allocation || review) && revision === undefined) throw fail('缺少任务版本号 revision');
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision !== data.revision)) {
        throw Object.assign(fail('任务列表已被其他窗口修改，请刷新后重试', 409), { code: 'TASK_REVISION' });
      }
      if (dispatch) return dispatchTasks(data, body, manager, { env, run }, file, configDir);
      const now = new Date().toISOString();
      if (templates) {
        const result = changeTemplates(data, project, body, now);
        data.revision++;
        await writeBoard(file, data);
        return result.createdIds ? { revision: data.revision, ...result } : { ...projectTemplates(data, workspaceKey(project)), ...result };
      }
      const before = new Map(data.tasks.map((task) => [task.id, task]));
      const old = before.get(id);
      if (id && !old) throw fail('任务不存在', 404);
      let tasks = data.tasks;
      let task;
      if (review) {
        if (!old) throw fail('审阅必须关联已有任务', 404);
        task = applyReview(old, review, tasks, before, now);
        if (old) tasks[tasks.indexOf(old)] = task;
        else tasks.push(task);
      } else if (method === 'DELETE') {
        if (old.reviews?.some((entry) => entry.findings.some((item) => item.fixTaskId))) {
          throw fail('该任务仍关联修复任务，请先删除关联的修复任务', 409);
        }
        tasks = tasks.filter((item) => item.id !== id).map((item) => item.dependencies.includes(id)
          ? withActivity({ ...item, dependencies: item.dependencies.filter((dep) => dep !== id), updatedAt: now }, `移除依赖：已删除任务 ${id}`, now)
          : item);
      } else {
        task = old ? normalize(route[2] ? {} : body, old, tasks) : newTask(body, tasks, now);
        if (task.status === 'in_progress' && !dependenciesMet(task, before)) throw fail('前置任务尚未完成，无法开始', 409);
        if (!route[2] && (body.paneId !== undefined || body.paneCreatedAt !== undefined || (old?.paneId && task.projectPath !== old.projectPath))) {
          bindPane(task, old, body, manager);
        }
        task.updatedAt = now;
        if (task.status !== old?.status) {
          if (task.status === 'in_progress' && !task.startedAt) task.startedAt = now;
          if (task.status === 'done') {
            const previousFinishedAt = old?.previousFinishedAt;
            task.finishedAt = !route[2] && body.restoreFinishedAt === true && typeof previousFinishedAt === 'string' && previousFinishedAt
              ? previousFinishedAt
              : now;
            delete task.previousFinishedAt;
          } else {
            if (old?.status === 'done' && old.finishedAt) task.previousFinishedAt = old.finishedAt;
            task.finishedAt = '';
          }
          if (old) task = withActivity(task, `状态：${old.status} → ${task.status}`, now);
        }
        // Reopening a completed task keeps its last dispatch receipt; only
        // returning active work to todo clears the active dispatch binding.
        if (task.dispatch && ((task.status === 'todo' && old?.status !== 'done') || allocation ||
            body.detachWorktree === true ||
            ['paneId', 'paneCreatedAt', 'agentId', 'sessionId', 'projectPath', 'branch'].some((key) => task[key] !== old[key]))) {
          delete task.dispatch;
        }
        if (old && task.paneId !== old.paneId) task = withActivity(task, task.paneId ? `关联窗格：${task.paneId}` : '取消关联窗格', now);
        if (task.checkpointId && task.checkpointId !== old?.checkpointId) task = withActivity(task, `检查点：${task.checkpointId}`, now);
        if (!route[2] && body.detachWorktree === true && old?.worktreePath) {
          if (allocation) throw fail('不能同时分配和解除工作区');
          task = withActivity({ ...task, worktreePath: '', paneId: '', paneCreatedAt: '' }, `已解除工作区关联，保留目录：${old.worktreePath}`, now);
        }
        if (task.startedAt) task.elapsedMs = Math.max(0, Math.min(30 * 24 * 3600 * 1000, Date.parse(task.finishedAt || now) - Date.parse(task.startedAt)));
        if (old) tasks[tasks.indexOf(old)] = task;
        else tasks.push(task);
      }
      if (old?.reviewSource && old.status !== task?.status) updateFixLink(tasks, before, old, task, now);
      const after = new Map(tasks.map((item) => [item.id, item]));
      assertNoCycle(tasks, after);
      const assertFocusCapacity = async () => {
        const reopened = [];
        for (const [taskId, previous] of before) {
          const current = after.get(taskId);
          if (previous.status === 'done' && current && current.status !== 'done') reopened.push(taskId);
        }
        if (!reopened.length) return;
        const focusIds = await readWorkbenchFocus(configDir);
        if (!reopened.some((taskId) => focusIds.includes(taskId))) return;
        const unfinished = focusIds.filter((taskId) => {
          const current = after.get(taskId);
          return current && current.status !== 'done';
        }).length;
        if (unfinished > 3) {
          throw Object.assign(fail('今日重点已有 3 项未完成任务，请先完成或移除一项后再打开该任务', 409), { code: 'WORKBENCH_FOCUS_LIMIT' });
        }
      };
      const readyTasks = updateReadiness(tasks, before, after, now);
      let worktree;
      if (allocation) {
        await assertFocusCapacity();
        worktree = await allocateWorktree(task, allocation, { env, run });
        if (route[2] && old.worktreePath) return { revision: data.revision, tasks, task: old, worktree, readyTasks: [] };
        if (!task.worktreePath) {
          onMutated?.();
          const index = tasks.findIndex((item) => item.id === task.id);
          tasks[index] = withActivity({
            ...tasks[index], branch: worktree.branch, worktreePath: worktree.path,
            paneId: '', paneCreatedAt: '', checkpointPath: task.checkpointPath || task.projectPath,
          }, `已分配独立 Worktree：${worktree.branch} · ${worktree.path}`, now);
        }
      }
      const next = { revision: data.revision + 1, tasks };
      try {
        await withWorkbenchLock(async () => {
          await assertFocusCapacity();
          await writeBoard(file, { ...next, templates: data.templates });
        });
      } catch (error) {
        if (worktree && !old?.worktreePath && error?.code !== 'WORKBENCH_FOCUS_LIMIT') {
          throw fail(`工作区已创建在 ${worktree.path}，但任务保存失败：${error.message}`, 500);
        }
        throw error;
      }
      return { ...next, readyTasks, task: task && tasks.find((item) => item.id === task.id), worktree };
    });
    sendJson(res, templates || dispatch || id ? 200 : 201, result);
    return true;
  } catch (error) {
    sendJson(res, error.status || 500, { error: error.message || '任务存储失败', code: error.code });
    return true;
  }
}
