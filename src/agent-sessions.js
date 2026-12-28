import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandCapture } from './command-launch.js';
import { findExecutable } from './catalog.js';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const MAX_META_BYTES = 512 * 1024;
const MAX_CLAUDE_HEAD_BYTES = 256 * 1024;
const MAX_SESSION_FILES = 500;
const MAX_DAY_DIR = 500;
const MAX_CODEX_DAY_DIRS = 120;

async function mapLimit(items, limit, mapper) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length || 1)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await mapper(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function homeDir(env = process.env) {
  return path.resolve(env.USERPROFILE || env.HOME || os.homedir());
}

export function codexHomeDir(env = process.env) {
  return env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homeDir(env), '.codex');
}

export function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(homeDir(env), '.claude');
}

/** Claude Code encodes project cwd folder names by replacing non-alphanumeric characters with `-`. */
export function encodeClaudeProjectDir(cwd) {
  return String(cwd || '')
    .trim()
    .replace(/[^A-Za-z0-9]/g, '-');
}

function comparablePathKey(value, platform = process.platform) {
  let text = String(value || '').trim();
  if (!text) return '';
  try {
    text = path.resolve(text);
  } catch {
    // keep the raw text
  }
  if (platform === 'win32') return text.replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase();
  return text.replace(/\/+$/, '');
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function addDateKeys(keys, ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return;
  const date = new Date(value);
  keys.add(`${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`);
  keys.add(`${date.getUTCFullYear()}/${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}`);
}

function dateKeysAround(now, sinceMs) {
  const keys = new Set();
  addDateKeys(keys, now);
  addDateKeys(keys, now - 86400000);
  addDateKeys(keys, sinceMs);
  return Array.from(keys);
}

/**
 * List Codex day directories (`sessions/YYYY/MM/DD`) newest first. Used for
 * process matching, where a resumed old session still lives in its original
 * creation-date directory even though its rollout file mtime is recent.
 */
function listCodexDayDirs(root) {
  const dirs = [];
  let years;
  try {
    years = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const year of years) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearDir = path.join(root, year.name);
    let months;
    try {
      months = fs.readdirSync(yearDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const month of months) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const monthDir = path.join(yearDir, month.name);
      let days;
      try {
        days = fs.readdirSync(monthDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const day of days) {
        if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
        dirs.push({ dir: path.join(monthDir, day.name), key: `${year.name}/${month.name}/${day.name}` });
      }
    }
  }
  dirs.sort((a, b) => b.key.localeCompare(a.key));
  return dirs.slice(0, MAX_CODEX_DAY_DIRS).map((item) => item.dir);
}

function readHead(file, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const bytes = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return bytes ? buffer.subarray(0, bytes).toString('utf8') : '';
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failures
      }
    }
  }
}

function readFirstJsonLine(file, size) {
  const maxBytes = Math.max(1, Math.min(MAX_META_BYTES, Number(size) || MAX_META_BYTES));
  const text = readHead(file, maxBytes);
  if (!text) return null;
  let end = text.indexOf('\n');
  if (end < 0) end = text.length;
  const line = text.slice(0, end).replace(/\r$/, '');
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function readJsonlHead(file, size) {
  const maxBytes = Math.max(1, Math.min(MAX_CLAUDE_HEAD_BYTES, Number(size) || MAX_CLAUDE_HEAD_BYTES));
  return readHead(file, maxBytes);
}

async function readHeadAsync(file, maxBytes) {
  let handle = null;
  try {
    handle = await fsp.open(file, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return bytesRead ? buffer.subarray(0, bytesRead).toString('utf8') : '';
  } catch {
    return '';
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failures
      }
    }
  }
}

