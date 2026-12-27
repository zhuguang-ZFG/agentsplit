import crypto from 'node:crypto';
import path from 'node:path';
import { createJsonStore } from '../store/json-store.js';
import { createProtocolError } from '../protocol.js';
import { appendAudit } from '../audit.js';

const services = new Map();
const HISTORY_LIMIT = 500;
const RULES_LIMIT = 120;
const KINDS = ['error', 'auth', 'permission', 'question', 'blocked'];
const clean = (value, max = 2000) => String(value ?? '').trim().slice(0, max);

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeRuleInput(input, base = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw createProtocolError('INVALID_ARGUMENTS', '规则格式无效', 400);
  const source = { ...base, ...input };
  const name = clean(source.name, 120);
  if (!name) throw createProtocolError('INVALID_ARGUMENTS', '规则名称不能为空', 400);
  const matchInput = source.match && typeof source.match === 'object' ? source.match : {};
  const match = {
    agent: clean(matchInput.agent, 120),
    project: clean(matchInput.project, 2048),
    keyword: clean(matchInput.keyword, 200),
    kind: KINDS.includes(String(matchInput.kind || '')) ? String(matchInput.kind) : '',
  };
  const actionInput = source.actions && typeof source.actions === 'object' ? source.actions : {};
  const actions = {
    mute: actionInput.mute === true,
    system: actionInput.system !== false,
    webhook: actionInput.webhook === true,
  };
  if (!match.agent && !match.project && !match.keyword && !match.kind) {
    throw createProtocolError('INVALID_ARGUMENTS', '至少填写一个匹配条件（Agent、工程、关键词或状态）', 400);
  }
  return { name, enabled: source.enabled !== false, match, actions };
}

function matchesRule(rule, event) {
  const m = rule.match || {};
  if (!rule.enabled) return false;
  if (m.kind && m.kind !== event.kind) return false;
  if (m.agent && !String(event.agent || '').toLowerCase().includes(m.agent.toLowerCase())) return false;
  if (m.project && !String(event.project || '').toLowerCase().includes(m.project.toLowerCase())) return false;
  if (m.keyword) {
    const haystack = `${event.detail || ''} ${event.agent || ''} ${event.project || ''} ${event.kind || ''}`.toLowerCase();
    if (!haystack.includes(m.keyword.toLowerCase())) return false;
  }
  return true;
}

function eventKey(event) {
  if (event?.key) return clean(event.key, 400);
  return [event.paneId, event.createdAt, event.restarts, event.since, event.kind, event.agent, event.project, event.detail]
    .map((value) => clean(value, 300)).join('|');
}

