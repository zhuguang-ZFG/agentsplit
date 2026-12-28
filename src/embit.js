import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { resolveCommandInvocation, runCommandCapture } from './command-launch.js';
import { renameSyncWithRetry, serializeFileMutation } from './file-store.js';
import { resolveMagpieApiKey, resolveMagpieUrl } from './magpie.js';

const PROVIDER_TYPES = new Set(['openai', 'openai_responses', 'kimi', 'anthropic']);
const MODEL_RE = /^[A-Za-z0-9_.@+:/[\]][A-Za-z0-9_.@+:/[\]-]{0,199}$/;
const API_KEY_ENV_RE = /^[A-Z_][A-Z0-9_]{1,60}$/;
const MAX_CREDENTIAL_BYTES = 128 * 1024;
const CREDENTIAL_ENTROPY = 'Embit.credentials.v1';
const CREDENTIAL_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const CREDENTIAL_STORES = new Set(['file', 'windows-dpapi']);
const RUNTIME_LAYOUTS = ['embit', 'kimi-code'];

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function readJsonFile(file, maxBytes = 2 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isEmbitInstallRoot(dir) {
  try {
    if (fs.existsSync(path.join(dir, 'bin', 'embit-agent.mjs'))) return true;
    if (fs.existsSync(path.join(dir, 'runtime', 'embit')) || fs.existsSync(path.join(dir, 'runtime', 'kimi-code'))) {
      return true;
    }
    return readJsonFile(path.join(dir, 'package.json'), 256 * 1024)?.name === 'embit-embedded-agent';
  } catch {
    return false;
  }
}

function wrapperTargetFile(file) {
  if (!/\.(cmd|bat)$/i.test(file)) return null;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > 16 * 1024) return null;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':') || /^(?:rem\b|@echo\b|setlocal\b|endlocal\b|exit\b|if\b)/i.test(trimmed)) {
      continue;
    }
    const quoted = /"([^"\r\n]+\.(?:cmd|bat|mjs|js|exe))"/i.exec(trimmed);
    const bare = /(?:^|\s)([A-Za-z]:[\\/][^\s"]+\.(?:cmd|bat|mjs|js))/i.exec(trimmed);
    const candidate = quoted?.[1] || bare?.[1] || '';
    if (!candidate || candidate.includes('%')) continue;
    try {
      if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore broken wrapper targets
    }
  }
  return null;
}

/**
 * Resolve the real Embit installation root through PATH shims such as
 * `~/.local/bin/embit-agent.cmd -> D:/.../Embit/embit-agent.cmd`.
 */
export function resolveEmbitRoot(agentExecutable) {
  if (!agentExecutable) return '';
  let current = path.resolve(agentExecutable);
  try {
    current = fs.realpathSync(current);
  } catch {
    // keep the resolved path when realpath is unavailable
  }
  const seen = new Set();
  for (let hop = 0; hop < 4; hop += 1) {
    const visitKey = process.platform === 'win32' ? current.toLowerCase() : current;
    if (seen.has(visitKey)) break;
    seen.add(visitKey);
    let dir = path.dirname(current);
    const base = path.basename(current).toLowerCase();
    if ((base === 'embit-agent.mjs' || base === 'embit-agent.js') && path.basename(dir).toLowerCase() === 'bin') {
      dir = path.dirname(dir);
    }
    if (isEmbitInstallRoot(dir)) return dir;
    const next = wrapperTargetFile(current);
    if (!next) return dir;
    current = next;
  }
  return path.dirname(current);
}

function embitRuntimeInfo(root) {
  for (const layout of RUNTIME_LAYOUTS) {
    const dir = path.join(root, 'runtime', layout);
    const main = path.join(dir, 'dist', 'main.mjs');
    const meta = readJsonFile(path.join(dir, 'embit-runtime.json'), 256 * 1024);
    if (!fs.existsSync(dir) && !fs.existsSync(main) && !meta) continue;
    return {
      layout,
      dir,
      enginePresent: fs.existsSync(main),
      engineVersion: typeof meta?.engineVersion === 'string' ? meta.engineVersion : null,
    };
  }
  return { layout: null, dir: null, enginePresent: false, engineVersion: null };
}

function withinDirectory(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function readProjectFile(projectRoot, relative, maxBytes = 1024 * 1024) {
  try {
    const root = fs.realpathSync(projectRoot);
    const candidate = path.resolve(root, relative);
    if (!withinDirectory(root, candidate)) return null;
    const real = fs.realpathSync(candidate);
    if (!withinDirectory(root, real)) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(real, 'utf8');
  } catch {
    return null;
  }
}

function withoutCmakeComments(source) {
  const stripped = String(source || '').replace(/#\[(=*)\[[\s\S]*?\]\1\]/g, '');
  let quoted = false;
  let out = '';
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '\\' && quoted && i + 1 < stripped.length) {
      out += ch + stripped[++i];
    } else if (ch === '"') {
      quoted = !quoted;
      out += ch;
    } else if (ch === '#' && !quoted) {
      while (i < stripped.length && stripped[i] !== '\n') i += 1;
      out += '\n';
    } else {
      out += ch;
    }
  }
  return out;
}

/** Read-only project profile/target summary matching Embit's `inspect --project`. */
export function inspectEmbitProject(projectPath) {
  const root = path.resolve(projectPath || '.');
  const base = { profile: 'unknown', name: path.basename(root), manifest: null };
  try {
    if (!fs.statSync(root).isDirectory()) return base;
  } catch {
    return base;
  }
  const manifestText = readProjectFile(root, 'CMakeLists.txt');
  const source = withoutCmakeComments(manifestText || '');
  const idfInclude =
    /\binclude\s*\(\s*"?(?:\$ENV\{IDF_PATH\}|\$\{IDF_PATH\})[\\/]tools[\\/]cmake[\\/]project\.cmake"?\s*\)/i;
  const declaration = /\bproject\s*\(\s*(?:"([^"\r\n]+)"|([^\s)]+))/i.exec(source);
  const declared = declaration?.[1] ?? declaration?.[2];
  const result = {
    ...base,
    name: declared && !declared.includes('$') ? declared : base.name,
    profile: idfInclude.test(source) && declaration ? 'esp-idf' : 'unknown',
    manifest: manifestText === null ? null : path.join(root, 'CMakeLists.txt'),
  };
  const targets = [];
  for (const relative of ['sdkconfig', 'build/CMakeCache.txt', 'sdkconfig.defaults']) {
    const text = readProjectFile(root, relative);
    if (text === null) continue;
    const match = relative.endsWith('CMakeCache.txt')
      ? /^IDF_TARGET(?::[^=\r\n]+)?=([^\s\r\n]+)/m.exec(text)
      : /^CONFIG_IDF_TARGET="([^"\r\n]+)"/m.exec(text);
    if (match) targets.push({ target: match[1], source: relative });
  }
  if (targets.length) {
    result.target = targets[0].target;
    result.targetSource = targets[0].source;
    const configured = targets.filter(({ source: file }) => file !== 'sdkconfig.defaults');
    if (new Set(configured.map(({ target }) => target)).size > 1) result.targetConflicts = configured;
  }
  return result;
}

