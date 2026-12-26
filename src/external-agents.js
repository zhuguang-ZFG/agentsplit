import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findExecutable } from './catalog.js';
import { resolveAgentConfigDir } from './agent-mcp-config.js';

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_CHARS = 8000;
export const WORKBUDDY_PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'plan', 'dontAsk', 'auto'];
export const ZCODE_MODES = ['build', 'edit', 'plan', 'yolo', 'guarded'];
const WORKBUDDY_AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function workBuddyConfigDir(env) {
  return String(env?.WORKBUDDY_CONFIG_DIR || '').trim() || path.join(homeDir(env), '.workbuddy-ai');
}

function readAgentName(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8').slice(0, 4096);
    const front = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text);
    const match = front && /^name:\s*(.+)$/m.exec(front[1]);
    return (match ? match[1].trim().replace(/^['"]|['"]$/g, '') : fallback).slice(0, 100);
  } catch {
    return fallback;
  }
}

/** Discover local WorkBuddy expert bundles (agents/*.md) from its marketplace plugins. */
export function listWorkBuddyExperts({ env = process.env } = {}) {
  const base = workBuddyConfigDir(env);
  const roots = [
    path.join(base, 'plugins', 'marketplaces', 'experts', 'plugins'),
    path.join(base, 'plugins', 'marketplaces', 'my-experts', 'plugins'),
  ];
  const experts = [];
  const seen = new Set();
  for (const root of roots) {
    let bundles = [];
    try {
      bundles = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const bundle of bundles) {
      const pluginDir = path.join(root, bundle.name);
      const agentsDir = path.join(pluginDir, 'agents');
      let files = [];
      try {
        files = fs.readdirSync(agentsDir).filter((name) => name.endsWith('.md'));
      } catch {
        continue;
      }
      for (const file of files.sort()) {
        const id = readAgentName(path.join(agentsDir, file), path.basename(file, '.md'));
        // Only advertise ids accepted by --agent validation so every listed
        // expert is actually runnable.
        if (!WORKBUDDY_AGENT_NAME_RE.test(id)) continue;
        const key = id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        experts.push({ id, bundle: bundle.name, pluginDir });
      }
    }
  }
  return experts.sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveWorkBuddyExpert(name, { env = process.env } = {}) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return null;
  return listWorkBuddyExperts({ env }).find((item) => item.id.toLowerCase() === wanted) || null;
}

function homeDir(env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function nodeInvocation({ execPath = process.execPath, isElectron = Boolean(process.versions.electron) } = {}) {
  const env = {};
  if (isElectron) env.ELECTRON_RUN_AS_NODE = '1';
  return { command: execPath, args: [], env };
}

function copyIfChanged(source, target) {
  try {
    const sourceStat = fs.statSync(source);
    const targetStat = fs.existsSync(target) ? fs.statSync(target) : null;
    if (targetStat && targetStat.size === sourceStat.size && targetStat.mtimeMs >= sourceStat.mtimeMs) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  } catch {
    // Best-effort runtime materialization; caller checks the target exists.
  }
}

/** Resolve an npm-style .cmd shim to the JS entry it wraps, so we can run it with node. */
function resolveShimTarget(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const match = /%~?dp0%?\\([^"\r\n]+\.(?:js|cjs|mjs))/i.exec(text);
    if (!match) return null;
    const target = path.resolve(path.dirname(file), match[1]);
    return isFile(target) ? target : null;
  } catch {
    return null;
  }
}

function isNodeScript(file) {
  if (/\.(?:js|cjs|mjs)$/i.test(file)) return true;
  try {
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(64);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    return /^#!.*\bnode\b/.test(buffer.subarray(0, bytes).toString('utf8').split('\n')[0]);
  } catch {
    return false;
  }
}

function invocationFor(file, node, platform) {
  if (!isFile(file)) return null;
  if (isNodeScript(file)) return { command: node.command, args: [file], env: node.env };
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
    const target = resolveShimTarget(file);
    return target ? { command: node.command, args: [target], env: node.env } : null;
  }
  return { command: file, args: [], env: {} };
}

function workBuddyCandidates({ env, platform }) {
  const candidates = [];
  const override = String(env.AGENTSPLIT_WORKBUDDY_CLI || '').trim();
  if (override) candidates.push(override);
  for (const name of ['codebuddy', 'cbc']) {
    const found = findExecutable(name, { env, platform });
    if (found) candidates.push(found);
  }
  if (platform === 'win32') {
    const roots = [...new Set([env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean))];
    for (const root of roots) {
      const versionsDir = path.join(root, 'WorkBuddyAI', 'versions');
      let versions = [];
      try {
        versions = fs.readdirSync(versionsDir);
      } catch {
        // WorkBuddy AI is not installed in this root.
      }
      versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        candidates.push(path.join(versionsDir, version, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
      }
      candidates.push(path.join(root, 'WorkBuddyAI', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
    }
  }
  return candidates;
}

function resolveWorkBuddy({ env, platform, execPath, isElectron }) {
  const node = nodeInvocation({ execPath, isElectron });
  const extraEnv = { CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1', CODEBUDDY_HOST: 'workbuddy-desktop' };
  const dataDir = workBuddyConfigDir(env);
  if (!String(env?.WORKBUDDY_CONFIG_DIR || '').trim() && fs.existsSync(dataDir)) extraEnv.WORKBUDDY_CONFIG_DIR = dataDir;
  for (const candidate of workBuddyCandidates({ env, platform })) {
    const invocation = invocationFor(candidate, node, platform);
    if (!invocation) continue;
    return {
      name: 'workbuddy',
      displayName: 'WorkBuddy AI (CodeBuddy CLI)',
      command: invocation.command,
      args: invocation.args,
      env: { ...invocation.env, ...extraEnv },
      source: candidate,
    };
  }
  throw Object.assign(new Error('未找到 WorkBuddy AI 的 CodeBuddy CLI'), {
    code: 'EXTERNAL_AGENT_UNAVAILABLE',
    hint: '请安装 WorkBuddy AI，或设置 AGENTSPLIT_WORKBUDDY_CLI 指向 codebuddy 入口（.../cli/bin/codebuddy）。',
  });
}

function zCodeCandidates({ env, platform }) {
  const candidates = [];
  const override = String(env.AGENTSPLIT_ZCODE_CLI || '').trim();
  if (override) candidates.push(override);
  const fromPath = findExecutable('zcode', { env, platform });
  if (fromPath) candidates.push(fromPath);
  return candidates;
}

function materializeZCodeRuntime({ env, platform, configDir }) {
  if (platform !== 'win32') return null;
  const root = path.join(env.ProgramFiles || env.ProgramW6432 || 'C:\\Program Files', 'ZCode', 'resources');
  const script = path.join(root, 'glm', 'zcode.cjs');
  if (!isFile(script)) return null;
  const runtimeDir = path.join(resolveAgentConfigDir({ env, configDir }), 'agent-runtimes', 'zcode');
  const targetScript = path.join(runtimeDir, 'zcode.cjs');
  copyIfChanged(script, targetScript);
  const provider = path.join(root, 'config', 'provider', 'zcode-builtin.json');
  if (isFile(provider)) copyIfChanged(provider, path.join(runtimeDir, 'provider', 'zcode-builtin.json'));
  return isFile(targetScript) ? { script: targetScript, source: script } : null;
}

function resolveZCode({ env, platform, configDir, execPath, isElectron }) {
  const node = nodeInvocation({ execPath, isElectron });
  for (const candidate of zCodeCandidates({ env, platform })) {
    const invocation = invocationFor(candidate, node, platform);
    if (invocation) {
      return {
        name: 'zcode',
        displayName: 'ZCode CLI',
        command: invocation.command,
        args: invocation.args,
        env: invocation.env,
        source: candidate,
      };
    }
  }
  const runtime = materializeZCodeRuntime({ env, platform, configDir });
  if (runtime) {
    return {
      name: 'zcode',
      displayName: 'ZCode CLI',
      command: node.command,
      args: [runtime.script],
      env: node.env,
      source: runtime.source,
    };
  }
  throw Object.assign(new Error('未找到 ZCode CLI（zcode.cjs 或 zcode 命令）'), {
    code: 'EXTERNAL_AGENT_UNAVAILABLE',
    hint: '请安装 ZCode 桌面版，或设置 AGENTSPLIT_ZCODE_CLI 指向 zcode.cjs / zcode 可执行文件。',
  });
}

/** Locate a callable WorkBuddy AI (CodeBuddy) or ZCode CLI without spawning it. */
export function resolveExternalAgent(name, { env = process.env, platform = process.platform, configDir, execPath, isElectron } = {}) {
  if (name === 'workbuddy') return resolveWorkBuddy({ env, platform, execPath, isElectron });
  if (name === 'zcode') return resolveZCode({ env, platform, configDir, execPath, isElectron });
  throw Object.assign(new Error(`未知外部 Agent：${name}`), { code: 'UNKNOWN_AGENT' });
}

export function describeExternalAgents(options = {}) {
  const result = {};
  for (const name of ['workbuddy', 'zcode']) {
    try {
      const resolved = resolveExternalAgent(name, options);
      result[name] = { available: true, displayName: resolved.displayName, source: resolved.source };
    } catch (error) {
      result[name] = { available: false, error: error?.message || String(error), hint: error?.hint };
    }
  }
  return result;
}

function clampInt(value, min, max, fallback) {
  if (!Number.isInteger(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function killProcessTree(child, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (!child) return null;
  const pid = Number(child.pid);
  if (platform === 'win32') {
    if (Number.isInteger(pid) && pid > 0) {
      try {
        const killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer?.on?.('error', () => {});
        killer?.unref?.();
      } catch {
        // Fall back to killing the direct child below.
      }
    }
    try {
      child.kill();
    } catch {
      // Process may already be gone.
    }
    return;
  }
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process may already be gone.
      }
    }
    const hard = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Process group already gone.
      }
    }, 1500);
    hard.unref?.();
    // Once the whole process group is gone the PID may be recycled; do not
    // keep a pending SIGKILL that could hit an unrelated recycled group.
    return () => {
      if (!processGroupAlive(pid)) clearTimeout(hard);
    };
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Process may already be gone.
  }
}

function collectProcess(command, args, { cwd, env, timeoutMs, spawnImpl = spawn, signal, platform = process.platform, onOutput = null }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX: own process group so a timeout can reap descendants too.
        detached: platform !== 'win32',
      });
    } catch (error) {
      resolve({ exitCode: -1, stdout: '', stderr: '', timedOut: false, cancelled: false, spawnError: error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;
    let cancelKill = null;
    const append = (current, chunk) => (current.length >= MAX_OUTPUT_BYTES ? current : `${current}${chunk}`.slice(-MAX_OUTPUT_BYTES));
    // Stream every raw chunk exactly once to the optional live consumer. A
    // consumer error must never break or duplicate the CLI run.
    const forward = (stream, chunk) => {
      if (!onOutput || settled) return;
      try {
        onOutput(chunk, stream);
      } catch {
        // Progress consumers are best-effort.
      }
    };
    const finish = (exitCode, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener?.('abort', onAbort);
      try {
        cancelKill?.();
      } catch {
        // Best-effort timer cleanup.
      }
      resolve({ exitCode, stdout, stderr, timedOut, cancelled, spawnError });
    };
    const terminate = () => {
      cancelKill = killProcessTree(child, { platform, spawnImpl });
      try {
        child.stdout?.destroy?.();
      } catch {
        // Stream already closed.
      }
      try {
        child.stderr?.destroy?.();
      } catch {
        // Stream already closed.
      }
      // Guarantee settlement even if a descendant keeps inherited pipes open
      // or the child ignores SIGTERM (POSIX).
      if (!graceTimer) {
        graceTimer = setTimeout(() => finish(-1), 1000);
        graceTimer.unref?.();
      }
    };
    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      terminate();
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      forward('stdout', chunk);
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      forward('stderr', chunk);
      stderr = append(stderr, chunk);
    });
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    child.on('error', (error) => finish(-1, error));
    child.on('close', (code) => finish(Number.isInteger(code) ? code : -1));
  });
}