async function readFirstJsonLineAsync(file, size) {
  const maxBytes = Math.max(1, Math.min(MAX_META_BYTES, Number(size) || MAX_META_BYTES));
  const text = await readHeadAsync(file, maxBytes);
  if (!text) return null;
  let end = text.indexOf('\n');
  if (end < 0) end = text.length;
  const line = text.slice(0, end).replace(/\r$/, '');
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function codexSessionFromMeta(cwdResolved, targetKey, file, stat, meta, minCreatedAtMs) {
  if (!meta || meta.type !== 'session_meta' || !meta.payload || typeof meta.payload !== 'object') return null;
  const payload = meta.payload;
  const rawId =
    typeof payload.session_id === 'string'
      ? payload.session_id
      : typeof payload.id === 'string'
        ? payload.id
        : '';
  const sessionId = rawId.trim();
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const sessionCwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  if (!sessionCwd || comparablePathKey(sessionCwd) !== targetKey) return null;
  const createdText =
    typeof payload.timestamp === 'string'
      ? payload.timestamp
      : typeof meta.timestamp === 'string'
        ? meta.timestamp
        : '';
  const parsedCreated = Date.parse(createdText);
  const createdAt =
    Number.isFinite(parsedCreated) && parsedCreated > 0
      ? parsedCreated
      : Number(stat.birthtimeMs) || Number(stat.mtimeMs) || 0;
  if (minCreatedAtMs > 0 && createdAt && createdAt < minCreatedAtMs - 5000) return null;
  return {
    sessionId,
    path: file,
    cwd: cwdResolved,
    createdAt,
    updatedAt: Number(stat.mtimeMs) || createdAt,
  };
}

function sortRecentFirst(a, b) {
  return (
    (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
    (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
  );
}

function clampLimit(limit, fallback = 20) {
  return Math.max(1, Math.min(200, Math.trunc(Number(limit) || fallback)));
}

/**
 * List recent Claude Code sessions whose JSONL records belong to `cwd`.
 * Files live in `<CLAUDE_CONFIG_DIR>/projects/<encoded-cwd>/<sessionId>.jsonl`.
 * Only the first 256 KB is parsed, enough to find `cwd` / `sessionId` / first
 * timestamp without reading long transcripts.
 */
function parseClaudeSessionHead(head, targetKey) {
  if (!head) return null;
  let sessionCwd = '';
  let firstTimestamp = 0;
  for (const rawLine of head.split(/\r?\n/)) {
    if (!rawLine) continue;
    let record;
    try {
      record = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object') continue;
    if (!sessionCwd && typeof record.cwd === 'string' && record.cwd) sessionCwd = record.cwd;
    if (!firstTimestamp && typeof record.timestamp === 'string') {
      const parsed = Date.parse(record.timestamp);
      if (Number.isFinite(parsed) && parsed > 0) firstTimestamp = parsed;
    }
    if (sessionCwd && firstTimestamp) break;
  }
  if (!sessionCwd || comparablePathKey(sessionCwd) !== targetKey) return null;
  return { sessionCwd, firstTimestamp };
}

function claudeSessionRecord(file, stat, resolvedCwd, parsed) {
  const createdAt = parsed.firstTimestamp || Number(stat.birthtimeMs) || Number(stat.mtimeMs) || 0;
  return {
    sessionId: path.basename(file, '.jsonl'),
    path: file,
    cwd: resolvedCwd,
    createdAt,
    updatedAt: Number(stat.mtimeMs) || createdAt,
  };
}

export function readClaudeSessions(
  cwd,
  env = process.env,
  { limit = 20, sinceMs = 0 } = {},
) {
  const targetKey = comparablePathKey(cwd);
  if (!targetKey) return [];
  const resolvedCwd = path.resolve(cwd);
  const dir = path.join(claudeConfigDir(env), 'projects', encodeClaudeProjectDir(resolvedCwd));
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const file = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (sinceMs > 0 && stat.mtimeMs && stat.mtimeMs < sinceMs - 5000) continue;
    files.push({ file, stat });
  }
  files.sort((a, b) => (Number(b.stat.mtimeMs) || 0) - (Number(a.stat.mtimeMs) || 0));

  const sessions = [];
  const seen = new Set();
  for (const { file, stat } of files.slice(0, MAX_SESSION_FILES)) {
    const sessionId = path.basename(file, '.jsonl');
    if (!SESSION_ID_RE.test(sessionId) || seen.has(sessionId)) continue;
    const head = readJsonlHead(file, stat.size);
    const parsed = parseClaudeSessionHead(head, targetKey);
    if (!parsed) continue;
    seen.add(sessionId);
    sessions.push(claudeSessionRecord(file, stat, resolvedCwd, parsed));
  }
  sessions.sort(sortRecentFirst);
  return sessions.slice(0, clampLimit(limit));
}

/** Async counterpart used by request handlers so large histories never block the event loop. */
export async function readClaudeSessionsAsync(
  cwd,
  env = process.env,
  { limit = 20, sinceMs = 0 } = {},
) {
  const targetKey = comparablePathKey(cwd);
  if (!targetKey) return [];
  const resolvedCwd = path.resolve(cwd);
  const dir = path.join(claudeConfigDir(env), 'projects', encodeClaudeProjectDir(resolvedCwd));
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => path.join(dir, entry.name));
  const stats = await mapLimit(candidates, 32, async (file) => {
    try {
      const stat = await fsp.stat(file);
      if (!stat.isFile()) return null;
      if (sinceMs > 0 && stat.mtimeMs && stat.mtimeMs < sinceMs - 5000) return null;
      return { file, stat };
    } catch {
      return null;
    }
  });
  const files = stats.filter(Boolean).sort((a, b) => (Number(b.stat.mtimeMs) || 0) - (Number(a.stat.mtimeMs) || 0));
  const sessions = [];
  const seen = new Set();
  const loaded = await mapLimit(files.slice(0, MAX_SESSION_FILES), 8, async ({ file, stat }) => {
    const sessionId = path.basename(file, '.jsonl');
    if (!SESSION_ID_RE.test(sessionId) || seen.has(sessionId)) return null;
    const maxBytes = Math.max(1, Math.min(MAX_CLAUDE_HEAD_BYTES, Number(stat.size) || MAX_CLAUDE_HEAD_BYTES));
    const head = await readHeadAsync(file, maxBytes);
    const parsed = parseClaudeSessionHead(head, targetKey);
    if (!parsed) return null;
    seen.add(sessionId);
    return claudeSessionRecord(file, stat, resolvedCwd, parsed);
  });
  for (const session of loaded) {
    if (session) sessions.push(session);
  }
  sessions.sort(sortRecentFirst);
  return sessions.slice(0, clampLimit(limit));
}

function collectCodexSessions(
  cwd,
  env,
  {
    limit = 20,
    now = Date.now(),
    minMtimeMs = 0,
    minCreatedAtMs = 0,
    dateKeys = null,
    dirs = null,
    sortBy = 'created',
  } = {},
) {
  const targetKey = comparablePathKey(cwd);
  if (!targetKey) return [];
  const root = path.join(codexHomeDir(env), 'sessions');
  const scanDirs = Array.isArray(dirs)
    ? dirs
    : (Array.isArray(dateKeys) ? dateKeys : dateKeysAround(now, minMtimeMs || minCreatedAtMs)).map((key) =>
        path.join(root, ...key.split('/')),
      );
  const seenFiles = new Set();
  const files = [];
  for (const dir of scanDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let count = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, entry.name);
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (minMtimeMs > 0 && stat.mtimeMs && stat.mtimeMs < minMtimeMs - 5000) continue;
      files.push({ file, stat });
      count += 1;
      if (count >= MAX_DAY_DIR || files.length >= MAX_SESSION_FILES) break;
    }
    if (files.length >= MAX_SESSION_FILES) break;
  }
  const sessions = [];
  const seenIds = new Set();
  const cwdResolved = path.resolve(cwd || '.');
  for (const { file, stat } of files) {
    const meta = readFirstJsonLine(file, stat.size);
    const session = codexSessionFromMeta(cwdResolved, targetKey, file, stat, meta, minCreatedAtMs);
    if (!session || seenIds.has(session.sessionId)) continue;
    seenIds.add(session.sessionId);
    sessions.push(session);
  }
  if (sortBy === 'updated') sessions.sort(sortRecentFirst);
  else sessions.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt);
  return sessions.slice(0, clampLimit(limit));
}

