import crypto from 'node:crypto';
import path from 'node:path';
import { renameWithRetry } from './file-store.js';
import { createJsonStore } from './store/json-store.js';

// Durable archive for delegate_prompt results. It stores sanitized prompts and
// terminal outputs without webhook URLs, tokens or arbitrary pane fields.
// Envelope: { version: 1, revision, projects: { [key]: { projectPath, records } } }

export const DELEGATION_ARCHIVE_VERSION = 1;
export const MAX_DELEGATION_PROJECT_RECORDS = 100;
export const MAX_DELEGATION_TOTAL_RECORDS = 500;
export const MAX_DELEGATION_OUTPUT = 20000;
export const MAX_DELEGATION_PROMPT = 6000;
export const MAX_DELEGATION_RECORD_BYTES = 128 * 1024;
const MAX_PATH_LENGTH = 4096;

const ANSI_PATTERN = new RegExp(
  '[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:[a-zA-Z\\d]*(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*)?\\u0007)|(?:(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))',
  'g',
);
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const CONTROL_TEST = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function logWarn(log, message, error) {
  const target = log || console;
  if (typeof target.warn === 'function') target.warn(message, error?.message || error || '');
}

function cleanText(value, max) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(ANSI_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(CONTROL_PATTERN, '')
    .slice(0, max);
}

function requireProjectPath(projectPath) {
  const text = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!text || text.length > MAX_PATH_LENGTH || !path.isAbsolute(text) || CONTROL_TEST.test(text)) {
    throw httpError(400, 'projectPath 必须是绝对路径', 'INVALID_PROJECT_PATH');
  }
  return text;
}

/** Stable per-project key; Windows paths are case-insensitive. */
export function delegationArchiveKey(projectPath) {
  const resolved = path.resolve(String(projectPath || ''));
  const text = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return text.replace(/[\\/]+$/, '') || text;
}

function sanitizePane(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanText(raw.id, 200).trim();
  if (!id) return null;
  return {
    id,
    title: cleanText(raw.title, 300).trim(),
    cwd: cleanText(raw.cwd, 2048).trim(),
    projectPath: cleanText(raw.projectPath, 2048).trim(),
    agentId: cleanText(raw.agentId, 80).trim(),
    agentName: cleanText(raw.agentName, 160).trim(),
    status: cleanText(raw.status, 40).trim(),
  };
}

function sanitizeAttention(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = cleanText(raw.kind, 40).trim();
  if (!kind) return null;
  return {
    kind,
    detail: cleanText(raw.detail, 500),
    since: Number.isFinite(raw.since) ? Math.trunc(raw.since) : 0,
    agent: cleanText(raw.agent, 200),
    project: cleanText(raw.project, 2048),
    paneId: cleanText(raw.paneId, 200),
  };
}

