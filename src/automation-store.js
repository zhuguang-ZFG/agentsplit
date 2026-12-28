import crypto from 'node:crypto';
import path from 'node:path';
import { createJsonStore } from './store/json-store.js';

// Persistence and validation for scheduled/event automation rules.
// Envelope: { version, revision, rules: [], deliveries: {}, runs: [] }

export const AUTOMATION_STORE_VERSION = 1;
export const AUTOMATION_DEFAULT_RULE_LIMIT = 200;
export const AUTOMATION_DEFAULT_RUN_LIMIT = 500;
export const AUTOMATION_DEFAULT_DELIVERY_LIMIT = 2000;
export const AUTOMATION_MAX_ACTIONS = 10;
export const AUTOMATION_CRON_MAX_DAYS = 1465;
export const EVENT_TYPES = Object.freeze([
  'task.completed', 'pr.updated', 'project.file.changed',
  'verify.failed', 'remote.job.failed', 'remote.node.unhealthy', 'ci.failed',
]);
export const ACTION_TYPES = Object.freeze(['create_task', 'dispatch_task', 'run_script', 'notify', 'remote_worker']);
export const CRON_TIMEZONE = 'utc';

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const SCRIPT_NAME_RE = /^[A-Za-z0-9:_./][A-Za-z0-9:_./-]{0,99}$/;
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const DELIVERY_STATUSES = new Set(['running', 'done', 'failed', 'skipped', 'interrupted']);
const CRON_FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
];
const MONTH_NAMES = new Map([
  ['JAN', 1], ['FEB', 2], ['MAR', 3], ['APR', 4], ['MAY', 5], ['JUN', 6],
  ['JUL', 7], ['AUG', 8], ['SEP', 9], ['OCT', 10], ['NOV', 11], ['DEC', 12],
]);
const DOW_NAMES = new Map([
  ['SUN', 0], ['MON', 1], ['TUE', 2], ['WED', 3], ['THU', 4], ['FRI', 5], ['SAT', 6],
]);
const CRON_ALIASES = new Map([
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
  ['@monthly', '0 0 1 * *'],
  ['@weekly', '0 0 * * 0'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@hourly', '0 * * * *'],
]);

export function automationError(status, message, code, details) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function invalid(message, code = 'AUTOMATION_INVALID_RULE', details) {
  return automationError(400, message, code, details);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requiredText(value, limit, label, code = 'AUTOMATION_INVALID_RULE') {
  if (typeof value !== 'string') throw invalid(`${label} 必须是字符串`, code, { field: label });
  const text = value.trim();
  if (!text) throw invalid(`${label} 不能为空`, code, { field: label });
  if (text.length > limit) throw invalid(`${label} 不能超过 ${limit} 个字符`, code, { field: label, limit });
  if (CONTROL_RE.test(text)) throw invalid(`${label} 包含非法控制字符`, code, { field: label });
  return text;
}

function optionalText(value, limit, label, code = 'AUTOMATION_INVALID_RULE') {
  if (value === undefined || value === null || value === '') return '';
  return requiredText(value, limit, label, code);
}

function singleLine(value, limit, label, code = 'AUTOMATION_INVALID_RULE') {
  const text = requiredText(value, limit, label, code);
  if (/[\r\n\t]/.test(text)) throw invalid(`${label} 必须是单行文本`, code, { field: label });
  return text;
}

export function requireAbsolutePath(value, label = 'projectPath') {
  const text = requiredText(value, 4096, label);
  if (!path.isAbsolute(text)) throw invalid(`${label} 必须是绝对路径`, 'AUTOMATION_INVALID_RULE', { field: label });
  return path.resolve(text);
}

export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function normalizeRelativePath(value, label) {
  const raw = requiredText(value, 1024, label).replace(/\\/g, '/');
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    throw invalid(`${label} 必须是相对路径`, 'AUTOMATION_INVALID_RULE', { field: label });
  }
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw invalid(`${label} 不能越出工程目录`, 'AUTOMATION_INVALID_RULE', { field: label });
  }
  return normalized.replace(/^\.\//, '');
}

function resolveCronToken(token, index) {
  const upper = String(token || '').trim().toUpperCase();
  if (index === 3 && MONTH_NAMES.has(upper)) return MONTH_NAMES.get(upper);
  if (index === 4 && DOW_NAMES.has(upper)) return DOW_NAMES.get(upper);
  if (!/^\d+$/.test(upper)) throw invalid(`cron 字段包含非法值：${token}`, 'AUTOMATION_INVALID_CRON');
  return Number(upper);
}

function parseCronField(raw, index) {
  const field = CRON_FIELDS[index];
  let value = String(raw || '').trim();
  if (!value) throw invalid(`cron 第 ${index + 1} 个字段为空`, 'AUTOMATION_INVALID_CRON');
  if (value === '?' && (index === 2 || index === 4)) value = '*';
  const values = new Set();
  for (const part of value.split(',')) {
    if (!part) throw invalid(`cron 第 ${index + 1} 个字段包含空项`, 'AUTOMATION_INVALID_CRON');
    const slash = part.split('/');
    if (slash.length > 2) throw invalid(`cron 步进格式无效：${part}`, 'AUTOMATION_INVALID_CRON');
    const stepRaw = slash[1];
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) throw invalid(`cron 步进必须是正整数：${part}`, 'AUTOMATION_INVALID_CRON');
      step = Number(stepRaw);
      if (step < 1 || step > field.max - field.min + 1) throw invalid(`cron 步进越界：${part}`, 'AUTOMATION_INVALID_CRON');
    }
    const base = slash[0];
    let start;
    let end;
    if (base === '*') {
      start = field.min;
      end = field.max;
    } else if (base.includes('-')) {
      const pieces = base.split('-');
      if (pieces.length !== 2 || !pieces[0] || !pieces[1]) {
        throw invalid(`cron 范围格式无效：${part}`, 'AUTOMATION_INVALID_CRON');
      }
      start = resolveCronToken(pieces[0], index);
      end = resolveCronToken(pieces[1], index);
      if (start > end) throw invalid(`cron 范围起点大于终点：${part}`, 'AUTOMATION_INVALID_CRON');
    } else {
      start = resolveCronToken(base, index);
      end = stepRaw !== undefined ? field.max : start;
    }
    if (start < field.min || start > field.max || end < field.min || end > field.max) {
      throw invalid(`cron 值越界：${part}`, 'AUTOMATION_INVALID_CRON');
    }
    for (let current = start; current <= end; current += step) values.add(current);
  }
  if (index === 4 && values.has(7)) {
    values.delete(7);
    values.add(0);
  }
  if (!values.size) throw invalid(`cron 第 ${index + 1} 个字段没有有效值`, 'AUTOMATION_INVALID_CRON');
  return values;
}

