import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readClaudeSessionsAsync, readCodexHistory, claudeConfigDir, codexHomeDir } from './agent-sessions.js';
import { parseSessionUsage } from './session-usage.js';
import { collectOpenCodeUsage, usageCoverage } from './opencode-usage.js';
import { createJsonStore } from './store/json-store.js';
import {
  createUsageIndex,
  createUsageSeenProbe,
  USAGE_INDEX_MAX_KEYS_PER_ENTRY,
  isUsageCacheReusable,
  usageCacheKey,
  usageDay,
  usageRowsFromEvents,
} from './usage-index.js';
import {
  createSessionIndex,
  SESSION_INDEX_MAX_SNIPPETS,
  SESSION_INDEX_SNIPPET_CHARS,
  SESSION_INDEX_TOOLS,
  searchSessionIndex,
  sessionContinuation,
  sessionEntryKey,
  sessionProjectKey,
} from './session-index.js';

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
// Recall index budgets: bounded per request, refreshed automatically whenever
// session history is listed, read or searched (no opt-in switch).
const INDEX_READ_BYTES = 512 * 1024;
const INDEX_LIST_SCAN_BYTES = 2 * 1024 * 1024;
const INDEX_RECALL_SCAN_BYTES = 8 * 1024 * 1024;
const RECALL_DEFAULT_LIMIT = 8;
const RECALL_MAX_LIMIT = 20;
const RECALL_DEFAULT_SNIPPETS = 3;
const RECALL_MAX_SNIPPETS = 5;
// Providers without a safe transcript reader are reported, never faked.
const RECALL_LIMITATIONS = Object.freeze([
  Object.freeze({
    tool: 'OpenCode',
    code: 'TRANSCRIPT_UNREADABLE',
    reason: 'OpenCode keeps messages in its local SQLite store and no existing transcript reader parses them safely; session IDs are still tracked for resume, but recall indexes Claude, Codex, Pi and OMP only.',
  }),
  Object.freeze({
    tool: 'Embit',
    code: 'TRANSCRIPT_UNREADABLE',
    reason: 'Embit session metadata is tracked by the app, but its transcripts are not parsed by any existing reader; recall indexes Claude, Codex, Pi and OMP only.',
  }),
]);
function clampParam(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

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
function sessionCwdFromText(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    try {
      const row = JSON.parse(line);
      const cwd = row.cwd || row.payload?.cwd || row.session?.cwd || '';
      if (cwd) return cwd;
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return '';
}
async function readSessionText(file, size, limit) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}
function projectSessionDirNames(cwd) {
  const names = new Set();
  for (const value of [String(cwd || ''), path.resolve(String(cwd || ''))]) {
    if (!value) continue;
    for (const slug of [value.replace(/[:\\/]/g, '-'), value.replace(/[:\\/]+/g, '-')]) {
      names.add(`--${slug}--`.toLowerCase());
    }
  }
  return names;
}
async function loadPiOmpSession(file, stat, { cwd, tool, preview }) {
  let head;
  try {
    head = await readSessionText(file, stat.size, 16 * 1024);
  } catch {
    return null;
  }
  const rowCwd = sessionCwdFromText(head);
  if (typeof rowCwd !== 'string' || !path.isAbsolute(rowCwd) || path.relative(cwd, rowCwd) !== '') return null;
  let content = head;
  if (preview && stat.size > Buffer.byteLength(head, 'utf8')) {
    try {
      content = await readSessionText(file, stat.size, 256 * 1024);
    } catch {
      // Keep the header-only preview if the file disappears mid-scan.
    }
  }
  return {
    sessionId: path.basename(file, '.jsonl'),
    tool,
    path: file,
    cwd,
    createdAt: stat.birthtimeMs || stat.mtimeMs,
    updatedAt: stat.mtimeMs,
    preview: preview ? parseConversation(content).slice(-2).map((r) => r.text).join(' ').slice(0, 240) : undefined,
  };
}

async function readPiOmp(cwd, env, preview) {
  const sessions = [];
  const roots = new Set();
  const projectDirs = projectSessionDirNames(cwd);
  for (const { tool, root } of historyRoots(env)) {
    let realRoot, entries;
    try { realRoot = await fs.realpath(root); entries = await fs.readdir(realRoot, { withFileTypes: true }); } catch { continue; }
    // A custom PI_CODING_AGENT_DIR can point both tools at the same files.
    if (roots.has(realRoot)) continue;
    roots.add(realRoot);
    entries.sort((a, b) => Number(projectDirs.has(String(b.name).toLowerCase())) - Number(projectDirs.has(String(a.name).toLowerCase())));
    // OMP/Pi stores sessions in <sessions>/<project-dir>/<session>.jsonl.
    // The sibling <session-id>/ sidecar directory holds subagent logs and
    // must not be treated as a top-level session.
    const perEntry = await mapLimit(entries.slice(0, 400), 16, async (entry) => {
      const full = path.join(realRoot, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) return [full];
      if (!entry.isDirectory()) return [];
      try {
        const nested = await fs.readdir(full, { withFileTypes: true });
        const out = [];
        for (const child of nested) {
          if (child.isFile() && child.name.endsWith('.jsonl')) out.push(path.join(full, child.name));
        }
        return out;
      } catch {
        return [];
      }
    });
    const candidates = perEntry.flat();
    const validated = await mapLimit(candidates.slice(0, 2000), 16, async (file) => {
      try {
        const realFile = await fs.realpath(file);
        if (!sameOrChild(realRoot, realFile)) return null;
        const stat = await fs.stat(realFile);
        return stat.isFile() ? { file: realFile, stat } : null;
      } catch {
        return null;
      }
    });
    const files = validated.filter(Boolean).sort((a, b) => (Number(b.stat.mtimeMs) || 0) - (Number(a.stat.mtimeMs) || 0));
    // Read headers in bounded batches while preserving newest-first order and
    // the per-project 80-session cap.
    let matched = 0;
    const HEADER_BATCH = 8;
    for (let offset = 0; offset < files.length && matched < 80; offset += HEADER_BATCH) {
      const batch = files.slice(offset, offset + HEADER_BATCH);
      const loaded = await Promise.all(batch.map(({ file, stat }) => loadPiOmpSession(file, stat, { cwd, tool, preview })));
      for (const session of loaded) {
        if (!session) continue;
        if (matched >= 80) break;
        matched += 1;
        sessions.push(session);
      }
    }
  }
  return sessions;
}

function metadataFile(configDir) { return path.join(configDir, 'session-history.json'); }
function metadataStore(configDir) {
  // Unversioned on purpose: session-history.json stays `{ [sessionKey]: {...} }` with no version field.
  return createJsonStore({
    file: metadataFile(configDir),
    defaults: () => ({}),
    mode: 0o600,
    quarantine: false,
    validate: (value) => value,
  });
}
async function loadMetadata(configDir) {
  try {
    const data = await metadataStore(configDir).read();
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}
async function updateMetadata(configDir, key, patch) {
  const store = metadataStore(configDir);
  const merge = (all) => {
    const base = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    base[key] = { ...(base[key] || {}), ...patch };
    return base;
  };
  try {
    return (await store.update(merge))[key];
  } catch (err) {
    // A corrupt metadata file recovers to an empty object instead of failing the request.
    if (err?.code !== 'STORE_CORRUPT') throw err;
    await store.reset();
    return (await store.update(merge))[key];
  }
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
  const [claude, codex, piOmp] = await Promise.all([
    !tool || tool === 'Claude' ? readClaudeSessionsAsync(cwd, env, options) : [],
    !tool || tool === 'Codex' ? readCodexHistory(cwd, env, options) : [],
    !tool || tool === 'Pi' || tool === 'OMP' ? readPiOmp(cwd, env, preview) : [],
  ]);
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

// Snippets are parsed and secret-redacted before they ever reach the index.
function sessionIndexEntry(session, tail) {
  const snippets = [];
  for (const record of parseConversation(tail.text).slice(-SESSION_INDEX_MAX_SNIPPETS)) {
    const text = clean(record.text, SESSION_INDEX_SNIPPET_CHARS).trim();
    if (text) snippets.push({ role: record.role, text });
  }
  return {
    tool: session.tool,
    id: session.sessionId,
    project: String(session.cwd || ''),
    createdAt: Number(session.createdAt) || 0,
    updatedAt: Number(session.updatedAt) || 0,
    size: tail.size,
    mtimeMs: tail.mtimeMs,
    bytesRead: tail.bytesRead,
    truncated: tail.truncated,
    snippets,
    storedAt: 0,
  };
}

async function saveSessionIndexEntry(configDir, session, tail) {
  if (!configDir || !tail) return;
  try {
    const store = createSessionIndex(configDir);
    await store.load();
    store.set(sessionEntryKey(session.tool, session.path), sessionIndexEntry(session, tail));
    await store.save();
  } catch {
    // Indexing is best effort; reading one session must not fail because of it.
  }
}

// Incremental, budgeted refresh of the recall index for known history files.
async function indexSessions(sessions, env, configDir, { budgetBytes = INDEX_RECALL_SCAN_BYTES } = {}) {
  const summary = { candidates: sessions.length, scanned: 0, indexed: 0, reused: 0, unreadable: 0, limited: false, truncated: 0 };
  if (!configDir || !sessions.length) return { summary, index: null };
  const store = createSessionIndex(configDir);
  try { await store.load(); } catch { return { summary, index: null }; }
  let remaining = Math.max(0, Number(budgetBytes) || 0);
  for (const session of sessions) {
    let stat;
    try { stat = await fs.stat(session.path); } catch { summary.unreadable++; continue; }
    if (!stat.isFile()) { summary.unreadable++; continue; }
    const key = sessionEntryKey(session.tool, session.path);
    const previous = store.index.entries[key];
    if (previous && previous.tool === session.tool && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
      summary.reused++;
      if (previous.truncated) summary.truncated++;
      continue;
    }
    if (remaining <= 0) { summary.limited = true; break; }
    const limit = Math.min(INDEX_READ_BYTES, remaining);
    const tail = await sessionTail(session, env, limit);
    if (!tail) { summary.unreadable++; continue; }
    remaining -= tail.bytesRead;
    summary.scanned++;
    if (tail.truncated) summary.truncated++;
    if (store.set(key, sessionIndexEntry(session, tail))) summary.indexed++;
  }
  try { await store.save(); } catch { /* recall still answers from the last saved index */ }
  return { summary, index: store.index };
}

/**
 * Refresh the cross-session recall index for one project without an HTTP
 * request. Called by the background feature runtime and tests/maintenance.
 */
export async function refreshSessionIndex(projectPath, env = process.env, { configDir, budgetBytes = INDEX_LIST_SCAN_BYTES } = {}) {
  if (!configDir || typeof projectPath !== 'string' || !projectPath.trim()) {
    return { projectPath: '', candidates: 0, scanned: 0, indexed: 0, reused: 0, unreadable: 0, limited: false, truncated: 0 };
  }
  const cwd = path.resolve(projectPath);
  try {
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error('not a directory');
  } catch {
    return { projectPath: cwd, skipped: 'not-directory', candidates: 0, scanned: 0, indexed: 0, reused: 0, unreadable: 0, limited: false, truncated: 0 };
  }
  const sessions = await projectSessions(cwd, env);
  const { summary } = await indexSessions(sessions, env, configDir, { budgetBytes });
  return { projectPath: cwd, ...summary };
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
  if (openCode.incomplete === true) usage.incomplete = true;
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
  const endpoint = pathname.slice('/api/session-history'.length) || '/';
  // The recall tool may omit path and use the server's default project.
  const requestedPath = url.searchParams.get('path') || (endpoint === '/recall' && method === 'GET' ? defaultCwd : '');
  if (!path.isAbsolute(String(requestedPath || ''))) { sendJson(res, 400, { error: '必须指定当前工程绝对路径' }); return true; }
  const cwd = path.resolve(requestedPath);
  try { if (!(await fs.stat(cwd)).isDirectory()) throw new Error(); } catch { sendJson(res, 400, { error: '工程目录不可用' }); return true; }
  if (endpoint === '/usage' && method === 'GET') {
    const usage = await collectProjectUsage(cwd, env, { configDir, res });
    if (!res.destroyed) sendJson(res, 200, usage);
    return true;
  }
  if (endpoint === '/' && method === 'GET') {
    const indexed = await projectSessions(cwd, env, { preview: true });
    // Listing sessions is a normal app action, so it refreshes the index too.
    await indexSessions(indexed, env, configDir, { budgetBytes: INDEX_LIST_SCAN_BYTES });
    const metadata = await loadMetadata(configDir);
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
  if (endpoint === '/recall' && method === 'GET') {
    const query = clean(url.searchParams.get('q') || '', 300).trim();
    if (!query) { sendJson(res, 400, { error: '必须提供检索关键词 q', code: 'INVALID_ARGUMENTS' }); return true; }
    const tool = url.searchParams.get('tool') || '';
    if (tool && !SESSION_INDEX_TOOLS.includes(tool)) {
      const limitation = RECALL_LIMITATIONS.find((entry) => entry.tool === tool);
      sendJson(res, 400, {
        error: limitation ? limitation.reason : `不支持检索 ${tool} 会话`,
        code: 'PROVIDER_UNSUPPORTED',
        limitations: limitation ? [limitation] : RECALL_LIMITATIONS,
      });
      return true;
    }
    const limit = clampParam(url.searchParams.get('limit'), 1, RECALL_MAX_LIMIT, RECALL_DEFAULT_LIMIT);
    const maxSnippets = clampParam(url.searchParams.get('maxSnippets'), 1, RECALL_MAX_SNIPPETS, RECALL_DEFAULT_SNIPPETS);
    const candidates = await projectSessions(cwd, env, tool ? { tool } : {});
    const { summary, index } = await indexSessions(candidates, env, configDir, { budgetBytes: INDEX_RECALL_SCAN_BYTES });
    const found = searchSessionIndex(index, { project: cwd, tool, query, limit, maxSnippets });
    const metadata = await loadMetadata(configDir);
    const projectKey = sessionProjectKey(cwd);
    const sessions = found.entries.map((entry) => {
      const meta = metadata[idKey(entry.tool, entry.id)] || {};
      return {
        sessionKey: idKey(entry.tool, entry.id),
        id: entry.id,
        tool: entry.tool,
        project: entry.project,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        title: typeof meta.title === 'string' ? meta.title : '',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        favorite: meta.favorite === true,
        archived: meta.archived === true,
        continuation: sessionContinuation(entry.tool, entry.id),
        snippets: entry.snippets.map((snippet) => ({ role: snippet.role, text: clean(snippet.text, SESSION_INDEX_SNIPPET_CHARS) })),
        score: entry.score,
      };
    });
    const providers = SESSION_INDEX_TOOLS.map((name) => ({
      tool: name,
      sessions: candidates.filter((session) => session.tool === name).length,
      indexed: index ? Object.values(index.entries).filter((entry) => entry.tool === name && sessionProjectKey(entry.project) === projectKey).length : 0,
    }));
    sendJson(res, 200, {
      query,
      project: cwd,
      terms: found.terms,
      sessions,
      providers,
      limitations: RECALL_LIMITATIONS,
      index: summary,
      limited: summary.limited === true,
      truncated: summary.truncated > 0,
    });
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
    // Reading a session is another normal app action: refresh its index entry.
    await saveSessionIndexEntry(configDir, session, tail);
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
