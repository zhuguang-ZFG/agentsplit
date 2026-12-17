import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { resolveMagpieApiKey, resolveMagpieUrl } from './magpie.js';

const PROVIDER_TYPES = new Set(['openai', 'openai_responses', 'kimi', 'anthropic']);
const MODEL_RE = /^[A-Za-z0-9_.@+:/[\]-]{1,200}$/;
const API_KEY_ENV_RE = /^[A-Z_][A-Z0-9_]{1,60}$/;
const MODEL_KEY_RE = /^[A-Za-z0-9._-]+$/;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/**
 * Embit stores per-project state under <EMBIT_HOME or <agentRoot>/.embit>/projects/<sha256-prefix>
 * (see embedded-agent/src/launcher.mjs). Keep this check in sync so the app can
 * initialize a project before launching `chat` for the first time.
 */
export function embitProjectHome(agentExecutable, cwd, env = process.env) {
  const agentRoot = path.dirname(path.resolve(agentExecutable));
  const stateRoot = path.resolve(cwd, env.EMBIT_HOME || path.join(agentRoot, '.embit'));
  let canonical;
  try {
    canonical = fs.realpathSync(path.resolve(cwd));
  } catch {
    canonical = path.resolve(cwd);
  }
  const key = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 20);
  return path.join(stateRoot, 'projects', key);
}

export function embitNeedsInit(agentExecutable, cwd, env = process.env) {
  try {
    return !fs.existsSync(path.join(embitProjectHome(agentExecutable, cwd, env), 'config.toml'));
  } catch {
    return false;
  }
}

function isMagpieBaseUrl(baseUrl, env = process.env) {
  if (!baseUrl) return false;
  try {
    const target = new URL(baseUrl);
    const magpie = new URL(resolveMagpieUrl(env));
    return target.origin === magpie.origin;
  } catch {
    return false;
  }
}

/** Read the per-project Embit config.toml (model, provider, base URL, API key env). */
export function readEmbitConfig(agentExecutable, cwd, env = process.env) {
  if (!agentExecutable) {
    return {
      initialized: false,
      configFile: null,
      defaultModelKey: null,
      model: null,
      providerType: null,
      baseUrl: null,
      apiKeyEnv: null,
      usesMagpie: false,
      modelConfigured: false,
    };
  }
  const executable = path.resolve(agentExecutable);
  const projectHome = embitProjectHome(executable, path.resolve(cwd || '.'), env);
  const configFile = path.join(projectHome, 'config.toml');
  let text = null;
  try {
    const stat = fs.statSync(configFile);
    if (stat.isFile() && stat.size <= 512 * 1024) text = fs.readFileSync(configFile, 'utf8');
  } catch {
    // not initialized yet
  }
  if (text === null) {
    return {
      initialized: false,
      configFile,
      defaultModelKey: null,
      model: null,
      providerType: null,
      baseUrl: null,
      apiKeyEnv: null,
      usesMagpie: false,
      modelConfigured: false,
    };
  }
  let parsed = null;
  try {
    parsed = parseToml(text);
  } catch {
    parsed = null;
  }
  const defaultModelKey =
    (typeof parsed?.default_model === 'string' && parsed.default_model) ||
    (/^\s*default_model\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null);
  const modelBlock = defaultModelKey && parsed?.models && typeof parsed.models === 'object'
    ? parsed.models[defaultModelKey]
    : null;
  const providerKey = modelBlock?.provider || 'embit';
  const providerBlock =
    parsed?.providers && typeof parsed.providers === 'object' ? parsed.providers[providerKey] || parsed.providers.embit : null;
  const regexField = (key) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text)?.[1] ?? null;
  const model = typeof modelBlock?.model === 'string' ? modelBlock.model : regexField('model');
  const providerType = typeof providerBlock?.type === 'string' ? providerBlock.type : regexField('type');
  const baseUrl = typeof providerBlock?.base_url === 'string' ? providerBlock.base_url : regexField('base_url');
  const apiKeyEnv = typeof providerBlock?.api_key_env === 'string' ? providerBlock.api_key_env : regexField('api_key_env');
  return {
    initialized: true,
    configFile,
    defaultModelKey,
    model,
    providerType,
    baseUrl,
    apiKeyEnv,
    usesMagpie: isMagpieBaseUrl(baseUrl, env),
    modelConfigured: Boolean(defaultModelKey),
  };
}

