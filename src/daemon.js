import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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
    return {
      pid,
      port,
      token,
      baseUrl,
      url: typeof raw.url === 'string' ? raw.url : `${baseUrl}/?token=${encodeURIComponent(token)}`,
      version: typeof raw.version === 'string' ? raw.version : null,
      startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
      logFile: typeof raw.logFile === 'string' ? raw.logFile : null,
    };
  } catch {
    return null;
  }
}

export function writeDaemonInfo(file, info) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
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

export async function checkDaemonHealth(info, { fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
  if (!info?.baseUrl || typeof fetchImpl !== 'function') return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetchImpl(`${info.baseUrl}/healthz`, { signal: controller.signal });
    return Boolean(response?.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function removeDaemonDirectory(dir) {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
}
