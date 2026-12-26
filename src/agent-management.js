import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findExecutable } from './catalog.js';
import { defaultRunCommand, detectInstallSource } from './agent-versions.js';
import { refreshRuntimeAdapters, resolveConfigDir } from './config.js';
import { renameSyncWithRetry, writeFileAtomicSync } from './file-store.js';

const DEFAULT_ACTION_TIMEOUT_MS = 180000;
const DEFAULT_RESOURCE_TIMEOUT_MS = 30000;
const MAX_OUTPUT_CHARS = 4000;
const STALE_SKILL_ARTIFACT_AGE_MS = 60 * 60 * 1000;
const SKILL_ARTIFACT_RE = /^\.agentsplit-(old|tmp)-(.+)-([0-9a-f]{8})$/i;
const SKILL_ARTIFACT_LOCK_RE = /^(\.agentsplit-(?:old|tmp)-.+-[0-9a-f]{8})\.lock$/i;
const ACTIVE_SKILL_ARTIFACTS = new Set();
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_KEY_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const SELF_UPDATE_ARGS = Object.freeze({
  omp: ['update'],
  qodercli: ['update'],
  cursor: ['update'],
  antigravity: ['update'],
  opencode: ['upgrade'],
});

const SELF_UNINSTALL_ARGS = Object.freeze({
  opencode: ['uninstall'],
});

const SKILL_AGENTS = Object.freeze(['claude', 'omp', 'pi', 'opencode']);

const MCP_AGENTS = Object.freeze(['claude', 'omp', 'pi', 'opencode', 'cursor', 'codex']);

const PLUGIN_CLI = Object.freeze({
  claude: {
    listArgs: ['plugin', 'list', '--json'],
    installArgs: (spec) => ['plugin', 'install', spec],
    removeArgs: (name) => ['plugin', 'uninstall', name],
    updateArgs: (name) => ['plugin', 'update', name],
    parse(data) {
      const list = Array.isArray(data) ? data : Array.isArray(data?.plugins) ? data.plugins : [];
      return list.map((item) => ({
        id: String(item?.id || item?.name || ''),
        name: String(item?.name || item?.id || ''),
        version: typeof item?.version === 'string' ? item.version : null,
        enabled: item?.enabled !== false,
        path: typeof item?.installPath === 'string' ? item.installPath : null,
        updatedAt: typeof item?.lastUpdated === 'string' ? item.lastUpdated : null,
      }));
    },
  },
  codex: {
    listArgs: ['plugin', 'list', '--json'],
    installArgs: (spec) => ['plugin', 'add', spec],
    removeArgs: (name) => ['plugin', 'remove', name],
    updateArgs: null,
    parse(data) {
      const list = Array.isArray(data?.installed) ? data.installed : Array.isArray(data) ? data : [];
      return list.map((item) => ({
        id: String(item?.pluginId || item?.id || item?.name || ''),
        name: String(item?.name || item?.pluginId || ''),
        version: typeof item?.version === 'string' ? item.version : null,
        enabled: item?.enabled !== false,
        path: typeof item?.source?.path === 'string' ? item.source.path : null,
        updatedAt: null,
      }));
    },
  },
  qodercli: {
    listArgs: ['plugins', 'list', '--json'],
    installArgs: (spec) => ['plugins', 'install', spec],
    removeArgs: (name) => ['plugins', 'uninstall', name],
    updateArgs: (name) => ['plugins', 'update', name],
    parse(data) {
      const list = Array.isArray(data) ? data : Array.isArray(data?.plugins) ? data.plugins : [];
      return list.map((item) => ({
        id: String(item?.id || item?.name || ''),
        name: String(item?.name || item?.id || ''),
        version: typeof item?.version === 'string' ? item.version : null,
        enabled: item?.enabled !== false,
        path: typeof item?.installPath === 'string' ? item.installPath : null,
        updatedAt: typeof item?.installedAt === 'string' ? item.installedAt : null,
      }));
    },
  },
  omp: {
    listArgs: ['plugin', 'list', '--json'],
    installArgs: (spec) => ['plugin', 'install', spec],
    removeArgs: (name) => ['plugin', 'uninstall', name],
    updateArgs: (name) => ['plugin', 'upgrade', name],
    parse(data) {
      const npm = Array.isArray(data?.npm) ? data.npm : [];
      const marketplace = Array.isArray(data?.marketplace) ? data.marketplace : [];
      const entries = npm.map((item) => ({
        id: String(item?.name || ''),
        name: String(item?.name || ''),
        version: typeof item?.version === 'string' ? item.version : null,
        enabled: item?.enabled !== false,
        path: typeof item?.path === 'string' ? item.path : null,
        updatedAt: null,
      }));
      for (const market of marketplace) {
        const first = Array.isArray(market?.entries) ? market.entries[0] : null;
        const id = String(market?.id || '');
        if (!id) continue;
        entries.push({
          id,
          name: id,
          version: typeof first?.version === 'string' ? first.version : null,
          enabled: true,
          path: typeof first?.installPath === 'string' ? first.installPath : null,
          updatedAt: typeof first?.lastUpdated === 'string' ? first.lastUpdated : null,
        });
      }
      return entries;
    },
  },
  agy: {
    listArgs: ['plugin', 'list', '--json'],
    installArgs: (spec) => ['plugin', 'install', spec],
    removeArgs: (name) => ['plugin', 'uninstall', name],
    updateArgs: null,
    parse(data) {
      const list = Array.isArray(data) ? data : Array.isArray(data?.plugins) ? data.plugins : [];
      return list.map((item) => ({
        id: String(item?.id || item?.name || ''),
        name: String(item?.name || item?.id || ''),
        version: typeof item?.version === 'string' ? item.version : null,
        enabled: item?.enabled !== false,
        path: typeof item?.path === 'string' ? item.path : typeof item?.installPath === 'string' ? item.installPath : null,
        updatedAt: null,
      }));
    },
  },
});

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function cleanOutput(result) {
  const text = typeof result === 'string' ? result : [result?.stdout, result?.stderr].filter(Boolean).join('\n');
  return stripAnsi(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(-MAX_OUTPUT_CHARS);
}

function homeDir(env) {
  return path.resolve(env.USERPROFILE || env.HOME || os.homedir());
}

function expandHomePath(value, env) {
  let text = String(value || '').trim();
  if (!text) return '';
  text = text.replace(/%([^%]+)%/g, (match, name) => {
    const found = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()];
    return found == null ? match : String(found);
  });
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = path.join(homeDir(env), text.slice(1));
  }
  return text ? path.resolve(text) : '';
}

function xdgConfigBase(env) {
  return env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(homeDir(env), '.config');
}

function ompPiConfigDir(agentId, env) {
  if (agentId === 'omp') {
    const profile = String(env.OMP_PROFILE || '').trim();
    if (/^[A-Za-z0-9._-]{1,64}$/.test(profile)) {
      return path.join(homeDir(env), '.omp', 'profiles', profile, 'agent');
    }
    const override = expandHomePath(env.PI_CODING_AGENT_DIR, env);
    return override || path.join(homeDir(env), '.omp', 'agent');
  }
  const override = expandHomePath(env.PI_CODING_AGENT_DIR, env);
  return override || path.join(homeDir(env), '.pi', 'agent');
}

function skillsDirFor(agentId, env) {
  if (agentId === 'claude') return path.join(homeDir(env), '.claude', 'skills');
  if (agentId === 'omp') return path.join(ompPiConfigDir('omp', env), 'skills');
  if (agentId === 'pi') return path.join(ompPiConfigDir('pi', env), 'skills');
  if (agentId === 'opencode') return path.join(xdgConfigBase(env), 'opencode', 'skills');
  return '';
}

