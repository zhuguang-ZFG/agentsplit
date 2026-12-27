import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveCommandInvocation, runCommandCapture, terminateProcessTree } from './command-launch.js';
import { createProtocolError } from './protocol.js';
import { assertWritableRemoteProjectPath, isProtectedRemotePath } from './capabilities/command-policy.js';
import { assertRemoteExecutable, cleanCwd, describeRemoteWorkspace } from './remote-command.js';
import { classifyRemoteFailure, runRemote, runRemoteBinary, shellQuote } from './remote-ssh.js';
import {
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
  setRemoteHealth,
} from './remote-node-runtime.js';

const execFileAsync = promisify(execFile);
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_INCREMENTAL_FILES = 4000;
const MAX_INCREMENTAL_CHANGED = 300;
const ARCHIVE_TIMEOUT_MS = 60000;
const REMOTE_EXTRACT_TIMEOUT_MS = 180000;
const EXCLUDE_NAMES = new Set([
  '.git', 'node_modules', 'release', 'dist', 'build', '.cache', '.venv', 'venv',
  '__pycache__', 'tmp', '.pytest_cache', 'coverage',
]);
const WORKTREE_EXCLUDES = [...EXCLUDE_NAMES, '*.log'];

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

async function gitDiffChanged(localPath, fromCommit, toCommit) {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', localPath, 'diff', '--name-status', '--no-renames', '-z', fromCommit, toCommit],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
  );
  const parts = stdout.split('\0').filter(Boolean);
  const changed = [];
  const deleted = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const file = parts[i + 1].replace(/\\/g, '/');
    if (!safeRelativeSyncPath(file)) continue;
    if (status === 'D') deleted.push(file);
    else changed.push(file);
  }
  return { changed: [...new Set(changed)], deleted: [...new Set(deleted)] };
}

function safeRelativeSyncPath(file) {
  const raw = String(file || '').trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.split('/').includes('..')) return '';
  return path.posix.normalize(raw).replace(/^\.\//, '');
}