function recordBytes(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

function fitRecord(record) {
  while (recordBytes(record) > MAX_DELEGATION_RECORD_BYTES) {
    if (record.output) {
      record.output = record.output.slice(0, Math.floor(record.output.length / 2));
      continue;
    }
    if (record.prompt) {
      record.prompt = record.prompt.slice(0, Math.floor(record.prompt.length / 2)).trim();
      continue;
    }
    break;
  }
  return record;
}

/** Sanitize one delegation result; returns null when it has no prompt or project path. */
export function sanitizeDelegationRecord(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const prompt = cleanText(raw.prompt, MAX_DELEGATION_PROMPT).trim();
  if (!prompt) return null;
  let projectPath;
  try {
    projectPath = requireProjectPath(raw.projectPath);
  } catch {
    return null;
  }
  const at = Number.isFinite(raw.at) ? Math.trunc(raw.at) : now;
  const updatedAt = Number.isFinite(raw.updatedAt) ? Math.trunc(raw.updatedAt) : at;
  const id = cleanText(raw.id, 128).trim() || crypto.randomUUID();
  const outcome = cleanText(raw.outcome, 40).trim() || 'unknown';
  return fitRecord({
    id,
    at,
    updatedAt,
    projectPath,
    prompt,
    outcome,
    ok: raw.ok === true,
    elapsedMs: Number.isFinite(raw.elapsedMs) ? Math.max(0, Math.trunc(raw.elapsedMs)) : 0,
    bytes: Number.isFinite(raw.bytes) ? Math.max(0, Math.trunc(raw.bytes)) : 0,
    output: cleanText(raw.output, MAX_DELEGATION_OUTPUT),
    truncated: raw.truncated === true,
    pane: sanitizePane(raw.pane),
    attention: sanitizeAttention(raw.attention),
  });
}

function emptyArchive() {
  return { version: DELEGATION_ARCHIVE_VERSION, revision: 0, projects: {} };
}

function normalizeArchive(parsed) {
  const archive = emptyArchive();
  archive.revision = Number.isFinite(parsed.revision) && parsed.revision >= 0 ? Math.floor(parsed.revision) : 0;
  for (const [key, value] of Object.entries(parsed.projects || {})) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    let projectPath;
    try {
      projectPath = requireProjectPath(value.projectPath);
    } catch {
      continue;
    }
    if (delegationArchiveKey(projectPath) !== key) continue;
    const records = [];
    const ids = new Set();
    for (const raw of Array.isArray(value.records) ? value.records : []) {
      const record = sanitizeDelegationRecord(raw);
      if (!record || ids.has(record.id)) continue;
      ids.add(record.id);
      records.push(record);
      if (records.length >= MAX_DELEGATION_PROJECT_RECORDS) break;
    }
    if (records.length) archive.projects[key] = { projectPath, records };
  }
  enforceTotal(archive);
  return archive;
}

function enforceTotal(archive) {
  const entries = [];
  for (const [key, project] of Object.entries(archive.projects)) {
    project.records.forEach((record, index) => entries.push({ key, index, record }));
  }
  if (entries.length <= MAX_DELEGATION_TOTAL_RECORDS) return 0;
  entries.sort((a, b) => (Number(a.record.updatedAt) || 0) - (Number(b.record.updatedAt) || 0));
  const drop = new Set(
    entries.slice(0, entries.length - MAX_DELEGATION_TOTAL_RECORDS).map((entry) => `${entry.key}\u0000${entry.index}`),
  );
  for (const [key, project] of Object.entries(archive.projects)) {
    project.records = project.records.filter((_record, index) => !drop.has(`${key}\u0000${index}`));
    if (!project.records.length) delete archive.projects[key];
  }
  return drop.size;
}

async function quarantine(filePath, log, error) {
  const target = `${filePath}.corrupt-${Date.now()}`;
  logWarn(log, `[delegation-archive] 委派归档已损坏，已隔离到 ${target}`, error);
  await renameWithRetry(filePath, target).catch((renameError) => {
    logWarn(log, `[delegation-archive] 无法隔离损坏的委派归档：${filePath}`, renameError);
  });
}

function archiveStore(filePath, { log } = {}) {
  return createJsonStore({
    file: filePath,
    version: DELEGATION_ARCHIVE_VERSION,
    defaults: emptyArchive,
    quarantine: false,
    mode: process.platform === 'win32' ? undefined : 0o600,
    validate: (parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          parsed.version !== DELEGATION_ARCHIVE_VERSION ||
          (parsed.projects !== undefined && (typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)))) {
        throw Object.assign(new Error('委派归档结构或版本不合法'), { code: 'STORE_CORRUPT' });
      }
      return normalizeArchive(parsed);
    },
  });
}

function isRecoverableCorruption(error) {
  return error?.code === 'STORE_CORRUPT';
}

function storeRefusal(error) {
  if (error?.code === 'STORE_VERSION_AHEAD') {
    return httpError(409, `委派归档来自较新版本，当前版本拒绝覆盖：${error.message}`, error.code);
  }
  if (error?.code === 'STORE_TOO_LARGE') {
    return httpError(413, `委派归档超过大小上限，当前版本拒绝覆盖：${error.message}`, error.code);
  }
  return null;
}

async function readArchiveFile(filePath, { log } = {}) {
  try {
    return await archiveStore(filePath, { log }).read();
  } catch (error) {
    const refusal = storeRefusal(error);
    if (refusal) throw refusal;
    if (isRecoverableCorruption(error)) {
      await quarantine(filePath, log, error);
      return emptyArchive();
    }
    if (error?.code === 'ENOENT') return emptyArchive();
    if (Number.isInteger(error?.status) && error.status < 500) throw error;
    throw httpError(503, `无法读取委派归档：${error?.message || error}`, 'ARCHIVE_UNREADABLE');
  }
}

