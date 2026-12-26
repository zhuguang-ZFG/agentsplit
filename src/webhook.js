import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const WEBHOOK_FORMATS = Object.freeze(['auto', 'json', 'feishu', 'dingtalk', 'slack', 'ntfy']);
export const WEBHOOK_TIMEOUT_MS = 5000;

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function mappedIPv4(ip) {
  let match = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (match) return match[1];
  match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (match) {
    const hi = Number.parseInt(match[1], 16);
    const lo = Number.parseInt(match[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

function isLoopbackAddress(address) {
  const ip = normalizeHost(address);
  if (net.isIPv4(ip)) return ip.split('.')[0] === '127';
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
    const v4 = mappedIPv4(ip);
    return v4 ? isLoopbackAddress(v4) : false;
  }
  return false;
}

function isPrivateOrReservedAddress(address) {
  const ip = normalizeHost(address);
  if (isLoopbackAddress(ip)) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const v4 = mappedIPv4(ip);
    if (v4) return isPrivateOrReservedAddress(v4);
    if (ip === '::' || ip === '::1') return true;
    if (/^f[cd]/.test(ip)) return true;
    if (/^fe[89ab]/.test(ip)) return true;
    if (/^ff/.test(ip)) return true;
    if (ip.startsWith('64:ff9b:') || ip.startsWith('2001:db8:')) return true;
    return false;
  }
  return true;
}

function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname);
  if (host === 'localhost') return true;
  return isLoopbackAddress(host);
}

function isBlockedWebhookHost(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data') return true;
  if (net.isIP(host)) return isPrivateOrReservedAddress(host) && !isLoopbackAddress(host);
  return false;
}

/**
 * Validate a webhook URL: https is required except for loopback http, embedded
 * credentials and cloud metadata/link-local targets are always rejected.
 */
export function validateWebhookUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, url: '', reason: '' };
  if (typeof raw !== 'string') return { ok: false, url: '', reason: 'Webhook URL 必须是字符串' };
  const text = raw.trim();
  if (!text) return { ok: true, url: '', reason: '' };
  if (text.length > 2048) return { ok: false, url: '', reason: 'Webhook URL 过长（最多 2048 字符）' };
  if (/[\x00-\x1f\x7f\s]/.test(text)) return { ok: false, url: '', reason: 'Webhook URL 不能包含空白或控制字符' };
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, url: '', reason: 'Webhook URL 格式不合法' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, url: '', reason: 'Webhook 仅支持 https 或本机回环 http 地址' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: '', reason: 'Webhook URL 不能包含用户名或密码' };
  }
  if (isBlockedWebhookHost(parsed.hostname)) {
    return { ok: false, url: '', reason: 'Webhook 不能指向云元数据、内网、回环或链路本地地址' };
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, url: '', reason: '非本机地址的 Webhook 必须使用 https' };
  }
  return { ok: true, url: text, reason: '' };
}

export function normalizeWebhookFormat(value) {
  return WEBHOOK_FORMATS.includes(value) ? value : 'auto';
}

export function normalizeWebhookConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const checked = validateWebhookUrl(input.webhookUrl ?? input.url);
  const timeout = Number(input.webhookTimeoutMs ?? input.timeoutMs);
  return {
    enabled: input.webhookEnabled === true || input.enabled === true,
    url: checked.ok ? checked.url : '',
    format: normalizeWebhookFormat(input.webhookFormat ?? input.format),
    timeoutMs: Number.isFinite(timeout) ? Math.max(1000, Math.min(15000, Math.round(timeout))) : WEBHOOK_TIMEOUT_MS,
  };
}

export function detectWebhookFormat(url, format = 'auto') {
  const chosen = normalizeWebhookFormat(format);
  if (chosen !== 'auto') return chosen;
  let host = '';
  try {
    host = new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return 'json';
  }
  if (host === 'open.feishu.cn' || host === 'open.larksuite.com' || host.endsWith('.feishu.cn')) return 'feishu';
  if (host === 'oapi.dingtalk.com' || host.endsWith('.dingtalk.com')) return 'dingtalk';
  if (host === 'hooks.slack.com' || host === 'hooks.slack-gov.com') return 'slack';
  if (host === 'ntfy.sh' || host.startsWith('ntfy.') || host.includes('ntfy')) return 'ntfy';
  return 'json';
}