async function createInboxService({ configDir, broadcast, webhookNotifier, logger = console }) {
  const store = createJsonStore({
    file: path.join(configDir, 'inbox-rules.json'),
    version: 1,
    defaults: () => ({ rules: [], history: [] }),
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          !Array.isArray(data.rules) || !Array.isArray(data.history)) {
        throw Object.assign(new Error('收件箱规则文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return {
        rules: data.rules.filter((item) => item && typeof item.id === 'string').slice(-RULES_LIMIT),
        history: data.history.filter((item) => item && typeof item.id === 'string').slice(0, HISTORY_LIMIT),
      };
    },
  });

  async function listRules() {
    const data = await store.read();
    return data.rules || [];
  }

  async function createRule(input) {
    const normalized = normalizeRuleInput(input);
    let created;
    await store.update((data) => {
      created = { id: makeId('inbox'), ...normalized, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      data.rules = [...(data.rules || []), created].slice(-RULES_LIMIT);
    });
    return created;
  }

  async function updateRule(id, patch) {
    let updated;
    await store.update((data) => {
      const index = (data.rules || []).findIndex((item) => item.id === id);
      if (index === -1) throw createProtocolError('NOT_FOUND', `规则不存在：${id}`, 404);
      updated = { ...normalizeRuleInput(patch, data.rules[index]), id, createdAt: data.rules[index].createdAt, updatedAt: new Date().toISOString() };
      data.rules[index] = updated;
    });
    return updated;
  }

  async function deleteRule(id) {
    let removed = null;
    await store.update((data) => {
      const index = (data.rules || []).findIndex((item) => item.id === id);
      if (index === -1) throw createProtocolError('NOT_FOUND', `规则不存在：${id}`, 404);
      removed = data.rules[index];
      data.rules.splice(index, 1);
    });
    return removed;
  }

  async function listHistory({ status = '' } = {}) {
    const data = await store.read();
    const history = data.history || [];
    if (status === 'unread') return history.filter((item) => !item.read);
    if (status === 'unresolved') return history.filter((item) => !item.resolved);
    if (status === 'resolved') return history.filter((item) => item.resolved);
    return history;
  }

  async function markHistory(id, patch = {}) {
    let updated = null;
    await store.update((data) => {
      const item = (data.history || []).find((entry) => entry.id === id);
      if (!item) throw createProtocolError('NOT_FOUND', `记录不存在：${id}`, 404);
      if (patch.read === true) item.read = true;
      if (patch.read === false) item.read = false;
      if (patch.resolved === true) { item.resolved = true; item.resolvedAt = new Date().toISOString(); }
      if (patch.resolved === false) { item.resolved = false; item.resolvedAt = ''; }
      updated = item;
    });
    return updated;
  }

  async function markAllRead() {
    let count = 0;
    await store.update((data) => {
      for (const item of data.history || []) {
        if (!item.read) { item.read = true; count += 1; }
      }
    });
    return { updated: count };
  }

  async function ingestEvent(raw) {
    const event = {
      key: eventKey(raw || {}),
      paneId: clean(raw?.paneId, 100),
      kind: KINDS.includes(raw?.kind) ? raw.kind : 'blocked',
      agent: clean(raw?.agent, 160),
      project: clean(raw?.project, 2048),
      detail: clean(raw?.detail, 1000),
      createdAt: Number(raw?.createdAt) || Date.now(),
      restarts: Number(raw?.restarts) || 0,
      since: Number(raw?.since) || 0,
    };
    // Fast path: avoid a serialized write when the event is plainly a duplicate
    // or matches no rule. The authoritative check below repeats inside
    // store.update so concurrent ingests cannot both insert the same key.
    const snapshot = await store.read();
    if ((snapshot.history || []).some((item) => item.key === event.key)) return { duplicate: true, matched: 0 };
    if (!(snapshot.rules || []).some((rule) => matchesRule(rule, event))) return { duplicate: false, matched: 0 };
    let inserted = null;
    await store.update((current) => {
      const history = current.history || [];
      if (history.some((item) => item.key === event.key)) {
        inserted = { duplicate: true, matched: 0 };
        return;
      }
      const matched = (current.rules || []).filter((rule) => matchesRule(rule, event));
      if (!matched.length) {
        // Rules changed after the unlocked precheck; evaluate atomically at write time.
        inserted = { duplicate: false, matched: 0, skipped: 'rules-changed' };
        return;
      }
      const muted = matched.some((rule) => rule.actions?.mute === true);
      const system = !muted && matched.some((rule) => rule.actions?.system !== false);
      const webhook = !muted && matched.some((rule) => rule.actions?.webhook === true);
      const entry = {
        id: makeId('inboxevt'), ...event, ruleIds: matched.map((rule) => rule.id),
        ruleNames: matched.map((rule) => rule.name), muted, system, webhook,
        read: muted, resolved: false, at: new Date().toISOString(), resolvedAt: '',
      };
      current.history = [entry, ...history].slice(0, HISTORY_LIMIT);
      inserted = { duplicate: false, matched: matched.length, muted, system, webhook, entry };
    });
    if (!inserted || !inserted.entry) return inserted || { duplicate: false, matched: 0 };
    const { entry, matched, muted, system, webhook } = inserted;
    if (!muted) {
      try { broadcast?.({ type: 'inbox-rule', event: entry, system }); } catch { /* best effort */ }
      if (webhook && webhookNotifier?.notify) {
        try {
          await webhookNotifier.notify({
            type: 'inbox-rule',
            title: `待处理事项：${entry.agent || entry.paneId}`,
            body: `${entry.project || ''}${entry.detail ? ` · ${entry.detail}` : ''}`.slice(0, 500),
            paneId: entry.paneId,
          });
        } catch (error) {
          logger.warn?.(`[agentsplit] inbox webhook failed: ${error?.message || error}`);
        }
      }
    }
    try {
      await appendAudit(configDir, {
        actor: 'system', method: 'INBOX_RULE', route: 'inbox:event', status: 200, result: 'ok',
        project: entry.project || undefined, target: entry.ruleNames.join(',').slice(0, 120),
        summary: `${entry.kind} · ${entry.agent || entry.paneId}${muted ? ' · muted' : ''}`,
      });
    } catch { /* audit is best effort */ }
    return { duplicate: false, matched, muted, system, webhook, event: entry };
  }

  return {
    listRules, createRule, updateRule, deleteRule,
    listHistory, markHistory, markAllRead, ingestEvent,
    status: () => ({ rules: store.file }),
  };
}

function serviceFor(configDir) {
  const service = services.get(configDir);
  if (!service) throw createProtocolError('INBOX_NOT_READY', '收件箱规则服务尚未启动', 503);
  return service;
}

export const routes = [
  { method: 'GET', path: '/api/inbox/rules', handler: async ({ configDir }) => ({ rules: await serviceFor(configDir).listRules() }) },
  { method: 'POST', path: '/api/inbox/rules', handler: async ({ configDir, body }) => ({ status: 201, data: { rule: await serviceFor(configDir).createRule(body) } }) },
  { method: 'PATCH', path: '/api/inbox/rules/:id', handler: async ({ configDir, params, body }) => ({ rule: await serviceFor(configDir).updateRule(params.id, body) }) },
  { method: 'DELETE', path: '/api/inbox/rules/:id', handler: async ({ configDir, params }) => ({ ok: true, rule: await serviceFor(configDir).deleteRule(params.id) }) },
  { method: 'GET', path: '/api/inbox/history', handler: async ({ configDir, query }) => ({ history: await serviceFor(configDir).listHistory({ status: query.get('status') || '' }) }) },
  { method: 'POST', path: '/api/inbox/history/read-all', handler: async ({ configDir }) => serviceFor(configDir).markAllRead() },
  { method: 'POST', path: '/api/inbox/history/:id', handler: async ({ configDir, params, body }) => ({ entry: await serviceFor(configDir).markHistory(params.id, body) }) },
  { method: 'POST', path: '/api/inbox/events', handler: async ({ configDir, body }) => serviceFor(configDir).ingestEvent(body) },
];

export async function start({ configDir, broadcast, webhookNotifier, logger = console } = {}) {
  if (!configDir || services.has(configDir)) return () => {};
  const service = await createInboxService({ configDir, broadcast, webhookNotifier, logger });
  services.set(configDir, service);
  return () => { if (services.get(configDir) === service) services.delete(configDir); };
}