function readEmbitGatewaySummary(stateRoot) {
  const data = readJsonFile(path.join(stateRoot, 'gateway-client.json'), 128 * 1024);
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.url !== 'string') return null;
  let host = '';
  try {
    const parsed = new URL(data.url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    host = parsed.host;
  } catch {
    return null;
  }
  return {
    configured: true,
    host,
    tunneled: Boolean(data.sshTunnel),
    fallbacks: Array.isArray(data.fallbacks) ? data.fallbacks.length : 0,
  };
}

function embitProjectMcpConfigured(projectHome) {
  const data = readJsonFile(path.join(projectHome, 'mcp.json'), 128 * 1024);
  return Boolean(data?.mcpServers && typeof data.mcpServers === 'object' && data.mcpServers.embit);
}

/**
 * Embit stores per-project state under <EMBIT_HOME or <agentRoot>/.embit>/projects/<sha256-prefix>
 * (see embedded-agent/src/launcher.mjs). Keep this check in sync so the app can
 * initialize a project before launching `chat` for the first time.
 */
export function embitProjectHome(agentExecutable, cwd, env = process.env) {
  const agentRoot = resolveEmbitRoot(agentExecutable) || path.dirname(path.resolve(agentExecutable));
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

function comparablePathKey(value) {
  let target = String(value || '').trim();
  if (!target) return '';
  try {
    target = fs.realpathSync(target);
  } catch {
    target = path.resolve(target);
  }
  target = target.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

/**
 * Read recent Embit sessions for a project from
 * `<EMBIT_HOME>/projects/<hash>/session_index.jsonl` (newest first).
 */
export function readEmbitSessions(agentExecutable, cwd, env = process.env, { limit = 20 } = {}) {
  if (!agentExecutable) return [];
  const projectPath = path.resolve(cwd || '.');
  const projectHome = embitProjectHome(path.resolve(agentExecutable), projectPath, env);
  const file = path.join(projectHome, 'session_index.jsonl');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return [];
  }
  // Anti-symlink/hardlink guard: reflink copies keep nlink 1, while a hardlinked
  // index could expose another file's contents, so only singly-linked files pass.
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) return [];
  const maxRead = 512 * 1024;
  let text = '';
  let partialFirstLine = false;
  try {
    if (stat.size <= maxRead) {
      text = fs.readFileSync(file, 'utf8');
    } else {
      const start = stat.size - maxRead;
      const fd = fs.openSync(file, 'r');
      try {
        const previous = Buffer.alloc(1);
        fs.readSync(fd, previous, 0, 1, start - 1);
        partialFirstLine = previous[0] !== 0x0a;
        const buffer = Buffer.alloc(maxRead);
        const bytes = fs.readSync(fd, buffer, 0, maxRead, start);
        text = buffer.subarray(0, bytes).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return [];
  }
  const lines = text.split(/\r?\n/);
  // Only drop the first line when the tail window cut through it; if the
  // window happens to start right after a newline it is a complete entry.
  if (partialFirstLine) lines.shift();
  const projectKey = comparablePathKey(projectPath);
  const seen = new Set();
  const sessions = [];
  const max = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
  for (let i = lines.length - 1; i >= 0 && sessions.length < max; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue;
    const sessionId = entry.sessionId.trim();
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(sessionId) || seen.has(sessionId)) continue;
    const workDir = typeof entry.workDir === 'string' ? entry.workDir : '';
    if (!workDir || comparablePathKey(workDir) !== projectKey) continue;
    const sessionDir =
      typeof entry.sessionDir === 'string' && path.isAbsolute(entry.sessionDir) ? entry.sessionDir : null;
    let updatedAt = 0;
    if (sessionDir) {
      try {
        updatedAt = fs.statSync(sessionDir).mtimeMs || 0;
      } catch {
        // session directory may have been pruned
      }
    }
    seen.add(sessionId);
    sessions.push({
      sessionId,
      sessionDir,
      workDir,
      clientKind: typeof entry.clientKind === 'string' ? entry.clientKind : null,
      updatedAt,
    });
  }
  return sessions;
}

/**
 * Async counterpart of `readEmbitSessions` used by periodic pane tracking so
 * flushing the session index never blocks the server event loop.
 */
export async function readEmbitSessionsAsync(agentExecutable, cwd, env = process.env, { limit = 20 } = {}) {
  if (!agentExecutable) return [];
  const projectPath = path.resolve(cwd || '.');
  const projectHome = embitProjectHome(path.resolve(agentExecutable), projectPath, env);
  const file = path.join(projectHome, 'session_index.jsonl');
  let stat;
  try {
    stat = await fsp.lstat(file);
  } catch {
    return [];
  }
  // Anti-symlink/hardlink guard: reflink copies keep nlink 1, while a hardlinked
  // index could expose another file's contents, so only singly-linked files pass.
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) return [];
  const maxRead = 512 * 1024;
  let text = '';
  let partialFirstLine = false;
  try {
    if (stat.size <= maxRead) {
      text = await fsp.readFile(file, 'utf8');
    } else {
      const start = stat.size - maxRead;
      const handle = await fsp.open(file, 'r');
      try {
        const previous = Buffer.alloc(1);
        await handle.read(previous, 0, 1, start - 1);
        partialFirstLine = previous[0] !== 0x0a;
        const buffer = Buffer.alloc(maxRead);
        const { bytesRead } = await handle.read(buffer, 0, maxRead, start);
        text = buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close().catch(() => {});
      }
    }
  } catch {
    return [];
  }
  const lines = text.split(/\r?\n/);
  if (partialFirstLine) lines.shift();
  const projectKey = comparablePathKey(projectPath);
  const seen = new Set();
  const sessions = [];
  const max = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
  for (let i = lines.length - 1; i >= 0 && sessions.length < max; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue;
    const sessionId = entry.sessionId.trim();
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(sessionId) || seen.has(sessionId)) continue;
    const workDir = typeof entry.workDir === 'string' ? entry.workDir : '';
    if (!workDir || comparablePathKey(workDir) !== projectKey) continue;
    const sessionDir =
      typeof entry.sessionDir === 'string' && path.isAbsolute(entry.sessionDir) ? entry.sessionDir : null;
    seen.add(sessionId);
    sessions.push({ sessionId, sessionDir, workDir,
      clientKind: typeof entry.clientKind === 'string' ? entry.clientKind : null, updatedAt: 0 });
  }
  // Session directory stats are independent; bound their concurrency.
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, sessions.length) }, async () => {
    for (let index = next; index < sessions.length; index = next) {
      next += 1;
      const dir = sessions[index].sessionDir;
      if (!dir) continue;
      try { sessions[index].updatedAt = (await fsp.stat(dir)).mtimeMs || 0; } catch { /* pruned */ }
    }
  }));
  return sessions;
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

const credentialCache = new Map();

