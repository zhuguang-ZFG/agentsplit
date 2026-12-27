import path from 'node:path';
import { assertCommandAllowed } from './capabilities/command-policy.js';
import { createProtocolError } from './protocol.js';
import { remoteRunInvocation, shellQuote } from './remote-ssh.js';

export const MAX_COMMAND_CHARS = 20000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_SYNC_TIMEOUT_MS = 600000;
export const MAX_BACKGROUND_TIMEOUT_MS = 3600000;
export const DEFAULT_TIMEOUT_MS = 120000;
export const DEFAULT_QUEUE_TIMEOUT_MS = 30000;
export const MAX_QUEUE_TIMEOUT_MS = 600000;

export function cleanCommand(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw createProtocolError('INVALID_ARGUMENTS', 'command 必须是非空字符串', 400);
  }
  if (value.length > MAX_COMMAND_CHARS) {
    throw createProtocolError('INVALID_ARGUMENTS', `command 过长（最多 ${MAX_COMMAND_CHARS} 字符）`, 400);
  }
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) {
    throw createProtocolError('INVALID_ARGUMENTS', 'command 包含非法控制字符（仅允许换行与制表符）', 400);
  }
  return value;
}

export function cleanCwd(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw createProtocolError('INVALID_ARGUMENTS', 'cwd 必须是字符串', 400);
  const text = value.trim();
  if (!text || text.length > 4096 || /[\x00-\x1f\x7f]/.test(text) || !text.startsWith('/') || text.includes('\\')) {
    throw createProtocolError('INVALID_ARGUMENTS', 'cwd 必须是绝对 POSIX 路径（以 / 开头，且不能包含反斜杠）', 400);
  }
  return path.posix.normalize(text);
}

export function cleanTimeout(value, { max = MAX_SYNC_TIMEOUT_MS, fallback = DEFAULT_TIMEOUT_MS } = {}) {
  if (value === undefined || value === null) return fallback;
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > max) {
    throw createProtocolError('INVALID_ARGUMENTS', `timeoutMs 必须是 ${MIN_TIMEOUT_MS}–${max} 的整数`, 400);
  }
  return timeoutMs;
}

export function cleanQueueTimeout(value, { fallback = DEFAULT_QUEUE_TIMEOUT_MS } = {}) {
  if (value === undefined || value === null) return fallback;
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_QUEUE_TIMEOUT_MS) {
    throw createProtocolError('INVALID_ARGUMENTS', `queueTimeoutMs 必须是 0–${MAX_QUEUE_TIMEOUT_MS} 的整数`, 400);
  }
  return timeoutMs;
}

/** Run the command in a login shell so remote PATH/profile setup is available. */
export function buildRemoteExecScript(command, cwd = '') {
  const quoted = shellQuote(command);
  const runner = `if command -v bash >/dev/null 2>&1; then exec bash -lc ${quoted}; else exec sh -lc ${quoted}; fi`;
  return cwd ? `cd -- ${shellQuote(cwd)} && ${runner}` : runner;
}

const POSIX_DOCKER_SHELL_RE = /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|ash|dash|ksh)(?:\s.*)?$/;

/** Validate that a workspace can run POSIX shell scripts non-interactively. */
export function assertRemoteExecutable(workspace) {
  const remote = workspace?.remote;
  if (!remote || (remote.kind !== 'ssh' && remote.kind !== 'docker')) {
    throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', '不支持远程执行的工作区类型', 400);
  }
  if (remote.kind === 'docker') {
    const shell = String(remote.shell || '').trim();
    if (shell && !POSIX_DOCKER_SHELL_RE.test(shell)) {
      throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', '远程操作仅支持 POSIX shell 的 Docker 工作区', 400);
    }
  }
  return workspace;
}

export function describeRemoteWorkspace(workspace) {
  const remote = workspace.remote || {};
  if (remote.kind === 'docker') {
    return {
      id: workspace.id,
      name: workspace.name,
      ...(workspace.role ? { role: workspace.role } : {}),
      kind: 'docker',
      container: remote.container,
      ...(remote.user ? { user: remote.user } : {}),
      ...(workspace.maxConcurrent ? { maxConcurrent: workspace.maxConcurrent } : {}),
      ...(remote.workdir ? { cwd: remote.workdir } : {}),
    };
  }
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.role ? { role: workspace.role } : {}),
    kind: 'ssh',
    host: remote.host,
    ...(remote.user ? { user: remote.user } : {}),
    ...(remote.port ? { port: remote.port } : {}),
    ...(workspace.maxConcurrent ? { maxConcurrent: workspace.maxConcurrent } : {}),
    ...(remote.cwd ? { cwd: remote.cwd } : {}),
  };
}

/** Prepare a validated command invocation for an SSH or Linux Docker workspace. */
export function prepareRemoteExecution(workspace, { command, cwd, env }) {
  assertRemoteExecutable(workspace);
  assertCommandAllowed(command, { allowDangerous: env?.AGENTSPLIT_ALLOW_DANGEROUS_COMMANDS === '1' });
  const remote = workspace.remote;
  if (remote.kind === 'docker') {
    const effectiveCwd = cwd || remote.workdir || '';
    const script = buildRemoteExecScript(command, '');
    const target = effectiveCwd ? { ...remote, workdir: effectiveCwd } : remote;
    return { cwd: effectiveCwd, script, invocation: remoteRunInvocation(target, script, env) };
  }
  const effectiveCwd = cwd || remote.cwd || '';
  const script = buildRemoteExecScript(command, effectiveCwd);
  return { cwd: effectiveCwd, script, invocation: remoteRunInvocation(remote, script, env) };
}
