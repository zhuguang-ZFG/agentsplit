import crypto from 'node:crypto';
import path from 'node:path';
import { runCommandCapture } from '../command-launch.js';
import { createProtocolError } from '../protocol.js';
import { listRemoteWorkspaces } from '../remote-workspaces.js';

const MAX_READ_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

// Exit codes of the remote containment script. ssh forwards the remote shell
// status, so these stay distinct from ssh's own 255 (connection failure) and
// let the server answer with a precise error without echoing remote output.
const REMOTE_EXIT = { root: 10, target: 11, outside: 12, type: 13, mkdir: 14, write: 15, conflict: 16 };

// Remote-side helpers. Every file operation canonicalizes the workspace root
// and the requested path on the host, proves containment, and only then runs
// on the canonical path, so a symlink inside the workspace cannot redirect a
// request outside of it. `realpath -m` (GNU) resolves symlinks even when the
// tail does not exist yet; BSD/macOS `realpath` only handles existing paths;
// `readlink -f` is the next best. The last resort peels components down to an
// existing ancestor and runs `pwd -P` there: symlinked directories resolve,
// while a symlinked or dangling final file is rejected instead of followed.
const REMOTE_CANON = `ag_canon() {
  _p=$1
  if command -v realpath >/dev/null 2>&1; then
    _c=$(realpath -m -- "$_p" 2>/dev/null) && [ -n "$_c" ] && { printf '%s\\n' "$_c"; return 0; }
    _c=$(realpath -- "$_p" 2>/dev/null) && [ -n "$_c" ] && { printf '%s\\n' "$_c"; return 0; }
  fi
  if command -v readlink >/dev/null 2>&1; then
    _c=$(readlink -f -- "$_p" 2>/dev/null) && [ -n "$_c" ] && { printf '%s\\n' "$_c"; return 0; }
  fi
  _rest=
  _hops=0
  while :; do
    if [ -e "$_p" ] || [ -L "$_p" ]; then
      _c=$(cd -- "$_p" 2>/dev/null && pwd -P)
      if [ -n "$_c" ]; then printf '%s%s\\n' "$_c" "$_rest"; return 0; fi
      _hops=$((_hops + 1))
      [ "$_hops" -le 32 ] || return 1
      _d=\${_p%/*}
      [ -n "$_d" ] || _d=/
      if [ -L "$_p" ]; then
        _t=$(readlink -- "$_p" 2>/dev/null) || return 1
        case "$_t" in
          /*) _p=$_t ;;
          *) _p=$_d/$_t ;;
        esac
        continue
      fi
      _b=\${_p##*/}
      _c=$(ag_canon "$_d") || return 1
      [ "$_c" = / ] && _c=
      printf '%s/%s%s\\n' "$_c" "$_b" "$_rest"
      return 0
    fi
    _b=\${_p##*/}
    _p=\${_p%/*}
    [ -n "$_p" ] || _p=/
    [ "$_b" = "$_p" ] && return 1
    _rest="/$_b$_rest"
  done
}
ag_inside() {
  [ "$2" = "$1" ] && return 0
  if [ "$1" = / ]; then case "$2" in /*) return 0 ;; *) return 1 ;; esac; fi
  case "$2" in "$1"/*) return 0 ;; esac
  return 1
}`;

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

/** The saved SSH workspace directory is the only root remote files may touch. */
function workspaceRoot(workspace) {
  const cwd = typeof workspace.remote?.cwd === 'string' ? workspace.remote.cwd.trim() : '';
  if (!cwd) {
    throw createProtocolError('REMOTE_WORKSPACE_ROOT_REQUIRED', '远程工作区缺少远端目录（remote.cwd），无法进行远端文件操作', 400);
  }
  return cleanRemotePath(cwd, { required: true });
}

/** Normalize a request path and prove lexically that it stays inside the root. */
function workspacePath(value, root, { required = false, allowRoot = true, label = '远端路径' } = {}) {
  const target = cleanRemotePath(value, { required, base: root });
  const relative = path.posix.relative(root, target);
  if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) {
    throw createProtocolError('REMOTE_PATH_OUTSIDE_WORKSPACE', `${label}必须位于工作区根目录内：${root}`, 403);
  }
  if (!relative && !allowRoot) {
    throw createProtocolError('REMOTE_PATH_INVALID', `${label}不能是工作区根目录`, 400);
  }
  return target;
}

