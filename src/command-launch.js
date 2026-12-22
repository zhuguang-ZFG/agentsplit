import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Quote one argument for a `cmd.exe /c` line that runs a batch file.
 * cmd expands %VAR% even inside quotes; `%%cd:~,%` expands to an empty
 * substring after a literal `%`, so the variable name never forms. Backslashes
 * before a quote are doubled for the CRT argv parser, and quotes are doubled so
 * cmd's quote state stays balanced when the batch file re-parses `%*`.
 */
export function quoteBatchArgument(value) {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) {
    throw new Error('批处理命令参数不能包含换行或空字符');
  }
  let out = '"';
  let backslashes = 0;
  for (const ch of text) {
    if (ch === '\\') {
      backslashes += 1;
      out += ch;
      continue;
    }
    if (ch === '"') out += `${'\\'.repeat(backslashes)}"`;
    else if (ch === '%') out += '%%cd:~,';
    backslashes = 0;
    out += ch;
  }
  return `${out}${'\\'.repeat(backslashes)}"`;
}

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
  const line = `"${[quoteBatchArgument(command), ...list.map(quoteBatchArgument)].join(' ')}"`;
  return {
    command: env?.ComSpec || process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/e:ON', '/v:OFF', '/c', line],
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
    input,
  } = {},
) {
  const list = (Array.isArray(args) ? args : []).map((value) => String(value));
  return new Promise((resolve, reject) => {
    let child;
    let timer = null;
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const decode = (chunks) => Buffer.concat(chunks).toString('utf8');
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        err.stdout = decode(stdoutChunks);
        err.stderr = decode(stderrChunks);
        reject(err);
        return;
      }
      resolve({ stdout: decode(stdoutChunks), stderr: decode(stderrChunks) });
    };
    const detached = platform !== 'win32';
    let invocation;
    try {
      invocation = resolveCommandInvocation(command, list, { platform, env });
      const verbatim = Boolean(windowsVerbatimArguments || invocation.windowsVerbatimArguments);
      child = spawn(invocation.command, invocation.args, {
        env,
        windowsHide: true,
        detached,
        ...(cwd ? { cwd } : {}),
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      finish(err);
      return;
    }
    // Killing only the direct child would leave a cmd.exe-wrapped CLI running,
    // so every failure path tears down the whole tree before settling.
    const killTree = () => terminateProcessTree(child, { platform, env, processGroup: detached });
    const limit = Math.max(0, Number(maxBuffer) || 0);
    const append = (which, chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (which === 'stdout') {
        stdoutChunks.push(buffer);
        stdoutBytes += buffer.length;
      } else {
        stderrChunks.push(buffer);
        stderrBytes += buffer.length;
      }
      const size = which === 'stdout' ? stdoutBytes : stderrBytes;
      if (limit && size > limit) {
        killTree();
        const err = new RangeError(`${which} maxBuffer length exceeded`);
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        err.killed = true;
        finish(err);
      }
    };
    child.stdout?.on('data', (chunk) => append('stdout', chunk));
    child.stderr?.on('data', (chunk) => append('stderr', chunk));
    child.stdin?.on('error', () => {});
    if (input !== undefined && input !== null) {
      child.stdin?.end(Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8'));
    }
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(null);
        return;
      }
      const cmdText = [command, ...list].join(' ');
      const stderrText = decode(stderrChunks);
      const err = new Error(`Command failed: ${cmdText}${stderrText ? `\n${stderrText}` : ''}`);
      err.code = code;
      err.signal = signal;
      err.killed = Boolean(child.killed);
      err.cmd = cmdText;
      finish(err);
    });
    const timeLimit = Number(timeoutMs);
    if (Number.isFinite(timeLimit) && timeLimit > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        killTree();
        const err = new Error(`命令超时（${timeLimit}ms）`);
        err.killed = true;
        err.code = 'ETIMEDOUT';
        err.timedOut = true;
        finish(err);
      }, timeLimit);
    }
  });
}