function hasLocalApiKey(home, apiKeyEnv) {
  if (!home || !API_KEY_ENV_RE.test(apiKeyEnv || '')) return false;
  const file = path.join(home, 'credentials.json');
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 64 * 1024) return false;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && typeof parsed[apiKeyEnv] === 'string' && parsed[apiKeyEnv]);
  } catch {
    return false;
  }
}

/** Read-only Embit installation/project readiness for the launch UI. */
export function describeEmbit(agentExecutable, cwd, env = process.env) {
  const projectPath = path.resolve(cwd || '.');
  if (!agentExecutable) {
    return { installed: false, name: 'Embit', projectPath };
  }
  const executable = path.resolve(agentExecutable);
  const agentRoot = path.dirname(executable);
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(agentRoot, 'package.json'), 'utf8')).version || null;
  } catch {
    // version is optional
  }
  let engineVersion = null;
  try {
    engineVersion =
      JSON.parse(fs.readFileSync(path.join(agentRoot, 'runtime', 'kimi-code', 'embit-runtime.json'), 'utf8')).engineVersion ||
      null;
  } catch {
    // engine metadata is optional
  }
  const enginePresent = fs.existsSync(path.join(agentRoot, 'runtime', 'kimi-code', 'dist', 'main.mjs'));
  const config = readEmbitConfig(executable, projectPath, env);
  const modelEnv = Boolean(env.EMBIT_MODEL);
  const baseUrlEnv = Boolean(env.EMBIT_BASE_URL);
  const apiKeyEnv = API_KEY_ENV_RE.test(config.apiKeyEnv || '') ? config.apiKeyEnv : 'EMBIT_API_KEY';
  const envKeyPresent = Boolean(env[apiKeyEnv]);
  const projectHome = config.configFile ? path.dirname(config.configFile) : embitProjectHome(executable, projectPath, env);
  const localKeyPresent = !envKeyPresent && hasLocalApiKey(projectHome, apiKeyEnv);
  return {
    installed: true,
    name: 'Embit',
    path: executable,
    version,
    engineVersion,
    enginePresent,
    projectPath,
    configHome: path.dirname(config.configFile || ''),
    configFile: config.configFile,
    initialized: config.initialized,
    modelConfigured: config.modelConfigured,
    defaultModelKey: config.defaultModelKey,
    model: config.model,
    providerType: config.providerType,
    baseUrl: config.baseUrl,
    apiKeyEnv,
    usesMagpie: config.usesMagpie,
    apiKeyPresent: envKeyPresent || localKeyPresent,
    apiKeySource: envKeyPresent ? 'environment' : localKeyPresent ? 'local-file' : 'missing',
    modelEnvConfigured: modelEnv && baseUrlEnv,
    modelEnvMismatch: modelEnv !== baseUrlEnv,
  };
}

function upsertTomlSection(text, section, pairs, extraPairs = []) {
  const lines = text.split(/\r?\n/);
  const header = `[${section}]`;
  const headerIndex = lines.findIndex((line) => line.trim() === header);
  if (headerIndex === -1) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', header, ...[...pairs, ...extraPairs].map(([key, value]) => `${key} = ${value}`), '');
    return lines.join('\n');
  }
  let end = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      end = i;
      break;
    }
  }
  for (const [key, value] of pairs) {
    const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
    let replaced = false;
    for (let i = headerIndex + 1; i < end; i++) {
      if (keyRe.test(lines[i])) {
        lines[i] = `${key} = ${value}`;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      lines.splice(end, 0, `${key} = ${value}`);
      end++;
    }
  }
  return lines.join('\n');
}

