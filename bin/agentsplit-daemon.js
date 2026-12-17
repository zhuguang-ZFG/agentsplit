#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import { startServer } from '../src/server.js';
import { clearDaemonInfo, daemonPaths, resolveDaemonConfigDir, writeDaemonInfo } from '../src/daemon.js';

const configDir = resolveDaemonConfigDir({ env: process.env });
const { infoFile, logFile } = daemonPaths(configDir);
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const token = crypto.randomBytes(24).toString('hex');
const cwd = process.env.AGENTSPLIT_DAEMON_CWD ? process.env.AGENTSPLIT_DAEMON_CWD : undefined;

let handle = null;
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    await handle?.close();
  } catch {
    // ignore
  } finally {
    clearDaemonInfo(infoFile, process.pid);
    process.exit(0);
  }
}

process.on('SIGTERM', () => {
  shutdown().catch(() => process.exit(0));
});
process.on('SIGINT', () => {
  shutdown().catch(() => process.exit(0));
});

try {
  handle = await startServer({
    host: '127.0.0.1',
    port: Number(process.env.AGENTSPLIT_DAEMON_PORT || 0),
    token,
    cwd,
    initialPane: true,
    restorePanes: true,
    magpieAutoStart: true,
    env: process.env,
    logger: console,
    onDaemonShutdown: () => shutdown(),
  });
  writeDaemonInfo(infoFile, {
    pid: process.pid,
    port: handle.port,
    token,
    baseUrl: handle.baseUrl,
    url: handle.url,
    version,
    startedAt: Date.now(),
    logFile,
  });
  console.log(`[agentsplit-daemon] ready pid=${process.pid} ${handle.baseUrl}`);
} catch (err) {
  console.error('[agentsplit-daemon] start failed:', err?.stack || err);
  clearDaemonInfo(infoFile, process.pid);
  process.exit(1);
}
