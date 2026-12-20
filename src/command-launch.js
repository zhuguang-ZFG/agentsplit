import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Return Node child_process spawn/execFile arguments for a command.
 * Windows .cmd/.bat files cannot be spawned directly and require cmd.exe.
 * Arguments are passed with windowsVerbatimArguments and double outer quotes
 * so paths containing spaces work without shell interpolation.
 */
export function resolveCommandInvocation(
  command,
  args = [],
  { platform = process.platform, env = process.env } = {},
) {
  const list = (Array.isArray(args) ? args : []).map((value) => String(value));
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(String(command || ''))) {
    return { command, args: list, windowsVerbatimArguments: false };
  }
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const line = `"${[quote(command), ...list.map(quote)].join(' ')}"`;
  return {
    command: env?.ComSpec || process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', line],
    windowsVerbatimArguments: true,
  };
}

export function isWindowsBatchCommand(command, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(command || ''));
}

/**
 * Terminate a spawned command and any descendants it created. On Windows
 * killing only a cmd.exe shim leaves the wrapped CLI alive with inherited
 * stdio; taskkill /T removes the tree while the parent PID still exists.
 */
export function terminateProcessTree(
  child,
  { platform = process.platform, env = process.env, processGroup = false, signal = 'SIGKILL' } = {},
) {
  if (!child) return;
  const pid = Number(child.pid || 0);
  if (platform === 'win32' && Number.isInteger(pid) && pid > 0) {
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
  } else if (processGroup && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
    } catch {
      // process group may already be gone; direct kill below still applies
    }
  }
  try {
    if (platform === 'win32') child.kill();
    else child.kill(signal);
  } catch {
    // ignore
  }
}

/**
 * Run an executable with captured UTF-8 output and bounded buffering. A
 * timeout or oversized-output failure terminates the whole process tree.
 */
export function runCommandCapture(
  command,
  args = [],
  {
    env = process.env,
    platform = process.platform,
    cwd,
    timeoutMs = 0,
    maxBuffer = 512 * 1024,
    windowsVerbatimArguments = false,
  } = {},
) {
  const list = (Array.isArray(args) ? args : []).map((value) => String(value));
  const invocation = resolveCommandInvocation(command, list, { platform, env });
  return new Promise((resolve, reject) => {
    let child;
    let timer = null;
    let settled = false;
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
    const detached = platform !== 'win32';
    const verbatim = Boolean(windowsVerbatimArguments || invocation.windowsVerbatimArguments);
    const options = {
      env,
      windowsHide: true,
      detached,
      maxBuffer,
      encoding: 'utf8',
      ...(cwd ? { cwd } : {}),
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    };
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
        terminateProcessTree(child, { platform, env, processGroup: detached });
        const err = new Error(`命令超时（${limit}ms）`);
        err.killed = true;
        err.code = 'ETIMEDOUT';
        err.timedOut = true;
        finish(err, '', '');
      }, limit);
    }
  });
}