function hintForFailure(name, text, timedOut) {
  if (timedOut) return '调用超时；可增大 timeoutMs 或让任务在后台运行后轮询。';
  if (name === 'workbuddy' && /Authentication required|Please use \/login/i.test(text)) {
    return 'WorkBuddy（CodeBuddy CLI）尚未登录：在终端运行 codebuddy 并完成 /login，或设置 CODEBUDDY_AUTH_TOKEN / CODEBUDDY_API_KEY 后重试。';
  }
  if (name === 'zcode' && /Select a model before sending/i.test(text)) {
    return 'ZCode CLI 尚未选择模型：运行 zcode 进入 TUI，用 /model 选择模型后重试。';
  }
  if (name === 'zcode' && /Built-in Provider Config/i.test(text)) {
    return 'ZCode CLI 缺少内置 Provider 配置；确认 ZCode 安装完整，或设置 AGENTSPLIT_ZCODE_CLI 指向可用的 zcode.cjs。';
  }
  return '';
}

/**
 * Run WorkBuddy AI (CodeBuddy CLI) or ZCode headless with one prompt and
 * return its output. Authentication and model selection remain the user's
 * CLI configuration; failures include an actionable hint.
 *
 * `onOutput(chunk, stream)` is an optional live tap on the real CLI
 * stdout/stderr, invoked once per chunk while the process runs. It never
 * changes the buffered result below.
 */