export function parseCron(expression) {
  const raw = requiredText(expression, 200, 'cron', 'AUTOMATION_INVALID_CRON').replace(/\s+/g, ' ');
  const expanded = CRON_ALIASES.get(raw.toLowerCase()) || raw;
  const parts = expanded.split(' ');
  if (parts.length !== 5) throw invalid('cron 需要 5 个字段：分 时 日 月 周', 'AUTOMATION_INVALID_CRON', { cron: raw });
  const minute = parseCronField(parts[0], 0);
  const hour = parseCronField(parts[1], 1);
  const dayOfMonth = parseCronField(parts[2], 2);
  const month = parseCronField(parts[3], 3);
  const dayOfWeek = parseCronField(parts[4], 4);
  return {
    expression: parts.join(' '),
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domRestricted: dayOfMonth.size !== 31,
    dowRestricted: dayOfWeek.size !== 7,
  };
}

function toDate(value, label = 'time') {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw invalid(`${label} 不是有效时间`, 'AUTOMATION_INVALID_RULE');
  return date;
}

function dayMatches(parsed, date) {
  const dom = parsed.dayOfMonth.has(date.getUTCDate());
  const dow = parsed.dayOfWeek.has(date.getUTCDay());
  if (parsed.domRestricted && parsed.dowRestricted) return dom || dow;
  if (parsed.domRestricted) return dom;
  if (parsed.dowRestricted) return dow;
  return true;
}

export function cronMatches(expressionOrParsed, date) {
  const parsed = typeof expressionOrParsed === 'string' ? parseCron(expressionOrParsed) : expressionOrParsed;
  const target = toDate(date);
  return parsed.month.has(target.getUTCMonth() + 1)
    && dayMatches(parsed, target)
    && parsed.hour.has(target.getUTCHours())
    && parsed.minute.has(target.getUTCMinutes());
}

/**
 * Next UTC occurrence strictly after `after`. Calendar fields are skipped in
 * jumps so impossible schedules (e.g. 31 February) cost only a few thousand
 * iterations, never a per-minute scan over years.
 */
export function nextCronOccurrence(expressionOrParsed, after = new Date(), { maxDays = AUTOMATION_CRON_MAX_DAYS } = {}) {
  const parsed = typeof expressionOrParsed === 'string' ? parseCron(expressionOrParsed) : expressionOrParsed;
  if (!parsed || !parsed.minute || !parsed.hour) throw invalid('cron 解析结果无效', 'AUTOMATION_INVALID_CRON');
  const start = toDate(after);
  let cursor = new Date(Math.floor(start.getTime() / 60000) * 60000 + 60000);
  const end = cursor.getTime() + Math.max(1, Number(maxDays) || 1) * 86400000;
  while (cursor.getTime() <= end) {
    if (!parsed.month.has(cursor.getUTCMonth() + 1)) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
      continue;
    }
    if (!dayMatches(parsed, cursor)) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate() + 1));
      continue;
    }
    if (!parsed.hour.has(cursor.getUTCHours())) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), cursor.getUTCHours() + 1));
      continue;
    }
    if (!parsed.minute.has(cursor.getUTCMinutes())) {
      cursor = new Date(cursor.getTime() + 60000);
      continue;
    }
    return cursor;
  }
  return null;
}

