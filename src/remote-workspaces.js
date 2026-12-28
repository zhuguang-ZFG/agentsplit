import crypto from 'node:crypto';
import path from 'node:path';
import { renameWithRetry } from './file-store.js';
import { createJsonStore } from './store/json-store.js';
import { defaultRemoteTitle, normalizeRemoteTarget } from './remote-terminals.js';
import { decorateRemoteWorkspace, decorateRemoteWorkspaces } from './remote-node-runtime.js';

// Saved remote development workspaces: an SSH host + remote directory, or a
// Docker container + working directory/shell. Targets are re-normalized on
// every write so stored files cannot bypass argv validation.
// Envelope: { version: 1, revision, workspaces: [...] }

export const REMOTE_WORKSPACES_VERSION = 1;
export const MAX_REMOTE_WORKSPACES = 100;
const MAX_NAME_LENGTH = 80;
const MAX_ROLE_LENGTH = 40;
const MAX_CONCURRENT_LIMIT = 16;
const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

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

function cleanName(value, remote) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw httpError(400, '工作区名称必须是字符串', 'INVALID_WORKSPACE_NAME');
  }
  const name = typeof value === 'string' ? value.replace(CONTROL_RE, '').trim().slice(0, MAX_NAME_LENGTH) : '';
  return name || defaultRemoteTitle(remote);
}

function cleanRole(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw httpError(400, '远程工作区角色必须是字符串', 'INVALID_WORKSPACE_ROLE');
  const role = value.trim();
  if (!role) return '';
  if (role.length > MAX_ROLE_LENGTH || !ROLE_RE.test(role)) {
    throw httpError(400, `远程工作区角色不合法（1-${MAX_ROLE_LENGTH} 位字母、数字、点、下划线或连字符）`, 'INVALID_WORKSPACE_ROLE');
  }
  return role;
}

function cleanMaxConcurrent(value) {
  if (value === undefined || value === null) return undefined;
  if (value === '') return '';
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CONCURRENT_LIMIT) {
    throw httpError(400, `maxConcurrent 必须是 1–${MAX_CONCURRENT_LIMIT} 的整数`, 'INVALID_MAX_CONCURRENT');
  }
  return parsed;
}

function cleanPathField(value, label, { posix = false } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw httpError(400, `${label}必须是字符串`, 'INVALID_WORKSPACE_PATH');
  const text = value.trim();
  if (!text) return '';
  if (text.length > 1024 || CONTROL_RE.test(text)) throw httpError(400, `${label}过长或包含非法字符`, 'INVALID_WORKSPACE_PATH');
  const absolute = posix ? text.startsWith('/') : (text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\'));
  if (!absolute) throw httpError(400, `${label}必须是绝对路径`, 'INVALID_WORKSPACE_PATH');
  return posix ? path.posix.normalize(text) : text;
}

function applyOptionalField(record, key, value) {
  if (value === undefined) return;
  if (value === '' || value === null) delete record[key];
  else record[key] = value;
}

function remoteSignature(remote) {
  return JSON.stringify(remote);
}

function normalizeStoredWorkspace(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let remote;
  try {
    remote = normalizeRemoteTarget(raw.remote);
  } catch {
    return null;
  }
  const id = typeof raw.id === 'string' && /^rw_[A-Za-z0-9_-]{1,80}$/.test(raw.id) ? raw.id : `rw_${crypto.randomUUID()}`;
  const createdAt = Number.isFinite(raw.createdAt) ? Math.trunc(raw.createdAt) : now;
  const updatedAt = Number.isFinite(raw.updatedAt) ? Math.trunc(raw.updatedAt) : createdAt;
  const workspace = { id, name: cleanName(raw.name, remote), remote, createdAt, updatedAt };
  const role = typeof raw.role === 'string' ? raw.role.trim() : '';
  if (role && role.length <= MAX_ROLE_LENGTH && ROLE_RE.test(role)) workspace.role = role;
  if (Number.isInteger(raw.maxConcurrent) && raw.maxConcurrent >= 1 && raw.maxConcurrent <= MAX_CONCURRENT_LIMIT) {
    workspace.maxConcurrent = raw.maxConcurrent;
  }
  if (typeof raw.localProjectPath === 'string') {
    try {
      const local = cleanPathField(raw.localProjectPath, '本地项目路径');
      if (local) workspace.localProjectPath = local;
    } catch { /* ignore invalid persisted mapping */ }
  }
  if (typeof raw.remoteProjectPath === 'string') {
    try {
      const remoteProject = cleanPathField(raw.remoteProjectPath, '远端项目路径', { posix: true });
      if (remoteProject) workspace.remoteProjectPath = remoteProject;
    } catch { /* ignore invalid persisted mapping */ }
  }
  return workspace;
}

function emptyData() {
  return { version: REMOTE_WORKSPACES_VERSION, revision: 0, workspaces: [] };
}

function normalizeData(parsed) {
  const data = emptyData();
  data.revision = Number.isFinite(parsed.revision) && parsed.revision >= 0 ? Math.floor(parsed.revision) : 0;
  const seen = new Set();
  for (const raw of Array.isArray(parsed.workspaces) ? parsed.workspaces : []) {
    const workspace = normalizeStoredWorkspace(raw);
    if (!workspace || seen.has(workspace.id)) continue;
    seen.add(workspace.id);
    data.workspaces.push(workspace);
    if (data.workspaces.length >= MAX_REMOTE_WORKSPACES) break;
  }
  return data;
}

async function quarantine(file, log, error) {
  const target = `${file}.corrupt-${Date.now()}`;
  logWarn(log, `[remote-workspaces] 远程工作区文件损坏，已隔离到 ${target}`, error);
  await renameWithRetry(file, target).catch((renameError) => {
    logWarn(log, `[remote-workspaces] 无法隔离损坏文件：${file}`, renameError);
  });
}

function workspaceStore(file, { log } = {}) {
  return createJsonStore({
    file,
    version: REMOTE_WORKSPACES_VERSION,
    defaults: emptyData,
    quarantine: false,
    mode: process.platform === 'win32' ? undefined : 0o600,
    validate: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
          raw.version !== REMOTE_WORKSPACES_VERSION || !Array.isArray(raw.workspaces)) {
        throw Object.assign(new Error('远程工作区文件结构或版本不合法'), { code: 'STORE_CORRUPT' });
      }
      return normalizeData(raw);
    },
  });
}

