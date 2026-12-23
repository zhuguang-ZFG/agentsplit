#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installProcessErrorGuards, startServer } from '../src/server.js';
import {
  clearDaemonInfo,
  computeAppBuildId,
  daemonPaths,
  resolveDaemonConfigDir,
  writeDaemonInfo,
} from '../src/daemon.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configDir = resolveDaemonConfigDir({ env: process.env });
const { infoFile, logFile } = daemonPaths(configDir);
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const buildId = computeAppBuildId(ROOT);
const token = crypto.randomBytes(24).toString('hex');
const cwd = process.env.AGENTSPLIT_DAEMON_CWD ? process.env.AGENTSPLIT_DAEMON_CWD : undefined;

let handle = null;
let stopping = false;

async function shutdown(options = {}) {
  if (stopping) return;
  stopping = true;
  const exitCode = Number.isInteger(options.exitCode) ? options.exitCode : 0;
  let forceTimer = null;
  try {
    const closeTask = Promise.resolve(handle?.close(options)).catch(() => {});
    const forceExit = new Promise((resolve) => {
      forceTimer = setTimeout(resolve, 3000);
      forceTimer.unref?.();
    });
    await Promise.race([closeTask, forceExit]);
  } catch {
    // ignore
  } finally {
    clearTimeout(forceTimer);
    clearDaemonInfo(infoFile, process.pid);
    if (process.platform === 'win32') {
      // process.exit() can deadlock during node-pty/ConPTY worker teardown;
      // terminating through the OS guarantees the daemon stops promptly.
      try {
        process.kill(process.pid, 'SIGTERM');
      } catch {
        // fall through
      }
    }
    process.exit(exitCode);
  }
}

process.on('SIGTERM', () => {
  shutdown().catch(() => process.exit(0));
});
process.on('SIGINT', () => {
  shutdown().catch(() => process.exit(0));
});
installProcessErrorGuards({
  logger: console,
  failFast: true,
  onFatal: () => {
    shutdown({ exitCode: 1 }).catch(() => process.exit(1));
  },
});

try {
  handle = await startServer({
    host: '127.0.0.1',
    port: Number(process.env.AGENTSPLIT_DAEMON_PORT || 0),
    token,
    cwd,
    initialPane: false,
    restorePanes: true,
    magpieAutoStart: true,
    env: process.env,
    logger: console,
    onDaemonShutdown: (options) => shutdown(options),
  });
  writeDaemonInfo(infoFile, {
    pid: process.pid,
    port: handle.port,
    token,
    serverId: handle.serverId,
    baseUrl: handle.baseUrl,
    url: handle.url,
    version,
    appPath: ROOT,
    buildId,
    startedAt: Date.now(),
    logFile,
  });
  console.log(`[agentsplit-daemon] ready pid=${process.pid} ${handle.baseUrl}`);
} catch (err) {
  console.error('[agentsplit-daemon] start failed:', err?.stack || err);
  clearDaemonInfo(infoFile, process.pid);
  process.exit(1);
}