/**
 * Build a remote script that canonicalizes `root` and `target`, refuses a
 * target outside the root, and then runs `body` with `$AG_T` set to the
 * validated canonical target (and `$AG_R` to the canonical root).
 */
function containedRemoteScript(root, target, { allowRoot = false, body }) {
  const lines = [
    REMOTE_CANON,
    `AG_R=${shellQuote(root)}`,
    `AG_T=${shellQuote(target)}`,
    `AG_R=$(ag_canon "$AG_R") || exit ${REMOTE_EXIT.root}`,
    `AG_T=$(ag_canon "$AG_T") || exit ${REMOTE_EXIT.target}`,
    `[ -d "$AG_R" ] || exit ${REMOTE_EXIT.root}`,
  ];
  if (!allowRoot) lines.push(`[ "$AG_T" = "$AG_R" ] && exit ${REMOTE_EXIT.type}`);
  lines.push(`ag_inside "$AG_R" "$AG_T" || exit ${REMOTE_EXIT.outside}`);
  lines.push(body);
  return lines.join('\n');
}

async function workspaceFor(configDir, id) {
  const file = path.join(configDir, 'remote-workspaces.json');
  const data = await listRemoteWorkspaces(file).catch(() => ({ workspaces: [] }));
  const workspace = (data.workspaces || []).find((item) => item.id === id);
  if (!workspace) throw createProtocolError('REMOTE_WORKSPACE_NOT_FOUND', `远程工作区不存在：${id || '(空)'}`, 404);
  if (workspace.remote?.kind !== 'ssh') {
    throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', '远程文件管理当前需要 SSH 工作区', 400);
  }
  return { workspace, root: workspaceRoot(workspace) };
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

const remoteWriteQueues = new Map();

function serializeRemoteWrite(key, task) {
  const prev = remoteWriteQueues.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => {});
  remoteWriteQueues.set(key, settled);
  return next.finally(() => {
    if (remoteWriteQueues.get(key) === settled) remoteWriteQueues.delete(key);
  });
}

function remoteError(result, label) {
  const detail = String(result.stderr || result.message || '').trim().slice(0, 600);
  if (result.tooLarge) return createProtocolError('REMOTE_OUTPUT_TOO_LARGE', `${label}输出超过上限，结果已截断`, 413);
  return createProtocolError('REMOTE_COMMAND_FAILED', `${label}失败：${detail || 'SSH 未成功返回'}`, 502);
}

function remotePathError(result, label) {
  if (result.code === REMOTE_EXIT.root) {
    return createProtocolError('REMOTE_WORKSPACE_ROOT_UNAVAILABLE', `${label}失败：远端工作区根目录不可用`, 502);
  }
  if (result.code === REMOTE_EXIT.target) {
    return createProtocolError('REMOTE_PATH_NOT_FOUND', `${label}失败：远端路径不存在`, 404);
  }
  if (result.code === REMOTE_EXIT.outside) {
    return createProtocolError('REMOTE_PATH_OUTSIDE_WORKSPACE', `${label}失败：远端路径超出工作区根目录`, 403);
  }
  if (result.code === REMOTE_EXIT.type) {
    return createProtocolError('REMOTE_PATH_INVALID', `${label}失败：远端路径类型不符合要求（需要目录或普通文件）`, 400);
  }
  if (result.code === REMOTE_EXIT.conflict) {
    return createProtocolError('REMOTE_CONTENT_CONFLICT', `${label}失败：远端文件已变化或无法校验，请重新读取后再保存`, 409);
  }
  return remoteError(result, label);
}