function readJsonObject(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    throw httpError(400, `无法读取配置文件 ${file}：${err?.message || err}`, 'CONFIG_READ_FAILED');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw httpError(400, `配置文件不是合法 JSON：${file}（${err?.message || err}）`, 'CONFIG_INVALID');
  }
  if (!isPlainObject(data)) throw httpError(400, `配置文件根节点应为对象：${file}`, 'CONFIG_INVALID');
  return data;
}

function writeJsonAtomic(file, data) {
  try {
    writeFileAtomicSync(file, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8' });
  } catch (err) {
    throw httpError(500, `写入配置文件失败 ${file}：${err?.message || err}`, 'CONFIG_WRITE_FAILED');
  }
}

function normalizeSourceResult(result) {
  return {
    stdout: typeof result?.stdout === 'string' ? result.stdout : '',
    stderr: typeof result?.stderr === 'string' ? result.stderr : '',
  };
}

function parseJsonText(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('命令没有返回 JSON 数据');
  try {
    return JSON.parse(raw);
  } catch (err) {
    const start = raw.search(/[\[{]/);
    if (start > 0) {
      try {
        return JSON.parse(raw.slice(start));
      } catch {
        // fall through
      }
    }
    throw err;
  }
}

function parseArgsInput(value) {
  if (value === undefined || value === null) return [];
  let list;
  if (Array.isArray(value)) {
    list = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw httpError(400, '参数数组不是合法 JSON', 'INVALID_ARGS');
      }
      if (!Array.isArray(parsed)) throw httpError(400, '参数需为数组', 'INVALID_ARGS');
      list = parsed;
    } else {
      list = trimmed.split(/\r?\n/).map((line) => line.replace(/\r$/, '')).filter((line) => line.length > 0);
    }
  } else {
    throw httpError(400, '参数需为数组或字符串', 'INVALID_ARGS');
  }
  if (list.length > 100) throw httpError(400, '参数数量过多', 'INVALID_ARGS');
  return list.map((item) => {
    const text = String(item ?? '');
    if (text.length > 4000 || /[\x00\r\n]/.test(text)) throw httpError(400, '参数包含非法字符或过长', 'INVALID_ARGS');
    return text;
  });
}

function parseStringMapInput(value, { env: envMode, label = '字段' } = {}) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return {};
  let source = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith('{')) {
      try {
        source = JSON.parse(trimmed);
      } catch {
        throw httpError(400, `${label} JSON 无效`, 'INVALID_MAP');
      }
    } else {
      source = Object.fromEntries(
        trimmed
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf('=');
            if (idx <= 0) throw httpError(400, `${label} 每行需为 KEY=VALUE`, 'INVALID_MAP');
            return [line.slice(0, idx).trim(), line.slice(idx + 1)];
          }),
      );
    }
  }
  if (!isPlainObject(source)) throw httpError(400, `${label}需为对象或 KEY=VALUE 文本`, 'INVALID_MAP');
  const entries = Object.entries(source);
  if (entries.length > 100) throw httpError(400, `${label}条目过多`, 'INVALID_MAP');
  const keyRe = envMode ? ENV_KEY_RE : HEADER_KEY_RE;
  const result = {};
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey).trim();
    const val = String(rawValue ?? '');
    if (!keyRe.test(key) || key.length > 128) throw httpError(400, `${label}键名不合法：${key}`, 'INVALID_MAP');
    if (val.length > 8000 || /[\x00\r\n]/.test(val)) throw httpError(400, `${label}值包含非法字符或过长`, 'INVALID_MAP');
    result[key] = val;
  }
  return result;
}

function validateMcpName(name) {
  const text = String(name ?? '').trim();
  if (!MCP_NAME_RE.test(text)) throw httpError(400, 'MCP 名称需为 1–64 位字母、数字、点、下划线或连字符', 'INVALID_NAME');
  return text;
}

function validateSkillName(name) {
  const text = String(name ?? '').trim();
  if (!NAME_RE.test(text)) throw httpError(400, 'Skill 名称需为 1–64 位字母、数字、点、下划线或连字符', 'INVALID_NAME');
  return text;
}

function normalizeMcpEntries(map) {
  if (!isPlainObject(map)) return [];
  return Object.entries(map).map(([name, raw]) => {
    const entry = isPlainObject(raw) ? raw : {};
    const cmdArray = Array.isArray(entry.command) ? entry.command.map(String) : null;
    const command = cmdArray ? cmdArray[0] || null : typeof entry.command === 'string' ? entry.command : null;
    const args = cmdArray ? cmdArray.slice(1) : Array.isArray(entry.args) ? entry.args.map(String) : [];
    const url = typeof entry.url === 'string' ? entry.url : null;
    const type = String(entry.type || '').toLowerCase();
    const transport = url || ['http', 'sse', 'remote', 'streamable-http', 'streamable_http'].includes(type) ? 'http' : 'stdio';
    const env = isPlainObject(entry.env) ? entry.env : isPlainObject(entry.environment) ? entry.environment : {};
    const headers = isPlainObject(entry.headers) ? entry.headers : {};
    return {
      name,
      transport,
      command,
      args,
      url,
      envKeys: Object.keys(env),
      headerKeys: Object.keys(headers),
      enabled: entry.enabled !== false && entry.disabled !== true,
    };
  });
}

function existingMcpMap(raw) {
  if (!isPlainObject(raw)) return {};
  return {
    env: isPlainObject(raw.env) ? raw.env : isPlainObject(raw.environment) ? raw.environment : {},
    headers: isPlainObject(raw.headers) ? raw.headers : {},
  };
}

function validateMcpInput(name, payload, existingRaw) {
  const cleanName = validateMcpName(name);
  if (!isPlainObject(payload)) throw httpError(400, '缺少 MCP 配置参数', 'INVALID_MCP');
  const transportInput = String(payload.transport || 'stdio').toLowerCase();
  if (!['stdio', 'http', 'url', 'sse'].includes(transportInput)) {
    throw httpError(400, 'MCP 传输类型仅支持 stdio 或 http', 'INVALID_TRANSPORT');
  }
  const transport = transportInput === 'stdio' ? 'stdio' : 'http';
  const existing = existingMcpMap(existingRaw);
  const env = parseStringMapInput(payload.env, { env: true, label: '环境变量' });
  const headers = parseStringMapInput(payload.headers, { env: false, label: '请求头' });
  if (transport === 'stdio') {
    const command = String(payload.command ?? '').trim();
    if (!command || command.length > 1024 || /[\x00\r\n]/.test(command)) {
      throw httpError(400, 'stdio MCP 需要填写启动命令', 'INVALID_MCP');
    }
    const args = parseArgsInput(payload.args);
    return {
      name: cleanName,
      transport,
      command,
      args,
      env: env === undefined ? existing.env : env,
    };
  }
  const url = String(payload.url ?? '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2048) {
    throw httpError(400, 'HTTP MCP 需要填写合法的 http(s) URL', 'INVALID_MCP');
  }
  return {
    name: cleanName,
    transport,
    url,
    headers: headers === undefined ? existing.headers : headers,
  };
}

function buildStandardMcpEntry(input) {
  if (input.transport === 'http') {
    const out = { type: 'http', url: input.url };
    if (Object.keys(input.headers || {}).length) out.headers = input.headers;
    return out;
  }
  const out = { type: 'stdio', command: input.command, args: input.args };
  if (Object.keys(input.env || {}).length) out.env = input.env;
  return out;
}

