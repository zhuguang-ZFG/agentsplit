import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { findExecutable } from './catalog.js';
import { renameWithRetry, serializeFileMutation } from './file-store.js';
import { hasLiteralBackslashPath } from './workspace.js';
import { isIgnoredByRules, readChildIgnoreRules, readRootIgnoreRules } from './gitignore.js';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'release',
  'dist',
  '.next',
  '.cache',
  '__pycache__',
  'coverage',
  'target',
  '.venv',
  'venv',
]);
const MAX_ENTRIES = 200;
const MAX_FILES = 50000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function httpError(status, message, code, details = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (details && typeof details === 'object') err.details = details;
  return err;
}

function hashBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function mapLimit(items, limit, mapper) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length || 1)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await mapper(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function looksBinary(buffer) {
  // Scan the whole buffer for both markers; a text preview truncates the
  // content, so only the bytes actually read here matter.
  return buffer.includes(0) || buffer.includes(0xff);
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export function hasUtf8Bom(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
}

/** True when the bytes decode as UTF-8; `partial` tolerates a sequence cut off at the end. */
export function isValidUtf8(buffer, { partial = false } = {}) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: partial });
    return true;
  } catch {
    return false;
  }
}

function toPosix(value) {
  const text = String(value || '');
  // Git paths always use forward slashes, but on POSIX a backslash can be a
  // literal filename character and must survive a list -> open round trip.
  return process.platform === 'win32' ? text.replace(/\\/g, '/') : text;
}

function normalizeProjectFile(root, file) {
  const raw = String(file ?? '');
  if (!raw || raw.includes('\u0000')) throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  const driveRelative = process.platform === 'win32' && /^[A-Za-z]:/.test(raw);
  if (path.isAbsolute(raw) || driveRelative || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw)) {
    throw httpError(400, '只接受工程内相对路径', 'INVALID_FILE');
  }
  const rel = (hasLiteralBackslashPath(root, raw) ? raw : raw.replace(/\\/g, '/')).replace(
    /^\.\/+/,
    '',
  );
  const segments = rel.split('/');
  if (!segments.length || segments.some((seg) => !seg || seg === '..')) {
    throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  }
  const abs = path.resolve(root, ...segments);
  const rootAbs = path.resolve(root);
  if (!isRealPathInside(rootAbs, abs)) {
    throw httpError(400, '文件路径超出工程范围', 'INVALID_FILE');
  }
  return { rel: segments.join('/'), abs };
}

function isIgnoredDir(name) {
  return IGNORED_DIRS.has(name) || name.startsWith('.tmp');
}

function comparablePath(value, platform = process.platform) {
  const resolved = path.resolve(String(value || '.'));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isRealPathInside(rootReal, targetReal, platform = process.platform) {
  const rootCmp = comparablePath(rootReal, platform);
  const targetCmp = comparablePath(targetReal, platform);
  const rootPrefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return targetCmp === rootCmp || targetCmp.startsWith(rootPrefix);
}

function noFollowFlags(flags) {
  return flags | (fs.constants.O_NOFOLLOW || 0);
}

/**
 * Open a path and verify the opened handle is still the regular file that the
 * pathname resolves to, inside the project root. Callers must use the returned
 * handle for I/O so a concurrent symlink swap cannot redirect the operation.
 */
export async function openVerifiedRegularFile(
  abs,
  { flags = fs.constants.O_RDONLY, rootReal = '', expectedIdentity = null } = {},
) {
  let handle;
  try {
    handle = await fsp.open(abs, noFollowFlags(flags));
  } catch (err) {
    if (err?.code === 'ELOOP') throw httpError(400, '不支持符号链接', 'INVALID_FILE');
    throw err;
  }
  try {
    const handleStat = await handle.stat();
    if (!handleStat.isFile()) throw httpError(400, '目标不是文件', 'INVALID_FILE');
    const pathStat = await fsp.lstat(abs);
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
      throw httpError(400, '不支持符号链接', 'INVALID_FILE');
    }
    if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
      throw httpError(400, '文件在校验期间发生变化，请重试', 'INVALID_FILE');
    }
    if (expectedIdentity && (handleStat.dev !== expectedIdentity.dev || handleStat.ino !== expectedIdentity.ino)) {
      throw httpError(409, '文件已被外部修改，请重新加载或强制保存', 'FILE_CHANGED');
    }
    if (rootReal) {
      const fileReal = await fsp.realpath(abs);
      if (!isRealPathInside(rootReal, fileReal)) {
        throw httpError(400, '文件路径超出工程范围', 'INVALID_FILE');
      }
    }
    return { handle, stat: handleStat };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

async function resolveProjectTarget(projectPath, relativeDir = '') {
  const root = path.resolve(String(projectPath || '.'));
  let rootStat;
  try {
    rootStat = await fsp.stat(root);
  } catch {
    throw httpError(400, `目录不存在：${root}`, 'INVALID_DIR');
  }
  if (!rootStat.isDirectory()) throw httpError(400, `不是目录：${root}`, 'INVALID_DIR');
  const rawClean = String(relativeDir || '');
  if (rawClean.includes('\u0000')) throw httpError(400, '目录参数必须为工程内相对路径', 'INVALID_PATH');
  const clean =
    process.platform === 'win32' || hasLiteralBackslashPath(root, rawClean)
      ? rawClean
      : rawClean.replace(/\\/g, '/');
  if (path.isAbsolute(clean) || (process.platform === 'win32' && /^[A-Za-z]:/.test(clean))) {
    throw httpError(400, '目录参数必须为工程内相对路径', 'INVALID_PATH');
  }
  const resolved = path.resolve(root, clean);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw httpError(400, '目录超出当前工程范围', 'INVALID_PATH');
  }
  return { root, resolved, relative: toPosix(relative) };
}

