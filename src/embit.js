import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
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

const MAX_CREDENTIAL_BYTES = 64 * 1024;

function loadCredentialStore(home, { strict = false } = {}) {
  const file = path.join(home, 'credentials.json');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    if (strict) throw httpError(400, 'Embit 凭据文件不可读', 'INVALID_CREDENTIALS');
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) {
    if (strict) throw httpError(400, 'Embit 凭据文件不合法', 'INVALID_CREDENTIALS');
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    if (strict) throw httpError(400, 'Embit 凭据文件不是合法 JSON', 'INVALID_CREDENTIALS');
    return null;
  }
}

function writeCredentialStore(home, store) {
  const file = path.join(home, 'credentials.json');
  const keys = Object.keys(store).filter((key) => typeof store[key] === 'string' && store[key]);
  if (!keys.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(Object.fromEntries(keys.map((key) => [key, store[key]])), null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw httpError(500, `写入 Embit 凭据失败：${err?.message || err}`, 'CREDENTIAL_WRITE_FAILED');
  }
}

function hasLocalApiKey(home, apiKeyEnv) {
  if (!home || !API_KEY_ENV_RE.test(apiKeyEnv || '')) return false;
  const store = loadCredentialStore(home);
  return Boolean(store && typeof store[apiKeyEnv] === 'string' && store[apiKeyEnv]);
}

export function saveEmbitProjectCredential(
  agentExecutable,
  cwd,
  env = process.env,
  { apiKeyEnv = 'EMBIT_API_KEY', apiKey } = {},
) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const cleanKeyEnv = String(apiKeyEnv || 'EMBIT_API_KEY').trim();
  if (!API_KEY_ENV_RE.test(cleanKeyEnv)) throw httpError(400, 'API Key 环境变量名不合法', 'INVALID_KEY_ENV');
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!cleanKey || cleanKey.length > 4096 || /[\x00-\x1f\x7f]/.test(cleanKey)) {
    throw httpError(400, 'API Key 不能为空且不能包含控制字符', 'INVALID_API_KEY');
  }
  const home = embitProjectHome(path.resolve(agentExecutable), path.resolve(cwd || '.'), env);
  const store = loadCredentialStore(home, { strict: true }) || {};
  store[cleanKeyEnv] = cleanKey;
  writeCredentialStore(home, store);
  return { ok: true, apiKeyEnv: cleanKeyEnv, apiKeyPresent: true };
}

export function clearEmbitProjectCredential(
  agentExecutable,
  cwd,
  env = process.env,
  { apiKeyEnv = 'EMBIT_API_KEY' } = {},
) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const cleanKeyEnv = String(apiKeyEnv || 'EMBIT_API_KEY').trim();
  if (!API_KEY_ENV_RE.test(cleanKeyEnv)) throw httpError(400, 'API Key 环境变量名不合法', 'INVALID_KEY_ENV');
  const home = embitProjectHome(path.resolve(agentExecutable), path.resolve(cwd || '.'), env);
  const store = loadCredentialStore(home, { strict: true }) || {};
  const removed = Object.prototype.hasOwnProperty.call(store, cleanKeyEnv);
  if (removed) {
    delete store[cleanKeyEnv];
    writeCredentialStore(home, store);
  }
  return { ok: true, removed, apiKeyEnv: cleanKeyEnv, apiKeyPresent: Boolean(env[cleanKeyEnv]) };
}