export async function runExternalAgent(
  name,
  input = {},
  {
    env = process.env,
    platform = process.platform,
    configDir,
    execPath,
    isElectron,
    mcpConfigFile,
    spawnImpl = spawn,
    signal,
    onOutput = null,
  } = {},
) {
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  if (!prompt.trim() || prompt.length > MAX_PROMPT_CHARS || /\0/.test(prompt)) {
    throw Object.assign(new Error(`prompt 须为 1–${MAX_PROMPT_CHARS} 字符且不含 NUL`), { code: 'INVALID_ARGUMENTS' });
  }
  const cwd = path.resolve(typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd : process.cwd());
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error(`cwd 不是有效目录：${cwd}`), { code: 'INVALID_ARGUMENTS' });
  }
  const timeoutMs = clampInt(input.timeoutMs, 1000, 600000, 180000);
  const agent = resolveExternalAgent(name, { env, platform, configDir, execPath, isElectron });
  if (signal?.aborted) {
    return {
      agent: name, ok: false, exitCode: -1, timedOut: false, cancelled: true,
      durationMs: 0, output: '', stderr: '', error: '请求已取消',
    };
  }
  const args = [];
  if (name === 'workbuddy') {
    if (mcpConfigFile && isFile(mcpConfigFile)) args.push('--mcp-config', mcpConfigFile);
    let agentName = typeof input.agent === 'string' ? input.agent.trim() : '';
    let pluginDir = typeof input.pluginDir === 'string' ? input.pluginDir.trim() : '';
    if (input.expert !== undefined) {
      const expertName = typeof input.expert === 'string' ? input.expert.trim() : '';
      const found = resolveWorkBuddyExpert(expertName, { env });
      if (!found) {
        const available = listWorkBuddyExperts({ env }).map((item) => item.id);
        throw Object.assign(new Error(`未找到 WorkBuddy 专家：${expertName || '(空)'}`), {
          code: 'EXPERT_NOT_FOUND',
          status: 400,
          hint: available.length ? `可用专家：${available.join(', ')}` : '未找到本地 WorkBuddy 专家插件',
        });
      }
      agentName = found.id;
      pluginDir = found.pluginDir;
    }
    if (agentName && !WORKBUDDY_AGENT_NAME_RE.test(agentName)) {
      throw Object.assign(new Error('agent 名称不合法'), { code: 'INVALID_ARGUMENTS' });
    }
    if (pluginDir) {
      const resolvedDir = path.resolve(pluginDir);
      if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
        throw Object.assign(new Error(`pluginDir 不是有效目录：${pluginDir}`), { code: 'INVALID_ARGUMENTS' });
      }
      pluginDir = resolvedDir;
    }
    if (agentName) args.push('--agent', agentName);
    if (pluginDir) args.push('--plugin-dir', pluginDir);
    args.push('-p', prompt, '--output-format', 'json');
    if (input.permissionMode !== undefined) {
      if (!WORKBUDDY_PERMISSION_MODES.includes(input.permissionMode)) {
        throw Object.assign(new Error(`permissionMode 须为 ${WORKBUDDY_PERMISSION_MODES.join(' / ')}`), { code: 'INVALID_ARGUMENTS' });
      }
      args.push('--permission-mode', input.permissionMode);
    }
    if (typeof input.model === 'string' && input.model.trim()) args.push('--model', input.model.trim().slice(0, 100));
    if (typeof input.resume === 'string' && input.resume.trim()) args.push('--resume', input.resume.trim().slice(0, 100));
  } else {
    args.push('-p', prompt, '--json', '--cwd', cwd);
    if (input.mode !== undefined) {
      if (!ZCODE_MODES.includes(input.mode)) {
        throw Object.assign(new Error(`mode 须为 ${ZCODE_MODES.join(' / ')}`), { code: 'INVALID_ARGUMENTS' });
      }
      args.push('--mode', input.mode);
    }
    if (typeof input.resume === 'string' && input.resume.trim()) args.push('--resume', input.resume.trim().slice(0, 100));
  }
  const started = Date.now();
  const result = await collectProcess(agent.command, [...agent.args, ...args], {
    cwd,
    env: { ...env, ...agent.env },
    timeoutMs,
    spawnImpl,
    signal,
    platform,
    onOutput: typeof onOutput === 'function' ? onOutput : null,
  });
  const text = result.stdout.trim();
  let output = text;
  if (text) {
    try {
      output = JSON.parse(text);
    } catch {
      // Keep plain text output when the CLI did not emit JSON.
    }
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  const failureHint = hintForFailure(name, combined, result.timedOut);
  // Some CLIs (CodeBuddy) print login errors on stderr yet exit 0.
  const ok = !result.timedOut && !result.cancelled && !result.spawnError && result.exitCode === 0 && !failureHint;
  return {
    agent: name,
    ok,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    ...(result.cancelled ? { cancelled: true } : {}),
    durationMs: Date.now() - started,
    output,
    stderr: result.stderr.trim().slice(-4000),
    ...(result.cancelled ? { error: '请求已取消' } : {}),
    ...(result.spawnError ? { error: result.spawnError.message || String(result.spawnError) } : {}),
    ...(ok || !failureHint ? {} : { hint: failureHint }),
  };
}
