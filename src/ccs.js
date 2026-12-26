import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { serializeFileMutation, writeFileAtomicSync } from './file-store.js';
import { resolveMagpieExecutable, runMagpieCli } from './magpie.js';

const CCS_PROXY_PORT = 15721;
const PROXY_PATTERNS = [/127\.0\.0\.1:15721/i, /localhost:15721/i];
const REMOVABLE_PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;

function providerFingerprint(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean && !/no provider/i.test(clean)
    ? crypto.createHash('sha256').update(clean).digest('hex').slice(0, 32)
    : '';
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function resolveCcsHome({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const raw = String(env.AGENTSPLIT_CCS_HOME || env.CC_SWITCH_HOME || '').trim();
  return raw ? path.resolve(raw) : path.join(home, '.cc-switch');
}

const CCS_APP_LABELS = {
  claude: 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  codex: 'Codex',
  gemini: 'Gemini',
  kimicode: 'Kimi Code',
  kimi: 'Kimi',
  opencode: 'OpenCode',
  openclaw: 'OpenClaw',
  grokbuild: 'Grok Build',
  pi: 'Pi',
  omp: 'Oh My Pi',
  qoder: 'Qoder',
  copilot: 'GitHub Copilot',
  dsh: 'DSH',
  agy: 'Antigravity',
  zcode: 'ZCode',
};

function probeTcpPort(port = CCS_PROXY_PORT, host = '127.0.0.1', timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function agentConfigFiles({ env, home }) {
  const files = [
    { agent: 'Claude Code', file: path.join(home, '.claude', 'settings.json') },
    { agent: 'Codex', file: path.join(home, '.codex', 'config.toml') },
    { agent: 'Grok Build', file: path.join(home, '.grok', 'config.toml') },
    { agent: 'OpenCode', file: path.join(home, '.config', 'opencode', 'opencode.jsonc') },
    { agent: 'OpenCode', file: path.join(home, '.config', 'opencode', 'opencode.json') },
    { agent: 'OpenClaw', file: path.join(home, '.openclaw', 'openclaw.json') },
    { agent: 'Kimi Code', file: path.join(home, '.kimi', 'config.toml') },
    { agent: 'Kimi Code', file: path.join(home, '.kimi-code', 'config.toml') },
    { agent: 'Reasonix', file: path.join(home, '.reasonix', 'config.toml') },
    { agent: 'Pi', file: path.join(home, '.pi', 'agent', 'settings.json') },
  ];
  if (env.APPDATA) {
    files.push({ agent: 'Grok Build', file: path.join(env.APPDATA, 'grokbuild', 'config.toml') });
  }
  return files;
}

function fileUsesCcsProxy(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const text = fs.readFileSync(file, 'utf8');
    return PROXY_PATTERNS.some((pattern) => pattern.test(text));
  } catch {
    return false;
  }
}

/**
 * Detect a CC Switch installation and whether its proxy/takeover is still referenced
 * by agent configs, so the user can migrate safely to the embedded Magpie gateway.
 */
export async function detectCcsStatus({
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  projectEmbit = null,
  probePort = probeTcpPort,
} = {}) {
  const ccsHome = resolveCcsHome({ env, home });
  let found = false;
  try {
    found = fs.statSync(ccsHome).isDirectory();
  } catch {
    found = false;
  }
  const hasDatabase = found && fs.existsSync(path.join(ccsHome, 'cc-switch.db'));
  const hasSettings = found && fs.existsSync(path.join(ccsHome, 'settings.json'));
  const configs = agentConfigFiles({ env, home }).map((entry) => {
    const exists = fs.existsSync(entry.file);
    return {
      agent: entry.agent,
      file: entry.file,
      exists,
      usesProxy: exists ? fileUsesCcsProxy(entry.file) : false,
    };
  });
  const affectedAgents = Array.from(
    new Set(configs.filter((entry) => entry.usesProxy).map((entry) => entry.agent)),
  );
  let embit = null;
  if (projectEmbit && (projectEmbit.baseUrl || projectEmbit.configFile)) {
    const usesProxy = PROXY_PATTERNS.some((pattern) => pattern.test(String(projectEmbit.baseUrl || '')));
    embit = {
      configFile: projectEmbit.configFile || null,
      baseUrl: projectEmbit.baseUrl || null,
      model: projectEmbit.model || null,
      usesProxy,
    };
    if (usesProxy) affectedAgents.push('Embit');
  }
  const proxyListening = await probePort(CCS_PROXY_PORT, '127.0.0.1', 400);
  const steps = [];
  if (!found && !proxyListening && !affectedAgents.length) {
    steps.push('未检测到 CC Switch 数据或代理，无需迁移。');
  } else {
    if (found) steps.push(`已检测到 CC Switch 数据目录：${ccsHome}`);
    if (proxyListening) steps.push('CC Switch 代理 127.0.0.1:15721 仍在监听：请先在 CC Switch 中关闭代理接管并退出程序。');
    if (affectedAgents.length) {
      steps.push(`以下 Agent 配置仍指向 CC Switch 代理（15721）：${Array.from(new Set(affectedAgents)).join('、')}。请先在 CC Switch 中恢复/断开这些 Agent，再让 Magpie 接管配置。`);
    }
    steps.push('迁移前先点击「备份 CCS 数据」保存 ~/.cc-switch。');
    steps.push('打开 Magpie 管理界面，导入 CC Switch 的 Provider（Magpie 支持读取 CC Switch / Claude Code / Codex 配置），再为各 Agent 选择模型。');
    steps.push('先在一个 Agent 上验证请求走 127.0.0.1:3425，确认正常后再停用 CC Switch。');
  }
  return {
    found,
    ccsHome,
    hasDatabase,
    hasSettings,
    proxyPort: CCS_PROXY_PORT,
    proxyListening,
    configs,
    affectedAgents: Array.from(new Set(affectedAgents)),
    projectEmbit: embit,
    needsMigration: found || proxyListening || affectedAgents.length > 0,
    steps,
    checkedAt: Date.now(),
  };
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseCcsConfig(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return {};
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // fall through to TOML
    }
  }
  try {
    const parsed = parseToml(text);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // not TOML
  }
  return {};
}

function findNestedString(value, keys, { depth = 0, skipKeys = [] } = {}) {
  if (!value || typeof value !== 'object' || depth > 6) return '';
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const [key, child] of Object.entries(value)) {
    if (skipKeys.some((pattern) => pattern.test(key))) continue;
    if (child && typeof child === 'object') {
      const found = findNestedString(child, keys, { depth: depth + 1, skipKeys });
      if (found) return found;
    }
  }
  return '';
}