function buildCursorMcpEntry(input) {
  if (input.transport === 'http') {
    const out = { url: input.url };
    if (Object.keys(input.headers || {}).length) out.headers = input.headers;
    return out;
  }
  const out = { command: input.command, args: input.args };
  if (Object.keys(input.env || {}).length) out.env = input.env;
  return out;
}

function buildOpenCodeMcpEntry(input) {
  if (input.transport === 'http') {
    const out = { type: 'remote', url: input.url };
    if (Object.keys(input.headers || {}).length) out.headers = input.headers;
    return out;
  }
  const out = { type: 'local', command: [input.command, ...input.args] };
  if (Object.keys(input.env || {}).length) out.environment = input.env;
  return out;
}

function sanitizePluginSpec(value, label = '插件标识') {
  const text = String(value ?? '').trim();
  if (!text || text.length > 400 || text.startsWith('-') || /[\x00\r\n]/.test(text)) {
    throw httpError(400, `${label}不合法`, 'INVALID_PLUGIN_SPEC');
  }
  return text;
}

function parseSkillManifest(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').slice(0, 16384);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!fm) return { name: '', description: '' };
    const out = { name: '', description: '' };
    for (const line of fm[1].split(/\r?\n/)) {
      const match = /^\s*(name|description)\s*:\s*(.*)$/i.exec(line);
      if (!match) continue;
      const value = match[2].trim().replace(/^['"]|['"]$/g, '');
      if (match[1].toLowerCase() === 'name') out.name = value.slice(0, 120);
      else out.description = value.slice(0, 300);
    }
    return out;
  } catch {
    return { name: '', description: '' };
  }
}

function isRemoteSkillSource(source) {
  return /^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@)/i.test(source) || /^github:/i.test(source);
}

function normalizeRemoteUrl(source) {
  if (/^github:/i.test(source)) {
    const slug = source.slice('github:'.length).trim().replace(/^\/+|\/+$/g, '');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) {
      throw httpError(400, 'GitHub 仓库格式应为 github:owner/repo', 'INVALID_SOURCE');
    }
    return `https://github.com/${slug}.git`;
  }
  return source;
}

function findSkillRoot(rootDir) {
  const direct = path.join(rootDir, 'SKILL.md');
  if (fs.existsSync(direct)) return rootDir;
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
  } catch {
    return null;
  }
  const candidates = entries.map((entry) => path.join(rootDir, entry.name)).filter((dir) => fs.existsSync(path.join(dir, 'SKILL.md')));
  return candidates.length === 1 ? candidates[0] : null;
}

