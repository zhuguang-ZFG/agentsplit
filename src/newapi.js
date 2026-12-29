import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_PAGE_SIZE = 100;
const MAX_CHANNELS = 2000;
const MODEL_SAMPLE_SIZE = 5;

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function cleanString(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function redactMessage(value, maxLength = 500) {
  let text = cleanString(value);
  if (!text) return '';
  text = text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:key|api[_-]?key|token|access[_-]?token|password|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret|token|\bkey)\b[^:\n]{0,40}[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret|token|\bkey)\b(?:\s+\w+){0,4}\s+)([A-Za-z0-9._-]{16,})/gi, '$1[REDACTED]');
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function parseChannelId(value) {
  const raw = typeof value === 'number'
    ? value
    : /^\d+$/.test(String(value ?? '').trim()) ? Number(String(value).trim()) : NaN;
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw fail(400, '请选择有效的 NewAPI 渠道', 'INVALID_CHANNEL_ID');
  }
  return raw;
}

function parseModels(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[\n,]+/) : [];
  return [...new Set(raw.map((item) => cleanString(item).slice(0, 200)).filter(Boolean))];
}

function hostOf(value) {
  const raw = cleanString(value);
  if (!raw) return '';
  try {
    return new URL(raw).host;
  } catch {
    return '';
  }
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sanitizeChannel(channel) {
  if (!channel || typeof channel !== 'object') return null;
  const id = Number(channel.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const models = parseModels(channel.models);
  const status = Number(channel.status);
  const type = Number(channel.type);
  const priority = finiteNumber(channel.priority);
  const weight = finiteNumber(channel.weight);
  return {
    id,
    name: (cleanString(channel.name) || `#${id}`).slice(0, 240),
    type: Number.isFinite(type) ? type : 0,
    status: [1, 2, 3].includes(status) ? status : 0,
    group: cleanString(channel.group).slice(0, 160),
    priority: priority === null ? 0 : priority,
    weight: weight === null ? 0 : weight,
    autoBan: channel.auto_ban === true || Number(channel.auto_ban) === 1,
    tag: cleanString(channel.tag).slice(0, 120),
    baseHost: hostOf(channel.base_url).slice(0, 200),
    modelCount: models.length,
    models: models.slice(0, 100),
    sampleModels: models.slice(0, MODEL_SAMPLE_SIZE),
    testModel: (cleanString(channel.test_model) || models[0] || '').slice(0, 200),
    responseTime: finiteNumber(channel.response_time),
  };
}

export function normalizeNewapiBase(raw) {
  const value = cleanString(raw);
  if (!value) throw fail(400, '未配置 NewAPI Base URL', 'NEWAPI_BASE_MISSING');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail(400, 'NewAPI Base URL 无效', 'NEWAPI_BASE_INVALID');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw fail(400, 'NewAPI Base URL 必须使用 http 或 https', 'NEWAPI_BASE_INVALID');
  }
  if (url.username || url.password) {
    throw fail(400, 'NewAPI Base URL 不能包含凭据', 'NEWAPI_BASE_INVALID');
  }
  if (url.search || url.hash) {
    throw fail(400, 'NewAPI Base URL 不能包含查询参数或片段', 'NEWAPI_BASE_INVALID');
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  if (/\/v1$/i.test(pathname)) pathname = pathname.slice(0, -3).replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

export function resolveNewapiSecretsFile({ env = process.env, home } = {}) {
  const baseHome = home || env.USERPROFILE || env.HOME || os.homedir();
  const override = cleanString(env.AGENTSPLIT_NEWAPI_SECRETS_FILE);
  return override ? path.resolve(override) : path.join(baseHome, '.omp', 'guardian', 'secrets.json');
}

async function readGuardianSecrets(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { secrets: {}, error: 'Guardian secrets 格式无效' };
    }
    return { secrets: parsed, error: '' };
  } catch (error) {
    if (error?.code === 'ENOENT') return { secrets: {}, error: '' };
    return { secrets: {}, error: '读取 Guardian secrets 失败' };
  }
}

export async function resolveNewapiConfig({ env = process.env, home, secretsFile } = {}) {
  const file = secretsFile ? path.resolve(secretsFile) : resolveNewapiSecretsFile({ env, home });
  const { secrets, error: secretsError } = await readGuardianSecrets(file);
  const envBase = cleanString(env.AGENTSPLIT_NEWAPI_BASE) || cleanString(env.NEWAPI_BASE);
  const envToken = cleanString(env.AGENTSPLIT_NEWAPI_TOKEN) || cleanString(env.NEWAPI_TOKEN);
  const envUser = cleanString(env.AGENTSPLIT_NEWAPI_USER) || cleanString(env.NEWAPI_USER);
  const fileBase = cleanString(secrets.newapi_base);
  const fileToken = cleanString(secrets.newapi_token);
  const fileUser = cleanString(secrets.newapi_user);
  // Never send a token from one source to a base URL from another source.
  const useEnv = Boolean(envBase && envToken);
  const rawBase = useEnv ? envBase : fileBase;
  const token = useEnv ? envToken : fileToken;
  const userId = (useEnv ? envUser : fileUser) || '1';

  let base = '';
  let baseError = '';
  if (rawBase) {
    try {
      base = normalizeNewapiBase(rawBase);
    } catch (error) {
      baseError = error.message;
    }
  }
  const missing = [];
  if (!rawBase) missing.push('base');
  if (!token) missing.push('token');

  return {
    configured: Boolean(base && token && !baseError),
    base,
    baseError,
    token,
    userId,
    missing,
    secretsFile: file,
    secretsError,
    baseSource: rawBase ? (useEnv ? 'env' : 'guardian-secrets') : '',
    credentialSource: token ? (useEnv ? 'env' : 'guardian-secrets') : '',
  };
}

function publicConfig(config) {
  return {
    configured: config.configured,
    base: config.base,
    baseError: config.baseError || '',
    baseSource: config.baseSource || '',
    credentialSource: config.credentialSource || '',
    missing: config.missing,
    secretsFile: config.secretsFile,
    secretsError: config.secretsError || '',
  };
}

async function requireNewapiConfig({ env, home, secretsFile } = {}) {
  const config = await resolveNewapiConfig({ env, home, secretsFile });
  if (!config.configured) {
    const reason = config.baseError
      || config.secretsError
      || '未配置 NewAPI 管理凭据（~/.omp/guardian/secrets.json 的 newapi_base / newapi_token，或 NEWAPI_BASE / NEWAPI_TOKEN）';
    throw fail(400, reason, 'NEWAPI_NOT_CONFIGURED');
  }
  return config;
}

async function requestNewapiJson({
  config, pathname, method = 'GET', body, timeoutMs = 15000, fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw fail(500, 'NewAPI 请求组件不可用', 'NEWAPI_UNAVAILABLE');
  }
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      'New-Api-User': config.userId,
      Accept: 'application/json',
    },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const effectiveTimeout = Number(timeoutMs);
  if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) init.signal = AbortSignal.timeout(effectiveTimeout);

  let response;
  try {
    response = await fetchImpl(`${config.base}${pathname}`, init);
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw fail(timedOut ? 504 : 502, timedOut ? 'NewAPI 请求超时' : '无法连接 NewAPI', timedOut ? 'NEWAPI_TIMEOUT' : 'NEWAPI_UNREACHABLE');
  }

  let raw = '';
  try {
    raw = typeof response.text === 'function' ? await response.text() : '';
  } catch {
    raw = '';
  }
  let payload = null;
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const message = redactMessage(payload?.message || '');
    if (response.status === 401 || response.status === 403) {
      throw fail(502, `NewAPI 鉴权失败（HTTP ${response.status}）`, 'NEWAPI_AUTH_FAILED');
    }
    throw fail(502, `NewAPI 请求失败（HTTP ${response.status}）${message ? `：${message}` : ''}`, 'NEWAPI_HTTP_ERROR');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw fail(502, 'NewAPI 返回了无效响应', 'NEWAPI_BAD_RESPONSE');
  }
  return payload;
}