function runPowerShell(powershell, args, { input, env, timeout, maxBuffer }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(
        powershell,
        args,
        { encoding: 'utf8', windowsHide: true, timeout, maxBuffer, ...(env ? { env } : {}) },
        (error, stdout) => resolve({ error, stdout: String(stdout || '') }),
      );
    } catch (error) {
      resolve({ error, stdout: '' });
      return;
    }
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

async function runWindowsDpapi(inputBase64, action) {
  if (process.platform !== 'win32' || !['Protect', 'Unprotect'].includes(action)) {
    throw new Error('Windows DPAPI credential protection is unavailable.');
  }
  const script = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $entropy = [Text.Encoding]::UTF8.GetBytes('${CREDENTIAL_ENTROPY}'); $result = [Security.Cryptography.ProtectedData]::${action}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const powershell = path.join(
    process.env.SystemRoot || 'C:/Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
  const result = await runPowerShell(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: inputBase64,
    timeout: 15000,
    maxBuffer: 256 * 1024,
  });
  const output = result.stdout.trim();
  if (result.error || !/^[A-Za-z0-9+/]+={0,2}$/.test(output)) {
    throw new Error('Windows DPAPI credential operation failed; the existing file has been preserved.');
  }
  return output;
}

const defaultCredentialCrypto = Object.freeze({
  protect(value) {
    return runWindowsDpapi(Buffer.from(String(value), 'utf8').toString('base64'), 'Protect');
  },
  async unprotect(ciphertext) {
    const output = await runWindowsDpapi(String(ciphertext), 'Unprotect');
    return Buffer.from(output, 'base64').toString('utf8');
  },
});

function credentialCodec(options = {}) {
  const custom = options.credentialCrypto;
  if (custom && typeof custom.protect === 'function' && typeof custom.unprotect === 'function') return custom;
  return defaultCredentialCrypto;
}

function validateCredentialData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return Object.entries(data).every(([name, value]) => CREDENTIAL_KEY_RE.test(name) && typeof value === 'string');
}

function invalidCredentialError() {
  return httpError(400, 'Embit 凭据文件不合法或无法解锁（保持原文件不变）', 'INVALID_CREDENTIALS');
}

async function readCredentialStore(home, { strict = false, ...options } = {}) {
  const file = path.join(home, 'credentials.json');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return { data: {}, source: 'missing', file };
    if (strict) throw httpError(400, 'Embit 凭据文件不可读', 'INVALID_CREDENTIALS');
    return { data: null, source: null, file, error: true };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_CREDENTIAL_BYTES) {
    if (strict) throw invalidCredentialError();
    return { data: null, source: null, file, error: true };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    if (strict) throw httpError(400, 'Embit 凭据文件不是合法 JSON', 'INVALID_CREDENTIALS');
    return { data: null, source: null, file, error: true };
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.storage !== undefined) {
    const codec = credentialCodec(options);
    const validEnvelope =
      parsed.storage === 'windows-dpapi' &&
      parsed.schemaVersion === 1 &&
      typeof parsed.ciphertext === 'string' &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(parsed.ciphertext);
    if (!validEnvelope) {
      if (strict) throw invalidCredentialError();
      return { data: null, source: null, file, error: true };
    }
    let plain;
    const cacheKey =
      codec === defaultCredentialCrypto ? parsed.ciphertext : `custom:${parsed.ciphertext}`;
    if (codec === defaultCredentialCrypto && credentialCache.has(cacheKey)) {
      plain = credentialCache.get(cacheKey);
    } else {
      try {
        plain = JSON.parse(await codec.unprotect(parsed.ciphertext));
      } catch {
        if (strict) throw invalidCredentialError();
        return { data: null, source: null, file, error: true };
      }
      if (codec === defaultCredentialCrypto) {
        if (credentialCache.size >= 8) credentialCache.delete(credentialCache.keys().next().value);
        credentialCache.set(cacheKey, plain);
      }
    }
    if (!validateCredentialData(plain)) {
      if (strict) throw invalidCredentialError();
      return { data: null, source: null, file, error: true };
    }
    return { data: plain, source: 'windows-dpapi', file };
  }
  if (!validateCredentialData(parsed)) {
    if (strict) throw invalidCredentialError();
    return { data: null, source: null, file, error: true };
  }
  return { data: parsed, source: 'local-file', file };
}

function resolveCredentialStore(existingSource, explicit, options = {}) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    if (!CREDENTIAL_STORES.has(explicit)) {
      throw httpError(400, '不支持的 Embit 凭据存储类型', 'INVALID_CREDENTIAL_STORE');
    }
    if (explicit === 'windows-dpapi' && !options.credentialCrypto && process.platform !== 'win32') {
      throw httpError(400, 'Windows DPAPI 仅在 Windows 上可用', 'INVALID_CREDENTIAL_STORE');
    }
    return explicit;
  }
  if (existingSource === 'local-file' || existingSource === 'windows-dpapi') return existingSource;
  return process.platform === 'win32' ? 'windows-dpapi' : 'file';
}

async function writeCredentialStore(home, store, storage = 'file', options = {}) {
  const file = path.join(home, 'credentials.json');
  const keys = Object.keys(store).filter((key) => CREDENTIAL_KEY_RE.test(key) && typeof store[key] === 'string' && store[key]);
  // Validate the parent before deleting the final credential as well as before writing.
  try {
    const stat = fs.lstatSync(home);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw httpError(400, 'Credential directory must be a real directory.', 'INVALID_CREDENTIALS');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      if (err?.status) throw err;
      throw httpError(400, 'Credential directory is invalid.', 'INVALID_CREDENTIALS');
    }
  }
  if (!keys.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    if (fs.lstatSync(home).isSymbolicLink()) throw new Error('credential directory must not be a link');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw httpError(400, 'Embit 凭据目录不合法', 'INVALID_CREDENTIALS');
  }
  const values = Object.fromEntries(keys.map((key) => [key, store[key]]));
  let payload;
  try {
    payload =
      storage === 'windows-dpapi'
        ? {
            schemaVersion: 1,
            storage,
            ciphertext: await credentialCodec(options).protect(JSON.stringify(values)),
          }
        : values;
  } catch (err) {
    throw httpError(500, `写入 Embit 凭据失败：${err?.message || err}`, 'CREDENTIAL_WRITE_FAILED');
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); // wx: refuse symlinks/existing files
    renameSyncWithRetry(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw httpError(500, `写入 Embit 凭据失败：${err?.message || err}`, 'CREDENTIAL_WRITE_FAILED');
  }
}

async function localCredentialState(home, apiKeyEnv, options = {}) {
  if (!home || !API_KEY_ENV_RE.test(apiKeyEnv || '')) {
    return { present: false, source: 'missing', error: false, data: {} };
  }
  const store = await readCredentialStore(home, options);
  if (!store.data) return { present: false, source: 'missing', error: Boolean(store.error), data: {} };
  return {
    present: typeof store.data[apiKeyEnv] === 'string' && Boolean(store.data[apiKeyEnv]),
    source: store.source,
    error: false,
    data: store.data,
  };
}