function isRecoverableCorruption(error) {
  return error?.code === 'STORE_CORRUPT';
}

function storeRefusal(error) {
  if (error?.code === 'STORE_VERSION_AHEAD') {
    return httpError(409, `远程工作区文件来自较新版本，当前版本拒绝覆盖：${error.message}`, error.code);
  }
  if (error?.code === 'STORE_TOO_LARGE') {
    return httpError(413, `远程工作区文件超过大小上限，当前版本拒绝覆盖：${error.message}`, error.code);
  }
  return null;
}

async function readData(file, { log } = {}) {
  try {
    return await workspaceStore(file, { log }).read();
  } catch (error) {
    const refusal = storeRefusal(error);
    if (refusal) throw refusal;
    if (isRecoverableCorruption(error)) {
      await quarantine(file, log, error);
      return emptyData();
    }
    if (error?.code === 'ENOENT') return emptyData();
    if (Number.isInteger(error?.status) && error.status < 500) throw error;
    throw httpError(503, `无法读取远程工作区：${error?.message || error}`, 'WORKSPACES_UNREADABLE');
  }
}

async function mutateData(file, { log } = {}, task) {
  const store = workspaceStore(file, { log });
  try {
    return await store.update(task);
  } catch (error) {
    const refusal = storeRefusal(error);
    if (refusal) throw refusal;
    if (isRecoverableCorruption(error)) {
      await quarantine(file, log, error);
      return store.update(task);
    }
    throw error;
  }
}

/** List saved remote workspaces. */
export async function listRemoteWorkspaces(file, { log } = {}) {
  const data = await readData(file, { log });
  return { revision: data.revision, workspaces: data.workspaces };
}

/** Create or update a saved remote workspace; identical targets reuse one record. */
function prepareWorkspace(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw httpError(400, '远程工作区参数不合法', 'INVALID_WORKSPACE');
  }
  let remote;
  try {
    remote = normalizeRemoteTarget(input.remote);
  } catch (error) {
    throw httpError(Number(error?.status) || 400, error?.message || '远程工作区目标不合法', error?.code || 'INVALID_REMOTE');
  }
  const name = cleanName(input.name, remote);
  const requestedRole = cleanRole(input.role);
  const requestedMaxConcurrent = cleanMaxConcurrent(input.maxConcurrent);
  const requestedLocalProjectPath = cleanPathField(input.localProjectPath, '本地项目路径');
  const requestedRemoteProjectPath = cleanPathField(input.remoteProjectPath, '远端项目路径', { posix: true });
  const requestedId = typeof input.id === 'string' && /^rw_[A-Za-z0-9_-]{1,80}$/.test(input.id) ? input.id : '';
  return (current) => {
    const signature = remoteSignature(remote);
    let existing = requestedId
      ? current.workspaces.find((item) => item.id === requestedId)
      : current.workspaces.find((item) => remoteSignature(item.remote) === signature);
    if (existing) {
      existing.name = name;
      existing.remote = remote;
      if (requestedRole !== undefined) {
        if (requestedRole) existing.role = requestedRole;
        else delete existing.role;
      }
      applyOptionalField(existing, 'maxConcurrent', requestedMaxConcurrent);
      applyOptionalField(existing, 'localProjectPath', requestedLocalProjectPath);
      applyOptionalField(existing, 'remoteProjectPath', requestedRemoteProjectPath);
      existing.updatedAt = now;
    } else {
      if (current.workspaces.length >= MAX_REMOTE_WORKSPACES) {
        throw httpError(413, `远程工作区最多保存 ${MAX_REMOTE_WORKSPACES} 个`, 'WORKSPACE_LIMIT');
      }
      existing = {
        id: `rw_${crypto.randomUUID()}`,
        name,
        ...(requestedRole ? { role: requestedRole } : {}),
        ...(requestedMaxConcurrent ? { maxConcurrent: requestedMaxConcurrent } : {}),
        ...(requestedLocalProjectPath ? { localProjectPath: requestedLocalProjectPath } : {}),
        ...(requestedRemoteProjectPath ? { remoteProjectPath: requestedRemoteProjectPath } : {}),
        remote,
        createdAt: now,
        updatedAt: now,
      };
      current.workspaces.push(existing);
    }
    current.revision += 1;
    return existing;
  };
}

