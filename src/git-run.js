import { spawn } from 'node:child_process';
import { resolveCommandInvocation, terminateProcessTree } from './command-launch.js';

export const MAX_RUN_OUTPUT_CHARS = 16 * 1024 * 1024;

/** Run a git command with stdin input and streaming UTF-8 decoding. */
export function runWithInput(command, args, { env, cwd, timeout = 15000, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = env || process.env;
    const invocation = resolveCommandInvocation(command, args, { env: childEnv });
    const detached = process.platform !== 'win32';
    const child = spawn(invocation.command, invocation.args, {
      env: childEnv,
      cwd,
      detached,
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const decoders = { stdout: new TextDecoder('utf-8', { ignoreBOM: true }), stderr: new TextDecoder('utf-8', { ignoreBOM: true }) };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout += decoders.stdout.decode(); stderr += decoders.stderr.decode();
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    };
    const killTree = () => terminateProcessTree(child, { env: childEnv, processGroup: detached });
    timer = setTimeout(() => {
      killTree();
      const err = new Error(`命令超时（${timeout}ms）`);
      err.killed = true;
      finish(err);
    }, timeout);
    const failOutputLimit = () => {
      if (settled) return;
      killTree();
      const err = new Error(`命令输出超过 ${MAX_RUN_OUTPUT_CHARS / (1024 * 1024)} MB 上限`);
      err.code = 'OUTPUT_LIMIT';
      finish(err);
    };
    const appendOutput = (stream, chunk) => {
      if (settled) return;
      const text = decoders[stream].decode(chunk, { stream: true });
      if (stdout.length + stderr.length + text.length > MAX_RUN_OUTPUT_CHARS) {
        failOutputLimit();
        return;
      }
      if (stream === 'stdout') stdout += text;
      else stderr += text;
    };
    child.stdout?.on('data', (chunk) => appendOutput('stdout', chunk));
    child.stderr?.on('data', (chunk) => appendOutput('stderr', chunk));
    child.on('error', finish);
    child.on('close', (code) => {
      if (code === 0) {
        finish(null);
      } else {
        const err = new Error(`命令失败（退出码 ${code}）`);
        err.code = code;
        finish(err);
      }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(String(input ?? ''), 'utf8');
  });
}
