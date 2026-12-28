import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeField } from '../capabilities/memory-store.js';

const MAX_ENTRY_CHARS = 400;
const LABELS = {
  convention: '约定',
  pitfall: '坑',
  command: '有效命令',
  decision: '决策',
  'failed-attempt': '无效尝试',
  fact: '事实',
};

function projectKey(projectPath) {
  return String(projectPath || '').trim().replace(/\\/g, '/').toLowerCase() || 'default';
}

function projectFile(configDir, projectPath) {
  const hash = crypto.createHash('sha256').update(projectKey(projectPath)).digest('hex').slice(0, 16);
  return path.join(configDir, 'memory', `${hash}.json`);
}

function readEntries(file, now) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return [];
  return parsed.entries.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.text !== 'string' || !entry.text.trim()) return false;
    if (entry.expiresAt && Number(entry.expiresAt) <= now) return false;
    return true;
  });
}

/**
 * Synchronous per-project memory digest for launch hints. Reads only the
 * current project's memory file plus global entries, so one project's notes
 * never leak into another project's prompt.
 */
export function buildProjectMemoryDigestSync({ configDir, projectPath = '', maxChars = 1200, now = Date.now(), failedKeys } = {}) {
  if (!configDir) return '';
  const projectEntries = projectPath ? readEntries(projectFile(configDir, projectPath), now) : [];
  for (const entry of projectEntries) {
    if (entry.kind === 'failed-attempt' && entry.verification?.key) failedKeys?.add(entry.verification.key);
  }
  const globalEntries = readEntries(path.join(configDir, 'memory', 'global.json'), now);
  const byId = new Map();
  for (const entry of [...projectEntries, ...globalEntries]) {
    if (!byId.has(entry.id || entry.text)) byId.set(entry.id || entry.text, entry);
  }
  const entries = [...byId.values()].sort((a, b) => {
    const at = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
    const bt = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
    if (at !== bt) return at - bt;
    return (Number(b.confidence) || 1) - (Number(a.confidence) || 1);
  });
  if (!entries.length) return '';
  const lines = ['## 项目记忆（来自 AgentSplit，可能过时，请结合代码核实）'];
  for (const entry of entries) {
    const label = Object.hasOwn(LABELS, entry.kind) ? LABELS[entry.kind] : LABELS.fact;
    const text = safeField(entry.text, MAX_ENTRY_CHARS);
    if (!text) continue;
    const line = `- [${label}] ${text}`;
    if (lines.join('\n').length + line.length + 1 > maxChars) break;
    lines.push(line);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
