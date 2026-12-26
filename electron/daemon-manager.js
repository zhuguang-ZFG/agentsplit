import electron from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkDaemonHealth,
  clearDaemonInfo,
  daemonMatchesApp,
  daemonPaths,
  isLikelyDaemonProcess,
  isProcessAlive,
  readDaemonInfo,
  resolveDaemonConfigDir,
} from '../src/daemon.js';

const { app } = electron;

/** Build the daemon lifecycle helpers with the Electron main-process paths. */
export function createDaemonManager({ ROOT, appBuildId, resolveStartupCwd }) {
  function daemonContext() {
    const configDir = resolveDaemonConfigDir({ env: process.env });
    return { configDir, ...daemonPaths(configDir) };
  }

  function ownElectronPids() {
    try {
      return app.getAppMetrics().map((metric) => metric.pid);
    } catch {
      return [];
    }
  }

  function daemonPidIsOurs(pid) {
    return isLikelyDaemonProcess(pid, { execPath: process.execPath, excludePids: ownElectronPids() });
  }

  async function terminateDaemonPid(pid) {
    if (!(await daemonPidIsOurs(pid))) {
      console.warn(`[agentsplit] PID ${pid} is not an AgentSplit daemon (PID reused?); not signalling it`);
      return false;
    }
    try {
      process.kill(pid, 'SIGTERM');
      return true;
    } catch {
      // The process may have exited between the check and the signal.
      return false;
    }
  }

  async function requestDaemonShutdown(info, { clearPanes = false } = {}) {
    if (!info?.baseUrl || !info?.token) return false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        await fetch(`${info.baseUrl}/api/daemon/shutdown${clearPanes ? '?clearPanes=1' : ''}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${info.token}` },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        if (!(await checkDaemonHealth(info, { timeoutMs: 400 }))) return true;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return !(await checkDaemonHealth(info, { timeoutMs: 400 }));
    } catch {
      return false;
    }
  }

  async function ensureDaemonServer() {
    if (process.env.AGENTSPLIT_NO_DAEMON === '1') return null;
    const { configDir, infoFile, logFile } = daemonContext();
    const existing = readDaemonInfo(infoFile);
    const baseApp = { version: app.getVersion(), appPath: ROOT };
    const expectedApp = {
      ...baseApp,
      buildId: existing && daemonMatchesApp(existing, baseApp) ? appBuildId() : '',
    };
    if (existing) {
      if (daemonMatchesApp(existing, expectedApp)) {
        // A live daemon can briefly miss a health probe while under heavy
        // multi-pane load. Retry with a grace period before shutting it down,
        // otherwise every transient probe failure kills all active PTYs.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (await checkDaemonHealth(existing, { timeoutMs: 3000 })) return existing;
          if (!isProcessAlive(existing.pid) || attempt === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        if (await daemonPidIsOurs(existing.pid)) {
          // Keep a live, matching-version daemon even when the health probe timed
          // out. Under heavy multi-pane output the event loop can stall long
          // enough to miss probes while PTYs are still healthy; killing the
          // daemon here would terminate every active terminal.
          console.warn('[agentsplit] daemon health probe timed out; keeping live daemon and panes');
          return existing;
        }
      }
      if (isProcessAlive(existing.pid)) {
        const stopped = await requestDaemonShutdown(existing);
        if (!stopped && isProcessAlive(existing.pid) && (await terminateDaemonPid(existing.pid))) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }
      clearDaemonInfo(infoFile);
    }
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
        fs.rmSync(logFile, { force: true });
      }
    } catch {
      // ignore log rotation errors
    }
    fs.mkdirSync(configDir, { recursive: true });
    let logFd = null;
    let child = null;
    try {
      logFd = fs.openSync(logFile, 'a');
      const daemonScript = path.join(ROOT, 'bin', 'agentsplit-daemon.js');
      child = spawn(process.execPath, [daemonScript], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          AGENTSPLIT_DAEMON_CHILD: '1',
          AGENTSPLIT_DAEMON_CWD: resolveStartupCwd(),
          AGENTSPLIT_HOME: configDir,
        },
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      });
      child.unref();
    } catch {
      return null;
    } finally {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {
          // ignore
        }
      }
    }
    const deadline = Date.now() + 12000;
    const spawnedAt = Date.now();
    while (Date.now() < deadline) {
      const elapsed = Date.now() - spawnedAt;
      await new Promise((resolve) => setTimeout(resolve, elapsed < 2000 ? 35 : 150));
      const info = readDaemonInfo(infoFile);
      if (info && daemonMatchesApp(info, expectedApp) && (await checkDaemonHealth(info, { timeoutMs: 800 }))) {
        return info;
      }
      if (child && child.exitCode !== null && child.exitCode !== undefined) break;
    }
    const late = readDaemonInfo(infoFile);
    if (late && daemonMatchesApp(late, expectedApp) && (await checkDaemonHealth(late, { timeoutMs: 800 }))) {
      return late;
    }
    const bad = late;
    if (bad && !(await checkDaemonHealth(bad, { timeoutMs: 500 }))) {
      if (isProcessAlive(bad.pid)) await terminateDaemonPid(bad.pid);
      clearDaemonInfo(infoFile);
    }
    // Reap the detached child we spawned when it missed the readiness
    // deadline: otherwise it can finish starting and publish daemon.json after
    // the desktop already fell back to an in-process server.
    const childPid = Number(child?.pid);
    if (Number.isInteger(childPid) && childPid > 0 && isProcessAlive(childPid)) {
      if (!(await terminateDaemonPid(childPid))) {
        try { child?.kill?.('SIGTERM'); } catch { /* already gone */ }
      }
      const reapDeadline = Date.now() + 1500;
      while (isProcessAlive(childPid) && Date.now() < reapDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (isProcessAlive(childPid)) {
        try { child?.kill?.('SIGKILL'); } catch { /* already gone */ }
      }
      clearDaemonInfo(infoFile, childPid);
    }
    return null;
  }

  return {
    daemonContext, ownElectronPids, daemonPidIsOurs,
    terminateDaemonPid, requestDaemonShutdown, ensureDaemonServer,
  };
}