function validateEmbitApiKey(apiKey) {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!cleanKey || cleanKey.length > 4096 || /[\x00-\x1f\x7f]/.test(cleanKey)) {
    throw httpError(400, 'API Key 不能为空且不能包含控制字符', 'INVALID_API_KEY');
  }
  return cleanKey;
}

export async function saveEmbitProjectCredential(
  agentExecutable,
  cwd,
  env = process.env,
  { apiKeyEnv = 'EMBIT_API_KEY', apiKey, credentialStore, credentialCrypto } = {},
) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const cleanKeyEnv = String(apiKeyEnv || 'EMBIT_API_KEY').trim();
  if (!API_KEY_ENV_RE.test(cleanKeyEnv)) throw httpError(400, 'API Key 环境变量名不合法', 'INVALID_KEY_ENV');
  const cleanKey = validateEmbitApiKey(apiKey);
  const options = { credentialCrypto };
  const home = embitProjectHome(path.resolve(agentExecutable), path.resolve(cwd || '.'), env);
  return serializeFileMutation(path.join(home, 'credentials.json'), async () => {
    const existing = await readCredentialStore(home, { strict: true, ...options });
    const storage = resolveCredentialStore(existing.source, credentialStore, options);
    const store = { ...(existing.data || {}), [cleanKeyEnv]: cleanKey };
    await writeCredentialStore(home, store, storage, options);
    return { ok: true, apiKeyEnv: cleanKeyEnv, apiKeyPresent: true, credentialStore: storage };
  });
}

export async function clearEmbitProjectCredential(
  agentExecutable,
  cwd,
  env = process.env,
  { apiKeyEnv = 'EMBIT_API_KEY', credentialCrypto } = {},
) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const cleanKeyEnv = String(apiKeyEnv || 'EMBIT_API_KEY').trim();
  if (!API_KEY_ENV_RE.test(cleanKeyEnv)) throw httpError(400, 'API Key 环境变量名不合法', 'INVALID_KEY_ENV');
  const options = { credentialCrypto };
  const home = embitProjectHome(path.resolve(agentExecutable), path.resolve(cwd || '.'), env);
  return serializeFileMutation(path.join(home, 'credentials.json'), async () => {
    const existing = await readCredentialStore(home, { strict: true, ...options });
    const store = { ...(existing.data || {}) };
    const removed = Object.prototype.hasOwnProperty.call(store, cleanKeyEnv);
    if (removed) {
      delete store[cleanKeyEnv];
      const storage = resolveCredentialStore(existing.source, undefined, options);
      await writeCredentialStore(home, store, storage, options);
    }
    return { ok: true, removed, apiKeyEnv: cleanKeyEnv, apiKeyPresent: Boolean(env[cleanKeyEnv]) };
  });
}

export async function secureEmbitProjectCredential(
  agentExecutable,
  cwd,
  env = process.env,
  { credentialCrypto } = {},
) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const options = { credentialCrypto };
  if (!options.credentialCrypto && process.platform !== 'win32') {
    throw httpError(400, 'Windows DPAPI 仅在 Windows 上可用', 'INVALID_CREDENTIAL_STORE');
  }
  const home = embitProjectHome(path.resolve(agentExecutable), path.resolve(cwd || '.'), env);
  return serializeFileMutation(path.join(home, 'credentials.json'), async () => {
    const existing = await readCredentialStore(home, { strict: true, ...options });
    if (existing.source === 'missing') {
      return { ok: true, migrated: false, credentialStore: 'missing' };
    }
    if (existing.source === 'windows-dpapi') {
      return { ok: true, migrated: false, credentialStore: 'windows-dpapi' };
    }
    await writeCredentialStore(home, existing.data || {}, 'windows-dpapi', options);
    return { ok: true, migrated: true, credentialStore: 'windows-dpapi' };
  });
}

export async function copyEmbitProjectCredential({
  agentExecutable,
  fromCwd,
  toCwd,
  env = process.env,
  apiKeyEnv = 'EMBIT_API_KEY',
  credentialStore,
  credentialCrypto,
} = {}) {
  if (!agentExecutable || !fromCwd || !toCwd) return false;
  const cleanKeyEnv = API_KEY_ENV_RE.test(apiKeyEnv || '') ? apiKeyEnv : 'EMBIT_API_KEY';
  const options = { credentialCrypto };
  const executable = path.resolve(agentExecutable);
  const fromHome = embitProjectHome(executable, path.resolve(fromCwd), env);
  const toHome = embitProjectHome(executable, path.resolve(toCwd), env);
  if (fromHome === toHome) return false;
  const source = await readCredentialStore(fromHome, options);
  const value = source.data && typeof source.data[cleanKeyEnv] === 'string' ? source.data[cleanKeyEnv] : '';
  if (!value) return false;
  return serializeFileMutation(path.join(toHome, 'credentials.json'), async () => {
    const target = await readCredentialStore(toHome, { strict: true, ...options });
    if (target.data && typeof target.data[cleanKeyEnv] === 'string' && target.data[cleanKeyEnv]) return false;
    const storage = resolveCredentialStore(
      target.source === 'missing' ? source.source : target.source,
      credentialStore,
      options,
    );
    await writeCredentialStore(toHome, { ...(target.data || {}), [cleanKeyEnv]: value }, storage, options);
    return true;
  });
}