const EVENT_LABELS = {
  waiting_input: '等待输入',
  agent_idle: '任务完成 / 空闲',
  pane_exited: '窗格退出',
  command_done: '命令完成',
  test: '测试通知',
};

export function webhookEventLabel(type) {
  return EVENT_LABELS[type] || '通知';
}

function eventMetaLine(event) {
  const parts = [];
  if (event.paneTitle) parts.push(`窗格：${event.paneTitle}`);
  if (event.agent) parts.push(`Agent：${event.agent}`);
  if (event.projectPath) parts.push(`工程：${event.projectPath}`);
  if (Number.isInteger(event.exitCode)) parts.push(`退出码：${event.exitCode}`);
  return parts.join(' · ');
}

/** Build the HTTP request body and headers for one webhook event in the target format. */
export function buildWebhookRequest(event, format) {
  const safe = event && typeof event === 'object' ? event : {};
  const title = String(safe.title || `AgentSplit · ${webhookEventLabel(safe.type)}`).slice(0, 160);
  const body = String(safe.body || '').slice(0, 1000);
  const meta = eventMetaLine(safe);
  const lines = [title, body, meta].filter(Boolean);
  const text = lines.join('\n');
  if (format === 'feishu') {
    return {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    };
  }
  if (format === 'dingtalk') {
    return {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    };
  }
  if (format === 'slack') {
    return {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ text }),
    };
  }
  if (format === 'ntfy') {
    return {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: encodeHeaderSafe(title),
        Tags: safe.type === 'waiting_input' ? 'bell' : safe.type === 'pane_exited' ? 'warning' : 'white_check_mark',
      },
      body: [body, meta].filter(Boolean).join('\n') || title,
    };
  }
  return {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      source: 'AgentSplit',
      event: String(safe.type || 'notification').slice(0, 60),
      eventLabel: webhookEventLabel(safe.type),
      title,
      body,
      text,
      paneId: safe.paneId || null,
      paneTitle: safe.paneTitle || null,
      agent: safe.agent || null,
      projectPath: safe.projectPath || null,
      cwd: safe.cwd || null,
      exitCode: Number.isInteger(safe.exitCode) ? safe.exitCode : null,
      timestamp: safe.timestamp || new Date().toISOString(),
    }),
  };
}

function encodeHeaderSafe(value) {
  return String(value || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 120) || 'AgentSplit';
}

async function resolveWebhookAddresses(parsed, { resolveHost } = {}) {
  const host = normalizeHost(parsed.hostname);
  if (!host) return { ok: false, reason: 'Webhook 地址缺少主机名' };
  if (net.isIP(host)) {
    if (isLoopbackAddress(host)) return { ok: true, addresses: [{ address: host, family: net.isIP(host) }] };
    if (isPrivateOrReservedAddress(host)) return { ok: false, reason: 'Webhook 不能指向内网、回环或保留地址' };
    return { ok: true, addresses: [{ address: host, family: net.isIP(host) }] };
  }
  const lookup = typeof resolveHost === 'function'
    ? resolveHost
    : (name) => dns.lookup(name, { all: true, verbatim: true });
  let records;
  try {
    records = await lookup(host);
  } catch (error) {
    return { ok: false, reason: `无法解析 Webhook 主机：${error?.message || error}` };
  }
  const list = Array.isArray(records) ? records : [records];
  const addresses = list.map((item) => {
    if (typeof item === 'string') return { address: item, family: net.isIP(item) };
    return { address: item?.address, family: item?.family || net.isIP(item?.address) };
  }).filter((item) => item.address && net.isIP(item.address));
  if (!addresses.length) return { ok: false, reason: 'Webhook 主机没有可用地址' };
  if (isLoopbackHost(host)) {
    if (!addresses.every((item) => isLoopbackAddress(item.address))) {
      return { ok: false, reason: 'Webhook 主机解析到非回环地址，已拒绝' };
    }
    return { ok: true, addresses };
  }
  if (addresses.some((item) => isPrivateOrReservedAddress(item.address))) {
    return { ok: false, reason: 'Webhook 主机解析到内网、回环或保留地址，已拒绝' };
  }
  return { ok: true, addresses };
}

