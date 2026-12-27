import fs from 'node:fs/promises';
import path from 'node:path';
import { createProtocolError } from '../protocol.js';

// Read-only personal Markdown knowledge base. Files are supplied by the user
// under <configDir>/knowledge (or AGENTSPLIT_KNOWLEDGE_DIR). No write/delete
// helper is exported: agents and the UI can only list, search and read.

export const KNOWLEDGE_DIR_NAME = 'knowledge';
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);
const SKIP_DIRECTORIES = new Set(['node_modules']);
const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_DOC_CHARS = 60000;
const MAX_QUERY_CHARS = 300;
const MAX_FILTER_CHARS = 80;

export function resolveKnowledgeDir({ configDir, env = process.env, knowledgeDir } = {}) {
  const explicit = typeof knowledgeDir === 'string' ? knowledgeDir.trim() : '';
  if (explicit) return path.resolve(explicit);
  const fromEnv = typeof env?.AGENTSPLIT_KNOWLEDGE_DIR === 'string' ? env.AGENTSPLIT_KNOWLEDGE_DIR.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  const base = typeof configDir === 'string' && configDir.trim() ? path.resolve(configDir) : process.cwd();
  return path.join(base, KNOWLEDGE_DIR_NAME);
}

function cleanScalar(value) {
  let text = String(value ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text.replace(/\s+/g, ' ');
}

function parseFrontmatter(source) {
  const lines = String(source || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return { meta: {}, body: lines.join('\n') };
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return { meta: {}, body: lines.join('\n') };
  const meta = Object.create(null);
  let listKey = '';
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && listKey) {
      if (!Array.isArray(meta[listKey])) meta[listKey] = [];
      meta[listKey].push(cleanScalar(listItem[1]));
      continue;
    }
    listKey = '';
    const matched = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!matched) continue;
    const key = matched[1].toLowerCase();
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const value = matched[2].trim();
    if (!value) {
      meta[key] = [];
      listKey = key;
      continue;
    }
    if (value.startsWith('[') && value.endsWith(']')) {
      meta[key] = value.slice(1, -1).split(',').map(cleanScalar).filter(Boolean);
    } else {
      meta[key] = cleanScalar(value);
    }
  }
  return { meta, body: lines.slice(end + 1).join('\n').replace(/^\n+/, '') };
}

