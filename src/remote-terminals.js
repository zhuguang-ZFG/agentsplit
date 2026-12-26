import path from 'node:path';

function remoteError(message, code = 'INVALID_REMOTE') {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const IPV6_RE = /^[0-9A-Fa-f:]{2,45}$/;
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const DOCKER_SHELL_RE = /^(?:bash|sh|zsh|ash|dash|fish|powershell|pwsh|cmd|\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)$/;
const DOCKER_WORKDIR_RE = /^\/?[A-Za-z0-9._/-]{1,255}$/;

function cleanOptionalString(value, label, max = 256) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw remoteError(`${label}必须是字符串`);
  const text = value.trim();
  if (!text) return '';
  if (text.length > max) throw remoteError(`${label}过长（最多 ${max} 字符）`);
  if (/[\x00-\x1f\x7f]/.test(text)) throw remoteError(`${label}包含非法控制字符`);
  return text;
}

function normalizeForwards(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw remoteError('SSH 端口转发规则必须是数组');
  const list = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw remoteError('SSH 端口转发规则格式无效');
    const type = String(item.type || 'local').toLowerCase();
    if (!['local', 'remote', 'dynamic'].includes(type)) throw remoteError('端口转发类型仅支持 local / remote / dynamic');
    const port = Number(item.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw remoteError('本地/远端监听端口必须是 1-65535 的整数');
    const bind = cleanOptionalString(item.bind, '转发绑定地址', 64) || '127.0.0.1';
    if (bind !== 'localhost' && !HOSTNAME_RE.test(bind) && !IPV6_RE.test(bind)) throw remoteError('转发绑定地址不合法');
    const rule = { type, bind, port };
    if (type !== 'dynamic') {
      const host = cleanOptionalString(item.host, '转发目标主机', 253);
      if (!host || (!HOSTNAME_RE.test(host) && !IPV6_RE.test(host))) throw remoteError('转发目标主机不合法');
      const targetPort = Number(item.targetPort);
      if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw remoteError('转发目标端口必须是 1-65535 的整数');
      rule.host = host;
      rule.targetPort = targetPort;
    }
    list.push(rule);
  }
  return list;
}

function normalizeSsh(raw) {
  let host = cleanOptionalString(raw.host, 'SSH 主机', 256);
  if (!host) throw remoteError('请填写 SSH 主机地址');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const isIpv6 = host.includes(':');
  if (isIpv6 ? !IPV6_RE.test(host) : !HOSTNAME_RE.test(host)) {
    throw remoteError('SSH 主机地址不合法');
  }
  const user = cleanOptionalString(raw.user, 'SSH 用户名', 64);
  if (user && !USER_RE.test(user)) throw remoteError('SSH 用户名不合法');
  let port = null;
  if (raw.port !== undefined && raw.port !== null && raw.port !== '') {
    const parsedPort = Number(raw.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw remoteError('SSH 端口必须是 1-65535 的整数');
    }
    port = parsedPort;
  }
  const identityFile = cleanOptionalString(raw.identityFile, 'SSH 私钥路径', 1024);
  if (identityFile && !path.isAbsolute(identityFile)) {
    throw remoteError('SSH 私钥路径必须是绝对路径');
  }
  const cwd = cleanOptionalString(raw.cwd, 'SSH 远程目录', 1024);
  if (cwd && !cwd.startsWith('/')) {
    throw remoteError('SSH 远程目录必须是绝对路径（以 / 开头）');
  }
  const forwards = normalizeForwards(raw.forwards ?? raw.forwarding);
  return { kind: 'ssh', host, user, port, identityFile, ...(cwd ? { cwd } : {}), ...(forwards.length ? { forwards } : {}) };
}