/** POST with a custom lookup pinned to the already validated addresses (no DNS rebinding window). */
function postWebhookRequest(url, request, { addresses, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const body = Buffer.from(String(request.body ?? ''), 'utf8');
    const headers = { ...request.headers, 'Content-Length': body.length };
    let settled = false;
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const fail = (code, message) => Object.assign(new Error(message), { code });
    const req = transport.request({
      protocol: url.protocol,
      hostname: normalizeHost(url.hostname),
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers,
      timeout: timeoutMs,
      lookup: (hostname, options, callback) => {
        const family = typeof options === 'object' && options ? options.family : options;
        const pool = family ? addresses.filter((item) => item.family === family) : addresses;
        const chosen = pool.length ? pool : addresses;
        if (!chosen.length) {
          callback(fail('ENOTFOUND', '没有可用地址'));
          return;
        }
        if (typeof options === 'object' && options?.all) {
          callback(null, chosen.map((item) => ({ address: item.address, family: item.family })));
          return;
        }
        callback(null, chosen[0].address, chosen[0].family);
      },
    }, (res) => {
      res.resume();
      res.on('end', () => finish(resolve, { status: Number(res.statusCode) || 0 }));
      res.on('error', (error) => finish(reject, error));
    });
    function onAbort() {
      req.destroy(fail('ABORT_ERR', 'Webhook 请求已取消'));
    }
    timer = setTimeout(() => {
      req.destroy(fail('WEBHOOK_TIMEOUT', 'Webhook 请求超时'));
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    req.on('timeout', () => {
      req.destroy(fail('WEBHOOK_TIMEOUT', 'Webhook 请求超时'));
    });
    req.on('error', (error) => finish(reject, error));
    req.end(body);
  });
}

/**
 * Send one webhook event. Never throws; always resolves to a result object.
 *
 * The default transport pins the connection to the DNS addresses validated by
 * resolveWebhookAddresses (no DNS rebinding window). `fetchImpl` is a trusted
 * test/embedding hook: when supplied it performs its own connection and is not
 * address-pinned, so untrusted callers must not be allowed to choose it.
 */
export async function sendWebhook(config, event, { fetchImpl, timeoutMs, resolveHost, signal } = {}) {
  const normalized = normalizeWebhookConfig(config);
  if (!normalized.enabled) return { ok: false, skipped: true, reason: 'disabled' };
  if (!normalized.url) return { ok: false, skipped: true, reason: 'no-url' };
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') return { ok: false, error: '当前环境不支持 fetch' };
  const checked = validateWebhookUrl(normalized.url);
  if (!checked.ok) return { ok: false, error: checked.reason };
  let parsed;
  try {
    parsed = new URL(normalized.url);
  } catch {
    return { ok: false, error: 'Webhook URL 格式不合法' };
  }
  const format = detectWebhookFormat(normalized.url, normalized.format);
  const request = buildWebhookRequest(event, format);
  const limit = Math.max(500, Math.min(15000, Number(timeoutMs) || normalized.timeoutMs || WEBHOOK_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limit);
  const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  // DNS resolution shares the delivery deadline and cancellation signal; a
  // stalled lookup must not block the serialized notifier or outbox drain.
  const resolution = resolveWebhookAddresses(parsed, { resolveHost });
  let resolved;
  try {
    resolved = await new Promise((resolve, reject) => {
      if (combinedSignal.aborted) {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        return;
      }
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      combinedSignal.addEventListener('abort', onAbort, { once: true });
      resolution.then(
        (value) => { combinedSignal.removeEventListener('abort', onAbort); resolve(value); },
        (err) => { combinedSignal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = controller.signal.aborted;
    const cancelled = Boolean(signal?.aborted) && !timedOut;
    return {
      ok: false,
      format,
      error: timedOut ? `Webhook 请求超时（${limit}ms）` : cancelled ? 'Webhook 请求已取消' : String(err?.message || err),
    };
  }
  if (!resolved.ok) {
    clearTimeout(timer);
    return { ok: false, error: resolved.reason };
  }
  try {
    const response = typeof fetchImpl === 'function'
      ? await fetchImpl(normalized.url, {
          method: 'POST',
          headers: request.headers,
          body: request.body,
          redirect: 'manual',
          signal: combinedSignal,
        })
      : await postWebhookRequest(parsed, request, { addresses: resolved.addresses, timeoutMs: limit, signal: combinedSignal });
    const status = Number(response?.status) || 0;
    if (status >= 300 && status < 400) {
      return { ok: false, status, format, error: 'Webhook 返回重定向，已拒绝跟随' };
    }
    if (status < 200 || status >= 300) {
      return { ok: false, status, format, error: `Webhook 响应 HTTP ${status}` };
    }
    return { ok: true, status, format };
  } catch (err) {
    const timedOut = err?.name === 'AbortError' || err?.code === 'WEBHOOK_TIMEOUT' || err?.code === 'ETIMEDOUT' || controller.signal.aborted;
    const cancelled = Boolean(signal?.aborted) && !controller.signal.aborted;
    return {
      ok: false,
      format,
      error: timedOut ? `Webhook 请求超时（${limit}ms）` : cancelled ? 'Webhook 请求已取消' : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Serialized notifier with per-event dedupe and a minimum send interval so a
 * flapping pane cannot flood the configured webhook.
 */
export function createWebhookNotifier({
  getConfig,
  fetchImpl,
  resolveHost,
  logger = console,
  minIntervalMs = 1200,
  dedupeWindowMs = 5000,
  maxQueue = 16,
  outbox,
} = {}) {
  let chain = Promise.resolve();
  let queued = 0;
  let lastSentAt = 0;
  let draining = null;
  const recent = new Map();

  const pruneRecent = (now) => {
    for (const [key, at] of recent) {
      if (now - at > dedupeWindowMs) recent.delete(key);
    }
  };

  const enqueueOutbox = async (event, result) => {
    if (!outbox || typeof outbox.enqueue !== 'function') return;
    try {
      await outbox.enqueue(event, { error: result?.error, status: result?.status });
    } catch (err) {
      logger?.warn?.(`[agentsplit] webhook 重试入队失败：${err?.message || err}`);
    }
  };

  return {
    notify(event) {
      const safe = event && typeof event === 'object' ? event : {};
      const key = `${safe.type || ''}|${safe.paneId || ''}|${safe.title || ''}|${safe.body || ''}`;
      const now = Date.now();
      pruneRecent(now);
      if (recent.has(key)) return Promise.resolve({ ok: false, skipped: true, reason: 'duplicate' });
      recent.set(key, now);
      if (queued >= maxQueue) {
        return Promise.resolve({ ok: false, skipped: true, reason: 'queue-full' });
      }
      queued += 1;
      const run = async () => {
        try {
          const config = typeof getConfig === 'function' ? await getConfig() : getConfig;
          const normalized = normalizeWebhookConfig(config);
          if (!normalized.enabled || !normalized.url) return { ok: false, skipped: true, reason: 'disabled' };
          const wait = lastSentAt + minIntervalMs - Date.now();
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          lastSentAt = Date.now();
          const result = await sendWebhook(normalized, safe, { fetchImpl, resolveHost });
          if (!result.ok && !result.skipped) {
            logger?.warn?.(`[agentsplit] webhook 发送失败：${result.error || result.status || '未知错误'}`);
            await enqueueOutbox(safe, result);
          }
          return result;
        } catch (err) {
          logger?.warn?.(`[agentsplit] webhook 通知异常：${err?.message || err}`);
          return { ok: false, error: String(err?.message || err) };
        } finally {
          queued -= 1;
        }
      };
      const next = chain.then(run, run);
      chain = next.catch(() => {});
      return next;
    },

    /** Retry due outbox entries with the current config; single-flight per notifier. */
    async drainOutbox() {
      if (!outbox || typeof outbox.drain !== 'function') return { processed: 0 };
      if (draining) return draining;
      draining = (async () => {
        try {
          const config = typeof getConfig === 'function' ? await getConfig() : getConfig;
          const normalized = normalizeWebhookConfig(config);
          return await outbox.drain(async (entry) => {
            const result = await sendWebhook(normalized, entry.event, { fetchImpl, resolveHost });
            if (!result.ok && !result.skipped) {
              logger?.warn?.(`[agentsplit] webhook 重试失败：${result.error || result.status || '未知错误'}`);
            }
            return result;
          });
        } catch (err) {
          logger?.warn?.(`[agentsplit] webhook 重试异常：${err?.message || err}`);
          return { processed: 0, error: String(err?.message || err) };
        } finally {
          draining = null;
        }
      })();
      return draining;
    },

    async listOutbox() {
      if (!outbox || typeof outbox.list !== 'function') return [];
      return outbox.list();
    },

    async retryOutbox(id) {
      if (!outbox || typeof outbox.retry !== 'function') return { retried: false, reason: 'no-outbox' };
      return outbox.retry(id);
    },

    async purgeDeadOutbox() {
      if (!outbox || typeof outbox.purgeDead !== 'function') return { removed: 0 };
      return outbox.purgeDead();
    },
  };
}