export function copyEmbitProjectCredential({
  agentExecutable,
  fromCwd,
  toCwd,
  env = process.env,
  apiKeyEnv = 'EMBIT_API_KEY',
} = {}) {
  if (!agentExecutable || !fromCwd || !toCwd) return false;
  const cleanKeyEnv = API_KEY_ENV_RE.test(apiKeyEnv || '') ? apiKeyEnv : 'EMBIT_API_KEY';
  const executable = path.resolve(agentExecutable);
  const fromHome = embitProjectHome(executable, path.resolve(fromCwd), env);
  const toHome = embitProjectHome(executable, path.resolve(toCwd), env);
  if (fromHome === toHome) return false;
  const source = loadCredentialStore(fromHome);
  const value = source && typeof source[cleanKeyEnv] === 'string' ? source[cleanKeyEnv] : '';
  if (!value) return false;
  const target = loadCredentialStore(toHome, { strict: true }) || {};
  if (typeof target[cleanKeyEnv] === 'string' && target[cleanKeyEnv]) return false;
  target[cleanKeyEnv] = value;
  writeCredentialStore(toHome, target);
  return true;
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

function isTomlTableHeader(line) {
  return /^\s*\[{1,2}[^\[\]]+\]{1,2}\s*(?:#.*)?$/.test(line);
}

function tomlSectionName(line) {
  const match = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line);
  return match ? match[1].trim() : null;
}

/** Split a TOML line into code and an optional trailing comment outside quotes. */
function splitTomlInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return { code: line.slice(0, i), comment: line.slice(i) };
    }
  }
  return { code: line, comment: '' };
}

