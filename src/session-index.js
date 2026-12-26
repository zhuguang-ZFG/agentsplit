import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry, serializeFileMutation } from './file-store.js';
import { createJsonStore } from './store/json-store.js';

// Local cross-session recall index (F-05). Entries hold only bounded,
// secret-redacted snippets so recall never needs to re-read a transcript and
// the index can never leak raw provider rows. Raw file paths are hashed; the
// index is scoped to one AgentSplit config directory.

export const SESSION_INDEX_VERSION = 1;
export const SESSION_INDEX_FILE = 'session-recall-index.json';
export const SESSION_INDEX_MAX_ENTRIES = 300;
export const SESSION_INDEX_MAX_BYTES = 8 * 1024 * 1024;
export const SESSION_INDEX_MAX_SNIPPETS = 40;
export const SESSION_INDEX_SNIPPET_CHARS = 500;
/** Providers whose local transcripts an existing reader can parse safely. */
export const SESSION_INDEX_TOOLS = Object.freeze(['Claude', 'Codex', 'Pi', 'OMP']);

const TOOL_SET = new Set(SESSION_INDEX_TOOLS);
const ENTRY_KEY_RE = /^[0-9a-f]{64}$/;
const INDEX_MODE = 0o600;
const MAX_ID_LENGTH = 200;
const MAX_PROJECT_LENGTH = 2048;
const AGENT_BY_TOOL = { Claude: 'claude', Codex: 'codex', Pi: 'pi', OMP: 'omp' };

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Absolute cache file path for one workbench config directory. */
export function sessionIndexFile(configDir) {
  return path.join(path.resolve(String(configDir)), SESSION_INDEX_FILE);
}

function canonicalPath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Cache key for one session file: sha256 over tool and canonical path. */
export function sessionEntryKey(tool, filePath) {
  return crypto.createHash('sha256')
    .update(`${tool}\u0000${canonicalPath(filePath)}`)
    .digest('hex');
}

/** Comparable project key; entries of another project never match a recall. */
export function sessionProjectKey(value) {
  if (!value) return '';
  try {
    return canonicalPath(value);
  } catch {
    return '';
  }
}

/** Continuation metadata for providers whose resume flag accepts this session id. */
export function sessionContinuation(tool, id) {
  const agent = AGENT_BY_TOOL[tool];
  if (!agent || typeof id !== 'string' || !id) return null;
  return { supported: true, agent, id, source: `${agent}:history` };
}

function emptySessionIndex() {
  return { version: SESSION_INDEX_VERSION, revision: 0, entries: {} };
}

function normalizeSnippet(raw) {
  if (!isObject(raw)) return null;
  if (raw.role !== 'user' && raw.role !== 'assistant') return null;
  if (typeof raw.text !== 'string') return null;
  const text = raw.text.slice(0, SESSION_INDEX_SNIPPET_CHARS);
  return text ? { role: raw.role, text } : null;
}

function normalizeEntry(raw) {
  if (!isObject(raw) || !TOOL_SET.has(raw.tool)) return null;
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > MAX_ID_LENGTH) return null;
  if (typeof raw.project !== 'string' || raw.project.length > MAX_PROJECT_LENGTH) return null;
  if (!isFiniteNumber(raw.createdAt) || raw.createdAt < 0) return null;
  if (!isFiniteNumber(raw.updatedAt) || raw.updatedAt < 0) return null;
  if (!isCount(raw.size) || !isCount(raw.bytesRead) || raw.bytesRead > raw.size) return null;
  if (!isFiniteNumber(raw.mtimeMs) || !isFiniteNumber(raw.storedAt)) return null;
  const truncated = raw.bytesRead < raw.size;
  if (raw.truncated !== undefined && raw.truncated !== truncated) return null;
  if (!Array.isArray(raw.snippets) || raw.snippets.length > SESSION_INDEX_MAX_SNIPPETS) return null;
  const snippets = [];
  for (const snippet of raw.snippets) {
    const normalized = normalizeSnippet(snippet);
    if (!normalized) return null;
    snippets.push(normalized);
  }
  return {
    tool: raw.tool, id: raw.id, project: raw.project,
    createdAt: raw.createdAt, updatedAt: raw.updatedAt,
    size: raw.size, mtimeMs: raw.mtimeMs, bytesRead: raw.bytesRead, truncated,
    snippets, storedAt: raw.storedAt,
  };
}