export function validateCronExpression(expression, { now = new Date(), maxDays = AUTOMATION_CRON_MAX_DAYS } = {}) {
  const parsed = parseCron(expression);
  const next = nextCronOccurrence(parsed, now, { maxDays });
  if (!next) {
    throw invalid(`cron 在未来 ${maxDays} 天内没有触发时间：${parsed.expression}`, 'AUTOMATION_INVALID_CRON', { cron: parsed.expression });
  }
  return parsed;
}

function normalizeFilters(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw invalid('trigger.filters 必须是对象', 'AUTOMATION_INVALID_EVENT');
  const filters = {};
  if (raw.projectPath !== undefined && raw.projectPath !== '') filters.projectPath = requireAbsolutePath(raw.projectPath, 'trigger.filters.projectPath');
  if (raw.pathPrefix !== undefined && raw.pathPrefix !== '') {
    filters.pathPrefix = normalizeRelativePath(raw.pathPrefix, 'trigger.filters.pathPrefix').replace(/\/+$/, '');
  }
  if (raw.taskId !== undefined && raw.taskId !== '') filters.taskId = singleLine(raw.taskId, 100, 'trigger.filters.taskId');
  if (raw.prNumber !== undefined && raw.prNumber !== null) {
    const number = Number(raw.prNumber);
    if (!Number.isInteger(number) || number <= 0) throw invalid('trigger.filters.prNumber 必须是正整数', 'AUTOMATION_INVALID_EVENT');
    filters.prNumber = number;
  }
  if (raw.workspaceId !== undefined && raw.workspaceId !== '') filters.workspaceId = singleLine(raw.workspaceId, 200, 'trigger.filters.workspaceId');
  if (raw.role !== undefined && raw.role !== '') filters.role = singleLine(raw.role, 40, 'trigger.filters.role');
  if (raw.jobId !== undefined && raw.jobId !== '') filters.jobId = singleLine(raw.jobId, 80, 'trigger.filters.jobId');
  return Object.keys(filters).length ? filters : null;
}

function normalizeTrigger(raw, { now = Date.now() } = {}) {
  if (!isPlainObject(raw)) throw invalid('trigger 必须是对象');
  const type = String(raw.type || '').trim();
  if (type === 'schedule') {
    const cron = requiredText(raw.cron, 200, 'trigger.cron', 'AUTOMATION_INVALID_CRON');
    const timezone = String(raw.timezone || CRON_TIMEZONE).trim().toLowerCase();
    if (timezone !== CRON_TIMEZONE) throw invalid(`仅支持 ${CRON_TIMEZONE} 时区`, 'AUTOMATION_INVALID_CRON', { timezone });
    const parsed = validateCronExpression(cron, { now: toDate(now) });
    return { type: 'schedule', cron: parsed.expression, timezone: CRON_TIMEZONE };
  }
  if (type === 'event') {
    const event = String(raw.event || '').trim();
    if (!EVENT_TYPES.includes(event)) {
      throw invalid(`不支持的事件类型：${event || '(空)'}`, 'AUTOMATION_INVALID_EVENT', { event, supported: EVENT_TYPES });
    }
    const filters = normalizeFilters(raw.filters);
    return { type: 'event', event, ...(filters ? { filters } : {}) };
  }
  throw invalid(`不支持的触发器类型：${type || '(空)'}`, 'AUTOMATION_INVALID_RULE');
}

