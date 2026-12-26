import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { terminateProcessTree } from '../command-launch.js';
import { createProtocolError } from '../protocol.js';
import { parseCommandDiagnostics } from './diagnostics.js';

const MAX_COMMANDS = 8;
const MAX_COMMAND_LEN = 300;
const OUTPUT_LIMIT_BYTES = 256 * 1024;

const FORBIDDEN_PATTERNS = [
  /(?:^|[\s;&|])rm\s+(?:-[a-zA-Z]+\s+)*\/(?:\s|$|[;&|])/,
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bmkfs\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\bdd\s+if=/i,
  /curl\b[^|]*\|\s*(?:sh|bash|zsh|powershell|pwsh)/i,
  /:\(\)\s*\{/,
];

export function assertSafeVerifyCommand(command) {
  const value = String(command || '').trim();
  if (!value || value.length > MAX_COMMAND_LEN || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    throw createProtocolError('INVALID_ARGUMENTS', `验证命令须为 1–${MAX_COMMAND_LEN} 字符的单行命令`);
  }
  if (FORBIDDEN_PATTERNS.some((pattern) => pattern.test(value))) {
    throw createProtocolError('VERIFY_COMMAND_FORBIDDEN', `验证命令包含不允许的破坏性操作：${value}`);
  }
  return value;
}

function tail(text, maxChars = 3000) {
  const value = String(text || '').trim();
  return value.length > maxChars ? `…${value.slice(-maxChars)}` : value;
}

function runOneCommand(command, { cwd, env, timeoutMs, shell }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const detached = process.platform !== 'win32';
    let child;
    try {
      child = spawn(command, { cwd, env, shell: shell || true, windowsHide: true, detached });
    } catch (error) {
      resolve({ command, ok: false, exitCode: null, timedOut: false, durationMs: Date.now() - started, outputTail: String(error.message || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const append = (which, chunk) => {
      const text = chunk.toString('utf8');
      if (which === 'out') {
        stdout = (stdout + text).slice(-OUTPUT_LIMIT_BYTES);
      } else {
        stderr = (stderr + text).slice(-OUTPUT_LIMIT_BYTES);
      }
    };
    child.stdout?.on('data', (chunk) => append('out', chunk));
    child.stderr?.on('data', (chunk) => append('err', chunk));
    const finish = (exitCode, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const combined = stderr ? `${stdout}\n[stderr]\n${stderr}`.trim() : stdout.trim();
      resolve({
        command,
        ok: !timedOut && exitCode === 0,
        exitCode: exitCode ?? (timedOut ? null : -1),
        timedOut,
        durationMs: Date.now() - started,
        outputTail: tail(extra ? `${combined}\n${extra}` : combined),
        diagnostics: parseCommandDiagnostics(combined, command),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child, { processGroup: detached });
      setTimeout(() => finish(null, '超时终止'), 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => finish(-1, String(err?.message || err)));
    child.on('close', (code) => finish(code));
  });
}

export async function runVerification({ cwd, commands, env = process.env, timeoutMs = 120000, runOne }) {
  const target = cwd && typeof cwd === 'string' ? cwd : '';
  if (!target) throw createProtocolError('INVALID_ARGUMENTS', '缺少验证目录 cwd/path');
  const stat = await fs.stat(target).catch(() => null);
  if (!stat || !stat.isDirectory()) throw createProtocolError('INVALID_ARGUMENTS', `验证目录不存在：${target}`);
  const list = Array.isArray(commands) ? commands.slice(0, MAX_COMMANDS).map(assertSafeVerifyCommand) : [];
  if (!list.length) throw createProtocolError('INVALID_ARGUMENTS', `请提供 1–${MAX_COMMANDS} 条验证命令`);
  const budgetMs = Math.max(1000, Math.min(600000, Number(timeoutMs) || 120000));
  const started = Date.now();
  const runner = typeof runOne === 'function' ? runOne : runOneCommand;
  const checks = [];
  for (const command of list) {
    const result = await runner(command, { cwd: target, env, timeoutMs: budgetMs });
    checks.push(result);
    if (!result.ok) break;
  }
  return {
    ok: checks.length === list.length && checks.every((check) => check.ok),
    cwd: target,
    durationMs: Date.now() - started,
    checks,
  };
}

/** Infer sensible default verification commands from package.json scripts. */
export async function suggestVerifyCommands(cwd) {
  try {
    const pkg = JSON.parse(await fs.readFile(`${cwd}/package.json`, 'utf8'));
    const scripts = pkg?.scripts || {};
    const commands = [];
    if (scripts.lint && !String(scripts.lint).includes('no lint')) commands.push('npm run lint');
    if (scripts.test && !/no test specified|exit 1/.test(String(scripts.test))) commands.push('npm test');
    if (scripts.check && !commands.length) commands.push('npm run check');
    return commands.length ? commands : ['node --version'];
  } catch {
    return ['node --version'];
  }
}
