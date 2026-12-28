import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { terminateProcessTree } from '../command-launch.js';
import { createProtocolError } from '../protocol.js';
import { parseCommandDiagnostics } from './diagnostics.js';

const MAX_COMMANDS = 8;
const MAX_COMMAND_LEN = 300;
const OUTPUT_LIMIT_BYTES = 256 * 1024;

const FORBIDDEN_PATTERNS = [
  /(?:^|[\s;&|'"(])rm\s+(?:-[A-Za-z-]+\s+)*(?:--\s+)*(?:"|')?(?:\/(?:\*|\.\.?)?|\/(?:etc|usr|bin|sbin|boot|dev|proc|sys|lib|lib64|var|root)(?:\/[^\s'"]*)?|~(?:\/(?:\*|\.\.?)?)?)(?:"|')?(?=[\s;&|'")]|$)/i,
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bmkfs\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\bdd\s+if=/i,
  /curl\b[^|]*\|\s*(?:sh|bash|zsh|powershell|pwsh)/i,
  /:\(\)\s*\{/,
  /(?:\.rmSync\s*\(|\.unlinkSync\s*\(|\.rmdirSync\s*\(|\bos\.remove\s*\(|\bshutil\.rmtree\s*\()/i,
];
const COMMAND_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f\u2028\u2029]/;
const DESTRUCTIVE_PROGRAMS = new Set([
  'rm', 'rmdir', 'rd', 'del', 'erase', 'unlink', 'shred', 'srm', 'wipe',
  'dd', 'fdisk', 'sfdisk', 'parted', 'diskpart', 'format',
  'shutdown', 'reboot', 'poweroff', 'halt', 'remove-item', 'clear-content',
]);
const SHELL_WRAPPERS = new Set([
  'command', 'env', 'sudo', 'doas', 'nohup', 'time', 'exec', 'builtin', 'setsid', 'nice', 'timeout',
]);
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish']);
const WINDOWS_SHELLS = new Set(['cmd']);
const POWERSHELLS = new Set(['powershell', 'pwsh']);

function programName(token) {
  const normalized = String(token || '').trim().replace(/\\/g, '/');
  const base = normalized.split('/').pop() || '';
  return base.toLowerCase().replace(/\.(?:exe|com|bat|cmd)$/, '');
}

function tokenizeShellSegments(text) {
  const segments = [];
  let tokens = [];
  let token = '';
  let active = false;
  let quote = '';
  const pushToken = () => {
    if (!active) return;
    tokens.push(token);
    token = '';
    active = false;
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) {
      segments.push(tokens);
      tokens = [];
    }
  };
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote) {
      if (ch === quote) {
        quote = '';
        continue;
      }
      token += ch;
      active = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      active = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      pushToken();
      continue;
    }
    if (';&|()'.includes(ch)) {
      pushSegment();
      continue;
    }
    token += ch;
    active = true;
  }
  pushSegment();
  return segments;
}

function stripShellWrappers(tokens) {
  let index = 0;
  for (;;) {
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
    if (index >= tokens.length) return { program: '', args: [] };
    const wrapper = programName(tokens[index]);
    if (!SHELL_WRAPPERS.has(wrapper)) return { program: wrapper, args: tokens.slice(index + 1) };
    index += 1;
    let timeoutDuration = false;
    while (index < tokens.length) {
      const value = tokens[index];
      if (wrapper === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
        index += 1;
        continue;
      }
      if (value.startsWith('-')) {
        const takesValue = (wrapper === 'sudo' || wrapper === 'doas')
          ? /^-(?:u|g|C|h|p|r|t|T|U|R|D|a)$/i.test(value)
          : wrapper === 'timeout' && /^-(?:s|k)$/i.test(value);
        index += takesValue && index + 1 < tokens.length ? 2 : 1;
        continue;
      }
      if (wrapper === 'timeout' && !timeoutDuration) {
        timeoutDuration = true;
        index += 1;
        continue;
      }
      break;
    }
  }
}

function gitSubcommand(args) {
  const takesValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (!value.startsWith('-')) return { name: value.toLowerCase(), args: args.slice(index + 1) };
    if (takesValue.has(value)) index += 1;
  }
  return { name: '', args: [] };
}

function inspectCommandText(text, depth = 0) {
  if (depth > 4) return 'shell 嵌套层数过深';
  for (const tokens of tokenizeShellSegments(text)) {
    const { program, args } = stripShellWrappers(tokens);
    if (!program) continue;
    if (DESTRUCTIVE_PROGRAMS.has(program) || program.startsWith('mkfs')) {
      return `禁止执行破坏性命令：${program}`;
    }
    if (program === 'find' && args.includes('-delete')) return '禁止使用 find -delete';
    if (program === 'xargs' && args.some((arg) => DESTRUCTIVE_PROGRAMS.has(programName(arg)))) {
      return '禁止通过 xargs 执行删除命令';
    }
    if (program === 'git') {
      const sub = gitSubcommand(args);
      if (sub.name === 'push' || sub.name === 'clean') return `禁止执行 git ${sub.name}`;
      if (sub.name === 'reset' && sub.args.includes('--hard')) return '禁止执行 git reset --hard';
    }
    if (program === 'eval') {
      const reason = inspectCommandText(args.join(' '), depth + 1);
      if (reason) return reason;
      continue;
    }
    if (POSIX_SHELLS.has(program)) {
      for (let index = 0; index < args.length; index += 1) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(args[index]) && index + 1 < args.length) {
          const reason = inspectCommandText(args.slice(index + 1).join(' '), depth + 1);
          if (reason) return reason;
          break;
        }
      }
      continue;
    }
    if (WINDOWS_SHELLS.has(program)) {
      for (let index = 0; index < args.length; index += 1) {
        if (/^\/[ck]$/i.test(args[index]) || /^-[ck]$/i.test(args[index])) {
          const reason = inspectCommandText(args.slice(index + 1).join(' '), depth + 1);
          if (reason) return reason;
          break;
        }
      }
      continue;
    }
    if (POWERSHELLS.has(program)) {
      for (let index = 0; index < args.length; index += 1) {
        const lower = args[index].toLowerCase();
        if (['-e', '-ec', '-enc', '-encodedcommand'].includes(lower)) return '禁止 PowerShell 编码命令';
        if (['-c', '-command', '--command', '-commandwithargs'].includes(lower) && index + 1 < args.length) {
          const reason = inspectCommandText(args.slice(index + 1).join(' '), depth + 1);
          if (reason) return reason;
          break;
        }
      }
    }
  }
  return '';
}

export function findUnsafeShellCommand(command, { allowMultiline = false } = {}) {
  const text = String(command || '');
  if (!allowMultiline && /[\n\r\u2028\u2029]/.test(text)) return '命令必须为单行';
  if (text.includes('`') || text.includes('$(')) return '不允许使用命令替换';
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(text)) return '命令包含不允许的破坏性操作';
  }
  return inspectCommandText(text, 0);
}

export function assertSafeVerifyCommand(command) {
  const value = String(command || '').trim();
  if (!value || value.length > MAX_COMMAND_LEN || COMMAND_CONTROL_RE.test(value)) {
    throw createProtocolError('INVALID_ARGUMENTS', `验证命令须为 1–${MAX_COMMAND_LEN} 字符的单行命令`);
  }
  const unsafe = findUnsafeShellCommand(value, { allowMultiline: false });
  if (unsafe) {
    throw createProtocolError('VERIFY_COMMAND_FORBIDDEN', `验证命令包含不允许的破坏性操作：${unsafe}`, 400);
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
