import path from 'node:path';
import { createJsonStore } from './store/json-store.js';
import { MAX_PANES_LIMIT } from './constants.js';
import { normalizeRemoteTarget } from './remote-terminals.js';

export const MAX_WORKSPACES = 40;
export const MAX_WORKSPACE_PANES = MAX_PANES_LIMIT;
const WORKSPACES_VERSION = 2;
const PANE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function workspaceKey(projectPath, platform = process.platform) {
  let text = String(projectPath || '').trim();
  if (!text) return '';
  if (platform === 'win32') text = path.win32.normalize(text).replace(/[\\/]+$/, '').toLowerCase();
  else text = path.posix.normalize(text).replace(/\/+$/, '');
  return text || (platform === 'win32' ? '\\' : '/');
}

function cleanString(value, max) {
  return typeof value === 'string' ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, max) : '';
}

function sanitizeLayoutNode(node, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > MAX_WORKSPACE_PANES) return null;
  if (node.type === 'leaf' && typeof node.paneId === 'string' && PANE_ID_RE.test(node.paneId)) {
    return { type: 'leaf', paneId: node.paneId };
  }
  if (node.type === 'split' && (node.dir === 'row' || node.dir === 'col' || node.dir === 'column')) {
    const a = sanitizeLayoutNode(node.a, depth + 1);
    const b = sanitizeLayoutNode(node.b, depth + 1);
    if (!a || !b) return null;
    const ratio = Number(node.ratio);
    return {
      type: 'split',
      dir: node.dir === 'row' ? 'row' : 'col',
      ratio: Number.isFinite(ratio) ? Math.max(0.12, Math.min(0.88, Math.round(ratio * 1000) / 1000)) : 0.5,
      a,
      b,
    };
  }
  return null;
}

function sanitizePane(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && PANE_ID_RE.test(raw.id) ? raw.id : `p${index + 1}`;
  const adapterId = cleanString(raw.adapterId || raw.requestedAdapterId || 'shell', 64) || 'shell';
  const cwd = cleanString(raw.cwd, 1024);
  if (!cwd) return null;
  const initialCommand = cleanString(raw.initialCommand, 2000) || null;
  let remote = null;
  if (raw.remote !== undefined && raw.remote !== null && raw.remote !== '') {
    if (adapterId !== 'shell' || initialCommand) return null;
    try {
      remote = normalizeRemoteTarget(raw.remote);
    } catch {
      return null;
    }
  }
  return {
    id,
    title: cleanString(raw.title, 120) || path.basename(cwd) || id,
    cwd,
    adapterId,
    shellProfileId: cleanString(raw.shellProfileId, 64) || 'default',
    initialCommand,
    remote,
    resumeSession:
      raw.resumeSession && typeof raw.resumeSession === 'object' && !Array.isArray(raw.resumeSession)
        ? {
            agent: cleanString(raw.resumeSession.agent, 64) || null,
            path: cleanString(raw.resumeSession.path, 1024) || null,
            id: cleanString(raw.resumeSession.id, 256) || null,
            source: cleanString(raw.resumeSession.source, 64) || null,
          }
        : null,
  };
}

function sanitizeWorkspace(projectPath, raw, platform = process.platform) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const panes = [];
  const seen = new Set();
  for (const [index, item] of (Array.isArray(input.panes) ? input.panes : []).entries()) {
    if (panes.length >= MAX_WORKSPACE_PANES) break;
    const pane = sanitizePane(item, index);
    if (!pane || seen.has(pane.id)) continue;
    seen.add(pane.id);
    panes.push(pane);
  }
  return {
    path: cleanString(projectPath, 1024),
    key: workspaceKey(projectPath, platform),
    panes,
    layout: sanitizeLayoutNode(input.layout),
    focusedPaneId:
      typeof input.focusedPaneId === 'string' && seen.has(input.focusedPaneId) ? input.focusedPaneId : null,
    shellProfileId: cleanString(input.shellProfileId, 64) || 'default',
    updatedAt: Number.isFinite(Number(input.updatedAt)) ? Number(input.updatedAt) : Date.now(),
  };
}

