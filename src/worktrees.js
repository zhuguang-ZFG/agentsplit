import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findGitRootUp } from './workspace.js';
import {
  commandFailure,
  requireGitRoot,
  runWithInput,
  validateBranchName,
} from './git-changes.js';

const MAX_WORKTREES = 100;
const MAX_BRANCH_LENGTH = 200;
const MAX_BASE_LENGTH = 200;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function gitCommand(env) {
  return String(env?.AGENTSPLIT_GIT || 'git');
}

function defaultRun(command, args, { env, cwd, timeout = 15000 } = {}) {
  return runWithInput(command, args, {
    env: env || process.env,
    cwd,
    timeout,
  });
}

function homeDir(env = process.env) {
  return String(env?.USERPROFILE || env?.HOME || os.homedir());
}

function expandHome(value, env = process.env) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    return path.join(homeDir(env), text.slice(1));
  }
  return text;
}

function comparablePath(value) {
  let text = String(value || '').trim();
  if (!text) return '';
  try {
    text = path.resolve(text);
  } catch {
    // keep raw text
  }
  if (process.platform === 'win32') return text.replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase();
  return text.replace(/\/+$/, '');
}

function isSamePath(a, b) {
  return comparablePath(a) === comparablePath(b);
}

function isPathInside(root, target) {
  const base = comparablePath(root);
  const child = comparablePath(target);
  if (!base || !child) return false;
  if (child === base) return true;
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  return child.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

async function requireDirectory(rawPath) {
  const target = path.resolve(String(rawPath || '.'));
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw httpError(400, `目录不存在：${target}`, 'INVALID_DIR');
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${target}`, 'INVALID_DIR');
  return target;
}

/** Suggest a sibling directory for a branch: `<parent>/<repo>-worktrees/<slug>`. */
export function defaultWorktreePath(gitRoot, branch) {
  const root = path.resolve(String(gitRoot || '.'));
  const repoName = path.basename(root) || 'repo';
  const slug =
    String(branch || 'worktree')
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 60) || 'worktree';
  return path.join(path.dirname(root), `${repoName}-worktrees`, slug);
}

/** Parse `git worktree list --porcelain` output into plain objects. */
export function parseWorktreeList(stdout) {
  const worktrees = [];
  let current = null;
  const flush = () => {
    if (!current || !current.rawPath) {
      current = null;
      return;
    }
    let resolved = current.rawPath;
    try {
      resolved = path.resolve(current.rawPath);
    } catch {
      // keep raw path
    }
    worktrees.push({
      path: resolved,
      head: current.head || null,
      branch: current.branch || null,
      detached: Boolean(current.detached),
      bare: Boolean(current.bare),
      locked: Boolean(current.locked),
      prunable: Boolean(current.prunable),
      exists: fs.existsSync(resolved),
    });
    current = null;
  };
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    if (!rawLine.trim()) {
      flush();
      continue;
    }
    const space = rawLine.indexOf(' ');
    const key = space < 0 ? rawLine : rawLine.slice(0, space);
    const value = space < 0 ? '' : rawLine.slice(space + 1);
    if (key === 'worktree') {
      flush();
      current = { rawPath: value };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value.trim();
    else if (key === 'branch') current.branch = value.trim().replace(/^refs\/heads\//, '');
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = true;
    else if (key === 'prunable') current.prunable = true;
  }
  flush();
  return worktrees;
}

/** List Git worktrees for the repository containing `rawPath`. */
export async function listWorktrees(rawPath, { env = process.env, run = defaultRun } = {}) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) return { projectPath, gitRoot: null, isGit: false, worktrees: [] };
  let result;
  try {
    result = await run(gitCommand(env), ['worktree', 'list', '--porcelain'], {
      env,
      cwd: gitRoot,
      timeout: 15000,
    });
  } catch (err) {
    throw httpError(400, `读取 Worktree 列表失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  const worktrees = parseWorktreeList(result.stdout)
    .slice(0, MAX_WORKTREES)
    .map((worktree, index) => ({
      ...worktree,
      isMain: index === 0,
      isCurrent: isPathInside(worktree.path, projectPath),
      headShort: worktree.head ? worktree.head.slice(0, 7) : null,
    }));
  return { projectPath, gitRoot, isGit: true, worktrees };
}

async function localBranchExists(gitRoot, branchName, { env, run }) {
  try {
    await run(gitCommand(env), ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
      env,
      cwd: gitRoot,
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

async function resolveBaseRef(gitRoot, rawBase, { env, run }) {
  const base = String(rawBase ?? '').trim();
  if (!base) return '';
  if (base.length > MAX_BASE_LENGTH || /[\x00-\x1f\x7f]/.test(base) || base.startsWith('-')) {
    throw httpError(400, '基准引用不合法', 'INVALID_BASE');
  }
  try {
    await run(gitCommand(env), ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], {
      env,
      cwd: gitRoot,
      timeout: 10000,
    });
  } catch {
    throw httpError(400, `基准引用不存在或不是提交：${base}`, 'INVALID_BASE');
  }
  return base;
}

/**
 * Resolve a not-yet-existing target path through its nearest existing ancestor
 * so symlinked/junction parents cannot redirect the worktree outside the path
 * that containment checks validated.
 */
async function canonicalizeTargetPath(target) {
  let current = target;
  const tail = [];
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        throw httpError(400, `无法解析目标目录：${err.message}`, 'INVALID_TARGET');
      }
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function resolveTargetPath(rawTarget, gitRoot, branch, env) {
  const expanded = expandHome(rawTarget, env);
  if (expanded && !path.isAbsolute(expanded)) {
    throw httpError(400, 'Worktree 目标目录必须是绝对路径', 'INVALID_TARGET');
  }
  const target = expanded ? path.resolve(expanded) : defaultWorktreePath(gitRoot, branch);
  if (/[\x00-\x1f\x7f]/.test(target)) {
    throw httpError(400, 'Worktree 目标目录不合法', 'INVALID_TARGET');
  }
  return target;
}

/**
 * Create a worktree. When the branch already exists locally it is checked out
 * in the new directory; otherwise a new branch is created from `base` (or HEAD).
 */
export async function addWorktree(
  rawPath,
  { branch, base = '', targetPath = '' } = {},
  { env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const branchName = await validateBranchName(branch, env, run);
  if (branchName.length > MAX_BRANCH_LENGTH) {
    throw httpError(400, '分支名不合法', 'INVALID_BRANCH');
  }
  const baseRef = await resolveBaseRef(gitRoot, base, { env, run });
  let target = resolveTargetPath(targetPath, gitRoot, branchName, env);
  let existingStat = null;
  try {
    existingStat = await fsp.lstat(target);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw httpError(400, `无法检查目标目录：${err.message}`, 'INVALID_TARGET');
  }
  if (existingStat) throw httpError(409, `目标目录已存在：${target}`, 'TARGET_EXISTS');
  target = await canonicalizeTargetPath(target);
  // Re-check the canonical path in case a symlinked parent resolved onto one.
  try {
    await fsp.lstat(target);
    throw httpError(409, `目标目录已存在：${target}`, 'TARGET_EXISTS');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const before = await listWorktrees(projectPath, { env, run });
  if (before.worktrees.some((worktree) => isPathInside(worktree.path, target))) {
    throw httpError(400, 'Worktree 目录不能位于现有工作区内部', 'INVALID_TARGET');
  }
  const checkedOut = before.worktrees.find((worktree) => worktree.branch === branchName && !worktree.bare);
  if (checkedOut) {
    throw httpError(409, `分支已在工作区中检出：${checkedOut.path}`, 'BRANCH_CHECKED_OUT');
  }

  const branchExists = await localBranchExists(gitRoot, branchName, { env, run });
  const args = ['worktree', 'add'];
  if (branchExists) {
    args.push(target, branchName);
  } else if (baseRef) {
    args.push('-b', branchName, target, baseRef);
  } else {
    args.push('-b', branchName, target, 'HEAD');
  }
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
  } catch (err) {
    throw httpError(400, `无法创建父目录：${err.message}`, 'INVALID_TARGET');
  }
  try {
    await run(gitCommand(env), args, { env, cwd: gitRoot, timeout: 120000 });
  } catch (err) {
    const detail = commandFailure(err);
    if (/already checked out|is already used/i.test(detail)) {
      throw httpError(409, `Worktree 创建失败：${detail}`, 'BRANCH_CHECKED_OUT');
    }
    if (/already exists|not an empty directory/i.test(detail)) {
      throw httpError(409, `Worktree 创建失败：${detail}`, 'TARGET_EXISTS');
    }
    throw httpError(400, `创建 Worktree 失败：${detail}`, 'GIT_FAILED');
  }
  const after = await listWorktrees(projectPath, { env, run });
  const worktree = after.worktrees.find((item) => isSamePath(item.path, target)) || null;
  return {
    projectPath: target,
    gitRoot,
    branch: branchName,
    createdBranch: !branchExists,
    worktree,
    worktrees: after.worktrees,
  };
}

/**
 * Remove a linked worktree. The branch itself is kept. Dirty worktrees are
 * rejected unless `force` is true so callers can ask for confirmation first.
 */
export async function removeWorktree(
  rawPath,
  { path: rawTarget, force = false } = {},
  { env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const targetText = String(rawTarget ?? '').trim();
  if (!targetText || /[\x00-\x1f\x7f]/.test(targetText)) {
    throw httpError(400, 'Worktree 路径不合法', 'INVALID_WORKTREE_PATH');
  }
  const expanded = expandHome(targetText, env);
  const target = path.resolve(expanded);
  const before = await listWorktrees(projectPath, { env, run });
  const found = before.worktrees.find((worktree) => isSamePath(worktree.path, target));
  if (!found) throw httpError(404, `未找到 Worktree：${target}`, 'WORKTREE_NOT_FOUND');
  if (found.isMain) throw httpError(400, '不能移除主工作区', 'MAIN_WORKTREE');
  if (isPathInside(found.path, projectPath)) {
    throw httpError(400, '不能移除当前工程所在的 Worktree，请先切换到其他工程或主工作区', 'WORKTREE_IN_USE');
  }
  const args = ['worktree', 'remove'];
  if (force === true) args.push('--force');
  args.push(found.path);
  try {
    await run(gitCommand(env), args, { env, cwd: gitRoot, timeout: 60000 });
  } catch (err) {
    const detail = commandFailure(err);
    if (/modified or untracked|use --force|contains/i.test(detail)) {
      throw httpError(409, `Worktree 包含未提交修改或未跟踪文件：${detail}`, 'WORKTREE_DIRTY');
    }
    throw httpError(400, `移除 Worktree 失败：${detail}`, 'GIT_FAILED');
  }
  const after = await listWorktrees(projectPath, { env, run });
  return {
    removed: true,
    removedPath: found.path,
    branch: found.branch || null,
    worktrees: after.worktrees,
  };
}

/**
 * Prune stale Git worktree administration records whose target directories no
 * longer exist. Live worktrees, branches and locked entries are never deleted.
 * Uses `--expire now` so matching `git worktree list --porcelain` prunable
 * entries can be cleaned immediately; callers can pass `dryRun` to preview.
 */
export async function pruneWorktrees(
  rawPath,
  { dryRun = false } = {},
  { env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const args = ['worktree', 'prune', '--verbose', '--expire', 'now'];
  if (dryRun) args.push('--dry-run');
  let result;
  try {
    result = await run(gitCommand(env), args, { env, cwd: gitRoot, timeout: 60000 });
  } catch (err) {
    throw httpError(400, `清理 Worktree 记录失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  const entries = `${result.stderr || ''}\n${result.stdout || ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_WORKTREES)
    .map((line) => {
      const match = /^(?:Would remove|Removing)\s+(.+?)(?::\s*(.*))?$/i.exec(line);
      return match
        ? { name: match[1], path: match[1], reason: match[2] || '' }
        : { name: '', path: '', reason: line };
    });
  const after = dryRun ? null : await listWorktrees(projectPath, { env, run });
  return {
    projectPath,
    gitRoot,
    dryRun,
    candidates: entries,
    pruned: dryRun ? [] : entries,
    count: entries.length,
    worktrees: after ? after.worktrees : null,
  };
}
