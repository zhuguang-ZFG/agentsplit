import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveCommandInvocation, terminateProcessTree } from './command-launch.js';
import { createProtocolError } from './protocol.js';
import { assertRemoteExecutable, cleanCwd, describeRemoteWorkspace } from './remote-command.js';
import { classifyRemoteFailure, runRemote, shellQuote } from './remote-ssh.js';
import {
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
  setRemoteHealth,
} from './remote-node-runtime.js';

const execFileAsync = promisify(execFile);
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const ARCHIVE_TIMEOUT_MS = 60000;
const REMOTE_EXTRACT_TIMEOUT_MS = 180000;
const WORKTREE_EXCLUDES = [
  '.git',
  'node_modules',
  'release',
  'dist',
  'build',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '*.log',
];

function archiveTooLargeError() {
  return createProtocolError('REMOTE_SYNC_TOO_LARGE', `同步归档超过 ${Math.floor(MAX_ARCHIVE_BYTES / 1024 / 1024)} MiB 上限`, 413);
}

function captureBinary(command, args, { cwd, env = process.env, timeoutMs = ARCHIVE_TIMEOUT_MS, maxBytes = MAX_ARCHIVE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      const invocation = resolveCommandInvocation(command, args, { env });
      child = spawn(invocation.command, invocation.args, {
        cwd,
        env,
        windowsHide: true,
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks = [];
    let total = 0;
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (error, buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(buffer);
    };
    timer = setTimeout(() => {
      terminateProcessTree(child, { platform: process.platform, env, processGroup: process.platform !== 'win32' });
      finish(Object.assign(new Error(`本地归档超时（${timeoutMs}ms）`), { code: 'ETIMEDOUT', timedOut: true }));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buffer.length;
      if (total > maxBytes) {
        terminateProcessTree(child, { platform: process.platform, env, processGroup: process.platform !== 'win32' });
        finish(archiveTooLargeError());
        return;
      }
      chunks.push(buffer);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16000) stderr += String(chunk).slice(0, 16000 - stderr.length);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (settled) return;
      if (code === 0) finish(null, Buffer.concat(chunks));
      else finish(Object.assign(new Error(stderr.trim() || `本地归档命令失败（退出码 ${code}）`), { exitCode: code, stderr }));
    });
  });
}