function ensureNewapiSuccess(payload, fallback) {
  if (payload.success === true) return;
  throw fail(502, redactMessage(payload.message) || fallback, 'NEWAPI_REQUEST_FAILED');
}

export async function listNewapiChannels({
  env = process.env, home, secretsFile, fetchImpl = globalThis.fetch,
  pageSize = DEFAULT_PAGE_SIZE, maxChannels = MAX_CHANNELS, timeoutMs = 15000, overallTimeoutMs = 55000,
} = {}) {
  const config = await resolveNewapiConfig({ env, home, secretsFile });
  const summary = publicConfig(config);
  if (!config.configured) {
    return { ...summary, channels: [], total: 0, fetched: 0, truncated: false, fetchedAt: Date.now() };
  }

  const perPageTimeout = Math.max(1, Number(timeoutMs) || 15000);
  const totalBudget = Math.max(1, Number(overallTimeoutMs) || 55000);
  const deadline = Date.now() + totalBudget;
  const size = Math.min(Math.max(Number(pageSize) || DEFAULT_PAGE_SIZE, 1), 100);
  const limit = Math.max(1, Number(maxChannels) || MAX_CHANNELS);
  const maxPages = Math.ceil(limit / size);
  const items = [];
  let total = null;
  let exhausted = false;
  for (let page = 1; page <= maxPages; page += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const payload = await requestNewapiJson({
      config,
      pathname: `/api/channel/?p=${page}&page_size=${size}`,
      timeoutMs: Math.min(perPageTimeout, remaining),
      fetchImpl,
    });
    ensureNewapiSuccess(payload, '读取 NewAPI 渠道失败');
    const data = payload.data;
    const pageItems = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : null;
    if (!pageItems) throw fail(502, 'NewAPI 渠道响应格式无效', 'NEWAPI_BAD_RESPONSE');
    const rawTotal = data && !Array.isArray(data) ? data.total : undefined;
    const reportedTotal = rawTotal === null || rawTotal === undefined || rawTotal === '' ? NaN : Number(rawTotal);
    if (Number.isSafeInteger(reportedTotal) && reportedTotal >= 0) total = reportedTotal;
    for (const item of pageItems) {
      const clean = sanitizeChannel(item);
      if (clean) items.push(clean);
    }
    if (!pageItems.length) {
      exhausted = true;
      break;
    }
    if (total !== null && items.length >= total) {
      exhausted = true;
      break;
    }
    if (items.length >= limit) break;
  }

  const channels = Array.from(new Map(items.map((item) => [item.id, item])).values())
    .sort((left, right) => left.id - right.id);
  const reportedTotal = total !== null ? total : channels.length;
  return {
    ...summary,
    channels,
    total: reportedTotal,
    fetched: channels.length,
    truncated: total !== null ? channels.length < total : !exhausted,
    fetchedAt: Date.now(),
  };
}

