import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { renameWithRetry, serializeFileMutation, writeFileAtomic } from './file-store.js';

const OUTBOX_VERSION = 1;
const EVENT_TEXT_LIMITS = {
  type: 60,
  paneId: 200,
  paneTitle: 300,
  agent: 200,
  projectPath: 2048,
  cwd: 2048,
  title: 160,
  body: 1000,
  timestamp: 64,
};

function emptyData() {
  return { version: OUTBOX_VERSION, revision: 0, entries: [] };
}

/**
 * Keep only the fields the webhook payload builder reads. URLs, tokens and any
 * other caller-supplied values are intentionally never persisted.
 */
function sanitizeEvent(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const event = {};
  for (const [key, limit] of Object.entries(EVENT_TEXT_LIMITS)) {
    const value = source[key];
    if (typeof value !== 'string' || !value) continue;
    event[key] = value.slice(0, limit);
  }
  if (Number.isInteger(source.exitCode)) event.exitCode = source.exitCode;
  return event;
}

function eventKey(event) {
  return [event.type || '', event.paneId || '', event.title || '', event.body || '', event.exitCode ?? ''].join('\u0000');
}

function cloneEntry(entry) {
  return { ...entry, event: { ...entry.event } };
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  const event = sanitizeEvent(raw.event);
  const enqueuedAt = Number.isFinite(raw.enqueuedAt) ? raw.enqueuedAt : 0;
  return {
    id: raw.id,
    event,
    enqueuedAt,
    attempts: Number.isSafeInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
    maxAttempts: Number.isSafeInteger(raw.maxAttempts) && raw.maxAttempts >= 1 ? raw.maxAttempts : 1,
    nextAttemptAt: Number.isFinite(raw.nextAttemptAt) ? raw.nextAttemptAt : enqueuedAt,
    state: raw.state === 'dead' ? 'dead' : 'pending',
    lastError: typeof raw.lastError === 'string' ? raw.lastError.slice(0, 500) : null,
    lastAttemptAt: Number.isFinite(raw.lastAttemptAt) ? raw.lastAttemptAt : null,
    lastStatus: Number.isInteger(raw.lastStatus) ? raw.lastStatus : null,
  };
}

/** Deterministic exponential backoff: min(maxMs, baseMs * 2^(attempts-1)) for attempts >= 1. */
export function backoffDelayMs(attempts, { baseMs = 30000, maxMs = 300000 } = {}) {
  const count = Number.isFinite(attempts) ? Math.max(1, Math.floor(attempts)) : 1;
  const base = Number.isFinite(baseMs) ? Math.max(0, baseMs) : 30000;
  const cap = Number.isFinite(maxMs) ? Math.max(0, maxMs) : 300000;
  return Math.min(cap, base * 2 ** (count - 1));
}

/**
 * Durable webhook retry queue. Every mutation is serialized per file path and
 * persisted atomically, so a crash or restart resumes the pending entries.
 */
