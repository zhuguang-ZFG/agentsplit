import path from 'node:path';
import { createProtocolError } from '../protocol.js';
import { listRemoteWorkspaces } from '../remote-workspaces.js';
import { MAX_REMOTE_OUTPUT_BYTES, runRemote, shellQuote } from '../remote-ssh.js';

const MAX_COMMAND_CHARS = 20000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;
const DEFAULT_TIMEOUT_MS = 120000;

function matchesSelector(workspace, { workspaceId, role, name }) {
  if (workspaceId && workspace.id !== workspaceId) return false;
  if (name && String(workspace.name || '').trim().toLowerCase() !== name.toLowerCase()) return false;
  if (role && String(workspace.role || '').trim().toLowerCase() !== role.toLowerCase()) return false;
  return true;
}

function describeCandidates(workspaces) {
  return workspaces
    .map((ws) => `${ws.name}${ws.role ? ` [role=${ws.role}]` : ''} (${ws.id})`)
    .join('; ');
}

/** Resolve one saved workspace from workspaceId/role/name selectors. */
export function selectRemoteWorkspace(workspaces, selector = {}) {
  const list = Array.isArray(workspaces) ? workspaces : [];
  const workspaceId = typeof selector.workspaceId === 'string' ? selector.workspaceId.trim() : '';
  const role = typeof selector.role === 'string' ? selector.role.trim() : '';
  const name = typeof selector.name === 'string' ? selector.name.trim() : '';
  if (!workspaceId && !role && !name) {
    throw createProtocolError('INVALID_ARGUMENTS', '必须提供 workspaceId、role 或 name 之一来指定远程工作区', 400);
  }
  if (workspaceId.length > 200 || role.length > 40 || name.length > 80) {
    throw createProtocolError('INVALID_ARGUMENTS', '远程工作区选择参数过长', 400);
  }
  const matches = list.filter((ws) => matchesSelector(ws, { workspaceId, role, name }));
  if (!matches.length) {
    throw createProtocolError(
      'REMOTE_WORKSPACE_NOT_FOUND',
      `未找到匹配的远程工作区；请先调用 remote_workspaces(action="list")。现有节点：${describeCandidates(list) || '无'}`,
      404,
    );
  }
  if (matches.length > 1) {
    throw createProtocolError(
      'AMBIGUOUS_REMOTE_WORKSPACE',
      `匹配到多个远程工作区，请用 workspaceId 指定：${describeCandidates(matches)}`,
      409,
    );
  }
  return matches[0];
}

function cleanCommand(value) {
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

function cleanCwd(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw createProtocolError('INVALID_ARGUMENTS', 'cwd 必须是字符串', 400);
  const text = value.trim();
  if (!text || text.length > 4096 || /[\x00-\x1f\x7f]/.test(text) || !text.startsWith('/')) {
    throw createProtocolError('INVALID_ARGUMENTS', 'cwd 必须是绝对 POSIX 路径（以 / 开头）', 400);
  }
  return path.posix.normalize(text);
}

function cleanTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw createProtocolError('INVALID_ARGUMENTS', `timeoutMs 必须是 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 的整数`, 400);
  }
  return timeoutMs;
}

/** Run the command in a login shell so remote PATH/profile setup is available. */
export function buildRemoteExecScript(command, cwd = '') {
  const quoted = shellQuote(command);
  const runner = `if command -v bash >/dev/null 2>&1; then exec bash -lc ${quoted}; else exec sh -lc ${quoted}; fi`;
  return cwd ? `cd -- ${shellQuote(cwd)} && ${runner}` : runner;
}

function summarizeWorkspace(ws) {
  return {
    id: ws.id,
    name: ws.name,
    ...(ws.role ? { role: ws.role } : {}),
    host: ws.remote.host,
    ...(ws.remote.user ? { user: ws.remote.user } : {}),
    ...(ws.remote.port ? { port: ws.remote.port } : {}),
    ...(ws.remote.cwd ? { cwd: ws.remote.cwd } : {}),
  };
}

export const routes = [
  {
    method: 'POST', path: '/api/remote-exec',
    handler: async ({ body, configDir, env }) => {
      if (typeof configDir !== 'string' || !configDir.trim()) {
        throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录，无法读取远程工作区', 503);
      }
      const command = cleanCommand(body?.command);
      const requestedCwd = cleanCwd(body?.cwd);
      const timeoutMs = cleanTimeout(body?.timeoutMs);
      const data = await listRemoteWorkspaces(path.join(configDir, 'remote-workspaces.json'));
      const workspace = selectRemoteWorkspace(data.workspaces, body || {});
      if (workspace.remote?.kind !== 'ssh') {
        throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', 'remote_exec 当前仅支持 SSH 工作区', 400);
      }
      const cwd = requestedCwd || workspace.remote.cwd || '';
      const started = Date.now();
      const result = await runRemote(workspace.remote, buildRemoteExecScript(command, cwd), {
        env, timeout: timeoutMs, maxBuffer: MAX_REMOTE_OUTPUT_BYTES,
      });
      const base = {
        ok: Boolean(result.ok),
        workspace: summarizeWorkspace(workspace),
        command,
        cwd: cwd || null,
        exitCode: result.ok ? 0 : result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: Boolean(result.timedOut),
        truncated: Boolean(result.tooLarge),
        durationMs: Date.now() - started,
      };
      if (result.timedOut) {
        return { ...base, ok: false, exitCode: null, error: `远程命令超过 ${timeoutMs} ms 已终止` };
      }
      if (result.tooLarge) {
        return { ...base, ok: false, exitCode: null, error: `远程命令输出超过 ${MAX_REMOTE_OUTPUT_BYTES} 字节上限，已终止` };
      }
      if (!result.ok && result.code === null) {
        return { ...base, ok: false, exitCode: null, error: result.message };
      }
      return base;
    },
  },
];

export function start() {
  return () => {};
}