function normalizeTags(meta) {
  const raw = Array.isArray(meta.tags)
    ? meta.tags
    : typeof meta.tags === 'string'
      ? meta.tags.replace(/^\[|\]$/g, '').split(/[,\n]/)
      : [];
  const extra = Array.isArray(meta.keywords) ? meta.keywords : [];
  const seen = new Set();
  const tags = [];
  for (const value of [...raw, ...extra]) {
    const tag = cleanScalar(value).replace(/^#+/, '').slice(0, 80);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 20) break;
  }
  return tags;
}

function deriveTitle(meta, body, relPath) {
  const explicit = cleanScalar(meta.title);
  if (explicit) return explicit.slice(0, 200);
  const heading = /^#\s+(.+)$/m.exec(body);
  if (heading) return cleanScalar(heading[1].replace(/[*_`~]/g, '')).slice(0, 200);
  return path.posix.basename(relPath).replace(/\.(md|markdown)$/i, '').slice(0, 200) || relPath;
}

function deriveSummary(meta, body) {
  const explicit = cleanScalar(meta.summary || meta.description);
  if (explicit) return explicit.slice(0, 260);
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith('#') || line.startsWith('```')) continue;
    const text = cleanScalar(line.replace(/^[-*+]\s+/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'));
    if (text) return text.slice(0, 260);
  }
  return '';
}

function parseMarkdownDocument(raw, relPath, mtimeMs, size) {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const { meta, body } = parseFrontmatter(raw);
  const title = deriveTitle(meta, body, relPath);
  const tags = normalizeTags(meta);
  const scope = cleanScalar(meta.scope).slice(0, 80) || 'personal';
  const updatedMeta = cleanScalar(meta.updatedat || meta.updated || meta.date);
  const updatedAt = updatedMeta || new Date(mtimeMs).toISOString();
  const summary = deriveSummary(meta, body);
  const content = body.replace(/\s+$/, '');
  return {
    path: relPath,
    title,
    tags,
    scope,
    summary,
    updatedAt,
    mtimeMs,
    size,
    content,
  };
}

function markdownExtension(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MARKDOWN_EXTENSIONS.has(ext);
}

async function collectMarkdownFiles(root, { maxFiles = DEFAULT_MAX_FILES, maxDepth = DEFAULT_MAX_DEPTH, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  let stat;
  try {
    stat = await fs.stat(root);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { exists: false, files: [], truncated: false, skipped: 0 };
    throw error;
  }
  if (!stat.isDirectory()) return { exists: false, files: [], truncated: false, skipped: 0 };
  const files = [];
  let truncated = false;
  let skipped = 0;
  let totalBytes = 0;

  const walk = async (dir, depth) => {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      skipped += 1;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      if (!entry.name || entry.name.startsWith('.') || entry.isSymbolicLink()) {
        if (entry.isSymbolicLink()) skipped += 1;
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !markdownExtension(entry.name)) continue;
      let fileStat;
      try {
        fileStat = await fs.stat(fullPath);
      } catch {
        skipped += 1;
        continue;
      }
      if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) {
        skipped += 1;
        continue;
      }
      if (totalBytes + fileStat.size > maxTotalBytes) {
        truncated = true;
        skipped += 1;
        continue;
      }
      totalBytes += fileStat.size;
      files.push({
        fullPath,
        relPath: path.relative(root, fullPath).split(path.sep).join('/'),
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      });
    }
  };

  await walk(root, 0);
  return { exists: true, files, truncated, skipped };
}

function safeRelPath(value) {
  const raw = String(value || '').trim().replace(/\\/g, '/');
  if (!raw || raw.length > 500 || raw.includes('\0')) return '';
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return '';
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) return '';
  if (!markdownExtension(normalized)) return '';
  return normalized;
}

function tokenizeQuery(query) {
  const lower = String(query || '').trim().toLowerCase().slice(0, MAX_QUERY_CHARS);
  const terms = [...new Set(lower.split(/\s+/).filter(Boolean))].slice(0, 12);
  return { lower, terms };
}

function countOccurrences(haystack, needle, cap = 12) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (count < cap) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

function scoreDocument(doc, terms, lowerQuery) {
  if (!terms.length) return 1;
  const title = doc.title.toLowerCase();
  const tags = doc.tags.join(' ').toLowerCase();
  const docPath = doc.path.toLowerCase();
  const content = doc.content.toLowerCase();
  for (const term of terms) {
    if (!title.includes(term) && !tags.includes(term) && !docPath.includes(term) && !content.includes(term)) return 0;
  }
  let score = 0;
  if (lowerQuery && title.includes(lowerQuery)) score += 24;
  if (lowerQuery && tags.includes(lowerQuery)) score += 18;
  if (lowerQuery && content.includes(lowerQuery)) score += 8;
  for (const term of terms) {
    score += countOccurrences(title, term) * 9;
    score += countOccurrences(tags, term) * 7;
    score += countOccurrences(docPath, term) * 3;
    score += countOccurrences(content, term) * 1.5;
  }
  if (terms.length > 1) score += terms.length * 1.25;
  return Math.round(score * 100) / 100;
}

function buildSnippet(content, terms, maxChars = 260) {
  const flat = String(content || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (!terms.length) return flat.slice(0, maxChars) + (flat.length > maxChars ? '…' : '');
  const lower = flat.toLowerCase();
  let index = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (index < 0 || found < index)) index = found;
  }
  if (index < 0) return flat.slice(0, maxChars) + (flat.length > maxChars ? '…' : '');
  let start = Math.max(0, index - Math.floor(maxChars * 0.38));
  if (start + maxChars > flat.length) start = Math.max(0, flat.length - maxChars);
  const end = Math.min(flat.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function clampLimit(value, fallback = 20, max = 200) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(numeric)));
}

function publicDocument(doc, snippet, score) {
  return {
    path: doc.path,
    title: doc.title,
    tags: doc.tags,
    scope: doc.scope,
    summary: doc.summary,
    updatedAt: doc.updatedAt,
    size: doc.size,
    snippet: snippet || doc.summary,
    ...(score !== undefined ? { score } : {}),
  };
}

export async function searchKnowledge({
  configDir,
  env = process.env,
  knowledgeDir,
  query = '',
  tag = '',
  scope = '',
  limit = 20,
  maxFiles = DEFAULT_MAX_FILES,
  maxDepth = DEFAULT_MAX_DEPTH,
} = {}) {
  const root = resolveKnowledgeDir({ configDir, env, knowledgeDir });
  const rawQuery = String(query || '').trim();
  if (rawQuery.length > MAX_QUERY_CHARS) {
    throw createProtocolError('INVALID_ARGUMENTS', `搜索关键词过长（最多 ${MAX_QUERY_CHARS} 字符）`);
  }
  const tagFilter = String(tag || '').trim().replace(/^#+/, '').toLowerCase().slice(0, MAX_FILTER_CHARS);
  const scopeFilter = String(scope || '').trim().toLowerCase().slice(0, MAX_FILTER_CHARS);
  const take = clampLimit(limit, 20, 200);
  const { lower, terms } = tokenizeQuery(rawQuery);
  const scan = await collectMarkdownFiles(root, { maxFiles, maxDepth });
  if (!scan.exists) {
    return {
      knowledgeDir: root,
      exists: false,
      total: 0,
      matched: 0,
      returned: 0,
      truncated: false,
      skipped: scan.skipped,
      documents: [],
    };
  }

  const allDocs = [];
  for (const file of scan.files) {
    let raw;
    try {
      raw = await fs.readFile(file.fullPath, 'utf8');
    } catch {
      continue;
    }
    const doc = parseMarkdownDocument(raw, file.relPath, file.mtimeMs, file.size);
    if (doc) allDocs.push(doc);
  }

  const scopedDocs = allDocs.filter((doc) => {
    if (scopeFilter && doc.scope.toLowerCase() !== scopeFilter) return false;
    if (tagFilter && !doc.tags.some((item) => item.toLowerCase() === tagFilter)) return false;
    return true;
  });

  const ranked = [];
  for (const doc of scopedDocs) {
    const score = scoreDocument(doc, terms, lower);
    if (terms.length && score <= 0) continue;
    ranked.push({ doc, score, snippet: buildSnippet(doc.content, terms) });
  }
  ranked.sort((a, b) => {
    if (terms.length && b.score !== a.score) return b.score - a.score;
    if (b.doc.mtimeMs !== a.doc.mtimeMs) return b.doc.mtimeMs - a.doc.mtimeMs;
    return a.doc.path.localeCompare(b.doc.path);
  });
  const selected = ranked.slice(0, take);
  return {
    knowledgeDir: root,
    exists: true,
    total: allDocs.length,
    matched: ranked.length,
    returned: selected.length,
    truncated: scan.truncated || ranked.length > selected.length,
    skipped: scan.skipped,
    documents: selected.map((item) => publicDocument(item.doc, item.snippet, terms.length ? item.score : undefined)),
  };
}

export async function readKnowledgeDocument({
  configDir,
  env = process.env,
  knowledgeDir,
  relPath,
  maxChars = MAX_DOC_CHARS,
} = {}) {
  const root = resolveKnowledgeDir({ configDir, env, knowledgeDir });
  const cleaned = safeRelPath(relPath);
  if (!cleaned) throw createProtocolError('INVALID_ARGUMENTS', '知识库文档路径无效');
  let rootReal;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    throw createProtocolError('NOT_FOUND', '知识文档不存在', 404);
  }
  const candidate = path.resolve(rootReal, ...cleaned.split('/'));
  let targetReal;
  let stat;
  try {
    targetReal = await fs.realpath(candidate);
    stat = await fs.stat(targetReal);
  } catch {
    throw createProtocolError('NOT_FOUND', '知识文档不存在', 404);
  }
  const relative = path.relative(rootReal, targetReal);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw createProtocolError('INVALID_ARGUMENTS', '知识库路径越界');
  }
  if (!markdownExtension(targetReal)) {
    throw createProtocolError('INVALID_ARGUMENTS', '仅支持 Markdown 文档');
  }
  if (!stat.isFile()) throw createProtocolError('NOT_FOUND', '知识文档不存在', 404);
  if (stat.size > MAX_FILE_BYTES) {
    throw createProtocolError('INVALID_ARGUMENTS', `知识文档超过 ${Math.round(MAX_FILE_BYTES / 1024)}KB，未读取`);
  }
  let raw;
  try {
    raw = await fs.readFile(targetReal, 'utf8');
  } catch {
    throw createProtocolError('NOT_FOUND', '知识文档不存在', 404);
  }
  const normalizedRel = relative.split(path.sep).join('/');
  const doc = parseMarkdownDocument(raw, normalizedRel, stat.mtimeMs, stat.size);
  if (!doc) throw createProtocolError('INVALID_ARGUMENTS', '知识文档内容无效');
  const limit = Math.min(MAX_DOC_CHARS, Math.max(500, Number(maxChars) || MAX_DOC_CHARS));
  const truncated = doc.content.length > limit;
  return {
    knowledgeDir: rootReal,
    path: doc.path,
    title: doc.title,
    tags: doc.tags,
    scope: doc.scope,
    summary: doc.summary,
    updatedAt: doc.updatedAt,
    size: doc.size,
    truncated,
    content: truncated ? `${doc.content.slice(0, limit)}\n…` : doc.content,
  };
}
