import crypto from 'node:crypto';
import { createJsonStore } from './store/json-store.js';

const MAX_TEMPLATE_PANES = 6;
const STORAGE_MAX_PANES = 32;
const MAX_TEMPLATE_DEPTH = 8;
const MAX_TEMPLATES = 50;
const NO_TEMPLATE_MATCH = Symbol('no-template-match');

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

// Writes keep templates saved under a larger pane limit; only listing filters by the current limit.
function templateStore(filePath, maxPanes = MAX_TEMPLATE_PANES) {
  return createJsonStore({
    file: filePath,
    version: 1,
    defaults: () => ({ templates: [] }),
    // Reads are tolerant: a corrupt file is left untouched (never quarantined)
    // so a later strict read-modify-write cannot silently replace it.
    quarantine: false,
    validate: (value) => {
      // A valid JSON object with the wrong top-level field must not be
      // normalised into an empty list and then overwritten by the next write.
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.templates)) {
        throw Object.assign(new Error('模板文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return {
        version: Number.isInteger(value.version) ? value.version : 1,
        templates: value.templates
          .map((item) => sanitizeStoredTemplate(item, { maxPanes }))
          .filter(Boolean)
          .sort((a, b) => b.updatedAt - a.updatedAt),
      };
    },
  });
}

function corruptError(filePath) {
  return httpError(500, `模板文件已损坏，请修复或移走后重试：${filePath}`, 'TEMPLATES_CORRUPT');
}

function mapReadError(filePath, error) {
  if (error?.code === 'STORE_CORRUPT') return corruptError(filePath);
  return httpError(503, `无法读取模板文件，已停止写入以免覆盖：${error?.message || error}`, 'TEMPLATES_UNREADABLE');
}

function mapWriteError(filePath, error) {
  if (error?.code === 'TEMPLATES_CORRUPT' || error?.code === 'TEMPLATES_UNREADABLE') return error;
  if (error?.code === 'STORE_CORRUPT') return corruptError(filePath);
  if (typeof error?.code === 'string' && error.code.startsWith('STORE_')) {
    return httpError(503, `无法写入模板文件，已保留原文件：${error?.message || error}`, 'TEMPLATES_UNREADABLE');
  }
  if (Number.isInteger(error?.status) && error.status < 500) return error;
  return httpError(503, `无法写入模板文件，已保留原文件：${error?.message || error}`, 'TEMPLATES_UNREADABLE');
}

/**
 * `strict` is for read-modify-write paths: only a missing file counts as
 * empty, so a locked or corrupt file is never overwritten.
 */
export async function readTemplateStore(filePath, options = {}) {
  const { maxPanes = MAX_TEMPLATE_PANES, strict = false } = options;
  try {
    return { templates: (await templateStore(filePath, maxPanes).read()).templates };
  } catch (error) {
    if (!strict) return { templates: [] };
    throw mapReadError(filePath, error);
  }
}

export async function listTemplates(filePath, options = {}) {
  const store = await readTemplateStore(filePath, options);
  return store.templates;
}

export function saveTemplate(filePath, { name, layout } = {}, options = {}) {
  return saveTemplateUnlocked(filePath, { name, layout }, options).catch((error) => {
    throw mapWriteError(filePath, error);
  });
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
  let saved = null;
  await templateStore(filePath, STORAGE_MAX_PANES).update((current) => {
    const templates = current.templates;
    const existingIndex = templates.findIndex((item) => item.name === cleanName);
    if (existingIndex >= 0) {
      saved = { ...templates[existingIndex], layout: cleanLayout, updatedAt: now };
      templates[existingIndex] = saved;
    } else {
      saved = { id: idFactory(), name: cleanName, layout: cleanLayout, createdAt: now, updatedAt: now };
      templates.push(saved);
    }
    templates.sort((a, b) => b.updatedAt - a.updatedAt);
    return { templates: templates.slice(0, MAX_TEMPLATES) };
  });
  return saved;
}

export function deleteTemplate(filePath, id, options = {}) {
  let removed = false;
  return templateStore(filePath, STORAGE_MAX_PANES)
    .update((current) => {
      const index = current.templates.findIndex((item) => item.id === id);
      // A no-op delete must not create or rewrite the file.
      if (index < 0) throw NO_TEMPLATE_MATCH;
      const templates = current.templates.slice();
      templates.splice(index, 1);
      removed = true;
      return { templates };
    })
    .then(
      () => removed,
      (error) => {
        if (error === NO_TEMPLATE_MATCH) return false;
        throw mapWriteError(filePath, error);
      },
    );
}

/**
 * Bulk import validated templates from a config backup. Merge keeps existing
 * templates and replaces entries sharing the same id or name.
 */
export function importTemplates(filePath, incoming, { mode = 'merge', now = Date.now(), onPersisted } = {}) {
  let result = null;
  return templateStore(filePath, STORAGE_MAX_PANES)
    .update((current) => {
      const existing = mode === 'replace' ? [] : current.templates;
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
      result = { templates: capped, added, updated, total: capped.length, dropped: Math.max(0, merged.length - MAX_TEMPLATES) };
      return { templates: capped };
    })
    .then(
      (written) => {
        onPersisted?.(written);
        return result;
      },
      (error) => {
        throw mapWriteError(filePath, error);
      },
    );
}