function regexString(text, pattern) {
  if (!text) return '';
  const match = pattern.exec(text);
  return match ? String(match[1] || '').trim() : '';
}

function protocolFromHint(hint) {
  const value = String(hint || '').toLowerCase();
  if (!value) return '';
  if (value.includes('anthropic') || value === 'claude') return 'anthropic';
  if (value.includes('response')) return 'responses';
  if (value.includes('gemini') || value.includes('google') || value === 'agy') return 'gemini';
  if (value.includes('openai') || value.includes('chat') || value.includes('kimi')) return 'chat';
  return '';
}

function normalizeBaseUrl(raw) {
  const value = cleanString(raw);
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (url.username || url.password) return '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function displayBaseUrl(raw) {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return '';
  }
}

function normalizeApiKey(raw) {
  const value = cleanString(raw);
  if (!value || value === '-' || /\s/.test(value)) return '';
  if (/^[A-Z][A-Z0-9_]*_(KEY|TOKEN)$/.test(value)) return '';
  if (/^(none|null|undefined|your[_-]?api[_-]?key)$/i.test(value)) return '';
  return value;
}

function pushModel(list, value) {
  const id = cleanString(value);
  if (!id || id.length > 200 || id.includes(',') || /\r|\n/.test(id)) return;
  if (list.length < 200 && !list.includes(id)) list.push(id);
}

