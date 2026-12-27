import crypto from 'node:crypto';
import path from 'node:path';
import { renameWithRetry } from './file-store.js';
import { createJsonStore } from './store/json-store.js';

// Durable store for parallel-agent comparison rounds.
// Envelope: { version: 1, revision, projects: { [key]: { projectPath, records } } }
//
// Exports:
//   comparisonArchiveKey(projectPath)                     normalized key for a project path
//   sanitizeComparisonRecord(raw, { now })                one sanitized record or null
//   sanitizeComparisonRecords(records, { now })           newest-first, max 8 per project
//   readComparisonArchive(filePath, { log })              sanitized envelope, quarantines corruption
//   listComparisonRecords(filePath, projectPath, { limit, log })
//   saveComparisonRecords(filePath, projectPath, records, { log, now })
//   upsertComparisonRecord(filePath, projectPath, record, { log, now })
//   clearComparisonProject(filePath, projectPath, { log })
//   pruneComparisonArchive(filePath, { log })

export const COMPARISON_ARCHIVE_VERSION = 1;
export const MAX_PROJECT_RECORDS = 8;
export const MAX_TOTAL_RECORDS = 200;
export const MAX_STORED_RECORD_BYTES = 128 * 1024;
export const MAX_STORED_OUTPUT = 20000;
export const MAX_STORED_PROMPT = 6000;
const MAX_PANES_PER_RECORD = 6;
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
export function comparisonArchiveKey(projectPath) {
  const resolved = path.resolve(String(projectPath || ''));
  const text = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return text.replace(/[\\/]+$/, '') || text;
}

function sanitizeTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanText(raw.id, 128).trim();
  if (!id) return null;
  const target = { id };
  const strings = { agentId: 64, source: 32, cwd: 1024, projectPath: 1024, sessionId: 256, sessionPath: 1024 };
  for (const [key, max] of Object.entries(strings)) {
    if (typeof raw[key] === 'string' && raw[key]) target[key] = cleanText(raw[key], max);
    else if (raw[key] === null) target[key] = null;
  }
  for (const key of ['createdAt', 'restarts', 'pid']) {
    if (Number.isFinite(raw[key])) target[key] = raw[key];
    else if (raw[key] === null) target[key] = null;
  }
  return target;
}

function sanitizePane(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const target = sanitizeTarget(raw.target);
  if (!target) return null;
  return {
    name: cleanText(raw.name, 120).trim() || target.id,
    target,
    session: cleanText(raw.session, 256),
    output: cleanText(raw.output, MAX_STORED_OUTPUT),
    usage: cleanText(raw.usage, 500),
    stopped: Number.isFinite(raw.stopped) ? raw.stopped : 0,
  };
}

function recordBytes(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

// A single round is capped so one noisy pane cannot grow the archive without bound.
// Shrink the largest output first, then the prompt, until the serialized record fits.
function fitRecord(record) {
  while (recordBytes(record) > MAX_STORED_RECORD_BYTES) {
    let longest = null;
    for (const pane of record.panes) {
      if (!longest || pane.output.length > longest.output.length) longest = pane;
    }
    if (longest?.output) {
      longest.output = longest.output.slice(0, Math.floor(longest.output.length / 2));
      continue;
    }
    if (!record.prompt) break;
    record.prompt = record.prompt.slice(0, Math.floor(record.prompt.length / 2)).trim();
  }
  return record;
}

/** Sanitize one stored round; returns null when it has no prompt or no valid pane. */
export function sanitizeComparisonRecord(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const prompt = cleanText(raw.prompt, MAX_STORED_PROMPT).trim();
  if (!prompt) return null;
  const panes = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.panes) ? raw.panes : []) {
    if (panes.length >= MAX_PANES_PER_RECORD) break;
    const pane = sanitizePane(item);
    if (!pane || seen.has(pane.target.id)) continue;
    seen.add(pane.target.id);
    panes.push(pane);
  }
  if (!panes.length) return null;
  const at = Number.isFinite(raw.at) ? Math.trunc(raw.at) : now;
  const updatedAt = Number.isFinite(raw.updatedAt) ? Math.trunc(raw.updatedAt) : at;
  const id = cleanText(raw.id, 128).trim() ||
    `${at.toString(36)}-${crypto.createHash('sha1').update(prompt).digest('hex').slice(0, 10)}`;
  return fitRecord({ id, at, updatedAt, prompt, panes });
}

