import path from 'node:path';
import { createProtocolError } from '../protocol.js';

const CATASTROPHIC_PATTERNS = [
  [/(?:^|[\r\n;&|]|\s)rm\s+(?:-[^\s;|&]+\s+)*(?:--\s+)*(?:"|')?(?:\/(?:\*|\.\.?)?|~(?:\/(?:\*|\.\.?)?)?|\$HOME(?:\/(?:\*|\.\.?)?)?)(?:"|')?(?:\s|$|[;&|])/i, '删除根目录或用户主目录'],
  [/(?:^|[\r\n;&|]|\s)rm\s+(?:-[^\s;|&]+\s+)*(?:--\s+)*(?:"|')?\/(?:etc|usr|bin|sbin|boot|dev|proc|sys|lib|lib64|var|root)(?:"|')?\/?(?:\s|$|[;&|])/i, '删除受保护的系统目录'],
  [/(?:^|[\r\n;&|]|\s)rm\s+(?:-[^\s;|&]+\s+)*(?:--\s+)*(?:"|')?\/root\/\.ssh(?:\/[^\s;|&]*)?(?:"|')?(?:\s|$|[;&|])/i, '删除 SSH 密钥目录'],
  [/(?:^|[\r\n;&|])\s*(?:sudo\s+)?mkfs(?:\.[a-z0-9]+)?\b/i, '格式化文件系统'],
  [/\bdd\s+[^\n]*\bof=\/dev\//i, '直接写入块设备'],
  [/(?:^|[\r\n;&|])\s*(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt)\b/i, '关闭或重启主机'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'fork bomb'],
  [/\b(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|zsh|powershell|pwsh)\b/i, '管道执行远程脚本'],
  [/\bchmod\s+-R\s+777\s+\/(?:\s|$)/i, '递归修改根目录权限'],
  [/\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f(?:\s|$))/i, '强制推送 Git 分支'],
];

const PROTECTED_REMOTE_ROOTS = [
  '/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys', '/lib', '/lib64',
  '/root/.ssh', '/var/lib', '/var/log', '/run',
];

export function evaluateCommandPolicy(command, { allowDangerous = false } = {}) {
  const text = String(command || '');
  if (!text.trim()) return { allowed: true, risk: 'none', reason: '' };
  for (const [pattern, reason] of CATASTROPHIC_PATTERNS) {
    if (pattern.test(text)) {
      if (allowDangerous) return { allowed: true, risk: 'high', reason: `override:${reason}` };
      return { allowed: false, risk: 'critical', reason };
    }
  }
  return { allowed: true, risk: 'normal', reason: '' };
}

export function assertCommandAllowed(command, { allowDangerous = false } = {}) {
  const verdict = evaluateCommandPolicy(command, { allowDangerous });
  if (!verdict.allowed) {
    throw createProtocolError('DANGEROUS_COMMAND_BLOCKED', `命令被安全策略拒绝（${verdict.reason}）；如确需执行，请由操作者设置 AGENTSPLIT_ALLOW_DANGEROUS_COMMANDS=1`, 403, verdict);
  }
  return verdict;
}

function normalizedRemotePath(value) {
  const raw = String(value || '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  const normalized = path.posix.normalize(raw).replace(/\/+$/, '');
  return normalized || '/';
}

export function isProtectedRemotePath(value) {
  const target = normalizedRemotePath(value);
  if (!target || target === '/') return true;
  if (target === '/root' || target === '/home') return false;
  if (/^\/home\/[^/]+$/.test(target)) return false;
  return PROTECTED_REMOTE_ROOTS.some((root) => target === root || target.startsWith(`${root}/`));
}

export function assertWritableRemoteProjectPath(value) {
  const target = normalizedRemotePath(value);
  if (!target || !target.startsWith('/') || target === '/') {
    throw createProtocolError('INVALID_ARGUMENTS', '远端目标目录不能是根目录 /', 400);
  }
  if (isProtectedRemotePath(target)) {
    throw createProtocolError('REMOTE_PATH_PROTECTED', `拒绝写入系统受保护目录：${target}`, 403);
  }
  return target;
}

export { CATASTROPHIC_PATTERNS, PROTECTED_REMOTE_ROOTS };
