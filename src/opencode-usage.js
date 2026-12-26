import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { usageRowsFromEvents } from './usage-index.js';

export const OPENCODE_USAGE_TOOL = 'OpenCode';
/** Agents whose local session files do not expose token/cost usage yet. */
export const EXCLUDED_USAGE_TOOLS = Object.freeze(['Embit']);

const FILE_USAGE_TOOLS = ['Claude', 'Codex', 'Pi', 'OMP'];
const SESSION_REQUIRED_COLUMNS = [
  'id', 'directory', 'model', 'cost',
  'tokens_input', 'tokens_output', 'tokens_cache_read', 'tokens_cache_write',
  'time_created', 'time_updated',
];
const SESSION_OPTIONAL_COLUMNS = ['tokens_reasoning'];
const MESSAGE_REQUIRED_COLUMNS = ['session_id', 'time_created', 'data'];
const MESSAGE_CHUNK_SIZE = 100;
const MAX_MESSAGE_ROWS = 20000;

function comparablePath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
}

function nonNegative(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

/**
 * OpenCode stores its locally computed cost (0 = free or unpriced model). A
 * zero is ambiguous, so it is reported as unknown instead of a known $0.
 */
function openCodeCost(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function modelName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 'unknown';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
      const provider = typeof parsed.providerID === 'string' ? parsed.providerID.trim() : '';
      if (id) return id.slice(0, 100);
      if (provider) return provider.slice(0, 100);
    }
  } catch {
    // Older rows store the plain model id.
  }
  return raw.trim().slice(0, 100);
}

function messageModel(data, fallback) {
  const id = typeof data?.modelID === 'string' ? data.modelID.trim() : '';
  return id ? id.slice(0, 100) : fallback;
}

/** Local OpenCode SQLite database path (overridable via OPENCODE_DB). */
export function openCodeDatabasePath(env = process.env) {
  if (env.OPENCODE_DB) return path.resolve(env.OPENCODE_DB);
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const dataHome = env.XDG_DATA_HOME ? path.resolve(env.XDG_DATA_HOME) : path.join(home, '.local', 'share');
  return path.join(dataHome, 'opencode', 'opencode.db');
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  } catch {
    return new Set();
  }
}

function sessionEvent(session) {
  const input = nonNegative(session.tokens_input);
  const output = nonNegative(session.tokens_output) + nonNegative(session.tokens_reasoning);
  const cacheRead = nonNegative(session.tokens_cache_read);
  const cacheWrite = nonNegative(session.tokens_cache_write);
  if (!input && !output && !cacheRead && !cacheWrite) return null;
  const updated = Number(session.time_updated);
  const created = Number(session.time_created);
  const at = Number.isFinite(updated) && updated > 0
    ? updated
    : Number.isFinite(created) && created > 0 ? created : null;
  return {
    at,
    model: modelName(session.model),
    input,
    output,
    cacheRead,
    cacheWrite,
    costUsd: openCodeCost(session.cost),
    estimated: true,
  };
}

/**
 * Extract one usage event from an assistant message row. Assistant message data
 * carries per-call tokens (`reasoning` is additive to `output`, so it is folded
 * into output to keep totals consistent) and the locally computed cost.
 */
function messageEvent(raw, session) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || data.role !== 'assistant') return null;
  const tokens = data.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const input = nonNegative(tokens.input);
  const output = nonNegative(tokens.output) + nonNegative(tokens.reasoning);
  const cacheRead = nonNegative(cache.read);
  const cacheWrite = nonNegative(cache.write);
  if (!input && !output && !cacheRead && !cacheWrite) return null;
  const completed = Number(data?.time?.completed);
  const created = Number(data?.time?.created);
  const at = Number.isFinite(completed) && completed > 0
    ? completed
    : Number.isFinite(created) && created > 0 ? created : null;
  return {
    at,
    model: messageModel(data, modelName(session.model)),
    input,
    output,
    cacheRead,
    cacheWrite,
    costUsd: openCodeCost(data.cost),
    estimated: true,
  };
}

/**
 * Read OpenCode usage for one project from its local SQLite database.
 *
 * Per-message rows from the `message` table give exact per-day/per-model
 * attribution. Sessions without message rows (older databases) fall back to
 * the session-level aggregate keyed by the last update time. Missing databases,
 * unexpected schemas or Node builds without node:sqlite degrade to no rows plus
 * a coverage reason instead of failing the request.
 */
