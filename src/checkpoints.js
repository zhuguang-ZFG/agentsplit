import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveCommandInvocation, runCommandCapture } from './command-launch.js';
import { findGitRootUp } from './workspace.js';
import { serializeFileMutation } from './file-store.js';
import { openVerifiedRegularFile } from './project-files.js';

/**
 * 开发检查点：保存 HEAD 基线引用 + 当时工作区中已修改/未跟踪文件的内容快照。
 * 恢复时对比「检查点当时变更 ∪ 当前变更」，干净文件从 HEAD 基线还原，
 * 检查点之后新增的文件标记为移除候选。绝不 reset / clean / 改写暂存区。
 */
const MAX_CHECKPOINTS = 20;
const MAX_STORE_BYTES = 200 * 1024 * 1024;
const MAX_OVERLAY_FILES = 400;
const MAX_OVERLAY_BYTES = 40 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BASELINE_ENTRIES = 20000;
const MAX_RESTORE_FILES = 200;
const MAX_PREVIEW_CHARS = 12000;
const MAX_COMPARE_FILES = 200;
const ID_RE = /^[a-f0-9]{32}$/;
const HASH_RE = /^[a-f0-9]{40,64}$/;

const error = (status, message, code) => Object.assign(new Error(message), { status, code });
const isWin = process.platform === 'win32';
const normPath = (value) => (isWin ? String(value).toLowerCase() : String(value));

function fallbackRun(command, args, options) {
  // Route through the shared launcher so Windows .cmd/.bat Git shims work.
  return runCommandCapture(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function gitEnv(env) {
  return { ...(env || process.env), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
}

async function gitText(root, run, env, args) {
  const command = String(env?.AGENTSPLIT_GIT || 'git');
  try {
    const result = await (typeof run === 'function' ? run : fallbackRun)(command, args, {
      cwd: root,
      env: gitEnv(env),
      timeout: 20000,
    });
    return String(result?.stdout ?? '');
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || '').trim().split(/\r?\n/).slice(-2).join(' | ');
    throw error(Number(err?.status) || 400, `Git 读取失败：${detail || '未知错误'}`, 'GIT_FAILED');
  }
}

/** 二进制安全的 Git 读取（只用于读取已校验的 blob 内容，不使用注入的 run）。 */
function gitBinary(root, env, args, { maxBytes = MAX_FILE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const command = String(env?.AGENTSPLIT_GIT || 'git');
    const childEnv = gitEnv(env);
    const invocation = resolveCommandInvocation(command, args, { env: childEnv });
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: root,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      reject(error(400, `无法运行 Git：${err.message}`, 'GIT_UNAVAILABLE'));
      return;
    }
    const chunks = [];
    let total = 0;
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(error(504, 'Git 读取超时', 'GIT_TIMEOUT'));
    }, 20000);
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        child.kill();
        finish(error(413, '基线文件超过大小上限', 'SIZE_LIMIT'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(error(400, `无法运行 Git：${err.message}`, 'GIT_UNAVAILABLE')));
    child.on('close', (code) => {
      if (code === 0) finish(null, Buffer.concat(chunks));
      else finish(error(400, `读取 Git 基线失败：${stderr.trim().split(/\r?\n/).slice(-2).join(' | ') || `退出码 ${code}`}`, 'GIT_FAILED'));
    });
  });
}

async function repo(rawPath, defaultCwd) {
  const target = path.resolve(String(rawPath || defaultCwd || '.'));
  const stat = await fs.stat(target).catch(() => null);
  if (!stat?.isDirectory()) throw error(400, '工程目录不存在', 'INVALID_PATH');
  const found = findGitRootUp(target);
  if (!found) throw error(400, '此目录不属于 Git 工作区', 'NOT_GIT');
  const real = await fs.realpath(found);
  const st = await fs.stat(real).catch(() => null);
  if (!st?.isDirectory()) throw error(400, '无法解析工作区根目录', 'INVALID_PATH');
  return { root: real, key: crypto.createHash('sha256').update(normPath(real)).digest('hex') };
}

function storageRoot(configDir) {
  if (!configDir) throw error(500, '检查点存储未配置', 'CONFIG_REQUIRED');
  return path.join(path.resolve(configDir), 'checkpoints-v1');
}

function repoDir(ctx, configDir) {
  return path.join(storageRoot(configDir), ctx.key);
}