/** Read-only Embit installation/project readiness for the launch UI. */
export async function describeEmbit(agentExecutable, cwd, env = process.env, options = {}) {
  const projectPath = path.resolve(cwd || '.');
  if (!agentExecutable) {
    return { installed: false, name: 'Embit', projectPath, initialized: false };
  }
  const executable = path.resolve(agentExecutable);
  const agentRoot = resolveEmbitRoot(executable) || path.dirname(executable);
  let version = readJsonFile(path.join(agentRoot, 'package.json'), 256 * 1024)?.version || null;
  const runtime = embitRuntimeInfo(agentRoot);
  if (!version && runtime.dir) {
    version = readJsonFile(path.join(runtime.dir, 'package.json'), 256 * 1024)?.version || null;
  }
  const config = readEmbitConfig(executable, projectPath, env);
  const modelEnv = Boolean(env.EMBIT_MODEL);
  const baseUrlEnv = Boolean(env.EMBIT_BASE_URL);
  const apiKeyEnv = API_KEY_ENV_RE.test(config.apiKeyEnv || '') ? config.apiKeyEnv : 'EMBIT_API_KEY';
  const envKeyPresent = Boolean(env[apiKeyEnv]);
  const projectHome = config.configFile ? path.dirname(config.configFile) : embitProjectHome(executable, projectPath, env);
  const stateRoot = path.resolve(projectPath, env.EMBIT_HOME || path.join(agentRoot, '.embit'));
  const localKey = envKeyPresent
    ? { present: false, source: 'missing', error: false }
    : await localCredentialState(projectHome, apiKeyEnv, { credentialCrypto: options.credentialCrypto });
  const localSource = localKey.present ? localKey.source : null;
  const apiKeyPresent = envKeyPresent || localKey.present;
  const modelReady = Boolean(config.model && config.providerType && config.baseUrl);
  const managedModel = config.defaultModelKey === 'embit-default';
  const launchReady =
    config.initialized &&
    Boolean(config.defaultModelKey) &&
    (!managedModel || (modelReady && apiKeyPresent));
  const gateway = readEmbitGatewaySummary(stateRoot);
  return {
    installed: true,
    name: 'Embit',
    path: executable,
    root: agentRoot,
    version,
    engineVersion: runtime.engineVersion,
    enginePresent: runtime.enginePresent,
    runtimeLayout: runtime.layout,
    agentPresent: fs.existsSync(path.join(agentRoot, 'agents', 'embedded.md')),
    nodePresent:
      Boolean(env.EMBIT_NODE && fs.existsSync(env.EMBIT_NODE)) ||
      fs.existsSync(path.join(agentRoot, 'tools', process.platform === 'win32' ? 'node.exe' : 'node')),
    projectPath,
    projectInfo: inspectEmbitProject(projectPath),
    configHome: projectHome,
    configFile: config.configFile,
    initialized: config.initialized,
    modelConfigured: config.modelConfigured,
    modelReady,
    managedModel,
    launchReady,
    defaultModelKey: config.defaultModelKey,
    model: config.model,
    providerType: config.providerType,
    baseUrl: config.baseUrl,
    apiKeyEnv,
    usesMagpie: config.usesMagpie,
    apiKeyPresent,
    apiKeySource: envKeyPresent ? 'environment' : localSource || 'missing',
    credentialStore: envKeyPresent ? null : localSource,
    credentialError: localKey.error,
    mcpConfigured: embitProjectMcpConfigured(projectHome),
    gatewayConfigured: Boolean(gateway?.configured),
    gatewayHost: gateway?.host || null,
    gatewayTunneled: Boolean(gateway?.tunneled),
    gatewayFallbacks: gateway?.fallbacks || 0,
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
  const keyPattern = (key) => new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  for (const [key, value] of pairs) {
    const keyRe = keyPattern(key);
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
  // Extra pairs are defaults for an existing section: add them only when the
  // key is absent so user-customized values (e.g. max_context_size) survive.
  for (const [key, value] of extraPairs) {
    const keyRe = keyPattern(key);
    let present = false;
    for (let i = headerIndex + 1; i < end; i++) {
      if (keyRe.test(lines[i])) {
        present = true;
        break;
      }
    }
    if (!present) {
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
  // Match `embit-agent model configure`: always manage the canonical
  // embit-default model key/provider pair that Embit's model status/test read.
  const modelKey = 'embit-default';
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
  const tmp = `${current.configFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
    try {
      fs.copyFileSync(current.configFile, `${current.configFile}.bak`);
    } catch {
      // Backup is best-effort; the atomic rename below still protects the config.
    }
    renameSyncWithRetry(tmp, current.configFile);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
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

function existingDirectory(candidate) {
  if (typeof candidate !== 'string' || !candidate || candidate.includes('\0')) return null;
  try {
    const resolved = path.resolve(candidate);
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function existingFile(candidate) {
  if (typeof candidate !== 'string' || !candidate || candidate.includes('\0')) return null;
  try {
    const resolved = path.resolve(candidate);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    if (process.platform !== 'win32') fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    return null;
  }
}

function pathLookup(name, env = process.env, extraDirs = []) {
  if (!name || /[\\/]/.test(name)) return existingFile(name);
  const pathValue =
    Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const extensions =
    process.platform === 'win32'
      ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  const directories = [
    ...extraDirs.filter(Boolean),
    ...String(pathValue).split(path.delimiter).filter(Boolean),
  ];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, path.extname(name) ? name : `${name}${extension}`);
      const found = existingFile(candidate);
      if (found) return found;
    }
  }
  return null;
}

function inspectEmbitToolchain(env = process.env) {
  const missing = [];
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const toolsPath = path.resolve(env.IDF_TOOLS_PATH || path.join(home, '.espressif'));
  const metadata = readJsonFile(path.join(toolsPath, 'idf-env.json'), 4 * 1024 * 1024);
  const installations = Object.entries(
    metadata?.idfInstalled && typeof metadata.idfInstalled === 'object' ? metadata.idfInstalled : {},
  ).filter(([, value]) => value && typeof value === 'object');
  const selected = metadata?.idfSelectedId || metadata?.idfSelected;
  installations.sort(([first], [second]) => Number(second === selected) - Number(first === selected));
  const isIdfDirectory = (candidate) => {
    const dir = existingDirectory(candidate);
    return dir && existingFile(path.join(dir, 'tools', 'idf.py')) ? dir : null;
  };
  let idfPath = null;
  if (env.IDF_PATH) idfPath = isIdfDirectory(env.IDF_PATH);
  else {
    const candidates = [
      ...installations.map(([, value]) => value.path),
      path.join(home, 'esp', 'esp-idf'),
      path.join(home, 'esp-idf'),
      path.join(toolsPath, 'esp-idf'),
    ];
    for (const candidate of candidates) {
      idfPath = isIdfDirectory(candidate);
      if (idfPath) break;
    }
  }
  if (!idfPath) missing.push('IDF_PATH');
  const entry = installations.find(
    ([, value]) => idfPath && comparablePathKey(value.path) === comparablePathKey(idfPath),
  )?.[1];
  let version = null;
  if (idfPath) {
    try {
      const match = /v?(\d+\.\d+(?:\.\d+)?)/.exec(fs.readFileSync(path.join(idfPath, 'version.txt'), 'utf8'));
      if (match) version = match[1];
    } catch {
      // version metadata is optional
    }
  }
  if (!version && typeof entry?.version === 'string') version = entry.version;
  const pythonCandidates = (dir) =>
    process.platform === 'win32'
      ? [path.join(dir, 'Scripts', 'python.exe'), path.join(dir, 'python.exe')]
      : [path.join(dir, 'bin', 'python'), path.join(dir, 'bin', 'python3')];
  let python = null;
  let pythonEnvPath = null;
  if (env.IDF_PYTHON_ENV_PATH) {
    pythonEnvPath = existingDirectory(env.IDF_PYTHON_ENV_PATH);
    if (pythonEnvPath) python = pythonCandidates(pythonEnvPath).map(existingFile).find(Boolean) || null;
  } else {
    python = existingFile(entry?.python ?? entry?.pythonPath);
    if (python) {
      const parentName = path.basename(path.dirname(python)).toLowerCase();
      if (['scripts', 'bin'].includes(parentName)) {
        pythonEnvPath = existingDirectory(path.dirname(path.dirname(python)));
      }
    } else {
      const base = path.join(toolsPath, 'python_env');
      const branch = /^(\d+\.\d+)/.exec(version || '')?.[1];
      try {
        const names = fs
          .readdirSync(base, { withFileTypes: true })
          .filter(
            (item) =>
              item.isDirectory() &&
              (branch ? item.name.startsWith(`idf${branch}_`) : /^idf[^/\\]+_env$/.test(item.name)),
          )
          .map((item) => item.name)
          .sort((first, second) => second.localeCompare(first, undefined, { numeric: true }));
        for (const name of names) {
          const dir = path.join(base, name);
          const exe = pythonCandidates(dir).map(existingFile).find(Boolean);
          if (exe) {
            python = exe;
            pythonEnvPath = existingDirectory(dir);
            break;
          }
        }
      } catch {
        // python_env directory not present
      }
    }
  }
  if (!python) missing.push('IDF_PYTHON_ENV_PATH');
  return {
    available: missing.length === 0,
    ...(idfPath ? { idfPath } : {}),
    ...(python ? { python } : {}),
    toolsPath,
    ...(pythonEnvPath ? { pythonEnvPath } : {}),
    ...(version ? { version } : {}),
    missing,
    warnings: [],
    verification: 'paths-only',
  };
}

const SERIAL_PORT_CACHE_MS = 5000;
let serialPortCache = null;

/** True when a cached serial-port probe may be reused for `key`. */
export function isSerialPortCacheFresh(cache, key, now = Date.now()) {
  if (!cache || cache.key !== key) return false;
  // Coalesce concurrent callers onto an in-flight Promise; a settled result
  // expires SERIAL_PORT_CACHE_MS after the probe completed.
  if (typeof cache.result?.then === 'function') return true;
  return now - cache.at < SERIAL_PORT_CACHE_MS;
}

function serialPortCacheKey(powershell, env) {
  const pathValue = env?.PATH ?? env?.Path ?? '';
  return [powershell, env?.SystemRoot || '', env?.WINDIR || '', pathValue].join('\0');
}

async function enumerateSerialPorts(env, options = {}) {
  if (Array.isArray(options.serialPorts)) {
    return { ports: [...new Set(options.serialPorts.map((port) => String(port).trim()).filter(Boolean))] };
  }
  if (process.platform === 'win32') {
    const powershell = path.join(
      env.SystemRoot || env.WINDIR || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    if (!existingFile(powershell)) {
      return { ports: [], warning: 'Windows PowerShell was not found; serial port enumeration is unavailable.' };
    }
    const script = '[Console]::Out.WriteLine(([System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object -Unique) -join "`n")';
    const cacheKey = serialPortCacheKey(powershell, env);
    if (isSerialPortCacheFresh(serialPortCache, cacheKey)) return serialPortCache.result;
    const pending = runPowerShell(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env,
      timeout: 10000,
      maxBuffer: 64 * 1024,
    }).then((res) => {
      if (res.error) return { ports: [], warning: 'Serial port enumeration failed.' };
      const ports = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().toUpperCase())
        .filter((line) => /^COM\d{1,3}$/.test(line));
      const result = { ports: [...new Set(ports)] };
      // TTL starts when the probe completes, not when it was launched.
      if (serialPortCache?.result === pending) serialPortCache = { key: cacheKey, at: Date.now(), result };
      return result;
    });
    serialPortCache = { key: cacheKey, at: Date.now(), result: pending };
    const result = await pending;
    if (result.warning && serialPortCache?.result === pending) serialPortCache = null;
    return result;
  }
  const ports = [];
  try {
    for (const name of fs.readdirSync('/dev')) {
      if (/^(?:ttyUSB|ttyACM|ttyAMA|ttyS\d|cu\.usb|tty\.usb)/.test(name)) ports.push(`/dev/${name}`);
    }
  } catch {
    // /dev unavailable
  }
  return { ports: ports.sort() };
}

async function inspectEmbitHardware(env = process.env, { projectInfo = {}, toolchain = null } = {}, options = {}) {
  const serial = await enumerateSerialPorts(env, options);
  const summary = toolchain || inspectEmbitToolchain(env);
  const pythonEnvPath = summary.pythonEnvPath || null;
  const pythonBinDir = pythonEnvPath
    ? path.join(pythonEnvPath, process.platform === 'win32' ? 'Scripts' : 'bin')
    : null;
  let esptool = null;
  if (env.EMBIT_ESPTOOL_PATH) {
    const explicit = existingFile(env.EMBIT_ESPTOOL_PATH);
    if (explicit) esptool = { available: true, executable: explicit, args: [], source: 'EMBIT_ESPTOOL_PATH' };
  }
  if (!esptool) {
    const found = pathLookup(process.platform === 'win32' ? 'esptool.exe' : 'esptool', env, [pythonBinDir]);
    if (found) esptool = { available: true, executable: found, args: [], source: 'PATH' };
    else if (summary.python) esptool = { available: true, executable: summary.python, args: ['-m', 'esptool'], source: 'python -m esptool' };
    else esptool = { available: false };
  }
  let openocd = null;
  if (env.EMBIT_OPENOCD_PATH) {
    const explicit = existingFile(env.EMBIT_OPENOCD_PATH);
    if (explicit) openocd = { available: true, path: explicit, source: 'EMBIT_OPENOCD_PATH' };
  }
  if (!openocd && summary.toolsPath) {
    try {
      const base = path.join(summary.toolsPath, 'tools', 'openocd-esp32');
      const binary = process.platform === 'win32' ? 'openocd.exe' : 'openocd';
      const versions = fs
        .readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((first, second) => second.localeCompare(first, undefined, { numeric: true }));
      for (const version of versions) {
        const found = existingFile(path.join(base, version, 'openocd-esp32', 'bin', binary));
        if (found) {
          openocd = { available: true, path: found, source: 'newest-toolchain' };
          break;
        }
      }
    } catch {
      // openocd not installed under toolchain
    }
  }
  if (!openocd) {
    const found = pathLookup(process.platform === 'win32' ? 'openocd.exe' : 'openocd', env, [pythonBinDir]);
    if (found) openocd = { available: true, path: found, source: 'PATH' };
    else openocd = { available: false };
  }
  let gdb = null;
  if (env.EMBIT_GDB_PATH) {
    const explicit = existingFile(env.EMBIT_GDB_PATH);
    if (explicit) gdb = { available: true, path: explicit, source: 'EMBIT_GDB_PATH' };
  }
  if (!gdb) {
    const target = String(projectInfo.target || '');
    const names =
      process.platform === 'win32'
        ? target === 'esp32'
          ? ['xtensa-esp32-elf-gdb.exe']
          : /^esp32(c2|c3|c5|c6|h2|h4|p4)/.test(target)
            ? ['riscv32-esp-elf-gdb.exe']
            : ['xtensa-esp32s3-elf-gdb.exe', 'xtensa-esp32-elf-gdb.exe', 'riscv32-esp-elf-gdb.exe', 'gdb.exe']
        : /^esp32(c2|c3|c5|c6|h2|h4|p4)/.test(target)
          ? ['riscv32-esp-elf-gdb', 'gdb']
          : ['xtensa-esp32-elf-gdb', 'riscv32-esp-elf-gdb', 'gdb'];
    for (const name of names) {
      const found = pathLookup(name, env, [pythonBinDir]);
      if (found) {
        gdb = { available: true, path: found, source: 'toolchain-or-PATH' };
        break;
      }
    }
    if (!gdb) gdb = { available: false };
  }
  const tools = {
    idf: summary.available
      ? { available: true, version: summary.version || null, python: summary.python || null, idfPath: summary.idfPath || null }
      : { available: false },
    esptool,
    openocd,
    gdb,
  };
  const remediation = [];
  if (!summary.available) {
    remediation.push({
      tool: 'idf',
      code: 'IDF_UNAVAILABLE',
      message: 'Install ESP-IDF or set IDF_TOOLS_PATH / IDF_PATH / IDF_PYTHON_ENV_PATH.',
    });
  }
  if (!esptool.available) remediation.push({ tool: 'esptool', code: 'ESPTOOL_UNAVAILABLE', message: 'Install ESP-IDF Python tools or set EMBIT_ESPTOOL_PATH.' });
  if (!openocd.available) remediation.push({ tool: 'openocd', code: 'OPENOCD_UNAVAILABLE', message: 'Install ESP-IDF OpenOCD or set EMBIT_OPENOCD_PATH.' });
  if (!gdb.available) remediation.push({ tool: 'gdb', code: 'GDB_UNAVAILABLE', message: 'Install ESP-IDF GDB or set EMBIT_GDB_PATH.' });
  if (!serial.ports.length) {
    remediation.push({
      tool: 'serial',
      code: 'NO_SERIAL_PORTS',
      message: 'No serial ports were enumerated; connect the board and check its USB cable/driver.',
    });
  }
  return {
    platform: process.platform,
    arch: process.arch,
    serialPorts: serial.ports,
    ...(serial.warning ? { warnings: [serial.warning] } : {}),
    tools,
    ...(remediation.length ? { remediation } : {}),
  };
}

export async function inspectEmbitDoctor(agentExecutable, cwd, env = process.env, options = {}) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const executable = path.resolve(agentExecutable);
  const projectPath = path.resolve(cwd || '.');
  const agentRoot = resolveEmbitRoot(executable) || path.dirname(executable);
  const runtime = embitRuntimeInfo(agentRoot);
  const version =
    readJsonFile(path.join(agentRoot, 'package.json'), 256 * 1024)?.version ||
    (runtime.dir ? readJsonFile(path.join(runtime.dir, 'package.json'), 256 * 1024)?.version : null) ||
    null;
  const config = readEmbitConfig(executable, projectPath, env);
  const apiKeyEnv = API_KEY_ENV_RE.test(config.apiKeyEnv || '') ? config.apiKeyEnv : 'EMBIT_API_KEY';
  const envKeyPresent = Boolean(env[apiKeyEnv]);
  const projectHome = config.configFile ? path.dirname(config.configFile) : embitProjectHome(executable, projectPath, env);
  const stateRoot = path.resolve(projectPath, env.EMBIT_HOME || path.join(agentRoot, '.embit'));
  const local = envKeyPresent
    ? { present: false, source: 'missing', error: false }
    : await localCredentialState(projectHome, apiKeyEnv, { credentialCrypto: options.credentialCrypto });
  const apiKeyPresent = envKeyPresent || local.present;
  const modelReady = Boolean(config.model && config.providerType && config.baseUrl);
  const projectInfo = inspectEmbitProject(projectPath);
  const toolchain = inspectEmbitToolchain(env);
  const hardware = await inspectEmbitHardware(env, { projectInfo, toolchain }, options);
  const gateway = readEmbitGatewaySummary(stateRoot);
  const nodePresent =
    Boolean(env.EMBIT_NODE && fs.existsSync(env.EMBIT_NODE)) ||
    fs.existsSync(path.join(agentRoot, 'tools', process.platform === 'win32' ? 'node.exe' : 'node'));
  const agentPresent = fs.existsSync(path.join(agentRoot, 'agents', 'embedded.md'));
  const logoPresent = fs.existsSync(path.join(agentRoot, 'assets', 'embit-256.png'));
  const checks = {
    node: nodePresent,
    engine: runtime.enginePresent,
    agent: agentPresent,
    logo: logoPresent,
    config: config.initialized,
    modelConfig: config.modelConfigured && modelReady,
    apiKey: apiKeyPresent,
    mcpBridge: embitProjectMcpConfigured(projectHome),
    gateway: Boolean(gateway?.configured),
    toolchain: toolchain.available,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    name: 'Embit',
    version,
    engineVersion: runtime.engineVersion,
    runtimeLayout: runtime.layout,
    projectPath,
    projectInfo,
    home: projectHome,
    configFile: config.configFile,
    checks,
    model: {
      initialized: config.initialized,
      configured: config.modelConfigured,
      modelReady,
      managedModel: config.defaultModelKey === 'embit-default',
      provider: config.providerType,
      baseUrl: config.baseUrl,
      model: config.model,
      apiKeyEnv,
      apiKeyPresent,
      apiKeySource: envKeyPresent ? 'environment' : local.present ? local.source : 'missing',
      credentialStore: envKeyPresent ? null : local.present ? local.source : null,
      credentialError: local.error,
      usesMagpie: config.usesMagpie,
    },
    toolchain,
    hardware,
  };
}