/** List one directory level inside a project, without following symlinks. */
export async function listProjectTree(projectPath, { dir = '', limit = MAX_ENTRIES } = {}) {
  const { root, resolved, relative } = await resolveProjectTarget(projectPath, dir);
  let stat;
  try {
    stat = await fsp.lstat(resolved);
  } catch {
    throw httpError(404, '目录不存在', 'DIR_NOT_FOUND');
  }
  if (stat.isSymbolicLink()) throw httpError(400, '不支持读取符号链接目录', 'INVALID_PATH');
  if (!stat.isDirectory()) throw httpError(400, '目标不是目录', 'INVALID_DIR');
  const rootReal = await fsp.realpath(root).catch(() => path.resolve(root));
  const resolvedReal = await fsp.realpath(resolved).catch(() => path.resolve(resolved));
  if (!isRealPathInside(rootReal, resolvedReal)) {
    throw httpError(400, '目录超出当前工程范围', 'INVALID_PATH');
  }
  const maxEntries = Math.max(1, Math.min(MAX_ENTRIES, Number(limit) || MAX_ENTRIES));
  let dirents;
  try {
    dirents = await fsp.readdir(resolved, { withFileTypes: true });
  } catch (err) {
    throw httpError(400, `无法读取目录：${err?.message || err}`, 'READ_DIR_FAILED');
  }
  const entries = [];
  const fileEntries = [];
  for (const dirent of dirents) {
    if (dirent.name === '.git') continue;
    if (dirent.isDirectory() && isIgnoredDir(dirent.name)) continue;
    if (dirent.isSymbolicLink()) continue;
    const absolute = path.join(resolved, dirent.name);
    const relPath = toPosix(path.relative(root, absolute));
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: relPath, type: 'dir' });
    } else if (dirent.isFile()) {
      fileEntries.push({ absolute, relPath, name: dirent.name });
    }
  }
  // Directories sort first. Only stat files that will be returned on this page.
  const { compare } = new Intl.Collator(undefined, { sensitivity: 'base' });
  const byName = (a, b) => compare(a.name, b.name);
  entries.sort(byName);
  const truncated = entries.length + fileEntries.length > maxEntries;
  if (entries.length < maxEntries) {
    const page = fileEntries.sort(byName).slice(0, maxEntries - entries.length);
    const files = await mapLimit(page, 32, async (item) => {
      let size = 0;
      try { size = (await fsp.lstat(item.absolute)).size; } catch { /* file disappeared */ }
      return { name: item.name, path: item.relPath, type: 'file', size };
    });
    entries.push(...files);
  }
  return {
    projectPath: root,
    dir: relative,
    entries: entries.slice(0, maxEntries),
    truncated,
  };
}

