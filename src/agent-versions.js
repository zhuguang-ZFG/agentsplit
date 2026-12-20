import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveCommandInvocation } from './command-launch.js';
import { writeFileAtomicSync } from './file-store.js';

export const DEFAULT_VERSION_TIMEOUT_MS = 4000;
export const DEFAULT_SELF_CHECK_TIMEOUT_MS = 15000;
export const DEFAULT_UPDATE_TIMEOUT_MS = 8000;
export const DEFAULT_VERSION_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_UPDATE_TTL_MS = 12 * 60 * 60 * 1000;

const MAX_VERSION_LENGTH = 80;
const MAX_ERROR_LENGTH = 240;
const VERSION_PROBE_CONCURRENCY = 4;
const UPDATE_CHECK_CONCURRENCY = 3;
const SEMVER_SOURCE = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`;
const VERSION_RE = new RegExp(String.raw`\bv?(${SEMVER_SOURCE})\b`);
const SELF_VERSION_PATTERNS = [
  new RegExp(String.raw`new version(?:\s+available)?\s*[:=]\s*v?(${SEMVER_SOURCE})`, 'i'),
  new RegExp(String.raw`update available[^\n]*?(?:->|→)\s*v?(${SEMVER_SOURCE})`, 'i'),
  new RegExp(String.raw`latest(?:\s+version)?\s*[:=]\s*v?(${SEMVER_SOURCE})`, 'i'),
];

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Extract the first semantic-looking version from command output. */
export function extractVersion(text) {
  const match = VERSION_RE.exec(String(text || ''));
  if (!match) return null;
  const version = match[1];
  return version.length <= MAX_VERSION_LENGTH ? version : version.slice(0, MAX_VERSION_LENGTH);
}

function parseVersionParts(value) {
  const text = String(value || '').trim().replace(/^v/i, '');
  const withoutBuild = text.split('+')[0];
  const dash = withoutBuild.indexOf('-');
  const coreText = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const core = coreText.split('.').map((part) => Number.parseInt(part, 10) || 0);
  while (core.length < 3) core.push(0);
  const prerelease = dash === -1 ? [] : withoutBuild.slice(dash + 1).split('.');
  return { core: core.slice(0, 3), prerelease };
}

/** Compare two semantic-looking versions; returns -1, 0 or 1. */
export function compareVersions(left, right) {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x) ? Number(x) : null;
    const yNum = /^\d+$/.test(y) ? Number(y) : null;
    if (xNum !== null && yNum !== null) {
      if (xNum !== yNum) return xNum > yNum ? 1 : -1;
      continue;
    }
    if (xNum !== null) return -1;
    if (yNum !== null) return 1;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** Best-effort install source classification for a resolved executable path. */
export function detectInstallSource(executablePath) {
  const target = String(executablePath || '').trim();
  if (!target) return 'path';
  let real = target;
  try {
    real = fs.realpathSync(target);
  } catch {
    // Keep the original path when realpath is unavailable.
  }
  const candidates = [target.replace(/\\/g, '/').toLowerCase(), real.replace(/\\/g, '/').toLowerCase()];
  const matches = (pattern) => candidates.some((value) => pattern.test(value));
  if (matches(/(?:^|\/)\.bun\//)) return 'bun';
  if (matches(/(?:^|\/)\.pnpm\//)) return 'pnpm';
  if (matches(/(?:^|\/)\.yarn\//)) return 'yarn';
  if (
    matches(/(?:^|\/)appdata\/roaming\/npm\//) ||
    // npm's global package root is conventionally <prefix>/lib/node_modules.
    // A bare node_modules path may belong to the current project; classifying
    // that as global would make lifecycle actions mutate a different install.
    matches(/(?:^|\/)lib\/node_modules\//) ||
    matches(/\/(?:npm|pnpm|yarn)\/(?:bin|lib\/node_modules)\//)
  ) {
    return 'npm';
  }
  if (
    matches(/(?:^|\/)appdata\/local\//) ||
    matches(/(?:^|\/)\.local\//) ||
    matches(/(?:^|\/)\.pi\//) ||
    matches(/(?:^|\/)\.qoder\//) ||
    matches(/(?:^|\/)\.omp\//)
  ) {
    return 'vendor';
  }
  return 'path';
}

/** Parse the latest version reported by a self-update check command. */
export function parseSelfUpdateOutput(text, currentVersion = null) {
  const raw = String(text || '');
  for (const pattern of SELF_VERSION_PATTERNS) {
    const match = pattern.exec(raw);
    if (match) return match[1];
  }
  if (/(?:up to date|already (?:on )?(?:the )?latest|no updates? available|已是最新)/i.test(raw) && currentVersion) {
    return String(currentVersion).replace(/^v/i, '');
  }
  return null;
}

/** Terminate a command and its descendants on timeout. */
function killCommandTree(child, { platform, env }) {
  if (!child) return;
  const pid = Number(child.pid || 0);
  if (platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    // Killing only cmd.exe on timeout leaves the wrapped CLI node process alive
    // with inherited stdio; terminate the full tree before the parent exits.
    const systemRoot = env?.SystemRoot || env?.windir || process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
    try {
      spawnSync(fs.existsSync(taskkill) ? taskkill : 'taskkill', ['/PID', String(pid), '/T', '/F'], {
        env,
        windowsHide: true,
        timeout: 3000,
        stdio: 'ignore',
      });
    } catch {
      // fall back to child.kill below
    }
  } else if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // process group may be unavailable; direct kill below still applies
    }
  }
  try {
    child.kill(platform === 'win32' ? undefined : 'SIGKILL');
  } catch {
    // ignore
  }
}

/**
 * Run a short read-only command (version / update check).
 * Windows .cmd/.bat shims are invoked through cmd.exe with verbatim arguments
 * so paths containing spaces and quoted flags work without shell interpolation.
 */
export function defaultRunCommand(command, args, { timeoutMs = DEFAULT_VERSION_TIMEOUT_MS, env = process.env, platform = process.platform } = {}) {
  return new Promise((resolve, reject) => {
    const normalizedArgs = (Array.isArray(args) ? args : []).map(String);
    const childEnv = env || process.env;
    const invocation = resolveCommandInvocation(command, normalizedArgs, { platform, env: childEnv });
    const options = {
      env: childEnv,
      windowsHide: true,
      detached: platform !== 'win32',
      maxBuffer: 512 * 1024,
      encoding: 'utf8',
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };
    let settled = false;
    let timer = null;
    const finish = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        err.stdout = String(stdout || '');
        err.stderr = String(stderr || '');
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    };
    let child;
    try {
      child = execFile(invocation.command, invocation.args, options, (err, stdout, stderr) => {
        finish(err, stdout, stderr);
      });
    } catch (err) {
      finish(err, '', '');
      return;
    }
    const limit = Number(timeoutMs);
    if (Number.isFinite(limit) && limit > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        killCommandTree(child, { platform, env: childEnv });
        const err = new Error(`命令超时（${limit}ms）`);
        err.killed = true;
        err.code = 'ETIMEDOUT';
        err.timedOut = true;
        finish(err, '', '');
      }, limit);
    }
  });
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  };
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function updateMetaFor(runtime, adapterId) {
  const catalogAdapter = runtime?.catalog?.byId?.get?.(adapterId);
  const update = catalogAdapter?.update;
  if (!update || typeof update !== 'object') return null;
  if (update.kind === 'npm' && typeof update.package === 'string' && update.package) {
    return { kind: 'npm', package: update.package };
  }
  if (update.kind === 'self') {
    return { kind: 'self', checkArgs: Array.isArray(update.checkArgs) ? update.checkArgs.slice() : [] };
  }
  return null;
}

function cacheKeyFor(adapterId, meta) {
  if (!meta) return '';
  if (meta.kind === 'npm') return `npm:${meta.package}`;
  if (meta.kind === 'self') return `self:${adapterId}`;
  return '';
}

/**
 * Version + update-check service for locally installed agent CLIs.
 * Only probes local executables and (for explicitly configured agents) the
 * npm registry or the agent's own read-only check command. Never installs.
 */
export function createAgentVersionService(options = {}) {
  const runtime = options.runtime;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const logger = options.logger || console;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const run = options.run || defaultRunCommand;
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const versionTimeoutMs = positiveNumber(options.versionTimeoutMs, DEFAULT_VERSION_TIMEOUT_MS);
  const selfCheckTimeoutMs = positiveNumber(options.selfCheckTimeoutMs, DEFAULT_SELF_CHECK_TIMEOUT_MS);
  const updateTimeoutMs = positiveNumber(options.updateTimeoutMs, DEFAULT_UPDATE_TIMEOUT_MS);
  const versionTtlMs = nonNegativeNumber(options.versionTtlMs, DEFAULT_VERSION_TTL_MS);
  const updateTtlMs = nonNegativeNumber(options.updateTtlMs, DEFAULT_UPDATE_TTL_MS);
  const updatesEnabled = String(env.AGENTSPLIT_AGENT_UPDATE_CHECK ?? '1').trim() !== '0';
  const cacheFile =
    options.cacheFile !== undefined
      ? options.cacheFile
      : options.configDir
        ? path.join(options.configDir, 'agent-updates.json')
        : null;

  const versionCache = new Map();
  const latestCache = new Map();
  const inflight = new Map();
  const versionInflight = new Map();
  const versionEpochs = new Map();
  const updateEpochs = new Map();
  const committedVersionSeq = new Map();
  const committedUpdateSeq = new Map();
  const currentEpoch = (epochs, key) => epochs.get(key) || 0;
  let versionRequestSeq = 0;
  let updateRequestSeq = 0;
  let lastCheckAt = null;

  const loadCache = () => {
    if (!cacheFile) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const entries = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
      for (const [key, raw] of Object.entries(entries)) {
        if (!raw || typeof raw !== 'object') continue;
        const latestVersion = typeof raw.latestVersion === 'string' ? String(raw.latestVersion).trim().slice(0, MAX_VERSION_LENGTH) : '';
        const checkedAt = Number(raw.checkedAt);
        if (!latestVersion || !Number.isFinite(checkedAt) || checkedAt <= 0) continue;
        latestCache.set(key, {
          kind: raw.kind === 'self' ? 'self' : 'npm',
          package: typeof raw.package === 'string' ? raw.package : null,
          latestVersion,
          checkedAt,
        });
        if (lastCheckAt === null || checkedAt > lastCheckAt) lastCheckAt = checkedAt;
      }
    } catch {
      // Missing or corrupt cache is treated as empty.
    }
  };

  const saveCache = () => {
    if (!cacheFile) return;
    try {
      const entries = Object.fromEntries(latestCache.entries());
      writeFileAtomicSync(cacheFile, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { encoding: 'utf8' });
    } catch (err) {
      logger?.warn?.(`[agentsplit] could not persist agent update cache: ${err?.message || err}`);
    }
  };

  loadCache();

  const commitVersionEntry = (adapterId, entry, { epoch, requestSeq }) => {
    if (currentEpoch(versionEpochs, adapterId) !== epoch) return entry;
    if (requestSeq < (committedVersionSeq.get(adapterId) || 0)) {
      return versionCache.get(adapterId) || entry;
    }
    versionCache.set(adapterId, entry);
    committedVersionSeq.set(adapterId, requestSeq);
    return entry;
  };

  const commitLatestEntry = (key, entry, { epoch, requestSeq }) => {
    if (currentEpoch(updateEpochs, key) !== epoch) {
      return { cachedEntry: latestCache.get(key) || null, error: null };
    }
    if (requestSeq < (committedUpdateSeq.get(key) || 0)) {
      return { cachedEntry: latestCache.get(key) || entry, error: null };
    }
    latestCache.set(key, entry);
    committedUpdateSeq.set(key, requestSeq);
    lastCheckAt = entry.checkedAt;
    return { cachedEntry: entry, error: null };
  };

  const installedAdapters = () => {
    const adapters = Array.isArray(runtime?.publicAdapters) ? runtime.publicAdapters : [];
    return adapters
      .filter((adapter) => adapter && adapter.installed && adapter.path)
      .map((adapter) => ({ adapter, meta: updateMetaFor(runtime, adapter.id) }));
  };

  const probeVersion = async (adapter, { refresh = false } = {}) => {
    const executable = adapter.path;
    let statKey = '';
    try {
      const stat = fs.statSync(executable);
      statKey = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // Keep probing so a missing executable surfaces an error.
    }
    const cached = versionCache.get(adapter.id);
    if (!refresh && cached && cached.path === executable && cached.statKey === statKey && clock() - cached.checkedAt < versionTtlMs) {
      return cached;
    }
    const active = versionInflight.get(adapter.id);
    if (active && (!refresh || active.refresh)) return active.task;
    const epoch = currentEpoch(versionEpochs, adapter.id);
    const requestSeq = ++versionRequestSeq;
    const task = Promise.resolve().then(async () => {
      try {
        const result = await run(executable, ['--version'], { timeoutMs: versionTimeoutMs, env, platform });
        const text = `${result?.stdout || ''}\n${result?.stderr || ''}`.trim();
        const version = extractVersion(text);
        const raw = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
        const entry = {
          path: executable,
          statKey,
          version,
          raw: raw.slice(0, MAX_VERSION_LENGTH * 2),
          error: version ? null : '无法从 --version 输出解析版本',
          checkedAt: clock(),
        };
        return commitVersionEntry(adapter.id, entry, { epoch, requestSeq });
      } catch (err) {
        const output = `${err?.stdout || ''}\n${err?.stderr || ''}`.trim();
        const line = output.split(/\r?\n/).map((item) => item.trim()).find(Boolean);
        const message = line || String(err?.message || err || '版本探测失败');
        const entry = {
          path: executable,
          statKey,
          version: null,
          raw: '',
          error: message.slice(0, MAX_ERROR_LENGTH),
          checkedAt: clock(),
        };
        return commitVersionEntry(adapter.id, entry, { epoch, requestSeq });
      } finally {
        if (versionInflight.get(adapter.id)?.task === task) versionInflight.delete(adapter.id);
      }
    });
    versionInflight.set(adapter.id, { task, refresh });
    return task;
  };

  const checkNpm = async (meta, { refresh = false } = {}) => {
    const key = `npm:${meta.package}`;
    const cached = latestCache.get(key) || null;
    if (!refresh && cached && clock() - cached.checkedAt < updateTtlMs) return { cachedEntry: cached, error: null };
    const active = inflight.get(key);
    if (active && (!refresh || active.refresh)) return active.task;
    // A forced refresh starts a newer request. Ordering is decided when it
    // commits, so a failed refresh cannot discard an older successful result.
    const epoch = currentEpoch(updateEpochs, key);
    const requestSeq = ++updateRequestSeq;
    const task = Promise.resolve().then(async () => {
      try {
        if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持网络请求');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), updateTimeoutMs);
        let data;
        try {
          const encoded = meta.package.replace('/', '%2f');
          const response = await fetchImpl(`https://registry.npmjs.org/${encoded}/latest`, {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          });
          if (!response || !response.ok) throw new Error(`HTTP ${response?.status ?? '错误'}`);
          data = await response.json();
        } finally {
          clearTimeout(timer);
        }
        const latestVersion =
          typeof data?.version === 'string' ? extractVersion(data.version) || data.version.trim().slice(0, MAX_VERSION_LENGTH) : '';
        if (!latestVersion) throw new Error('registry 响应缺少版本号');
        const entry = { kind: 'npm', package: meta.package, latestVersion, checkedAt: clock() };
        return commitLatestEntry(key, entry, { epoch, requestSeq });
      } catch (err) {
        const message = err?.name === 'AbortError' ? '检查超时' : String(err?.message || err || '检查失败');
        return { cachedEntry: latestCache.get(key) || null, error: message.slice(0, MAX_ERROR_LENGTH) };
      } finally {
        if (inflight.get(key)?.task === task) inflight.delete(key);
      }
    });
    inflight.set(key, { task, refresh });
    return task;
  };

  const checkSelf = async (adapter, meta, currentVersion, { refresh = false } = {}) => {
    const key = `self:${adapter.id}`;
    const cached = latestCache.get(key) || null;
    if (!refresh && cached && clock() - cached.checkedAt < updateTtlMs) return { cachedEntry: cached, error: null };
    const active = inflight.get(key);
    if (active && (!refresh || active.refresh)) return active.task;
    // A forced refresh starts a newer request. Ordering is decided when it
    // commits, so a failed refresh cannot discard an older successful result.
    const epoch = currentEpoch(updateEpochs, key);
    const requestSeq = ++updateRequestSeq;
    const task = Promise.resolve().then(async () => {
      try {
        const result = await run(adapter.path, meta.checkArgs, {
          timeoutMs: selfCheckTimeoutMs,
          env,
          platform,
        });
        const text = `${result?.stdout || ''}\n${result?.stderr || ''}`.trim();
        const latestVersion = parseSelfUpdateOutput(text, currentVersion);
        if (!latestVersion) throw new Error('无法解析更新检查输出');
        const entry = { kind: 'self', package: null, latestVersion, checkedAt: clock() };
        return commitLatestEntry(key, entry, { epoch, requestSeq });
      } catch (err) {
        // Parse output even when a CLI uses a non-zero exit code for updates.
        const output = `${err?.stdout || ''}\n${err?.stderr || ''}`.trim();
        const latestVersion = parseSelfUpdateOutput(output, currentVersion);
        if (latestVersion) {
          const entry = { kind: 'self', package: null, latestVersion, checkedAt: clock() };
          return commitLatestEntry(key, entry, { epoch, requestSeq });
        }
        const message = err?.name === 'AbortError' ? '检查超时' : String(err?.message || err || '检查失败');
        return { cachedEntry: latestCache.get(key) || null, error: message.slice(0, MAX_ERROR_LENGTH) };
      } finally {
        if (inflight.get(key)?.task === task) inflight.delete(key);
      }
    });
    inflight.set(key, { task, refresh });
    return task;
  };

  const buildAgent = (item, { cachedEntry = null, error = null } = {}) => {
    const { adapter, meta, probe } = item;
    const kind = meta?.kind === 'npm' ? 'npm' : meta?.kind === 'self' ? 'self' : 'manual';
    const canCheck = kind === 'npm' || (kind === 'self' && meta.checkArgs.length > 0);
    const effectiveCache = updatesEnabled ? cachedEntry : null;
    const latestVersion = effectiveCache?.latestVersion || null;
    const currentVersion = probe.version || null;
    const updateAvailable =
      latestVersion && currentVersion ? compareVersions(latestVersion, currentVersion) > 0 : null;
    return {
      id: adapter.id,
      name: adapter.name,
      glyph: adapter.glyph,
      color: adapter.color,
      command: adapter.command || null,
      installed: true,
      path: probe.path,
      source: detectInstallSource(probe.path),
      version: currentVersion,
      versionRaw: probe.raw || '',
      versionError: probe.error || null,
      versionCheckedAt: probe.checkedAt || null,
      update: {
        kind,
        package: meta?.package || null,
        canCheck,
        latestVersion,
        latestCheckedAt: effectiveCache?.checkedAt || null,
        updateAvailable,
        error: error ? String(error).slice(0, MAX_ERROR_LENGTH) : null,
      },
    };
  };

  const collectVersions = async (refresh) => {
    const installed = installedAdapters();
    return mapLimit(installed, VERSION_PROBE_CONCURRENCY, async ({ adapter, meta }) => {
      const probe = await probeVersion(adapter, { refresh });
      return { adapter, meta, probe };
    });
  };

  const buildPayload = (agents, extra = {}) => ({
    checkedAt: clock(),
    updateCheck: {
      enabled: updatesEnabled,
      ttlMs: updateTtlMs,
      checkedAt: lastCheckAt,
      ...(updatesEnabled ? {} : { reason: 'disabled' }),
      ...extra,
    },
    agents,
  });

  const getStatus = async ({ refresh = false } = {}) => {
    const items = await collectVersions(refresh);
    const agents = items.map((item) => {
      const key = cacheKeyFor(item.adapter.id, item.meta);
      return buildAgent(item, { cachedEntry: key ? latestCache.get(key) || null : null });
    });
    return buildPayload(agents);
  };

  const checkUpdates = async ({ refresh = false } = {}) => {
    const items = await collectVersions(refresh);
    if (!updatesEnabled) {
      const agents = items.map((item) => {
        const key = cacheKeyFor(item.adapter.id, item.meta);
        return buildAgent(item, { cachedEntry: key ? latestCache.get(key) || null : null });
      });
      return buildPayload(agents);
    }
    const results = await mapLimit(items, UPDATE_CHECK_CONCURRENCY, async (item) => {
      const { adapter, meta, probe } = item;
      if (!meta) return { item, cachedEntry: null, error: null };
      if (meta.kind === 'npm') return { item, ...(await checkNpm(meta, { refresh })) };
      if (meta.kind === 'self' && meta.checkArgs.length) {
        return { item, ...(await checkSelf(adapter, meta, probe.version, { refresh })) };
      }
      return { item, cachedEntry: null, error: null };
    });
    saveCache();
    const agents = results.map(({ item, cachedEntry, error }) => buildAgent(item, { cachedEntry, error }));
    return buildPayload(agents);
  };

  return {
    getStatus,
    checkUpdates,
    invalidate(agentId) {
      const id = String(agentId || '').trim();
      if (!id) return;
      versionEpochs.set(id, currentEpoch(versionEpochs, id) + 1);
      committedVersionSeq.delete(id);
      versionCache.delete(id);
      versionInflight.delete(id);
      const keys = [`self:${id}`];
      const meta = updateMetaFor(runtime, id);
      if (meta?.kind === 'npm' && meta.package) keys.push(`npm:${meta.package}`);
      for (const key of keys) {
        updateEpochs.set(key, currentEpoch(updateEpochs, key) + 1);
        committedUpdateSeq.delete(key);
        latestCache.delete(key);
        inflight.delete(key);
      }
      saveCache();
    },
    /** Exposed for tests and diagnostics. */
    _cacheFile: cacheFile,
  };
}
