import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { serializeFileMutation, writeFileAtomic } from './file-store.js';

const MAX_TEMPLATE_PANES = 6;
const STORAGE_MAX_PANES = 32;
const MAX_TEMPLATE_DEPTH = 8;
const MAX_TEMPLATES = 50;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function clampRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0.12, Math.min(0.88, n));
}

/**
 * Validate and sanitize a saved layout tree. Leaves carry
 * { type:'leaf', adapterId, cwd, title }; splits carry { type:'split', dir, ratio, a, b }.
 */
export function normalizeTemplateLayout(
  node,
  { allowedAdapters = null, allowedShellProfiles = null, maxPanes = MAX_TEMPLATE_PANES, depth = 0, state = { leaves: 0 } } = {},
) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw httpError(400, '模板布局不合法', 'INVALID_TEMPLATE');
  }
  const paneLimit = Math.max(1, Math.min(32, Math.floor(Number(maxPanes) || MAX_TEMPLATE_PANES)));
  const depthLimit = Math.max(MAX_TEMPLATE_DEPTH, paneLimit);
  if (depth > depthLimit) {
    throw httpError(400, `模板分屏层级过深（最多 ${depthLimit} 层），请合并部分分屏后再保存`, 'INVALID_TEMPLATE');
  }
  if (node.type === 'leaf') {
    state.leaves += 1;
    if (state.leaves > paneLimit) {
      throw httpError(400, `模板最多包含 ${paneLimit} 个窗格`, 'INVALID_TEMPLATE');
    }
    const adapterId = String(node.adapterId || 'shell').trim() || 'shell';
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(adapterId)) {
      throw httpError(400, '模板中的智能体标识不合法', 'INVALID_TEMPLATE');
    }
    if (allowedAdapters && !allowedAdapters.has(adapterId)) {
      throw httpError(400, `模板包含未知智能体：${adapterId}`, 'INVALID_TEMPLATE');
    }
    const cwd = typeof node.cwd === 'string' ? node.cwd.trim().slice(0, 1024) : '';
    const title = typeof node.title === 'string' ? node.title.trim().slice(0, 120) : '';
    let shellProfileId = '';
    if (typeof node.shellProfileId === 'string' && node.shellProfileId.trim()) {
      shellProfileId = node.shellProfileId.trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(shellProfileId)) {
        throw httpError(400, '模板中的 Shell 类型标识不合法', 'INVALID_TEMPLATE');
      }
      if (allowedShellProfiles && !allowedShellProfiles.has(shellProfileId)) {
        throw httpError(400, `模板包含未知的 Shell 类型：${shellProfileId}`, 'INVALID_TEMPLATE');
      }
    }
    const initialCommand =
      adapterId === 'shell' && typeof node.initialCommand === 'string'
        ? node.initialCommand.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 2000)
        : '';
    const leaf = { type: 'leaf', adapterId, cwd, title };
    if (shellProfileId) leaf.shellProfileId = shellProfileId;
    if (initialCommand) leaf.initialCommand = initialCommand;
    return leaf;
  }
  if (node.type === 'split') {
    if (node.dir !== 'row' && node.dir !== 'col') {
      throw httpError(400, '模板分屏方向不合法', 'INVALID_TEMPLATE');
    }
    return {
      type: 'split',
      dir: node.dir,
      ratio: clampRatio(node.ratio),
      a: normalizeTemplateLayout(node.a, { allowedAdapters, allowedShellProfiles, maxPanes: paneLimit, depth: depth + 1, state }),
      b: normalizeTemplateLayout(node.b, { allowedAdapters, allowedShellProfiles, maxPanes: paneLimit, depth: depth + 1, state }),
    };
  }
  throw httpError(400, '模板布局节点类型不合法', 'INVALID_TEMPLATE');
}

function normalizeTemplateName(name) {
  const value = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!value) throw httpError(400, '模板名称不能为空', 'INVALID_TEMPLATE');
  if (value.length > 60) throw httpError(400, '模板名称最多 60 个字符', 'INVALID_TEMPLATE');
  if (/[\x00-\x1f\x7f]/.test(value)) throw httpError(400, '模板名称包含非法字符', 'INVALID_TEMPLATE');
  return value;
}