async function collectTextFiles(root) {
  const files = [];
  const rootRules = await readRootIgnoreRules(root, fsp);
  const stack = [{ relDir: '', rules: rootRules }];
  let truncated = false;
  const rootReal = await fsp.realpath(root).catch(() => path.resolve(root));
  while (stack.length) {
    const item = stack.pop();
    const { relDir } = item;
    const dirPath = relDir ? path.join(root, relDir) : root;
    if (relDir) {
      try {
        const dirStat = await fsp.lstat(dirPath);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
        if (!isRealPathInside(rootReal, await fsp.realpath(dirPath))) continue;
      } catch {
        continue;
      }
    }
    let rules = item.rules;
    if (relDir) {
      const localRules = await readChildIgnoreRules(dirPath, fsp);
      if (localRules.length) rules = rules.concat(localRules);
    }
    let dirents;
    try {
      dirents = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    const dirs = [];
    const localFiles = [];
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const childRel = relDir ? toPosix(path.join(relDir, dirent.name)) : dirent.name;
      if (dirent.isDirectory()) {
        if (!isIgnoredDir(dirent.name) && !isIgnoredByRules(rules, childRel, true)) dirs.push(dirent.name);
      } else if (dirent.isFile()) {
        if (!isIgnoredByRules(rules, childRel, false)) localFiles.push(dirent.name);
      }
    }
    localFiles.sort();
    // Stat files in small parallel batches; sequential lstat over a large
    // directory dominated Node-fallback search latency.
    const statResults = await mapLimit(localFiles, 32, async (name) => {
      const rel = relDir ? path.join(relDir, name) : name;
      try {
        const stat = await fsp.lstat(path.join(root, rel));
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
        return { rel: toPosix(rel), absolute: path.join(root, rel), size: stat.size };
      } catch {
        return null;
      }
    });
    for (const item of statResults) {
      if (!item) continue;
      files.push(item);
      if (files.length >= MAX_FILES) {
        truncated = true;
        break;
      }
    }
    if (files.length >= MAX_FILES) break;
    dirs.sort().reverse();
    for (const dir of dirs) stack.push({ relDir: relDir ? path.join(relDir, dir) : dir, rules });
  }
  return { files, truncated };
}

function parsePatternList(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]/);
  const result = [];
  for (const item of list) {
    const pattern = toPosix(String(item ?? '').trim()).replace(/^\.\/+/, '');
    if (!pattern) continue;
    if (pattern.length > 300) throw httpError(400, '路径过滤模式过长', 'INVALID_FILTER');
    if (!result.includes(pattern)) result.push(pattern);
    if (result.length > 30) throw httpError(400, '路径过滤模式最多 30 个', 'INVALID_FILTER');
  }
  return result;
}

function parseFileTypes(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/);
  const result = [];
  for (const item of list) {
    const ext = String(item ?? '')
      .trim()
      .replace(/^\*?\.?/, '')
      .toLowerCase();
    if (!ext) continue;
    if (!/^[a-z0-9][a-z0-9_-]{0,15}$/.test(ext)) {
      throw httpError(400, `文件类型不合法：${item}`, 'INVALID_TYPE');
    }
    if (!result.includes(ext)) result.push(ext);
    if (result.length > 20) throw httpError(400, '文件类型最多 20 个', 'INVALID_TYPE');
  }
  return result;
}

function globToRegExp(pattern) {
  const raw = String(pattern);
  let source = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  const body = raw.includes('/') ? source : `(?:.*/)?${source}`;
  try {
    return new RegExp(`^${body}$`);
  } catch {
    throw httpError(400, `路径过滤模式不合法：${pattern}`, 'INVALID_FILTER');
  }
}

function createFilterMatcher({ include, exclude, types }) {
  const includeRes = include.map(globToRegExp);
  const excludeRes = exclude.map(globToRegExp);
  return (relPath) => {
    const filePath = toPosix(relPath);
    if (types.length) {
      const ext = path.extname(filePath).slice(1).toLowerCase();
      if (!types.includes(ext)) return false;
    }
    if (includeRes.length && !includeRes.some((re) => re.test(filePath))) return false;
    if (excludeRes.some((re) => re.test(filePath))) return false;
    return true;
  };
}