function safeRelative(value) {
  const raw = String(value ?? '');
  if (!raw || /[\0\r\n]/.test(raw) || (!isWin && raw.includes('\\')) || (isWin && /:|[. ](?:[\\/]|$)/.test(raw))) {
    throw error(400, '拒绝不安全的文件路径', 'UNSAFE_PATH');
  }
  const p = raw.replaceAll('\\', '/');
  const parts = p.split('/');
  if (p.startsWith('/') || /^[a-z]:/i.test(p) || parts.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    throw error(400, '拒绝不安全的文件路径', 'UNSAFE_PATH');
  }
  return p;
}

function within(root, abs) {
  const rel = path.relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel) && rel !== '..');
}

/** 逐段 lstat，拒绝符号链接 / junction / 特殊文件与越界路径。 */
async function checkedPath(root, rel, { allowMissing = true } = {}) {
  const clean = safeRelative(rel);
  const abs = path.resolve(root, ...clean.split('/'));
  if (!within(root, abs) || normPath(abs) === normPath(root)) throw error(400, '路径超出工作区', 'UNSAFE_PATH');
  const parts = clean.split('/');
  let cursor = root;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    const st = await fs.lstat(cursor).catch((e) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : Promise.reject(e)));
    if (!st) {
      if (!allowMissing) throw error(404, `文件不存在：${clean}`, 'NOT_FOUND');
      return abs;
    }
    if (st.isSymbolicLink()) throw error(400, `不支持符号链接或联接：${clean}`, 'UNSAFE_PATH');
    if (st.isBlockDevice() || st.isCharacterDevice() || st.isFIFO() || st.isSocket()) throw error(400, `不支持特殊文件：${clean}`, 'UNSAFE_PATH');
    if (i < parts.length - 1 && !st.isDirectory()) throw error(400, `路径包含非目录：${clean}`, 'UNSAFE_PATH');
  }
  return abs;
}