function redactSecret(value, secret) {
  const text = String(value ?? '');
  if (!secret) return text;
  return text.split(secret).join('[redacted]');
}

async function readBoundedModelResponse(response, maxBytes = 1024 * 1024) {
  const declared = Number(response?.headers?.get?.('content-length') ?? 0);
  if (declared > maxBytes) {
    try {
      await response.body?.cancel?.();
    } catch {
      // ignore cancellation errors
    }
    throw Object.assign(new Error('Model endpoint response exceeds the 1 MiB limit.'), {
      code: 'MODEL_RESPONSE_TOO_LARGE',
    });
  }
  const chunks = [];
  let bytes = 0;
  if (response?.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of response.body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        throw Object.assign(new Error('Model endpoint response exceeds the 1 MiB limit.'), {
          code: 'MODEL_RESPONSE_TOO_LARGE',
        });
      }
      chunks.push(buffer);
    }
  } else if (typeof response?.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw Object.assign(new Error('Model endpoint response exceeds the 1 MiB limit.'), {
        code: 'MODEL_RESPONSE_TOO_LARGE',
      });
    }
    chunks.push(buffer);
  } else if (typeof response?.text === 'function') {
    const buffer = Buffer.from(await response.text(), 'utf8');
    if (buffer.length > maxBytes) {
      throw Object.assign(new Error('Model endpoint response exceeds the 1 MiB limit.'), {
        code: 'MODEL_RESPONSE_TOO_LARGE',
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Read-only Embit model endpoint check matching `embit-agent model test`:
 * GET /models with redirects disabled, bounded response and key redaction.
 */
export async function testEmbitModel({
  agentExecutable,
  cwd,
  env = process.env,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
  credentialCrypto,
} = {}) {
  if (!agentExecutable) throw httpError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
  const executable = path.resolve(agentExecutable);
  const projectPath = path.resolve(cwd || '.');
  const config = readEmbitConfig(executable, projectPath, env);
  const apiKeyEnv = API_KEY_ENV_RE.test(config.apiKeyEnv || '') ? config.apiKeyEnv : 'EMBIT_API_KEY';
  const base = {
    provider: config.providerType,
    baseUrl: config.baseUrl,
    model: config.model,
  };
  if (!config.initialized || !config.model || !config.providerType || !config.baseUrl) {
    return {
      ok: false,
      ...base,
      error: {
        code: 'MODEL_NOT_CONFIGURED',
        message: 'Run embit-agent init with --model and --base-url, or embit-agent model configure.',
      },
    };
  }
  const projectHome = path.dirname(config.configFile);
  const envKey = env[apiKeyEnv];
  let apiKey = typeof envKey === 'string' && envKey ? envKey : '';
  let apiKeySource = apiKey ? 'environment' : 'missing';
  if (!apiKey) {
    const store = await readCredentialStore(projectHome, { credentialCrypto });
    if (!store.data) {
      return {
        ok: false,
        ...base,
        error: { code: 'API_KEY_MISSING', message: `${apiKeyEnv} is missing or the local credential file is invalid.` },
      };
    }
    const localValue = store.data[apiKeyEnv];
    if (typeof localValue === 'string' && localValue) {
      apiKey = localValue;
      apiKeySource = store.source;
    }
  }
  if (!apiKey) {
    return {
      ok: false,
      ...base,
      error: { code: 'API_KEY_MISSING', message: `Set ${apiKeyEnv} in the environment or run embit-agent model configure.` },
    };
  }
  let url;
  try {
    const parsed = new URL(config.baseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return {
        ok: false,
        ...base,
        apiKeySource,
        error: { code: 'INVALID_BASE_URL', message: 'Base URL must be an HTTP(S) endpoint without embedded credentials.' },
      };
    }
    if (config.providerType === 'anthropic') {
      const pathname = parsed.pathname.replace(/\/+$/u, '');
      parsed.pathname = pathname ? `${pathname}/models` : '/v1/models';
      url = parsed;
    } else {
      url = new URL('models', `${config.baseUrl.replace(/\/+$/u, '')}/`);
    }
  } catch {
    return {
      ok: false,
      ...base,
      apiKeySource,
      error: { code: 'INVALID_BASE_URL', message: 'Base URL is invalid.' },
    };
  }
  const headers = { accept: 'application/json' };
  if (config.providerType === 'anthropic') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const redact = (value) => redactSecret(value, apiKey);
  const started = Date.now();
  const effectiveTimeout = Number.isFinite(Number(timeoutMs))
    ? Math.max(1000, Math.min(60000, Math.round(Number(timeoutMs))))
    : 15000;
  try {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(effectiveTimeout)
      : undefined;
    const response = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual', signal });
    const text = await readBoundedModelResponse(response);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    const entries = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : undefined;
    const listed = entries?.map((entry) => (typeof entry === 'string' ? entry : entry?.id));
    const valid = listed !== undefined && listed.every((id) => typeof id === 'string' && id.length > 0);
    const result = {
      ok: false,
      status: response.status,
      ...base,
      apiKeySource,
      modelCount: valid ? listed.length : 0,
      models: valid ? listed.slice(0, 50).map(redact) : [],
      durationMs: Date.now() - started,
    };
    if (!response.ok) {
      const detail =
        typeof data?.error?.message === 'string' ? `: ${redact(data.error.message).slice(0, 200)}` : '';
      result.error = { code: 'MODEL_ENDPOINT_HTTP', message: redact(`Model endpoint returned HTTP ${response.status}${detail}`) };
    } else if (!valid) {
      result.error = { code: 'MODEL_INVALID_RESPONSE', message: 'Model endpoint did not return a valid model catalog.' };
    } else {
      result.configuredModelAvailable = listed.includes(config.model);
      result.ok = result.configuredModelAvailable;
      if (!result.ok) {
        result.error = {
          code: 'MODEL_NOT_AVAILABLE',
          message: 'The configured model was not found in the endpoint model catalog.',
        };
      }
    }
    return result;
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ok: false,
      ...base,
      apiKeySource,
      durationMs: Date.now() - started,
      error: {
        code:
          timeout
            ? 'MODEL_TIMEOUT'
            : error?.code === 'MODEL_RESPONSE_TOO_LARGE'
              ? error.code
              : 'MODEL_REQUEST_FAILED',
        message: redact(
          timeout
            ? `Model endpoint did not respond within ${effectiveTimeout} ms.`
            : error?.message || 'Model request failed.',
        ),
      },
    };
  }
}

function commandFailure(err) {
  const text = String(err?.stderr || err?.stdout || err?.message || '').trim();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.slice(-3).join(' | ') || '未知错误').slice(0, 500);
}

function defaultEmbitRun(command, args, { env = process.env, cwd, timeout = 30000, windowsVerbatimArguments = false } = {}) {
  return runCommandCapture(command, args, {
    env,
    cwd,
    timeoutMs: timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
  });
}

function resolveEmbitInitInvocation(agentExecutable) {
  const root = resolveEmbitRoot(agentExecutable) || path.dirname(agentExecutable);
  const entry = path.join(root, 'bin', 'embit-agent.mjs');
  if (fs.existsSync(entry)) {
    const bundledNode = path.join(root, 'tools', process.platform === 'win32' ? 'node.exe' : 'node');
    if (fs.existsSync(bundledNode)) {
      return { command: bundledNode, prefixArgs: [entry], env: {}, cwd: root };
    }
    return {
      command: process.execPath,
      prefixArgs: [entry],
      env: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      cwd: root,
    };
  }
  return { command: agentExecutable, prefixArgs: [], env: {}, cwd: root };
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
  credentialStore,
  credentialCrypto,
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
  // Reject credential input before initialization or model configuration changes.
  if (apiKey) validateEmbitApiKey(apiKey);
  if (apiKey || credentialSourceProject) {
    resolveCredentialStore('missing', credentialStore, { credentialCrypto });
  }
  const current = readEmbitConfig(executable, projectPath, env);
  let initializedNow = false;
  if (!current.initialized) {
    const cli = resolveEmbitInitInvocation(executable);
    const runEnv = { ...env, ...cli.env };
    const args = [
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
    const invocation = resolveCommandInvocation(cli.command, args, { env: runEnv });
    const runOptions = { cwd: cli.cwd, env: runEnv, timeout: 30000 };
    if (invocation.windowsVerbatimArguments) runOptions.windowsVerbatimArguments = true;
    try {
      await run(invocation.command, invocation.args, runOptions);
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
    await saveEmbitProjectCredential(executable, projectPath, env, {
      apiKeyEnv: cleanKeyEnv,
      apiKey,
      credentialStore,
      credentialCrypto,
    });
    credentialSaved = true;
  } else if (credentialSourceProject) {
    credentialCopied = await copyEmbitProjectCredential({
      agentExecutable: executable,
      fromCwd: credentialSourceProject,
      toCwd: projectPath,
      env,
      apiKeyEnv: cleanKeyEnv,
      credentialStore,
      credentialCrypto,
    });
  }
  return { ...result, initializedNow, credentialSaved, credentialCopied };
}
