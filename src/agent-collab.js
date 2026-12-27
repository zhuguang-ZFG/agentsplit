import crypto from 'node:crypto';
import path from 'node:path';
import { createJsonStore } from './store/json-store.js';
import { createProtocolError } from './protocol.js';
import { sanitizeAuditText } from './audit.js';

const MAX_MESSAGES = 500;
const KINDS = new Set(['handoff', 'question', 'answer', 'result', 'blocker', 'cancel', 'note']);

function storeFor(configDir) {
  if (!configDir) throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录');
  return createJsonStore({
    file: path.join(configDir, 'agent-collab.json'),
    version: 1,
    defaults: { version: 1, revision: 0, messages: [] },
    validate(raw) {
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.messages)) {
        throw Object.assign(new Error('协作消息文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return {
        version: 1,
        revision: Number.isFinite(raw.revision) ? Math.max(0, Math.trunc(raw.revision)) : 0,
        messages: raw.messages.filter((item) => item && typeof item.id === 'string').slice(-MAX_MESSAGES),
      };
    },
  });
}

function cleanString(value, max = 2000) {
  return sanitizeAuditText(value, max);
}

function cleanList(value, maxItems = 40, maxLen = 300) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => cleanString(item, maxLen)).filter(Boolean).slice(0, maxItems);
}

function cleanArtifacts(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (!item || typeof item !== 'object') return null;
    const name = cleanString(item.name, 160);
    const ref = cleanString(item.path || item.url || item.ref, 1000);
    if (!name && !ref) return null;
    return { name, ref, description: cleanString(item.description, 300) };
  }).filter(Boolean).slice(0, 20);
}

export function normalizeCollabMessage(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw createProtocolError('INVALID_ARGUMENTS', '消息格式无效');
  const kind = KINDS.has(raw.kind) ? raw.kind : 'handoff';
  const to = cleanString(raw.to, 120);
  const from = cleanString(raw.from, 120) || 'agent';
  const goal = cleanString(raw.goal, 600);
  const summary = cleanString(raw.summary || raw.text, 3000);
  if (!to) throw createProtocolError('INVALID_ARGUMENTS', '缺少接收方 to');
  if (!goal && !summary) throw createProtocolError('INVALID_ARGUMENTS', '消息需要 goal 或 summary');
  return {
    id: `msg_${crypto.randomBytes(8).toString('hex')}`,
    createdAt: new Date(now).toISOString(),
    at: now,
    from,
    to,
    kind,
    goal,
    summary,
    files: cleanList(raw.files, 80, 400),
    acceptance: cleanList(raw.acceptance, 20, 300),
    artifacts: cleanArtifacts(raw.artifacts),
    blockers: cleanList(raw.blockers, 20, 300),
    replyTo: cleanString(raw.replyTo, 80) || null,
    status: 'unread',
  };
}

export async function sendAgentMessage(configDir, input) {
  const message = normalizeCollabMessage(input);
  const data = await storeFor(configDir).update((current) => {
    current.messages.push(message);
    if (current.messages.length > MAX_MESSAGES) current.messages = current.messages.slice(-MAX_MESSAGES);
    current.revision += 1;
    return current;
  });
  return { ok: true, message, revision: data.revision };
}

export async function listAgentMessages(configDir, { to = '', from = '', status = '', limit = 50 } = {}) {
  const data = await storeFor(configDir).read();
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const messages = data.messages
    .filter((item) => (!to || item.to === to) && (!from || item.from === from) && (!status || item.status === status))
    .slice(-cap)
    .reverse();
  return { ok: true, revision: data.revision, messages, unread: data.messages.filter((item) => item.status === 'unread').length };
}

export async function ackAgentMessage(configDir, id) {
  const target = cleanString(id, 80);
  if (!target) throw createProtocolError('INVALID_ARGUMENTS', '缺少消息 id');
  let found = null;
  const data = await storeFor(configDir).update((current) => {
    const message = current.messages.find((item) => item.id === target);
    if (!message) return current;
    message.status = 'acked';
    message.ackedAt = new Date().toISOString();
    found = message;
    current.revision += 1;
    return current;
  });
  if (!found) throw createProtocolError('MESSAGE_NOT_FOUND', `消息不存在：${target}`, 404);
  return { ok: true, message: found, revision: data.revision };
}

export async function clearAckedMessages(configDir, { to = '' } = {}) {
  let removed = 0;
  const data = await storeFor(configDir).update((current) => {
    const next = current.messages.filter((item) => item.status !== 'acked' || (to && item.to !== to));
    removed = current.messages.length - next.length;
    if (removed) {
      current.messages = next;
      current.revision += 1;
    }
    return current;
  });
  return { ok: true, removed, revision: data.revision };
}