async function collectCodexSessionsAsync(
  cwd,
  env,
  {
    limit = 20,
    now = Date.now(),
    minMtimeMs = 0,
    minCreatedAtMs = 0,
    dateKeys = null,
    dirs = null,
    sortBy = 'created',
    paneTracking = false,
  } = {},
) {
  const targetKey = comparablePathKey(cwd);
  if (!targetKey) return [];
  const root = path.join(codexHomeDir(env), 'sessions');
  const scanDirs = Array.isArray(dirs)
    ? dirs
    : (Array.isArray(dateKeys) ? dateKeys : dateKeysAround(now, minMtimeMs || minCreatedAtMs)).map((key) =>
        path.join(root, ...key.split('/')),
      );
  const seenFiles = new Set();
  const files = [];
  for (const dir of scanDirs) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let count = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, entry.name);
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      let stat;
      try {
        stat = await fsp.stat(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (minMtimeMs > 0 && stat.mtimeMs && stat.mtimeMs < minMtimeMs - 5000) continue;
      files.push({ file, stat });
      count += 1;
      if (count >= MAX_DAY_DIR || files.length >= MAX_SESSION_FILES) break;
    }
    if (files.length >= MAX_SESSION_FILES) break;
  }
  const sessions = [];
  const seenIds = new Set();
  const cwdResolved = path.resolve(cwd || '.');
  const metas = await mapLimit(files, 16, async ({ file, stat }) => ({
    file, stat, meta: await readFirstJsonLineAsync(file, stat.size),
  }));
  for (const { file, stat, meta } of metas) {
    // A terminal pane cannot own an IDE, exec or subagent thread. Older
    // rollouts may omit source entirely. Keep history browsing unrestricted.
    if (paneTracking && meta?.payload?.source != null && meta.payload.source !== 'cli') continue;
    const session = codexSessionFromMeta(cwdResolved, targetKey, file, stat, meta, minCreatedAtMs);
    if (!session || seenIds.has(session.sessionId)) continue;
    // The external process reader allows clock skew. For a local launch,
    // older records must not displace eligible ones before the result limit.
    if (paneTracking && session.createdAt < minCreatedAtMs) continue;
    seenIds.add(session.sessionId);
    sessions.push(session);
  }
  if (paneTracking) sessions.sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId));
  else if (sortBy === 'updated') sessions.sort(sortRecentFirst);
  else sessions.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt);
  return sessions.slice(0, clampLimit(limit));
}

