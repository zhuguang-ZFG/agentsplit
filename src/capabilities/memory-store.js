import path from 'node:path';
import crypto from 'node:crypto';
import { createJsonStore } from '../store/json-store.js';
import { createProtocolError } from '../protocol.js';
import { sanitizeAuditText } from '../audit.js';

const MAX_ENTRIES = 500;
const MAX_TEXT = 2000;
const KINDS = new Set(['convention', 'pitfall', 'command', 'decision', 'failed-attempt', 'fact']);

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /gh[pousr]_[A-Za-z0-9]{16,}/,
  /github_pat_[A-Za-z0-9_]{16,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[^\s'"`]{12,}/i,
];

export function containsSecret(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(String(text || '')));
}

export function safeField(value, limit = Infinity) {
  const text = String(value || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  if (containsSecret(text) || /(?:--?(?:password|token|secret|api[-_]?key)\s+|:\/\/[^\s/]+:[^\s/]+@)/i.test(text)) return '';
  if (sanitizeAuditText(text, Infinity) !== text || text.includes('[redacted]')) return '';
  return text.slice(0, limit);
}

function projectKey(projectPath) {
  return String(projectPath || '').trim().replace(/\\/g, '/').toLowerCase() || 'default';
}

function storeFile(configDir, projectPath, scope) {
  if (scope === 'global') return path.join(configDir, 'memory', 'global.json');
  const hash = crypto.createHash('sha256').update(projectKey(projectPath)).digest('hex').slice(0, 16);
  return path.join(configDir, 'memory', `${hash}.json`);
}

function makeStore(configDir, projectPath, scope) {
  return createJsonStore({
    file: storeFile(configDir, projectPath, scope),
    version: 1,
    defaults: { projectPath: scope === 'global' ? '' : String(projectPath || ''), entries: [] },
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.entries)) {
        throw Object.assign(new Error('记忆文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      const entries = data.entries.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.text === 'string');
      return { ...data, entries };
    },
  });
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

export async function rememberMemory({ configDir, projectPath = '', scope = 'project', kind = 'fact', text, source, confidence = 1, ttlMs = 0, now = Date.now(), verification }) {
  const clean = verification ? String(text || '').trim() : normalizeText(text);
  if (!clean || clean.length > MAX_TEXT) {
    throw createProtocolError('INVALID_ARGUMENTS', `记忆内容须为 1–${MAX_TEXT} 字符`);
  }
  if (containsSecret(clean)) {
    throw createProtocolError('MEMORY_SECRET');
  }
  if (scope !== 'project' && scope !== 'global') {
    throw createProtocolError('INVALID_ARGUMENTS', '记忆 scope 只能是 project 或 global');
  }
  const normalizedKind = KINDS.has(kind) ? kind : 'fact';
  const confidenceValue = confidence === undefined || confidence === null || confidence === '' ? 1 : Number(confidence);
  const normalizedConfidence = Number.isFinite(confidenceValue) ? Math.max(0, Math.min(1, confidenceValue)) : 1;
  const key = clean.toLowerCase();
  const store = makeStore(configDir, projectPath, scope);
  const entry = await store.update((current) => {
    const cutoff = now;
    const alive = current.entries.filter((item) => !item.expiresAt || item.expiresAt > cutoff);
    const existingIndex = alive.findIndex((item) => verification
      ? item.verification?.key === verification.key
      : !item.verification && item.text.toLowerCase() === key);
    let nextEntry;
    if (existingIndex >= 0) {
      const existingConfidence = Number.isFinite(Number(alive[existingIndex].confidence)) ? Number(alive[existingIndex].confidence) : 1;
      nextEntry = {
        ...alive[existingIndex],
        confidence: Math.min(1, Math.max(0, Math.max(existingConfidence, normalizedConfidence))),
        updatedAt: new Date(now).toISOString(),
        expiresAt: ttlMs > 0 ? now + Number(ttlMs) : 0,
      };
      if (source) nextEntry.source = source;
      alive[existingIndex] = nextEntry;
    } else {
      nextEntry = {
        id: `m_${crypto.randomBytes(6).toString('hex')}`,
        kind: normalizedKind,
        text: clean,
        confidence: normalizedConfidence,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        expiresAt: ttlMs > 0 ? now + Number(ttlMs) : 0,
        projectPath: scope === 'global' ? '' : String(projectPath || ''),
        source: source && typeof source === 'object' ? { agentId: String(source.agentId || '').slice(0, 120), paneId: String(source.paneId || '').slice(0, 120), sessionId: String(source.sessionId || '').slice(0, 200) } : undefined,
      };
      alive.push(nextEntry);
    }
    if (verification) {
      // A subsequent failure invalidates the pending success for these same checks.
      const previous = nextEntry.verification;
      if (previous?.startedAt > verification.startedAt) {
        throw createProtocolError('INVALID_ARGUMENTS', '已记录更新的验收结果', 409);
      }
      nextEntry.verification = { ...verification };
      if (previous?.resolved) {
        nextEntry.verification.resolved = previous.resolved;
        delete nextEntry.verification.candidate;
      }
      if (normalizedKind === 'failed-attempt') {
        nextEntry.verification.failures = (previous?.failures || 0) + 1;
      } else if (nextEntry.verification.candidate) {
        const draft = nextEntry.verification.candidate;
        const prior = previous?.candidate;
        const retries = previous?.failures || prior?.retries;
        if (retries) {
          draft.retries = retries;
          draft.content += `\n此前同组验收曾失败 ${retries} 次，本次复验通过。\n`;
        }
        // A background recheck supplies no report. Keep the human-visible snapshot
        // unless its content changed or the publishing policy changed.
        if (prior && Boolean(prior.auto) === draft.auto && prior.relPath === draft.relPath &&
            (prior.content === draft.content || (prior.hasReport && !draft.hasReport))) {
          nextEntry.verification.candidate = prior;
        }
      }
      Object.assign(nextEntry, { text: clean, kind: normalizedKind, confidence: normalizedConfidence });
    }
    const sorted = [...alive].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, MAX_ENTRIES);
    current.entries = sorted;
    current.projectPath = scope === 'global' ? '' : String(projectPath || '');
    return current;
  });
  const saved = entry.entries.find((item) => verification
    ? item.verification?.key === verification.key
    : !item.verification && item.text.toLowerCase() === key);
  return { entry: saved, count: entry.entries.length };
}

export async function resolveMemoryCandidate({ configDir, projectPath, id, revision, publish }) {
  const resolved = publish ? 'published' : 'dismissed';
  await makeStore(configDir, projectPath, 'project').update(async (current) => {
    const entry = current.entries.find((item) => item.id === id);
    const candidate = entry?.verification?.candidate;
    if (!candidate || candidate.revision !== revision || (entry.expiresAt && entry.expiresAt <= Date.now())) {
      throw createProtocolError('INVALID_ARGUMENTS', '候选笔记已变化或已处理，请刷新记忆', 409);
    }
    if (publish) await publish(candidate);
    delete entry.verification.candidate;
    entry.verification.resolved = resolved;
    return current;
  });
  return { resolved };
}

function scoreEntry(entry, terms, queryLower, now) {
  const text = entry.text.toLowerCase();
  let score = 0;
  if (queryLower && text.includes(queryLower)) score += 30;
  for (const term of terms) {
    if (text.includes(term)) score += term.length >= 4 ? 6 : 3;
  }
  const ageDays = Math.max(0, (now - Date.parse(entry.updatedAt || entry.createdAt || 0)) / 86400000);
  score += Math.max(0, 3 - ageDays / 30);
  return score * (0.5 + (Number.isFinite(entry.confidence) ? entry.confidence : 1) * 0.5);
}

export async function recallMemory({ configDir, projectPath = '', query = '', kind, limit = 20, now = Date.now() }) {
  const queryLower = normalizeText(query).toLowerCase();
  const terms = [...new Set(queryLower.split(/[^\p{L}\p{N}_.-]+/u).map((t) => t.trim()).filter((t) => t.length >= 2))].slice(0, 20);
  const take = Math.min(100, Math.max(1, Number(limit) || 20));
  const readScope = async (scope) => {
    const data = await makeStore(configDir, projectPath, scope).read();
    return data.entries
      .filter((entry) => !entry.expiresAt || entry.expiresAt > now)
      .filter((entry) => !kind || entry.kind === kind)
      .map((entry) => ({ entry, score: queryLower ? scoreEntry(entry, terms, queryLower, now) : scoreEntry(entry, [], '', now) }))
      .filter((item) => !queryLower || item.score > 4);
  };
  const projectItems = projectPath ? await readScope('project') : [];
  const globalItems = await readScope('global');
  const combined = new Map();
  for (const item of [...projectItems, ...globalItems]) {
    if (!combined.has(item.entry.id)) combined.set(item.entry.id, item);
  }
  const results = [...combined.values()]
    .sort((a, b) => b.score - a.score || String(b.entry.updatedAt).localeCompare(String(a.entry.updatedAt)))
    .slice(0, take);
  return { entries: results.map((item) => {
    const entry = { ...item.entry, score: Math.round(item.score * 10) / 10 };
    delete entry.verification;
    return entry;
  }) };
}

export async function listMemoryEntries({ configDir, projectPath = '', now = Date.now() } = {}) {
  const collections = [];
  if (projectPath) {
    const projectData = await makeStore(configDir, projectPath, 'project').read();
    collections.push(['project', projectData.entries]);
  }
  const globalData = await makeStore(configDir, projectPath, 'global').read();
  collections.push(['global', globalData.entries]);
  const counts = { project: 0, global: 0 };
  const entries = [];
  for (const [scope, items] of collections) {
    for (const entry of items) {
      if (entry.expiresAt && Number(entry.expiresAt) <= now) continue;
      entries.push({ ...entry, scope });
      counts[scope] += 1;
    }
  }
  entries.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return { projectPath: String(projectPath || ''), entries, counts };
}

export async function deleteMemory({ configDir, projectPath = '', scope = 'project', id, now = Date.now() } = {}) {
  if (scope !== 'project' && scope !== 'global') {
    throw createProtocolError('INVALID_ARGUMENTS', '记忆 scope 只能是 project 或 global');
  }
  const entryId = String(id || '').trim();
  if (!entryId || entryId.length > 120) {
    throw createProtocolError('INVALID_ARGUMENTS', '记忆 ID 无效');
  }
  let deleted = false;
  let count = 0;
  await makeStore(configDir, projectPath, scope).update((current) => {
    const alive = current.entries.filter((item) => !item.expiresAt || item.expiresAt > now);
    const remaining = alive.filter((item) => item.id !== entryId);
    deleted = remaining.length !== alive.length;
    current.entries = remaining;
    count = remaining.length;
    return current;
  });
  return { deleted, count, scope };
}

export async function buildMemoryDigest({ configDir, projectPath, maxChars = 2200, now = Date.now() }) {
  const { entries } = await recallMemory({ configDir, projectPath, limit: 30, now });
  if (!entries.length) return '';
  const labels = { convention: '约定', pitfall: '坑', command: '有效命令', decision: '决策', 'failed-attempt': '无效尝试', fact: '事实' };
  const lines = ['## 项目记忆（来自 AgentSplit，可能过时，请结合代码核实）'];
  for (const entry of entries) {
    const prefix = `- [${labels[entry.kind] || entry.kind}] `;
    const remaining = maxChars - lines.join('\n').length - prefix.length - 1;
    if (remaining < 30) break;
    lines.push(prefix + (entry.text.length > remaining ? `${entry.text.slice(0, remaining - 1)}…` : entry.text));
  }
  return lines.join('\n');
}