function collectModels(cfg, nestedCfg, envObj) {
  const models = [];
  const visit = (value) => {
    if (!value) return;
    if (typeof value === 'string') {
      for (const part of value.split(',')) pushModel(models, part);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') pushModel(models, item);
        else if (item && typeof item === 'object') {
          pushModel(models, item.model || item.id || item.modelId || item.name);
        }
      }
      return;
    }
    if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (item && typeof item === 'object') pushModel(models, item.model || item.id || key);
        else if (typeof item === 'string') pushModel(models, item);
        else pushModel(models, key);
      }
    }
  };
  for (const key of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'GEMINI_MODEL',
    'OPENAI_MODEL',
  ]) {
    pushModel(models, envObj[key]);
  }
  if (typeof cfg.model === 'string') pushModel(models, cfg.model);
  visit(cfg.models);
  visit(cfg.modelCatalog?.models);
  if (nestedCfg && typeof nestedCfg === 'object') {
    if (typeof nestedCfg.model === 'string') pushModel(models, nestedCfg.model);
    if (nestedCfg.model && typeof nestedCfg.model === 'object' && !Array.isArray(nestedCfg.model)) {
      for (const [key, item] of Object.entries(nestedCfg.model)) {
        pushModel(models, item && typeof item === 'object' ? item.model || item.id || key : key);
      }
    }
    visit(nestedCfg.models);
    visit(nestedCfg.modelCatalog?.models);
  }
  return models.slice(0, 100);
}

