import path from 'node:path';
import { runCommandCapture } from '../command-launch.js';
import { createProtocolError } from '../protocol.js';
import { listRemoteWorkspaces } from '../remote-workspaces.js';

const MAX_READ_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function cleanRemotePath(value, { required = false, base = '' } = {}) {
  let text = String(value ?? '').trim();
  if (!text) {
    if (required) throw createProtocolError('INVALID_ARGUMENTS', '缺少远端路径参数', 400);
    text = base || '/';
  }
  if (text.length > 4096 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw createProtocolError('INVALID_ARGUMENTS', '远端路径包含非法字符', 400);
  }
  if (!text.startsWith('/')) throw createProtocolError('INVALID_ARGUMENTS', '远端路径必须是绝对路径（以 / 开头）', 400);
  return path.posix.normalize(text);
}

async function workspaceFor(configDir, id) {
  const file = path.join(configDir, 'remote-workspaces.json');
  const data = await listRemoteWorkspaces(file).catch(() => ({ workspaces: [] }));
  const workspace = (data.workspaces || []).find((item) => item.id === id);
  if (!workspace) throw createProtocolError('REMOTE_WORKSPACE_NOT_FOUND', `远程工作区不存在：${id || '(空)'}`, 404);
  if (workspace.remote?.kind !== 'ssh') {
    throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', '远程文件管理当前需要 SSH 工作区', 400);
  }
  return workspace;
}

function sshInvocation(remote, env) {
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

async function runRemote(remote, script, { env, input, timeout = 20000 } = {}) {
  const { command, args } = sshInvocation(remote, env);
  try {
    const result = await runCommandCapture(command, [...args, script], {
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
      input,
    });
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    const code = typeof error?.code === 'number' ? error.code : null;
    return {
      ok: false, code, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || ''),
      message: error?.message || String(error),
      tooLarge: /output|maxBuffer|ENOBUFS/i.test(String(error?.message || '')),
    };
  }
}

function remoteError(result, label) {
  const detail = String(result.stderr || result.message || '').trim().slice(0, 600);
  if (result.tooLarge) return createProtocolError('REMOTE_OUTPUT_TOO_LARGE', `${label}输出超过上限，结果已截断`, 413);
  return createProtocolError('REMOTE_COMMAND_FAILED', `${label}失败：${detail || 'SSH 未成功返回'}`, 502);
}

function parseEntries(stdout) {
  return String(stdout || '').split('\0').filter(Boolean).map((entry) => entry.replace(/^\.\//, '')).filter(Boolean);
}

export const routes = [
  {
    method: 'GET', path: '/api/remote-files/list',
    handler: async ({ query, configDir, env }) => {
      const workspace = await workspaceFor(configDir, query.get('workspaceId') || '');
      const base = cleanRemotePath(query.get('path'), { base: workspace.remote.cwd || '/' });
      const cwdPart = `cd -- ${shellQuote(base)} 2>/dev/null || exit 3; `;
      const dirs = await runRemote(workspace.remote, `${cwdPart}find . -maxdepth 1 -mindepth 1 -type d -print0`, { env });
      if (!dirs.ok) throw remoteError(dirs, '列出远端目录');
      const files = await runRemote(workspace.remote, `${cwdPart}find . -maxdepth 1 -mindepth 1 ! -type d -print0`, { env });
      if (!files.ok) throw remoteError(files, '列出远端文件');
      const dirEntries = parseEntries(dirs.stdout).slice(0, 500).map((name) => ({ name, type: 'directory', path: path.posix.join(base, name) }));
      const fileEntries = parseEntries(files.stdout).slice(0, 1000).map((name) => ({ name, type: 'file', path: path.posix.join(base, name) }));
      return { ok: true, workspaceId: workspace.id, path: base, entries: [...dirEntries, ...fileEntries], truncated: dirEntries.length >= 500 || fileEntries.length >= 1000 };
    },
  },
  {
    method: 'GET', path: '/api/remote-files/read',
    handler: async ({ query, configDir, env }) => {
      const workspace = await workspaceFor(configDir, query.get('workspaceId') || '');
      const file = cleanRemotePath(query.get('file'), { required: true });
      const result = await runRemote(workspace.remote, `head -c ${MAX_READ_BYTES + 1} -- ${shellQuote(file)}`, { env });
      if (!result.ok) throw remoteError(result, '读取远端文件');
      const buffer = Buffer.from(result.stdout, 'utf8');
      const binary = buffer.includes(0);
      const truncated = buffer.length > MAX_READ_BYTES;
      return {
        ok: true, workspaceId: workspace.id, file, binary,
        truncated, content: binary ? '' : buffer.subarray(0, MAX_READ_BYTES).toString('utf8'),
      };
    },
  },
  {
    method: 'POST', path: '/api/remote-files/write',
    handler: async ({ body, configDir, env }) => {
      const workspace = await workspaceFor(configDir, body?.workspaceId || '');
      const file = cleanRemotePath(body?.file, { required: true });
      if (typeof body?.content !== 'string') throw createProtocolError('INVALID_ARGUMENTS', '缺少文件内容', 400);
      if (Buffer.byteLength(body.content, 'utf8') > MAX_WRITE_BYTES) throw createProtocolError('INVALID_ARGUMENTS', '远端写入超过 2 MB 上限', 413);
      if (body.content.includes('\0')) throw createProtocolError('INVALID_ARGUMENTS', '远端文本写入不接受二进制内容', 400);
      const dir = path.posix.dirname(file);
      const script = `umask 077; mkdir -p -- ${shellQuote(dir)} && tmp=${shellQuote(dir)}/.agentsplit-$$.tmp && cat > "$tmp" && mv -f -- "$tmp" -- ${shellQuote(file)}`;
      const result = await runRemote(workspace.remote, script, { env, input: body.content });
      if (!result.ok) throw remoteError(result, '写入远端文件');
      return { ok: true, workspaceId: workspace.id, file, bytes: Buffer.byteLength(body.content, 'utf8') };
    },
  },
  {
    method: 'GET', path: '/api/remote-files/search',
    handler: async ({ query, configDir, env }) => {
      const workspace = await workspaceFor(configDir, query.get('workspaceId') || '');
      const base = cleanRemotePath(query.get('path'), { base: workspace.remote.cwd || '/' });
      const q = String(query.get('q') || '').trim();
      if (!q || q.length > 200 || /[\u0000-\u001f\u007f]/.test(q)) throw createProtocolError('INVALID_ARGUMENTS', '搜索关键词不合法', 400);
      const script = `cd -- ${shellQuote(base)} 2>/dev/null || exit 3; grep -RInF --binary-files=without-match --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=build --exclude-dir=release -- ${shellQuote(q)} . 2>/dev/null | head -n 120`;
      const result = await runRemote(workspace.remote, script, { env, timeout: 25000 });
      if (!result.ok && result.code !== 1) throw remoteError(result, '搜索远端文件');
      const results = [];
      for (const line of String(result.stdout || '').split(/\r?\n/).slice(0, 120)) {
        const match = /^(.*?):(\d+):(.*)$/.exec(line);
        if (!match) continue;
        results.push({ file: match[1].replace(/^\.\//, ''), line: Number(match[2]), text: match[3].slice(0, 400) });
      }
      return { ok: true, workspaceId: workspace.id, path: base, query: q, results };
    },
  },
];

export function start() {
  return () => {};
}