function normalizeDocker(raw) {
  const container = cleanOptionalString(raw.container, '容器名', 128);
  if (!container || !CONTAINER_RE.test(container)) throw remoteError('Docker 容器名不合法');
  let shell = cleanOptionalString(raw.shell, '容器内 Shell', 64);
  if (shell && !DOCKER_SHELL_RE.test(shell)) {
    throw remoteError('容器内 Shell 不合法（支持 bash / sh / zsh / ash / pwsh / cmd 或 /bin/xxx）');
  }
  const user = cleanOptionalString(raw.user, '容器用户', 64);
  if (user && !USER_RE.test(user)) throw remoteError('容器用户不合法');
  let workdir = cleanOptionalString(raw.workdir, '容器工作目录', 256);
  if (workdir && !DOCKER_WORKDIR_RE.test(workdir)) {
    throw remoteError('容器工作目录不合法');
  }
  return { kind: 'docker', container, shell, user, workdir };
}

/** Validate and normalize a remote terminal launch target (SSH or Docker). */
export function normalizeRemoteTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw remoteError('远程终端参数不合法');
  }
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (kind === 'ssh') return normalizeSsh(raw);
  if (kind === 'docker') return normalizeDocker(raw);
  throw remoteError('不支持的远程终端类型（仅支持 ssh / docker）');
}

function shellQuotePosix(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Build a direct node-pty spawn spec; arguments are passed as an array (no shell interpolation). */
export function buildRemoteSpawnSpec(remote, { env = process.env } = {}) {
  if (remote?.kind === 'ssh') {
    const args = ['-t'];
    for (const rule of Array.isArray(remote.forwards) ? remote.forwards : []) {
      if (rule.type === 'local') args.push('-L', `${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`);
      else if (rule.type === 'remote') args.push('-R', `${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`);
      else args.push('-D', `${rule.bind}:${rule.port}`);
    }
    if (remote.port) args.push('-p', String(remote.port));
    if (remote.identityFile) args.push('-i', remote.identityFile);
    args.push(`${remote.user ? `${remote.user}@` : ''}${remote.host}`);
    if (remote.cwd) {
      // The directory is POSIX-quoted inside the single remote command argument;
      // it is never interpolated into the local argv or a local shell.
      args.push(`cd -- ${shellQuotePosix(remote.cwd)} && exec "\${SHELL:-/bin/sh}" -l`);
    }
    return { file: env.AGENTSPLIT_SSH || 'ssh', args };
  }
  if (remote?.kind === 'docker') {
    const args = ['exec', '-it'];
    if (remote.user) args.push('-u', remote.user);
    if (remote.workdir) args.push('-w', remote.workdir);
    args.push(remote.container);
    if (remote.shell) args.push(remote.shell);
    return { file: env.AGENTSPLIT_DOCKER || 'docker', args };
  }
  throw remoteError('不支持的远程终端类型');
}

/** Human-readable command line stored on pane metadata (never executed through a shell). */
export function describeRemoteTarget(remote) {
  if (!remote || typeof remote !== 'object') return '';
  if (remote.kind === 'ssh') {
    const parts = ['ssh', '-t'];
    if (remote.port) parts.push('-p', String(remote.port));
    if (remote.identityFile) parts.push('-i', remote.identityFile);
    parts.push(`${remote.user ? `${remote.user}@` : ''}${remote.host}`);
    if (remote.cwd) parts.push(`(cd ${remote.cwd})`);
    return parts.join(' ');
  }
  if (remote.kind === 'docker') {
    const parts = ['docker', 'exec', '-it'];
    if (remote.user) parts.push('-u', remote.user);
    if (remote.workdir) parts.push('-w', remote.workdir);
    parts.push(remote.container);
    if (remote.shell) parts.push(remote.shell);
    return parts.join(' ');
  }
  return '';
}

export function defaultRemoteTitle(remote) {
  if (remote?.kind === 'ssh') {
    return `SSH · ${remote.user ? `${remote.user}@` : ''}${remote.host}`.slice(0, 80);
  }
  if (remote?.kind === 'docker') return `Docker · ${remote.container}`.slice(0, 80);
  return '远程终端';
}
