import { runCommandCapture } from './command-launch.js';

export const MAX_REMOTE_OUTPUT_BYTES = 2 * 1024 * 1024;

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Build a direct ssh argv array for non-interactive remote operations. */
export function sshInvocation(remote, env) {
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];
  if (remote.port) args.push('-p', String(remote.port));
  if (remote.identityFile) args.push('-i', remote.identityFile);
  for (const rule of Array.isArray(remote.forwards) ? remote.forwards : []) {
    if (rule.type === 'local') args.push('-L', `${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`);
    else if (rule.type === 'remote') args.push('-R', `${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`);
    else args.push('-D', `${rule.bind}:${rule.port}`);
  }
  args.push(`${remote.user ? `${remote.user}@` : ''}${remote.host}`);
  return { command: String(env?.AGENTSPLIT_SSH || 'ssh'), args };
}

export async function runRemote(remote, script, {
  env,
  input,
  timeout = 20000,
  maxBuffer = MAX_REMOTE_OUTPUT_BYTES,
} = {}) {
  const { command, args } = sshInvocation(remote, env);
  try {
    const result = await runCommandCapture(command, [...args, script], {
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: timeout,
      maxBuffer,
      input,
    });
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    const code = typeof error?.code === 'number' ? error.code : null;
    return {
      ok: false, code, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || ''),
      message: error?.message || String(error),
      tooLarge: /output|maxBuffer|ENOBUFS/i.test(String(error?.message || '')),
      timedOut: Boolean(error?.timedOut),
    };
  }
}