function normalizeAction(raw, index) {
  const label = `actions[${index}]`;
  if (!isPlainObject(raw)) throw invalid(`${label} 必须是对象`, 'AUTOMATION_INVALID_ACTION');
  const type = String(raw.type || '').trim();
  if (!ACTION_TYPES.includes(type)) {
    throw invalid(`不支持的动作类型：${type || '(空)'}`, 'AUTOMATION_INVALID_ACTION', { type, supported: ACTION_TYPES });
  }
  if (type === 'notify') {
    const title = optionalText(raw.title, 120, `${label}.title`, 'AUTOMATION_INVALID_ACTION');
    const body = optionalText(raw.body, 500, `${label}.body`, 'AUTOMATION_INVALID_ACTION');
    if (!title && !body) throw invalid(`${label} 需要 title 或 body`, 'AUTOMATION_INVALID_ACTION');
    return { type, title, body, silent: raw.silent === true };
  }
  if (type === 'create_task') {
    const title = singleLine(raw.title, 200, `${label}.title`, 'AUTOMATION_INVALID_ACTION');
    const description = optionalText(raw.description, 4000, `${label}.description`, 'AUTOMATION_INVALID_ACTION');
    const priority = raw.priority === undefined ? 'normal' : String(raw.priority).trim();
    if (!PRIORITIES.has(priority)) {
      throw invalid(`${label}.priority 无效：${priority}`, 'AUTOMATION_INVALID_ACTION', { priority, supported: [...PRIORITIES] });
    }
    const projectPath = raw.projectPath === undefined || raw.projectPath === ''
      ? ''
      : requireAbsolutePath(raw.projectPath, `${label}.projectPath`);
    return { type, title, description, priority, projectPath };
  }
  if (type === 'dispatch_task') {
    const taskId = singleLine(raw.taskId, 100, `${label}.taskId`, 'AUTOMATION_INVALID_ACTION');
    const prompt = singleLine(raw.prompt, 6000, `${label}.prompt`, 'AUTOMATION_INVALID_ACTION');
    return { type, taskId, prompt };
  }
  if (type === 'remote_worker') {
    const command = optionalText(raw.command, 20000, `${label}.command`, 'AUTOMATION_INVALID_ACTION');
    if (!command.trim()) throw invalid(`${label}.command 不能为空`, 'AUTOMATION_INVALID_ACTION');
    const workspaceId = optionalText(raw.workspaceId, 200, `${label}.workspaceId`, 'AUTOMATION_INVALID_ACTION');
    const role = optionalText(raw.role, 40, `${label}.role`, 'AUTOMATION_INVALID_ACTION');
    const name = optionalText(raw.name, 80, `${label}.name`, 'AUTOMATION_INVALID_ACTION');
    if (!workspaceId && !role && !name) throw invalid(`${label} 需要 workspaceId、role 或 name`, 'AUTOMATION_INVALID_ACTION');
    const projectPath = raw.projectPath ? requireAbsolutePath(raw.projectPath, `${label}.projectPath`) : '';
    if (raw.sync === true && !projectPath) {
      throw invalid(`${label}.projectPath 在 sync=true 时必填`, 'AUTOMATION_INVALID_ACTION');
    }
    const remotePath = raw.remotePath ? String(raw.remotePath).trim().slice(0, 1024) : '';
    if (remotePath && !remotePath.startsWith('/')) throw invalid(`${label}.remotePath 必须是远端绝对路径`, 'AUTOMATION_INVALID_ACTION');
    const cwd = raw.cwd ? String(raw.cwd).trim().slice(0, 4096) : '';
    if (cwd && !cwd.startsWith('/')) throw invalid(`${label}.cwd 必须是远端绝对路径`, 'AUTOMATION_INVALID_ACTION');
    const timeoutMs = raw.timeoutMs === undefined ? 600000 : Number(raw.timeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000) {
      throw invalid(`${label}.timeoutMs 必须在 1000–3600000 之间`, 'AUTOMATION_INVALID_ACTION', { timeoutMs });
    }
    const queueTimeoutMs = raw.queueTimeoutMs === undefined ? 30000 : Number(raw.queueTimeoutMs);
    if (!Number.isInteger(queueTimeoutMs) || queueTimeoutMs < 0 || queueTimeoutMs > 600000) {
      throw invalid(`${label}.queueTimeoutMs 必须在 0–600000 之间`, 'AUTOMATION_INVALID_ACTION', { queueTimeoutMs });
    }
    return {
      type, command, workspaceId, role, name, projectPath, remotePath, cwd, timeoutMs, queueTimeoutMs,
      sync: raw.sync === true,
    };
  }
  const projectPath = requireAbsolutePath(raw.projectPath, `${label}.projectPath`);
  const script = singleLine(raw.script, 100, `${label}.script`, 'AUTOMATION_INVALID_ACTION');
  if (!SCRIPT_NAME_RE.test(script)) throw invalid(`${label}.script 名称不合法`, 'AUTOMATION_INVALID_ACTION', { script });
  const timeoutMs = raw.timeoutMs === undefined ? 120000 : Number(raw.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) {
    throw invalid(`${label}.timeoutMs 必须在 1000–600000 之间`, 'AUTOMATION_INVALID_ACTION', { timeoutMs });
  }
  return { type: 'run_script', projectPath, script, timeoutMs };
}

export function normalizeRuleInput(input, { now = Date.now() } = {}) {
  if (!isPlainObject(input)) throw invalid('规则必须是对象');
  const name = singleLine(input.name, 120, 'name');
  const description = optionalText(input.description, 500, 'description');
  const enabled = input.enabled === undefined ? true : input.enabled;
  if (typeof enabled !== 'boolean') throw invalid('enabled 必须是布尔值');
  const trigger = normalizeTrigger(input.trigger, { now });
  if (!Array.isArray(input.actions) || !input.actions.length) throw invalid('规则至少需要一个动作', 'AUTOMATION_INVALID_ACTION');
  if (input.actions.length > AUTOMATION_MAX_ACTIONS) {
    throw invalid(`单个规则最多 ${AUTOMATION_MAX_ACTIONS} 个动作`, 'AUTOMATION_INVALID_ACTION');
  }
  const actions = input.actions.map((action, index) => normalizeAction(action, index));
  let nextRunAt = null;
  if (enabled && trigger.type === 'schedule') {
    const next = nextCronOccurrence(trigger.cron, toDate(now));
    if (!next) throw invalid(`cron 没有触发时间：${trigger.cron}`, 'AUTOMATION_INVALID_CRON');
    nextRunAt = next.toISOString();
  }
  return { name, description, enabled, trigger, actions, nextRunAt };
}