function upsertTomlSection(text, section, pairs, extraPairs = []) {
  const lines = text.split(/\r?\n/);
  const header = `[${section}]`;
  const headerIndex = lines.findIndex((line) => tomlSectionName(line) === section);
  if (headerIndex === -1) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', header, ...[...pairs, ...extraPairs].map(([key, value]) => `${key} = ${value}`), '');
    return lines.join('\n');
  }
  let end = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (isTomlTableHeader(lines[i])) {
      end = i;
      break;
    }
  }
  for (const [key, value] of pairs) {
    const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
    let replaced = false;
    for (let i = headerIndex + 1; i < end; i++) {
      if (keyRe.test(lines[i])) {
        const { comment } = splitTomlInlineComment(lines[i]);
        lines[i] = `${key} = ${value}${comment ? ` ${comment}` : ''}`;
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
  let firstSection = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (isTomlTableHeader(lines[i])) {
      firstSection = i;
      break;
    }
  }
  let index = -1;
  for (let i = 0; i < firstSection; i++) {
    if (/^\s*default_model\s*=/.test(lines[i])) {
      index = i;
      break;
    }
  }
  const assignment = `default_model = ${JSON.stringify(modelKey)}`;
  if (index >= 0) {
    const { comment } = splitTomlInlineComment(lines[index]);
    lines[index] = `${assignment}${comment ? ` ${comment}` : ''}`;
  } else {
    const insert = firstSection < lines.length ? [assignment, ''] : [assignment];
    lines.splice(firstSection, 0, ...insert);
  }
  return lines.join('\n');
}

function validateEmbitConfigValues({ env = process.env, model, baseUrl, providerType = 'openai', apiKeyEnv = 'EMBIT_API_KEY' } = {}) {
  const cleanModel = String(model ?? '').trim();
  if (!MODEL_RE.test(cleanModel)) throw httpError(400, '模型 ID 不合法', 'INVALID_MODEL');
  const cleanBaseUrl = String(baseUrl ?? `${resolveMagpieUrl(env).replace(/\/+$/, '')}/v1`).trim();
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
  return { cleanModel, cleanBaseUrl, cleanProvider, cleanKeyEnv };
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
  const { cleanModel, cleanBaseUrl, cleanProvider, cleanKeyEnv } = validateEmbitConfigValues({
    env,
    model,
    baseUrl,
    providerType,
    apiKeyEnv,
  });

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
  try {
    fs.copyFileSync(current.configFile, `${current.configFile}.bak`);
  } catch {
    // Backup is best-effort; the atomic rename below still protects the config.
  }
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

function commandFailure(err) {
  const text = String(err?.stderr || err?.stdout || err?.message || '').trim();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.slice(-3).join(' | ') || '未知错误').slice(0, 500);
}

function defaultEmbitRun(command, args, { env = process.env, cwd, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { env, cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = String(stdout || '');
          err.stderr = String(stderr || '');
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

function resolveEmbitInitInvocation(agentExecutable) {
  const root = path.dirname(agentExecutable);
  const entry = path.join(root, 'bin', 'embit-agent.mjs');
  if (fs.existsSync(entry)) {
    const bundledNode = path.join(root, 'tools', process.platform === 'win32' ? 'node.exe' : 'node');
    if (fs.existsSync(bundledNode)) {
      return { command: bundledNode, prefixArgs: [entry], env: {}, cwd: root, shellCmd: false };
    }
    return {
      command: process.execPath,
      prefixArgs: [entry],
      env: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      cwd: root,
      shellCmd: false,
    };
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(agentExecutable)) {
    return { command: process.env.ComSpec || 'cmd.exe', prefixArgs: [], env: {}, cwd: root, shellCmd: true };
  }
  return { command: agentExecutable, prefixArgs: [], env: {}, cwd: root, shellCmd: false };
}

/**
 * Initialize an Embit project when needed, then write model configuration.
 * Optionally stores a project-local API key or copies one from a preset's
 * source project (without ever exposing credential values in responses).
 */
export async function initializeAndConfigureEmbitProject({
  agentExecutable,
  cwd,
  env = process.env,
  model,
  baseUrl,
  providerType = 'openai',
  apiKeyEnv = 'EMBIT_API_KEY',
  apiKey = '',
  credentialSourceProject = '',
  run = defaultEmbitRun,
} = {}) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const executable = path.resolve(agentExecutable);
  const projectPath = path.resolve(cwd || '.');
  const { cleanModel, cleanBaseUrl, cleanProvider, cleanKeyEnv } = validateEmbitConfigValues({
    env,
    model,
    baseUrl,
    providerType,
    apiKeyEnv,
  });
  const current = readEmbitConfig(executable, projectPath, env);
  let initializedNow = false;
  if (!current.initialized) {
    const cli = resolveEmbitInitInvocation(executable);
    let args;
    if (cli.shellCmd) {
      const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
      const line = [
        quote(executable),
        'init',
        '--project',
        quote(projectPath),
        '--model',
        quote(cleanModel),
        '--base-url',
        quote(cleanBaseUrl),
        '--provider',
        quote(cleanProvider),
      ].join(' ');
      args = ['/d', '/s', '/c', line];
    } else {
      args = [
        ...cli.prefixArgs,
        'init',
        '--project',
        projectPath,
        '--model',
        cleanModel,
        '--base-url',
        cleanBaseUrl,
        '--provider',
        cleanProvider,
      ];
    }
    try {
      await run(cli.command, args, { cwd: cli.cwd, env: { ...env, ...cli.env }, timeout: 30000 });
    } catch (err) {
      throw httpError(502, `初始化 Embit 工程失败：${commandFailure(err)}`, 'EMBIT_INIT_FAILED');
    }
    const afterInit = readEmbitConfig(executable, projectPath, env);
    if (!afterInit.initialized) {
      throw httpError(502, '初始化 Embit 工程失败：未生成 config.toml', 'EMBIT_INIT_FAILED');
    }
    initializedNow = true;
  }
  const result = configureEmbitProject({
    agentExecutable: executable,
    cwd: projectPath,
    env,
    model: cleanModel,
    baseUrl: cleanBaseUrl,
    providerType: cleanProvider,
    apiKeyEnv: cleanKeyEnv,
  });
  let credentialSaved = false;
  let credentialCopied = false;
  if (apiKey) {
    saveEmbitProjectCredential(executable, projectPath, env, { apiKeyEnv: cleanKeyEnv, apiKey });
    credentialSaved = true;
  } else if (credentialSourceProject) {
    credentialCopied = copyEmbitProjectCredential({
      agentExecutable: executable,
      fromCwd: credentialSourceProject,
      toCwd: projectPath,
      env,
      apiKeyEnv: cleanKeyEnv,
    });
  }
  return { ...result, initializedNow, credentialSaved, credentialCopied };
}