/** Sanitize a project history: newest first, duplicate ids removed, max 8 rounds. */
export function sanitizeComparisonRecords(records, { now = Date.now() } = {}) {
  const result = [];
  const ids = new Set();
  for (const raw of Array.isArray(records) ? records : []) {
    const record = sanitizeComparisonRecord(raw, { now });
    if (!record || ids.has(record.id)) continue;
    ids.add(record.id);
    result.push(record);
  }
  result.sort((a, b) => (b.at - a.at) || (b.updatedAt - a.updatedAt));
  return result.slice(0, MAX_PROJECT_RECORDS);
}

// Evict the oldest-updated rounds across all projects once the global cap is exceeded.
function enforceTotal(archive) {
  const entries = [];
  for (const [key, project] of Object.entries(archive.projects)) {
    project.records.forEach((record, index) => entries.push({ key, index, record }));
  }
  if (entries.length <= MAX_TOTAL_RECORDS) return 0;
  entries.sort((a, b) => (Number(a.record.updatedAt) || 0) - (Number(b.record.updatedAt) || 0));
  const drop = new Set(
    entries.slice(0, entries.length - MAX_TOTAL_RECORDS).map((entry) => `${entry.key}\u0000${entry.index}`),
  );
  for (const [key, project] of Object.entries(archive.projects)) {
    project.records = project.records.filter((record, index) => !drop.has(`${key}\u0000${index}`));
    if (!project.records.length) delete archive.projects[key];
  }
  return drop.size;
}

function emptyArchive() {
  return { version: COMPARISON_ARCHIVE_VERSION, revision: 0, projects: {} };
}

function normalizeArchive(parsed) {
  const archive = emptyArchive();
  archive.revision = Number.isFinite(parsed.revision) && parsed.revision >= 0 ? Math.floor(parsed.revision) : 0;
  for (const [key, value] of Object.entries(parsed.projects)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    let projectPath;
    try {
      projectPath = requireProjectPath(value.projectPath);
    } catch {
      continue;
    }
    if (comparisonArchiveKey(projectPath) !== key) continue;
    const records = sanitizeComparisonRecords(value.records);
    if (records.length) archive.projects[key] = { projectPath, records };
  }
  enforceTotal(archive);
  return archive;
}

function validEnvelope(parsed) {
  return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
    parsed.version === COMPARISON_ARCHIVE_VERSION &&
    (parsed.projects === undefined || (typeof parsed.projects === 'object' && !Array.isArray(parsed.projects))));
}

async function quarantine(filePath, log, error) {
  const target = `${filePath}.corrupt-${Date.now()}`;
  logWarn(log, `[agent-comparison] 对比归档已损坏，已隔离到 ${target}`, error);
  await renameWithRetry(filePath, target).catch((renameError) => {
    logWarn(log, `[agent-comparison] 无法隔离损坏的对比归档：${filePath}`, renameError);
  });
}

function archiveStore(filePath, { log } = {}) {
  return createJsonStore({
    file: filePath,
    version: COMPARISON_ARCHIVE_VERSION,
    defaults: emptyArchive,
    quarantine: false,
    validate: (raw) => {
      if (!validEnvelope(raw)) {
        throw Object.assign(new Error('unexpected archive envelope'), { code: 'STORE_CORRUPT' });
      }
      return normalizeArchive(raw);
    },
  });
}

function isRecoverableCorruption(error) {
  return error?.code === 'STORE_CORRUPT';
}