export async function collectOpenCodeUsage(projectPath, env = process.env) {
  const target = comparablePath(projectPath);
  const file = openCodeDatabasePath(env);
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return { rows: [], available: false, reason: 'missing' };
  }
  if (!stat.isFile()) return { rows: [], available: false, reason: 'missing' };
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return { rows: [], available: false, reason: 'sqlite-unavailable' };
  }
  const DatabaseSync = sqlite?.DatabaseSync || sqlite?.default?.DatabaseSync;
  if (typeof DatabaseSync !== 'function') return { rows: [], available: false, reason: 'sqlite-unavailable' };
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const sessionColumns = tableColumns(db, 'session');
    if (!SESSION_REQUIRED_COLUMNS.every((name) => sessionColumns.has(name))) {
      return { rows: [], available: false, reason: 'unexpected-schema' };
    }
    const selectedColumns = [
      ...SESSION_REQUIRED_COLUMNS,
      ...SESSION_OPTIONAL_COLUMNS.filter((name) => sessionColumns.has(name)),
    ];
    const sessions = db.prepare(`SELECT ${selectedColumns.map((name) => `"${name}"`).join(', ')} FROM session`).all()
      .filter((session) => typeof session.id === 'string' && session.id
        && typeof session.directory === 'string' && session.directory
        && comparablePath(session.directory) === target);

    const eventsBySession = new Map();
    const messageColumns = tableColumns(db, 'message');
    const messageReady = MESSAGE_REQUIRED_COLUMNS.every((name) => messageColumns.has(name));
    let scannedMessages = 0;
    let incomplete = false;
    let partialSession = '';
    if (messageReady && sessions.length) {
      // ORDER BY session_id groups each session's rows so the row cutoff can
      // only split one session; that session falls back to its complete
      // session-level aggregate below instead of emitting partial totals.
      scanMessages:
      for (let index = 0; index < sessions.length; index += MESSAGE_CHUNK_SIZE) {
        if (scannedMessages >= MAX_MESSAGE_ROWS) {
          incomplete = true;
          break;
        }
        const chunk = sessions.slice(index, index + MESSAGE_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const wanted = new Set(chunk.map((session) => session.id));
        const byId = new Map(chunk.map((session) => [session.id, session]));
        const rows = db.prepare(
          `SELECT session_id, time_created, data FROM message WHERE session_id IN (${placeholders}) ORDER BY session_id, time_created`,
        ).all(...chunk.map((session) => session.id));
        for (const row of rows) {
          if (scannedMessages >= MAX_MESSAGE_ROWS) {
            incomplete = true;
            partialSession = String(row.session_id || '');
            break scanMessages;
          }
          if (!wanted.has(row.session_id)) continue;
          scannedMessages += 1;
          const session = byId.get(row.session_id);
          const event = messageEvent(row.data, session);
          if (!event) continue;
          if (event.at == null) event.at = Number(row.time_created) > 0 ? Number(row.time_created) : null;
          let list = eventsBySession.get(row.session_id);
          if (!list) {
            list = [];
            eventsBySession.set(row.session_id, list);
          }
          list.push(event);
        }
      }
    }
    if (partialSession) eventsBySession.delete(partialSession);

    const rows = [];
    for (const session of sessions) {
      const events = eventsBySession.get(session.id);
      if (events && events.length) {
        rows.push(...usageRowsFromEvents(OPENCODE_USAGE_TOOL, session.id, events));
        continue;
      }
      const fallback = sessionEvent(session);
      if (fallback) rows.push(...usageRowsFromEvents(OPENCODE_USAGE_TOOL, session.id, [fallback]));
    }
    return { rows, available: true, ...(incomplete ? { incomplete: true } : {}) };
  } catch {
    return { rows: [], available: false, reason: 'read-failed' };
  } finally {
    try {
      db?.close?.();
    } catch {
      // Closing may fail if opening never completed; nothing to clean up.
    }
  }
}

function parseStoredModel(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const name = typeof parsed.id === 'string' ? parsed.id.trim() : '';
      const provider = typeof parsed.providerID === 'string' ? parsed.providerID.trim() : '';
      if (name) return { name: name.slice(0, 120), ...(provider ? { provider: provider.slice(0, 80) } : {}) };
    }
  } catch {
    // Older rows store the plain model id.
  }
  const plain = raw.trim();
  return plain ? { name: plain.slice(0, 120) } : null;
}

/**
 * Read the model currently attached to one OpenCode session (session row, then
 * newest assistant message). Read-only; returns null when unavailable.
 */
export async function readOpenCodeSessionModel(sessionId, env = process.env) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const file = openCodeDatabasePath(env);
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return null;
  }
  const DatabaseSync = sqlite?.DatabaseSync || sqlite?.default?.DatabaseSync;
  if (typeof DatabaseSync !== 'function') return null;
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const sessionColumns = tableColumns(db, 'session');
    if (sessionColumns.has('id') && sessionColumns.has('model')) {
      const row = db.prepare('SELECT model FROM session WHERE id = ?').get(sessionId);
      const parsed = parseStoredModel(row?.model);
      if (parsed) return { ...parsed, source: 'opencode-db' };
    }
    const messageColumns = tableColumns(db, 'message');
    if (messageColumns.has('session_id') && messageColumns.has('data')) {
      const order = messageColumns.has('time_updated') ? ' ORDER BY time_updated DESC' : '';
      const rows = db.prepare(`SELECT data FROM message WHERE session_id = ?${order} LIMIT 20`).all(sessionId);
      for (const row of rows) {
        let data;
        try {
          data = JSON.parse(row.data);
        } catch {
          continue;
        }
        if (data?.role !== 'assistant') continue;
        const name = typeof data.modelID === 'string' ? data.modelID.trim() : '';
        if (!name) continue;
        const provider = typeof data.providerID === 'string' ? data.providerID.trim() : '';
        return { name: name.slice(0, 120), ...(provider ? { provider: provider.slice(0, 80) } : {}), source: 'opencode-db' };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      db?.close?.();
    } catch {
      // nothing to clean up
    }
  }
}

export function usageCoverage(openCode) {
  const available = openCode?.available === true;
  return {
    counted: [...FILE_USAGE_TOOLS, ...(available ? [OPENCODE_USAGE_TOOL] : [])],
    excluded: [...EXCLUDED_USAGE_TOOLS],
    openCode: available ? (openCode?.incomplete ? 'partial' : 'ok') : (openCode?.reason || 'unavailable'),
  };
}