export function normalizeEvent(raw) {
  if (!isPlainObject(raw)) throw invalid('事件必须是对象', 'AUTOMATION_INVALID_EVENT');
  const type = String(raw.type || '').trim();
  if (!EVENT_TYPES.includes(type)) {
    throw invalid(`不支持的事件类型：${type || '(空)'}`, 'AUTOMATION_INVALID_EVENT', { type, supported: EVENT_TYPES });
  }
  const event = { type };
  if (raw.id !== undefined && raw.id !== '') event.id = singleLine(raw.id, 200, 'event.id', 'AUTOMATION_INVALID_EVENT');
  if (raw.projectPath !== undefined && raw.projectPath !== '') {
    event.projectPath = requireAbsolutePath(raw.projectPath, 'event.projectPath');
  }
  if (raw.payload !== undefined) {
    let serialized;
    try {
      serialized = JSON.stringify(raw.payload);
    } catch {
      throw invalid('event.payload 必须是可序列化的 JSON', 'AUTOMATION_INVALID_EVENT');
    }
    if (serialized && serialized.length > 16384) throw invalid('event.payload 不能超过 16 KB', 'AUTOMATION_INVALID_EVENT');
    event.payload = raw.payload;
  }
  if (['verify.failed', 'remote.job.failed', 'remote.node.unhealthy', 'ci.failed'].includes(type)) {
    for (const key of ['workspaceId', 'role', 'jobId', 'status', 'command', 'repo', 'sha']) {
      if (raw[key] !== undefined && raw[key] !== '') event[key] = singleLine(raw[key], key === 'command' ? 500 : 200, `event.${key}`, 'AUTOMATION_INVALID_EVENT');
    }
    if (raw.causationDepth !== undefined) {
      const depth = Number(raw.causationDepth);
      if (!Number.isInteger(depth) || depth < 0 || depth > 10) {
        throw invalid('event.causationDepth 必须是 0–10 的整数', 'AUTOMATION_INVALID_EVENT');
      }
      event.causationDepth = depth;
    }
    if (raw.path !== undefined && raw.path !== '') event.path = normalizeRelativePath(raw.path, 'event.path');
    if (type === 'verify.failed' && !event.projectPath) throw invalid('verify.failed 事件需要 projectPath', 'AUTOMATION_INVALID_EVENT');
    return event;
  }
  if (type === 'task.completed') {
    event.taskId = singleLine(raw.taskId, 100, 'event.taskId', 'AUTOMATION_INVALID_EVENT');
    if (raw.finishedAt !== undefined && raw.finishedAt !== '') {
      event.finishedAt = singleLine(raw.finishedAt, 100, 'event.finishedAt', 'AUTOMATION_INVALID_EVENT');
    }
    return event;
  }
  if (type === 'pr.updated') {
    const number = Number(raw.prNumber);
    if (!Number.isInteger(number) || number <= 0) throw invalid('event.prNumber 必须是正整数', 'AUTOMATION_INVALID_EVENT');
    event.prNumber = number;
    if (raw.repo !== undefined && raw.repo !== '') event.repo = singleLine(raw.repo, 200, 'event.repo', 'AUTOMATION_INVALID_EVENT');
    if (raw.headSha !== undefined && raw.headSha !== '') event.headSha = singleLine(raw.headSha, 100, 'event.headSha', 'AUTOMATION_INVALID_EVENT');
    if (raw.updatedAt !== undefined && raw.updatedAt !== '') event.updatedAt = singleLine(raw.updatedAt, 100, 'event.updatedAt', 'AUTOMATION_INVALID_EVENT');
    if (!event.repo && !event.projectPath) throw invalid('pr.updated 事件需要 repo 或 projectPath', 'AUTOMATION_INVALID_EVENT');
    return event;
  }
  event.projectPath = requireAbsolutePath(raw.projectPath, 'event.projectPath');
  event.path = normalizeRelativePath(raw.path, 'event.path');
  if (raw.hash !== undefined && raw.hash !== '') event.hash = singleLine(raw.hash, 128, 'event.hash', 'AUTOMATION_INVALID_EVENT');
  if (raw.mtimeMs !== undefined) {
    const mtimeMs = Number(raw.mtimeMs);
    if (!Number.isFinite(mtimeMs) || mtimeMs < 0) throw invalid('event.mtimeMs 无效', 'AUTOMATION_INVALID_EVENT');
    event.mtimeMs = mtimeMs;
  }
  if (raw.size !== undefined) {
    const size = Number(raw.size);
    if (!Number.isInteger(size) || size < 0) throw invalid('event.size 无效', 'AUTOMATION_INVALID_EVENT');
    event.size = size;
  }
  if (raw.changeType !== undefined && raw.changeType !== '') {
    event.changeType = singleLine(raw.changeType, 20, 'event.changeType', 'AUTOMATION_INVALID_EVENT');
  }
  return event;
}