async function readWorkingFile(root, rel) {
  const abs = await checkedPath(root, rel);
  const st = await fs.lstat(abs).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (!st) return { exists: false, hash: null, size: 0, mode: null };
  if (st.isSymbolicLink()) throw error(400, `不支持符号链接或联接：${rel}`, 'UNSAFE_PATH');
  if (!st.isFile()) return { exists: false, hash: null, size: 0, mode: null, unsupported: true };
  if (st.size > MAX_FILE_BYTES) return { exists: false, hash: null, size: st.size, mode: null, unsupported: true };
  // Open and read through the verified handle so a symlink/junction swap
  // between the lstat above and the read cannot redirect us outside the repo.
  let opened;
  try {
    opened = await openVerifiedRegularFile(abs, { rootReal: root });
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, hash: null, size: 0, mode: null };
    if (err?.code === 'INVALID_FILE' && /符号链接|超出工程范围/.test(err.message || '')) {
      throw error(400, `不支持符号链接或联接：${rel}`, 'UNSAFE_PATH');
    }
    throw err;
  }
  try {
    const stat = opened.stat;
    if (stat.size > MAX_FILE_BYTES) return { exists: false, hash: null, size: stat.size, mode: null, unsupported: true };
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await opened.handle.read(buffer, offset, stat.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const bytes = offset === stat.size ? buffer : buffer.subarray(0, offset);
    return {
      exists: true,
      bytes,
      hash: crypto.createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      mode: (stat.mode & 0o777) || 0o644,
    };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function headState(root, run, env) {
  let commit = '';
  try {
    commit = (await gitText(root, run, env, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  } catch {
    commit = '';
  }
  if (!HASH_RE.test(commit)) commit = '';
  let branch = '';
  if (commit) {
    branch = (await gitText(root, run, env, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim().slice(0, 200);
    if (branch === 'HEAD') branch = '(detached)';
  }
  return { commit, branch };
}

/** 解析 `git status --porcelain=v1 -z`；返回路径 → 检查点当时的工作区状态。 */
async function statusEntries(root, run, env) {
  const out = await gitText(root, run, env, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = new Map();
  const fields = out.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3);
    entries.set(rel, { xy });
    if (/[RC]/.test(xy)) {
      const oldPath = fields[i + 1];
      if (oldPath) entries.set(oldPath, { xy: 'R_OLD' });
      i += 1;
    }
  }
  return entries;
}

async function baselineFromHead(root, run, env, commit) {
  const entries = [];
  if (!commit) return { entries, skipped: 0 };
  const out = await gitText(root, run, env, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  let skipped = 0;
  for (const row of out.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, hash] = row.slice(0, tab).split(' ');
    const file = row.slice(tab + 1);
    if (type !== 'blob' || !HASH_RE.test(hash || '')) {
      skipped += 1; // gitlink / 子模块 / 符号链接(120000) 不纳入基线
      continue;
    }
    if (mode === '120000') {
      skipped += 1;
      continue;
    }
    let rel;
    try {
      rel = safeRelative(file);
    } catch {
      skipped += 1;
      continue;
    }
    entries.push({ path: rel, hash, mode: mode === '100755' ? 0o755 : 0o644 });
    if (entries.length > MAX_BASELINE_ENTRIES) throw error(413, `基线文件数超过 ${MAX_BASELINE_ENTRIES}，无法创建检查点`, 'BASELINE_LIMIT');
  }
  return { entries, skipped };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    throw error(500, `检查点数据损坏或不可读：${path.basename(file)}`, 'CORRUPT');
  }
}

function validateManifest(value) {
  const bad = () => error(500, '检查点数据无效，已拒绝使用', 'CORRUPT');
  if (!value || typeof value !== 'object' || value.version !== 2) throw bad();
  if (!ID_RE.test(String(value.id || ''))) throw bad();
  if (typeof value.label !== 'string' || !value.label) throw bad();
  if (typeof value.createdAt !== 'string') throw bad();
  if (value.head && !HASH_RE.test(String(value.head))) throw bad();
  if (!Array.isArray(value.files)) throw bad();
  const slots = new Set();
  const paths = new Set();
  for (const item of value.files) {
    if (!item || typeof item !== 'object') throw bad();
    let rel;
    try {
      rel = safeRelative(item.path);
    } catch {
      throw bad();
    }
    if (paths.has(normPath(rel))) throw bad();
    paths.add(normPath(rel));
    if (item.state !== 'file' && item.state !== 'absent') throw bad();
    if (!Number.isInteger(item.slot) || item.slot < 0) throw bad();
    if (slots.has(item.slot)) throw bad();
    slots.add(item.slot);
    if (item.state === 'file') {
      if (!/^[a-f0-9]{64}$/.test(String(item.hash || ''))) throw bad();
      if (!Number.isInteger(item.size) || item.size < 0 || item.size > MAX_FILE_BYTES) throw bad();
    }
    if (item.mode != null && (!Number.isInteger(item.mode) || item.mode < 0 || item.mode > 0o777)) throw bad();
  }
  if (typeof value.baselineHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.baselineHash)) throw bad();
  return value;
}

async function loadCheckpoint(ctx, configDir, id) {
  if (!ID_RE.test(String(id || ''))) throw error(400, '检查点编号无效', 'INVALID_ID');
  const dir = path.join(repoDir(ctx, configDir), id);
  const st = await fs.stat(dir).catch(() => null);
  if (!st?.isDirectory()) throw error(404, '检查点不存在或已删除', 'NOT_FOUND');
  const manifest = validateManifest(await readJsonFile(path.join(dir, 'manifest.json')));
  if (manifest.id !== id) throw error(500, '检查点编号不匹配', 'CORRUPT');
  const baselineText = await fs.readFile(path.join(dir, 'baseline.json'), 'utf8').catch(() => {
    throw error(500, '检查点基线缺失', 'CORRUPT');
  });
  if (sha256(baselineText) !== manifest.baselineHash) throw error(500, '检查点基线校验失败', 'CORRUPT');
  let baseline;
  try {
    baseline = JSON.parse(baselineText);
  } catch {
    throw error(500, '检查点基线损坏', 'CORRUPT');
  }
  if (!baseline || !Array.isArray(baseline.entries)) throw error(500, '检查点基线损坏', 'CORRUPT');
  const baseMap = new Map();
  for (const entry of baseline.entries) {
    let rel;
    try {
      rel = safeRelative(entry?.path);
    } catch {
      throw error(500, '检查点基线损坏', 'CORRUPT');
    }
    if (!HASH_RE.test(String(entry.hash || ''))) throw error(500, '检查点基线损坏', 'CORRUPT');
    baseMap.set(normPath(rel), { path: rel, hash: String(entry.hash), mode: entry.mode === 0o755 ? 0o755 : 0o644 });
  }
  return { dir, manifest, baseline: { head: baseline.head || '', branch: baseline.branch || '', entries: baseMap } };
}

async function readOverlay(dir, item) {
  if (item.state !== 'file') return null;
  const bytes = await fs.readFile(path.join(dir, `${item.slot}.bin`)).catch(() => {
    throw error(500, `检查点内容缺失：${item.path}`, 'CORRUPT');
  });
  if (bytes.length !== item.size || crypto.createHash('sha256').update(bytes).digest('hex') !== item.hash) {
    throw error(500, `检查点内容校验失败：${item.path}`, 'CORRUPT');
  }
  return bytes;
}

async function readBaselineBlob(root, env, entry) {
  const bytes = await gitBinary(root, env, ['cat-file', 'blob', entry.hash], { maxBytes: MAX_FILE_BYTES });
  const actual = crypto.createHash(entry.hash.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (actual !== entry.hash) throw error(500, `Git 基线对象校验失败：${entry.path}`, 'CORRUPT');
  return bytes;
}

async function listCheckpoints(ctx, configDir) {
  const dir = repoDir(ctx, configDir);
  const names = await fs.readdir(dir).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)));
  const loaded = await Promise.all(names.filter((name) => ID_RE.test(name)).map(async (name) => {
    try {
      const manifest = validateManifest(await readJsonFile(path.join(dir, name, 'manifest.json')));
      return {
        id: manifest.id,
        label: manifest.label,
        createdAt: manifest.createdAt,
        files: manifest.files.length,
        bytes: manifest.bytes || 0,
        head: manifest.head || null,
        branch: manifest.branch || '',
      };
    } catch {
      // 损坏条目在列表中忽略，避免整体不可用
      return null;
    }
  }));
  return loaded.filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function storeUsage(dir) {
  let bytes = 0;
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!ID_RE.test(name)) continue;
    const st = await fs.stat(path.join(dir, name, 'manifest.json')).catch(() => null);
    if (!st?.isFile()) continue;
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(dir, name, 'manifest.json'), 'utf8'));
      bytes += Number(manifest.bytes) || 0;
    } catch {
      // 忽略损坏条目
    }
  }
  return bytes;
}