function normalizeIndex(value) {
  const index = emptySessionIndex();
  if (!isObject(value) || !isObject(value.entries)) return index;
  if (isCount(value.revision)) index.revision = value.revision;
  for (const [key, raw] of Object.entries(value.entries)) {
    if (!ENTRY_KEY_RE.test(key)) continue;
    const entry = normalizeEntry(raw);
    if (entry) index.entries[key] = entry;
  }
  return index;
}

function capEntries(index) {
  const keys = Object.keys(index.entries);
  if (keys.length <= SESSION_INDEX_MAX_ENTRIES) return index;
  keys.sort((a, b) => (index.entries[b].updatedAt || 0) - (index.entries[a].updatedAt || 0));
  const entries = {};
  for (const key of keys.slice(0, SESSION_INDEX_MAX_ENTRIES)) entries[key] = index.entries[key];
  return { ...index, entries };
}

function indexStore(file) {
  return createJsonStore({
    file,
    version: SESSION_INDEX_VERSION,
    mode: INDEX_MODE,
    defaults: emptySessionIndex,
    quarantine: false,
    validate(value) {
      if (!isObject(value) || value.version !== SESSION_INDEX_VERSION || !isObject(value.entries)) {
        throw Object.assign(new Error('会话召回索引结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return normalizeIndex(value);
    },
  });
}

const isStoreCorruption = (error) => error?.code === 'STORE_CORRUPT' || error?.code === 'STORE_VERSION_AHEAD';

/** Quarantine oversized or non-file cache paths before the store reads them. */
async function guardIndexFile(file) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (!stat.isFile() || stat.size > SESSION_INDEX_MAX_BYTES) await quarantineIndexFile(file);
}

async function quarantineIndexFile(file) {
  const target = `${file}.corrupt-${Date.now()}`;
  try {
    await renameWithRetry(file, target);
    console.warn(`[session-index] quarantined corrupt cache ${path.basename(file)} as ${path.basename(target)}`);
  } catch (err) {
    console.warn(`[session-index] ignored corrupt cache ${path.basename(file)}: ${err?.message || err}`);
  }
}

async function readIndexFile(file) {
  await guardIndexFile(file);
  const store = indexStore(file);
  try {
    return await store.read();
  } catch (error) {
    if (isStoreCorruption(error) || error?.code === 'STORE_TOO_LARGE') {
      await quarantineIndexFile(file);
      return emptySessionIndex();
    }
    throw error;
  }
}

async function updateIndexFile(file, merge) {
  await guardIndexFile(file);
  const store = indexStore(file);
  try {
    return await store.update(merge);
  } catch (error) {
    if (!isStoreCorruption(error)) throw error;
    await quarantineIndexFile(file);
    return store.write(merge(emptySessionIndex()));
  }
}

/** Load `<filePath>`. Missing files yield an empty index; corrupt files are quarantined. */
export async function loadSessionIndex(filePath) {
  const file = path.resolve(String(filePath));
  return serializeFileMutation(file, () => readIndexFile(file));
}

/** Merge `index` into the file and write it atomically under the file lock. */
export async function saveSessionIndex(filePath, index) {
  const file = path.resolve(String(filePath));
  const incoming = normalizeIndex(index);
  return serializeFileMutation(file, () => updateIndexFile(file, (current) => {
    const entries = { ...current.entries };
    for (const [key, entry] of Object.entries(incoming.entries)) {
      const previous = entries[key];
      // For an unchanged transcript (same size/mtime), never let a shorter or
      // partial tail read replace a richer cached entry with more bytesRead.
      if (previous && entry.size === previous.size && entry.mtimeMs === previous.mtimeMs && entry.bytesRead < previous.bytesRead) continue;
      if (!previous || entry.updatedAt >= previous.updatedAt) entries[key] = entry;
    }
    return capEntries({
      version: SESSION_INDEX_VERSION,
      revision: Math.max(current.revision, incoming.revision) + 1,
      entries,
    });
  }));
}

/** Remove the cache file (tests and maintenance). */
export async function clearSessionIndex(configDir) {
  const file = sessionIndexFile(configDir);
  await serializeFileMutation(file, () => fs.rm(file, { force: true }));
}

/** Whether a cached entry already covers an unchanged session file. */
export function isSessionEntryReusable(entry, { tool, size, mtimeMs } = {}) {
  if (!isObject(entry)) return false;
  if (entry.tool !== tool) return false;
  if (!isCount(size) || !isFiniteNumber(mtimeMs)) return false;
  return entry.size === size && entry.mtimeMs === mtimeMs;
}

/**
 * Per-request view of the recall index. `load()` is memoized, `set()` stores
 * one live-parsed entry without shrinking a newer read of the same file, and
 * `save()` merges into the file (skipped while clean).
 */
export function createSessionIndex(configDir) {
  const file = sessionIndexFile(configDir);
  let index = null;
  let loading = null;
  let dirty = false;

  return {
    file,
    get index() { return index; },
    get dirty() { return dirty; },

    async load() {
      if (index) return index;
      if (!loading) {
        loading = loadSessionIndex(file).then(
          (value) => { index = value; return value; },
          (err) => { loading = null; throw err; },
        );
      }
      return loading;
    },

    /** Store one live-parsed entry. Returns true when the cache actually changed. */
    set(cacheKey, entry) {
      if (!index || typeof cacheKey !== 'string' || !ENTRY_KEY_RE.test(cacheKey)) return false;
      const next = normalizeEntry(entry);
      if (!next) return false;
      const previous = index.entries[cacheKey];
      if (previous && previous.size === next.size && previous.mtimeMs === next.mtimeMs
        && next.bytesRead < previous.bytesRead) return false;
      next.storedAt = Math.max(Date.now(), (previous?.storedAt || 0) + 1);
      index.entries[cacheKey] = next;
      dirty = true;
      return true;
    },

    async save() {
      if (!index || !dirty) return null;
      const merged = await saveSessionIndex(file, index);
      index = merged;
      dirty = false;
      return merged;
    },
  };
}

function queryTerms(query) {
  const seen = new Set();
  const terms = [];
  for (const raw of String(query || '').toLocaleLowerCase().split(/[\s,;]+/)) {
    const term = raw.trim();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
    if (terms.length >= 8) break;
  }
  return terms;
}

/**
 * Search indexed snippets of one project. A session matches only when every
 * query term appears somewhere in its indexed snippets (AND semantics); the
 * returned snippets are the best-matching ones, recency breaking ties.
 */
export function searchSessionIndex(index, { project, tool, query, limit = 8, maxSnippets = 3 } = {}) {
  const terms = queryTerms(query);
  const max = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 8)));
  const snippetMax = Math.min(5, Math.max(1, Math.trunc(Number(maxSnippets) || 3)));
  if (!index || !isObject(index.entries) || !terms.length) return { entries: [], terms };
  const projectKey = project ? sessionProjectKey(project) : '';
  const found = [];
  for (const [key, entry] of Object.entries(index.entries)) {
    if (!entry || (tool && entry.tool !== tool)) continue;
    if (projectKey && sessionProjectKey(entry.project) !== projectKey) continue;
    const haystacks = entry.snippets.map((snippet) => snippet.text.toLocaleLowerCase());
    const scores = entry.snippets.map((snippet, position) => {
      const haystack = haystacks[position];
      let hits = 0;
      for (const term of terms) {
        let at = haystack.indexOf(term);
        while (at !== -1) {
          hits += 1;
          at = haystack.indexOf(term, at + term.length);
        }
      }
      return hits;
    });
    if (terms.some((term) => !haystacks.some((haystack) => haystack.includes(term)))) continue;
    const matched = entry.snippets
      .map((snippet, position) => ({ snippet, position, hits: scores[position] }))
      .filter((row) => row.hits > 0)
      .sort((a, b) => b.hits - a.hits || b.position - a.position)
      .slice(0, snippetMax)
      .map((row) => row.snippet);
    const score = scores.reduce((sum, hits) => sum + hits, 0);
    found.push({ ...entry, key, score, snippets: matched });
  }
  found.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return { entries: found.slice(0, max), terms };
}
