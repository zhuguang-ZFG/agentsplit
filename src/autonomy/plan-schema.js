import { createProtocolError } from '../protocol.js';

const RISKS = new Set(['low', 'medium', 'high']);
const REVIEWS = new Set(['none', 'independent']);
const ISOLATIONS = new Set(['shared', 'worktree']);
export const MAX_STEP_DEPS = 30;

function singleLine(text, max = 5200) {
  return String(text || '').replace(/[\s\u00a0]+/g, ' ').trim().slice(0, max);
}

function stringList(value, maxItems, maxItemLen) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw createProtocolError('PLAN_SCHEMA', `数组长度超出限制（最多 ${maxItems} 项）`);
  }
  return value.map((item) => String(item || '').trim().slice(0, maxItemLen)).filter(Boolean);
}

function normalizeId(value, index) {
  const raw = String(value || '').trim();
  if (raw && /^[A-Za-z0-9_.:-]{1,60}$/.test(raw)) return raw;
  return `s${index + 1}`;
}

export function normalizeStep(input, index) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createProtocolError('PLAN_SCHEMA', `第 ${index + 1} 个步骤格式无效`);
  }
  const title = String(input.title || '').trim().slice(0, 300);
  if (!title) throw createProtocolError('PLAN_SCHEMA', `第 ${index + 1} 个步骤缺少标题`);
  const spec = String(input.spec || input.description || '').trim().slice(0, 6000);
  const acceptanceInput = input.acceptance && typeof input.acceptance === 'object' ? input.acceptance : {};
  const commands = Array.isArray(input.acceptance)
    ? stringList(input.acceptance, 8, 300)
    : stringList(acceptanceInput.commands, 8, 300);
  const manualGate = acceptanceInput.manualGate === true || input.manualGate === true;
  const prompt = singleLine(input.prompt || `${title}。${spec ? `要求：${spec}` : ''}${commands.length ? `验收命令：${commands.join(' && ')}` : ''}`, 5500);
  return {
    id: normalizeId(input.id, index),
    title,
    spec: spec || title,
    prompt,
    deps: [...new Set(stringList(input.deps, MAX_STEP_DEPS, 60))],
    scope: {
      paths: stringList(input.scope?.paths, 50, 300),
      forbidden: stringList(input.scope?.forbidden, 50, 300),
    },
    acceptance: {
      commands,
      review: REVIEWS.has(acceptanceInput.review) ? acceptanceInput.review : 'none',
      manualGate,
    },
    isolation: ISOLATIONS.has(input.isolation) ? input.isolation : 'shared',
    risk: RISKS.has(input.risk) ? input.risk : 'low',
    estimateUsd: Math.max(0, Number(input.estimateUsd) || 0),
    preferredAgent: String(input.preferredAgent || '').trim().slice(0, 100),
    branch: String(input.branch || '').trim().slice(0, 200),
    remoteRole: String(input.remoteRole || input.remote_role || '').trim().slice(0, 40),
    remoteWorkspaceId: String(input.remoteWorkspaceId || input.remote_workspace_id || '').trim().slice(0, 80),
    remotePath: String(input.remotePath || input.remote_path || '').trim().slice(0, 1024),
    remoteSource: ['auto', 'git', 'worktree'].includes(input.remoteSource) ? input.remoteSource : 'auto',
  };
}

export function normalizePlan(raw) {
  const source = Array.isArray(raw) ? { steps: raw } : raw;
  if (!source || typeof source !== 'object' || !Array.isArray(source.steps)) {
    throw createProtocolError('PLAN_SCHEMA', '计划必须包含 steps 数组');
  }
  if (!source.steps.length || source.steps.length > 40) {
    throw createProtocolError('PLAN_SCHEMA', '计划步骤数量须在 1–40 之间');
  }
  const steps = source.steps.map((item, index) => normalizeStep(item, index));
  const ids = new Set();
  for (const step of steps) {
    if (ids.has(step.id)) throw createProtocolError('PLAN_SCHEMA', `步骤 ID 重复：${step.id}`);
    ids.add(step.id);
  }
  return {
    steps,
    openQuestions: Array.isArray(source.openQuestions) ? stringList(source.openQuestions, 20, 500) : [],
  };
}

export function topologicalOrder(steps) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const indegree = new Map(steps.map((step) => [step.id, 0]));
  const dependents = new Map(steps.map((step) => [step.id, []]));
  for (const step of steps) {
    for (const dep of new Set(step.deps)) {
      if (!byId.has(dep)) continue;
      indegree.set(step.id, indegree.get(step.id) + 1);
      dependents.get(dep).push(step.id);
    }
  }
  const queue = [];
  for (const step of steps) {
    if (indegree.get(step.id) === 0) queue.push(step.id);
  }
  const order = [];
  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head];
    order.push(id);
    for (const dependent of dependents.get(id) || []) {
      const next = indegree.get(dependent) - 1;
      indegree.set(dependent, next);
      if (next === 0) queue.push(dependent);
    }
  }
  return order.length === steps.length ? order : null;
}