async function createCheckpoint(ctx, configDir, label, run, env) {
  const cleanLabel = String(label ?? '').trim().slice(0, 80);
  if (!cleanLabel) throw error(400, '请填写检查点名称', 'LABEL_REQUIRED');
  const head = await headState(ctx.root, run, env);
  const status = await statusEntries(ctx.root, run, env);
  if (status.size > MAX_OVERLAY_FILES) throw error(413, `变更文件过多（${status.size}），单个检查点最多 ${MAX_OVERLAY_FILES} 个`, 'ITEM_LIMIT');
  const baseline = await baselineFromHead(ctx.root, run, env, head.commit);
  const files = [];
  let total = 0;
  for (const rel of status.keys()) {
    const slot = files.length;
    const safe = safeRelative(rel);
    const state = await readWorkingFile(ctx.root, safe);
    if (state.unsupported) throw error(413, `不支持或过大的文件：${safe}（单文件上限 2 MiB）`, 'FILE_LIMIT');
    if (state.exists) {
      total += state.size;
      if (total > MAX_OVERLAY_BYTES) throw error(413, '检查点内容超过 40 MiB 上限', 'SIZE_LIMIT');
      files.push({ path: safe, state: 'file', hash: state.hash, size: state.size, mode: state.mode, slot, bytes: state.bytes });
    } else {
      files.push({ path: safe, state: 'absent', slot, mode: null });
    }
  }
  const dir = repoDir(ctx, configDir);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = await listCheckpoints(ctx, configDir);
  if (existing.length >= MAX_CHECKPOINTS) throw error(413, `检查点数量已达上限（${MAX_CHECKPOINTS}），请先删除旧检查点`, 'STORE_LIMIT');
  if ((await storeUsage(dir)) + total > MAX_STORE_BYTES) throw error(413, '检查点存储空间已达上限，请先删除旧检查点', 'STORE_LIMIT');
  const id = crypto.randomBytes(16).toString('hex');
  const temp = path.join(dir, `.tmp-${id}`);
  await fs.mkdir(temp, { mode: 0o700 });
  try {
    for (const item of files) {
      if (item.state === 'file') await fs.writeFile(path.join(temp, `${item.slot}.bin`), item.bytes, { flag: 'wx', mode: 0o600 });
    }
    const baselineText = JSON.stringify({ head: head.commit, branch: head.branch, entries: baseline.entries });
    await fs.writeFile(path.join(temp, 'baseline.json'), baselineText, { flag: 'wx', mode: 0o600 });
    const manifest = {
      version: 2,
      id,
      label: cleanLabel,
      createdAt: new Date().toISOString(),
      head: head.commit,
      branch: head.branch,
      baselineHash: sha256(baselineText),
      baselineCount: baseline.entries.length,
      skippedBaseline: baseline.skipped,
      bytes: total,
      files: files.map(({ path: rel, state, hash, size, mode, slot: s }) => ({ path: rel, state, hash, size, mode, slot: s })),
    };
    await fs.writeFile(path.join(temp, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, path.join(dir, id));
    return {
      id,
      label: cleanLabel,
      createdAt: manifest.createdAt,
      files: files.length,
      bytes: total,
      head: head.commit,
      branch: head.branch,
      baselineFiles: baseline.entries.length,
    };
  } catch (err) {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// Keep terminators so restoring one block preserves CRLF and final newlines.
function splitLines(bytes) {
  return bytes.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) || [];
}

function listHunks(current, saved) {
  if (!current || !saved || [current, saved].some((b) => b.length > MAX_PREVIEW_CHARS || b.includes(0) || !Buffer.from(b.toString('utf8')).equals(b))) return [];
  const a = splitLines(current);
  const b = splitLines(saved);
  const width = b.length + 1;
  // Bound the LCS matrix; oversized/binary changes still support whole-file restore.
  if ((a.length + 1) * width > 500000) return [];
  const lengths = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const k = i * width + j;
      lengths[k] = a[i] === b[j] ? 1 + lengths[k + width + 1] : Math.max(lengths[k + width], lengths[k + 1]);
    }
  }
  const blocks = [];
  let block;
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) { i++; j++; block = null; continue; }
    if (!block) {
      block = { start: i, removed: [], added: [] };
      blocks.push(block);
    }
    const k = i * width + j;
    if (j === b.length || (i < a.length && lengths[k + width] >= lengths[k + 1])) block.removed.push(a[i++]);
    else block.added.push(b[j++]);
  }
  return blocks;
}