function storeRefusal(error) {
  if (error?.code === 'STORE_VERSION_AHEAD') {
    return httpError(409, `对比归档来自较新版本，当前版本拒绝覆盖：${error.message}`, error.code);
  }
  if (error?.code === 'STORE_TOO_LARGE') {
    return httpError(413, `对比归档超过大小上限，当前版本拒绝覆盖：${error.message}`, error.code);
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
    throw httpError(503, `无法读取对比归档：${error?.message || error}`, 'ARCHIVE_UNREADABLE');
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

function clampLimit(limit) {
  if (limit === null || limit === undefined || limit === '') return MAX_PROJECT_RECORDS;
  const value = Number(limit);
  if (!Number.isFinite(value)) return MAX_PROJECT_RECORDS;
  return Math.max(1, Math.min(MAX_PROJECT_RECORDS, Math.floor(value)));
}

/** Read and sanitize the whole archive. Corrupt files are quarantined and replaced by an empty archive. */
export async function readComparisonArchive(filePath, { log } = {}) {
  return readArchiveFile(filePath, { log });
}

export async function listComparisonRecords(filePath, projectPath, { limit = MAX_PROJECT_RECORDS, log } = {}) {
  const cleanPath = requireProjectPath(projectPath);
  const key = comparisonArchiveKey(cleanPath);
  const archive = await readArchiveFile(filePath, { log });
  const project = archive.projects[key];
  return {
    revision: archive.revision,
    projectPath: project?.projectPath || cleanPath,
    records: (project?.records || []).slice(0, clampLimit(limit)),
  };
}

/**
 * Replace a project's history with the newest sanitized rounds. Empty input clears the project.
 * When `expectedRevision` is supplied the write only applies if the archive
 * revision still matches, so concurrent writers get 409 ARCHIVE_REVISION
 * instead of silently overwriting each other's rounds.
 */
export async function saveComparisonRecords(filePath, projectPath, records, { log, now = Date.now(), expectedRevision } = {}) {
  const cleanPath = requireProjectPath(projectPath);
  if (!Array.isArray(records)) throw httpError(400, '对比记录必须是数组', 'INVALID_RECORDS');
  const hasExpected = expectedRevision !== undefined && expectedRevision !== null;
  if (hasExpected && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw httpError(400, '对比归档 revision 无效', 'INVALID_REVISION');
  }
  const key = comparisonArchiveKey(cleanPath);
  let outcome;
  await mutateArchive(filePath, { log }, (archive) => {
    if (hasExpected && archive.revision !== expectedRevision) {
      const error = httpError(
        409,
        `对比归档已被其他窗口更新（当前 revision ${archive.revision}），请重新加载后再保存`,
        'ARCHIVE_REVISION',
      );
      error.revision = archive.revision;
      throw error;
    }
    const sanitized = sanitizeComparisonRecords(records, { now });
    const dropped = records.length - sanitized.length;
    if (sanitized.length) archive.projects[key] = { projectPath: cleanPath, records: sanitized };
    else delete archive.projects[key];
    enforceTotal(archive);
    archive.revision += 1;
    outcome = {
      revision: archive.revision,
      projectPath: cleanPath,
      records: archive.projects[key]?.records || [],
      dropped,
    };
    return archive;
  });
  return outcome;
}

/** Insert or replace one round by id, keeping the newest 8 rounds of the project. */
export async function upsertComparisonRecord(filePath, projectPath, record, { log, now = Date.now() } = {}) {
  const cleanPath = requireProjectPath(projectPath);
  const clean = sanitizeComparisonRecord(record, { now });
  if (!clean) throw httpError(400, '对比记录无效', 'INVALID_RECORD');
  clean.updatedAt = now;
  const key = comparisonArchiveKey(cleanPath);
  let outcome;
  await mutateArchive(filePath, { log }, (archive) => {
    const existing = archive.projects[key]?.records || [];
    const records = sanitizeComparisonRecords([clean, ...existing.filter((item) => item.id !== clean.id)], { now });
    archive.projects[key] = { projectPath: cleanPath, records };
    enforceTotal(archive);
    archive.revision += 1;
    outcome = { revision: archive.revision, projectPath: cleanPath, record: clean, records };
    return archive;
  });
  return outcome;
}

/** Remove one project's history. Returns cleared=false without a write when it was already absent. */
export async function clearComparisonProject(filePath, projectPath, { log } = {}) {
  const cleanPath = requireProjectPath(projectPath);
  const key = comparisonArchiveKey(cleanPath);
  let outcome;
  await mutateArchive(filePath, { log }, (archive) => {
    if (!archive.projects[key]) {
      outcome = { revision: archive.revision, cleared: false };
      return archive;
    }
    delete archive.projects[key];
    archive.revision += 1;
    outcome = { revision: archive.revision, cleared: true };
    return archive;
  });
  return outcome;
}

/** Re-apply global caps and persist. */
export async function pruneComparisonArchive(filePath, { log } = {}) {
  return mutateArchive(filePath, { log }, (archive) => {
    enforceTotal(archive);
    archive.revision += 1;
    return archive;
  });
}