function insideDir(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function artifactLockIsLive(lockFile) {
  let raw;
  let lockedAt = 0;
  try {
    raw = fs.readFileSync(lockFile, 'utf8').trim();
    lockedAt = fs.statSync(lockFile).mtimeMs || 0;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
  let pid = Number(raw);
  if (raw.startsWith('{')) {
    try {
      const lock = JSON.parse(raw);
      pid = Number(lock?.pid);
      const createdAt = Number(lock?.createdAt);
      if (Number.isFinite(createdAt) && createdAt > 0) lockedAt = Math.max(lockedAt, createdAt);
    } catch {
      pid = 0;
    }
  }
  // Locks are only held during a bounded copy/rename. A lock this old whose
  // PID happens to be alive is almost certainly PID reuse after a crash.
  // Treat an unreadable/corrupt lock the same way once it is old instead of
  // blocking cleanup forever.
  const stale = lockedAt > 0 && Date.now() - lockedAt > STALE_SKILL_ARTIFACT_AGE_MS;
  if (!Number.isSafeInteger(pid) || pid <= 0) return !stale;
  if (stale) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Recover interrupted replacements before removing leftover temp/backup directories.
 * Only artifacts older than an hour are touched; live operations in any process are protected.
 */
function cleanupStaleSkillArtifacts(dir, { name = '' } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = Date.now();
  const backupCounts = new Map();
  const nameKey = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  for (const entry of entries) {
    const match = SKILL_ARTIFACT_RE.exec(entry.name);
    if (match?.[1].toLowerCase() !== 'old') continue;
    const key = nameKey(match[2]);
    backupCounts.set(key, (backupCounts.get(key) || 0) + 1);
  }
  let removed = 0;
  for (const entry of entries) {
    const artifact = SKILL_ARTIFACT_RE.exec(entry.name);
    const lock = SKILL_ARTIFACT_LOCK_RE.exec(entry.name);
    const artifactName = artifact?.[2] || (lock && SKILL_ARTIFACT_RE.exec(lock[1])?.[2]);
    if ((!artifact && !lock) || (name && artifactName !== name)) continue;
    const full = path.join(dir, artifact ? entry.name : lock[1]);
    const lockFile = `${full}.lock`;
    if (ACTIVE_SKILL_ARTIFACTS.has(path.resolve(full)) || artifactLockIsLive(lockFile)) continue;
    try {
      const stat = fs.lstatSync(path.join(dir, entry.name));
      if (artifact) {
        if (artifact[1].toLowerCase() === 'old') {
          // A backup may be the only complete copy after a crash or failed rollback.
          if (!NAME_RE.test(artifactName)) continue;
          const destination = path.join(dir, artifactName);
          let destinationStat;
          try {
            destinationStat = fs.lstatSync(destination);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
          if (!destinationStat) {
            if (backupCounts.get(nameKey(artifactName)) !== 1 || !stat.isDirectory() || stat.isSymbolicLink()) continue;
            if (!fs.statSync(path.join(full, 'SKILL.md')).isFile()) continue;
            renameSyncWithRetry(full, destination);
            fs.rmSync(lockFile, { force: true });
            continue;
          }
          if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink()) continue;
          if (!fs.statSync(path.join(destination, 'SKILL.md')).isFile()) continue;
        }
        if (now - stat.mtimeMs < STALE_SKILL_ARTIFACT_AGE_MS) continue;
        fs.rmSync(full, { recursive: true, force: true });
        fs.rmSync(lockFile, { force: true });
        removed += 1;
      } else {
        if (now - stat.mtimeMs < STALE_SKILL_ARTIFACT_AGE_MS) continue;
        fs.rmSync(path.join(dir, entry.name), { force: true });
      }
    } catch {
      // Best-effort cleanup; stale directories must never block skill operations.
    }
  }
  return removed;
}

export function createAgentManagementService(options = {}) {
  const runtime = options.runtime;
  if (!runtime?.catalog?.byId) throw new Error('agentManagement requires runtime catalog');
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const run = options.run || defaultRunCommand;
  const configDir = options.configDir || runtime.configDir || resolveConfigDir(env);
  const logger = options.logger || console;
  const actionTimeoutMs = options.timeoutMs || DEFAULT_ACTION_TIMEOUT_MS;
  const resourceTimeoutMs = options.resourceTimeoutMs || DEFAULT_RESOURCE_TIMEOUT_MS;
  const sourcesFile = path.join(configDir, 'agent-resource-sources.json');
  const locks = new Set();

  const withLock = async (key, task) => {
    if (locks.has(key)) throw httpError(409, '该 Agent 或资源正在执行其他操作，请稍后再试', 'OPERATION_IN_PROGRESS');
    locks.add(key);
    try {
      return await task();
    } finally {
      locks.delete(key);
    }
  };

  const adapterFor = (agentId) => runtime.catalog.byId.get(String(agentId || ''));
  const publicAdapterFor = (agentId) => (Array.isArray(runtime.publicAdapters) ? runtime.publicAdapters.find((item) => item?.id === agentId) : null);

  const executableFor = (agentId) => {
    const adapter = adapterFor(agentId);
    if (!adapter) return '';
    const pub = publicAdapterFor(agentId);
    if (pub?.installed && pub.path) return pub.path;
    if (adapter.executablePath) return adapter.executablePath;
    if (adapter.command) return findExecutable(adapter.command, { env, platform }) || '';
    return '';
  };

  const npmExecutable = () => {
    const names = platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm'];
    for (const name of names) {
      const found = findExecutable(name, { env, platform });
      if (found) return found;
    }
    return '';
  };

  const runChecked = async (command, args, { timeoutMs = resourceTimeoutMs, label = '命令' } = {}) => {
    try {
      return normalizeSourceResult(await run(command, args, { timeoutMs, env, platform }));
    } catch (err) {
      const detail = cleanOutput(err) || String(err?.message || err || '未知错误');
      throw httpError(500, `${label}失败：${detail}`.slice(0, 1200), 'COMMAND_FAILED');
    }
  };

  // `strict` returns null instead of an empty registry when the file exists but
  // cannot be read or parsed, so callers never overwrite it.
  const readSources = ({ strict = false } = {}) => {
    let text;
    try {
      text = fs.readFileSync(sourcesFile, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT' && strict) return null;
      return { version: 1, sources: {} };
    }
    try {
      const parsed = JSON.parse(text);
      if (isPlainObject(parsed) && isPlainObject(parsed.sources)) return parsed;
    } catch {
      // handled below
    }
    return strict ? null : { version: 1, sources: {} };
  };

  const writeSources = (registry) => {
    writeFileAtomicSync(sourcesFile, `${JSON.stringify(registry, null, 2)}\n`, { encoding: 'utf8' });
  };

  const sourceFor = (agentId, kind, name) => {
    const registry = readSources();
    const value = registry.sources?.[agentId]?.[kind]?.[name];
    return typeof value === 'string' ? value : '';
  };

  const setSourceFor = (agentId, kind, name, source) => {
    const registry = readSources({ strict: true });
    if (!registry) throw new Error(`resource source registry is unreadable: ${sourcesFile}`);
    if (!isPlainObject(registry.sources)) registry.sources = {};
    if (!isPlainObject(registry.sources[agentId])) registry.sources[agentId] = {};
    if (!isPlainObject(registry.sources[agentId][kind])) registry.sources[agentId][kind] = {};
    if (source) registry.sources[agentId][kind][name] = source;
    else delete registry.sources[agentId][kind][name];
    writeSources(registry);
  };

  const persistSkillSource = (agentId, name, source, label) => {
    try { setSourceFor(agentId, 'skills', name, source); return {}; }
    catch (err) { const sourceWarning = `${label}，但来源元数据未保存：${err?.message || err}`; logger?.warn?.(`[agentsplit] ${sourceWarning}`); return { sourceWarning }; }
  };

  // ---------------------------------------------------------------- MCP providers

  const mcpProviderFor = (agentId) => {
    if (agentId === 'claude') {
      const file = path.join(homeDir(env), '.claude.json');
      return {
        file,
        async list() {
          const doc = readJsonObject(file);
          return normalizeMcpEntries(doc.mcpServers);
        },
        async save(name, payload) {
          const doc = readJsonObject(file);
          const map = isPlainObject(doc.mcpServers) ? doc.mcpServers : {};
          const existing = map[name];
          const input = validateMcpInput(name, payload, existing);
          map[input.name] = buildStandardMcpEntry(input);
          doc.mcpServers = map;
          writeJsonAtomic(file, doc);
        },
        async remove(name) {
          const clean = validateMcpName(name);
          const doc = readJsonObject(file);
          if (!isPlainObject(doc.mcpServers) || !Object.prototype.hasOwnProperty.call(doc.mcpServers, clean)) {
            throw httpError(404, `未找到 MCP 服务器：${clean}`, 'MCP_NOT_FOUND');
          }
          delete doc.mcpServers[clean];
          writeJsonAtomic(file, doc);
        },
      };
    }
    if (agentId === 'omp' || agentId === 'pi') {
      const file = path.join(ompPiConfigDir(agentId, env), 'mcp.json');
      return {
        file,
        async list() {
          const doc = readJsonObject(file);
          return normalizeMcpEntries(doc.mcpServers);
        },
        async save(name, payload) {
          const doc = readJsonObject(file);
          const map = isPlainObject(doc.mcpServers) ? doc.mcpServers : {};
          const existing = map[name];
          const input = validateMcpInput(name, payload, existing);
          map[input.name] = buildStandardMcpEntry(input);
          doc.mcpServers = map;
          if (Array.isArray(doc.disabledServers)) doc.disabledServers = doc.disabledServers.filter((item) => item !== input.name);
          writeJsonAtomic(file, doc);
        },
        async remove(name) {
          const clean = validateMcpName(name);
          const doc = readJsonObject(file);
          if (!isPlainObject(doc.mcpServers) || !Object.prototype.hasOwnProperty.call(doc.mcpServers, clean)) {
            throw httpError(404, `未找到 MCP 服务器：${clean}`, 'MCP_NOT_FOUND');
          }
          delete doc.mcpServers[clean];
          if (Array.isArray(doc.disabledServers)) doc.disabledServers = doc.disabledServers.filter((item) => item !== clean);
          writeJsonAtomic(file, doc);
        },
      };
    }
    if (agentId === 'opencode') {
      const file = path.join(xdgConfigBase(env), 'opencode', 'opencode.json');
      // OpenCode v2 stores servers under mcp.servers. Legacy v1 entries sat
      // directly under mcp and are still recognized by v2; read both so the
      // UI can manage either layout, and write the current mcp.servers shape.
      const openCodeMaps = (doc) => {
        const mcp = isPlainObject(doc.mcp) ? doc.mcp : {};
        const servers = isPlainObject(mcp.servers) ? mcp.servers : {};
        const legacy = {};
        for (const [key, value] of Object.entries(mcp)) {
          if (key === 'servers' || key === 'timeout' || !isPlainObject(value)) continue;
          const type = String(value.type || '').toLowerCase();
          if (type === 'local' || type === 'remote' || Array.isArray(value.command) ||
              typeof value.command === 'string' || typeof value.url === 'string') {
            legacy[key] = value;
          }
        }
        return { mcp, servers, legacy };
      };
      return {
        file,
        async list() {
          const doc = readJsonObject(file);
          const { servers, legacy } = openCodeMaps(doc);
          return normalizeMcpEntries({ ...legacy, ...servers });
        },
        async save(name, payload) {
          const doc = readJsonObject(file);
          const { mcp, servers, legacy } = openCodeMaps(doc);
          const existing = servers[name] || legacy[name];
          const input = validateMcpInput(name, payload, existing);
          const nextMcp = { ...mcp };
          if (Object.prototype.hasOwnProperty.call(nextMcp, input.name)) delete nextMcp[input.name];
          nextMcp.servers = { ...servers, [input.name]: buildOpenCodeMcpEntry(input) };
          doc.mcp = nextMcp;
          writeJsonAtomic(file, doc);
        },
        async remove(name) {
          const clean = validateMcpName(name);
          const doc = readJsonObject(file);
          const { mcp, servers, legacy } = openCodeMaps(doc);
          const inServers = Object.prototype.hasOwnProperty.call(servers, clean);
          const inLegacy = Object.prototype.hasOwnProperty.call(legacy, clean);
          if (!inServers && !inLegacy) {
            throw httpError(404, `未找到 MCP 服务器：${clean}`, 'MCP_NOT_FOUND');
          }
          const nextMcp = { ...mcp };
          if (inLegacy) delete nextMcp[clean];
          if (inServers) {
            const nextServers = { ...servers };
            delete nextServers[clean];
            if (Object.keys(nextServers).length) nextMcp.servers = nextServers;
            else delete nextMcp.servers;
          }
          doc.mcp = nextMcp;
          writeJsonAtomic(file, doc);
        },
      };
    }
    if (agentId === 'cursor') {
      const file = path.join(homeDir(env), '.cursor', 'mcp.json');
      return {
        file,
        async list() {
          const doc = readJsonObject(file);
          return normalizeMcpEntries(doc.mcpServers);
        },
        async save(name, payload) {
          const doc = readJsonObject(file);
          const map = isPlainObject(doc.mcpServers) ? doc.mcpServers : {};
          const existing = map[name];
          const input = validateMcpInput(name, payload, existing);
          map[input.name] = buildCursorMcpEntry(input);
          doc.mcpServers = map;
          writeJsonAtomic(file, doc);
        },
        async remove(name) {
          const clean = validateMcpName(name);
          const doc = readJsonObject(file);
          if (!isPlainObject(doc.mcpServers) || !Object.prototype.hasOwnProperty.call(doc.mcpServers, clean)) {
            throw httpError(404, `未找到 MCP 服务器：${clean}`, 'MCP_NOT_FOUND');
          }
          delete doc.mcpServers[clean];
          writeJsonAtomic(file, doc);
        },
      };
    }
    if (agentId === 'codex') {
      const codexConfigFile = () => path.join(
        env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homeDir(env), '.codex'),
        'config.toml',
      );
      const readConfigSnapshot = () => {
        try {
          return fs.readFileSync(codexConfigFile(), 'utf8');
        } catch {
          return null;
        }
      };
      const rawList = async () => {
        const exe = executableFor('codex');
        if (!exe) throw httpError(400, 'Codex 未安装，无法管理 MCP', 'NOT_INSTALLED');
        const result = await runChecked(exe, ['mcp', 'list', '--json'], { label: '读取 Codex MCP 列表' });
        let data;
        try {
          data = parseJsonText(result.stdout);
        } catch {
          throw httpError(500, 'Codex MCP 列表返回了无法解析的数据', 'INVALID_RESPONSE');
        }
        const items = Array.isArray(data) ? data : Array.isArray(data?.servers) ? data.servers : [];
        return items;
      };
      return {
        async list() {
          const items = await rawList();
          return items.map((item) => {
            const transport = isPlainObject(item?.transport) ? item.transport : {};
            const env = isPlainObject(transport.env) ? transport.env : {};
            const envVars = Array.isArray(transport.env_vars) ? transport.env_vars : [];
            const isHttp = ['http', 'streamable-http', 'sse'].includes(String(transport.type || '').toLowerCase()) || Boolean(transport.url);
            return {
              name: String(item?.name || ''),
              transport: isHttp ? 'http' : 'stdio',
              command: isHttp ? null : typeof transport.command === 'string' ? transport.command : null,
              args: Array.isArray(transport.args) ? transport.args.map(String) : [],
              url: isHttp && typeof transport.url === 'string' ? transport.url : null,
              envKeys: [...new Set([...Object.keys(env), ...envVars.map(String)])],
              headerKeys: [],
              enabled: item?.enabled !== false,
            };
          });
        },
        async save(name, payload) {
          const exe = executableFor('codex');
          if (!exe) throw httpError(400, 'Codex 未安装，无法管理 MCP', 'NOT_INSTALLED');
          const cleanName = validateMcpName(name);
          const existingRaw = (await rawList()).find((item) => item?.name === cleanName);
          const rawTransport = isPlainObject(existingRaw?.transport) ? existingRaw.transport : null;
          const existingForPreserve = rawTransport
            ? {
                ...(isPlainObject(rawTransport.env) ? { env: rawTransport.env } : {}),
              }
            : null;
          const existingEnvNames = rawTransport
            ? [...new Set([...Object.keys(isPlainObject(rawTransport.env) ? rawTransport.env : {}), ...(Array.isArray(rawTransport.env_vars) ? rawTransport.env_vars.map(String) : [])])]
            : [];
          if (existingEnvNames.some((key) => !isPlainObject(rawTransport?.env) || rawTransport.env[key] === undefined)) {
            throw httpError(400, 'Codex MCP 含有无法安全保留的环境变量，已取消更新', 'MCP_ENV_REQUIRED');
          }
          if (existingRaw?.enabled === false) {
            throw httpError(400, 'Codex CLI 无法安全替换已禁用的 MCP 项，请先启用后再更新', 'MCP_DISABLED_UPDATE_UNSUPPORTED');
          }
          const hasUnsupportedSettings = Boolean(
            existingRaw && (
              existingRaw.startup_timeout_sec != null ||
              existingRaw.tool_timeout_sec != null ||
              rawTransport?.cwd != null ||
              rawTransport?.http_headers != null ||
              (Array.isArray(rawTransport?.env_http_headers) && rawTransport.env_http_headers.length > 0) ||
              (Array.isArray(rawTransport?.http_headers_helper_env_vars) && rawTransport.http_headers_helper_env_vars.length > 0) ||
              rawTransport?.http_headers_helper != null
            ),
          );
          if (hasUnsupportedSettings) {
            throw httpError(400, '此 Codex MCP 含有当前界面无法安全保留的高级配置，已取消更新', 'MCP_ADVANCED_UPDATE_UNSUPPORTED');
          }
          const input = validateMcpInput(cleanName, payload, existingForPreserve);
          if (input.transport === 'http' && Object.keys(input.headers || {}).length) {
            throw httpError(400, 'Codex CLI 不支持通过本界面管理 MCP 请求头', 'MCP_HEADERS_UNSUPPORTED');
          }
          // Snapshot the raw config file before mutating so a failed replacement
          // can be rolled back by direct write even when the CLI cannot add the
          // previous entry back.
          const configSnapshot = existingRaw ? readConfigSnapshot() : null;
          let removedExisting = Boolean(existingRaw);
          if (existingRaw) {
            try {
              await runChecked(exe, ['mcp', 'remove', cleanName], { label: '更新 Codex MCP' });
            } catch {
              // Continue only if the old entry disappeared concurrently.
              if ((await rawList()).some((item) => item?.name === cleanName)) {
                removedExisting = false;
                throw httpError(500, 'Could not remove existing Codex MCP entry; original was kept', 'MCP_REPLACE_REMOVE_FAILED');
              }
            }
          }
          const args = ['mcp', 'add', cleanName];
          if (input.transport === 'http') {
            args.push('--url', input.url);
            if (typeof rawTransport?.bearer_token_env_var === 'string' && rawTransport.bearer_token_env_var) {
              args.push('--bearer-token-env-var', rawTransport.bearer_token_env_var);
            }
          } else {
            for (const [key, value] of Object.entries(input.env || {})) args.push('--env', `${key}=${value}`);
            args.push('--', input.command, ...input.args);
          }
          try {
            const result = await runChecked(exe, args, { label: '保存 Codex MCP' });
            return cleanOutput(result);
          } catch (saveError) {
            if (!existingRaw || !removedExisting) throw saveError;
            let restored = false;
            if (configSnapshot !== null) {
              try {
                writeFileAtomicSync(codexConfigFile(), configSnapshot, { encoding: 'utf8' });
                restored = true;
              } catch {
                restored = false;
              }
            }
            if (!restored) {
              try {
                const restoreTransport = isPlainObject(existingRaw.transport) ? existingRaw.transport : {};
                const restoreHttp = ['http', 'streamable-http', 'sse'].includes(String(restoreTransport.type || '').toLowerCase()) || Boolean(restoreTransport.url);
                const restoreArgs = ['mcp', 'add', cleanName];
                if (restoreHttp) {
                  if (typeof restoreTransport.url !== 'string' || !restoreTransport.url) throw new Error('previous HTTP URL is unavailable');
                  restoreArgs.push('--url', restoreTransport.url);
                  if (typeof restoreTransport.bearer_token_env_var === 'string' && restoreTransport.bearer_token_env_var) {
                    restoreArgs.push('--bearer-token-env-var', restoreTransport.bearer_token_env_var);
                  }
                } else {
                  if (typeof restoreTransport.command !== 'string' || !restoreTransport.command) throw new Error('previous command is unavailable');
                  for (const [key, value] of Object.entries(isPlainObject(restoreTransport.env) ? restoreTransport.env : {})) restoreArgs.push('--env', key + '=' + value);
                  restoreArgs.push('--', restoreTransport.command, ...(Array.isArray(restoreTransport.args) ? restoreTransport.args.map(String) : []));
                }
                await runChecked(exe, restoreArgs, { label: '恢复旧 Codex MCP' });
                restored = true;
              } catch (restoreError) {
                throw httpError(500, 'Codex MCP 保存失败，且无法恢复原配置：' + (cleanOutput(restoreError) || String(restoreError?.message || restoreError)), 'MCP_RESTORE_FAILED');
              }
            }
            throw saveError;
          }
        },
        async remove(name) {
          const exe = executableFor('codex');
          if (!exe) throw httpError(400, 'Codex 未安装，无法管理 MCP', 'NOT_INSTALLED');
          const clean = validateMcpName(name);
          const result = await runChecked(exe, ['mcp', 'remove', clean], { label: '删除 Codex MCP' });
          return cleanOutput(result);
        },
      };
    }
    return null;
  };

  // ---------------------------------------------------------------- Skills

  const listSkills = (agentId) => {
    const dir = skillsDirFor(agentId, env);
    if (!dir) return { supported: false, items: [], reason: '尚未适配该 Agent 的 Skills 管理' };
    cleanupStaleSkillArtifacts(dir);
    const items = [];
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const manifestFile = path.join(full, 'SKILL.md');
        const manifest = fs.existsSync(manifestFile) ? parseSkillManifest(manifestFile) : { name: '', description: '' };
        let updatedAt = null;
        try {
          updatedAt = fs.statSync(full).mtimeMs;
        } catch {
          // ignore stat failures
        }
        items.push({
          name: entry.name,
          description: manifest.description,
          path: full,
          hasManifest: fs.existsSync(manifestFile),
          updatedAt,
          source: sourceFor(agentId, 'skills', entry.name),
        });
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') return { supported: true, dir, items: [], error: String(err?.message || err) };
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    return { supported: true, dir, items };
  };

  const installOrUpdateSkill = async ({ agentId, action, name, source }) => {
    const dir = skillsDirFor(agentId, env);
    if (!dir) throw httpError(400, '该 Agent 暂不支持 Skills 管理', 'SKILLS_UNSUPPORTED');
    const cleanNameInput = name ? validateSkillName(name) : '';
    const update = action === 'update';
    const rawSource = String(source || sourceFor(agentId, 'skills', cleanNameInput) || '').trim();
    if (!rawSource) throw httpError(400, '请填写本地目录 / SKILL.md 路径或 Git 仓库地址', 'INVALID_SOURCE');
    if (rawSource.length > 2048 || /[\x00\r\n]/.test(rawSource)) throw httpError(400, 'Skill 来源不合法', 'INVALID_SOURCE');
    let tempClone = '';
    let tempRoot = '';
    let sourceRoot = '';
    let sourceFile = '';
    const activeArtifacts = [];
    const protectArtifact = (file) => {
      const key = path.resolve(file);
      const lockFile = `${key}.lock`;
      fs.writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      ACTIVE_SKILL_ARTIFACTS.add(key);
      activeArtifacts.push({ key, lockFile });
    };
    try {
      if (isRemoteSkillSource(rawSource)) {
        const git = findExecutable(platform === 'win32' ? 'git.exe' : 'git', { env, platform }) || findExecutable('git', { env, platform });
        if (!git) throw httpError(400, '未找到 git，无法从仓库安装 Skill', 'GIT_UNAVAILABLE');
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-skill-'));
        tempClone = path.join(tempRoot, 'repo');
        await runChecked(git, ['clone', '--depth', '1', '--', normalizeRemoteUrl(rawSource), tempClone], {
          timeoutMs: 120000,
          label: '克隆 Skill 仓库',
        });
        sourceRoot = findSkillRoot(tempClone) || '';
        if (!sourceRoot) throw httpError(400, '仓库中未找到根目录或唯一子目录下的 SKILL.md', 'SKILL_MANIFEST_MISSING');
      } else {
        const localPath = expandHomePath(rawSource, env);
        let stat;
        try {
          stat = fs.statSync(localPath);
        } catch {
          throw httpError(400, `本地 Skill 路径不存在：${localPath}`, 'SKILL_NOT_FOUND');
        }
        if (stat.isDirectory()) {
          if (!fs.existsSync(path.join(localPath, 'SKILL.md'))) {
            throw httpError(400, 'Skill 目录需包含 SKILL.md', 'SKILL_MANIFEST_MISSING');
          }
          sourceRoot = localPath;
        } else if (stat.isFile() && /\.md$/i.test(localPath)) {
          sourceFile = localPath;
          sourceRoot = path.dirname(localPath);
        } else {
          throw httpError(400, 'Skill 来源需为目录或 SKILL.md 文件', 'INVALID_SOURCE');
        }
      }
      const manifest = sourceFile ? parseSkillManifest(sourceFile) : parseSkillManifest(path.join(sourceRoot, 'SKILL.md'));
      const derivedName = sourceFile
        ? path.basename(sourceFile, path.extname(sourceFile))
        : path.basename(sourceRoot === tempClone ? rawSource.replace(/\.git$/i, '') : sourceRoot);
      const cleanName = validateSkillName(cleanNameInput || manifest.name || derivedName);
      const destination = path.join(dir, cleanName);
      if (!insideDir(dir, destination)) throw httpError(400, 'Skill 名称不合法', 'INVALID_NAME');
      fs.mkdirSync(dir, { recursive: true });
      cleanupStaleSkillArtifacts(dir, { name: cleanName });
      if (!update && fs.existsSync(destination)) {
        throw httpError(409, `Skill「${cleanName}」已存在，请使用更新`, 'RESOURCE_EXISTS');
      }
      if (update && !fs.existsSync(destination)) {
        throw httpError(404, `Skill「${cleanName}」不存在`, 'RESOURCE_NOT_FOUND');
      }
      tempClone = path.join(dir, `.agentsplit-tmp-${cleanName}-${crypto.randomBytes(4).toString('hex')}`);
      protectArtifact(tempClone);
      if (sourceFile) {
        fs.mkdirSync(tempClone, { recursive: true });
        fs.copyFileSync(sourceFile, path.join(tempClone, 'SKILL.md'));
      } else {
        fs.cpSync(sourceRoot, tempClone, {
          recursive: true,
          dereference: false,
          filter: (src) => path.basename(src) !== '.git',
        });
      }
      let backup = '';
      if (update) {
        backup = path.join(dir, `.agentsplit-old-${cleanName}-${crypto.randomBytes(4).toString('hex')}`);
        protectArtifact(backup);
        renameSyncWithRetry(destination, backup);
      }
      try {
        renameSyncWithRetry(tempClone, destination);
        tempClone = '';
      } catch (err) {
        if (backup) {
          try { renameSyncWithRetry(backup, destination); backup = ''; }
          catch {
            // Keep the only previous copy out of stale cleanup (matches only -old-/-tmp-) and report it.
            const recovery = path.join(dir, `.agentsplit-recovery-${cleanName}-${crypto.randomBytes(4).toString('hex')}`);
            try { renameSyncWithRetry(backup, recovery); err.recoveryPath = recovery; backup = ''; }
            catch { err.recoveryPath = backup; }
            err.message = `${err.message}；旧版本未能恢复到原位置，已保留在 ${err.recoveryPath}`;
          }
        }
        throw err;
      }
      if (backup) {
        try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* new skill in place; stale backup cleanup failure should not fail update */ }
      }
      const saved = persistSkillSource(agentId, cleanName, rawSource, `Skill 已${action === 'install' ? '安装' : '更新'}`);
      return { name: cleanName, action, source: rawSource, ...saved };
    } finally {
      if (tempClone) {
        try {
          fs.rmSync(tempClone, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup failures
        }
      }
      if (tempRoot) {
        try {
          fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // ignore clone cleanup failures
        }
      }
      for (const artifact of activeArtifacts) {
        ACTIVE_SKILL_ARTIFACTS.delete(artifact.key);
        try {
          fs.rmSync(artifact.lockFile, { force: true });
        } catch {
          // Stale lock files are removed by the next cleanup pass.
        }
      }
    }
  };

  const uninstallSkill = async ({ agentId, name }) => {
    const dir = skillsDirFor(agentId, env);
    if (!dir) throw httpError(400, '该 Agent 暂不支持 Skills 管理', 'SKILLS_UNSUPPORTED');
    const cleanName = validateSkillName(name);
    const destination = path.join(dir, cleanName);
    if (!insideDir(dir, destination)) throw httpError(400, 'Skill 名称不合法', 'INVALID_NAME');
    if (!fs.existsSync(destination)) throw httpError(404, `Skill「${cleanName}」不存在`, 'RESOURCE_NOT_FOUND');
    let realDir = '';
    let realDestination = '';
    try {
      realDir = fs.realpathSync(dir);
      realDestination = fs.realpathSync(destination);
    } catch (err) {
      throw httpError(400, `无法校验 Skill 路径：${err?.message || err}`, 'INVALID_PATH');
    }
    if (!insideDir(realDir, realDestination)) {
      throw httpError(400, 'Skill 路径指向技能目录之外，已拒绝删除', 'INVALID_PATH');
    }
    fs.rmSync(destination, { recursive: true, force: true });
    const cleared = persistSkillSource(agentId, cleanName, '', 'Skill 已卸载');
    return { name: cleanName, ...cleared };
  };

  // ---------------------------------------------------------------- Plugins

  const listPlugins = async (agentId) => {
    const def = PLUGIN_CLI[agentId];
    if (!def) return { supported: false, items: [], reason: '尚未适配该 Agent 的插件管理' };
    const exe = executableFor(agentId);
    if (!exe) return { supported: false, items: [], reason: 'Agent 未安装' };
    try {
      const result = await runChecked(exe, def.listArgs, { timeoutMs: 20000, label: '读取插件列表' });
      const data = parseJsonText(result.stdout);
      return { supported: true, items: def.parse(data), canInstall: Boolean(def.installArgs), canUpdate: Boolean(def.updateArgs), canUninstall: Boolean(def.removeArgs) };
    } catch (err) {
      return { supported: true, items: [], error: err?.message || '读取插件列表失败', canInstall: Boolean(def.installArgs), canUpdate: Boolean(def.updateArgs), canUninstall: Boolean(def.removeArgs) };
    }
  };

  // ---------------------------------------------------------------- agent lifecycle / aggregation

  const listManagedAgents = () => {
    const pubs = new Map((Array.isArray(runtime.publicAdapters) ? runtime.publicAdapters : []).map((item) => [item.id, item]));
    const npm = npmExecutable();
    return runtime.catalog.adapters.map((adapter) => {
      const pub = pubs.get(adapter.id) || null;
      const installed = Boolean(pub?.installed && pub.path);
      const updateMeta = adapter.update || null;
      const npmPackage = updateMeta?.kind === 'npm' && updateMeta.package ? updateMeta.package : null;
      const updateArgs = SELF_UPDATE_ARGS[adapter.id] || null;
      const uninstallArgs = SELF_UNINSTALL_ARGS[adapter.id] || null;
      const source = installed ? detectInstallSource(pub.path) : null;
      const canManageWithNpm = source === 'npm' && Boolean(npmPackage && npm);
      const skillsSupported = SKILL_AGENTS.includes(adapter.id);
      const mcpSupported = MCP_AGENTS.includes(adapter.id) && (adapter.id !== 'codex' || installed);
      const pluginsSupported = Boolean(PLUGIN_CLI[adapter.id]) && installed;
      return {
        id: adapter.id,
        name: adapter.name,
        glyph: adapter.glyph,
        color: adapter.color,
        command: adapter.command || null,
        tagline: adapter.tagline || '',
        installed,
        path: installed ? pub.path : null,
        source,
        package: npmPackage,
        capabilities: {
          install: Boolean(npmPackage && npm),
          update: Boolean(canManageWithNpm || (updateArgs && installed)),
          uninstall: Boolean(canManageWithNpm || (uninstallArgs && installed)),
        },
        resourceSupport: {
          skills: skillsSupported,
          mcp: mcpSupported,
          plugins: pluginsSupported,
        },
        canUpdateBySelf: Boolean(updateArgs && installed),
      };
    });
  };

  const runAgentAction = async ({ agentId, action }) => {
    const id = String(agentId || '').trim();
    const act = String(action || '').trim().toLowerCase();
    const adapter = adapterFor(id);
    if (!adapter || id === 'shell') throw httpError(404, `未知的 Agent：${id}`, 'UNKNOWN_AGENT');
    if (!['install', 'update', 'uninstall'].includes(act)) throw httpError(400, '不支持的操作', 'INVALID_ACTION');
    return withLock(`agent:${id}`, async () => {
      const pub = publicAdapterFor(id);
      const installed = Boolean(pub?.installed && pub.path);
      const updateMeta = adapter.update || null;
      const npmPackage = updateMeta?.kind === 'npm' && updateMeta.package ? updateMeta.package : null;
      const source = installed ? detectInstallSource(pub.path) : null;
      const npm = npmExecutable();
      let command = '';
      let args = [];
      let label = '';
      let useNpm = false;
      if (act === 'install') {
        if (installed) throw httpError(409, `${adapter.name} 已安装，请使用更新`, 'ALREADY_INSTALLED');
        if (!npmPackage) throw httpError(400, '该 Agent 未提供可自动安装的来源', 'ACTION_UNSUPPORTED');
        if (!npm) throw httpError(400, '未找到 npm，无法安装 Agent', 'NPM_UNAVAILABLE');
        useNpm = true;
        command = npm;
        args = ['install', '-g', `${npmPackage}@latest`];
        label = `安装 ${adapter.name}`;
      } else if (act === 'update') {
        if (!installed) throw httpError(400, 'Agent 未安装，无法升级', 'NOT_INSTALLED');
        const selfArgs = SELF_UPDATE_ARGS[id];
        const preferSelf = Boolean(selfArgs && installed && (updateMeta?.kind !== 'npm' || source !== 'npm'));
        if (preferSelf) {
          command = executableFor(id);
          if (!command) throw httpError(400, 'Agent 未安装，无法升级', 'NOT_INSTALLED');
          args = selfArgs.slice();
          label = `升级 ${adapter.name}`;
        } else if (npmPackage && npm && source === 'npm') {
          useNpm = true;
          command = npm;
          args = ['install', '-g', `${npmPackage}@latest`];
          label = `升级 ${adapter.name}`;
        } else if (selfArgs && installed) {
          command = executableFor(id);
          if (!command) throw httpError(400, 'Agent 未安装，无法升级', 'NOT_INSTALLED');
          args = selfArgs.slice();
          label = `升级 ${adapter.name}`;
        } else {
          throw httpError(400, '该 Agent 暂不支持自动升级', 'ACTION_UNSUPPORTED');
        }
      } else {
        if (!installed) throw httpError(400, 'Agent 未安装，无法卸载', 'NOT_INSTALLED');
        const selfArgs = SELF_UNINSTALL_ARGS[id];
        if (npmPackage && npm && source === 'npm') {
          useNpm = true;
          command = npm;
          args = ['uninstall', '-g', npmPackage];
          label = `卸载 ${adapter.name}`;
        } else if (selfArgs && installed) {
          command = executableFor(id);
          if (!command) throw httpError(400, 'Agent 未安装，无法卸载', 'NOT_INSTALLED');
          args = selfArgs.slice();
          label = `卸载 ${adapter.name}`;
        } else {
          throw httpError(400, '该 Agent 未提供可自动卸载的来源', 'ACTION_UNSUPPORTED');
        }
      }
      const result = await runChecked(command, args, { timeoutMs: actionTimeoutMs, label });
      refreshRuntimeAdapters(runtime, env);
      return {
        ok: true,
        agentId: id,
        action: act,
        output: cleanOutput(result),
        usedNpm: useNpm,
      };
    });
  };

  const getAgentResources = async ({ agentId }) => {
    const id = String(agentId || '').trim();
    const adapter = adapterFor(id);
    if (!adapter || id === 'shell') throw httpError(404, `未知的 Agent：${id}`, 'UNKNOWN_AGENT');
    const pub = publicAdapterFor(id);
    const installed = Boolean(pub?.installed && pub.path);
    const skills = listSkills(id);
    let mcp;
    const mcpProvider = mcpProviderFor(id);
    if (!mcpProvider) {
      mcp = { supported: false, items: [], reason: '尚未适配该 Agent 的 MCP 管理' };
    } else if (id === 'codex' && !installed) {
      mcp = { supported: false, items: [], reason: 'Agent 未安装' };
    } else {
      try {
        mcp = { supported: true, items: await mcpProvider.list() };
        if (mcpProvider.file) mcp.file = mcpProvider.file;
      } catch (err) {
        mcp = { supported: true, items: [], error: err?.message || '读取 MCP 配置失败' };
      }
    }
    const plugins = await listPlugins(id);
    return {
      agentId: id,
      name: adapter.name,
      installed,
      path: installed ? pub.path : null,
      skills,
      mcp,
      plugins,
    };
  };

  const runResourceAction = async (payload = {}) => {
    const agentId = String(payload.agentId || '').trim();
    const kind = String(payload.kind || '').trim().toLowerCase();
    const action = String(payload.action || '').trim().toLowerCase();
    const adapter = adapterFor(agentId);
    if (!adapter || agentId === 'shell') throw httpError(404, `未知的 Agent：${agentId}`, 'UNKNOWN_AGENT');
    if (!['skills', 'mcp', 'plugins'].includes(kind)) throw httpError(400, '不支持的资源类型', 'INVALID_KIND');
    if (!['install', 'update', 'uninstall', 'save', 'remove'].includes(action)) {
      throw httpError(400, '不支持的操作', 'INVALID_ACTION');
    }
    return withLock(`resource:${agentId}:${kind}`, async () => {
      if (kind === 'skills') {
        if (action === 'uninstall' || action === 'remove') {
          const result = await uninstallSkill({ agentId, name: payload.name });
          return { ok: true, ...result };
        }
        if (action === 'install' || action === 'update') {
          const result = await installOrUpdateSkill({ agentId, action, name: payload.name, source: payload.source });
          return { ok: true, ...result };
        }
        throw httpError(400, 'Skills 仅支持 install / update / uninstall', 'INVALID_ACTION');
      }
      if (kind === 'mcp') {
        const provider = mcpProviderFor(agentId);
        if (!provider) throw httpError(400, '该 Agent 暂不支持 MCP 管理', 'MCP_UNSUPPORTED');
        const name = validateMcpName(payload.name);
        if (action === 'uninstall' || action === 'remove') {
          const out = await provider.remove(name);
          return { ok: true, name, output: cleanOutput(out) };
        }
        if (action === 'install' || action === 'update' || action === 'save') {
          const out = await provider.save(name, payload);
          return { ok: true, name, output: cleanOutput(out) };
        }
        throw httpError(400, 'MCP 仅支持 save / remove', 'INVALID_ACTION');
      }
      const def = PLUGIN_CLI[agentId];
      if (!def) throw httpError(400, '该 Agent 暂不支持插件管理', 'PLUGINS_UNSUPPORTED');
      const exe = executableFor(agentId);
      if (!exe) throw httpError(400, 'Agent 未安装，无法管理插件', 'NOT_INSTALLED');
      if (action === 'install' || action === 'update') {
        if (action === 'install') {
          const spec = sanitizePluginSpec(payload.spec || payload.name, '插件标识');
          if (!def.installArgs) throw httpError(400, '该 Agent 不支持安装插件', 'ACTION_UNSUPPORTED');
          const out = await runChecked(exe, def.installArgs(spec), { timeoutMs: actionTimeoutMs, label: '安装插件' });
          return { ok: true, action: 'install', spec, output: cleanOutput(out) };
        }
        const name = sanitizePluginSpec(payload.name, '插件名称');
        if (!def.updateArgs) throw httpError(400, '该 Agent 不支持更新插件', 'ACTION_UNSUPPORTED');
        const out = await runChecked(exe, def.updateArgs(name), { timeoutMs: actionTimeoutMs, label: '更新插件' });
        return { ok: true, action: 'update', name, output: cleanOutput(out) };
      }
      if (action === 'uninstall' || action === 'remove') {
        const name = sanitizePluginSpec(payload.name, '插件名称');
        if (!def.removeArgs) throw httpError(400, '该 Agent 不支持卸载插件', 'ACTION_UNSUPPORTED');
        const out = await runChecked(exe, def.removeArgs(name), { timeoutMs: actionTimeoutMs, label: '卸载插件' });
        return { ok: true, action: 'uninstall', name, output: cleanOutput(out) };
      }
      throw httpError(400, '插件仅支持 install / update / uninstall', 'INVALID_ACTION');
    });
  };

  return {
    listManagedAgents,
    runAgentAction,
    getAgentResources,
    runResourceAction,
  };
}
