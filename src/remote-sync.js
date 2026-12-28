import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { resolveCommandInvocation, runCommandCapture, terminateProcessTree } from './command-launch.js';
import { createProtocolError } from './protocol.js';
import { createJsonStore } from './store/json-store.js';
import { assertWritableRemoteProjectPath, isProtectedRemotePath } from './capabilities/command-policy.js';
import { assertRemoteExecutable, cleanCwd, describeRemoteWorkspace } from './remote-command.js';
import { classifyRemoteFailure, runRemote, runRemoteBinary, shellQuote } from './remote-ssh.js';
import {
  acquireRemoteDestinationLock,
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
  setRemoteHealth,
} from './remote-node-runtime.js';

const execFileAsync = promisify(execFile);
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_INCREMENTAL_FILES = 4000;
const MAX_INCREMENTAL_CHANGED = 300;
const MAX_INCREMENTAL_DELETED = 500;
const MANIFEST_STABILITY_MS = 5000;
const MAX_REMOTE_SYNC_SCRIPT_CHARS = 20000;
const MAX_FETCH_FILES = 20000;
const MAX_FETCH_EXTRACTED_BYTES = 256 * 1024 * 1024;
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

export async function gitDiffChanged(localPath, fromCommit, toCommit) {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', localPath, 'diff', '--relative', '--name-status', '--no-renames', '-z', fromCommit, toCommit, '--', '.'],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
  );
  const parts = stdout.split('\0').filter(Boolean);
  const changed = [];
  const deleted = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const file = parts[i + 1]; // Git already uses '/' separators, including on Windows.
    if (!safeRelativeSyncPath(file)) continue;
    if (status === 'D') deleted.push(file);
    else changed.push(file);
  }
  return { changed: [...new Set(changed)], deleted: [...new Set(deleted)] };
}

function safeRelativeSyncPath(file) {
  if (typeof file !== 'string') return '';
  const raw = file;
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.includes('\0')) return '';
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) return '';
  return normalized.replace(/^\.\//, '');
}