function textOf(bytes) {
  if (!bytes) return '';
  if (bytes.includes(0)) return '[二进制文件；不显示内容]';
  return bytes.toString('utf8').slice(0, MAX_PREVIEW_CHARS);
}

/**
 * 对比检查点状态与当前工作区：
 * 路径集合 = 检查点当时变更 ∪ 当前变更（干净文件从 HEAD 基线还原）。
 */
async function diffCheckpoint(ctx, configDir, id, run, env, { compareTo } = {}) {
  const target = await loadCheckpoint(ctx, configDir, id);
  const other = compareTo ? await loadCheckpoint(ctx, configDir, compareTo) : null;
  if (other && (other.manifest.head || '') !== (target.manifest.head || '')) {
    throw error(409, '两个检查点基于不同的 HEAD，无法逐文件对比内容', 'HEAD_MISMATCH');
  }
  const overlay = new Map(target.manifest.files.map((item) => [normPath(item.path), item]));
  const otherOverlay = other ? new Map(other.manifest.files.map((item) => [normPath(item.path), item])) : null;
  let current = new Map();
  let headNow = null;
  if (!other) {
    current = await statusEntries(ctx.root, run, env);
    headNow = await headState(ctx.root, run, env);
  }
  const display = new Map();
  const paths = new Set([...overlay.keys()]);
  for (const item of overlay.values()) display.set(normPath(item.path), item.path);
  for (const key of current.keys()) {
    paths.add(normPath(key));
    if (!display.has(normPath(key))) display.set(normPath(key), key);
  }
  if (otherOverlay) {
    for (const item of otherOverlay.values()) {
      paths.add(normPath(item.path));
      if (!display.has(normPath(item.path))) display.set(normPath(item.path), item.path);
    }
  }
  const describe = async (key) => {
    const item = overlay.get(key);
    const otherItem = otherOverlay?.get(key);
    const rel = item?.path || otherItem?.path || display.get(key) || key;
    let checkpointBytes;
    let checkpointExists;
    if (item) {
      checkpointBytes = await readOverlay(target.dir, item);
      checkpointExists = Boolean(checkpointBytes);
    } else {
      const base = target.baseline.entries.get(key);
      checkpointBytes = base ? await readBaselineBlob(ctx.root, env, base) : null;
      checkpointExists = Boolean(checkpointBytes);
    }
    let otherBytes = checkpointBytes;
    let otherExists = checkpointExists;
    if (other) {
      if (otherItem) {
        otherBytes = await readOverlay(other.dir, otherItem);
        otherExists = Boolean(otherBytes);
      } else {
        const base = other.baseline.entries.get(key);
        otherBytes = base ? await readBaselineBlob(ctx.root, env, base) : null;
        otherExists = Boolean(otherBytes);
      }
    }
    const currentState = other ? null : await readWorkingFile(ctx.root, rel);
    const entry = {
      path: rel,
      before: textOf(checkpointBytes),
      current: other ? textOf(otherBytes) : textOf(currentState?.bytes),
      checkpointExists,
      currentExists: other ? otherExists : Boolean(currentState?.exists),
      currentHash: other ? (otherExists ? crypto.createHash('sha256').update(otherBytes).digest('hex') : null) : (currentState?.hash ?? null),
      fromBaseline: !item && checkpointExists,
      unsupported: Boolean(currentState?.unsupported),
      mode: item?.mode ?? target.baseline.entries.get(key)?.mode ?? null,
    };
    entry.changed = other
      ? checkpointBytes ? !otherBytes || !checkpointBytes.equals(otherBytes) : Boolean(otherBytes)
      : entry.checkpointExists !== entry.currentExists ||
        (entry.checkpointExists && entry.currentHash !== crypto.createHash('sha256').update(checkpointBytes).digest('hex'));
    if (entry.unsupported) entry.changed = true;
    if (!entry.changed) return null;
    if (!other) entry.hunks = listHunks(currentState.bytes, checkpointBytes);
    entry.kind = other
      ? 'modify'
      : !entry.checkpointExists
        ? entry.currentExists
          ? 'remove'
          : 'same'
        : entry.currentExists
          ? 'modify'
          : 'add';
    return entry;
  };

  const changes = [];
  let truncated = false;
  const sortedKeys = [...paths].sort();
  const COMPARE_CONCURRENCY = 8;
  for (let offset = 0; offset < sortedKeys.length; offset += COMPARE_CONCURRENCY) {
    if (changes.length >= MAX_COMPARE_FILES) {
      truncated = true;
      break;
    }
    const batch = sortedKeys.slice(offset, offset + COMPARE_CONCURRENCY);
    const entries = await Promise.all(batch.map((key) => describe(key)));
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry) {
        if (changes.length >= MAX_COMPARE_FILES) {
          truncated = true;
          break;
        }
        changes.push(entry);
      }
      if (changes.length >= MAX_COMPARE_FILES && (i + 1 < entries.length || offset + batch.length < sortedKeys.length)) {
        truncated = true;
        break;
      }
    }
  }
  return {
    checkpoint: {
      id: target.manifest.id,
      label: target.manifest.label,
      createdAt: target.manifest.createdAt,
      head: target.manifest.head,
      branch: target.manifest.branch,
    },
    compareTo: other ? { id: other.manifest.id, label: other.manifest.label } : null,
    head: headNow,
    headChanged: !other && (headNow?.commit || '') !== (target.manifest.head || ''),
    truncated,
    changes,
  };
}