export function eventKey(event) {
  if (!event || typeof event !== 'object') throw invalid('事件为空', 'AUTOMATION_INVALID_EVENT');
  let raw;
  if (event.id) raw = `id:${event.id}`;
  else if (event.type === 'task.completed') raw = `task:${event.taskId}:${event.finishedAt || ''}`;
  else if (event.type === 'pr.updated') raw = `pr:${event.projectPath || event.repo}:${event.prNumber}:${event.headSha || event.updatedAt || ''}`;
  else if (event.type === 'project.file.changed') raw = `file:${event.projectPath}:${event.path}:${event.hash || event.mtimeMs || ''}`;
  else if (event.type === 'ci.failed') raw = `ci:${event.repo || ''}:${event.sha || ''}:${event.status || ''}:${event.projectPath || ''}:${event.workspaceId || ''}:${event.role || ''}`;
  else raw = `${event.type}:${event.projectPath || ''}:${event.workspaceId || ''}:${event.role || ''}:${event.jobId || ''}:${event.status || ''}:${event.path || ''}`;
  if (raw.length <= 512) return raw;
  return `h:${crypto.createHash('sha256').update(raw).digest('hex')}`;
}

export function eventMatchesRule(rule, event) {
  const trigger = rule?.trigger;
  if (!trigger || trigger.type !== 'event' || trigger.event !== event?.type) return false;
  const filters = trigger.filters || {};
  if (filters.projectPath && (!event.projectPath || !samePath(filters.projectPath, event.projectPath))) return false;
  if (filters.pathPrefix) {
    const value = String(event.path || '').replace(/\\/g, '/');
    if (!value || !(value === filters.pathPrefix || value.startsWith(`${filters.pathPrefix}/`))) return false;
  }
  if (filters.taskId && filters.taskId !== event.taskId) return false;
  if (filters.prNumber && filters.prNumber !== event.prNumber) return false;
  if (filters.workspaceId && filters.workspaceId !== event.workspaceId) return false;
  if (filters.role && filters.role !== event.role) return false;
  if (filters.jobId && filters.jobId !== event.jobId) return false;
  return true;
}

function toIso(value) {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function deliveryStorageKey(value) {
  const key = String(value || '');
  return key.length <= 512 ? key : 'delivery:' + crypto.createHash('sha256').update(key).digest('hex');
}

function normalizeStoredDelivery(key, raw) {
  if (!isPlainObject(raw)) return null;
  const status = DELIVERY_STATUSES.has(raw.status) ? raw.status : 'failed';
  return {
    ruleId: typeof raw.ruleId === 'string' ? raw.ruleId.slice(0, 120) : '',
    eventType: typeof raw.eventType === 'string' ? raw.eventType.slice(0, 80) : '',
    eventKey: typeof raw.eventKey === 'string' ? raw.eventKey.slice(0, 512) : key.slice(0, 512),
    status,
    claimedAt: toIso(raw.claimedAt),
    finishedAt: toIso(raw.finishedAt),
    error: typeof raw.error === 'string' ? raw.error.slice(0, 500) : '',
  };
}

function pruneDeliveries(deliveries, limit) {
  const entries = Object.entries(deliveries);
  if (entries.length <= limit) return deliveries;
  const removable = entries
    .filter(([, entry]) => entry.status !== 'running')
    .sort((a, b) => Date.parse(a[1].finishedAt || a[1].claimedAt || 0) - Date.parse(b[1].finishedAt || b[1].claimedAt || 0));
  let count = entries.length;
  for (const [key] of removable) {
    if (count <= limit) break;
    delete deliveries[key];
    count -= 1;
  }
  return deliveries;
}

function normalizeEnvelope(data, { ruleLimit, runLimit, deliveryLimit }) {
  const source = isPlainObject(data) ? data : {};
  const rules = [];
  const seen = new Set();
  for (const raw of Array.isArray(source.rules) ? source.rules : []) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id || id.length > 120 || seen.has(id)) continue;
    seen.add(id);
    rules.push({ ...raw, id });
  }
  const deliveries = {};
  for (const [key, raw] of Object.entries(isPlainObject(source.deliveries) ? source.deliveries : {})) {
    if (!key || key.length > 512) continue;
    const entry = normalizeStoredDelivery(key, raw);
    if (!entry) continue;
    // Older stores truncated the composite key but retained the full event key.
    const full = [entry.ruleId, entry.eventType, entry.eventKey].join('|');
    const legacy = key.length === 512 && full.length > 512 && full.startsWith(key);
    deliveries[legacy ? deliveryStorageKey(full) : key] = entry;
  }
  const runs = (Array.isArray(source.runs) ? source.runs : []).filter(isPlainObject).slice(-runLimit);
  return {
    version: AUTOMATION_STORE_VERSION,
    revision: Number.isSafeInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    rules: rules.slice(0, ruleLimit),
    deliveries: pruneDeliveries(deliveries, deliveryLimit),
    runs,
  };
}