function parseEntries(stdout) {
  return String(stdout || '').split('\0').filter(Boolean).map((entry) => entry.replace(/^\.\//, '')).filter(Boolean);
}

function findScript(root, base, predicate) {
  return containedRemoteScript(root, base, {
    allowRoot: true,
    body: [
      `[ -e "$AG_T" ] || exit ${REMOTE_EXIT.target}`,
      `[ -d "$AG_T" ] || exit ${REMOTE_EXIT.type}`,
      `cd -- "$AG_T" || exit ${REMOTE_EXIT.type}`,
      `find . -maxdepth 1 -mindepth 1 ${predicate} -print0`,
    ].join('\n'),
  });
}

export const routes = [
  {
    method: 'GET', path: '/api/remote-files/list',
    handler: async ({ query, configDir, env }) => {
      const { workspace, root } = await workspaceFor(configDir, query.get('workspaceId') || '');
      const base = workspacePath(query.get('path'), root, { label: '远端目录' });
      const dirs = await runRemote(workspace.remote, findScript(root, base, '-type d'), { env });
      if (!dirs.ok) throw remotePathError(dirs, '列出远端目录');
      const files = await runRemote(workspace.remote, findScript(root, base, '! -type d'), { env });
      if (!files.ok) throw remotePathError(files, '列出远端文件');
      const dirEntries = parseEntries(dirs.stdout).slice(0, 500).map((name) => ({ name, type: 'directory', path: path.posix.join(base, name) }));
      const fileEntries = parseEntries(files.stdout).slice(0, 1000).map((name) => ({ name, type: 'file', path: path.posix.join(base, name) }));
      return { ok: true, workspaceId: workspace.id, path: base, entries: [...dirEntries, ...fileEntries], truncated: dirEntries.length >= 500 || fileEntries.length >= 1000 };
    },
  },
  {
    method: 'GET', path: '/api/remote-files/read',
    handler: async ({ query, configDir, env }) => {
      const { workspace, root } = await workspaceFor(configDir, query.get('workspaceId') || '');
      const file = workspacePath(query.get('file'), root, { required: true, allowRoot: false, label: '远端文件' });
      const script = containedRemoteScript(root, file, {
        body: [
          `[ -e "$AG_T" ] || exit ${REMOTE_EXIT.target}`,
          `[ -f "$AG_T" ] || exit ${REMOTE_EXIT.type}`,
          `head -c ${MAX_READ_BYTES + 1} -- "$AG_T"`,
        ].join('\n'),
      });
      const result = await runRemote(workspace.remote, script, { env });
      if (!result.ok) throw remotePathError(result, '读取远端文件');
      const buffer = Buffer.from(result.stdout, 'utf8');
      const binary = buffer.includes(0);
      const truncated = buffer.length > MAX_READ_BYTES;
      const content = binary ? '' : buffer.subarray(0, MAX_READ_BYTES).toString('utf8');
      return {
        ok: true, workspaceId: workspace.id, file, binary,
        truncated, content,
        sha256: binary || truncated ? null : crypto.createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex'),
      };
    },
  },
  {
    method: 'POST', path: '/api/remote-files/write',
    handler: async ({ body, configDir, env }) => {
      const { workspace, root } = await workspaceFor(configDir, body?.workspaceId || '');
      const file = workspacePath(body?.file, root, { required: true, allowRoot: false, label: '远端文件' });
      if (typeof body?.content !== 'string') throw createProtocolError('INVALID_ARGUMENTS', '缺少文件内容', 400);
      if (Buffer.byteLength(body.content, 'utf8') > MAX_WRITE_BYTES) throw createProtocolError('INVALID_ARGUMENTS', '远端写入超过 2 MB 上限', 413);
      if (body.content.includes('\0')) throw createProtocolError('INVALID_ARGUMENTS', '远端文本写入不接受二进制内容', 400);
      const expectedHash = typeof body?.expectedHash === 'string' ? body.expectedHash.trim().toLowerCase() : '';
      if (expectedHash && !/^[0-9a-f]{64}$/.test(expectedHash)) {
        throw createProtocolError('INVALID_ARGUMENTS', 'expectedHash 必须是 64 位 SHA-256 十六进制字符串', 400);
      }
      const hashCheck = expectedHash ? [
        `[ -f "$AG_T" ] || exit ${REMOTE_EXIT.conflict}`,
        'AG_H=$(sha256sum -- "$AG_T" 2>/dev/null | awk \'{print $1}\') || AG_H=',
        'if [ -z "$AG_H" ]; then AG_H=$(shasum -a 256 -- "$AG_T" 2>/dev/null | awk \'{print $1}\') || AG_H=; fi',
        `[ "$AG_H" = ${shellQuote(expectedHash)} ] || exit ${REMOTE_EXIT.conflict}`,
      ] : [];
      // The nearest existing ancestor of a new file is what decides where the
      // write lands, so the parent is canonicalized and re-verified after
      // `mkdir -p` before the temporary file is created next to the target.
      const script = containedRemoteScript(root, file, {
        body: [
          ...hashCheck,
          'AG_D=${AG_T%/*}',
          '[ -n "$AG_D" ] || AG_D=/',
          'umask 077',
          `mkdir -p -- "$AG_D" || exit ${REMOTE_EXIT.mkdir}`,
          `AG_D=$(ag_canon "$AG_D") || exit ${REMOTE_EXIT.target}`,
          `ag_inside "$AG_R" "$AG_D" || exit ${REMOTE_EXIT.outside}`,
          'AG_T="$AG_D/${AG_T##*/}"',
          // A directory at the destination would absorb the temp file instead
          // of being replaced; reject non-regular destinations explicitly.
          `if [ -e "$AG_T" ] && [ ! -f "$AG_T" ]; then exit ${REMOTE_EXIT.type}; fi`,
          'AG_F="$AG_D/.agentsplit-$$.tmp"',
          `cat > "$AG_F" || { rm -f -- "$AG_F"; exit ${REMOTE_EXIT.write}; }`,
          'if [ -f "$AG_T" ]; then',
          '  chmod --reference="$AG_T" "$AG_F" 2>/dev/null || {',
          '    AG_M=$(stat -c %a -- "$AG_T" 2>/dev/null || stat -f %Lp -- "$AG_T" 2>/dev/null || true)',
          '    [ -z "$AG_M" ] || chmod "$AG_M" "$AG_F" 2>/dev/null || true',
          '  }',
          'fi',
          `mv -f -- "$AG_F" "$AG_T" || { rm -f -- "$AG_F"; exit ${REMOTE_EXIT.write}; }`,
        ].join('\n'),
      });
      // Serialize compare-and-replace per remote target so two concurrent saves
      // against the same expectedHash cannot both pass the check.
      const writeKey = `${workspace.remote.user || ''}@${workspace.remote.host}:${workspace.remote.port || 22}\u0000${file}`;
      const result = await serializeRemoteWrite(writeKey, () => runRemote(workspace.remote, script, { env, input: body.content }));
      if (!result.ok) throw remotePathError(result, '写入远端文件');
      return {
        ok: true, workspaceId: workspace.id, file,
        bytes: Buffer.byteLength(body.content, 'utf8'),
        sha256: crypto.createHash('sha256').update(Buffer.from(body.content, 'utf8')).digest('hex'),
      };
    },
  },
  {
    method: 'GET', path: '/api/remote-files/search',
    handler: async ({ query, configDir, env }) => {
      const { workspace, root } = await workspaceFor(configDir, query.get('workspaceId') || '');
      const base = workspacePath(query.get('path'), root, { label: '远端目录' });
      const q = String(query.get('q') || '').trim();
      if (!q || q.length > 200 || /[\u0000-\u001f\u007f]/.test(q)) throw createProtocolError('INVALID_ARGUMENTS', '搜索关键词不合法', 400);
      const script = containedRemoteScript(root, base, {
        allowRoot: true,
        body: [
          `[ -e "$AG_T" ] || exit ${REMOTE_EXIT.target}`,
          `[ -d "$AG_T" ] || exit ${REMOTE_EXIT.type}`,
          `cd -- "$AG_T" || exit ${REMOTE_EXIT.type}`,
          // -r (not -R): nested symlinks inside the workspace must not be followed.
          `grep -rInF --binary-files=without-match --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=build --exclude-dir=release -- ${shellQuote(q)} . 2>/dev/null | head -n 120`,
        ].join('\n'),
      });
      const result = await runRemote(workspace.remote, script, { env, timeout: 25000 });
      if (!result.ok && result.code !== 1) throw remotePathError(result, '搜索远端文件');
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