async function restoreCheckpoint(ctx, configDir, id, { files: selected, preview, confirmRemove, hunk }, run, env) {
  const target = await loadCheckpoint(ctx, configDir, id);
  const headNow = await headState(ctx.root, run, env);
  if ((headNow.commit || '') !== (target.manifest.head || '')) {
    throw error(
      409,
      `检查点基于 HEAD ${target.manifest.head ? target.manifest.head.slice(0, 8) : '(无提交)'}，当前为 ${headNow.commit ? headNow.commit.slice(0, 8) : '(无提交)'}。HEAD 已变化，为避免误覆盖已拒绝恢复；请改用对比查看差异。`,
      'HEAD_CHANGED',
    );
  }
  const seen = new Set();
  const list = (Array.isArray(selected) ? selected : []).map(safeRelative).filter((rel) => {
    if (seen.has(normPath(rel))) return false;
    seen.add(normPath(rel));
    return true;
  });
  if (!list.length) throw error(400, '请选择要恢复的文件', 'INVALID_SELECTION');
  if (list.length > MAX_RESTORE_FILES) throw error(413, `单次最多恢复 ${MAX_RESTORE_FILES} 个文件`, 'ITEM_LIMIT');
  const map = preview && typeof preview === 'object' ? preview : null;
  if (!map) throw error(400, '请先预览并确认恢复内容', 'PREVIEW_REQUIRED');
  const overlay = new Map(target.manifest.files.map((item) => [normPath(item.path), item]));
  const current = await statusEntries(ctx.root, run, env);
  const plan = [];
  let totalBytes = 0;
  for (const rel of list) {
    const item = overlay.get(normPath(rel));
    const base = target.baseline.entries.get(normPath(rel));
    // A path absent from both the overlay and HEAD is a removal candidate only
    // when it is still a current Git change and the user explicitly confirms.
    if (!item && !base && !current.has(rel)) throw error(409, `工作区已变化：${rel}，请重新预览`, 'STALE_PREVIEW');
    const live = await readWorkingFile(ctx.root, rel);
    if (live.unsupported) throw error(400, `不支持的文件类型或过大：${rel}`, 'UNSUPPORTED_FILE');
    const has = (key) => Object.prototype.hasOwnProperty.call(map, key);
    const expected = has(rel) ? map[rel] : has(item?.path ?? rel) ? map[item?.path ?? rel] : undefined;
    if (expected === undefined) throw error(400, `预览中缺少文件校验值：${rel}`, 'PREVIEW_REQUIRED');
    const liveHash = live.exists ? live.hash : null;
    if (liveHash !== (expected ?? null)) throw error(409, `预览后文件内容已变化：${rel}，请重新预览后再恢复`, 'STALE_PREVIEW');
    let bytes = item ? await readOverlay(target.dir, item) : base ? await readBaselineBlob(ctx.root, env, base) : null;
    if (!bytes && (!live.exists || !current.has(rel) || confirmRemove !== true)) {
      throw error(400, `移除文件需要单独确认：${rel}`, 'CONFIRM_REMOVE');
    }
    if (hunk !== undefined) {
      const blocks = listHunks(live.bytes, bytes);
      if (list.length !== 1 || !Number.isInteger(hunk) || !blocks[hunk]) throw error(400, '无效的变更块，请重新预览', 'INVALID_HUNK');
      const block = blocks[hunk];
      const lines = splitLines(live.bytes);
      lines.splice(block.start, block.removed.length, ...block.added);
      bytes = Buffer.from(lines.join(''));
    }
    totalBytes += bytes?.length || 0;
    if (totalBytes > MAX_OVERLAY_BYTES) throw error(413, '恢复内容超过上限，请分批恢复', 'SIZE_LIMIT');
    const mode = hunk === undefined ? item?.mode ?? base?.mode ?? 0o644 : live.mode;
    plan.push({ rel, desired: bytes, mode, liveHash });
  }
    const safety = await createCheckpoint(ctx, configDir, `恢复前安全快照 ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`, run, env);
  const restored = [];
  const removed = [];
  const failures = [];
  for (const step of plan) {
    try {
      const abs = await checkedPath(ctx.root, step.rel);
      // Use the same per-file lock as writeProjectFile: the repo directory lock
      // alone does not coordinate with concurrent in-app file saves.
      const outcome = await serializeFileMutation(abs, async () => {
        const live = await readWorkingFile(ctx.root, step.rel);
        if (live.unsupported || live.hash !== step.liveHash) return 'stale';
        if (!step.desired) {
          const current = await readWorkingFile(ctx.root, step.rel);
          if (current.unsupported || (current.exists && current.hash !== step.liveHash)) return 'stale';
          if (current.exists) await fs.rm(abs, { force: true });
          return 'removed';
        }
        await fs.mkdir(path.dirname(abs), { recursive: true });
        const temp = `${abs}.agentsplit-checkpoint-${crypto.randomBytes(6).toString('hex')}`;
        try {
          await fs.writeFile(temp, step.desired, { flag: 'wx', mode: isWin ? undefined : step.mode });
          if (!isWin) await fs.chmod(temp, step.mode);
          const current = await readWorkingFile(ctx.root, step.rel);
          if (current.unsupported || current.hash !== step.liveHash) {
            await fs.rm(temp, { force: true }).catch(() => {});
            return 'stale';
          }
          await fs.rename(temp, abs);
        } catch (err) {
          await fs.rm(temp, { force: true }).catch(() => {});
          throw err;
        }
        return 'restored';
      });
      if (outcome === 'stale') failures.push({ path: step.rel, reason: '恢复过程中文件被修改，已跳过' });
      else if (outcome === 'removed') removed.push(step.rel);
      else if (outcome === 'restored') restored.push(step.rel);
    } catch (err) {
      failures.push({ path: step.rel, reason: err?.message || '写入失败' });
    }
  }
  if (failures.length && !restored.length && !removed.length) {
    throw error(
      500,
      `恢复失败，未写入任何文件。恢复前安全快照「${safety.label}」（${safety.id}）已保存。${failures.map((f) => `${f.path}: ${f.reason}`).join('；')}`,
      'RESTORE_FAILED',
    );
  }
  return {
    ok: failures.length === 0,
    restored,
    removed,
    failures,
    safetyCheckpoint: safety,
    message: failures.length
      ? `已恢复 ${restored.length} 个文件、移除 ${removed.length} 个文件；${failures.length} 个文件未完成（安全快照「${safety.label}」）`
      : `已恢复 ${restored.length} 个文件、移除 ${removed.length} 个文件，恢复前安全快照「${safety.label}」已保存`,
  };
}