function hashManifestFile(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function collectManifest(localPath, previousEntry = null) {
  const files = Object.create(null);
  const stats = Object.create(null);
  const previousFiles = previousEntry?.manifest && typeof previousEntry.manifest === 'object' ? previousEntry.manifest : null;
  const previousStats = previousEntry?.stats && typeof previousEntry.stats === 'object' ? previousEntry.stats : null;
  const savedAt = Number(previousEntry?.updatedAt);
  const reuseStable = Number.isFinite(savedAt) && savedAt > 0 && Date.now() - savedAt > MANIFEST_STABILITY_MS;
  let count = 0;
  const stack = [''];
  try {
    while (stack.length) {
      const relDir = stack.pop();
      const entries = fs.readdirSync(path.join(localPath, relDir), { withFileTypes: true });
      for (const entry of entries) {
        if (EXCLUDE_NAMES.has(entry.name) || /\.log$/i.test(entry.name)) continue;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          count += 1;
          if (count > MAX_INCREMENTAL_FILES) return null;
          files[rel] = `link:${fs.readlinkSync(path.join(localPath, rel))}`;
          continue;
        }
        if (entry.isDirectory()) {
          stack.push(rel);
          continue;
        }
        if (!entry.isFile()) continue;
        count += 1;
        if (count > MAX_INCREMENTAL_FILES) return null;
        const full = path.join(localPath, rel);
        const stat = fs.lstatSync(full);
        const mode = (stat.mode & 0o777).toString(8);
        const statKey = `${mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
        stats[rel] = statKey;
        const sameStat = previousStats?.[rel] === statKey && typeof previousFiles?.[rel] === 'string';
        if (sameStat && reuseStable) {
          // File timestamps can lag briefly on some filesystems (and are
          // truncated by millisecond math), so only trust stat identity once
          // the previous snapshot is older than the stability window.
          files[rel] = previousFiles[rel];
          continue;
        }
        // A matching stat identity is only trusted after the stability window;
        // inside it (or on any stat change) hash the actual content.
        files[rel] = `${mode}:${hashManifestFile(full)}`;
      }
    }
    return { files, stats };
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
    if (!Object.hasOwn(next, file)) deleted.push(file);
  }
  return { changed: changed.sort(), deleted: deleted.sort() };
}

function syncCacheFile(configDir) {
  return path.join(configDir, 'remote-sync-cache.json');
}

function syncCacheStore(configDir) {
  return createJsonStore({
    file: syncCacheFile(configDir),
    version: 1,
    defaults: { version: 1, entries: {} },
    validate(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
        throw Object.assign(new Error('同步缓存文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return { version: 1, entries: raw.entries };
    },
  });
}

async function loadSyncCache(configDir) {
  if (!configDir) return null;
  try {
    return await syncCacheStore(configDir).read();
  } catch {
    return { version: 1, entries: {} };
  }
}

async function saveSyncCacheEntry(configDir, key, entry) {
  if (!configDir) return;
  try {
    await syncCacheStore(configDir).update((current) => {
      current.entries[key] = entry;
      return current;
    });
  } catch { /* cache is best-effort */ }
}

function workspaceTargetSignature(workspace) {
  const remote = workspace.remote || {};
  return [
    workspace.id, remote.kind || '', remote.host || '', remote.container || '',
    remote.user || '', remote.port || '', remote.identityFile || '',
  ].join('\u0000');
}

function syncCacheKey(workspace, localPath, remotePath) {
  return crypto.createHash('sha256')
    .update(`${workspaceTargetSignature(workspace)}\u0000${localPath}\u0000${remotePath}`)
    .digest('hex').slice(0, 32);
}

function markerPathFor(workspace, remotePath) {
  const remote = workspace.remote || {};
  const target = [remote.kind || '', remote.host || '', remote.container || '', remote.user || '', remote.port || '', remote.identityFile || ''].join('\u0000');
  const destinationKey = crypto.createHash('sha256')
    .update(`${target}\u0000${remotePath}`)
    .digest('hex').slice(0, 32);
  return `/tmp/.agentsplit-sync-${destinationKey}.marker`;
}

async function readRemoteMarker(workspace, remotePath, markerPath, env, execute, previousId) {
  if (!/^[a-f0-9]{24}$/.test(previousId)) return '';
  const script = [
    `[ -d ${shellQuote(remotePath)} ] || exit 0`,
    `[ -d ${shellQuote(path.posix.join(remotePath, '.agentsplit-sync-' + previousId))} ] || exit 0`,
    `cat -- ${shellQuote(markerPath)} 2>/dev/null || true`,
  ].join(' && ');
  const result = await execute(workspace.remote, script, {
    env, timeout: 10000, maxBuffer: 4096,
  });
  if (!result.ok) throw createProtocolError('REMOTE_SYNC_MARKER_FAILED', '无法读取远端同步标记，请重试', 502);
  return String(result.stdout || '').trim().slice(0, 128);
}

async function buildArchive(localPath, { mode, git, env }) {
  if (mode === 'git') {
    const archive = await captureBinary('git', ['-C', localPath, 'archive', '--format=tar.gz', git.commit], { env });
    return { archive, source: 'git', commit: git.commit, dirty: false };
  }
  const excludes = WORKTREE_EXCLUDES.map((pattern) => `--exclude=${pattern}`);
  const archive = await captureBinary('tar', ['-czf', '-', ...excludes, '-C', localPath, '.'], { env });
  return { archive, source: 'worktree', commit: git.isRepo ? git.commit : null, dirty: git.isRepo ? git.dirty : true };
}

const SAFE_RM_FUNCTION = `ag_safe_rm() {
  for _p in "$@"; do
    _a=\${_p%/*}
    [ "$_a" = "$_p" ] && _a=.
    while [ "$_a" != "." ] && [ "$_a" != "/" ]; do
      [ ! -L "$_a" ] || return 1
      _n=\${_a%/*}
      [ "$_n" = "$_a" ] && break
      _a=\${_n:-.}
    done
    rm -f -- "$_p" || return 1
  done
}`;

function buildRemoteSyncScript(remotePath, { extract, deletes, markerPath, markerId, pending, previousId }) {
  const parts = [];
  if (pending) parts.push("printf '%s\\n' " + shellQuote(pending) + ' > ' + shellQuote(markerPath));
  else parts.push('rm -f -- ' + shellQuote(markerPath));
  parts.push(`mkdir -p -- ${shellQuote(remotePath)}`);
  parts.push(`command -v tar >/dev/null 2>&1 || { printf '%s\\n' 'remote tar not found' >&2; exit 127; }`);
  let prefix = '';
  if (deletes.length) {
    const safeDeletes = deletes.map(safeRelativeSyncPath).filter(Boolean);
    if (safeDeletes.length === deletes.length) {
      prefix = `${SAFE_RM_FUNCTION}\n`;
      parts.push(`cd -- ${shellQuote(remotePath)} && ag_safe_rm ${safeDeletes.map(shellQuote).join(' ')}`);
      const parentDirs = new Set();
      for (const file of safeDeletes) {
        let dir = path.posix.dirname(file);
        while (dir && dir !== '.' && dir !== '/') {
          parentDirs.add(dir);
          dir = path.posix.dirname(dir);
        }
      }
      if (parentDirs.size) {
        const ordered = [...parentDirs].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
        parts.push(`cd -- ${shellQuote(remotePath)} && { rmdir -- ${ordered.map(shellQuote).join(' ')} 2>/dev/null || true; }`);
      }
    }
  }
  if (extract) parts.push(`tar -xzf - -C ${shellQuote(remotePath)}`);
  // An empty directory ties the marker to this copy of the checkout. Never
  // overwrite a project file or recursively remove an unexpected directory.
  if (markerPath && markerId) {
    const stamp = (id) => shellQuote(path.posix.join(remotePath, '.agentsplit-sync-' + id));
    parts.push('mkdir -- ' + stamp(markerId));
    parts.push(`printf '%s\\n' ${shellQuote(markerId)} > ${shellQuote(markerPath)}`);
    if (/^[a-f0-9]{24}$/.test(previousId)) {
      parts.push('{ rmdir -- ' + stamp(previousId) + ' 2>/dev/null || true; }');
    }
  }
  return `${prefix}${parts.join(' && ')}`;
}

// Validate all commands before touching the destination. Only the final batch
// receives the archive and publishes the new marker.
function syncScripts(remotePath, deletes, options) {
  const scripts = [];
  function append(batch, last) {
    const script = buildRemoteSyncScript(remotePath, {
      ...options, deletes: batch, extract: last && options.extract, markerId: last ? options.markerId : '',
    });
    if (script.length <= MAX_REMOTE_SYNC_SCRIPT_CHARS) {
      scripts.push(script);
      return;
    }
    if (batch.length < 2) throw createProtocolError('REMOTE_SYNC_COMMAND_TOO_LONG', '远端同步脚本超过安全长度上限', 400);
    const middle = Math.floor(batch.length / 2);
    append(batch.slice(0, middle), false);
    append(batch.slice(middle), last);
  }
  for (let i = 0; i < Math.max(1, deletes.length); i += MAX_INCREMENTAL_DELETED) {
    const end = i + MAX_INCREMENTAL_DELETED;
    append(deletes.slice(i, end), end >= deletes.length);
  }
  return scripts;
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
  queueTimeoutMs = 30000, signal, destinationLocked = false,
}, execute = runRemote) {
  assertRemoteExecutable(workspace);
  const resolvedLocal = cleanLocalProjectPath(localPath);
  const fallbackRemote = workspace.remoteProjectPath || '';
  const resolvedRemote = cleanRemoteProjectPath(remotePath, { fallback: fallbackRemote });
  const archiveSource = cleanSyncSource(source);
  const queuedAt = Date.now();
  const releaseDestination = destinationLocked ? null : await acquireRemoteDestinationLock(workspace, resolvedRemote, { queueTimeoutMs, signal });
  const lockWaitMs = Date.now() - queuedAt;
  let lease = null;
  let activity = null;
  const started = Date.now();
  try {
    lease = await acquireRemoteSlot(workspace.id, workspace.maxConcurrent || 1, { queueTimeoutMs: Math.max(0, queueTimeoutMs - lockWaitMs), signal });
    lease.queuedMs += lockWaitMs;
    activity = beginRemoteActivity(workspace.id, { kind: 'sync', role: workspace.role });
    const git = await gitInfo(resolvedLocal);
    const wantsWorktree = archiveSource === 'worktree' || (archiveSource !== 'auto' && archiveSource !== 'git');
    if (archiveSource === 'git' && !git.isRepo) {
      throw createProtocolError('REMOTE_SYNC_NOT_GIT', '所选本地目录不是 Git 仓库，无法使用 git 归档', 400);
    }
    let mode = git.isRepo && !git.dirty && !wantsWorktree ? 'git' : 'worktree';
    const cache = await loadSyncCache(configDir);
    const key = syncCacheKey(workspace, resolvedLocal, resolvedRemote);
    const markerPath = markerPathFor(workspace, resolvedRemote);
    let previous = cache?.entries?.[key] || null;
    let recovering = false;
    if (incremental === true && previous) {
      if (!previous.marker) {
        previous = null;
      } else {
        const remoteMarker = await readRemoteMarker(workspace, resolvedRemote, markerPath, env, execute, previous.marker);
        recovering = remoteMarker === 'pending-' + previous.marker;
        if (!recovering && remoteMarker !== previous.marker) previous = null;
      }
    }
    let archive = null;
    let commit = git.isRepo ? git.commit : null;
    let dirty = mode === 'worktree' ? (git.isRepo ? git.dirty : true) : false;
    let changedFiles = [];
    let deletedFiles = [];
    let incrementalUsed = false;
    const manifest = mode === 'worktree' ? collectManifest(resolvedLocal, previous) : null;
    let skipped = false;

    if (incremental === true && previous) {
      if (mode === 'git' && previous.mode === 'git' && previous.commit && git.commit) {
        if (previous.commit === git.commit) {
          skipped = !recovering;
        } else {
          try {
            const diff = await gitDiffChanged(resolvedLocal, previous.commit, git.commit);
            changedFiles = diff.changed;
            deletedFiles = diff.deleted;
            if (!recovering && diff.changed.length <= MAX_INCREMENTAL_CHANGED) {
              archive = changedFiles.length
                ? await captureBinary('git', ['-C', resolvedLocal, '--literal-pathspecs', 'archive', '--format=tar.gz', git.commit, '--', ...changedFiles], { env })
                : Buffer.alloc(0);
              incrementalUsed = true;
            }
          } catch (error) {
            if (recovering) throw error;
            incrementalUsed = false;
            archive = null;
          }
        }
      } else if (mode === 'worktree' && previous.mode === 'worktree' && previous.manifest && typeof previous.manifest === 'object') {
        if (manifest) {
          const diff = diffManifests(previous.manifest, manifest.files);
          changedFiles = diff.changed;
          deletedFiles = diff.deleted;
          if (!changedFiles.length && !deletedFiles.length) {
            skipped = !recovering;
          } else if (!recovering && changedFiles.length <= MAX_INCREMENTAL_CHANGED) {
            const safeChanged = changedFiles.map(safeRelativeSyncPath).filter(Boolean);
            if (safeChanged.length === changedFiles.length) {
              archive = safeChanged.length
                ? await captureBinary('tar', ['-czf', '-', '-C', resolvedLocal, '--', ...safeChanged], { env })
                : Buffer.alloc(0);
              incrementalUsed = true;
            }
          }
        }
      }
    }

    if (recovering && (mode !== previous.mode || (mode === 'worktree' && !manifest))) {
      throw createProtocolError('REMOTE_SYNC_RECOVERY_FAILED', '上次同步未完成，请恢复原同步模式及可读取的项目清单后重试', 409);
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
        archiveInfo = await buildArchive(resolvedLocal, { mode, git, env });
      } catch (error) {
        if (error?.status) throw error;
        throw createProtocolError('REMOTE_SYNC_ARCHIVE_FAILED', `本地快照创建失败：${error?.message || error}`, 500);
      }
      archive = archiveInfo.archive;
      mode = archiveInfo.source;
      commit = archiveInfo.commit;
      dirty = archiveInfo.dirty;
    }
    // Never publish a manifest captured only after tar finished.
    if (manifest && !isDeepStrictEqual(manifest, collectManifest(resolvedLocal))) {
      throw createProtocolError('REMOTE_SYNC_SOURCE_CHANGED', '归档期间项目文件发生变化，请重试同步', 409);
    }
    if (archive.length > MAX_ARCHIVE_BYTES) throw archiveTooLargeError();
    const deletes = deletedFiles.map(safeRelativeSyncPath).filter(Boolean);
    if (deletes.length !== deletedFiles.length) {
      throw createProtocolError('REMOTE_SYNC_INVALID_PATH', '增量同步包含无法安全表示的远端路径，已取消本次同步', 400);
    }
    const markerId = crypto.randomBytes(12).toString('hex');
    // Only an upload based on a usable snapshot can replay its deletions.
    const canReplay = incremental === true && previous?.mode === mode &&
      (mode === 'git' ? previous.commit : previous.manifest && manifest);
    const scripts = syncScripts(resolvedRemote, deletes, {
      extract: archive.length > 0, markerPath, markerId, previousId: previous?.marker,
      pending: canReplay ? 'pending-' + previous.marker : '',
    });
    let result;
    for (const [index, script] of scripts.entries()) {
      result = await execute(workspace.remote, script, {
        env, input: index === scripts.length - 1 ? archive : Buffer.alloc(0),
        timeout: REMOTE_EXTRACT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024,
      });
      if (!result.ok) break;
    }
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
      deletedFiles: incrementalUsed || deletes.length ? deletes.length : null,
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
        marker: markerId,
        updatedAt: Date.now(),
      };
      if (mode === 'worktree' && manifest) {
        nextEntry.manifest = manifest.files;
        nextEntry.stats = manifest.stats;
      }
      await saveSyncCacheEntry(configDir, key, nextEntry);
    }
    return base;
  } catch (error) {
    if (activity) finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: null, error: error?.message || String(error) });
    throw error;
  } finally {
    lease?.release();
    releaseDestination?.();
  }
}

async function validateExtractedTree(root) {
  const stack = [''];
  let files = 0;
  let bytes = 0;
  while (stack.length) {
    const relDir = stack.pop();
    const entries = await fsp.readdir(path.join(root, relDir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw createProtocolError('REMOTE_ARCHIVE_UNSAFE', `远端归档包含符号链接：${rel.slice(0, 120)}`, 400);
      }
      if (entry.isDirectory()) {
        stack.push(rel);
        continue;
      }
      if (!entry.isFile()) {
        throw createProtocolError('REMOTE_ARCHIVE_UNSAFE', `远端归档包含不支持的条目类型：${rel.slice(0, 120)}`, 400);
      }
      files += 1;
      const stat = await fsp.lstat(path.join(root, rel));
      bytes += stat.size;
      if (files > MAX_FETCH_FILES || bytes > MAX_FETCH_EXTRACTED_BYTES) {
        throw createProtocolError('REMOTE_FETCH_TOO_LARGE', '远端归档展开后超过大小或文件数上限', 413);
      }
    }
  }
  return { files, bytes };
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
  let stageDir = null;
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
    await fsp.writeFile(archiveFile, result.stdout);
    const listed = await runCommandCapture('tar', ['-tzf', archiveFile], { env, timeoutMs: 60000, maxBuffer: 8 * 1024 * 1024 });
    const entries = String(listed.stdout || '').split(/\r?\n/).filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry) || entry.split('/').includes('..')) {
        throw createProtocolError('REMOTE_ARCHIVE_UNSAFE', `远端归档包含不安全路径：${entry.slice(0, 120)}`, 400);
      }
    }
    const verbose = await runCommandCapture('tar', ['-tvzf', archiveFile], { env, timeoutMs: 60000, maxBuffer: 8 * 1024 * 1024 });
    const typedEntries = String(verbose.stdout || '').split(/\r?\n/).filter(Boolean);
    const unsafeEntry = typedEntries.find((line) => !/^[-d]/.test(line));
    if (unsafeEntry) {
      throw createProtocolError('REMOTE_ARCHIVE_UNSAFE', `远端归档包含链接或特殊条目：${unsafeEntry.slice(0, 120)}`, 400);
    }
    stageDir = fs.mkdtempSync(path.join(path.dirname(resolvedLocal), '.agentsplit-fetch-'));
    await runCommandCapture('tar', ['-xzf', archiveFile, '-C', stageDir], { env, timeoutMs: 60000, maxBuffer: 2 * 1024 * 1024 });
    const extracted = await validateExtractedTree(stageDir);
    await fsp.cp(stageDir, resolvedLocal, { recursive: true, force: true });
    const fileCount = extracted.files;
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
    if (stageDir) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    lease.release();
  }
}