function makeCcsProviderId(appType, name, sourceId) {
  const hash = crypto
    .createHash('sha1')
    .update(`${appType}|${sourceId}|${name}`)
    .digest('hex')
    .slice(0, 6);
  const base =
    `${appType}-${name}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'provider';
  return `ccs-${base}-${hash}`;
}

function extractCcsProvider(row, index) {
  const appType = cleanString(row.app_type) || 'unknown';
  const appLabel = CCS_APP_LABELS[appType] || appType;
  const sourceName = cleanString(row.name) || appLabel;
  const sourceId = row.id === undefined || row.id === null ? `${appType}-${index}` : String(row.id);
  const cfg = parseCcsConfig(row.settings_config);
  const envObj = cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env) ? cfg.env : {};
  const nestedCfg =
    cfg.config && (typeof cfg.config === 'string' || typeof cfg.config === 'object')
      ? parseCcsConfig(cfg.config)
      : {};
  const configText = typeof cfg.config === 'string' ? cfg.config : '';

  let protocol = '';
  let baseUrl = '';
  let apiKey = '';
  if (cleanString(envObj.ANTHROPIC_BASE_URL)) {
    baseUrl = cleanString(envObj.ANTHROPIC_BASE_URL);
    protocol = 'anthropic';
    apiKey = cleanString(envObj.ANTHROPIC_AUTH_TOKEN) || cleanString(envObj.ANTHROPIC_API_KEY);
  } else if (cleanString(envObj.GOOGLE_GEMINI_BASE_URL)) {
    baseUrl = cleanString(envObj.GOOGLE_GEMINI_BASE_URL);
    protocol = 'gemini';
    apiKey = cleanString(envObj.GEMINI_API_KEY);
  } else if (cleanString(envObj.OPENAI_BASE_URL) || cleanString(envObj.OPENAI_API_BASE)) {
    baseUrl = cleanString(envObj.OPENAI_BASE_URL) || cleanString(envObj.OPENAI_API_BASE);
    apiKey = cleanString(envObj.OPENAI_API_KEY);
  }
  if (!baseUrl) {
    baseUrl =
      cleanString(cfg.base_url) ||
      cleanString(cfg.baseUrl) ||
      cleanString(cfg.baseURL) ||
      cleanString(cfg.url) ||
      cleanString(cfg.provider?.base_url) ||
      cleanString(cfg.provider?.baseUrl) ||
      cleanString(cfg.options?.baseURL) ||
      cleanString(cfg.options?.baseUrl) ||
      cleanString(cfg.options?.base_url);
  }
  if (!apiKey) {
    apiKey =
      cleanString(cfg.api_key) ||
      cleanString(cfg.apiKey) ||
      cleanString(cfg.key) ||
      cleanString(cfg.provider?.api_key) ||
      cleanString(cfg.provider?.apiKey) ||
      cleanString(cfg.options?.apiKey) ||
      cleanString(cfg.options?.api_key);
  }
  if (!apiKey && cfg.auth && typeof cfg.auth === 'object') {
    apiKey =
      cleanString(cfg.auth.OPENAI_API_KEY) ||
      cleanString(cfg.auth.ANTHROPIC_API_KEY) ||
      cleanString(cfg.auth.GEMINI_API_KEY) ||
      cleanString(Object.values(cfg.auth).find((value) => typeof value === 'string'));
  }
  if (!baseUrl && nestedCfg && typeof nestedCfg === 'object') {
    baseUrl =
      cleanString(nestedCfg.base_url) ||
      cleanString(nestedCfg.baseUrl) ||
      cleanString(nestedCfg.baseURL) ||
      findNestedString(nestedCfg, ['base_url', 'baseUrl', 'baseURL']);
  }
  if (!apiKey && nestedCfg && typeof nestedCfg === 'object') {
    apiKey =
      cleanString(nestedCfg.api_key) ||
      cleanString(nestedCfg.apiKey) ||
      findNestedString(nestedCfg, ['api_key', 'apiKey']);
    if (!apiKey && nestedCfg.auth && typeof nestedCfg.auth === 'object') {
      apiKey = cleanString(
        nestedCfg.auth.OPENAI_API_KEY ||
          nestedCfg.auth.ANTHROPIC_API_KEY ||
          Object.values(nestedCfg.auth).find((value) => typeof value === 'string'),
      );
    }
  }
  if (!baseUrl) {
    baseUrl = findNestedString(cfg, ['base_url', 'baseUrl', 'baseURL'], { skipKeys: [/^config$/] });
  }
  if (!apiKey) {
    apiKey = findNestedString(cfg, ['api_key', 'apiKey'], { skipKeys: [/oauth/i, /^config$/] });
  }
  if (!baseUrl) {
    baseUrl = regexString(configText, /base_url\s*=\s*"([^"]+)"/i) || regexString(configText, /"baseUrl"\s*:\s*"([^"]+)"/i);
  }
  if (!apiKey) {
    apiKey = regexString(configText, /api_key\s*=\s*"([^"]+)"/i) || regexString(configText, /"apiKey"\s*:\s*"([^"]+)"/i);
  }
  if (!protocol) {
    const hints = [
      cfg.api,
      cfg.protocol,
      cfg.kind,
      cfg.type,
      cfg.api_backend,
      cfg.wire_api,
      cfg.provider?.type,
      cfg.provider?.api,
      cfg.options?.api,
      nestedCfg?.api,
      nestedCfg?.protocol,
      nestedCfg?.wire_api,
      nestedCfg?.api_backend,
      appType === 'claude' || appType === 'claude-desktop'
        ? 'anthropic'
        : appType === 'gemini' || appType === 'agy'
          ? 'gemini'
          : '',
    ];
    for (const hint of hints) {
      protocol = protocolFromHint(hint);
      if (protocol) break;
    }
    if (!protocol) {
      const nestedHint =
        findNestedString(nestedCfg, ['wire_api', 'api_backend', 'protocol', 'api']) ||
        findNestedString(cfg, ['wire_api', 'api_backend', 'protocol', 'api'], { skipKeys: [/^config$/] });
      protocol = protocolFromHint(nestedHint);
    }
    if (!protocol) protocol = 'chat';
  }

  const cleanUrl = normalizeBaseUrl(baseUrl);
  const cleanKey = normalizeApiKey(apiKey);
  const models = collectModels(cfg, nestedCfg, envObj);
  const proposedId = makeCcsProviderId(appType, sourceName, sourceId);
  const displayName = `CCS · ${appLabel} · ${sourceName}`.slice(0, 80);
  let reason = '';
  if (!cleanUrl) reason = baseUrl ? 'Base URL 不合法或包含凭据' : '未找到 Base URL（可能是官方 OAuth / 订阅配置）';
  else if (!cleanKey) reason = '未找到 API Key（可能是 OAuth / 订阅登录，请在 Magpie 管理界面登录）';
  return {
    id: sourceId,
    sourceId,
    appType,
    appLabel,
    sourceName,
    displayName,
    protocol,
    baseUrl: cleanUrl,
    displayUrl: displayBaseUrl(cleanUrl),
    apiKey: cleanKey,
    models,
    proposedId,
    importable: Boolean(cleanUrl && cleanKey),
    reason,
  };
}

function toCcsPreview(item) {
  return {
    id: item.id,
    appType: item.appType,
    appLabel: item.appLabel,
    name: item.sourceName,
    displayName: item.displayName,
    protocol: item.protocol,
    baseUrl: item.displayUrl,
    host: (() => {
      try {
        return new URL(item.baseUrl).host;
      } catch {
        return '';
      }
    })(),
    modelCount: item.models.length,
    sampleModels: item.models.slice(0, 5),
    hasKey: Boolean(item.apiKey),
    importable: item.importable,
    reason: item.reason,
    proposedId: item.proposedId,
  };
}

async function readCcsProviderRows(dbFile) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    try {
      return db
        .prepare('select id, app_type, name, settings_config, category from providers order by sort_index, created_at')
        .all();
    } catch {
      return db.prepare('select id, app_type, name, settings_config, category from providers').all();
    }
  } finally {
    db.close();
  }
}

async function collectCcsProviders({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const ccsHome = resolveCcsHome({ env, home });
  const dbFile = path.join(ccsHome, 'cc-switch.db');
  if (!fs.existsSync(dbFile)) {
    return { found: false, ccsHome, database: dbFile, items: [] };
  }
  let rows;
  try {
    rows = await readCcsProviderRows(dbFile);
  } catch (err) {
    return { found: true, ccsHome, database: dbFile, items: [], error: `无法读取 CC Switch 数据库：${err?.message || err}` };
  }
  return {
    found: true,
    ccsHome,
    database: dbFile,
    items: (Array.isArray(rows) ? rows : []).map((row, index) => extractCcsProvider(row, index)),
  };
}

function ccsFingerprint(item) {
  return item.importable ? `${item.protocol}|${item.baseUrl}|${item.apiKey}` : '';
}

/** Preview importable providers from CC Switch's SQLite database (never returns API keys). */
export async function listCcsProviders({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const data = await collectCcsProviders({ env, home });
  const seen = new Map();
  const providers = data.items.map((item) => {
    const preview = toCcsPreview(item);
    const fingerprint = ccsFingerprint(item);
    if (fingerprint) {
      if (seen.has(fingerprint)) {
        preview.duplicate = true;
        preview.duplicateOf = seen.get(fingerprint);
      } else {
        seen.set(fingerprint, item.id);
      }
    }
    if (preview.duplicate === undefined) preview.duplicate = false;
    return preview;
  });
  return {
    found: data.found,
    ccsHome: data.ccsHome,
    database: data.database,
    totalCount: providers.length,
    importableCount: providers.filter((item) => item.importable).length,
    duplicateCount: providers.filter((item) => item.duplicate).length,
    providers,
    error: data.error || null,
  };
}

/**
 * Only a missing file counts as empty history; an unreadable or corrupt file
 * throws so the rollback history is never overwritten.
 */
function readCcsImportHistory(file) {
  if (!file) return [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw httpError(503, `无法读取 CCS 导入历史：${err?.message || err}`, 'CCS_HISTORY_UNREADABLE');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw httpError(500, `CCS 导入历史文件已损坏，请修复或移走后重试：${file}`, 'CCS_HISTORY_CORRUPT');
  }
  const batches = Array.isArray(parsed?.batches) ? parsed.batches : [];
  return batches.filter((item) => item && typeof item === 'object' && typeof item.id === 'string');
}

function writeCcsImportHistory(file, batches) {
  if (!file) return;
  writeFileAtomicSync(file, `${JSON.stringify({ batches }, null, 2)}\n`, { encoding: 'utf8' });
}

const PENDING_PROVIDER_KEY = '__agentsplit_pending__';

function scrubSecret(text, secret) {
  let output = String(text || '');
  if (secret) output = output.split(secret).join('<redacted>');
  output = output.replace(/\b(key|api_key|apiKey)=([^\s'"<>]+)/gi, '$1=<redacted>');
  return output;
}

/** Import selected CC Switch providers into Magpie via `magpie provider add` (keys never returned). */
export async function importCcsProviders({
  ids,
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  run = runMagpieCli,
  executable,
  historyFile = null,
  timeoutMs = 60000,
} = {}) {
  if (!Array.isArray(ids) || !ids.length) {
    throw httpError(400, '请选择要导入的 CCS Provider', 'INVALID_IDS');
  }
  const cleanIds = Array.from(new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))).slice(0, 100);
  if (!cleanIds.length) throw httpError(400, '请选择要导入的 CCS Provider', 'INVALID_IDS');
  const data = await collectCcsProviders({ env, home });
  if (!data.found) throw httpError(404, `未找到 CC Switch 数据库：${data.database}`, 'CCS_DB_NOT_FOUND');
  if (data.error) throw httpError(400, data.error, 'CCS_DB_ERROR');
  const byId = new Map(data.items.map((item) => [item.id, item]));
  const exeInfo = executable ? { path: executable, bundled: false } : resolveMagpieExecutable({ env });
  if (!exeInfo?.path) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  const imported = [];
  const skipped = [];
  const failed = [];
  const seenFingerprints = new Map();
  for (const id of cleanIds) {
    const item = byId.get(id);
    if (!item) {
      skipped.push({ id, name: `#${id}`, reason: 'CC Switch 中未找到该 Provider' });
      continue;
    }
    if (!item.importable) {
      skipped.push({ id, name: item.displayName, reason: item.reason || '无法导入' });
      continue;
    }
    const fingerprint = ccsFingerprint(item);
    if (fingerprint) {
      if (seenFingerprints.has(fingerprint)) {
        skipped.push({
          id,
          name: item.displayName,
          reason: `与本次选择的 #${seenFingerprints.get(fingerprint)} 重复（相同协议、URL 与 Key）`,
        });
        continue;
      }
      seenFingerprints.set(fingerprint, id);
    }
    const endpointField =
      item.protocol === 'anthropic' ? 'anthropic' : item.protocol === 'responses' ? 'responses' : item.protocol === 'gemini' ? 'gemini' : 'url';
    const args = [
      'provider',
      'add',
      item.proposedId,
      `id=${item.proposedId}`,
      `name=${item.displayName}`,
      `${endpointField}=${item.baseUrl}`,
    ];
    if (item.models.length) args.push(`models=${item.models.join(',')}`);
    args.push(`key=${PENDING_PROVIDER_KEY}`);
    let alreadyExists = false;
    try {
      const showResult = await run(exeInfo.path, ['provider', 'show', item.proposedId], {
        env: { ...env, NO_COLOR: '1' },
        timeout: 15000,
      });
      const showText = `${showResult?.stdout || ''}\n${showResult?.stderr || ''}`.trim();
      alreadyExists = Boolean(showText) && !/no provider/i.test(showText);
    } catch {
      alreadyExists = false;
    }
    if (alreadyExists) {
      skipped.push({ id, name: item.displayName, reason: 'Magpie 中已存在该 Provider（未覆盖原有配置）' });
      continue;
    }
    try {
      const result = await run(exeInfo.path, args, {
        env: { ...env, NO_COLOR: '1' },
        timeout: timeoutMs,
      });
      const output = scrubSecret(`${result?.stdout || ''}\n${result?.stderr || ''}`, item.apiKey);
      if (/already added|已经添加/i.test(output)) {
        skipped.push({ id, name: item.displayName, reason: 'Magpie 中已存在该 Provider（未覆盖原有配置）' });
      } else {
        const addedId = /added[^\n]*\(([^()\s]+)\)/i.exec(output)?.[1]?.trim() || '';
        const actualId = addedId || item.proposedId;
        if (addedId && addedId !== item.proposedId) {
          try {
            await run(exeInfo.path, ['provider', 'rm', addedId], {
              env: { ...env, NO_COLOR: '1' },
              timeout: 15000,
            });
          } catch {
            // Best-effort cleanup of an unexpected suffixed duplicate.
          }
          skipped.push({
            id,
            name: item.displayName,
            reason: `Magpie 中已存在同名 Provider（生成 ${addedId}），已跳过`,
          });
          continue;
        }
        try {
          await run(exeInfo.path, ['provider', 'key', actualId, '-'], {
            env: { ...env, NO_COLOR: '1' },
            timeout: timeoutMs,
            input: `${item.apiKey}\n`,
          });
          let fingerprint = '';
          try {
            const shown = await run(exeInfo.path, ['provider', 'show', actualId], {
              env: { ...env, NO_COLOR: '1' },
              timeout: 15000,
            });
            fingerprint = providerFingerprint(`${shown?.stdout || ''}\n${shown?.stderr || ''}`);
          } catch {
            // Ownership fingerprint is best-effort; rollback still validates IDs.
          }
          imported.push({
            id,
            name: item.displayName,
            providerId: actualId,
            ...(fingerprint ? { fingerprint } : {}),
            protocol: item.protocol,
            baseUrl: item.displayUrl,
            modelCount: item.models.length,
          });
        } catch (keyErr) {
          try {
            await run(exeInfo.path, ['provider', 'rm', actualId], {
              env: { ...env, NO_COLOR: '1' },
              timeout: 15000,
            });
          } catch {
            // Best-effort cleanup of the placeholder provider.
          }
          const keyMessage =
            scrubSecret(`${keyErr?.stderr || ''}\n${keyErr?.stdout || ''}`.trim(), item.apiKey).slice(0, 360) ||
            'Magpie 设置 Provider Key 失败';
          failed.push({
            id,
            name: item.displayName,
            error: `Provider 已创建但设置 Key 失败（已尝试清理）：${keyMessage}`,
          });
        }
      }
    } catch (err) {
      const rawMessage = `${err?.stderr || ''}\n${err?.stdout || ''}`.trim() || 'Magpie 添加 Provider 失败';
      const message = scrubSecret(rawMessage, item.apiKey).slice(0, 400);
      if (/already added|已经添加/i.test(message)) {
        skipped.push({ id, name: item.displayName, reason: 'Magpie 中已存在相同 Provider 和 Key' });
      } else {
        failed.push({ id, name: item.displayName, error: message });
      }
    }
  }
  let batchId = null;
  let historyError = null;
  if (historyFile && imported.length) {
    try {
      await serializeFileMutation(historyFile, () => {
        const batches = readCcsImportHistory(historyFile);
        const nextId = `ccs-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
        batches.push({
          id: nextId,
          createdAt: Date.now(),
          imported: imported.map((item) => ({ providerId: item.providerId, name: item.name, ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}) })),
          rolledBackAt: null,
        });
        writeCcsImportHistory(historyFile, batches.slice(-20));
        batchId = nextId;
      });
    } catch (err) {
      // The providers are already imported; report the history problem instead of failing the import.
      historyError = `导入已完成，但未能记录回滚历史：${err?.message || err}`;
    }
  }
  return {
    ok: failed.length === 0,
    batchId,
    historyError,
    requested: cleanIds.length,
    imported,
    skipped,
    failed,
    counts: {
      requested: cleanIds.length,
      imported: imported.length,
      skipped: skipped.length,
      failed: failed.length,
    },
  };
}

/** Remove every Magpie provider created by one CCS import batch. */
export async function rollbackCcsImport({
  batchId,
  historyFile,
  env = process.env,
  run = runMagpieCli,
  executable,
  timeoutMs = 30000,
} = {}) {
  const cleanBatchId = String(batchId || '').trim();
  if (!cleanBatchId || !historyFile) {
    throw httpError(400, '缺少要回滚的导入批次', 'INVALID_BATCH');
  }
  return serializeFileMutation(historyFile, async () => {
    const batches = readCcsImportHistory(historyFile);
    const batch = batches.find((item) => item.id === cleanBatchId);
    if (!batch) throw httpError(404, '导入批次不存在', 'BATCH_NOT_FOUND');
    if (batch.rolledBackAt) throw httpError(409, '该批次已经回滚', 'BATCH_ALREADY_ROLLED_BACK');
    const exeInfo = executable ? { path: executable } : resolveMagpieExecutable({ env });
    if (!exeInfo?.path) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
    const removed = [];
    const skipped = [];
    const failed = [];
    for (const entry of Array.isArray(batch.imported) ? batch.imported : []) {
      const providerId = String(entry?.providerId || '').trim();
      if (!providerId) continue;
      if (!REMOVABLE_PROVIDER_ID_RE.test(providerId)) {
        failed.push({ providerId, name: entry.name || providerId, error: 'Provider ID 不合法，已拒绝删除' });
        continue;
      }
      if (entry.fingerprint) {
        // Verify the provider still looks like the one this batch created so a
        // recreated or manually edited provider is never deleted by rollback.
        try {
          const shown = await run(exeInfo.path, ['provider', 'show', providerId], {
            env: { ...env, NO_COLOR: '1' },
            timeout: timeoutMs,
          });
          const actual = providerFingerprint(`${shown?.stdout || ''}\n${shown?.stderr || ''}`);
          if (actual !== entry.fingerprint) {
            if (!actual) skipped.push({ providerId, name: entry.name || providerId, reason: 'Magpie 中已不存在' });
            else failed.push({ providerId, name: entry.name || providerId, error: 'Provider 配置已变化，无法确认属于本批次，已跳过删除' });
            continue;
          }
        } catch (err) {
          const message = scrubSecret(`${err?.stderr || ''}\n${err?.stdout || ''}`.trim(), '').slice(0, 300) || '校验 Provider 归属失败';
          failed.push({ providerId, name: entry.name || providerId, error: message });
          continue;
        }
      }
      try {
        await run(exeInfo.path, ['provider', 'rm', providerId], {
          env: { ...env, NO_COLOR: '1' },
          timeout: timeoutMs,
        });
        removed.push({ providerId, name: entry.name || providerId });
      } catch (err) {
        const message = scrubSecret(`${err?.stderr || ''}\n${err?.stdout || ''}`.trim(), '').slice(0, 300) || '移除失败';
        if (/no provider|not found/i.test(message)) {
          skipped.push({ providerId, name: entry.name || providerId, reason: 'Magpie 中已不存在' });
        } else {
          failed.push({ providerId, name: entry.name || providerId, error: message });
        }
      }
    }
    // Re-read after the CLI awaits to preserve externally appended batches too.
    const latest = readCcsImportHistory(historyFile);
    const current = latest.find((item) => item.id === cleanBatchId);
    if (!current) throw httpError(409, '导入历史已改变，请刷新后重试', 'CCS_HISTORY_CHANGED');
    current.rolledBackAt = failed.length ? null : Date.now();
    current.imported = failed;
    writeCcsImportHistory(historyFile, latest);
    return {
      ok: failed.length === 0,
      batchId: cleanBatchId,
      removed,
      skipped,
      failed,
      counts: { removed: removed.length, skipped: skipped.length, failed: failed.length },
    };
  });
}

/** Copy the CC Switch data directory into AgentSplit's backup folder. */
export async function backupCcsConfig({
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  backupRoot,
  now = Date.now(),
} = {}) {
  const source = resolveCcsHome({ env, home });
  let stat;
  try {
    stat = await fsp.stat(source);
  } catch {
    throw httpError(404, `未找到 CC Switch 数据目录：${source}`, 'CCS_NOT_FOUND');
  }
  if (!stat.isDirectory()) throw httpError(400, `CC Switch 路径不是目录：${source}`, 'CCS_NOT_FOUND');
  const root = backupRoot
    ? path.resolve(backupRoot)
    : path.join(env.AGENTSPLIT_HOME ? path.resolve(env.AGENTSPLIT_HOME) : path.join(home, '.agentsplit'), 'backups');
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const target = path.join(root, `ccs-${stamp}`);
  await fsp.mkdir(root, { recursive: true });
  await fsp.cp(source, target, { recursive: true, force: false, errorOnExist: false });
  let files = 0;
  try {
    const entries = await fsp.readdir(target, { recursive: true, withFileTypes: true });
    files = entries.filter((entry) => entry.isFile()).length;
  } catch {
    files = 0;
  }
  return { ok: true, source, target, files };
}