function buildRgGlobs({ include = [], exclude = [], types = [] }) {
  const args = [];
  // Positive globs in ripgrep are OR-ed, so only use them as a prefilter when
  // a single positive dimension exists; the JS matcher still enforces the exact
  // include/exclude/type intersection afterwards.
  if (include.length && !types.length) {
    for (const pattern of include) args.push('--glob', pattern);
  } else if (types.length && !include.length) {
    for (const ext of types) args.push('--glob', `*.${ext}`);
  }
  for (const name of IGNORED_DIRS) args.push('--glob', `!**/${name}/**`);
  args.push('--glob', '!**/.tmp*/**');
  for (const pattern of exclude) args.push('--glob', pattern.startsWith('!') ? pattern : `!${pattern}`);
  return args;
}

function execRg(rgPath, args, { cwd, env, timeout = 15000, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      rgPath,
      args,
      {
        cwd,
        env: env || process.env,
        timeout,
        signal,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 1 && !err.killed) {
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
            return;
          }
          // Keep partial matches when output hits the buffer cap instead of
          // silently falling back to a narrower filesystem walk.
          if (err.code === 'ENOBUFS' || /maxBuffer/i.test(String(err.message || ''))) {
            resolve({
              stdout: String(stdout || ''),
              stderr: String(stderr || ''),
              bufferLimited: true,
            });
            return;
          }
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

function pageSearchMatches(allMatches, start, maxResults) {
  const results = allMatches.slice(start, start + maxResults);
  const hasMore = allMatches.length > start + maxResults;
  return {
    results,
    hasMore,
    truncated: hasMore,
    nextOffset: start + results.length,
  };
}

async function searchProjectFilesWithNode(
  root,
  cleanQuery,
  maxResults,
  { caseSensitive = false, regex = false, filters = {}, matcher = null, offset = 0 } = {},
) {
  const start = Math.max(0, Math.min(50000, Math.floor(Number(offset) || 0)));
  const needed = start + maxResults + 1;
  const needle = cleanQuery.toLowerCase();
  const pattern = regex ? new RegExp(cleanQuery, caseSensitive ? '' : 'i') : null;
  const rootReal = await fsp.realpath(root).catch(() => path.resolve(root));
  const { files, truncated: filesTruncated } = await collectTextFiles(root);
  const allMatches = [];
  let scanned = 0;
  outer: for (const file of files) {
    if (matcher && !matcher(file.rel)) continue;
    scanned += 1;
    const rel = file.rel;
    const lowerPath = rel.toLowerCase();
    const nameMatches = pattern
      ? pattern.test(rel)
      : caseSensitive
        ? rel.includes(cleanQuery)
        : lowerPath.includes(needle);
    if (nameMatches) {
      allMatches.push({ path: rel, line: null, text: '', kind: 'filename' });
      if (allMatches.length >= needed) break outer;
    }
    let buffer = null;
    let readHandle = null;
    try {
      const opened = await openVerifiedRegularFile(file.absolute, { rootReal });
      readHandle = opened.handle;
      if (opened.stat.size <= MAX_FILE_BYTES) buffer = await readHandle.readFile();
    } catch {
      buffer = null;
    } finally {
      if (readHandle) await readHandle.close().catch(() => {});
    }
    if (!buffer) continue;
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineMatches = pattern
        ? pattern.test(line)
        : caseSensitive
          ? line.includes(cleanQuery)
          : line.toLowerCase().includes(needle);
      if (!lineMatches) continue;
      allMatches.push({
        path: rel,
        line: i + 1,
        text: line.trim().slice(0, 240),
        kind: 'content',
      });
      if (allMatches.length >= needed) break outer;
    }
  }
  const paged = pageSearchMatches(allMatches, start, maxResults);
  // If file collection hit its own cap, further pages may still have unseen
  // matches, but an empty page must end the pagination instead of repeating.
  const fileCapReached = filesTruncated && start + paged.results.length >= allMatches.length;
  const cappedByFiles = fileCapReached && paged.results.length > 0;
  return {
    projectPath: root,
    query: cleanQuery,
    results: paged.results,
    hasMore: paged.hasMore || cappedByFiles,
    truncated: paged.truncated || fileCapReached,
    nextOffset: paged.nextOffset,
    offset: start,
    limit: maxResults,
    filesScanned: scanned,
    engine: 'node',
    filters,
  };
}

/** Read a text preview of one project-relative file (rejects symlinks and binary content). */
export async function readProjectFile(
  projectPath,
  file,
  { maxBytes = 2 * 1024 * 1024 } = {},
) {
  const { root } = await resolveProjectTarget(projectPath, '');
  const { rel, abs } = normalizeProjectFile(root, file);
  let stat;
  try {
    stat = await fsp.lstat(abs);
  } catch {
    throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
  }
  if (stat.isSymbolicLink()) throw httpError(400, '不支持预览符号链接', 'INVALID_FILE');
  if (!stat.isFile()) throw httpError(400, '目标不是文件', 'INVALID_FILE');
  const rootReal = await fsp.realpath(root).catch(() => path.resolve(root));
  const fileReal = await fsp.realpath(abs).catch(() => path.resolve(abs));
  if (!isRealPathInside(rootReal, fileReal)) {
    throw httpError(400, '文件路径超出工程范围', 'INVALID_FILE');
  }
  const limit = Math.max(1, Math.min(2 * 1024 * 1024, Number(maxBytes) || 2 * 1024 * 1024));
  let opened;
  try {
    opened = await openVerifiedRegularFile(abs, { rootReal });
  } catch (err) {
    if (err?.code === 'ENOENT') throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
    throw err;
  }
  const handle = opened.handle;
  stat = opened.stat;
  let buffer;
  try {
    const size = Math.min(stat.size, limit);
    buffer = Buffer.alloc(size);
    if (size > 0) await handle.read(buffer, 0, size, 0);
  } finally {
    await handle.close().catch(() => {});
  }
  const binary = looksBinary(buffer);
  const truncated = stat.size > limit;
  const utf8 = !binary && isValidUtf8(buffer, { partial: truncated });
  const encoding = binary ? null : utf8 ? (hasUtf8Bom(buffer) ? 'utf-8-bom' : 'utf-8') : 'unknown';
  const editable = !binary && !truncated && utf8;
  return {
    projectPath: root,
    file: rel,
    size: stat.size,
    bytesRead: buffer.length,
    truncated,
    binary,
    encoding,
    editable,
    // The client treats a null hash as read-only, so non-UTF-8 text stays previewable but not editable.
    hash: editable ? hashBuffer(buffer) : null,
    mtimeMs: stat.mtimeMs,
    content: binary ? '' : buffer.toString('utf8'),
  };
}

/**
 * Write a whole buffer at an explicit offset (0) and truncate to its length.
 * FileHandle.writeFile() continues from the current file position, so a
 * rollback after a partial write must not reuse that implicit position.
 */
export async function writeAllAt(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) throw new Error('写入未完成');
    offset += bytesWritten;
  }
  await handle.truncate(buffer.length);
  await handle.sync();
}