/**
 * List recent Codex rollout sessions whose session metadata belongs to `cwd`.
 * Reads only the first JSON line (session_meta) of recent day directories and
 * filters by session creation timestamp so a freshly spawned pane can claim
 * the session it just created without scanning the whole history.
 */
export function readCodexSessions(
  cwd,
  env = process.env,
  { limit = 20, sinceMs = 0, now = Date.now() } = {},
) {
  return collectCodexSessions(cwd, env, {
    limit,
    now,
    minMtimeMs: sinceMs,
    minCreatedAtMs: sinceMs,
    dateKeys: dateKeysAround(now, sinceMs),
    sortBy: 'created',
  });
}

/** Async counterpart of `readCodexSessions` for periodic pane tracking. */
export function readCodexSessionsAsync(
  cwd,
  env = process.env,
  { limit = 20, sinceMs = 0, now = Date.now(), paneTracking = false } = {},
) {
  return collectCodexSessionsAsync(cwd, env, {
    paneTracking,
    limit,
    now,
    minMtimeMs: sinceMs,
    minCreatedAtMs: sinceMs,
    dateKeys: dateKeysAround(now, sinceMs),
    sortBy: 'created',
  });
}

/** On-demand history includes older rollouts; keep periodic pane polling on its narrow date window. */
export function readCodexHistory(cwd, env = process.env, { limit = 20 } = {}) {
  return collectCodexSessionsAsync(cwd, env, {
    limit,
    dirs: listCodexDayDirs(path.join(codexHomeDir(env), 'sessions')),
    sortBy: 'updated',
  });
}