function sanitizeStoredTemplate(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) return null;
  let layout;
  try {
    layout = normalizeTemplateLayout(raw.layout, { maxPanes: options.maxPanes });
  } catch {
    return null;
  }
  return {
    id: raw.id,
    name: raw.name.slice(0, 60),
    layout,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

/**
 * `strict` is for read-modify-write paths: only a missing file counts as
 * empty, so a locked or corrupt file is never overwritten.
 */
export async function readTemplateStore(filePath, options = {}) {
  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || !options.strict) return { templates: [] };
    throw httpError(503, `无法读取模板文件，已停止写入以免覆盖：${err?.message || err}`, 'TEMPLATES_UNREADABLE');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (!options.strict) return { templates: [] };
    throw httpError(500, `模板文件已损坏，请修复或移走后重试：${filePath}`, 'TEMPLATES_CORRUPT');
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.templates) ? parsed.templates : [];
  const templates = list.map((item) => sanitizeStoredTemplate(item, options)).filter(Boolean);
  templates.sort((a, b) => b.updatedAt - a.updatedAt);
  return { templates };
}

// Writes keep templates saved under a larger pane limit; only listing filters by the current limit.
const STORAGE_READ_OPTIONS = { maxPanes: STORAGE_MAX_PANES, strict: true };

async function writeTemplateStore(filePath, templates) {
  const sorted = templates.slice().sort((a, b) => b.updatedAt - a.updatedAt);
  const payload = `${JSON.stringify({ version: 1, templates: sorted }, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

export async function listTemplates(filePath, options = {}) {
  const store = await readTemplateStore(filePath, options);
  return store.templates;
}

export function saveTemplate(filePath, { name, layout } = {}, options = {}) {
  return serializeFileMutation(filePath, () => saveTemplateUnlocked(filePath, { name, layout }, options));
}

async function saveTemplateUnlocked(
  filePath,
  { name, layout } = {},
  {
    allowedAdapters = null,
    allowedShellProfiles = null,
    maxPanes = MAX_TEMPLATE_PANES,
    now = Date.now(),
    idFactory = () => crypto.randomUUID(),
  } = {},
) {
  const cleanName = normalizeTemplateName(name);
  const cleanLayout = normalizeTemplateLayout(layout, { allowedAdapters, allowedShellProfiles, maxPanes });
  const store = await readTemplateStore(filePath, STORAGE_READ_OPTIONS);
  const existingIndex = store.templates.findIndex((item) => item.name === cleanName);
  let saved;
  if (existingIndex >= 0) {
    saved = { ...store.templates[existingIndex], layout: cleanLayout, updatedAt: now };
    store.templates[existingIndex] = saved;
  } else {
    saved = { id: idFactory(), name: cleanName, layout: cleanLayout, createdAt: now, updatedAt: now };
    store.templates.push(saved);
  }
  store.templates.sort((a, b) => b.updatedAt - a.updatedAt);
  if (store.templates.length > MAX_TEMPLATES) store.templates = store.templates.slice(0, MAX_TEMPLATES);
  await writeTemplateStore(filePath, store.templates);
  return saved;
}

export function deleteTemplate(filePath, id, options = {}) {
  return serializeFileMutation(filePath, async () => {
    const store = await readTemplateStore(filePath, STORAGE_READ_OPTIONS);
    const index = store.templates.findIndex((item) => item.id === id);
    if (index < 0) return false;
    store.templates.splice(index, 1);
    await writeTemplateStore(filePath, store.templates);
    return true;
  });
}

/**
 * Bulk import validated templates from a config backup. Merge keeps existing
 * templates and replaces entries sharing the same id or name.
 */
export function importTemplates(filePath, incoming, { mode = 'merge', now = Date.now() } = {}) {
  return serializeFileMutation(filePath, async () => {
    const existing = mode === 'replace' ? [] : (await readTemplateStore(filePath, STORAGE_READ_OPTIONS)).templates;
    const prepared = [];
    for (const item of Array.isArray(incoming) ? incoming : []) {
      if (!item || typeof item !== 'object') continue;
      let name;
      let layout;
      try {
        name = normalizeTemplateName(item.name);
        layout = normalizeTemplateLayout(item.layout, { maxPanes: STORAGE_MAX_PANES });
      } catch {
        continue;
      }
      const id = typeof item.id === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(item.id) ? item.id : crypto.randomUUID();
      const createdAt = Number.isFinite(Number(item.createdAt)) && Number(item.createdAt) > 0 ? Number(item.createdAt) : now;
      const updatedAt = Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0 ? Number(item.updatedAt) : createdAt;
      prepared.push({ id, name, layout, createdAt, updatedAt });
    }
    const merged = existing.filter(
      (old) => !prepared.some((item) => item.id === old.id || item.name === old.name),
    );
    let updated = 0;
    let added = 0;
    for (const item of prepared) {
      if (existing.some((old) => old.id === item.id || old.name === item.name)) updated += 1;
      else added += 1;
      merged.unshift(item);
    }
    const capped = merged.slice(0, MAX_TEMPLATES);
    await writeTemplateStore(filePath, capped);
    return { templates: capped, added, updated, total: capped.length, dropped: Math.max(0, merged.length - MAX_TEMPLATES) };
  });
}