export function createAutomationStore({
  configDir,
  file,
  ruleLimit = AUTOMATION_DEFAULT_RULE_LIMIT,
  runLimit = AUTOMATION_DEFAULT_RUN_LIMIT,
  deliveryLimit = AUTOMATION_DEFAULT_DELIVERY_LIMIT,
} = {}) {
  if (!configDir || typeof configDir !== 'string') {
    throw automationError(500, 'createAutomationStore 需要 configDir', 'AUTOMATION_CONFIG');
  }
  const target = file && typeof file === 'string'
    ? path.resolve(file)
    : path.join(path.resolve(configDir), 'automation.json');
  const store = createJsonStore({
    file: target,
    version: AUTOMATION_STORE_VERSION,
    defaults: () => ({ version: AUTOMATION_STORE_VERSION, revision: 0, rules: [], deliveries: {}, runs: [] }),
    validate: (data) => normalizeEnvelope(data, { ruleLimit, runLimit, deliveryLimit }),
  });

  async function getRule(id) {
    const data = await store.read();
    return data.rules.find((rule) => rule.id === id) || null;
  }

  async function listRules({ enabled } = {}) {
    const data = await store.read();
    return enabled === undefined ? data.rules : data.rules.filter((rule) => rule.enabled === enabled);
  }

  async function createRule(input, { now = Date.now() } = {}) {
    const normalized = normalizeRuleInput(input, { now });
    const timestamp = toIso(now) || new Date(now).toISOString();
    const rule = {
      id: `auto_${crypto.randomUUID()}`,
      ...normalized,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastRunAt: '',
      lastStatus: 'never',
      lastError: '',
      stats: { runs: 0, ok: 0, failed: 0, skipped: 0 },
    };
    let created = null;
    await store.update((data) => {
      if (data.rules.length >= ruleLimit) {
        throw automationError(413, `自动化规则数量已达上限 ${ruleLimit}`, 'AUTOMATION_RULE_LIMIT', { limit: ruleLimit });
      }
      data.rules.push(rule);
      data.revision += 1;
      created = rule;
      return data;
    });
    return created;
  }

  async function updateRule(id, patch, { now = Date.now() } = {}) {
    if (!isPlainObject(patch)) throw invalid('更新内容必须是对象');
    let updated = null;
    await store.update((data) => {
      const index = data.rules.findIndex((rule) => rule.id === id);
      if (index < 0) throw automationError(404, `自动化规则不存在：${id}`, 'AUTOMATION_RULE_NOT_FOUND');
      const existing = data.rules[index];
      const merged = {
        name: patch.name === undefined ? existing.name : patch.name,
        description: patch.description === undefined ? existing.description : patch.description,
        enabled: patch.enabled === undefined ? existing.enabled : patch.enabled,
        trigger: patch.trigger === undefined ? existing.trigger : patch.trigger,
        actions: patch.actions === undefined ? existing.actions : patch.actions,
      };
      const normalized = normalizeRuleInput(merged, { now });
      updated = { ...existing, ...normalized, id, updatedAt: toIso(now) || new Date(now).toISOString() };
      data.rules[index] = updated;
      data.revision += 1;
      return data;
    });
    return updated;
  }

  async function deleteRule(id) {
    let removed = null;
    await store.update((data) => {
      const index = data.rules.findIndex((rule) => rule.id === id);
      if (index < 0) throw automationError(404, `自动化规则不存在：${id}`, 'AUTOMATION_RULE_NOT_FOUND');
      removed = data.rules[index];
      data.rules.splice(index, 1);
      for (const key of Object.keys(data.deliveries)) {
        if (data.deliveries[key].ruleId === id) delete data.deliveries[key];
      }
      data.revision += 1;
      return data;
    });
    return removed;
  }

  async function setRuleState(id, patch = {}) {
    let updated = null;
    await store.update((data) => {
      const rule = data.rules.find((entry) => entry.id === id);
      if (!rule) return data;
      if (typeof patch.enabled === 'boolean') rule.enabled = patch.enabled;
      if (patch.lastStatus !== undefined) rule.lastStatus = String(patch.lastStatus).slice(0, 40);
      if (patch.lastError !== undefined) rule.lastError = String(patch.lastError).slice(0, 500);
      if (patch.nextRunAt !== undefined) rule.nextRunAt = patch.nextRunAt === null ? null : toIso(patch.nextRunAt);
      data.revision += 1;
      updated = rule;
      return data;
    });
    return updated;
  }

  async function recordRun(run, { nextRunAt, expectedNextRunAt } = {}) {
    await store.update((data) => {
      data.runs.push(run);
      if (data.runs.length > runLimit) data.runs = data.runs.slice(-runLimit);
      const rule = data.rules.find((entry) => entry.id === run.ruleId);
      if (rule) {
        rule.lastRunAt = run.startedAt || '';
        rule.lastStatus = run.status || 'unknown';
        rule.lastError = run.error || '';
        const stats = isPlainObject(rule.stats) ? rule.stats : { runs: 0, ok: 0, failed: 0, skipped: 0 };
        stats.runs = (Number(stats.runs) || 0) + 1;
        if (run.status === 'ok') stats.ok = (Number(stats.ok) || 0) + 1;
        else if (run.status === 'skipped') stats.skipped = (Number(stats.skipped) || 0) + 1;
        else stats.failed = (Number(stats.failed) || 0) + 1;
        rule.stats = stats;
        // A concurrent edit owns its new schedule, even when the old run succeeds.
        if (nextRunAt !== undefined && (expectedNextRunAt === undefined || rule.nextRunAt === expectedNextRunAt)) {
          rule.nextRunAt = nextRunAt === null ? null : toIso(nextRunAt);
        }
      }
      data.revision += 1;
      return data;
    });
    return run;
  }

  async function listRuns({ ruleId, limit = 50 } = {}) {
    const data = await store.read();
    const runs = ruleId ? data.runs.filter((run) => run.ruleId === ruleId) : data.runs;
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    return runs.slice(-max).reverse();
  }

  async function claimDelivery(key, {
    ruleId,
    eventType,
    eventKey: eventKeyValue,
    now = Date.now(),
    claimTimeoutMs = 600000,
  } = {}) {
    const cleanKey = deliveryStorageKey(key);
    if (!cleanKey) throw automationError(400, '投递键不能为空', 'AUTOMATION_INVALID_DELIVERY');
    let outcome = null;
    await store.update((data) => {
      const existing = data.deliveries[cleanKey];
      if (existing) {
        const claimedAt = Date.parse(existing.claimedAt);
        if (existing.status === 'running' && Number.isFinite(claimedAt) && now - claimedAt >= claimTimeoutMs) {
          existing.status = 'interrupted';
          existing.finishedAt = toIso(now);
          existing.error = '进程重启或执行超时，按至多一次语义不自动重试';
          data.revision += 1;
          outcome = { claimed: false, reason: 'interrupted', entry: { ...existing } };
        } else {
          outcome = {
            claimed: false,
            reason: existing.status === 'running' ? 'in-flight' : existing.status,
            entry: { ...existing },
          };
        }
        return data;
      }
      const entry = {
        ruleId: String(ruleId || '').slice(0, 120),
        eventType: String(eventType || '').slice(0, 80),
        eventKey: String(eventKeyValue || '').slice(0, 512),
        status: 'running',
        claimedAt: toIso(now),
        finishedAt: '',
        error: '',
      };
      data.deliveries[cleanKey] = entry;
      pruneDeliveries(data.deliveries, deliveryLimit);
      data.revision += 1;
      outcome = { claimed: true, entry: { ...entry } };
      return data;
    });
    return outcome;
  }

  async function finishDelivery(key, { status = 'done', now = Date.now(), error = '' } = {}) {
    const cleanKey = deliveryStorageKey(key);
    let updated = null;
    await store.update((data) => {
      const entry = data.deliveries[cleanKey];
      if (!entry) return data;
      entry.status = DELIVERY_STATUSES.has(status) ? status : 'failed';
      entry.finishedAt = toIso(now);
      entry.error = String(error || '').slice(0, 500);
      data.revision += 1;
      updated = { ...entry };
      return data;
    });
    return updated;
  }

  async function getDelivery(key) {
    const data = await store.read();
    return data.deliveries[deliveryStorageKey(key)] || null;
  }

  async function recoverInflight({ now = Date.now(), staleMs = 600000 } = {}) {
    const recovered = [];
    await store.update((data) => {
      for (const [key, entry] of Object.entries(data.deliveries)) {
        if (entry.status !== 'running') continue;
        const claimedAt = Date.parse(entry.claimedAt);
        if (Number.isFinite(claimedAt) && now - claimedAt < staleMs) continue;
        entry.status = 'interrupted';
        entry.finishedAt = toIso(now);
        entry.error = '进程重启前未完成，按至多一次语义不自动重试';
        recovered.push({ key, ...entry });
      }
      if (recovered.length) data.revision += 1;
      return data;
    });
    return recovered;
  }

  return {
    file: target,
    store,
    read: () => store.read(),
    getRule,
    listRules,
    createRule,
    updateRule,
    deleteRule,
    setRuleState,
    recordRun,
    listRuns,
    claimDelivery,
    finishDelivery,
    getDelivery,
    recoverInflight,
  };
}
