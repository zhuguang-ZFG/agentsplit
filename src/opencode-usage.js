import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { usageRowsFromEvents } from './usage-index.js';

export const OPENCODE_USAGE_TOOL = 'OpenCode';
/** Agents whose local session files do not expose token/cost usage yet. */
export const EXCLUDED_USAGE_TOOLS = Object.freeze(['Embit']);

const FILE_USAGE_TOOLS = ['Claude', 'Codex', 'Pi', 'OMP'];
const REQUIRED_COLUMNS = [
  'id', 'directory', 'model', 'cost',
  'tokens_input', 'tokens_output', 'tokens_cache_read', 'tokens_cache_write',
  'time_created', 'time_updated',
];

function comparablePath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
}

function nonNegative(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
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

/** Local OpenCode SQLite database path (overridable via OPENCODE_DB). */
export function openCodeDatabasePath(env = process.env) {
  if (env.OPENCODE_DB) return path.resolve(env.OPENCODE_DB);
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const dataHome = env.XDG_DATA_HOME ? path.resolve(env.XDG_DATA_HOME) : path.join(home, '.local', 'share');
  return path.join(dataHome, 'opencode', 'opencode.db');
}

/**
 * Read aggregated OpenCode usage for one project from its local SQLite database.
 * Missing databases, unexpected schemas or Node builds without node:sqlite
 * degrade to no rows plus a coverage reason instead of failing the request.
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
    const columns = new Set(db.prepare('PRAGMA table_info(session)').all().map((column) => column.name));
    if (!REQUIRED_COLUMNS.every((name) => columns.has(name))) {
      return { rows: [], available: false, reason: 'unexpected-schema' };
    }
    const list = db.prepare(`SELECT ${REQUIRED_COLUMNS.map((name) => `"${name}"`).join(', ')} FROM session`).all();
    const rows = [];
    for (const session of list) {
      if (typeof session.id !== 'string' || !session.id) continue;
      if (typeof session.directory !== 'string' || !session.directory) continue;
      if (comparablePath(session.directory) !== target) continue;
      const cost = Number.isFinite(Number(session.cost)) && Number(session.cost) >= 0 ? Number(session.cost) : null;
      const updated = Number(session.time_updated);
      const created = Number(session.time_created);
      const at = Number.isFinite(updated) && updated > 0 ? updated : (Number.isFinite(created) ? created : null);
      rows.push(...usageRowsFromEvents(OPENCODE_USAGE_TOOL, session.id, [{
        at,
        model: modelName(session.model),
        input: nonNegative(session.tokens_input),
        output: nonNegative(session.tokens_output),
        cacheRead: nonNegative(session.tokens_cache_read),
        cacheWrite: nonNegative(session.tokens_cache_write),
        costUsd: cost,
        estimated: false,
      }]));
    }
    return { rows, available: true };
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

export function usageCoverage(openCode) {
  const available = openCode?.available === true;
  return {
    counted: [...FILE_USAGE_TOOLS, ...(available ? [OPENCODE_USAGE_TOOL] : [])],
    excluded: [...EXCLUDED_USAGE_TOOLS],
    openCode: available ? 'ok' : (openCode?.reason || 'unavailable'),
  };
}