async function gitInfo(localPath) {
  try {
    const { stdout: head } = await execFileAsync('git', ['-C', localPath, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    const { stdout: status } = await execFileAsync('git', ['-C', localPath, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    return { isRepo: true, commit: head.trim(), dirty: Boolean(status.trim()) };
  } catch {
    return { isRepo: false, commit: null, dirty: false };
  }
}

async function buildArchive(localPath, { source = 'auto', env } = {}) {
  const git = await gitInfo(localPath);
  const wantsWorktree = source === 'worktree' || (source !== 'auto' && source !== 'git');
  if (source === 'git' && !git.isRepo) {
    throw createProtocolError('REMOTE_SYNC_NOT_GIT', '所选本地目录不是 Git 仓库，无法使用 git 归档', 400);
  }
  if (git.isRepo && !git.dirty && !wantsWorktree) {
    const archive = await captureBinary('git', ['-C', localPath, 'archive', '--format=tar.gz', 'HEAD'], { env });
    return { archive, source: 'git', commit: git.commit, dirty: false };
  }
  const excludes = WORKTREE_EXCLUDES.map((pattern) => `--exclude=${pattern}`);
  const archive = await captureBinary('tar', ['-czf', '-', ...excludes, '-C', localPath, '.'], { env });
  return { archive, source: 'worktree', commit: git.isRepo ? git.commit : null, dirty: git.isRepo ? git.dirty : true };
}

export function cleanSyncSource(value) {
  if (value === undefined || value === null || value === '') return 'auto';
  const source = String(value).trim().toLowerCase();
  if (!['auto', 'git', 'worktree'].includes(source)) {
    throw createProtocolError('INVALID_ARGUMENTS', 'source 必须是 auto / git / worktree', 400);
  }
  return source;
}

export function cleanLocalProjectPath(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw createProtocolError('INVALID_ARGUMENTS', '缺少本地项目路径 localPath', 400);
  }
  const text = value.trim();
  if (text.length > 2048 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw createProtocolError('INVALID_ARGUMENTS', '本地项目路径过长或包含非法字符', 400);
  }
  const absolute = text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\');
  if (!absolute) throw createProtocolError('INVALID_ARGUMENTS', '本地项目路径必须是绝对路径', 400);
  try {
    const stat = fs.statSync(text);
    if (!stat.isDirectory()) throw createProtocolError('INVALID_ARGUMENTS', '本地项目路径必须是目录', 400);
  } catch (error) {
    if (error?.code === 'INVALID_ARGUMENTS') throw error;
    throw createProtocolError('INVALID_ARGUMENTS', `本地项目目录不存在：${text}`, 400);
  }
  return path.resolve(text);
}

export function cleanRemoteProjectPath(value, { fallback = '' } = {}) {
  const target = value === undefined || value === null || value === '' ? fallback : value;
  if (!target) throw createProtocolError('INVALID_ARGUMENTS', '缺少远端项目路径；请设置工作区 remoteProjectPath 或传 remotePath', 400);
  const cleaned = cleanCwd(target);
  if (cleaned === '/') throw createProtocolError('INVALID_ARGUMENTS', '拒绝把代码同步到远端根目录 /', 400);
  return cleaned;
}

/** Sync a local project snapshot into a remote workspace directory via tar over SSH/Docker stdin. */
export async function syncRemoteWorkspace({
  env, workspace, localPath, remotePath, source = 'auto', queueTimeoutMs = 30000, signal,
}) {
  assertRemoteExecutable(workspace);
  const resolvedLocal = cleanLocalProjectPath(localPath);
  const fallbackRemote = workspace.remoteProjectPath || '';
  const resolvedRemote = cleanRemoteProjectPath(remotePath, { fallback: fallbackRemote });
  const archiveSource = cleanSyncSource(source);
  const lease = await acquireRemoteSlot(workspace.id, workspace.maxConcurrent || 1, { queueTimeoutMs, signal });
  const activity = beginRemoteActivity(workspace.id, { kind: 'sync', role: workspace.role });
  const started = Date.now();
  try {
    let archiveInfo;
    try {
      archiveInfo = await buildArchive(resolvedLocal, { source: archiveSource, env });
    } catch (error) {
      if (error?.status) throw error;
      throw createProtocolError('REMOTE_SYNC_ARCHIVE_FAILED', `本地快照创建失败：${error?.message || error}`, 500);
    }
    const { archive, source: mode, commit, dirty } = archiveInfo;
    if (archive.length > MAX_ARCHIVE_BYTES) throw archiveTooLargeError();
    const script = [
      `mkdir -p -- ${shellQuote(resolvedRemote)}`,
      `command -v tar >/dev/null 2>&1 || { printf '%s\\n' 'remote tar not found' >&2; exit 127; }`,
      `tar -xzf - -C ${shellQuote(resolvedRemote)}`,
    ].join(' && ');
    const result = await runRemote(workspace.remote, script, {
      env,
      input: archive,
      timeout: REMOTE_EXTRACT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    const durationMs = Date.now() - started;
    const base = {
      ok: Boolean(result.ok),
      workspace: describeRemoteWorkspace(workspace),
      localPath: resolvedLocal,
      remotePath: resolvedRemote,
      source: mode,
      commit,
      dirty,
      archiveBytes: archive.length,
      durationMs,
      queueWaitMs: lease.queuedMs,
      exitCode: result.ok ? 0 : result.code,
      ...(result.ok ? {} : {
        stderr: result.stderr,
        failureKind: result.failureKind || classifyRemoteFailure(result).kind,
        error: String(result.stderr || result.message || 'remote sync failed').trim().slice(0, 300),
      }),
    };
    finishRemoteActivity(workspace.id, activity.id, {
      ok: Boolean(result.ok),
      exitCode: base.exitCode,
      timedOut: Boolean(result.timedOut),
      error: base.error,
    });
    if (!result.ok && ['auth', 'network', 'hostkey'].includes(base.failureKind)) {
      setRemoteHealth(workspace.id, { status: 'unhealthy', error: base.error, failureKind: base.failureKind });
    }
    return base;
  } catch (error) {
    finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: null, error: error?.message || String(error) });
    throw error;
  } finally {
    lease.release();
  }
}