export function createWebhookOutbox({
  file,
  logger = console,
  maxEntries = 500,
  maxAttempts = 5,
  baseMs = 30000,
  maxMs = 300000,
  now = Date.now,
} = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('webhook outbox 需要文件路径');
  const limitEntries = Math.max(1, Math.floor(Number(maxEntries) || 500));
  const limitAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 5));
  const clock = typeof now === 'function' ? now : Date.now;

  let data = emptyData();
  let loaded = false;
  let loading = null;
  let draining = null;

  const backoff = (attempts) => backoffDelayMs(attempts, { baseMs, maxMs });

  async function readOutboxFile() {
    let raw;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { corrupt: false, revision: 0, entries: [] };
      throw error;
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      return { corrupt: true, error };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { corrupt: true, error: new Error('outbox 结构不合法') };
    }
    if (value.version !== OUTBOX_VERSION) {
      return { corrupt: true, error: new Error(`不支持的 outbox 版本：${value.version}`) };
    }
    if (!Array.isArray(value.entries)) {
      return { corrupt: true, error: new Error('outbox entries 不是数组') };
    }
    const entries = [];
    for (const item of value.entries) {
      const entry = normalizeEntry(item);
      if (entry) entries.push(entry);
    }
    return {
      corrupt: false,
      revision: Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0,
      entries: entries.slice(-limitEntries),
    };
  }

  async function quarantineFile(error) {
    const stamp = new Date(clock()).toISOString().replace(/[:.]/g, '-');
    const target = `${file}.corrupt-${stamp}-${process.pid}`;
    try {
      await renameWithRetry(file, target);
      logger?.warn?.(`[agentsplit] webhook outbox 文件损坏，已隔离为 ${target}：${error?.message || error}`);
    } catch (renameError) {
      logger?.warn?.(`[agentsplit] webhook outbox 文件损坏且隔离失败：${renameError?.message || renameError}`);
    }
  }

  async function persist() {
    const content = `${JSON.stringify({ version: OUTBOX_VERSION, revision: data.revision, entries: data.entries }, null, 2)}\n`;
    await writeFileAtomic(file, content);
    if (process.platform !== 'win32') await fsp.chmod(file, 0o600).catch(() => {});
  }

  async function init() {
    if (loaded) return;
    if (!loading) {
      loading = serializeFileMutation(file, async () => {
        if (loaded) return;
        let outcome;
        try {
          outcome = await readOutboxFile();
        } catch (error) {
          logger?.warn?.(`[agentsplit] webhook outbox 读取失败，按空队列启动：${error?.message || error}`);
          data = emptyData();
          loaded = true;
          return;
        }
        if (outcome.corrupt) {
          await quarantineFile(outcome.error);
          data = emptyData();
        } else {
          data = { version: OUTBOX_VERSION, revision: outcome.revision, entries: outcome.entries };
        }
        loaded = true;
      }).finally(() => {
        loading = null;
      });
    }
    await loading;
  }

  function commit() {
    data.revision += 1;
    return persist();
  }

  function updateEntry(id, mutate) {
    return serializeFileMutation(file, async () => {
      const entry = data.entries.find((item) => item.id === id);
      if (!entry) return false;
      if (!mutate(entry)) return false;
      await commit();
      return true;
    });
  }

  async function enqueue(event, { error, status } = {}) {
    await init();
    const safeEvent = sanitizeEvent(event);
    const key = eventKey(safeEvent);
    const at = clock();
    return serializeFileMutation(file, async () => {
      const existing = data.entries.find((entry) => (entry.state === 'pending' || entry.state === 'dead') && eventKey(entry.event) === key);
      if (existing) return { queued: true, existing: true, entry: cloneEntry(existing) };
      while (data.entries.length >= limitEntries) {
        const dead = data.entries.filter((entry) => entry.state === 'dead');
        if (!dead.length) return { queued: false, reason: 'outbox-full' };
        const oldest = dead.reduce((pick, entry) => (entry.enqueuedAt < pick.enqueuedAt ? entry : pick));
        data.entries = data.entries.filter((entry) => entry !== oldest);
      }
      const entry = {
        id: `whk_${crypto.randomUUID()}`,
        event: safeEvent,
        enqueuedAt: at,
        attempts: 0,
        maxAttempts: limitAttempts,
        nextAttemptAt: at,
        state: 'pending',
        lastError: typeof error === 'string' && error ? error.slice(0, 500) : null,
        lastAttemptAt: at,
        lastStatus: Number.isInteger(status) ? status : null,
      };
      data.entries.push(entry);
      await commit();
      return { queued: true, existing: false, entry: cloneEntry(entry) };
    });
  }

  async function list() {
    await init();
    return data.entries.map(cloneEntry);
  }

  async function pendingCount() {
    await init();
    return data.entries.filter((entry) => entry.state === 'pending').length;
  }

  async function retry(id) {
    await init();
    const at = clock();
    return serializeFileMutation(file, async () => {
      const entry = data.entries.find((item) => item.id === id);
      if (!entry) return { retried: false, reason: 'not-found' };
      entry.state = 'pending';
      entry.attempts = 0;
      entry.nextAttemptAt = at;
      entry.maxAttempts = Math.max(1, entry.maxAttempts || limitAttempts);
      await commit();
      return { retried: true, entry: cloneEntry(entry) };
    });
  }

  async function purgeDead() {
    await init();
    return serializeFileMutation(file, async () => {
      const before = data.entries.length;
      data.entries = data.entries.filter((entry) => entry.state !== 'dead');
      const removed = before - data.entries.length;
      if (removed > 0) await commit();
      return { removed };
    });
  }

  function drain(send) {
    if (typeof send !== 'function') return Promise.reject(new TypeError('drain 需要 send 函数'));
    if (draining) return draining;
    draining = (async () => {
      await init();
      const summary = { processed: 0, delivered: 0, failed: 0, skipped: 0, dead: 0 };
      const due = () => {
        const at = clock();
        return data.entries.find((entry) => entry.state === 'pending' && Number(entry.nextAttemptAt) <= at);
      };
      let entry = due();
      while (entry) {
        const id = entry.id;
        let result;
        try {
          result = await send(cloneEntry(entry));
        } catch (error) {
          result = { ok: false, error: String(error?.message || error) };
        }
        summary.processed += 1;
        if (result?.ok) {
          await updateEntry(id, (current) => {
            const index = data.entries.indexOf(current);
            if (index === -1) return false;
            data.entries.splice(index, 1);
            return true;
          });
          summary.delivered += 1;
        } else if (result?.skipped) {
          // A skipped delivery (webhook disabled/removed) still consumes an attempt,
          // otherwise the entry would stay pending forever and never become dead.
          const attemptAt = clock();
          const reason = String(result.reason || 'skipped').slice(0, 500);
          let becameDead = false;
          const changed = await updateEntry(id, (current) => {
            if (current.state !== 'pending') return false;
            current.attempts += 1;
            current.lastAttemptAt = attemptAt;
            current.lastError = reason;
            current.lastStatus = null;
            if (current.attempts >= current.maxAttempts) {
              current.state = 'dead';
              becameDead = true;
            } else {
              current.nextAttemptAt = clock() + Math.max(1, backoff(current.attempts));
            }
            return true;
          });
          if (changed) {
            summary.skipped += 1;
            if (becameDead) summary.dead += 1;
          }
        } else {
          const attemptAt = clock();
          const status = Number.isInteger(result?.status) ? result.status : null;
          const errorText = String(result?.error || (status ? `HTTP ${status}` : '未知错误')).slice(0, 500);
          let becameDead = false;
          const changed = await updateEntry(id, (current) => {
            if (current.state !== 'pending') return false;
            current.attempts += 1;
            current.lastAttemptAt = attemptAt;
            current.lastError = errorText;
            current.lastStatus = status;
            if (current.attempts >= current.maxAttempts) {
              current.state = 'dead';
              becameDead = true;
            } else {
              current.nextAttemptAt = clock() + backoff(current.attempts);
            }
            return true;
          });
          if (changed) {
            summary.failed += 1;
            if (becameDead) summary.dead += 1;
          }
        }
        entry = due();
      }
      return summary;
    })().finally(() => {
      draining = null;
    });
    return draining;
  }

  return { init, enqueue, list, retry, purgeDead, pendingCount, drain };
}
