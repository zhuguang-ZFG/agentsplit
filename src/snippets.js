import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { serializeFileMutation, writeFileAtomic } from './file-store.js';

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

/**
 * `strict` is for read-modify-write paths: only a missing file counts as
 * empty, so a locked or corrupt file is never overwritten with a partial list.
 */
export async function readSnippets(filePath, { strict = false } = {}) {
  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || !strict) return [];
    throw httpError(503, `无法读取命令片段文件，已停止写入以免覆盖：${err?.message || err}`, 'SNIPPETS_UNREADABLE');
  }
  try {
    return normalizeSnippets(JSON.parse(text));
  } catch {
    if (!strict) return [];
    throw httpError(500, `命令片段文件已损坏，请修复或移走后重试：${filePath}`, 'SNIPPETS_CORRUPT');
  }
}

async function writeSnippets(filePath, snippets) {
  await writeFileAtomic(filePath, `${JSON.stringify({ version: 1, snippets }, null, 2)}\n`);
}

export function upsertSnippet(filePath, input) {
  return serializeFileMutation(filePath, () => upsertSnippetUnlocked(filePath, input));
}

async function upsertSnippetUnlocked(filePath, input) {
  const snippets = await readSnippets(filePath, { strict: true });
  const inputId = typeof input?.id === 'string' ? input.id.trim() : '';
  const index = inputId ? snippets.findIndex((item) => item.id === inputId) : -1;
  if (inputId && !ID_RE.test(inputId)) throw httpError(400, '片段 ID 不合法', 'INVALID_SNIPPET_ID');
  const existing = index >= 0 ? snippets[index] : null;
  const snippet = normalizeSnippet(input, existing);
  if (index >= 0) snippets[index] = snippet;
  else {
    if (snippets.length >= MAX_SNIPPETS) throw httpError(400, `命令片段最多保存 ${MAX_SNIPPETS} 条`, 'SNIPPET_LIMIT');
    snippets.unshift(snippet);
  }
  // Updating an existing snippet moves it to the front for predictable ordering.
  if (index >= 0) {
    snippets.splice(index, 1);
    snippets.unshift(snippet);
  }
  await writeSnippets(filePath, snippets);
  return { snippet, snippets };
}

export function deleteSnippet(filePath, id) {
  return serializeFileMutation(filePath, async () => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!ID_RE.test(cleanId)) throw httpError(400, '片段 ID 不合法', 'INVALID_SNIPPET_ID');
    const snippets = await readSnippets(filePath, { strict: true });
    const next = snippets.filter((item) => item.id !== cleanId);
    if (next.length === snippets.length) throw httpError(404, '命令片段不存在', 'SNIPPET_NOT_FOUND');
    await writeSnippets(filePath, next);
    return { deleted: cleanId, snippets: next };
  });
}

/**
 * Bulk import snippets for config backups. `mode: 'replace'` overwrites the
 * whole store; `merge` (default) keeps existing snippets and lets imported
 * entries with the same id win.
 */
export function importSnippets(filePath, incoming, { mode = 'merge' } = {}) {
  return serializeFileMutation(filePath, async () => {
    const existing = mode === 'replace' ? [] : await readSnippets(filePath, { strict: true });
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
    await writeSnippets(filePath, capped);
    return { snippets: capped, added, updated, total: capped.length, dropped: Math.max(0, merged.length - capped.length) };
  });
}
