import crypto from 'node:crypto';
import { createJsonStore } from './store/json-store.js';

export const MAX_SNIPPETS = 200;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n/g, '\n').replace(/\x00/g, '').trim().slice(0, max);
}

export function normalizeSnippet(raw, existing = null) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const requestedId = typeof input.id === 'string' ? input.id.trim() : '';
  if (requestedId && !ID_RE.test(requestedId)) {
    throw httpError(400, '片段 ID 不合法', 'INVALID_SNIPPET_ID');
  }
  const id = requestedId || existing?.id || `sn_${crypto.randomBytes(6).toString('hex')}`;
  const title = cleanText(input.title ?? existing?.title, 80);
  const command = cleanText(input.command ?? existing?.command, 4000);
  const description = cleanText(input.description ?? existing?.description, 300);
  if (!title) throw httpError(400, '片段标题不能为空', 'INVALID_SNIPPET_TITLE');
  if (!command) throw httpError(400, '片段命令不能为空', 'INVALID_SNIPPET_COMMAND');
  const now = Date.now();
  const createdAt = Number(existing?.createdAt ?? input.createdAt) || now;
  const updatedAt = existing ? now : Number(input.updatedAt) || createdAt;
  return {
    id,
    title,
    command,
    description,
    createdAt,
    updatedAt,
  };
}

export function normalizeSnippets(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.snippets) ? raw.snippets : [];
  const result = [];
  const seen = new Set();
  for (const item of list.slice(0, MAX_SNIPPETS)) {
    try {
      const snippet = normalizeSnippet(item);
      if (seen.has(snippet.id)) continue;
      seen.add(snippet.id);
      result.push(snippet);
    } catch {
      // Ignore malformed persisted entries.
    }
  }
  return result;
}

function snippetsStore(filePath) {
  return createJsonStore({
    file: filePath,
    version: 1,
    defaults: () => ({ snippets: [] }),
    // Reads are tolerant: a corrupt file is left untouched (never quarantined)
    // so a later strict read-modify-write cannot silently replace it.
    quarantine: false,
    validate: (value) => {
      // A valid JSON object with the wrong top-level field must not be
      // normalised into an empty list and then overwritten by the next write.
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.snippets)) {
        throw Object.assign(new Error('命令片段文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return {
        version: Number.isInteger(value.version) ? value.version : 1,
        snippets: normalizeSnippets(value),
      };
    },
  });
}

function corruptError(filePath) {
  return httpError(500, `命令片段文件已损坏，请修复或移走后重试：${filePath}`, 'SNIPPETS_CORRUPT');
}

function mapReadError(filePath, error) {
  if (error?.code === 'STORE_CORRUPT') return corruptError(filePath);
  return httpError(503, `无法读取命令片段文件，已停止写入以免覆盖：${error?.message || error}`, 'SNIPPETS_UNREADABLE');
}

function mapWriteError(filePath, error) {
  if (error?.code === 'SNIPPETS_CORRUPT' || error?.code === 'SNIPPETS_UNREADABLE') return error;
  if (error?.code === 'STORE_CORRUPT') return corruptError(filePath);
  if (typeof error?.code === 'string' && error.code.startsWith('STORE_')) {
    return httpError(503, `无法写入命令片段文件，已保留原文件：${error?.message || error}`, 'SNIPPETS_UNREADABLE');
  }
  if (Number.isInteger(error?.status) && error.status < 500) return error;
  return httpError(503, `无法写入命令片段文件，已保留原文件：${error?.message || error}`, 'SNIPPETS_UNREADABLE');
}

/**
 * `strict` is for read-modify-write paths: only a missing file counts as
 * empty, so a locked or corrupt file is never overwritten with a partial list.
 */
export async function readSnippets(filePath, { strict = false } = {}) {
  try {
    return (await snippetsStore(filePath).read()).snippets;
  } catch (error) {
    if (!strict) return [];
    throw mapReadError(filePath, error);
  }
}

export function upsertSnippet(filePath, input) {
  let snippet = null;
  return snippetsStore(filePath)
    .update((current) => {
      const snippets = current.snippets;
      const inputId = typeof input?.id === 'string' ? input.id.trim() : '';
      const index = inputId ? snippets.findIndex((item) => item.id === inputId) : -1;
      if (inputId && !ID_RE.test(inputId)) throw httpError(400, '片段 ID 不合法', 'INVALID_SNIPPET_ID');
      snippet = normalizeSnippet(input, index >= 0 ? snippets[index] : null);
      if (index >= 0) {
        // Updating an existing snippet moves it to the front for predictable ordering.
        snippets.splice(index, 1);
        snippets.unshift(snippet);
      } else {
        if (snippets.length >= MAX_SNIPPETS) throw httpError(400, `命令片段最多保存 ${MAX_SNIPPETS} 条`, 'SNIPPET_LIMIT');
        snippets.unshift(snippet);
      }
      return { snippets };
    })
    .then(
      (written) => ({ snippet, snippets: written.snippets }),
      (error) => {
        throw mapWriteError(filePath, error);
      },
    );
}

export function deleteSnippet(filePath, id) {
  let cleanId = '';
  return snippetsStore(filePath)
    .update((current) => {
      cleanId = typeof id === 'string' ? id.trim() : '';
      if (!ID_RE.test(cleanId)) throw httpError(400, '片段 ID 不合法', 'INVALID_SNIPPET_ID');
      const next = current.snippets.filter((item) => item.id !== cleanId);
      if (next.length === current.snippets.length) throw httpError(404, '命令片段不存在', 'SNIPPET_NOT_FOUND');
      return { snippets: next };
    })
    .then(
      (written) => ({ deleted: cleanId, snippets: written.snippets }),
      (error) => {
        throw mapWriteError(filePath, error);
      },
    );
}

/**
 * Bulk import snippets for config backups. `mode: 'replace'` overwrites the
 * whole store; `merge` (default) keeps existing snippets and lets imported
 * entries with the same id win.
 */
export function importSnippets(filePath, incoming, { mode = 'merge', onPersisted } = {}) {
  let counts = null;
  return snippetsStore(filePath)
    .update((current) => {
      const existing = mode === 'replace' ? [] : current.snippets;
      const normalized = normalizeSnippets(incoming);
      const existingById = new Map(existing.map((item) => [item.id, item]));
      let added = 0;
      let updated = 0;
      for (const snippet of normalized) {
        if (existingById.has(snippet.id)) updated += 1;
        else added += 1;
        existingById.set(snippet.id, snippet);
      }
      const merged = [...normalized, ...existing.filter((item) => !normalized.some((s) => s.id === item.id))];
      const capped = merged.slice(0, MAX_SNIPPETS);
      counts = { added, updated, dropped: Math.max(0, merged.length - capped.length) };
      return { snippets: capped };
    })
    .then(
      (written) => {
        onPersisted?.(written);
        return {
          snippets: written.snippets,
          added: counts.added,
          updated: counts.updated,
          total: written.snippets.length,
          dropped: counts.dropped,
        };
      },
      (error) => {
        throw mapWriteError(filePath, error);
      },
    );
}