function workspaceStore(filePath, platform, strict = false) {
  return createJsonStore({
    file: filePath,
    version: WORKSPACES_VERSION,
    defaults: () => ({ workspaces: {} }),
    migrations: {
      1: (data) => ({ workspaces: data?.workspaces }),
    },
    quarantine: !strict,
    validate(data) {
      // A valid JSON object with workspaces []/null/wrong type must not be
      // normalised into an empty map and then overwritten by the next write.
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          !data.workspaces || typeof data.workspaces !== 'object' || Array.isArray(data.workspaces)) {
        throw Object.assign(new Error('工程工作区文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      const workspaces = {};
      for (const [key, item] of Object.entries(data.workspaces)) {
        try {
          const clean = sanitizeWorkspace(item?.path, item, platform);
          if (clean.key && clean.key === key) workspaces[key] = clean;
        } catch {
          // Skip malformed rows without discarding valid workspaces.
        }
      }
      return { workspaces };
    },
  });
}

/**
 * `strict` is for read-modify-write paths: only a missing file counts as
 * empty, so a locked or corrupt file is never overwritten.
 */
export async function readProjectWorkspaces(filePath, { platform = process.platform, strict = false } = {}) {
  try {
    return (await workspaceStore(filePath, platform, strict).read()).workspaces;
  } catch (err) {
    if (!strict) return {};
    if (err?.code === 'STORE_CORRUPT') {
      throw httpError(500, `工程工作区文件已损坏，请修复或移走后重试：${filePath}`, 'WORKSPACES_CORRUPT');
    }
    throw httpError(503, `无法读取工程工作区文件，已停止写入以免覆盖：${err?.message || err}`, 'WORKSPACES_UNREADABLE');
  }
}

export async function getProjectWorkspace(filePath, projectPath, options = {}) {
  const key = workspaceKey(projectPath, options.platform);
  if (!key) throw httpError(400, '工程路径不能为空', 'INVALID_PROJECT_PATH');
  const workspaces = await readProjectWorkspaces(filePath, options);
  return workspaces[key] || null;
}

function mapWorkspaceWriteError(filePath, error) {
  if (error?.code === 'WORKSPACES_CORRUPT' || error?.code === 'WORKSPACES_UNREADABLE') return error;
  if (error?.code === 'STORE_CORRUPT') {
    return httpError(500, `工程工作区文件已损坏，请修复或移走后重试：${filePath}`, 'WORKSPACES_CORRUPT');
  }
  if (Number.isInteger(error?.status) && error.status < 500) return error;
  return httpError(503, `无法写入工程工作区，已保留原文件：${error?.message || error}`, 'WORKSPACES_UNREADABLE');
}

export async function saveProjectWorkspace(filePath, projectPath, payload, options = {}) {
  const pathText = cleanString(projectPath, 1024);
  if (!pathText) throw httpError(400, '工程路径不能为空', 'INVALID_PROJECT_PATH');
  const workspace = sanitizeWorkspace(pathText, { ...(payload || {}), updatedAt: Date.now() }, options.platform);
  try {
    await workspaceStore(filePath, options.platform || process.platform, true).update((current) => {
      const workspaces = { ...current.workspaces, [workspace.key]: workspace };
      const entries = Object.entries(workspaces)
        .sort((a, b) => Number(b[1]?.updatedAt) - Number(a[1]?.updatedAt))
        .slice(0, MAX_WORKSPACES);
      return { workspaces: Object.fromEntries(entries) };
    });
  } catch (error) {
    throw mapWorkspaceWriteError(filePath, error);
  }
  return workspace;
}

export async function deleteProjectWorkspace(filePath, projectPath, options = {}) {
  const key = workspaceKey(projectPath, options.platform);
  if (!key) throw httpError(400, '工程路径不能为空', 'INVALID_PROJECT_PATH');
  try {
    await workspaceStore(filePath, options.platform || process.platform, true).update((current) => {
      if (!current.workspaces[key]) throw httpError(404, '工程工作区不存在', 'WORKSPACE_NOT_FOUND');
      const workspaces = { ...current.workspaces };
      delete workspaces[key];
      return { workspaces };
    });
  } catch (error) {
    throw mapWorkspaceWriteError(filePath, error);
  }
  return { deleted: key };
}
