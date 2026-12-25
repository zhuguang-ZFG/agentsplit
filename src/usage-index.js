import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry, serializeFileMutation, writeFileAtomic } from './file-store.js';

export const USAGE_INDEX_VERSION = 1;
export const USAGE_INDEX_FILE = 'session-usage-index.json';
export const USAGE_INDEX_MAX_ENTRIES = 500;
/** Entries needing more dedupe keys than this are not cached (order-dependent replay is too costly). */
export const USAGE_INDEX_MAX_KEYS_PER_ENTRY = 5000;

const USAGE_TOOLS = new Set(['Claude', 'Codex', 'Pi', 'OMP']);
const CACHE_KEY_RE = /^[0-9a-f]{64}$/;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRY_ROWS = 5000;
const MAX_ENTRY_KEYS = USAGE_INDEX_MAX_KEYS_PER_ENTRY;
const MAX_DEDUPE_KEY_LENGTH = 600;
const USAGE_INDEX_MODE = 0o600;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Absolute cache file path for one workbench config directory. */
export function usageIndexFile(configDir) {
  return path.join(path.resolve(String(configDir)), USAGE_INDEX_FILE);
}

function canonicalFilePath(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Cache key for one session file: sha256 over the canonical path and its tool,
 * so the index never stores raw session paths.
 */
export function usageCacheKey(tool, filePath) {
  return crypto.createHash('sha256')
    .update(`${tool}\u0000${canonicalFilePath(filePath)}`)
    .digest('hex');
}

/** Local calendar day key used for usage rows; `''` when the timestamp is unknown. */
export function usageDay(at) {
  if (at == null) return '';
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Aggregate normalized usage events for one session into the response row shape
 * (`tool`, `id`, `day`, `model` totals). Shared by live scans and cache replay so
 * cached rows can never drift from freshly parsed ones.
 */
export function usageRowsFromEvents(tool, id, events) {
  const groups = new Map();
  for (const event of events) {
    const day = usageDay(event.at);
    const key = `${day}:${event.model}`;
    let row = groups.get(key);
    if (!row) {
      row = { tool, id, day, model: event.model,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, events: 0,
        reportedUsd: 0, estimatedUsd: 0, reported: 0, estimated: 0 };
      groups.set(key, row);
    }
    row.events++;
    row.input += event.input;
    row.output += event.output;
    row.cacheRead += event.cacheRead;
    row.cacheWrite += event.cacheWrite;
    if (event.costUsd != null) {
      const source = event.estimated ? 'estimated' : 'reported';
      row[source]++;
      row[`${source}Usd`] += event.costUsd;
    }
  }
  return [...groups.values()];
}

/**
 * Wrap the cross-file Claude dedupe set while one session file is parsed.
 *
 * `keys` records the dedupe keys this file contributes (so a later cache hit can
 * re-add them to `seen`), and `skipped` counts rows suppressed by earlier files
 * (such rows depend on scan order, so they must never be cached as file-local rows).
 */
export function createUsageSeenProbe(seen) {
  const keys = [];
  const probe = {
    keys,
    skipped: 0,
    has(key) {
      if (seen.has(key)) {
        probe.skipped += 1;
        return true;
      }
      return false;
    },
    add(key) {
      keys.push(key);
      seen.add(key);
    },
  };
  return probe;
}

export function emptyUsageIndex() {
  return { version: USAGE_INDEX_VERSION, revision: 0, entries: {} };
}

function normalizeRow(raw) {
  if (!isObject(raw) || !USAGE_TOOLS.has(raw.tool)) return null;
  if (typeof raw.id !== 'string' || raw.id.length > 200) return null;
  if (typeof raw.day !== 'string' || raw.day.length > 20) return null;
  if (typeof raw.model !== 'string' || raw.model.length > 256) return null;
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'events', 'reported', 'estimated'];
  for (const field of fields) if (!isCount(raw[field])) return null;
  for (const field of ['reportedUsd', 'estimatedUsd']) if (!isFiniteNumber(raw[field]) || raw[field] < 0) return null;
  return {
    tool: raw.tool, id: raw.id, day: raw.day, model: raw.model,
    input: raw.input, output: raw.output, cacheRead: raw.cacheRead, cacheWrite: raw.cacheWrite,
    events: raw.events, reportedUsd: raw.reportedUsd, estimatedUsd: raw.estimatedUsd,
    reported: raw.reported, estimated: raw.estimated,
  };
}

function normalizeEntry(raw) {
  if (!isObject(raw) || !USAGE_TOOLS.has(raw.tool)) return null;
  if (!isCount(raw.size) || !isCount(raw.bytesRead) || raw.bytesRead > raw.size) return null;
  if (!isFiniteNumber(raw.mtimeMs) || !isFiniteNumber(raw.updatedAt)) return null;
  const truncated = raw.bytesRead < raw.size;
  if (raw.truncated !== undefined && raw.truncated !== truncated) return null;
  if (!Array.isArray(raw.rows) || raw.rows.length > MAX_ENTRY_ROWS) return null;
  if (!Array.isArray(raw.keys) || raw.keys.length > MAX_ENTRY_KEYS) return null;
  const rows = [];
  for (const row of raw.rows) {
    const normalized = normalizeRow(row);
    if (!normalized || normalized.tool !== raw.tool) return null;
    rows.push(normalized);
  }
  const keys = [];
  for (const key of raw.keys) {
    if (typeof key !== 'string' || key.length > MAX_DEDUPE_KEY_LENGTH) return null;
    keys.push(key);
  }
  return { tool: raw.tool, size: raw.size, mtimeMs: raw.mtimeMs, bytesRead: raw.bytesRead,
    truncated, rows, keys, updatedAt: raw.updatedAt };
}

function normalizeIndex(value) {
  const index = emptyUsageIndex();
  if (!isObject(value) || !isObject(value.entries)) return index;
  if (isCount(value.revision)) index.revision = value.revision;
  for (const [key, raw] of Object.entries(value.entries)) {
    if (!CACHE_KEY_RE.test(key)) continue;
    const entry = normalizeEntry(raw);
    if (entry) index.entries[key] = entry;
  }
  return index;
}

function capEntries(index) {
  const keys = Object.keys(index.entries);
  if (keys.length <= USAGE_INDEX_MAX_ENTRIES) return index;
  keys.sort((a, b) => (index.entries[b].updatedAt || 0) - (index.entries[a].updatedAt || 0));
  const entries = {};
  for (const key of keys.slice(0, USAGE_INDEX_MAX_ENTRIES)) entries[key] = index.entries[key];
  return { ...index, entries };
}

function parseEnvelope(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(data) || data.version !== USAGE_INDEX_VERSION || !isObject(data.entries)) return null;
  return normalizeIndex(data);
}