function collectManifest(localPath) {
  const files = {};
  let count = 0;
  const stack = [''];
  try {
    while (stack.length) {
      const relDir = stack.pop();
      const entries = fs.readdirSync(path.join(localPath, relDir), { withFileTypes: true });
      for (const entry of entries) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!EXCLUDE_NAMES.has(entry.name)) stack.push(rel);
          continue;
        }
        if (!entry.isFile() || /\.log$/i.test(entry.name)) continue;
        count += 1;
        if (count > MAX_INCREMENTAL_FILES) return null;
        const full = path.join(localPath, rel);
        const stat = fs.statSync(full);
        const hash = stat.size <= 2 * 1024 * 1024
          ? crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
          : `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
        files[rel] = hash;
      }
    }
    return files;
  } catch {
    return null;
  }
}

function diffManifests(previous, next) {
  const changed = [];
  const deleted = [];
  for (const [file, hash] of Object.entries(next)) {
    if (previous[file] !== hash) changed.push(file);
  }
  for (const file of Object.keys(previous)) {
    if (!(file in next)) deleted.push(file);
  }
  return { changed: changed.sort(), deleted: deleted.sort() };
}

function syncCacheFile(configDir) {
  return path.join(configDir, 'remote-sync-cache.json');
}

function loadSyncCache(configDir) {
  if (!configDir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(syncCacheFile(configDir), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') return { version: 1, entries: {} };
    return { version: 1, entries: parsed.entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

function saveSyncCache(configDir, cache) {
  if (!configDir) return;
  try {
    const file = syncCacheFile(configDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, file);
  } catch { /* cache is best-effort */ }
}

function syncCacheKey(workspace, localPath, remotePath) {
  return crypto.createHash('sha256').update(`${workspace.id}\u0000${localPath}\u0000${remotePath}`).digest('hex').slice(0, 32);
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

function buildRemoteSyncScript(remotePath, { extract = true, deletes = [] } = {}) {
  const parts = [
    `mkdir -p -- ${shellQuote(remotePath)}`,
    `command -v tar >/dev/null 2>&1 || { printf '%s\\n' 'remote tar not found' >&2; exit 127; }`,
  ];
  if (extract) parts.push(`tar -xzf - -C ${shellQuote(remotePath)}`);
  if (deletes.length) {
    const safeDeletes = deletes.map(safeRelativeSyncPath).filter(Boolean).slice(0, 500);
    if (safeDeletes.length) {
      parts.push(`cd -- ${shellQuote(remotePath)} && rm -f -- ${safeDeletes.map(shellQuote).join(' ')}`);
    }
  }
  return parts.join(' && ');
}

function updateActivityFailure(workspace, result, error) {
  if (!result?.failureKind || !['auth', 'network', 'hostkey'].includes(result.failureKind)) return;
  setRemoteHealth(workspace.id, { status: 'unhealthy', error: error || result.stderr || result.failureKind, failureKind: result.failureKind });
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
  return assertWritableRemoteProjectPath(cleanCwd(target));
}

function cleanLocalOutputPath(value) {
  if (typeof value !== 'string' || !value.trim()) throw createProtocolError('INVALID_ARGUMENTS', '缺少本地输出目录 localPath', 400);
  const text = value.trim();
  const absolute = text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\');
  if (!absolute) throw createProtocolError('INVALID_ARGUMENTS', '本地输出目录必须是绝对路径', 400);
  let stat = null;
  try { stat = fs.statSync(text); } catch { stat = null; }
  if (stat && !stat.isDirectory()) throw createProtocolError('INVALID_ARGUMENTS', `本地输出路径不是目录：${text}`, 400);
  if (!stat) fs.mkdirSync(text, { recursive: true });
  return path.resolve(text);
}

/** Sync a local project snapshot into a remote workspace directory via tar over SSH/Docker stdin. */
export async function syncRemoteWorkspace({
  configDir, env, workspace, localPath, remotePath, source = 'auto', incremental = true,
  queueTimeoutMs = 30000, signal,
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
    const git = await gitInfo(resolvedLocal);
    const wantsWorktree = archiveSource === 'worktree' || (archiveSource !== 'auto' && archiveSource !== 'git');
    if (archiveSource === 'git' && !git.isRepo) {
      throw createProtocolError('REMOTE_SYNC_NOT_GIT', '所选本地目录不是 Git 仓库，无法使用 git 归档', 400);
    }
    let mode = git.isRepo && !git.dirty && !wantsWorktree ? 'git' : 'worktree';
    const cache = loadSyncCache(configDir);
    const key = syncCacheKey(workspace, resolvedLocal, resolvedRemote);
    const previous = cache?.entries?.[key] || null;
    let archive = null;
    let commit = git.isRepo ? git.commit : null;
    let dirty = mode === 'worktree' ? (git.isRepo ? git.dirty : true) : false;
    let changedFiles = [];
    let deletedFiles = [];
    let incrementalUsed = false;
    let manifest = null;
    let skipped = false;

    if (incremental === true && previous) {
      if (mode === 'git' && previous.mode === 'git' && previous.commit && git.commit) {
        if (previous.commit === git.commit) {
          skipped = true;
        } else {
          try {
            const diff = await gitDiffChanged(resolvedLocal, previous.commit, git.commit);
            if (diff.changed.length <= MAX_INCREMENTAL_CHANGED) {
              changedFiles = diff.changed;
              deletedFiles = diff.deleted;
              archive = changedFiles.length
                ? await captureBinary('git', ['-C', resolvedLocal, 'archive', '--format=tar.gz', 'HEAD', '--', ...changedFiles], { env })
                : Buffer.alloc(0);
              incrementalUsed = true;
            }
          } catch {
            incrementalUsed = false;
            archive = null;
          }
        }
      } else if (mode === 'worktree' && previous.mode === 'worktree' && previous.manifest && typeof previous.manifest === 'object') {
        manifest = collectManifest(resolvedLocal);
        if (manifest) {
          const diff = diffManifests(previous.manifest, manifest);
          changedFiles = diff.changed;
          deletedFiles = diff.deleted;
          if (!changedFiles.length && !deletedFiles.length) {
            skipped = true;
          } else if (changedFiles.length <= MAX_INCREMENTAL_CHANGED) {
            const safeChanged = changedFiles.map(safeRelativeSyncPath).filter(Boolean);
            archive = safeChanged.length
              ? await captureBinary('tar', ['-czf', '-', '-C', resolvedLocal, ...safeChanged], { env })
              : Buffer.alloc(0);
            incrementalUsed = true;
          }
        }
      }
    }

    if (skipped) {
      const durationMs = Date.now() - started;
      finishRemoteActivity(workspace.id, activity.id, { ok: true, exitCode: 0 });
      return {
        ok: true,
        skipped: true,
        incremental: true,
        workspace: describeRemoteWorkspace(workspace),
        localPath: resolvedLocal,
        remotePath: resolvedRemote,
        source: mode,
        commit,
        dirty,
        changedFiles: [],
        deletedFiles: [],
        archiveBytes: 0,
        durationMs,
        queueWaitMs: lease.queuedMs,
      };
    }

    if (!incrementalUsed) {
      let archiveInfo;
      try {
        archiveInfo = await buildArchive(resolvedLocal, { source: archiveSource, env });
      } catch (error) {
        if (error?.status) throw error;
        throw createProtocolError('REMOTE_SYNC_ARCHIVE_FAILED', `本地快照创建失败：${error?.message || error}`, 500);
      }
      archive = archiveInfo.archive;
      mode = archiveInfo.source;
      commit = archiveInfo.commit;
      dirty = archiveInfo.dirty;
      if (mode === 'worktree' && !manifest) manifest = collectManifest(resolvedLocal);
    }
    if (archive.length > MAX_ARCHIVE_BYTES) throw archiveTooLargeError();
    const deletes = incrementalUsed ? deletedFiles.map(safeRelativeSyncPath).filter(Boolean) : [];
    const script = buildRemoteSyncScript(resolvedRemote, { extract: archive.length > 0, deletes });
    const result = await runRemote(workspace.remote, script, {
      env,
      input: archive,
      timeout: REMOTE_EXTRACT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    const durationMs = Date.now() - started;
    const base = {
      ok: Boolean(result.ok),
      skipped: false,
      incremental: incrementalUsed,
      workspace: describeRemoteWorkspace(workspace),
      localPath: resolvedLocal,
      remotePath: resolvedRemote,
      source: mode,
      commit,
      dirty,
      changedFiles: incrementalUsed ? changedFiles.length : null,
      deletedFiles: incrementalUsed ? deletedFiles.length : null,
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
    if (!result.ok) updateActivityFailure(workspace, result, base.error);
    if (result.ok && cache) {
      const nextEntry = {
        mode,
        commit: mode === 'git' ? commit : (git.isRepo ? git.commit : null),
        localPath: resolvedLocal,
        remotePath: resolvedRemote,
        updatedAt: Date.now(),
      };
      if (mode === 'worktree' && manifest) nextEntry.manifest = manifest;
      cache.entries[key] = nextEntry;
      saveSyncCache(configDir, cache);
    }
    return base;
  } catch (error) {
    finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: null, error: error?.message || String(error) });
    throw error;
  } finally {
    lease.release();
  }
}

/** Pull a remote directory snapshot back to a local directory via tar, with path validation. */
export async function fetchRemoteArtifact({
  env, workspace, remotePath, localPath, queueTimeoutMs = 30000, signal,
}) {
  assertRemoteExecutable(workspace);
  const resolvedRemote = cleanCwd(remotePath);
  if (!resolvedRemote || resolvedRemote === '/' || isProtectedRemotePath(resolvedRemote)) {
    throw createProtocolError('REMOTE_PATH_PROTECTED', `拒绝从受保护远端路径拉取：${resolvedRemote || '(空)'}`, 403);
  }
  const resolvedLocal = cleanLocalOutputPath(localPath);
  const lease = await acquireRemoteSlot(workspace.id, workspace.maxConcurrent || 1, { queueTimeoutMs, signal });
  const activity = beginRemoteActivity(workspace.id, { kind: 'fetch', role: workspace.role });
  const started = Date.now();
  let tempDir = null;
  try {
    const script = [
      `command -v tar >/dev/null 2>&1 || { printf '%s\\n' 'remote tar not found' >&2; exit 127; }`,
      `tar -czf - -C ${shellQuote(resolvedRemote)} .`,
    ].join(' && ');
    const result = await runRemoteBinary(workspace.remote, script, {
      env, timeout: REMOTE_EXTRACT_TIMEOUT_MS, maxBytes: MAX_ARCHIVE_BYTES,
    });
    const durationMs = Date.now() - started;
    if (!result.ok) {
      const error = String(result.message || result.stderr || 'remote fetch failed').trim().slice(0, 300);
      finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: result.code, timedOut: result.timedOut, error });
      updateActivityFailure(workspace, result, error);
      return {
        ok: false, workspace: describeRemoteWorkspace(workspace), remotePath: resolvedRemote, localPath: resolvedLocal,
        bytes: 0, fileCount: 0, durationMs, queueWaitMs: lease.queuedMs, exitCode: result.code,
        failureKind: result.failureKind || classifyRemoteFailure(result).kind, error,
      };
    }
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-fetch-'));
    const archiveFile = path.join(tempDir, 'artifact.tgz');
    fs.writeFileSync(archiveFile, result.stdout);
    const listed = await runCommandCapture('tar', ['-tzf', archiveFile], { env, timeoutMs: 60000, maxBuffer: 8 * 1024 * 1024 });
    const entries = String(listed.stdout || '').split(/\r?\n/).filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry) || entry.split('/').includes('..')) {
        throw createProtocolError('REMOTE_ARCHIVE_UNSAFE', `远端归档包含不安全路径：${entry.slice(0, 120)}`, 400);
      }
    }
    await runCommandCapture('tar', ['-xzf', archiveFile, '-C', resolvedLocal], { env, timeoutMs: 60000, maxBuffer: 2 * 1024 * 1024 });
    const fileCount = entries.filter((entry) => !entry.endsWith('/')).length;
    finishRemoteActivity(workspace.id, activity.id, { ok: true, exitCode: 0 });
    return {
      ok: true, workspace: describeRemoteWorkspace(workspace), remotePath: resolvedRemote, localPath: resolvedLocal,
      bytes: result.stdout.length, fileCount, durationMs: Date.now() - started, queueWaitMs: lease.queuedMs,
    };
  } catch (error) {
    finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: null, error: error?.message || String(error) });
    throw error;
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    lease.release();
  }
}
