import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findExecutable } from './catalog.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'release', 'dist', '.next', '.cache', '__pycache__']);
const MAX_ENTRIES = 200;
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function toPosix(value) {
  return String(value || '').replace(/\\/g, '/');
}

function isIgnoredDir(name) {
  return IGNORED_DIRS.has(name) || name.startsWith('.tmp');
}

async function resolveProjectTarget(projectPath, relativeDir = '') {
  const root = path.resolve(String(projectPath || '.').trim() || '.');
  let rootStat;
  try {
    rootStat = await fsp.stat(root);
  } catch {
    throw httpError(400, `目录不存在：${root}`, 'INVALID_DIR');
  }
  if (!rootStat.isDirectory()) throw httpError(400, `不是目录：${root}`, 'INVALID_DIR');
  const clean = String(relativeDir || '').trim();
  if (path.isAbsolute(clean)) throw httpError(400, '目录参数必须为工程内相对路径', 'INVALID_PATH');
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
  if (!stat.isDirectory()) throw httpError(400, '目标不是目录', 'INVALID_DIR');
  const maxEntries = Math.max(1, Math.min(MAX_ENTRIES, Number(limit) || MAX_ENTRIES));
  let dirents;
  try {
    dirents = await fsp.readdir(resolved, { withFileTypes: true });
  } catch (err) {
    throw httpError(400, `无法读取目录：${err?.message || err}`, 'READ_DIR_FAILED');
  }
  const entries = [];
  for (const dirent of dirents) {
    if (dirent.name === '.git') continue;
    if (dirent.isDirectory() && isIgnoredDir(dirent.name)) continue;
    if (dirent.isSymbolicLink()) continue;
    const absolute = path.join(resolved, dirent.name);
    const relPath = toPosix(path.relative(root, absolute));
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: relPath, type: 'dir' });
    } else if (dirent.isFile()) {
      let size = 0;
      try {
        size = (await fsp.lstat(absolute)).size;
      } catch {
        size = 0;
      }
      entries.push({ name: dirent.name, path: relPath, type: 'file', size });
    }
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
  const truncated = entries.length > maxEntries;
  return {
    projectPath: root,
    dir: relative,
    entries: entries.slice(0, maxEntries),
    truncated,
  };
}

async function collectTextFiles(root) {
  const files = [];
  const stack = [''];
  let truncated = false;
  while (stack.length) {
    const relDir = stack.pop();
    let dirents;
    try {
      dirents = await fsp.readdir(path.join(root, relDir), { withFileTypes: true });
    } catch {
      continue;
    }
    const dirs = [];
    const localFiles = [];
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (!isIgnoredDir(dirent.name)) dirs.push(dirent.name);
      } else if (dirent.isFile()) {
        localFiles.push(dirent.name);
      }
    }
    localFiles.sort();
    for (const name of localFiles) {
      const rel = relDir ? path.join(relDir, name) : name;
      let stat;
      try {
        stat = await fsp.lstat(path.join(root, rel));
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      files.push({ rel: toPosix(rel), absolute: path.join(root, rel), size: stat.size });
      if (files.length >= MAX_FILES) {
        truncated = true;
        break;
      }
    }
    if (files.length >= MAX_FILES) break;
    dirs.sort().reverse();
    for (const dir of dirs) stack.push(relDir ? path.join(relDir, dir) : dir);
  }
  return { files, truncated };
}

function rgExcludeGlobs() {
  return [...IGNORED_DIRS, '.tmp*'].flatMap((name) => ['--glob', `!**/${name}/**`]);
}

function escapeRipgrepGlob(value) {
  return String(value).replace(/[\\*?[\]{}()]/g, '\\$&');
}

function execRg(rgPath, args, { cwd, env, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      rgPath,
      args,
      {
        cwd,
        env: env || process.env,
        timeout,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 1 && !err.killed) {
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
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

async function searchProjectFilesWithNode(root, cleanQuery, maxResults) {
  const needle = cleanQuery.toLowerCase();
  const { files, truncated: filesTruncated } = await collectTextFiles(root);
  const results = [];
  let truncated = filesTruncated;
  for (const file of files) {
    if (results.length >= maxResults) {
      truncated = true;
      break;
    }
    const lowerPath = file.rel.toLowerCase();
    if (lowerPath.includes(needle)) {
      results.push({ path: file.rel, line: null, text: '', kind: 'filename' });
      if (results.length >= maxResults) {
        truncated = true;
        break;
      }
    }
    let buffer;
    try {
      buffer = await fsp.readFile(file.absolute);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.toLowerCase().includes(needle)) continue;
      results.push({
        path: file.rel,
        line: i + 1,
        text: line.trim().slice(0, 240),
        kind: 'content',
      });
      if (results.length >= maxResults) {
        truncated = true;
        break;
      }
    }
  }
  return {
    projectPath: root,
    query: cleanQuery,
    results,
    truncated,
    filesScanned: files.length,
    engine: 'node',
  };
}

/** Search file names and text content inside a project (ripgrep first, Node fallback). */
export async function searchProjectFiles(
  projectPath,
  query,
  { limit = 100, env = process.env, useRg = true } = {},
) {
  const { root } = await resolveProjectTarget(projectPath, '');
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery || cleanQuery.length > 100) {
    throw httpError(400, '搜索关键词不能为空且最多 100 个字符', 'INVALID_QUERY');
  }
  const maxResults = Math.max(1, Math.min(200, Number(limit) || 100));
  const rg = useRg ? findExecutable('rg', { env }) : null;
  if (!rg) {
    return searchProjectFilesWithNode(root, cleanQuery, maxResults);
  }
  try {
    const excludes = rgExcludeGlobs();
    const [nameRes, contentRes] = await Promise.all([
      execRg(
        rg,
        ['--files', '--hidden', '--no-messages', '--iglob', `*${escapeRipgrepGlob(cleanQuery)}*`, ...excludes, '.'],
        { cwd: root, env },
      ),
      execRg(
        rg,
        [
          '--line-number',
          '--no-heading',
          '--color',
          'never',
          '--hidden',
          '--no-messages',
          '--fixed-strings',
          '--ignore-case',
          '--max-filesize',
          '2M',
          '--max-count',
          '20',
          ...excludes,
          '-e',
          cleanQuery,
          '.',
        ],
        { cwd: root, env },
      ),
    ]);
    const results = [];
    let truncated = false;
    const filenameMatches = nameRes.stdout
      .split(/\r?\n/)
      .map((line) => toPosix(line.trim()).replace(/^\.\//, ''))
      .filter(Boolean);
    for (const file of filenameMatches) {
      if (results.length >= maxResults) {
        truncated = true;
        break;
      }
      results.push({ path: file, line: null, text: '', kind: 'filename' });
    }
    if (filenameMatches.length > maxResults) truncated = true;
    const contentLines = contentRes.stdout.split(/\r?\n/).filter(Boolean);
    for (const rawLine of contentLines) {
      if (results.length >= maxResults) {
        truncated = true;
        break;
      }
      const match = /^(.+?):(\d+):(.*)$/.exec(rawLine);
      if (!match) continue;
      results.push({
        path: toPosix(match[1]).replace(/^\.\//, ''),
        line: Number(match[2]) || 1,
        text: match[3].trim().slice(0, 240),
        kind: 'content',
      });
    }
    if (results.length >= maxResults && contentLines.length > maxResults) truncated = true;
    return {
      projectPath: root,
      query: cleanQuery,
      results,
      truncated,
      filesScanned: filenameMatches.length,
      engine: 'rg',
    };
  } catch {
    return searchProjectFilesWithNode(root, cleanQuery, maxResults);
  }
}