/**
 * List Codex rollout sessions active since `startedAt`, including sessions
 * created earlier and resumed by a later process (their mtime is recent even
 * though session_meta.timestamp is old).
 */
export function readCodexSessionsForProcess(
  cwd,
  env = process.env,
  { limit = 20, startedAt = 0, now = Date.now() } = {},
) {
  const start = Number(startedAt);
  const hasStart = Number.isFinite(start) && start > 0;
  return collectCodexSessions(cwd, env, {
    limit,
    now,
    minMtimeMs: hasStart ? start : 0,
    minCreatedAtMs: 0,
    dirs: listCodexDayDirs(path.join(codexHomeDir(env), 'sessions')),
    sortBy: 'updated',
  });
}

/**
 * Pick the session that best matches an external process started at
 * `startedAt`: either a new session whose created/updated time is close to
 * process start, or a resumed older session updated around process start.
 */
export function selectSessionForProcess(sessions, startedAt, claimedSessionIds) {
  const claimed =
    claimedSessionIds instanceof Set
      ? claimedSessionIds
      : new Set(Array.isArray(claimedSessionIds) ? claimedSessionIds : []);
  const candidates = (sessions || []).filter((session) => session && !claimed.has(session.sessionId));
  if (!candidates.length) return null;
  const target = Number(startedAt);
  const sorted = candidates.slice().sort(sortRecentFirst);
  if (!Number.isFinite(target) || target <= 0) return sorted[0];
  const scored = sorted.map((session) => {
    const deltas = [];
    const created = Number(session.createdAt) || 0;
    const updated = Number(session.updatedAt) || 0;
    if (created > 0) deltas.push(Math.abs(created - target));
    if (updated > 0) deltas.push(Math.abs(updated - target));
    return { session, score: deltas.length ? Math.min(...deltas) : Number.MAX_SAFE_INTEGER };
  });
  scored.sort((a, b) => a.score - b.score);
  return scored[0].session;
}

/**
 * List recent OpenCode sessions for the project containing `cwd` via the
 * official `opencode session list --format json` CLI. Returns [] when the CLI
 * is unavailable, fails or returns malformed output.
 */
export async function readOpenCodeSessions(
  cwd,
  env = process.env,
  { executable = '', timeout = 20000, run = null } = {},
) {
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) return [];
  const command = String(executable || env?.AGENTSPLIT_OPENCODE || 'opencode');
  const args = ['session', 'list', '-n', '50', '--format', 'json'];
  let result;
  try {
    if (typeof run === 'function') {
      result = await run(command, args, { env, cwd: rawCwd, timeout });
    } else {
      // Bare names would also match the project directory on Windows; only run
      // a binary resolved through PATH (or an explicit path).
      const resolved = findExecutable(command, { env });
      if (!resolved || !path.isAbsolute(resolved)) return [];
      result = await runCommandCapture(resolved, args, {
        env,
        cwd: rawCwd,
        timeoutMs: timeout,
        maxBuffer: 1024 * 1024,
      });
    }
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(String(result?.stdout || '').trim() || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const sessions = [];
  const seen = new Set();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const sessionId = typeof item.id === 'string' ? item.id.trim() : '';
    if (!SESSION_ID_RE.test(sessionId) || seen.has(sessionId)) continue;
    const created = Number(item.created);
    const updated = Number(item.updated);
    const createdAt = Number.isFinite(created) && created > 0 ? created : 0;
    const updatedAt = Number.isFinite(updated) && updated > 0 ? updated : createdAt;
    if (!createdAt && !updatedAt) continue;
    seen.add(sessionId);
    sessions.push({
      sessionId,
      path: null,
      cwd: typeof item.directory === 'string' && item.directory ? item.directory : path.resolve(rawCwd),
      createdAt,
      updatedAt,
      title: typeof item.title === 'string' ? item.title.slice(0, 120) : '',
    });
  }
  sessions.sort(sortRecentFirst);
  return sessions.slice(0, 50);
}

