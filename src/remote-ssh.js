import { spawn } from 'node:child_process';
import { resolveCommandInvocation, runCommandCapture, terminateProcessTree } from './command-launch.js';

export const MAX_REMOTE_OUTPUT_BYTES = 2 * 1024 * 1024;

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Build a direct ssh argv array for non-interactive remote operations. */
export function sshInvocation(remote, env) {
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];
  if (remote.port) args.push('-p', String(remote.port));
  if (remote.identityFile) args.push('-i', remote.identityFile, '-o', 'IdentitiesOnly=yes');
  if (process.platform !== 'win32' && env?.AGENTSPLIT_SSH_NO_MULTIPLEX !== '1') {
    args.push('-o', 'ControlMaster=auto', '-o', 'ControlPath=/tmp/agentsplit-ssh-%C', '-o', 'ControlPersist=60');
  }
  for (const rule of Array.isArray(remote.forwards) ? remote.forwards : []) {
    if (rule.type === 'local') args.push('-L', `${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`);
    else if (rule.type === 'remote') args.push('-R', `${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`);
    else args.push('-D', `${rule.bind}:${rule.port}`);
  }
  args.push(`${remote.user ? `${remote.user}@` : ''}${remote.host}`);
  return { command: String(env?.AGENTSPLIT_SSH || 'ssh'), args };
}

/** Build an argv invocation for an SSH shell or a POSIX Docker container. */
export function remoteRunInvocation(remote, script, env) {
  if (remote?.kind === 'ssh') {
    const { command, args } = sshInvocation(remote, env);
    return { command, args: [...args, script] };
  }
  if (remote?.kind === 'docker') {
    const args = ['exec', '-i'];
    if (remote.user) args.push('-u', remote.user);
    if (remote.workdir) args.push('-w', remote.workdir);
    args.push(remote.container, remote.shell || '/bin/sh', '-c', script);
    return { command: String(env?.AGENTSPLIT_DOCKER || 'docker'), args };
  }
  throw new Error('不支持的远程执行目标');
}

function failureText(result) {
  return `${result?.stderr || ''}\n${result?.message || ''}`.trim().slice(0, 1000);
}

/** Classify transport/auth failures without exposing credentials or bodies. */
export function classifyRemoteFailure(result) {
  if (result?.ok) return { kind: 'ok', message: '' };
  if (result?.timedOut) return { kind: 'timeout', message: failureText(result) || 'remote command timed out' };
  if (result?.tooLarge) return { kind: 'output_limit', message: failureText(result) || 'remote output limit exceeded' };
  const text = failureText(result);
  if (/(?:ssh:\s*)?permission denied\s*\(|permission denied,\s*please try again|authentication failed|too many authentication failures|no supported authentication/i.test(text)) {
    return { kind: 'auth', message: text };
  }
  if (/host key verification failed|remote host identification has changed/i.test(text)) {
    return { kind: 'hostkey', message: text };
  }
  if (/could not resolve|connection refused|connection timed out|no route to host|network is unreachable|operation timed out|connection closed|connection reset/i.test(text)) {
    return { kind: 'network', message: text };
  }
  return { kind: 'exit', message: text };
}

export async function runRemoteInvocation(invocation, {
  env,
  input,
  timeout = 20000,
  maxBuffer = MAX_REMOTE_OUTPUT_BYTES,
} = {}) {
  try {
    const result = await runCommandCapture(invocation.command, invocation.args, {
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: timeout,
      maxBuffer,
      input,
    });
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    const code = typeof error?.code === 'number' ? error.code : null;
    const result = {
      ok: false, code, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || ''),
      message: error?.message || String(error),
      tooLarge: /output|maxBuffer|ENOBUFS/i.test(String(error?.message || '')),
      timedOut: Boolean(error?.timedOut),
    };
    result.failureKind = classifyRemoteFailure(result).kind;
    return result;
  }
}

export async function runRemote(remote, script, {
  env,
  input,
  timeout = 20000,
  maxBuffer = MAX_REMOTE_OUTPUT_BYTES,
} = {}) {
  return runRemoteInvocation(remoteRunInvocation(remote, script, env), { env, input, timeout, maxBuffer });
}

/** Run a remote command and capture binary stdout (used by artifact fetch). */
export function runRemoteBinary(remote, script, {
  env,
  timeout = 20000,
  maxBytes = MAX_REMOTE_OUTPUT_BYTES,
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      const invocation = remoteRunInvocation(remote, script, env);
      const resolved = resolveCommandInvocation(invocation.command, invocation.args, { env });
      child = spawn(resolved.command, resolved.args, {
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
        windowsHide: true,
        detached: process.platform !== 'win32',
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: '', message: error?.message || String(error), timedOut: false, tooLarge: false, failureKind: 'exit' });
      return;
    }
    const chunks = [];
    let total = 0;
    let stderr = '';
    let timedOut = false;
    let tooLarge = false;
    let settled = false;
    const finish = (code, message = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = {
        ok: !timedOut && !tooLarge && code === 0 && !message,
        code: Number.isInteger(code) ? code : null,
        stdout: Buffer.concat(chunks),
        stderr,
        message,
        timedOut,
        tooLarge,
      };
      result.failureKind = classifyRemoteFailure(result).kind;
      resolve(result);
    };
    const killTree = () => terminateProcessTree(child, { platform: process.platform, env, processGroup: process.platform !== 'win32' });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null, `远程二进制命令超时（${timeout}ms）`);
    }, timeout);
    child.stdout?.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buffer.length;
      if (total > maxBytes) {
        tooLarge = true;
        killTree();
        finish(null, `远程输出超过 ${maxBytes} 字节上限`);
        return;
      }
      chunks.push(buffer);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16000) stderr += String(chunk).slice(0, 16000 - stderr.length);
    });
    child.on('error', (error) => finish(null, error?.message || String(error)));
    child.on('close', (code) => finish(code, ''));
  });
}
