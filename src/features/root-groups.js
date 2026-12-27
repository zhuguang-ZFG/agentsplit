import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createJsonStore } from '../store/json-store.js';
import { createProtocolError } from '../protocol.js';
import { searchProjectFiles } from '../project-files.js';

const MAX_GROUPS = 40;
const MAX_ROOTS = 20;
const storeQueues = new Map();

function groupStore(configDir) {
  return createJsonStore({
    file: path.join(configDir, 'root-groups.json'),
    version: 1,
    defaults: () => ({ groups: [] }),
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.groups)) {
        throw Object.assign(new Error('多根工作区文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return { groups: data.groups.filter((item) => item && typeof item.id === 'string' && Array.isArray(item.roots)).slice(0, MAX_GROUPS) };
    },
  });
}

function canonical(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function normalizeRoots(raw) {
  if (!Array.isArray(raw)) throw createProtocolError('INVALID_ARGUMENTS', 'roots 必须是路径数组', 400);
  const seen = new Set();
  const roots = [];
  for (const item of raw.slice(0, MAX_ROOTS * 2)) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const candidate = path.resolve(item.trim());
    if (candidate.includes('\0')) throw createProtocolError('INVALID_ARGUMENTS', '路径包含非法字符', 400);
    let real;
    try {
      real = await fs.realpath(candidate);
      const stat = await fs.stat(real);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch {
      throw createProtocolError('INVALID_ARGUMENTS', `根目录不存在或不是目录：${candidate}`, 400);
    }
    const key = canonical(real);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(real);
    if (roots.length >= MAX_ROOTS) break;
  }
  if (!roots.length) throw createProtocolError('INVALID_ARGUMENTS', '至少添加一个有效根目录', 400);
  return roots;
}

function normalizeName(value) {
  const name = String(value ?? '').trim().slice(0, 80);
  if (!name) throw createProtocolError('INVALID_ARGUMENTS', '多根工作区名称不能为空', 400);
  return name;
}

async function listGroups(configDir) {
  const data = await groupStore(configDir).read();
  return data.groups || [];
}

async function mutateGroup(configDir, fn) {
  const store = groupStore(configDir);
  const file = store.file;
  const prev = storeQueues.get(file) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => store.update(fn));
  storeQueues.set(file, next.catch(() => {}));
  return next.finally(() => { if (storeQueues.get(file) === next) storeQueues.delete(file); });
}

export const routes = [
  {
    method: 'GET', path: '/api/root-groups',
    handler: async ({ configDir }) => ({ groups: await listGroups(configDir) }),
  },
  {
    method: 'POST', path: '/api/root-groups',
    handler: async ({ configDir, body }) => {
      const name = normalizeName(body?.name);
      const roots = await normalizeRoots(body?.roots);
      let created;
      await mutateGroup(configDir, (data) => {
        if ((data.groups || []).some((item) => item.name.toLowerCase() === name.toLowerCase())) {
          throw createProtocolError('GROUP_EXISTS', `已存在同名多根工作区：${name}`, 409);
        }
        created = { id: `rg_${crypto.randomBytes(6).toString('hex')}`, name, roots, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        data.groups = [...(data.groups || []), created].slice(-MAX_GROUPS);
      });
      return { status: 201, data: { group: created } };
    },
  },
  {
    method: 'PATCH', path: '/api/root-groups/:id',
    handler: async ({ configDir, params, body }) => {
      let updated;
      const nextName = body?.name !== undefined ? normalizeName(body.name) : null;
      const nextRoots = body?.roots !== undefined ? await normalizeRoots(body.roots) : null;
      await mutateGroup(configDir, (data) => {
        const index = (data.groups || []).findIndex((item) => item.id === params.id);
        if (index === -1) throw createProtocolError('GROUP_NOT_FOUND', `多根工作区不存在：${params.id}`, 404);
        const current = data.groups[index];
        const name = nextName || current.name;
        if ((data.groups || []).some((item, i) => i !== index && item.name.toLowerCase() === name.toLowerCase())) {
          throw createProtocolError('GROUP_EXISTS', `已存在同名多根工作区：${name}`, 409);
        }
        updated = { ...current, name, roots: nextRoots || current.roots, updatedAt: new Date().toISOString() };
        data.groups[index] = updated;
      });
      return { group: updated };
    },
  },
  {
    method: 'DELETE', path: '/api/root-groups/:id',
    handler: async ({ configDir, params }) => {
      let removed = null;
      await mutateGroup(configDir, (data) => {
        const index = (data.groups || []).findIndex((item) => item.id === params.id);
        if (index === -1) throw createProtocolError('GROUP_NOT_FOUND', `多根工作区不存在：${params.id}`, 404);
        removed = data.groups[index];
        data.groups.splice(index, 1);
      });
      return { ok: true, group: removed };
    },
  },
  {
    method: 'GET', path: '/api/root-groups/:id/search',
    handler: async ({ configDir, params, query, env }) => {
      const groups = await listGroups(configDir);
      const group = groups.find((item) => item.id === params.id);
      if (!group) throw createProtocolError('GROUP_NOT_FOUND', `多根工作区不存在：${params.id}`, 404);
      const q = String(query.get('q') || '').trim();
      if (!q) throw createProtocolError('INVALID_ARGUMENTS', '搜索关键词不能为空', 400);
      const perRoot = Math.max(5, Math.min(50, Number(query.get('limit')) || 30));
      const roots = [];
      const results = [];
      for (const root of group.roots) {
        try {
          const data = await searchProjectFiles(root, q, {
            limit: perRoot, env,
            caseSensitive: query.get('case') === '1', regex: query.get('regex') === '1',
            include: query.get('include') || '', exclude: query.get('exclude') || '', type: query.get('type') || '',
          });
          roots.push({ path: root, ok: true, count: data.results?.length || 0, truncated: data.truncated === true });
          for (const item of data.results || []) results.push({ ...item, root });
        } catch (error) {
          roots.push({ path: root, ok: false, count: 0, error: error?.message || String(error) });
        }
      }
      return { groupId: group.id, query: q, roots, results: results.slice(0, perRoot * Math.min(group.roots.length, 8)) };
    },
  },
];

export function start() {
  return () => {};
}