/** Save a project-relative text file, optionally checking the expected sha256 hash. */
export async function writeProjectFile(
  projectPath,
  file,
  content,
  options = {},
) {
  const { root } = await resolveProjectTarget(projectPath, '');
  const { rel, abs } = normalizeProjectFile(root, file);
  return serializeFileMutation(abs, () => writeProjectFileUnlocked(root, rel, abs, content, options));
}

async function writeProjectFileUnlocked(
  root,
  rel,
  abs,
  content,
  { expectedHash = '', force = false, maxBytes = 2 * 1024 * 1024 } = {},
) {
  let stat;
  try {
    stat = await fsp.lstat(abs);
  } catch {
    throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
  }
  if (stat.isSymbolicLink()) throw httpError(400, '不支持编辑符号链接', 'INVALID_FILE');
  if (!stat.isFile()) throw httpError(400, '目标不是文件', 'INVALID_FILE');
  const rootReal = await fsp.realpath(root).catch(() => path.resolve(root));
  const fileReal = await fsp.realpath(abs).catch(() => path.resolve(abs));
  if (!isRealPathInside(rootReal, fileReal)) {
    throw httpError(400, '文件路径超出工程范围', 'INVALID_FILE');
  }
  const limit = Math.max(1024, Math.min(4 * 1024 * 1024, Number(maxBytes) || 2 * 1024 * 1024));
  if (stat.size > limit) throw httpError(413, '文件过大，无法在应用内编辑', 'FILE_TOO_LARGE');
  let nextBuffer = Buffer.from(String(content ?? ''), 'utf8');
  if (nextBuffer.length > limit) throw httpError(413, '保存内容过大', 'FILE_TOO_LARGE');
  let currentBuffer;
  let readHandle = null;
  try {
    const opened = await openVerifiedRegularFile(abs, { rootReal });
    readHandle = opened.handle;
    stat = opened.stat;
    if (stat.size > limit) throw httpError(413, '文件过大，无法在应用内编辑', 'FILE_TOO_LARGE');
    currentBuffer = await readHandle.readFile();
  } catch (err) {
    if (err?.code === 'ENOENT') throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
    throw err;
  } finally {
    if (readHandle) await readHandle.close().catch(() => {});
  }
  if (looksBinary(currentBuffer)) throw httpError(400, '二进制文件不支持编辑', 'BINARY_FILE');
  if (!isValidUtf8(currentBuffer)) {
    throw httpError(400, '文件不是 UTF-8 编码，应用内保存会损坏内容', 'UNSUPPORTED_ENCODING');
  }
  if (hasUtf8Bom(currentBuffer) && !hasUtf8Bom(nextBuffer)) nextBuffer = Buffer.concat([UTF8_BOM, nextBuffer]);
  const currentHash = hashBuffer(currentBuffer);
  if (!force && expectedHash && String(expectedHash) !== currentHash) {
    throw httpError(409, '文件已被外部修改，请重新加载或强制保存', 'FILE_CHANGED', {
      currentHash,
      mtimeMs: stat.mtimeMs,
    });
  }
  const tempFile = `${abs}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tempFile, nextBuffer);
    if (process.platform !== 'win32') await fsp.chmod(tempFile, stat.mode & 0o7777);
    await renameWithRetry(tempFile, abs);
  } catch (err) {
    await fsp.rm(tempFile, { force: true }).catch(() => {});
    if (['EPERM', 'EEXIST', 'EBUSY', 'EACCES'].includes(err?.code)) {
      // Direct fallback cannot be atomic: keep handle identity verification,
      // write with sync, and roll back original bytes if writing fails midway.
      let writeHandle = null;
      try {
        const opened = await openVerifiedRegularFile(abs, {
          flags: fs.constants.O_WRONLY,
          rootReal,
          expectedIdentity: stat,
        });
        writeHandle = opened.handle;
        await writeAllAt(writeHandle, nextBuffer);
      } catch (writeErr) {
        if (writeErr?.status === 409) throw writeErr;
        if (writeHandle) {
          try {
            // Explicit offset 0 so a partially written replacement cannot shift
            // the rollback; verify the restored bytes before reporting failure.
            await writeAllAt(writeHandle, currentBuffer);
            const restored = await fsp.readFile(abs);
            if (hashBuffer(restored) !== currentHash) throw new Error('rollback verification failed');
          } catch {
            // Best-effort rollback if the storage itself is failing.
          }
        }
        throw httpError(500, `保存文件失败：${writeErr?.message || writeErr}`, 'WRITE_FAILED');
      } finally {
        if (writeHandle) await writeHandle.close().catch(() => {});
      }
    } else {
      throw httpError(500, `保存文件失败：${err?.message || err}`, 'WRITE_FAILED');
    }
  }
  let mtimeMs = Date.now();
  try {
    mtimeMs = (await fsp.stat(abs)).mtimeMs;
  } catch {
    // keep fallback timestamp
  }
  return {
    ok: true,
    projectPath: root,
    file: rel,
    size: nextBuffer.length,
    hash: hashBuffer(nextBuffer),
    mtimeMs,
  };
}

/** Apply filename matching and include/exclude/type filters to raw `rg --null` output. */
export function filterRgOutput(
  nameOutput,
  contentOutput,
  { query, caseSensitive, regex, maxResults, include, exclude, types, offset = 0 },
) {
  const matcher = createFilterMatcher({ include, exclude, types });
  const start = Math.max(0, Math.min(50000, Math.floor(Number(offset) || 0)));
  const needed = start + maxResults + 1;
  const allMatches = [];
  let filesScanned = 0;
  const namePattern = regex ? new RegExp(query, caseSensitive ? '' : 'i') : null;
  const needle = query.toLowerCase();
  let nameOffset = 0;
  while (nameOffset < nameOutput.length && allMatches.length < needed) {
    const end = nameOutput.indexOf('\0', nameOffset);
    const file = toPosix(nameOutput.slice(nameOffset, end < 0 ? nameOutput.length : end)).replace(/^\.\//, '');
    nameOffset = end < 0 ? nameOutput.length : end + 1;
    if (!file || !matcher(file)) continue;
    filesScanned += 1;
    const nameMatches = namePattern
      ? namePattern.test(file)
      : caseSensitive
        ? file.includes(query)
        : file.toLowerCase().includes(needle);
    if (!nameMatches) continue;
    allMatches.push({ path: file, line: null, text: '', kind: 'filename' });
  }
  let contentOffset = 0;
  while (contentOffset < contentOutput.length && allMatches.length < needed) {
    // With --null, the path ends at NUL. Read the path before looking for
    // the newline that ends the matching line; POSIX filenames may contain
    // newlines and must not be split as output records.
    const nul = contentOutput.indexOf('\0', contentOffset);
    if (nul < 0) break;
    const filePath = toPosix(contentOutput.slice(contentOffset, nul)).replace(/^\.\//, '');
    const lineEnd = contentOutput.indexOf('\n', nul + 1);
    let rawMatch = contentOutput.slice(nul + 1, lineEnd < 0 ? contentOutput.length : lineEnd);
    if (rawMatch.endsWith('\r')) rawMatch = rawMatch.slice(0, -1);
    contentOffset = lineEnd < 0 ? contentOutput.length : lineEnd + 1;
    if (!rawMatch) continue;
    const match = /^(\d+):(.*)$/.exec(rawMatch);
    if (!match || !matcher(filePath)) continue;
    allMatches.push({
      path: filePath,
      line: Number(match[1]) || 1,
      text: match[2].trim().slice(0, 240),
      kind: 'content',
    });
  }
  const paged = pageSearchMatches(allMatches, start, maxResults);
  return {
    results: paged.results,
    truncated: paged.truncated,
    hasMore: paged.hasMore,
    nextOffset: paged.nextOffset,
    offset: start,
    limit: maxResults,
    filesScanned,
  };
}

function runNodeSearchWorker(root, query, maxResults, options, timeoutMs) {
  return runSearchWorker({ mode: 'search', root, query, limit: maxResults, ...options }, timeoutMs);
}

function runSearchWorker(workerData, timeoutMs) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('./project-files-worker.js', import.meta.url), { workerData });
    } catch (err) {
      reject(httpError(500, `搜索失败：${err?.message || err}`, 'SEARCH_FAILED'));
      return;
    }
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      if (err) reject(err);
      else resolve(result);
    };
    const timer = setTimeout(
      () => finish(httpError(504, '搜索超时：正则表达式可能过于复杂，请简化后重试', 'SEARCH_TIMEOUT')),
      Math.max(50, Number(timeoutMs) || 5000),
    );
    timer.unref?.();
    worker.once('message', (msg) => {
      if (msg?.ok) finish(null, msg.result);
      else {
        finish(
          httpError(
            Number(msg?.error?.status) || 500,
            `搜索失败：${msg?.error?.message || '未知错误'}`,
            msg?.error?.code || 'SEARCH_FAILED',
          ),
        );
      }
    });
    worker.once('error', (err) => finish(httpError(500, `搜索失败：${err.message}`, 'SEARCH_FAILED')));
    worker.once('exit', (code) => {
      if (!settled) finish(httpError(500, `搜索进程异常退出（${code ?? 'unknown'}）`, 'SEARCH_FAILED'));
    });
  });
}

/** Search file names and text content inside a project (ripgrep first, Node fallback). */
export async function searchProjectFiles(
  projectPath,
  query,
  {
    limit = 100,
    offset = 0,
    env = process.env,
    useRg = true,
    caseSensitive = false,
    regex = false,
    include = '',
    exclude = '',
    type = '',
    searchTimeoutMs = 5000,
  } = {},
) {
  const { root } = await resolveProjectTarget(projectPath, '');
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery || cleanQuery.length > 200) {
    throw httpError(400, '搜索关键词不能为空且最多 200 个字符', 'INVALID_QUERY');
  }
  const includeList = parsePatternList(include);
  const excludeList = parsePatternList(exclude);
  const typeList = parseFileTypes(type);
  const filters = { caseSensitive: Boolean(caseSensitive), regex: Boolean(regex), include: includeList, exclude: excludeList, type: typeList };
  if (regex) {
    try {
      new RegExp(cleanQuery, caseSensitive ? '' : 'i');
    } catch (err) {
      throw httpError(400, `正则表达式不合法：${err?.message || err}`, 'INVALID_REGEX');
    }
  }
  const matcher = createFilterMatcher({ include: includeList, exclude: excludeList, types: typeList });
  const maxResults = Math.max(1, Math.min(200, Number(limit) || 100));
  const start = Math.max(0, Math.min(50000, Math.floor(Number(offset) || 0)));
  const runNodeFallback = () => {
    // Keep every Node-side search off the main event loop and enforce the
    // timeout; only the in-worker call (searchTimeoutMs=0) runs in-process.
    if (Number(searchTimeoutMs) > 0) {
      return runNodeSearchWorker(
        root,
        cleanQuery,
        maxResults,
        {
          offset: start,
          caseSensitive: filters.caseSensitive,
          regex: filters.regex,
          include: includeList.join('\n'),
          exclude: excludeList.join('\n'),
          type: typeList.join('\n'),
        },
        searchTimeoutMs,
      );
    }
    return searchProjectFilesWithNode(root, cleanQuery, maxResults, {
      offset: start,
      caseSensitive: filters.caseSensitive,
      regex: filters.regex,
      filters,
      matcher,
    });
  };
  const rg = useRg ? findExecutable('rg', { env }) : null;
  if (!rg) return runNodeFallback();
  let filtered;
  let bufferLimited = false;
  try {
    const globs = buildRgGlobs({ include: includeList, exclude: excludeList, types: typeList });
    const nameArgs = [
      '--files',
      '--null',
      '--hidden',
      '--no-messages',
      ...globs,
      '.',
    ];
    // Do not pass --max-count here: ripgrep interprets it per file, so a
    // handful of hot files can flood output without bounding total results.
    const contentArgs = [
      '--line-number',
      '--null',
      '--no-heading',
      '--color',
      'never',
      '--hidden',
      '--no-messages',
      ...(regex ? [] : ['--fixed-strings']),
      caseSensitive ? '--case-sensitive' : '--ignore-case',
      '--max-filesize',
      '2M',
      ...globs,
      '-e',
      cleanQuery,
      '.',
    ];
    const controller = new AbortController();
    const rgTimeout =
      Number(searchTimeoutMs) > 0 ? Math.max(50, Math.min(30000, Number(searchTimeoutMs))) : 15000;
    let nameRes;
    let contentRes;
    try {
      [nameRes, contentRes] = await Promise.all([
        execRg(rg, nameArgs, { cwd: root, env, timeout: rgTimeout, signal: controller.signal }),
        execRg(rg, contentArgs, { cwd: root, env, timeout: rgTimeout, signal: controller.signal }),
      ]);
    } catch (err) {
      // If either rg process fails or times out, stop its sibling before
      // falling back to the bounded Node search.
      controller.abort();
      throw err;
    }
    bufferLimited = Boolean(nameRes.bufferLimited || contentRes.bufferLimited);
    const filterOptions = {
      query: cleanQuery,
      caseSensitive: filters.caseSensitive,
      regex: filters.regex,
      maxResults,
      offset: start,
      include: includeList,
      exclude: excludeList,
      types: typeList,
    };
    // User regexes and glob-derived regexes can backtrack catastrophically;
    // they must never run on the main event loop.
    const needsWorker = Number(searchTimeoutMs) > 0 && (regex || includeList.length > 0 || excludeList.length > 0);
    filtered = needsWorker
      ? await runSearchWorker(
          { mode: 'rg-filter', nameOutput: nameRes.stdout, contentOutput: contentRes.stdout, options: filterOptions },
          searchTimeoutMs,
        )
      : filterRgOutput(nameRes.stdout, contentRes.stdout, filterOptions);
  } catch (err) {
    if (err?.code === 'SEARCH_TIMEOUT') throw err;
    return runNodeFallback();
  }
  const { results, filesScanned } = filtered;
  // Truncated ripgrep output is re-scanned on every page; only advertise
  // another page when this page is non-empty so nextOffset keeps advancing.
  const bufferMore = bufferLimited && results.length > 0;
  const hasMore = Boolean(filtered.hasMore || bufferMore);
  return {
    projectPath: root,
    query: cleanQuery,
    results,
    truncated: Boolean(filtered.truncated || bufferLimited),
    hasMore,
    nextOffset: Number.isFinite(filtered.nextOffset) ? filtered.nextOffset : start + results.length,
    offset: start,
    limit: maxResults,
    filesScanned,
    engine: 'rg',
    filters,
  };
}