/**
 * Find a resumable OpenCode session active around `startedAt`. A newly started
 * pane claims the session created at startup; a resumed pane claims an older
 * session whose `updated` timestamp moved after the process started.
 */
export async function findOpenCodeSessionResume({
  cwd,
  startedAt,
  env = process.env,
  claimedSessionIds = null,
  executable = '',
  timeout = 20000,
  run = null,
} = {}) {
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) return null;
  const start = Number(startedAt);
  const hasStart = Number.isFinite(start) && start > 0;
  const sessions = await readOpenCodeSessions(rawCwd, env, { executable, timeout, run });
  const active = hasStart
    ? sessions.filter(
        (session) =>
          (session.createdAt && session.createdAt >= start - 5000) ||
          (session.updatedAt && session.updatedAt >= start - 5000),
      )
    : sessions;
  // A session created for this process wins over an older conversation that
  // merely happened to be updated right after the process started (and was not
  // claimed by another pane).
  const claimed = claimedSessionIds instanceof Set
    ? claimedSessionIds
    : new Set(Array.isArray(claimedSessionIds) ? claimedSessionIds : []);
  const fresh = hasStart
    ? active.filter((session) => !claimed.has(session.sessionId) && Number(session.createdAt) > 0 && Number(session.createdAt) >= start - 5000)
    : [];
  const chosen = selectSessionForProcess(fresh.length ? fresh : active, hasStart ? start : 0, claimedSessionIds);
  if (!chosen) return null;
  return {
    resumeSession: {
      agent: 'opencode',
      id: chosen.sessionId,
      path: null,
      source: 'opencode:session-list',
    },
    session: {
      createdAt: chosen.createdAt || 0,
      updatedAt: chosen.updatedAt || 0,
      title: chosen.title || '',
    },
  };
}

/**
 * Find a resumable Claude Code or Codex session for an agent process running
 * outside AgentSplit. Returns `{ resumeSession, session }` or null.
 */
export function findExternalSessionResume({
  adapterId,
  cwd,
  startedAt,
  env = process.env,
  now = Date.now(),
  claimedSessionIds = null,
} = {}) {
  const agent = String(adapterId || '').trim();
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) return null;
  const targetCwd = path.resolve(rawCwd);
  const start = Number(startedAt);
  const hasStart = Number.isFinite(start) && start > 0;
  let sessions;
  if (agent === 'claude') {
    sessions = readClaudeSessions(targetCwd, env, {
      limit: 50,
      sinceMs: hasStart ? start : 0,
    });
  } else if (agent === 'codex') {
    sessions = readCodexSessionsForProcess(targetCwd, env, {
      limit: 50,
      startedAt: hasStart ? start : 0,
      now,
    });
  } else {
    return null;
  }
  const chosen = selectSessionForProcess(sessions, hasStart ? start : 0, claimedSessionIds);
  if (!chosen) return null;
  return {
    resumeSession: {
      agent,
      id: chosen.sessionId,
      path: chosen.path || null,
      source: `${agent}:external`,
    },
    session: {
      createdAt: chosen.createdAt || 0,
      updatedAt: chosen.updatedAt || 0,
    },
  };
}