async function mutateArchive(filePath, { log } = {}, task) {
  const store = archiveStore(filePath, { log });
  try {
    return await store.update(task);
  } catch (error) {
    const refusal = storeRefusal(error);
    if (refusal) throw refusal;
    if (isRecoverableCorruption(error)) {
      await quarantine(filePath, log, error);
      return store.update(task);
    }
    throw error;
  }
}

function projectRecords(archive, projectPath) {
  const key = delegationArchiveKey(projectPath);
  return archive.projects[key]?.records || [];
}

/** List archived delegation results for one project, newest first. */
export async function listDelegations(filePath, projectPath, { limit = 50, log } = {}) {
  const target = requireProjectPath(projectPath);
  const max = Math.max(1, Math.min(MAX_DELEGATION_PROJECT_RECORDS, Number(limit) || 50));
  const archive = await readArchiveFile(filePath, { log });
  return { revision: archive.revision, projectPath: target, records: projectRecords(archive, target).slice(0, max) };
}

/** Append one sanitized delegation result; older rounds are evicted by caps. */
export async function appendDelegation(filePath, projectPath, record, { log, now = Date.now() } = {}) {
  const target = requireProjectPath(projectPath);
  const sanitized = sanitizeDelegationRecord({ ...(record || {}), projectPath: target }, { now });
  if (!sanitized) throw httpError(400, '委派记录格式无效', 'INVALID_DELEGATION_RECORD');
  let outcome;
  await mutateArchive(filePath, { log }, (archive) => {
    const key = delegationArchiveKey(target);
    const existing = archive.projects[key]?.records || [];
    const records = [sanitized, ...existing.filter((item) => item.id !== sanitized.id)]
      .slice(0, MAX_DELEGATION_PROJECT_RECORDS);
    archive.projects[key] = { projectPath: target, records };
    enforceTotal(archive);
    archive.revision += 1;
    outcome = { revision: archive.revision, record: sanitized, count: archive.projects[key]?.records.length || 0 };
    return archive;
  });
  return outcome;
}

/** Remove all archived delegation results for one project. */
export async function clearDelegations(filePath, projectPath, { log } = {}) {
  const target = requireProjectPath(projectPath);
  let outcome;
  await mutateArchive(filePath, { log }, (archive) => {
    const key = delegationArchiveKey(target);
    const cleared = Boolean(archive.projects[key]);
    if (cleared) {
      delete archive.projects[key];
      archive.revision += 1;
    }
    outcome = { revision: archive.revision, cleared };
    return archive;
  });
  return outcome;
}

/** HTTP handler mounted at /api/delegation-archive. */
export async function handleDelegationArchive({
  pathname, method, url, req, res, configDir, readJsonBody, sendJson, log = console,
}) {
  if (pathname !== '/api/delegation-archive') return false;
  const filePath = typeof configDir === 'string' && configDir.trim()
    ? path.join(configDir, 'delegation-archive.json')
    : null;
  if (!filePath) {
    sendJson(res, 503, { error: '未配置数据目录，无法使用委派归档', code: 'ARCHIVE_UNAVAILABLE' });
    return true;
  }
  try {
    if (method === 'GET') {
      const projectPath = url?.searchParams?.get('projectPath') || '';
      const limit = url?.searchParams?.get('limit');
      sendJson(res, 200, await listDelegations(filePath, projectPath, { limit, log }));
      return true;
    }
    if (method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      sendJson(res, 200, await appendDelegation(filePath, body.projectPath, body.record, { log }));
      return true;
    }
    if (method === 'DELETE') {
      const projectPath = url?.searchParams?.get('projectPath') || '';
      sendJson(res, 200, await clearDelegations(filePath, projectPath, { log }));
      return true;
    }
    sendJson(res, 405, { error: '仅支持 GET、POST 或 DELETE' });
  } catch (error) {
    sendJson(res, Number(error?.status) || 500, { error: error?.message || '委派归档操作失败', code: error?.code });
  }
  return true;
}
