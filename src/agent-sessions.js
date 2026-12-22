import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_META_BYTES = 512 * 1024;
const MAX_SESSION_FILES = 500;
const MAX_DAY_DIR = 500;

function homeDir(env = process.env) {
  return path.resolve(env.USERPROFILE || env.HOME || os.homedir());
}

export function codexHomeDir(env = process.env) {
  return env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homeDir(env), '.codex');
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

function dateKeysAround(now, sinceMs) {
  const keys = new Set();
  const add = (ms) => {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return;
    const date = new Date(value);
    const local = `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
    const utc = `${date.getUTCFullYear()}/${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}`;
    keys.add(local);
    keys.add(utc);
  };
  add(now);
  add(now - 86400000);
  if (Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0) add(sinceMs);
  return Array.from(keys);
}

function readFirstJsonLine(file, size) {
  const maxBytes = Math.max(1, Math.min(MAX_META_BYTES, Number(size) || MAX_META_BYTES));
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const bytes = fs.readSync(fd, buffer, 0, maxBytes, 0);
    if (!bytes) return null;
    let end = bytes;
    const newline = buffer.subarray(0, bytes).indexOf(0x0a);
    if (newline >= 0) end = newline;
    const line = buffer.subarray(0, end).toString('utf8').replace(/\r$/, '');
    if (!line) return null;
    return JSON.parse(line);
  } catch {
    return null;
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
  const targetKey = comparablePathKey(cwd);
  if (!targetKey) return [];
  const root = path.join(codexHomeDir(env), 'sessions');
  const dirs = dateKeysAround(now, sinceMs).map((key) => path.join(root, ...key.split('/')));
  const seenFiles = new Set();
  const files = [];
  for (const dir of dirs) {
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
      if (sinceMs > 0 && stat.mtimeMs && stat.mtimeMs < sinceMs - 5000) continue;
      files.push({ file, stat });
      count += 1;
      if (count >= MAX_DAY_DIR || files.length >= MAX_SESSION_FILES) break;
    }
    if (files.length >= MAX_SESSION_FILES) break;
  }
  const sessions = [];
  const seenIds = new Set();
  for (const { file, stat } of files) {
    const meta = readFirstJsonLine(file, stat.size);
    if (!meta || meta.type !== 'session_meta' || !meta.payload || typeof meta.payload !== 'object') continue;
    const payload = meta.payload;
    const rawId =
      typeof payload.session_id === 'string'
        ? payload.session_id
        : typeof payload.id === 'string'
          ? payload.id
          : '';
    const sessionId = rawId.trim();
    if (!SESSION_ID_RE.test(sessionId) || seenIds.has(sessionId)) continue;
    const sessionCwd = typeof payload.cwd === 'string' ? payload.cwd : '';
    if (!sessionCwd || comparablePathKey(sessionCwd) !== targetKey) continue;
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
    if (sinceMs > 0 && createdAt && createdAt < sinceMs - 5000) continue;
    seenIds.add(sessionId);
    sessions.push({
      sessionId,
      path: file,
      cwd: path.resolve(cwd || '.'),
      createdAt,
      updatedAt: Number(stat.mtimeMs) || createdAt,
    });
  }
  sessions.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt);
  const max = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
  return sessions.slice(0, max);
}