async function quarantineIndexFile(file) {
  const target = `${file}.corrupt-${Date.now()}`;
  try {
    await renameWithRetry(file, target);
    console.warn(`[usage-index] quarantined corrupt cache ${path.basename(file)} as ${path.basename(target)}`);
  } catch (err) {
    console.warn(`[usage-index] ignored corrupt cache ${path.basename(file)}: ${err?.message || err}`);
  }
}

// Read-only helper; callers that also write must already hold the file mutation lock.
async function readIndexFile(file) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return emptyUsageIndex();
    throw err;
  }
  if (!stat.isFile() || stat.size > MAX_INDEX_BYTES) {
    await quarantineIndexFile(file);
    return emptyUsageIndex();
  }
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return emptyUsageIndex();
    throw err;
  }
  const parsed = parseEnvelope(text);
  if (parsed) return parsed;
  await quarantineIndexFile(file);
  return emptyUsageIndex();
}

async function writeIndexFile(file, index) {
  await writeFileAtomic(file, JSON.stringify(index), { encoding: 'utf8' });
  if (process.platform !== 'win32') {
    // New files start with the umask default; force the private mode that config files use.
    try {
      await fs.chmod(file, USAGE_INDEX_MODE);
    } catch {
      // mode is best effort; the atomic write already succeeded
    }
  }
}

