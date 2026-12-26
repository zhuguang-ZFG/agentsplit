import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { findExecutable } from './catalog.js';
import { resolveCommandInvocation, runCommandCapture, terminateProcessTree } from './command-launch.js';
import { writeFileAtomicSync } from './file-store.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..');
const DEFAULT_URL = 'http://127.0.0.1:3425';
const LOG_LIMIT = 400;
const PROBE_TIMEOUT_MS = 1500;
const MAX_MAGPIE_LOG_BYTES = 1024 * 1024;
const MAX_MAGPIE_LOG_LINE_CHARS = 64 * 1024;
const MAGPIE_PLUGIN_SPEC_RE = /^[A-Za-z0-9@./][A-Za-z0-9@._/:%~+-]{0,200}$/;

/** Redact tokens and keys from Magpie output before exposing or persisting logs. */
export function redactMagpieLogLine(value) {
  let text = String(value ?? '');
  text = text.replace(/([?&](?:k|key|token|api[_-]?key|apikey)=)[^&\s]+/gi, '$1<redacted>');
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>');
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '<redacted>');
  text = text.replace(/\bembit_[A-Za-z0-9_-]{8,}\b/g, '<redacted>');
  text = text.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '<redacted>');
  text = text.replace(
    /((?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?)[^\s"',;]+/gi,
    '$1<redacted>',
  );
  return text.slice(0, 600);
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Pipe data events may split UTF-8, field names, tokens, and startup URLs.
// Keep each stream separate and redact only after assembling a logical line.
function readMagpieLogStream(stream, onLine) {
  if (!stream?.on) return;
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let discarded = false;
  let ended = false;
  const emit = () => {
    onLine(discarded ? '[Magpie log line omitted: exceeds size limit]' : pending);
    pending = '';
    discarded = false;
  };
  const consume = (text) => {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline;
      if (!discarded) {
        if (pending.length + end - start > MAX_MAGPIE_LOG_LINE_CHARS) {
          // Drop the entire line, including subsequent chunks: its suffix
          // may still be part of a secret whose prefix was discarded.
          pending = '';
          discarded = true;
        } else {
          pending += text.slice(start, end);
        }
      }
      if (newline < 0) break;
      emit();
      start = newline + 1;
    }
  };
  stream.on('data', (chunk) => {
    if (!ended) consume(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  });
  const finish = () => {
    if (ended) return;
    ended = true;
    consume(decoder.end());
    if (pending || discarded) emit();
  };
  stream.on('end', finish);
  stream.on('close', finish);
}

function platformFolder(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function executableName(platform = process.platform) {
  return platform === 'win32' ? 'magpie.exe' : 'magpie';
}

function bundledResourceRoots({ resourcesPath, repoRoot = REPO_ROOT }) {
  const roots = [];
  if (resourcesPath) roots.push(path.join(resourcesPath, 'magpie'));
  if (repoRoot) roots.push(path.join(repoRoot, 'assets', 'magpie'));
  return roots;
}

/** Locate Magpie: AGENTSPLIT_MAGPIE override -> bundled binary -> system PATH. */
export function resolveMagpieExecutable({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  resourcesPath = process.resourcesPath,
  repoRoot = REPO_ROOT,
} = {}) {
  const override = String(env.AGENTSPLIT_MAGPIE || '').trim().replace(/^["']|["']$/g, '');
  if (override) {
    const resolved = path.isAbsolute(override)
      ? override
      : findExecutable(override, { env, platform }) || path.resolve(override);
    if (isFile(resolved)) return { path: resolved, bundled: false };
  }
  for (const root of bundledResourceRoots({ resourcesPath, repoRoot })) {
    const candidate = path.join(root, platformFolder(platform, arch), executableName(platform));
    if (isFile(candidate)) return { path: candidate, bundled: true };
  }
  const fromPath = findExecutable('magpie', { env, platform });
  if (fromPath && isFile(fromPath)) return { path: fromPath, bundled: false };
  return null;
}

export function readBundledVersion({
  resourcesPath = process.resourcesPath,
  repoRoot = REPO_ROOT,
} = {}) {
  for (const root of bundledResourceRoots({ resourcesPath, repoRoot })) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));
      if (parsed?.version) return String(parsed.version);
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Resolve the gateway base URL from AGENTSPLIT_MAGPIE_URL, MAGPIE_ADDR, or the default. */
export function resolveMagpieUrl(env = process.env) {
  const explicit = String(env.AGENTSPLIT_MAGPIE_URL || '').trim();
  if (explicit) {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(explicit) ? explicit : `http://${explicit}`;
    return normalized.replace(/\/+$/, '');
  }
  const addr = String(env.MAGPIE_ADDR || '').trim();
  if (addr) {
    const normalized = addr
      .replace(/^https?:\/\//i, '')
      .replace(/^0\.0\.0\.0(?=:)/, '127.0.0.1')
      .replace(/^\[::\](?=:)/, '127.0.0.1');
    return `http://${normalized}`.replace(/\/+$/, '');
  }
  return DEFAULT_URL;
}

function isLocalUrl(url) {
  try {
    const parsed = new URL(url);
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

export function parseMagpieModels(payload) {
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : [];
  const ids = [];
  for (const entry of list) {
    const id = typeof entry === 'string' ? entry : String(entry?.id || entry?.name || '');
    if (id && !ids.includes(id)) ids.push(id);
  }
  const groups = [];
  const providers = new Set();
  const plain = [];
  for (const id of ids) {
    const slash = id.indexOf('/');
    if (slash > 0) {
      const prefix = id.slice(0, slash);
      if (prefix === 'group') {
        groups.push(id);
        continue;
      }
      providers.add(prefix);
    }
    plain.push(id);
  }
  return {
    count: ids.length,
    groups,
    providers: Array.from(providers).sort(),
    sample: [...groups, ...plain].slice(0, 24),
    ids: ids.slice(0, 1000),
  };
}

function cliRun(command, args, { env, cwd, timeout = 25000, input } = {}) {
  const effectiveEnv = env || process.env;
  const invocation = resolveCommandInvocation(command, args, { env: effectiveEnv });
  if (input === undefined) {
    return runCommandCapture(invocation.command, invocation.args, {
      env: effectiveEnv,
      cwd,
      timeoutMs: timeout,
      maxBuffer: 4 * 1024 * 1024,
      windowsVerbatimArguments: Boolean(invocation.windowsVerbatimArguments),
    });
  }
  const detached = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(invocation.command, invocation.args, {
      env: effectiveEnv,
      cwd,
      // Run POSIX shims in their own group so timeout cleanup also catches grandchildren.
      detached,
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const maxBuffer = 4 * 1024 * 1024;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    };
    const timer = setTimeout(() => {
      terminateProcessTree(child, {
        env: effectiveEnv,
        processGroup: detached,
      });
      const err = new Error('CLI timeout');
      err.killed = true;
      err.code = 'ETIMEDOUT';
      finish(err);
    }, Math.max(100, timeout));
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.length > maxBuffer) stdout = stdout.slice(-maxBuffer);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > maxBuffer) stderr = stderr.slice(-maxBuffer);
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (code === 0) finish();
      else {
        const err = new Error(`CLI exited with code ${code}`);
        err.code = code;
        finish(err);
      }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(String(input));
  });
}

export { cliRun as runMagpieCli };

function commandFailure(err) {
  const text = String(err?.stderr || err?.stdout || err?.message || '').trim();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.slice(-3).join(' | ') || '未知错误').slice(0, 500);
}

function resolveCliExecutable(env, executable) {
  return executable || resolveMagpieExecutable({ env })?.path || null;
}

/** Ask Magpie for quota/balance information (`magpie quota --json`). */
export async function magpieQuota({ env = process.env, executable, run = cliRun, timeoutMs = 25000 } = {}) {
  const exe = resolveCliExecutable(env, executable);
  if (!exe) return { available: false, entries: [], error: '未找到内置 Magpie 可执行文件' };
  try {
    const { stdout } = await run(exe, ['quota', '--json'], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    let parsed;
    try {
      parsed = JSON.parse(String(stdout || '').trim());
    } catch {
      return { available: true, entries: [], error: '无法解析 magpie quota --json 输出' };
    }
    const entries = (Array.isArray(parsed) ? parsed : []).slice(0, 50).map((entry) => ({
      provider: String(entry?.provider || ''),
      name: String(entry?.name || entry?.provider || ''),
      kind: String(entry?.kind || ''),
      user: String(entry?.user || ''),
      error: entry?.error ? String(entry.error).slice(0, 300) : null,
      windows: Array.isArray(entry?.windows) ? entry.windows.slice(0, 8) : [],
      balance: entry?.balance ?? entry?.credits ?? null,
      pin: entry?.pin ? String(entry.pin).slice(0, 120) : null,
    }));
    return { available: true, entries, error: null };
  } catch (err) {
    return { available: true, entries: [], error: `读取 Magpie 配额失败：${commandFailure(err)}` };
  }
}

/** Read a textual Magpie usage summary (`magpie usage <range>`). */
export async function magpieUsage({ env = process.env, executable, run = cliRun, range = '7d', timeoutMs = 25000 } = {}) {
  const cleanRange = ['today', '7d', '30d', 'all'].includes(range) ? range : '7d';
  const exe = resolveCliExecutable(env, executable);
  if (!exe) return { available: false, range: cleanRange, text: '', error: '未找到内置 Magpie 可执行文件' };
  try {
    const { stdout } = await run(exe, ['usage', cleanRange], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    const text = String(stdout || '')
      .replace(/\x1b\[[0-9;]*m/g, '')
      .trim()
      .slice(0, 4000);
    return { available: true, range: cleanRange, text, error: null };
  } catch (err) {
    return { available: true, range: cleanRange, text: '', error: `读取 Magpie 用量失败：${commandFailure(err)}` };
  }
}

/** Switch an agent's model through the Magpie CLI (`magpie <agent> <model>`). */
export async function selectMagpieModel({
  agent,
  model,
  env = process.env,
  executable,
  run = cliRun,
  timeoutMs = 30000,
} = {}) {
  const cleanAgent = String(agent || '').trim();
  const cleanModel = String(model || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(cleanAgent)) {
    throw httpError(400, '智能体标识不合法', 'INVALID_AGENT');
  }
  if (!/^[A-Za-z0-9_.@+:/[\]][A-Za-z0-9_.@+:/[\]-]{0,199}$/.test(cleanModel)) {
    throw httpError(400, '模型 ID 不合法', 'INVALID_MODEL');
  }
  const exe = resolveCliExecutable(env, executable);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const { stdout } = await run(exe, [cleanAgent, cleanModel], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return { ok: true, agent: cleanAgent, model: cleanModel, output: String(stdout || '').trim().slice(0, 1000) };
  } catch (err) {
    throw httpError(502, `Magpie 切换模型失败：${commandFailure(err)}`, 'MAGPIE_MODEL_FAILED');
  }
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

/** List installed community plugins, plugin providers and Magpie's built-in plugins. */
export async function magpiePluginsList({ env = process.env, executable, run = cliRun, timeoutMs = 25000 } = {}) {
  const exe = resolveCliExecutable(env, executable);
  if (!exe) {
    return { available: false, installed: [], providers: [], builtins: [], error: '未找到内置 Magpie 可执行文件' };
  }
  const opts = { env: { ...env, NO_COLOR: '1' }, timeout: timeoutMs };
  try {
    const [listRes, dumpRes, stateRes] = await Promise.allSettled([
      run(exe, ['plugin', 'list', '--json'], opts),
      run(exe, ['plugin', 'dump', '--json'], opts),
      run(exe, ['plugins'], { ...opts, timeout: Math.min(timeoutMs, 12000) }),
    ]);
    if (listRes.status !== 'fulfilled') throw listRes.reason;
    const list = JSON.parse(listRes.value.stdout || '{}');
    const dump = dumpRes.status === 'fulfilled' ? JSON.parse(dumpRes.value.stdout || '{}') : null;
    const stateMap = new Map();
    if (stateRes.status === 'fulfilled') {
      for (const rawLine of stripAnsi(stateRes.value.stdout).split(/\r?\n/)) {
        const match = /^(\S+)\s+(on|off)$/.exec(rawLine.trim());
        if (match) stateMap.set(match[1], match[2] === 'on');
      }
    }
    const loaded = Array.isArray(list.loaded) ? list.loaded : [];
    const loadedSpecs = new Set(loaded.map((item) => String(item?.spec || '')).filter(Boolean));
    const providesMap = new Map(
      loaded.map((item) => [String(item?.spec || ''), Array.isArray(item?.provides) ? item.provides.map(String) : []]),
    );
    const installed = (Array.isArray(list.plugins) ? list.plugins : [])
      .map((plugin) => {
        const spec = String(plugin?.spec || '').trim();
        if (!spec) return null;
        const isLoaded = loadedSpecs.has(spec);
        return {
          spec,
          addedAt: plugin?.addedAt || null,
          enabled: stateMap.has(spec) ? stateMap.get(spec) : isLoaded,
          loaded: isLoaded,
          provides: providesMap.get(spec) || [],
        };
      })
      .filter(Boolean)
      .slice(0, 100);
    const providers = (Array.isArray(list.providers) ? list.providers : [])
      .map((provider) => ({
        id: String(provider?.id || ''),
        name: String(provider?.name || provider?.id || ''),
        spec: String(provider?.spec || ''),
        methods: (Array.isArray(provider?.methods) ? provider.methods : [])
          .map((method) => method?.labels?.zh || method?.label || '')
          .filter(Boolean)
          .slice(0, 4),
        usage: Boolean(provider?.usage),
      }))
      .filter((provider) => provider.id)
      .slice(0, 100);
    const builtins =
      dump && Array.isArray(dump.plugins)
        ? dump.plugins
            .map((plugin) => ({
              id: String(plugin?.id || ''),
              enabled: Boolean(plugin?.enabled),
              state: String(plugin?.state || ''),
              source: String(plugin?.source || ''),
            }))
            .filter((plugin) => plugin.id)
        : [];
    return {
      available: true,
      installed,
      providers,
      builtins,
      file: dump?.file || null,
      preset: dump?.preset || null,
      error: null,
    };
  } catch (err) {
    return {
      available: true,
      installed: [],
      providers: [],
      builtins: [],
      error: `读取 Magpie 插件失败：${commandFailure(err)}`,
    };
  }
}

/** Enable or disable an installed Magpie community plugin. */
export async function setMagpiePluginState({
  action,
  spec,
  env = process.env,
  executable,
  run = cliRun,
  timeoutMs = 60000,
} = {}) {
  const cleanAction = String(action || '').trim();
  if (cleanAction !== 'on' && cleanAction !== 'off') {
    throw httpError(400, '不支持的插件操作', 'INVALID_PLUGIN_ACTION');
  }
  const cleanSpec = String(spec || '').trim();
  if (!/^[A-Za-z0-9@][A-Za-z0-9@._/:+-]{0,180}$/.test(cleanSpec)) {
    throw httpError(400, '插件名称不合法', 'INVALID_PLUGIN');
  }
  const exe = resolveCliExecutable(env, executable);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const { stdout } = await run(exe, ['plugin', cleanAction, cleanSpec], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return { ok: true, action: cleanAction, spec: cleanSpec, output: String(stdout || '').trim().slice(0, 1000) };
  } catch (err) {
    throw httpError(502, `Magpie 插件操作失败：${commandFailure(err)}`, 'MAGPIE_PLUGIN_FAILED');
  }
}

function cleanPluginSpec(spec) {
  const cleanSpec = String(spec || '').trim();
  if (!cleanSpec || cleanSpec.startsWith('-') || !MAGPIE_PLUGIN_SPEC_RE.test(cleanSpec)) {
    throw httpError(400, '插件名称或来源不合法', 'INVALID_PLUGIN');
  }
  return cleanSpec;
}

/** Install a community/plugin package (`magpie plugin add <spec>`). */
export async function installMagpiePlugin({ spec, env = process.env, executable, run = cliRun, timeoutMs = 120000 } = {}) {
  const cleanSpec = cleanPluginSpec(spec);
  const exe = resolveCliExecutable(env, executable);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const { stdout } = await run(exe, ['plugin', 'add', cleanSpec], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return { ok: true, action: 'add', spec: cleanSpec, output: scrubProviderOutput(String(stdout || '')).slice(0, 2000) };
  } catch (err) {
    throw httpError(502, `安装 Magpie 插件失败：${providerFailureText(err)}`, 'MAGPIE_PLUGIN_INSTALL_FAILED');
  }
}

/** Remove an installed Magpie plugin (`magpie plugin rm <name>`). */
export async function removeMagpiePlugin({ spec, env = process.env, executable, run = cliRun, timeoutMs = 120000 } = {}) {
  const cleanSpec = cleanPluginSpec(spec);
  const exe = resolveCliExecutable(env, executable);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const { stdout } = await run(exe, ['plugin', 'rm', cleanSpec], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return { ok: true, action: 'rm', spec: cleanSpec, output: scrubProviderOutput(String(stdout || '')).slice(0, 2000) };
  } catch (err) {
    throw httpError(502, `卸载 Magpie 插件失败：${providerFailureText(err)}`, 'MAGPIE_PLUGIN_REMOVE_FAILED');
  }
}

/** Set or query a plugin's auto-update mode (`magpie plugin autoupdate <name> [on|off|default]`). */
export async function setMagpiePluginAutoUpdate({ spec, mode, env = process.env, executable, run = cliRun, timeoutMs = 60000 } = {}) {
  const cleanSpec = cleanPluginSpec(spec);
  const cleanMode = String(mode || '').trim();
  if (!['on', 'off', 'default'].includes(cleanMode)) {
    throw httpError(400, '不支持的插件自动更新选项', 'INVALID_PLUGIN_AUTOUPDATE');
  }
  const exe = resolveCliExecutable(env, executable);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const { stdout } = await run(exe, ['plugin', 'autoupdate', cleanSpec, cleanMode], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return { ok: true, spec: cleanSpec, mode: cleanMode, output: scrubProviderOutput(String(stdout || '')).slice(0, 1000) };
  } catch (err) {
    throw httpError(502, `设置插件自动更新失败：${providerFailureText(err)}`, 'MAGPIE_PLUGIN_AUTOUPDATE_FAILED');
  }
}

/** Update every installed Magpie community plugin. */
export async function updateMagpiePlugins({ env = process.env, executable, run = cliRun, timeoutMs = 120000 } = {}) {
  const exe = resolveCliExecutable(env, executable);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const { stdout } = await run(exe, ['plugin', 'update'], {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return { ok: true, output: String(stdout || '').trim().slice(0, 2000) };
  } catch (err) {
    throw httpError(502, `更新 Magpie 插件失败：${commandFailure(err)}`, 'MAGPIE_PLUGIN_UPDATE_FAILED');
  }
}

const PROVIDER_PROTOCOLS = ['chat', 'anthropic', 'responses', 'gemini'];
const PENDING_PROVIDER_KEY = '__agentsplit_pending__';

export function resolveMagpieConfigDir({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const xdg = String(env.XDG_CONFIG_HOME || '').trim();
  if (xdg) return path.join(path.resolve(xdg), 'magpie');
  return path.join(home, '.config', 'magpie');
}

function readMagpieProvidersFile(env, home) {
  const dir = resolveMagpieConfigDir({ env, home });
  const file = path.join(dir, 'providers.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const records = Array.isArray(parsed?.providers) ? parsed.providers.filter((item) => item && typeof item === 'object') : [];
    return { dir, file, records, error: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { dir, file, records: [], error: null };
    return { dir, file, records: [], error: `无法读取 Magpie providers.json：${err?.message || err}` };
  }
}

function requireReadableProviders(data) {
  if (data.error) throw httpError(500, data.error, 'MAGPIE_PROVIDERS_UNREADABLE');
  return data;
}

/** Remove one provider entry straight from providers.json (rollback fallback). */
function removeProviderFromFile(env, home, id) {
  const dir = resolveMagpieConfigDir({ env, home });
  const file = path.join(dir, 'providers.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || !Array.isArray(parsed.providers)) return false;
    const before = parsed.providers.length;
    parsed.providers = parsed.providers.filter(
      (item) => !(item && typeof item === 'object' && String(item.id) === id),
    );
    if (parsed.providers.length === before) return false;
    writeFileAtomicSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

function cleanProviderName(value) {
  const name = String(value ?? '').trim();
  if (!name || name.length > 80 || /[\r\n]/.test(name)) {
    throw httpError(400, 'Provider 名称不能为空且最多 80 个字符', 'INVALID_PROVIDER_NAME');
  }
  return name;
}

function cleanProviderUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw httpError(400, '请填写 Base URL', 'INVALID_BASE_URL');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw httpError(400, 'Base URL 不合法', 'INVALID_BASE_URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw httpError(400, 'Base URL 必须是 HTTP(S) 地址且不能包含凭据', 'INVALID_BASE_URL');
  }
  return url.toString().replace(/\/+$/, '');
}

function cleanProviderApiKey(value, { required = true } = {}) {
  const key = String(value ?? '').trim();
  if (!key) {
    if (required) throw httpError(400, '请填写 API Key', 'INVALID_API_KEY');
    return '';
  }
  if (key.length > 512 || /\s/.test(key)) {
    throw httpError(400, 'API Key 格式不合法', 'INVALID_API_KEY');
  }
  return key;
}

function cleanProviderProtocol(value) {
  const protocol = String(value || 'chat').trim();
  if (!PROVIDER_PROTOCOLS.includes(protocol)) {
    throw httpError(400, '不支持的 Provider 协议', 'INVALID_PROTOCOL');
  }
  return protocol;
}

function cleanProviderModels(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const models = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!id) continue;
    if (id.length > 200 || id.includes(',') || /[\r\n]/.test(id)) {
      throw httpError(400, `模型 ID 不合法：${id.slice(0, 60)}`, 'INVALID_MODELS');
    }
    if (!models.includes(id)) models.push(id);
    if (models.length > 200) break;
  }
  return models;
}

function providerEndpointField(protocol) {
  return protocol === 'chat' ? 'url' : protocol;
}

function providerRecordProtocol(record) {
  for (const protocol of PROVIDER_PROTOCOLS) {
    const value = protocol === 'chat' ? record.chat : record[protocol];
    if (typeof value === 'string' && value.trim()) return protocol;
  }
  return '';
}

function publicProviderRecord(record) {
  const urls = {};
  for (const protocol of PROVIDER_PROTOCOLS) {
    const value = protocol === 'chat' ? record.chat : record[protocol];
    if (typeof value === 'string' && value.trim()) urls[protocol] = value;
  }
  const protocols = Object.keys(urls);
  const models = Array.isArray(record.models) ? record.models.map((item) => String(item)).filter(Boolean) : [];
  return {
    id: String(record.id || ''),
    name: String(record.name || record.id || ''),
    protocols,
    protocol: protocols[0] || 'chat',
    urls,
    baseUrl: protocols.length ? urls[protocols[0]] : '',
    modelCount: models.length,
    models: models.slice(0, 100),
    hasKey: Boolean(record.key),
    edited: record.edited || null,
  };
}

function scrubProviderOutput(text) {
  return redactMagpieLogLine(text)
    .replace(/\b(key|api_key|apiKey)=([^\s'"<>]+)/gi, '$1=<redacted>')
    .trim();
}

function providerFailureText(err) {
  return scrubProviderOutput(`${err?.stderr || ''}\n${err?.stdout || ''}`.trim() || err?.message || 'Magpie 命令失败').slice(
    0,
    500,
  );
}

function validateProviderId(value) {
  const id = String(value ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(id)) {
    throw httpError(400, 'Provider ID 不合法', 'INVALID_PROVIDER_ID');
  }
  return id;
}

function makeUiProviderId(name, existingIds) {
  const slug =
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'provider';
  for (let i = 0; i < 8; i++) {
    const candidate = `ui-${slug}-${crypto.randomBytes(2).toString('hex')}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `ui-${slug}-${Date.now().toString(36)}`;
}

/** List custom/API providers from Magpie's providers.json (never returns API keys). */
export function listMagpieProviders({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const data = readMagpieProvidersFile(env, home);
  return {
    available: true,
    configFile: data.file,
    providers: data.records.map(publicProviderRecord).filter((item) => item.id),
    error: data.error,
  };
}

/** Add an API provider through the Magpie CLI, sending its key via stdin. */
export async function addMagpieProvider({
  name,
  protocol = 'chat',
  baseUrl,
  apiKey,
  models,
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  run = cliRun,
  timeoutMs = 60000,
} = {}) {
  const exe = resolveCliExecutable(env, null);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  const cleanName = cleanProviderName(name);
  const cleanProtocol = cleanProviderProtocol(protocol);
  const cleanUrl = cleanProviderUrl(baseUrl);
  const cleanKey = cleanProviderApiKey(apiKey, { required: true });
  const cleanModels = cleanProviderModels(models);
  const data = requireReadableProviders(readMagpieProvidersFile(env, home));
  const id = makeUiProviderId(cleanName, new Set(data.records.map((item) => String(item.id || ''))));
  const args = ['provider', 'add', id, `id=${id}`, `name=${cleanName}`, `${providerEndpointField(cleanProtocol)}=${cleanUrl}`];
  if (cleanModels.length) args.push(`models=${cleanModels.join(',')}`);
  args.push(`key=${PENDING_PROVIDER_KEY}`);
  const opts = { env: { ...env, NO_COLOR: '1' }, timeout: timeoutMs };
  try {
    const added = await run(exe, args, opts);
    const output = scrubProviderOutput(`${added?.stdout || ''}\n${added?.stderr || ''}`);
    if (/already added|已经添加/i.test(output)) {
      throw httpError(409, 'Magpie 中已存在同名 Provider，请重试', 'PROVIDER_EXISTS');
    }
  } catch (err) {
    if (err?.status) throw err;
    throw httpError(502, `添加 Provider 失败：${providerFailureText(err)}`, 'MAGPIE_PROVIDER_FAILED');
  }
  try {
    await run(exe, ['provider', 'key', id, '-'], { ...opts, input: `${cleanKey}\n` });
  } catch (err) {
    let cleaned = false;
    try {
      await run(exe, ['provider', 'rm', id], { env: { ...env, NO_COLOR: '1' }, timeout: 15000 });
      cleaned = true;
    } catch {
      // CLI cleanup failed; fall back to removing the placeholder entry directly.
      cleaned = removeProviderFromFile(env, home, id);
    }
    const cleanupText = cleaned ? '已清理占位 Provider' : `占位 Provider ${id} 清理失败，请手动删除`;
    throw httpError(502, `Provider 已创建但设置 Key 失败（${cleanupText}）：${providerFailureText(err)}`, 'MAGPIE_PROVIDER_KEY_FAILED');
  }
  const refreshed = readMagpieProvidersFile(env, home);
  const record = refreshed.records.find((item) => String(item.id) === id);
  return {
    ok: true,
    provider: record
      ? publicProviderRecord(record)
      : publicProviderRecord({
          id,
          name: cleanName,
          [cleanProtocol === 'chat' ? 'chat' : cleanProtocol]: cleanUrl,
          models: cleanModels,
          key: cleanKey,
        }),
  };
}

/** Update an existing API provider (name / endpoint / models / optional new key). */
export async function updateMagpieProvider({
  id,
  name,
  baseUrl,
  apiKey,
  models,
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  run = cliRun,
  timeoutMs = 60000,
} = {}) {
  const exe = resolveCliExecutable(env, null);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  const cleanId = validateProviderId(id);
  const data = requireReadableProviders(readMagpieProvidersFile(env, home));
  const record = data.records.find((item) => String(item.id) === cleanId);
  if (!record) throw httpError(404, 'Provider 不存在', 'PROVIDER_NOT_FOUND');
  const protocol = providerRecordProtocol(record) || 'chat';
  const cleanName = name === undefined || name === '' ? String(record.name || record.id) : cleanProviderName(name);
  const existingUrl = protocol === 'chat' ? record.chat : record[protocol];
  const cleanUrl = baseUrl === undefined || baseUrl === '' ? String(existingUrl || '') : cleanProviderUrl(baseUrl);
  if (!cleanUrl) throw httpError(400, '请填写 Base URL', 'INVALID_BASE_URL');
  const cleanKey = cleanProviderApiKey(apiKey, { required: false });
  const args = ['provider', 'set', cleanId, `name=${cleanName}`, `${providerEndpointField(protocol)}=${cleanUrl}`];
  if (models !== undefined && models !== null) {
    const cleanModels = cleanProviderModels(models);
    // An explicit empty list/string clears the provider's model list instead
    // of silently leaving stale models selectable.
    args.push(`models=${cleanModels.join(',')}`);
  }
  const opts = { env: { ...env, NO_COLOR: '1' }, timeout: timeoutMs };
  try {
    await run(exe, args, opts);
  } catch (err) {
    throw httpError(502, `更新 Provider 失败：${providerFailureText(err)}`, 'MAGPIE_PROVIDER_UPDATE_FAILED');
  }
  if (cleanKey) {
    try {
      await run(exe, ['provider', 'key', cleanId, '-'], { ...opts, input: `${cleanKey}\n` });
    } catch (err) {
      throw httpError(
        502,
        `Provider 其他设置已保存，但更新 Key 失败：${providerFailureText(err)}`,
        'MAGPIE_PROVIDER_KEY_FAILED',
      );
    }
  }
  const refreshed = readMagpieProvidersFile(env, home);
  const updated = refreshed.records.find((item) => String(item.id) === cleanId);
  return { ok: true, provider: updated ? publicProviderRecord(updated) : publicProviderRecord(record) };
}

/** Remove an API provider from Magpie. */
export async function deleteMagpieProvider({
  id,
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  run = cliRun,
  timeoutMs = 30000,
} = {}) {
  const exe = resolveCliExecutable(env, null);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  const cleanId = validateProviderId(id);
  const data = requireReadableProviders(readMagpieProvidersFile(env, home));
  if (!data.records.some((item) => String(item.id) === cleanId)) {
    throw httpError(404, 'Provider 不存在', 'PROVIDER_NOT_FOUND');
  }
  try {
    await run(exe, ['provider', 'rm', cleanId], { env: { ...env, NO_COLOR: '1' }, timeout: timeoutMs });
  } catch (err) {
    throw httpError(502, `删除 Provider 失败：${providerFailureText(err)}`, 'MAGPIE_PROVIDER_DELETE_FAILED');
  }
  return { ok: true, id: cleanId };
}

/** Test connectivity of an API provider (`magpie provider test <id>`). */
export async function testMagpieProvider({
  id,
  env = process.env,
  run = cliRun,
  timeoutMs = 60000,
} = {}) {
  const exe = resolveCliExecutable(env, null);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  const cleanId = validateProviderId(id);
  let output = '';
  try {
    const result = await run(exe, ['provider', 'test', cleanId], { env: { ...env, NO_COLOR: '1' }, timeout: timeoutMs });
    output = scrubProviderOutput(`${result?.stdout || ''}\n${result?.stderr || ''}`).slice(0, 4000);
  } catch (err) {
    throw httpError(502, `测试 Provider 失败：${providerFailureText(err)}`, 'MAGPIE_PROVIDER_TEST_FAILED');
  }
  const ok = Boolean(output) && !/[✗]|failed|error/i.test(output);
  return { ok, id: cleanId, output };
}

/** Test every configured API provider with bounded concurrency. */
export async function testAllMagpieProviders({
  env = process.env,
  home = env.USERPROFILE || env.HOME || os.homedir(),
  run = cliRun,
  timeoutMs = 60000,
  concurrency = 2,
} = {}) {
  const exe = resolveCliExecutable(env, null);
  if (!exe) {
    return { ok: false, passed: 0, failed: 0, total: 0, results: [], error: '未找到内置 Magpie 可执行文件' };
  }
  const providerList = listMagpieProviders({ env, home });
  if (providerList.error) {
    return { ok: false, passed: 0, failed: 0, total: 0, results: [], error: providerList.error };
  }
  const { providers } = providerList;
  const results = new Array(providers.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 2, providers.length || 1));
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= providers.length) return;
      const provider = providers[index];
      try {
        const result = await testMagpieProvider({ id: provider.id, env, run, timeoutMs });
        results[index] = { id: provider.id, name: provider.name, ok: result.ok, output: result.output };
      } catch (err) {
        results[index] = {
          id: provider.id,
          name: provider.name,
          ok: false,
          output: err?.message || '测试失败',
          error: err?.message || '测试失败',
        };
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const passed = results.filter((item) => item?.ok).length;
  const failed = results.length - passed;
  return { ok: failed === 0, passed, failed, total: results.length, results, error: null };
}

function readMagpieProfilesFile(env, home) {
  const dir = resolveMagpieConfigDir({ env, home });
  const file = path.join(dir, 'profiles.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    return { file, profiles: Object.keys(map).sort(), error: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { file, profiles: [], error: null };
    return { file, profiles: [], error: `无法读取 Magpie profiles.json：${err?.message || err}` };
  }
}

/** List saved Magpie profiles (names only). */
export function listMagpieProfiles({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const data = readMagpieProfilesFile(env, home);
  return {
    available: true,
    configFile: data.file,
    profiles: data.profiles.map((name) => ({ name })),
    error: data.error,
  };
}

function cleanProfileName(value) {
  const name = String(value ?? '').trim();
  if (!name || name.length > 60 || name.startsWith('-') || /[\r\n/\\]/.test(name)) {
    throw httpError(400, 'Profile 名称不合法（1–60 字符，不能以 - 开头或包含斜杠）', 'INVALID_PROFILE_NAME');
  }
  return name;
}

/** Save, apply, remove or rename a Magpie profile (`magpie save/use/rm/rename`). */
export async function magpieProfileAction({
  action,
  name,
  newName,
  env = process.env,
  run = cliRun,
  timeoutMs = 60000,
} = {}) {
  const cleanAction = String(action || '').trim();
  if (!['save', 'use', 'rm', 'rename'].includes(cleanAction)) {
    throw httpError(400, '不支持的 Profile 操作', 'INVALID_PROFILE_ACTION');
  }
  const cleanName = cleanProfileName(name);
  const cleanNewName = cleanAction === 'rename' ? cleanProfileName(newName) : '';
  if (cleanAction === 'rename' && cleanNewName === cleanName) {
    throw httpError(400, '新旧 Profile 名称不能相同', 'INVALID_PROFILE_NAME');
  }
  const exe = resolveCliExecutable(env, null);
  if (!exe) throw httpError(400, '未找到内置 Magpie 可执行文件', 'MAGPIE_UNAVAILABLE');
  try {
    const args = cleanAction === 'rename' ? ['rename', cleanName, cleanNewName] : [cleanAction, cleanName];
    const result = await run(exe, args, {
      env: { ...env, NO_COLOR: '1' },
      timeout: timeoutMs,
    });
    return {
      ok: true,
      action: cleanAction,
      name: cleanName,
      ...(cleanAction === 'rename' ? { newName: cleanNewName } : {}),
      output: scrubProviderOutput(`${result?.stdout || ''}\n${result?.stderr || ''}`).slice(0, 2000),
    };
  } catch (err) {
    throw httpError(502, `Profile 操作失败：${providerFailureText(err)}`, 'MAGPIE_PROFILE_FAILED');
  }
}

function normalizeProjectProfileKey(projectPath, platform = process.platform) {
  let text = path.resolve(String(projectPath || '.').trim() || '.');
  if (platform === 'win32') text = text.toLowerCase();
  return text;
}

/**
 * `strict` is for read-modify-write paths: only a missing file counts as
 * empty, so a locked or corrupt file is never overwritten.
 */
function readProjectProfileStore(file, { strict = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || !strict) return { bindings: {} };
    throw httpError(503, `无法读取工程 Profile 绑定文件，已停止写入以免覆盖：${err?.message || err}`, 'PROFILE_BINDINGS_UNREADABLE');
  }
  try {
    const parsed = JSON.parse(text);
    const bindings = parsed?.bindings && typeof parsed.bindings === 'object' && !Array.isArray(parsed.bindings) ? parsed.bindings : {};
    return { bindings };
  } catch {
    if (!strict) return { bindings: {} };
    throw httpError(500, `工程 Profile 绑定文件已损坏，请修复或移走后重试：${file}`, 'PROFILE_BINDINGS_CORRUPT');
  }
}

function writeProjectProfileStore(file, bindings) {
  writeFileAtomicSync(file, `${JSON.stringify({ bindings }, null, 2)}\n`, { encoding: 'utf8' });
}

/** Update all project bindings that reference a renamed profile. */
export function renameProjectProfileBindings(file, oldName, newName) {
  const cleanOld = cleanProfileName(oldName);
  const cleanNew = cleanProfileName(newName);
  const { bindings } = readProjectProfileStore(file, { strict: true });
  let changed = 0;
  const now = Date.now();
  for (const entry of Object.values(bindings)) {
    if (entry && typeof entry === 'object' && entry.profile === cleanOld) {
      entry.profile = cleanNew;
      entry.updatedAt = now;
      changed += 1;
    }
  }
  if (changed) writeProjectProfileStore(file, bindings);
  return { changed };
}

/** Read the profile bound to a project path. */
export function getProjectProfileBinding(file, projectPath, { platform = process.platform } = {}) {
  const key = normalizeProjectProfileKey(projectPath, platform);
  const { bindings } = readProjectProfileStore(file);
  const entry = bindings[key];
  return entry && typeof entry.profile === 'string' ? { profile: entry.profile, updatedAt: entry.updatedAt || null } : null;
}

/** Bind/unbind a Magpie profile to a project path (stored in AgentSplit config). */
export function setProjectProfileBinding(file, projectPath, profile, { platform = process.platform } = {}) {
  const key = normalizeProjectProfileKey(projectPath, platform);
  const { bindings } = readProjectProfileStore(file, { strict: true });
  if (!profile) {
    delete bindings[key];
    writeProjectProfileStore(file, bindings);
    return { profile: null };
  }
  const cleanProfile = cleanProfileName(profile);
  bindings[key] = { profile: cleanProfile, updatedAt: Date.now() };
  writeProjectProfileStore(file, bindings);
  return { profile: cleanProfile, updatedAt: bindings[key].updatedAt };
}

/** Apply the profile bound to a project path via `magpie use`. */
export async function applyProjectProfileBinding({
  file,
  projectPath,
  env = process.env,
  run = cliRun,
  platform = process.platform,
} = {}) {
  const binding = getProjectProfileBinding(file, projectPath, { platform });
  if (!binding) return { applied: false, profile: null };
  const result = await magpieProfileAction({ action: 'use', name: binding.profile, env, run });
  return { applied: true, profile: binding.profile, output: result.output };
}

function explicitMagpieApiKey(env) {
  for (const name of ['AGENTSPLIT_MAGPIE_KEY', 'MAGPIE_API_KEY', 'MAGPIE_KEY']) {
    const value = String(env[name] || '').trim();
    if (value) return value;
  }
  return '';
}

export function resolveMagpieApiKey({ env = process.env, home = env.USERPROFILE || env.HOME || os.homedir() } = {}) {
  const explicit = explicitMagpieApiKey(env);
  if (explicit) return explicit;
  const candidates = [];
  if (env.MAGPIE_CONFIG_DIR) candidates.push(path.join(path.resolve(env.MAGPIE_CONFIG_DIR), 'local-key'));
  if (env.XDG_CONFIG_HOME) candidates.push(path.join(env.XDG_CONFIG_HOME, 'magpie', 'local-key'));
  if (home) candidates.push(path.join(home, '.config', 'magpie', 'local-key'));
  if (env.APPDATA) candidates.push(path.join(env.APPDATA, 'magpie', 'local-key'));
  for (const file of candidates) {
    try {
      const key = fs.readFileSync(file, 'utf8').trim();
      if (key && key.length <= 512 && !/\s/.test(key)) return key;
    } catch {
      // key file is optional
    }
  }
  return 'magpie';
}

export async function probeMagpieGateway({
  url = DEFAULT_URL,
  fetchImpl = globalThis.fetch,
  apiKey = 'magpie',
  timeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { reachable: false, error: '当前环境不支持 fetch' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetchImpl(`${url}/v1/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!response || !response.ok) {
      const status = response?.status;
      const authRequired = status === 401 || status === 403;
      return {
        reachable: false,
        status,
        authRequired,
        error: authRequired
          ? '网关拒绝访问（需要 Magpie key：设置 AGENTSPLIT_MAGPIE_KEY / MAGPIE_API_KEY，或关闭 Magpie 的本机强制 key）'
          : `HTTP ${status ?? '错误'}`,
      };
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { reachable: false, error: '网关返回了非 JSON 响应' };
    }
    return { reachable: true, models: parseMagpieModels(payload) };
  } catch (err) {
    return {
      reachable: false,
      error: err?.name === 'AbortError' ? '连接超时' : err?.message || '无法连接',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lifecycle manager for the embedded Magpie CLI (`magpie serve --web=...`).
 * Detects an already-running gateway first and never kills processes it did not spawn.
 */
export function createMagpieManager({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  resourcesPath = process.resourcesPath,
  repoRoot = REPO_ROOT,
  logger = console,
  fetchImpl = globalThis.fetch,
  spawn = nodeSpawn,
  timeoutMs = 12000,
  logFile = '',
  autoStart: autoStartOption,
  autoRestart: autoRestartOption,
  restartDelaysMs = [1000, 3000, 8000],
  maxRestartAttempts = 3,
  probeCacheMs = 800,
} = {}) {
  const url = resolveMagpieUrl(env);
  // Injected spawns return stubs whose pid may belong to an unrelated real process.
  const killManagedChild = (proc, signal = 'SIGTERM') => {
    if (spawn === nodeSpawn) {
      terminateProcessTree(proc, { platform, env, signal });
    } else {
      proc.kill(signal);
    }
  };
  let child = null;
  let exitCode = null;
  let lastError = null;
  let webUrl = null;
  let logs = [];
  let startingPromise = null;
  let disposed = false;
  let stopping = false;
  let managedHealthy = false;
  let startedAt = 0;
  let lastExit = null;
  let restartTimer = null;
  let pendingRestartReason = null;
  let restartAttempts = 0;
  let restartCount = 0;
  let probeCache = null;
  let lastProbeAt = 0;
  let lastProbeMs = 0;
  let lastProbeCached = false;
  let autoStartEnabled =
    autoStartOption !== undefined ? Boolean(autoStartOption) : env.AGENTSPLIT_MAGPIE_AUTOSTART !== '0';
  let autoRestartEnabled =
    autoRestartOption !== undefined ? Boolean(autoRestartOption) : env.AGENTSPLIT_MAGPIE_AUTO_RESTART !== '0';
  const logPath = logFile ? path.resolve(logFile) : '';
  const restartDelays = (Array.isArray(restartDelaysMs) ? restartDelaysMs : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const retryDelays = restartDelays.length ? restartDelays : [1000, 3000, 8000];
  const retryLimit = Math.max(0, Number(maxRestartAttempts) || 0);

  const resolveExecutable = () => resolveMagpieExecutable({ env, platform, arch, resourcesPath, repoRoot });
  const writeLogFile = (line) => {
    if (!logPath) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      try {
        if (fs.statSync(logPath).size > MAX_MAGPIE_LOG_BYTES) {
          try {
            fs.rmSync(`${logPath}.1`, { force: true });
          } catch {
            // ignore
          }
          fs.renameSync(logPath, `${logPath}.1`);
        }
      } catch {
        // file does not exist yet
      }
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch {
      // logging must never break gateway lifecycle
    }
  };
  const appendLog = (chunk) => {
    for (const rawLine of String(chunk || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /magpie web on (https?:\/\/\S+)/i.exec(line);
      if (match) webUrl = match[1];
      const safeLine = redactMagpieLogLine(line);
      logs.push(safeLine);
      if (logs.length > LOG_LIMIT) logs = logs.slice(-LOG_LIMIT);
      writeLogFile(safeLine);
    }
  };
  const invalidateProbe = () => {
    probeCache = null;
  };
  const probeFresh = async (timeout = PROBE_TIMEOUT_MS) => {
    const started = Date.now();
    const result = await probeMagpieGateway({
      url,
      fetchImpl,
      // Only attach the local Magpie key file/default to loopback gateways.
      // A user-supplied remote AGENTSPLIT_MAGPIE_URL needs an explicit env key.
      apiKey: isLocalUrl(url) ? resolveMagpieApiKey({ env }) : explicitMagpieApiKey(env),
      timeoutMs: timeout,
    });
    lastProbeAt = Date.now();
    lastProbeMs = Math.max(0, lastProbeAt - started);
    probeCache = { at: lastProbeAt, result };
    return result;
  };
  const probe = async (timeout = PROBE_TIMEOUT_MS, { cache = true } = {}) => {
    if (cache && probeCache && Date.now() - probeCache.at < Math.max(0, probeCacheMs)) {
      lastProbeCached = true;
      return { ...probeCache.result, cached: true };
    }
    lastProbeCached = false;
    return probeFresh(timeout);
  };

  async function status({ skipProbe = false } = {}) {
    const executable = resolveExecutable();
    lastProbeCached = false;
    const gateway = skipProbe ? null : await probe(PROBE_TIMEOUT_MS, { cache: !startingPromise });
    const running = gateway ? gateway.reachable : Boolean(child);
    if (running) lastError = null;
    const managed = Boolean(child) && running;
    const probeError = gateway && !gateway.reachable && gateway.status ? gateway.error : null;
    return {
      available: Boolean(executable),
      bundled: Boolean(executable?.bundled),
      executable: executable?.path || null,
      version: executable?.bundled ? readBundledVersion({ resourcesPath, repoRoot }) : null,
      platformSupported: true,
      url,
      webUrl: managed ? webUrl : null,
      running,
      managed,
      pid: child?.pid ?? null,
      starting: Boolean(startingPromise),
      autoStart: autoStartEnabled,
      autoRestart: autoRestartEnabled,
      restartCount,
      lastExit,
      authRequired: Boolean(gateway?.authRequired),
      error: running ? null : lastError || probeError || null,
      models: gateway?.models || { count: 0, groups: [], providers: [], sample: [] },
      logs: logs.slice(-12),
      logFile: logPath || null,
      lastProbeAt: lastProbeAt || null,
      lastProbeMs: lastProbeMs || 0,
      probeCached: lastProbeCached,
    };
  }

  const throwIfCancelled = () => {
    if (disposed) {
      throw httpError(503, 'AgentSplit 正在关闭，已取消 Magpie 启动', 'MAGPIE_DISPOSED');
    }
    if (stopping) throw httpError(503, 'Magpie 启动已取消', 'MAGPIE_STOPPED');
  };

  const finishStart = async () => {
    const snapshot = await status();
    throwIfCancelled();
    if (!snapshot.running) {
      lastError ||= 'Magpie 在启动完成前已停止响应';
      throw httpError(502, lastError, 'MAGPIE_START_FAILED');
    }
    return snapshot;
  };

  async function doStart(waitMs) {
    if (disposed) throw httpError(503, 'AgentSplit 正在关闭，无法启动 Magpie', 'MAGPIE_DISPOSED');
    if (stopping) throw httpError(503, 'Magpie 启动已取消', 'MAGPIE_STOPPED');
    lastError = null;
    const initial = await probeFresh();
    throwIfCancelled();
    if (initial.reachable) {
      if (!child) managedHealthy = false;
      return finishStart();
    }
    if (initial.authRequired) {
      lastError =
        '检测到 Magpie 网关但访问被拒绝（401/403）：请设置 AGENTSPLIT_MAGPIE_KEY 或 MAGPIE_API_KEY，或关闭 Magpie 的「Require a key on this computer」';
      throw httpError(403, lastError, 'MAGPIE_AUTH_REQUIRED');
    }
    throwIfCancelled();
    const executable = resolveExecutable();
    if (!executable) {
      lastError = '未找到内置 Magpie：当前平台未捆绑二进制，可设置 AGENTSPLIT_MAGPIE 指向 magpie 可执行文件';
      throw httpError(400, lastError, 'MAGPIE_UNAVAILABLE');
    }
    if (!isLocalUrl(url)) {
      lastError = `Magpie 网关地址不是本机回环地址（${url}），无法启动内置进程`;
      throw httpError(400, lastError, 'MAGPIE_REMOTE');
    }
    if (child) {
      const deadline = Date.now() + Math.max(1000, waitMs);
      while (Date.now() < deadline) {
        throwIfCancelled();
        if ((await probe(1000, { cache: false })).reachable) {
          throwIfCancelled();
          return finishStart();
        }
        if (!child) break;
        await delay(200);
      }
      throwIfCancelled();
    } else {
      const args = ['serve'];
      if (String(env.AGENTSPLIT_MAGPIE_WEB ?? '1') !== '0') {
        args.push(`--web=${env.AGENTSPLIT_MAGPIE_WEB_ADDR || '127.0.0.1:0'}`);
      }
      const childEnv = { ...env };
      if (!childEnv.MAGPIE_ADDR && url !== DEFAULT_URL) {
        try {
          const parsed = new URL(url);
          childEnv.MAGPIE_ADDR = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
        } catch {
          // keep env as-is
        }
      }
      webUrl = null;
      exitCode = null;
      lastExit = null;
      managedHealthy = false;
      startedAt = 0;
      let spawned;
      try {
        const invocation = resolveCommandInvocation(executable.path, args, { platform, env: childEnv });
        spawned = spawn(invocation.command, invocation.args, {
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch (err) {
        lastError = `启动 Magpie 失败：${err?.message || err}`;
        throw httpError(500, lastError, 'MAGPIE_START_FAILED');
      }
      child = spawned;
      invalidateProbe();
      readMagpieLogStream(spawned.stdout, appendLog);
      readMagpieLogStream(spawned.stderr, appendLog);
      spawned.on?.('error', (err) => {
        lastError = `Magpie 进程错误：${err?.message || err}`;
        appendLog(lastError);
      });
      spawned.on?.('exit', (code, signal) => {
        exitCode = code ?? null;
        lastExit = { code: code ?? null, signal: signal ?? null, at: Date.now() };
        const wasCurrent = child === spawned;
        if (wasCurrent) child = null;
        invalidateProbe();
        if (!wasCurrent) return;
        const wasHealthy = managedHealthy;
        managedHealthy = false;
        if (disposed || stopping) return;
        const exitLabel = code === null || code === undefined ? '信号退出' : `退出码 ${code}`;
        lastError = `Magpie 已退出（${exitLabel}${signal ? `，${signal}` : ''}）`;
        appendLog(lastError);
        if (wasHealthy) {
          if (startedAt && Date.now() - startedAt >= 30000) restartAttempts = 0;
          scheduleRestart(lastError);
        }
      });
    }

    const deadline = Date.now() + Math.max(1000, waitMs);
    while (Date.now() < deadline) {
      throwIfCancelled();
      const current = await probe(1000, { cache: false });
      throwIfCancelled();
      if (current.reachable) {
        if (child) {
          managedHealthy = true;
          startedAt = Date.now();
        }
        if (child && String(env.AGENTSPLIT_MAGPIE_WEB ?? '1') !== '0' && !webUrl) {
          const webDeadline = Date.now() + 800;
          while (Date.now() < webDeadline && !webUrl && child) {
            throwIfCancelled();
            await delay(50);
          }
        }
        throwIfCancelled();
        return finishStart();
      }
      if (!child) break;
      await delay(200);
    }
    throwIfCancelled();
    if (child) {
      try {
        killManagedChild(child);
      } catch {
        // ignore
      }
      child = null;
    }
    lastError =
      lastError ||
      (exitCode !== null
        ? `Magpie 启动后退出（退出码 ${exitCode}）`
        : '等待 Magpie 网关启动超时');
    throw httpError(502, lastError, 'MAGPIE_START_FAILED');
  }

  function clearRestartTimer() {
    pendingRestartReason = null;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function scheduleRestart(reason) {
    if (!autoRestartEnabled || disposed || stopping || restartTimer || child) return;
    if (startingPromise) {
      pendingRestartReason = reason || 'Magpie 在启动完成前退出';
      return;
    }
    if (restartAttempts >= retryLimit) {
      appendLog(`Magpie 自动重启已达上限（${retryLimit} 次），请手动启动`);
      return;
    }
    const index = Math.min(restartAttempts, retryDelays.length - 1);
    const delayMs = retryDelays[index];
    appendLog(`Magpie 将在 ${delayMs}ms 后自动重启（${restartAttempts + 1}/${retryLimit}）：${reason || ''}`.trim());
    restartTimer = setTimeout(async () => {
      restartTimer = null;
      if (disposed || stopping || !autoRestartEnabled || child || startingPromise) return;
      restartAttempts += 1;
      restartCount += 1;
      try {
        const result = await beginStart(timeoutMs, { manual: false });
        if (result?.running && result?.managed) {
          managedHealthy = true;
          appendLog('Magpie 自动重启成功');
        } else if (result?.running) {
          managedHealthy = false;
        } else {
          throw new Error(result?.error || 'Magpie 启动后未运行');
        }
      } catch (err) {
        lastError = `Magpie 自动重启失败：${err?.message || err}`;
        appendLog(lastError);
        scheduleRestart(lastError);
      }
    }, delayMs);
    restartTimer.unref?.();
  }

  function beginStart(waitMs, { manual = false } = {}) {
    if (startingPromise) return startingPromise;
    if (manual) {
      clearRestartTimer();
      stopping = false;
      restartAttempts = 0;
    }
    startingPromise = doStart(waitMs).finally(() => {
      startingPromise = null;
      if (pendingRestartReason !== null) {
        const reason = pendingRestartReason;
        pendingRestartReason = null;
        scheduleRestart(reason);
      }
    });
    return startingPromise;
  }

  function start({ waitMs = timeoutMs } = {}) {
    return beginStart(waitMs, { manual: true });
  }

  async function stop() {
    clearRestartTimer();
    stopping = true;
    // A start may still be probing or waiting for readiness; let it observe
    // the stop flag before deciding which managed child (if any) to kill.
    const pendingStart = startingPromise;
    if (pendingStart) {
      try {
        await pendingStart;
      } catch {
        // Cancellation errors are expected when stopping an in-flight start.
      }
    }
    if (!child) {
      const snapshot = await status();
      stopping = false;
      if (snapshot.running) return { ...snapshot, external: true };
      return snapshot;
    }
    const proc = child;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          killManagedChild(proc, 'SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 3000);
      proc.once?.('exit', finish);
      try {
        killManagedChild(proc);
      } catch {
        finish();
      }
    });
    if (child === proc) child = null;
    managedHealthy = false;
    for (let i = 0; i < 12; i++) {
      const current = await probe(500, { cache: false });
      if (!current.reachable) break;
      await delay(150);
    }
    stopping = false;
    lastError = null;
    return status();
  }

  async function autoStart() {
    if (!autoStartEnabled) return status();
    try {
      return await start({ waitMs: timeoutMs });
    } catch (err) {
      if (err?.code === 'MAGPIE_STOPPED') return status();
      lastError = err?.message || String(err);
      logger?.warn?.(`[agentsplit] Magpie 网关未启动：${lastError}`);
      return status();
    }
  }

  function setAutoStart(enabled) {
    autoStartEnabled = Boolean(enabled);
    return autoStartEnabled;
  }

  function readPersistedLogTail(count) {
    if (!logPath) return [];
    try {
      const stat = fs.statSync(logPath);
      if (!stat.isFile() || stat.size <= 0) return [];
      const maxBytes = 256 * 1024;
      const start = Math.max(0, stat.size - maxBytes);
      const length = Math.min(stat.size, maxBytes);
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(logPath, 'r');
      try {
        fs.readSync(fd, buffer, 0, length, start);
      } finally {
        fs.closeSync(fd);
      }
      const text = buffer.toString('utf8');
      const rows = text.split(/\r?\n/).filter(Boolean);
      if (start > 0 && rows.length) rows.shift();
      return rows.slice(-count).map((line) => redactMagpieLogLine(line));
    } catch {
      return [];
    }
  }

  function getLogs({ lines = 200 } = {}) {
    const count = Math.max(1, Math.min(LOG_LIMIT, Number(lines) || 200));
    const persisted = readPersistedLogTail(count);
    return { lines: persisted.length ? persisted : logs.slice(-count), logFile: logPath || null };
  }

  function dispose() {
    disposed = true;
    stopping = true;
    clearRestartTimer();
    invalidateProbe();
    managedHealthy = false;
    if (child) {
      try {
        killManagedChild(child);
      } catch {
        // ignore
      }
      child = null;
    }
  }

  return {
    url,
    status,
    start,
    stop,
    autoStart,
    setAutoStart,
    getLogs,
    dispose,
  };
}