export async function saveRemoteWorkspace(file, input, { log, now = Date.now() } = {}) {
  const apply = prepareWorkspace(input, now);
  let workspace;
  const data = await mutateData(file, { log }, (current) => {
    workspace = apply(current);
    return current;
  });
  return { revision: data.revision, workspace, workspaces: data.workspaces };
}

// Plan against an isolated snapshot. Publish only if no concurrent edit won.
export async function planWorkspaceImport(file, { log, preview, expectedRevision }, plan) {
  const snapshot = structuredClone(await readData(file, { log }));
  const revision = snapshot.revision;
  const conflict = () => httpError(409, '节点配置已更改，请重新预览', 'WORKSPACE_CHANGED');
  if (expectedRevision !== undefined && expectedRevision !== revision) throw conflict();
  const result = plan(snapshot.workspaces, (input) => prepareWorkspace(input, Date.now())(snapshot));
  if (!preview && snapshot.revision !== revision) {
    await mutateData(file, { log }, (current) => {
      if (current.revision !== revision) throw conflict();
      return snapshot;
    });
  }
  return { ...result, revision, workspaces: snapshot.workspaces };
}

/** Delete one saved remote workspace by id. */
export async function removeRemoteWorkspace(file, id, { log } = {}) {
  const target = typeof id === 'string' ? id.trim() : '';
  if (!target || !/^rw_[A-Za-z0-9_-]{1,80}$/.test(target)) {
    throw httpError(400, '远程工作区 ID 不合法', 'INVALID_WORKSPACE_ID');
  }
  let deleted = false;
  const data = await mutateData(file, { log }, (current) => {
    const next = current.workspaces.filter((item) => item.id !== target);
    deleted = next.length !== current.workspaces.length;
    if (deleted) {
      current.workspaces = next;
      current.revision += 1;
    }
    return current;
  });
  return { revision: data.revision, deleted, workspaces: data.workspaces };
}

/** HTTP handler mounted at /api/remote-workspaces. */
export async function handleRemoteWorkspaces({
  pathname, method, url, req, res, configDir, readJsonBody, sendJson, log = console,
}) {
  if (pathname !== '/api/remote-workspaces' && !pathname.startsWith('/api/remote-workspaces/')) return false;
  const file = typeof configDir === 'string' && configDir.trim()
    ? path.join(configDir, 'remote-workspaces.json')
    : null;
  if (!file) {
    sendJson(res, 503, { error: '未配置数据目录，无法保存远程工作区', code: 'WORKSPACES_UNAVAILABLE' });
    return true;
  }
  try {
    if (pathname === '/api/remote-workspaces' && method === 'GET') {
      const listed = await listRemoteWorkspaces(file, { log });
      sendJson(res, 200, { ...listed, workspaces: decorateRemoteWorkspaces(listed.workspaces) });
      return true;
    }
    if (pathname === '/api/remote-workspaces' && method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      const saved = await saveRemoteWorkspace(file, body, { log });
      sendJson(res, 200, {
        ...saved,
        workspace: decorateRemoteWorkspace(saved.workspace),
        workspaces: decorateRemoteWorkspaces(saved.workspaces),
      });
      return true;
    }
    if (pathname === '/api/remote-workspaces' && method === 'DELETE') {
      const id = url?.searchParams?.get('id') || '';
      const removed = await removeRemoteWorkspace(file, id, { log });
      sendJson(res, 200, { ...removed, workspaces: decorateRemoteWorkspaces(removed.workspaces) });
      return true;
    }
    const match = /^\/api\/remote-workspaces\/([^/]+)$/.exec(pathname);
    if (match && method === 'DELETE') {
      let id;
      try { id = decodeURIComponent(match[1]); } catch { throw httpError(400, '远程工作区 ID 不合法', 'INVALID_WORKSPACE_ID'); }
      const removed = await removeRemoteWorkspace(file, id, { log });
      sendJson(res, 200, { ...removed, workspaces: decorateRemoteWorkspaces(removed.workspaces) });
      return true;
    }
    if (pathname === '/api/remote-workspaces' || match) {
      sendJson(res, 405, { error: '不支持的请求方法' });
      return true;
    }
    sendJson(res, 404, { error: '远程工作区接口不存在' });
  } catch (error) {
    sendJson(res, Number(error?.status) || 500, { error: error?.message || '远程工作区操作失败', code: error?.code });
  }
  return true;
}
