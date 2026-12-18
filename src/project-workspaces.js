import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const MAX_WORKSPACES = 40;
export const MAX_WORKSPACE_PANES = 12;
const PANE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const writeQueues = new Map();

function queueKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function serializeWrite(filePath, task) {
  const key = queueKey(filePath);
  const previous = writeQueues.get(key) || Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => {
      if (writeQueues.get(key) === settled) writeQueues.delete(key);
    },
    () => {
      if (writeQueues.get(key) === settled) writeQueues.delete(key);
    },
  );
  writeQueues.set(key, settled);
  return next;
}

async function renameWithRetry(tmp, filePath) {
  const delays = [25, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(tmp, filePath);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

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
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 12) return null;
  if (node.type === 'leaf' && typeof node.paneId === 'string' && PANE_ID_RE.test(node.paneId)) {
    return { type: 'leaf', paneId: node.paneId };
  }
  if (node.type === 'split' && (node.dir === 'row' || node.dir === 'column')) {
    const a = sanitizeLayoutNode(node.a, depth + 1);
    const b = sanitizeLayoutNode(node.b, depth + 1);
    if (!a || !b) return null;
    const ratio = Number(node.ratio);
    return {
      type: 'split',
      dir: node.dir,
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
  return {
    id,
    title: cleanString(raw.title, 120) || path.basename(cwd) || id,
    cwd,
    adapterId,
    shellProfileId: cleanString(raw.shellProfileId, 64) || 'default',
    initialCommand: cleanString(raw.initialCommand, 2000) || null,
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

export async function readProjectWorkspaces(filePath, { platform = process.platform } = {}) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    const map = parsed && typeof parsed === 'object' && parsed.workspaces && typeof parsed.workspaces === 'object'
      ? parsed.workspaces
      : {};
    const workspaces = {};
    for (const [key, item] of Object.entries(map)) {
      const clean = sanitizeWorkspace(item?.path, item, platform);
      if (!clean.key || clean.key !== key) continue;
      workspaces[key] = clean;
    }
    return workspaces;
  } catch {
    return {};
  }
}

async function writeProjectWorkspaces(filePath, workspaces) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, `${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`, 'utf8');
    await renameWithRetry(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function getProjectWorkspace(filePath, projectPath, options = {}) {
  const key = workspaceKey(projectPath, options.platform);
  if (!key) throw httpError(400, '工程路径不能为空', 'INVALID_PROJECT_PATH');
  const workspaces = await readProjectWorkspaces(filePath, options);
  return workspaces[key] || null;
}

export async function saveProjectWorkspace(filePath, projectPath, payload, options = {}) {
  const pathText = cleanString(projectPath, 1024);
  if (!pathText) throw httpError(400, '工程路径不能为空', 'INVALID_PROJECT_PATH');
  return serializeWrite(filePath, async () => {
    const workspaces = await readProjectWorkspaces(filePath, options);
    const workspace = sanitizeWorkspace(pathText, { ...(payload || {}), updatedAt: Date.now() }, options.platform);
    workspaces[workspace.key] = workspace;
    const entries = Object.entries(workspaces)
      .sort((a, b) => Number(b[1]?.updatedAt) - Number(a[1]?.updatedAt))
      .slice(0, MAX_WORKSPACES);
    await writeProjectWorkspaces(filePath, Object.fromEntries(entries));
    return workspace;
  });
}

export async function deleteProjectWorkspace(filePath, projectPath, options = {}) {
  const key = workspaceKey(projectPath, options.platform);
  if (!key) throw httpError(400, '工程路径不能为空', 'INVALID_PROJECT_PATH');
  return serializeWrite(filePath, async () => {
    const workspaces = await readProjectWorkspaces(filePath, options);
    if (!workspaces[key]) throw httpError(404, '工程工作区不存在', 'WORKSPACE_NOT_FOUND');
    delete workspaces[key];
    await writeProjectWorkspaces(filePath, workspaces);
    return { deleted: key };
  });
}
