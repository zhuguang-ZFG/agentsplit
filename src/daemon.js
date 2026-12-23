import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomicSync } from './file-store.js';

const BUILD_ID_ROOTS = ['electron', 'bin', 'src', 'public'];
const BUILD_ID_EXTS = new Set(['.js', '.cjs', '.mjs', '.json', '.css', '.html']);

export function normalizeDaemonAppPath(appPath, platform = process.platform) {
  const text = typeof appPath === 'string' ? appPath.trim() : '';
  if (!text) return '';
  const resolved = path.resolve(text);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function collectBuildIdFiles(root, relDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectBuildIdFiles(root, rel, out);
    } else if (entry.isFile() && BUILD_ID_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(rel);
    }
  }
}

/**
 * Compute a fast content + path fingerprint for an app root (works both in dev
 * directories and inside packaged Electron app.asar archives).
 */
export function computeAppBuildId(appRoot, { platform = process.platform } = {}) {
  const root = path.resolve(String(appRoot || '.'));
  const hash = crypto.createHash('sha256');
  hash.update(`root:${normalizeDaemonAppPath(root, platform)}\n`);
  const relFiles = ['package.json'];
  for (const dir of BUILD_ID_ROOTS) collectBuildIdFiles(root, dir, relFiles);
  for (const rel of relFiles) {
    try {
      const content = fs.readFileSync(path.join(root, ...rel.split('/')));
      hash.update(`file:${rel}:${content.length}\n`);
      hash.update(content);
      hash.update('\n');
    } catch {
      // Missing optional file does not abort fingerprinting.
    }
  }
  return hash.digest('hex').slice(0, 16);
}

export function daemonMatchesApp(
  info,
  { version = null, appPath = '', buildId = '', platform = process.platform } = {},
) {
  if (!info || typeof info !== 'object') return false;
  if (version && info.version !== version) return false;
  if (buildId && info.buildId !== buildId) return false;
  if (appPath && info.appPath) {
    if (normalizeDaemonAppPath(info.appPath, platform) !== normalizeDaemonAppPath(appPath, platform)) {
      return false;
    }
  }
  return true;
}

export function resolveDaemonConfigDir({ env = process.env, home = os.homedir() } = {}) {
  return env.AGENTSPLIT_HOME ? path.resolve(env.AGENTSPLIT_HOME) : path.join(home, '.agentsplit');
}

export function daemonPaths(configDir) {
  return {
    dir: configDir,
    infoFile: path.join(configDir, 'daemon.json'),
    logFile: path.join(configDir, 'daemon.log'),
  };
}

export function readDaemonInfo(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const pid = Number(raw.pid);
    const port = Number(raw.port);
    const token = typeof raw.token === 'string' ? raw.token : '';
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : '';
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    if (!token || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) return null;
    const result = {
      pid,
      port,
      token,
      baseUrl,
      url: `${baseUrl}/#token=${encodeURIComponent(token)}`,
      version: typeof raw.version === 'string' ? raw.version : null,
      startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
      logFile: typeof raw.logFile === 'string' ? raw.logFile : null,
    };
    if (typeof raw.appPath === 'string' && raw.appPath) result.appPath = raw.appPath;
    if (typeof raw.buildId === 'string' && raw.buildId) result.buildId = raw.buildId;
    if (typeof raw.serverId === 'string' && raw.serverId) result.serverId = raw.serverId;
    return result;
  } catch {
    return null;
  }
}

export function writeDaemonInfo(file, info) {
  writeFileAtomicSync(file, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return info;
}

export function clearDaemonInfo(file, expectedPid = null) {
  try {
    const info = readDaemonInfo(file);
    if (expectedPid && info && info.pid !== expectedPid) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

/** Check that a /api/state payload was produced by the daemon described in daemon.json. */
export function daemonStateMatchesInfo(info, payload) {
  if (!info || !payload || typeof payload !== 'object') return false;
  if (typeof payload.serverId !== 'string' || !payload.serverId) return false;
  if (info.serverId && payload.serverId !== info.serverId) return false;
  if (info.version && payload.version !== info.version) return false;
  return true;
}

/**
 * Health check that also authenticates the daemon: /healthz is unauthenticated,
 * so any process that grabbed the port after a crash would pass it.
 */
export async function checkDaemonHealth(info, { fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
  if (!info?.baseUrl || !info?.token || typeof fetchImpl !== 'function') return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetchImpl(`${info.baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: controller.signal,
    });
    if (!response?.ok || typeof response.json !== 'function') return false;
    return daemonStateMatchesInfo(info, await response.json());
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function runQuiet(command, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout) => {
        resolve(err ? null : String(stdout || ''));
      });
    } catch {
      resolve(null);
    }
  });
}

/** Return the executable path (or image name on Windows) of a running PID, or '' when unknown. */
export async function readProcessExecutable(
  pid,
  { platform = process.platform, run = runQuiet, timeoutMs = 3000, readlink = fs.promises.readlink } = {},
) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return '';
  if (platform === 'win32') {
    const out = await run('tasklist', ['/FI', `PID eq ${n}`, '/FO', 'CSV', '/NH'], timeoutMs);
    for (const line of String(out || '').split(/\r?\n/)) {
      const fields = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
      if (fields.length >= 2 && Number(fields[1]) === n) return fields[0];
    }
    return '';
  }
  if (platform === 'linux') {
    try {
      return await readlink(`/proc/${n}/exe`);
    } catch {
      // fall back to ps
    }
  }
  const out = await run('ps', ['-p', String(n), '-o', 'comm='], timeoutMs);
  return String(out || '').trim();
}

/** Return the command line of a running PID, or '' when unknown. */
export async function readProcessCommandLine(
  pid,
  { platform = process.platform, run = runQuiet, timeoutMs = 8000 } = {},
) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return '';
  if (platform === 'win32') {
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${n}").CommandLine`;
    const out = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], timeoutMs);
    return String(out || '').trim();
  }
  const out = await run('ps', ['-p', String(n), '-o', 'command='], timeoutMs);
  return String(out || '').trim();
}

function executableNamesMatch(actual, expected, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const fold = (value) => (platform === 'win32' ? value.toLowerCase() : value);
  const a = fold(pathApi.basename(String(actual || '').trim()));
  const b = fold(pathApi.basename(String(expected || '').trim()));
  if (!a || !b) return false;
  if (a === b) return true;
  // Linux `ps -o comm=` truncates names to 15 characters.
  return platform === 'linux' && a.length === 15 && b.startsWith(a);
}

/**
 * Best-effort guard against PID reuse before signalling a daemon PID that no
 * longer answers authenticated requests: the process must run the same
 * executable as the desktop app and its command line must reference the
 * AgentSplit daemon script (image names alone collide across Electron apps).
 */
export async function isLikelyDaemonProcess(
  pid,
  { execPath = process.execPath, excludePids = [], platform = process.platform, scriptHint = 'agentsplit-daemon', ...options } = {},
) {
  const n = Number(pid);
  if (!isProcessAlive(n) || n === process.pid) return false;
  if (excludePids.some((value) => Number(value) === n)) return false;
  const actual = await readProcessExecutable(n, { platform, ...options });
  if (!executableNamesMatch(actual, execPath, platform)) return false;
  if (!scriptHint) return true;
  const commandLine = await readProcessCommandLine(n, { platform, ...options });
  return Boolean(commandLine) && commandLine.toLowerCase().includes(scriptHint.toLowerCase());
}

export async function removeDaemonDirectory(dir) {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
}
