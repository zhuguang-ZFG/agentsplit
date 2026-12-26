import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readClaudeSessions, readCodexHistory, claudeConfigDir, codexHomeDir } from './agent-sessions.js';
import { parseSessionUsage } from './session-usage.js';
import { collectOpenCodeUsage, usageCoverage } from './opencode-usage.js';
import { writeFileAtomic } from './file-store.js';
import {
  createUsageIndex,
  createUsageSeenProbe,
  USAGE_INDEX_MAX_KEYS_PER_ENTRY,
  isUsageCacheReusable,
  usageCacheKey,
  usageDay,
  usageRowsFromEvents,
} from './usage-index.js';

const MAX_SESSIONS = 80;
const MAX_FILE_BYTES = 1024 * 1024;
const USAGE_FILE_BYTES = 2 * MAX_FILE_BYTES;
const USAGE_SCAN_BYTES = 32 * MAX_FILE_BYTES;
const MAX_TEXT = 16000;
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\b(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^\s"']{8,}/gi;
const clean = (value, limit = MAX_TEXT) => String(value ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  .replace(SECRET_RE, '[已隐藏敏感值]')
  .slice(0, limit);
const idKey = (tool, id) => `${tool}:${id}`;
const metadataQueues = new Map();
function homeDir(env) { return path.resolve(env?.USERPROFILE || env?.HOME || os.homedir()); }
function historyRoots(env) {
  const home = homeDir(env);
  const piDir = env?.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : path.join(home, '.pi', 'agent');
  const profile = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(env?.OMP_PROFILE || '') ? env.OMP_PROFILE : '';
  const ompDir = env?.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : (profile ? path.join(home, '.omp', 'profiles', profile, 'agent') : path.join(home, '.omp', 'agent'));
  return [{ tool: 'Pi', root: path.join(piDir, 'sessions') }, { tool: 'OMP', root: path.join(ompDir, 'sessions') }];
}
function sameOrChild(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
async function readPiOmp(cwd, env, preview) {
  const sessions = [];
  const roots = new Set();
  for (const { tool, root } of historyRoots(env)) {
    let realRoot, entries;
    try { realRoot = await fs.realpath(root); entries = await fs.readdir(realRoot, { withFileTypes: true }); } catch { continue; }
    // A custom PI_CODING_AGENT_DIR can point both tools at the same files.
    if (roots.has(realRoot)) continue;
    roots.add(realRoot);
    const files = [];
    for (const entry of entries.slice(0, 80)) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path.join(realRoot, entry.name));
      else if (entry.isDirectory()) {
        try { const nested = await fs.readdir(path.join(realRoot, entry.name), { withFileTypes: true }); for (const child of nested.slice(0, 80)) if (child.isFile() && child.name.endsWith('.jsonl')) files.push(path.join(realRoot, entry.name, child.name)); } catch {}
      }
      if (files.length >= 80) break;
    }
    for (const file of files.slice(0, 80)) {
      let realFile, stat, content;
      try { realFile = await fs.realpath(file); if (!sameOrChild(realRoot, realFile)) continue; stat = await fs.stat(realFile); if (!stat.isFile()) continue; const handle = await fs.open(realFile, 'r'); try { const b = Buffer.alloc(Math.min(stat.size, 256 * 1024)); const { bytesRead } = await handle.read(b, 0, b.length, 0); content = b.subarray(0, bytesRead).toString('utf8'); } finally { await handle.close(); } } catch { continue; }
      let rowCwd = '';
      for (const line of content.split(/\r?\n/)) { try { const r = JSON.parse(line); rowCwd = r.cwd || r.payload?.cwd || r.session?.cwd || ''; } catch {} if (rowCwd) break; }
      if (typeof rowCwd !== 'string' || !path.isAbsolute(rowCwd) || path.relative(cwd, rowCwd) !== '') continue;
      sessions.push({
        sessionId: path.basename(file, '.jsonl'), tool, path: realFile, cwd,
        createdAt: stat.birthtimeMs || stat.mtimeMs, updatedAt: stat.mtimeMs,
        preview: preview ? parseConversation(content).slice(-2).map((r) => r.text).join(' ').slice(0, 240) : undefined,
      });
    }
  }
  return sessions;
}

function metadataFile(configDir) { return path.join(configDir, 'session-history.json'); }
async function loadMetadata(configDir) {
  try {
    const data = JSON.parse(await fs.readFile(metadataFile(configDir), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch { return {}; }
}
async function saveMetadata(configDir, value) {
  await fs.mkdir(configDir, { recursive: true });
  // Atomic temp + retrying rename (Windows EPERM/EBUSY), with 0600 permissions.
  await writeFileAtomic(metadataFile(configDir), JSON.stringify(value), { mode: 0o600 });
}
async function updateMetadata(configDir, key, patch) {
  const previous = metadataQueues.get(configDir) || Promise.resolve();
  const next = previous.then(async () => { const all = await loadMetadata(configDir); all[key] = { ...(all[key] || {}), ...patch }; await saveMetadata(configDir, all); return all[key]; });
  const queued = next.catch(() => {});
  metadataQueues.set(configDir, queued);
  try { return await next; } finally { if (metadataQueues.get(configDir) === queued) metadataQueues.delete(configDir); }
}
function sessionText(record) {
  const message = record?.message || record?.payload?.message;
  const content = message?.content ?? record?.payload?.content ?? record?.content ?? record?.text ?? '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('\n');
}
async function projectSessions(cwd, env, { tool, preview = false } = {}) {
  const options = { limit: MAX_SESSIONS };
  const [codex, piOmp] = await Promise.all([
    !tool || tool === 'Codex' ? readCodexHistory(cwd, env, options) : [],
    !tool || tool === 'Pi' || tool === 'OMP' ? readPiOmp(cwd, env, preview) : [],
  ]);
  const claude = !tool || tool === 'Claude' ? readClaudeSessions(cwd, env, options) : [];
  return [
    ...claude.map((s) => ({ ...s, tool: 'Claude' })),
    ...codex.map((s) => ({ ...s, tool: 'Codex' })),
    ...piOmp.filter((s) => !tool || s.tool === tool),
  ].sort((a, b) => b.updatedAt - a.updatedAt);
}

// Only server-indexed files inside the tool's own history root may be read.
async function sessionTail(session, env, limit) {
  const root = session.tool === 'Claude' ? path.join(claudeConfigDir(env), 'projects')
    : session.tool === 'Codex' ? path.join(codexHomeDir(env), 'sessions')
      : historyRoots(env).find((entry) => entry.tool === session.tool).root;
  try {
    const [realRoot, file] = await Promise.all([fs.realpath(root), fs.realpath(session.path)]);
    if (!sameOrChild(realRoot, file)) return null;
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      const buffer = Buffer.alloc(Math.min(stat.size, limit));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, stat.size - buffer.length);
      return {
        text: buffer.toString('utf8', 0, bytesRead),
        bytesRead,
        truncated: bytesRead < stat.size,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } finally { await handle.close(); }
  } catch { return null; }
}

async function sessionPreview(session, env) {
  const tail = await sessionTail(session, env, 128 * 1024);
  if (!tail) return '';
  return parseConversation(tail.text).slice(-20).map((row) => row.text).join(' ').slice(0, 8000);
}

async function projectUsage(sessions, env, res, configDir) {
  let store = configDir ? createUsageIndex(configDir) : null;
  if (store) {
    // The cache is an optimization: an unreadable index must never fail the request.
    try { await store.load(); } catch { store = null; }
  }
  const seen = new Set();
  const rows = [];
  let remaining = USAGE_SCAN_BYTES;
  let scanned = 0, truncated = 0, unreadable = 0;
  for (const session of sessions.slice(0, MAX_SESSIONS)) {
    if (remaining <= 0 || res.destroyed) break;
    const limit = Math.min(USAGE_FILE_BYTES, remaining);
    const cacheKey = store ? usageCacheKey(session.tool, session.path) : '';
    let cached = store ? store.index.entries[cacheKey] : null;
    if (cached) {
      let stat = null;
      try { stat = await fs.stat(session.path); } catch { stat = null; }
      const reusable = stat?.isFile()
        && isUsageCacheReusable(cached, { tool: session.tool, size: stat.size, mtimeMs: stat.mtimeMs, limit })
        // Claude replays are deduped across sessions: reuse only when no earlier session claimed a key.
        && !cached.keys.some((key) => seen.has(key));
      if (reusable) {
        // Charge the bytes a live read would have consumed so budget accounting stays identical.
        remaining -= Math.min(cached.size, limit);
        scanned++;
        if (cached.truncated) truncated++;
        for (const key of cached.keys) seen.add(key);
        for (const row of cached.rows) rows.push(row);
        continue;
      }
    }
    const tail = await sessionTail(session, env, limit);
    if (!tail) { unreadable++; continue; }
    remaining -= tail.bytesRead;
    scanned++;
    if (tail.truncated) truncated++;
    const probe = createUsageSeenProbe(seen);
    // Aggregate before returning: no conversation, source paths or raw events in this response.
    const events = parseSessionUsage(session.tool, tail.text, { truncated: tail.truncated, seen: probe });
    const fileRows = usageRowsFromEvents(session.tool, session.sessionId, events);
    for (const row of fileRows) rows.push(row);
    // Rows suppressed by an earlier session depend on scan order; keep the previous entry for those.
    if (store && probe.skipped === 0 && probe.keys.length <= USAGE_INDEX_MAX_KEYS_PER_ENTRY) {
      store.set(cacheKey, { tool: session.tool, size: tail.size, mtimeMs: tail.mtimeMs,
        bytesRead: tail.bytesRead, truncated: tail.truncated, rows: fileRows, keys: probe.keys, updatedAt: 0 });
    }
  }
  const usage = { rows, scanned, truncated, unreadable, limited: scanned + unreadable < sessions.length || sessions.length >= MAX_SESSIONS,
    today: usageDay(Date.now()) };
  if (store && !res.destroyed) {
    // Atomic, serialized and merged with concurrent writers; failures only skip the cache update.
    try { await store.save(); } catch { /* usage reporting must still answer 200 */ }
  }
  return usage;
}

/** Collect aggregated usage rows for a project without requiring an HTTP response. */
export async function collectProjectUsage(projectPath, env = process.env, { configDir, res = { destroyed: false } } = {}) {
  const cwd = path.resolve(projectPath);
  const indexed = await projectSessions(cwd, env);
  const usage = await projectUsage(indexed, env, res, configDir);
  const openCode = res.destroyed ? { rows: [], available: false, reason: 'aborted' } : await collectOpenCodeUsage(cwd, env);
  if (openCode.rows.length) usage.rows.push(...openCode.rows);
  usage.coverage = usageCoverage(openCode);
  return usage;
}

function parseConversation(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.length > 256 * 1024) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const role = r?.message?.role || r?.payload?.role || r?.payload?.message?.role || r?.role || (r?.type === 'user' || r?.type === 'assistant' ? r.type : (r?.type === 'event_msg' && r?.payload?.message ? 'assistant' : ''));
    if (role !== 'user' && role !== 'assistant') continue;
    const body = clean(sessionText(r), 4000).trim();
    if (body) rows.push({ role, text: body });
  }
  return rows.slice(-100);
}

export async function handleSessionHistory({ pathname, method, url, req, res, env, configDir, defaultCwd, sendJson, readJsonBody }) {
  if (pathname !== '/api/session-history' && !pathname.startsWith('/api/session-history/')) return false;
  const requestedPath = url.searchParams.get('path') || '';
  if (!path.isAbsolute(requestedPath)) { sendJson(res, 400, { error: '必须指定当前工程绝对路径' }); return true; }
  const cwd = path.resolve(requestedPath);
  try { if (!(await fs.stat(cwd)).isDirectory()) throw new Error(); } catch { sendJson(res, 400, { error: '工程目录不可用' }); return true; }
  const endpoint = pathname.slice('/api/session-history'.length) || '/';
  if (endpoint === '/usage' && method === 'GET') {
    const usage = await collectProjectUsage(cwd, env, { configDir, res });
    if (!res.destroyed) sendJson(res, 200, usage);
    return true;
  }
  if (endpoint === '/' && method === 'GET') {
    const [indexed, metadata] = await Promise.all([projectSessions(cwd, env, { preview: true }), loadMetadata(configDir)]);
    const query = clean(url.searchParams.get('q') || '', 200).toLocaleLowerCase();
    const tool = url.searchParams.get('tool')?.toLowerCase();
    const sessions = [];
    for (const entry of indexed.slice(0, MAX_SESSIONS)) {
      if (tool && entry.tool.toLowerCase() !== tool) continue;
      const { sessionId: id, tool: name, createdAt, updatedAt, preview } = entry;
      const session = { id, tool: name, project: cwd, createdAt, updatedAt, preview, ...(metadata[idKey(name, id)] || {}) };
      if (query) {
        const haystack = [id, name, session.title, ...(session.tags || []), preview].join(' ').toLocaleLowerCase();
        if (!haystack.includes(query)) {
          const text = await sessionPreview(entry, env);
          if (!text.toLocaleLowerCase().includes(query)) continue;
          session.preview = text;
        }
      }
      sessions.push(session);
    }
    sendJson(res, 200, { sessions });
    return true;
  }
  if (endpoint === '/detail' && method === 'GET') {
    const id = clean(url.searchParams.get('id') || '', 200);
    const tool = url.searchParams.get('tool') || '';
    if (!id || !['Claude', 'Codex', 'Pi', 'OMP'].includes(tool)) { sendJson(res, 400, { error: '无效会话标识' }); return true; }
    const session = (await projectSessions(cwd, env, { tool })).find((entry) => entry.sessionId === id);
    if (!session) { sendJson(res, 404, { error: '会话不存在或不属于当前工程' }); return true; }
    const tail = await sessionTail(session, env, MAX_FILE_BYTES);
    if (!tail) { sendJson(res, 404, { error: '会话文件不可用或路径不可信' }); return true; }
    const records = parseConversation(tail.text);
    sendJson(res, 200, { id, tool, records, truncated: tail.truncated }); return true;
  }
  if (endpoint === '/metadata' && method === 'POST') {
    const body = (await readJsonBody(req)) || {};
    const id = clean(body.id || '', 200), tool = body.tool;
    if (!id || !['Claude', 'Codex', 'Pi', 'OMP'].includes(tool)) { sendJson(res, 400, { error: '无效会话标识' }); return true; }
    const exists = (await projectSessions(cwd, env, { tool })).some((entry) => entry.sessionId === id);
    if (!exists) { sendJson(res, 404, { error: '会话不存在或不属于当前工程' }); return true; }
    const key = idKey(tool, id);
    const patch = {};
    if (body.favorite !== undefined) patch.favorite = Boolean(body.favorite);
    if (body.archived !== undefined) patch.archived = Boolean(body.archived);
    if (Array.isArray(body.tags)) patch.tags = body.tags.slice(0, 20).map((v) => clean(v, 40)).filter(Boolean);
    if (body.title !== undefined) patch.title = clean(body.title, 120);
    const updated = await updateMetadata(configDir, key, patch);
    sendJson(res, 200, updated); return true;
  }
  sendJson(res, 404, { error: '不支持的会话历史操作' }); return true;
}
