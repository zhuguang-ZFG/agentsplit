import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const IGNORED_DIRS = new Set([
  'node_modules',
  'AppData',
  'Application Data',
  'Library',
  'Local Settings',
  'Cookies',
  'NetHood',
  'PrintHood',
  'Recent',
  'SendTo',
  'Templates',
  '$RECYCLE.BIN',
  'System Volume Information',
  'Windows',
  'Program Files',
  'Program Files (x86)',
  'ProgramData',
  'Recovery',
  'PerfLogs',
]);

function expandUserPath(raw, home) {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(home, value.slice(2));
  }
  return path.resolve(value);
}

function isDirSync(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isGitRootSync(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch {
    return false;
  }
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function workspaceShortcuts({ home, defaultCwd, platform = process.platform }) {
  const shortcuts = [];
  const add = (name, target) => {
    if (!target) return;
    const resolved = target === '/' && platform !== 'win32' ? '/' : path.resolve(target);
    if (shortcuts.some((item) => item.path === resolved)) return;
    shortcuts.push({ name, path: resolved });
  };
  if (platform === 'win32') {
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (isDirSync(drive)) add(`${String.fromCharCode(code)}:`, drive);
    }
  } else {
    add('根目录', '/');
  }
  add('主目录', home);
  add('默认目录', defaultCwd);
  return shortcuts;
}

/**
 * List sub-directories of a directory for the embedded project picker.
 */
export async function listDirectories(rawPath, { home, defaultCwd, platform = process.platform } = {}) {
  const expanded = expandUserPath(rawPath, home);
  const abs = expanded || path.resolve(defaultCwd || home);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    throw httpError(400, `目录不存在：${abs}`);
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${abs}`);

  let entries;
  try {
    entries = await fsp.readdir(abs, { withFileTypes: true });
  } catch (err) {
    throw httpError(400, `无法读取目录：${err.code || err.message}`);
  }

  const directories = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.')) continue;
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(abs, entry.name);
    if (entry.isSymbolicLink() && !isDirSync(full)) continue;
    directories.push({
      name: entry.name,
      path: full,
      isGit: isGitRootSync(full),
    });
  }
  directories.sort((a, b) => {
    if (a.isGit !== b.isGit) return a.isGit ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const parent = path.dirname(abs);
  return {
    path: abs,
    name: path.basename(abs) || abs,
    parent: parent === abs ? null : parent,
    shortcuts: workspaceShortcuts({ home, defaultCwd, platform }),
    directories,
  };
}

function compareRecency(a, b) {
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

/**
 * Find git repositories under the user's home directory and any configured
 * project roots (depth 1 and 2). Bounded so it stays fast on large homes.
 */
export async function discoverProjects(options = {}) {
  const home = options.home || osHome();
  const defaultCwd = options.defaultCwd || home;
  const env = options.env || process.env;
  const limit = Math.max(1, Number(options.limit || 48));
  const maxVisited = Math.max(50, Number(options.maxVisited || 700));

  const roots = [home];
  if (env.AGENTSPLIT_PROJECT_ROOTS) {
    for (const part of String(env.AGENTSPLIT_PROJECT_ROOTS).split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) roots.push(path.resolve(trimmed));
    }
  }
  // Also include the nearest git root above the default cwd.
  const defaultGitRoot = findGitRootUp(defaultCwd);
  if (defaultGitRoot) roots.unshift(defaultGitRoot);
  else roots.push(defaultCwd);

  const seenRoots = new Set();
  const found = new Map();
  let visited = 0;

  const addProject = async (dir) => {
    const abs = path.resolve(dir);
    if (found.has(abs)) return;
    let mtimeMs = 0;
    try {
      const stat = await fsp.stat(path.join(abs, '.git'));
      mtimeMs = stat.mtimeMs;
    } catch {
      // ignore
    }
    found.set(abs, { name: path.basename(abs) || abs, path: abs, isGit: true, mtimeMs });
  };

  const scanLevel = async (parentDir, depth) => {
    if (depth > 2 || visited >= maxVisited || found.size >= limit) return;
    let entries;
    try {
      entries = await fsp.readdir(parentDir, { withFileTypes: true });
    } catch {
      return;
    }
    visited++;
    const children = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      if (IGNORED_DIRS.has(entry.name)) continue;
      children.push(entry.name);
    }
    // Prioritise likely project containers when we must cap visited dirs.
    children.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    for (const name of children) {
      if (visited >= maxVisited || found.size >= limit) return;
      const child = path.join(parentDir, name);
      if (isGitRootSync(child)) {
        await addProject(child);
        continue;
      }
      if (depth < 2) await scanLevel(child, depth + 1);
    }
  };

  for (const root of roots) {
    const absRoot = path.resolve(root);
    if (seenRoots.has(absRoot)) continue;
    seenRoots.add(absRoot);
    if (!isDirSync(absRoot)) continue;
    if (isGitRootSync(absRoot)) {
      await addProject(absRoot);
      continue; // no need to walk inside a repo root
    }
    await scanLevel(absRoot, 1);
    if (found.size >= limit) break;
  }

  // Add fallback plain folders if nothing was found.
  const projects = Array.from(found.values()).sort(compareRecency).slice(0, limit);
  if (!projects.length) {
    const fallback = defaultGitRoot || defaultCwd;
    if (isDirSync(fallback)) {
      projects.push({ name: path.basename(fallback) || fallback, path: path.resolve(fallback), isGit: false, mtimeMs: 0 });
    }
  }
  return {
    projects,
    scannedAt: Date.now(),
    roots: Array.from(seenRoots),
  };
}

/**
 * On POSIX a backslash is a legal filename character, not a separator. Keep
 * it literal only when that exact path exists; otherwise the API accepts
 * Windows-style separators for compatibility (and the current tests).
 */
export function hasLiteralBackslashPath(root, relativePath) {
  if (process.platform === 'win32') return false;
  const raw = String(relativePath || '');
  if (!raw.includes('\\')) return false;
  try {
    fs.lstatSync(path.resolve(root, raw));
    return true;
  } catch {
    return false;
  }
}

export function findGitRootUp(startDir) {
  let current = path.resolve(startDir || '.');
  for (let i = 0; i < 16; i++) {
    if (isGitRootSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function osHome() {
  // Avoid importing os twice in callers that already pass home; fallback only.
  return process.env.HOME || process.env.USERPROFILE || process.cwd();
}