export async function testNewapiChannel({
  id, model, env = process.env, home, secretsFile, fetchImpl = globalThis.fetch, timeoutMs = 60000, overallTimeoutMs,
} = {}) {
  const channelId = parseChannelId(id);
  const config = await requireNewapiConfig({ env, home, secretsFile });
  const requestTimeout = Math.max(1, Number(timeoutMs) || 60000);
  const totalBudget = Math.max(1, Number(overallTimeoutMs) || requestTimeout);
  const deadline = Date.now() + totalBudget;
  let selectedModel = cleanString(model).slice(0, 200);
  if (!selectedModel) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw fail(504, 'NewAPI 请求超时', 'NEWAPI_TIMEOUT');
    const listed = await listNewapiChannels({
      env,
      home,
      secretsFile,
      fetchImpl,
      timeoutMs: Math.min(15000, remaining),
      overallTimeoutMs: remaining,
    });
    const channel = listed.channels.find((item) => item.id === channelId);
    if (!channel) throw fail(404, '未找到 NewAPI 渠道', 'NEWAPI_CHANNEL_NOT_FOUND');
    selectedModel = channel.testModel || channel.sampleModels?.[0] || '';
    if (!selectedModel) throw fail(400, '该渠道没有可用于测试的模型', 'NEWAPI_TEST_MODEL_REQUIRED');
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) throw fail(504, 'NewAPI 请求超时', 'NEWAPI_TIMEOUT');
  const payload = await requestNewapiJson({
    config,
    pathname: `/api/channel/test/${channelId}?model=${encodeURIComponent(selectedModel)}`,
    timeoutMs: Math.min(requestTimeout, remaining),
    fetchImpl,
  });
  const rawTime = finiteNumber(payload.time);
  const timeMs = rawTime === null ? null : Math.round(rawTime * 1000);
  return {
    ok: payload.success === true,
    id: channelId,
    model: selectedModel,
    message: redactMessage(payload.message || (payload.success === true ? '测试通过' : '测试失败')),
    timeMs,
  };
}

export async function setNewapiChannelStatus({
  id, status, env = process.env, home, secretsFile, fetchImpl = globalThis.fetch, timeoutMs = 15000,
} = {}) {
  const channelId = parseChannelId(id);
  const nextStatus = status;
  if (nextStatus !== 1 && nextStatus !== 2) {
    throw fail(400, '仅支持启用（1）或停用（2）渠道', 'INVALID_CHANNEL_STATUS');
  }
  const config = await requireNewapiConfig({ env, home, secretsFile });
  const payload = await requestNewapiJson({
    config,
    pathname: `/api/channel/${channelId}/status`,
    method: 'POST',
    body: { status: nextStatus },
    timeoutMs,
    fetchImpl,
  });
  ensureNewapiSuccess(payload, '修改 NewAPI 渠道状态失败');
  return {
    ok: true,
    id: channelId,
    status: nextStatus,
    message: redactMessage(payload.message),
  };
}