function ensureDefaultModel(text, modelKey) {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => /^\s*default_model\s*=/.test(line));
  if (index >= 0) {
    lines[index] = `default_model = ${JSON.stringify(modelKey)}`;
  } else {
    const firstSection = lines.findIndex((line) => line.trim().startsWith('['));
    const position = firstSection === -1 ? lines.length : firstSection;
    lines.splice(position, 0, `default_model = ${JSON.stringify(modelKey)}`, '');
  }
  return lines.join('\n');
}

/**
 * Point an initialized Embit project at a model endpoint (e.g. the embedded Magpie
 * gateway) by updating config.toml while preserving unrelated settings and rules.
 */
export function configureEmbitProject({
  agentExecutable,
  cwd,
  env = process.env,
  model,
  baseUrl,
  providerType = 'openai',
  apiKeyEnv = 'EMBIT_API_KEY',
}) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const executable = path.resolve(agentExecutable);
  const projectPath = path.resolve(cwd || '.');
  const cleanModel = String(model ?? '').trim();
  if (!MODEL_RE.test(cleanModel)) throw httpError(400, '模型 ID 不合法', 'INVALID_MODEL');
  const cleanBaseUrl = String(baseUrl ?? resolveMagpieUrl(env) + '/v1').trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(cleanBaseUrl);
  } catch {
    throw httpError(400, 'Base URL 不合法', 'INVALID_BASE_URL');
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw httpError(400, 'Base URL 必须是 HTTP(S) 地址且不能包含凭据', 'INVALID_BASE_URL');
  }
  const cleanProvider = String(providerType || 'openai').trim();
  if (!PROVIDER_TYPES.has(cleanProvider)) throw httpError(400, '不支持的 Embit provider 类型', 'INVALID_PROVIDER');
  const cleanKeyEnv = String(apiKeyEnv || 'EMBIT_API_KEY').trim();
  if (!API_KEY_ENV_RE.test(cleanKeyEnv)) throw httpError(400, 'API Key 环境变量名不合法', 'INVALID_KEY_ENV');

  const current = readEmbitConfig(executable, projectPath, env);
  if (!current.initialized || !current.configFile) {
    throw httpError(409, 'Embit 工程尚未初始化，请先启动一次 Embit（首次启动会自动初始化）或运行 embit-agent init', 'EMBIT_NOT_INITIALIZED');
  }
  let text = fs.readFileSync(current.configFile, 'utf8');
  const candidateKey = /^\s*default_model\s*=\s*"([^"]+)"/m.exec(text)?.[1];
  const modelKey = candidateKey && MODEL_KEY_RE.test(candidateKey) ? candidateKey : 'embit-default';
  text = ensureDefaultModel(text, modelKey);
  text = upsertTomlSection(text, 'providers.embit', [
    ['type', JSON.stringify(cleanProvider)],
    ['base_url', JSON.stringify(cleanBaseUrl)],
    ['api_key_env', JSON.stringify(cleanKeyEnv)],
  ]);
  text = upsertTomlSection(
    text,
    `models.${modelKey}`,
    [
      ['provider', '"embit"'],
      ['model', JSON.stringify(cleanModel)],
    ],
    [
      ['max_context_size', '131072'],
      ['capabilities', '["tool_use"]'],
    ],
  );
  if (!/\n$/.test(text)) text += '\n';
  const tmp = `${current.configFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, current.configFile);
  return {
    ok: true,
    configFile: current.configFile,
    modelKey,
    model: cleanModel,
    baseUrl: cleanBaseUrl,
    providerType: cleanProvider,
    apiKeyEnv: cleanKeyEnv,
  };
}

/** Runtime env variables needed when an Embit project points at the embedded Magpie gateway. */
export function embitMagpieRuntimeEnv(agentExecutable, cwd, env = process.env) {
  const config = readEmbitConfig(agentExecutable, cwd, env);
  if (!config.initialized || !config.usesMagpie) return {};
  const keyName = API_KEY_ENV_RE.test(config.apiKeyEnv || '') ? config.apiKeyEnv : 'EMBIT_API_KEY';
  return { [keyName]: resolveMagpieApiKey({ env }) };
}