/**
 * Load `<filePath>` (an absolute cache file path). A missing file yields an empty
 * index, and a corrupt file is renamed to `<name>.corrupt-<ts>` and replaced by an
 * empty index instead of failing the caller.
 */
export async function loadUsageIndex(filePath) {
  const file = path.resolve(String(filePath));
  return serializeFileMutation(file, () => readIndexFile(file));
}

/**
 * Merge `index` into the file on disk and write it atomically under the file lock.
 * Entries with the same key keep the newest `updatedAt`, so concurrent requests
 * never drop each other's rows; the result is capped to the newest entries.
 */
export async function saveUsageIndex(filePath, index) {
  const file = path.resolve(String(filePath));
  const incoming = normalizeIndex(index);
  return serializeFileMutation(file, async () => {
    const current = await readIndexFile(file);
    const entries = { ...current.entries };
    for (const [key, entry] of Object.entries(incoming.entries)) {
      const previous = entries[key];
      if (!previous || entry.updatedAt >= previous.updatedAt) entries[key] = entry;
    }
    const merged = capEntries({
      version: USAGE_INDEX_VERSION,
      revision: Math.max(current.revision, incoming.revision) + 1,
      entries,
    });
    await writeIndexFile(file, merged);
    return merged;
  });
}

/** Remove the cache file (used by tests and maintenance paths). */
export async function clearUsageIndex(configDir) {
  const file = usageIndexFile(configDir);
  await serializeFileMutation(file, () => fs.rm(file, { force: true }));
}

/**
 * Whether a cached entry can answer this request without reading the session file.
 *
 * Reusable only when the tool matches, the file is byte-identical (`size` and
 * `mtimeMs` unchanged), and the current read limit still covers the cached read.
 * A truncated entry is never reused when the current limit could read more of the
 * file, and a complete entry is never reused when the budget only allows a smaller
 * tail (that request reads live and leaves the complete entry untouched).
 */
export function isUsageCacheReusable(entry, { tool, size, mtimeMs, limit } = {}) {
  if (!isObject(entry)) return false;
  if (entry.tool !== tool) return false;
  if (!isCount(size) || !isFiniteNumber(mtimeMs) || !isCount(limit)) return false;
  if (entry.size !== size || entry.mtimeMs !== mtimeMs) return false;
  if (!isCount(entry.bytesRead) || entry.bytesRead > entry.size) return false;
  // A zero-byte read of a non-empty file is a rewrite race, never a stable result.
  if (entry.bytesRead === 0 && entry.size > 0) return false;
  if (entry.bytesRead > limit) return false;
  const truncated = entry.bytesRead < entry.size;
  if (entry.truncated !== truncated) return false;
  // A larger budget would read a wider tail (or the whole file): sample it live.
  if (truncated && limit >= entry.size) return false;
  return true;
}

/**
 * Per-request view of the usage index.
 *
 * `load()` is memoized (one read per request, even under concurrency); `set()`
 * stores one live-scanned entry, refusing to shrink a newer, larger read of the
 * same unchanged file; `save()` merges into the file and is skipped while clean.
 */
export function createUsageIndex(configDir) {
  const file = usageIndexFile(configDir);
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
        loading = loadUsageIndex(file).then(
          (value) => { index = value; return value; },
          (err) => { loading = null; throw err; },
        );
      }
      return loading;
    },

    /** Store one live-scanned entry. Returns true when the cache actually changed. */
    set(cacheKey, entry) {
      if (!index || typeof cacheKey !== 'string' || !CACHE_KEY_RE.test(cacheKey)) return false;
      const next = normalizeEntry(entry);
      if (!next) return false;
      const previous = index.entries[cacheKey];
      if (previous && previous.size === next.size && previous.mtimeMs === next.mtimeMs
        && next.bytesRead < previous.bytesRead) return false;
      next.updatedAt = Math.max(Date.now(), (previous?.updatedAt || 0) + 1);
      index.entries[cacheKey] = next;
      dirty = true;
      return true;
    },

    async save() {
      if (!index || !dirty) return null;
      const merged = await saveUsageIndex(file, index);
      index = merged;
      dirty = false;
      return merged;
    },
  };
}