async function deleteCheckpoint(ctx, configDir, id) {
  if (!ID_RE.test(String(id || ''))) throw error(400, '检查点编号无效', 'INVALID_ID');
  const dir = path.join(repoDir(ctx, configDir), id);
  const st = await fs.stat(dir).catch(() => null);
  if (!st?.isDirectory()) throw error(404, '检查点不存在或已删除', 'NOT_FOUND');
  await fs.rm(dir, { recursive: true, force: true });
}

export async function handleCheckpoints({
  pathname,
  method,
  url,
  req,
  res,
  env,
  configDir,
  defaultCwd,
  run,
  readJsonBody,
  sendJson,
  onMutated,
}) {
  if (pathname !== '/api/checkpoints' && !pathname.startsWith('/api/checkpoints/')) return false;
  const reply = (status, body) => {
    sendJson(res, status, body);
    return true;
  };
  try {
    const body = method === 'POST' ? await readJsonBody(req) : {};
    const ctx = await repo(body.path || url.searchParams.get('path') || defaultCwd, defaultCwd);
    if (pathname === '/api/checkpoints' && method === 'GET') {
      const head = await headState(ctx.root, run, env);
      return reply(200, {
        projectPath: ctx.root,
        head,
        checkpoints: await listCheckpoints(ctx, configDir),
        limits: {
          count: MAX_CHECKPOINTS,
          storeBytes: MAX_STORE_BYTES,
          overlayFiles: MAX_OVERLAY_FILES,
          overlayBytes: MAX_OVERLAY_BYTES,
          fileBytes: MAX_FILE_BYTES,
          baselineFiles: MAX_BASELINE_ENTRIES,
          restoreFiles: MAX_RESTORE_FILES,
        },
      });
    }
    if (pathname === '/api/checkpoints' && method === 'POST') {
      const checkpoint = await serializeFileMutation(repoDir(ctx, configDir), () => createCheckpoint(ctx, configDir, body.label, run, env));
      onMutated?.();
      return reply(201, { checkpoint });
    }
    const id = url.searchParams.get('id') || body.id || '';
    if (pathname === '/api/checkpoints/diff' && method === 'GET') {
      return reply(200, await diffCheckpoint(ctx, configDir, id, run, env));
    }
    if (pathname === '/api/checkpoints/compare' && method === 'GET') {
      const compareTo = url.searchParams.get('compare') || '';
      if (!compareTo) throw error(400, '请选择要对比的另一个检查点', 'INVALID_SELECTION');
      return reply(200, await diffCheckpoint(ctx, configDir, id, run, env, { compareTo }));
    }
    if (pathname === '/api/checkpoints/restore' && method === 'POST') {
      const result = await serializeFileMutation(repoDir(ctx, configDir), () => restoreCheckpoint(ctx, configDir, id, body, run, env));
      onMutated?.();
      return reply(200, result);
    }
    if (pathname === '/api/checkpoints' && method === 'DELETE') {
      await serializeFileMutation(repoDir(ctx, configDir), () => deleteCheckpoint(ctx, configDir, id));
      onMutated?.();
      return reply(200, { ok: true });
    }
    throw error(404, '未知的检查点操作', 'NOT_FOUND');
  } catch (err) {
    return reply(Number(err?.status) || 400, { error: err?.message || '检查点操作失败', code: err?.code });
  }
}
