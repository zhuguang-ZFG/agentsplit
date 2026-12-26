import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { runCommandCapture } from './command-launch.js';
import { runWithInput } from './git-run.js';
import { serializeFileMutation } from './file-store.js';
import { findGitRootUp, hasLiteralBackslashPath } from './workspace.js';
import { removeStashEntry } from './git-stash-store.js';

export { runWithInput } from './git-run.js';

const MAX_CHANGES = 500;
const MAX_DIFF_BYTES = 512 * 1024;
const DEFAULT_SYNTH_BYTES = 256 * 1024;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function gitCommand(env) {
  return String(env?.AGENTSPLIT_GIT || 'git');
}

function defaultRun(command, args, { env, cwd, timeout = 15000, input = null } = {}) {
  if (input !== null && input !== undefined) {
    return runWithInput(command, args, { env, cwd, timeout, input });
  }
  return runCommandCapture(command, args, {
    env: env || process.env,
    cwd,
    timeoutMs: timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** Serialize HEAD-mutating git operations against one resolved repository root. */
async function lockedGitOp(rawPath, task) {
  const { gitRoot } = await requireGitRoot(rawPath);
  const realRoot = await fsp.realpath(gitRoot).catch(() => path.resolve(gitRoot));
  return serializeFileMutation(path.join(realRoot, '.git', '__agentsplit_repo_lock__'), task);
}

export function commandFailure(err) {
  const text = String(err?.stderr || err?.stdout || err?.message || '').trim();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.slice(-3).join(' | ') || '未知错误').slice(0, 500);
}

function nonInteractiveEnv(env) {
  return { ...(env || process.env), GIT_TERMINAL_PROMPT: '0' };
}

function literalPathspecEnv(env) {
  return { ...(env || process.env), GIT_LITERAL_PATHSPECS: '1' };
}

function isPathInsideRoot(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function resolveRealPathIfExists(target) {
  try {
    return await fsp.realpath(target);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw httpError(400, '无法验证文件路径', 'INVALID_FILE');
  }
}

async function assertRepoPathContained(gitRoot, abs, { followFinal = false } = {}) {
  const rootReal = (await resolveRealPathIfExists(gitRoot)) || path.resolve(gitRoot);
  // Walk up to the nearest existing ancestor so deleted tracked files still
  // work, while any symlink/junction component that leaves the repository is
  // rejected before git can follow it.
  let ancestor = path.dirname(abs);
  let parentReal = null;
  for (;;) {
    parentReal = await resolveRealPathIfExists(ancestor);
    if (parentReal) break;
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!parentReal || !isPathInsideRoot(rootReal, parentReal)) {
    throw httpError(400, '文件路径超出仓库范围', 'INVALID_FILE');
  }
  if (followFinal) {
    const targetReal = await resolveRealPathIfExists(abs);
    if (targetReal && !isPathInsideRoot(rootReal, targetReal)) {
      throw httpError(400, '文件路径超出仓库范围', 'INVALID_FILE');
    }
  }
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

function parsePorcelainZ(stdout, maxChanges) {
  const changes = [];
  const counts = { total: 0, staged: 0, unstaged: 0, untracked: 0 };
  const output = String(stdout || '');
  let truncated = false;
  let offset = 0;

  while (offset < output.length) {
    const entryEnd = output.indexOf('\u0000', offset);
    const entry = output.slice(offset, entryEnd < 0 ? output.length : entryEnd);
    offset = entryEnd < 0 ? output.length : entryEnd + 1;
    if (entry.length < 4 || entry[0] === '!') continue;

    const x = entry[0];
    const y = entry[1];
    let oldPath = null;
    if (x === 'R' || x === 'C') {
      const oldPathEnd = output.indexOf('\u0000', offset);
      if (changes.length < maxChanges) {
        const value = output.slice(offset, oldPathEnd < 0 ? output.length : oldPathEnd);
        oldPath = value || null;
      }
      offset = oldPathEnd < 0 ? output.length : oldPathEnd + 1;
    }

    const untracked = x === '?' && y === '?';
    counts.total += 1;
    if (untracked) {
      counts.untracked += 1;
    } else {
      if (x !== ' ') counts.staged += 1;
      if (y !== ' ') counts.unstaged += 1;
    }

    if (changes.length >= maxChanges) {
      truncated = true;
      continue;
    }

    const filePath = entry.slice(3);
    if (untracked) {
      changes.push({
        path: filePath,
        oldPath: null,
        status: 'untracked',
        indexStatus: '?',
        worktreeStatus: '?',
        staged: false,
        unstaged: false,
        untracked: true,
      });
      continue;
    }

    let status;
    if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
      status = 'conflicted';
    } else {
      const code = y !== ' ' ? y : x;
      status =
        { A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', M: 'modified' }[code] || 'modified';
    }
    changes.push({
      path: filePath,
      oldPath,
      status,
      indexStatus: x,
      worktreeStatus: y,
      staged: x !== ' ',
      unstaged: y !== ' ',
      untracked: false,
    });
  }

  return { changes, counts, truncated };
}

/**
 * List working-tree changes for the Git repository containing `rawPath`.
 * Returns a UI-friendly payload even when the directory is not a Git repository.
 */
export async function listProjectChanges(rawPath, { env = process.env, run = defaultRun, limit = MAX_CHANGES } = {}) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  const emptyCounts = { total: 0, staged: 0, unstaged: 0, untracked: 0 };
  if (!gitRoot) {
    return {
      projectPath,
      gitRoot: null,
      isGit: false,
      changes: [],
      counts: emptyCounts,
      truncated: false,
    };
  }
  const max = Math.max(1, Math.floor(Number(limit) || MAX_CHANGES));
  let stdout;
  try {
    const res = await run(gitCommand(env), ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      env,
      cwd: gitRoot,
      timeout: 20000,
    });
    stdout = res.stdout;
  } catch (err) {
    return {
      projectPath,
      gitRoot,
      isGit: true,
      changes: [],
      counts: emptyCounts,
      truncated: false,
      error: `读取 Git 状态失败：${commandFailure(err)}`,
    };
  }
  const { changes, counts, truncated } = parsePorcelainZ(stdout, max);
  return {
    projectPath,
    gitRoot,
    isGit: true,
    changes,
    counts,
    truncated,
  };
}

async function normalizeRelativeFile(
  gitRoot,
  file,
  {
    followFinal = false,
    preserveLiteralBackslash = false,
    env = process.env,
    run = defaultRun,
  } = {},
) {
  const raw = String(file ?? '');
  if (!raw || raw.includes('\u0000')) throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  const driveRelative = process.platform === 'win32' && /^[A-Za-z]:/.test(raw);
  if (driveRelative || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw)) {
    throw httpError(400, '只接受仓库内的相对路径', 'INVALID_FILE');
  }
  // POSIX filenames may legally contain backslashes. Keep them when the file
  // exists or Git reports the path as changed; otherwise accept Windows separators.
  const slashRaw = raw.replace(/\\/g, '/');
  const slashSegments = slashRaw.replace(/^\.\/+/, '').split('/');
  if (!slashSegments.length || slashSegments.some((seg) => !seg || seg === '..')) {
    throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  }
  let keepBackslash = process.platform !== 'win32' && preserveLiteralBackslash;
  if (process.platform !== 'win32' && raw.includes('\\') && !keepBackslash) {
    keepBackslash = hasLiteralBackslashPath(gitRoot, raw);
    if (!keepBackslash) {
      try {
        fs.lstatSync(path.resolve(gitRoot, slashRaw));
      } catch {
        keepBackslash = await isLiteralPathTracked(gitRoot, raw, env, run);
      }
    }
  }
  const rel = (keepBackslash ? raw : slashRaw)
    .replace(/^\.\/+/, '');
  const segments = rel.split('/');
  if (!segments.length || segments.some((seg) => !seg || seg === '..')) {
    throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  }
  const abs = path.resolve(gitRoot, ...segments);
  const rootAbs = path.resolve(gitRoot);
  if (abs === rootAbs || !isPathInsideRoot(rootAbs, abs)) {
    throw httpError(400, '文件路径超出仓库范围', 'INVALID_FILE');
  }
  await assertRepoPathContained(gitRoot, abs, { followFinal });
  return { rel: segments.join('/'), abs };
}

async function isLiteralPathTracked(gitRoot, raw, env, run) {
  const rel = String(raw).replace(/^\.\/+/, '');
  try {
    const res = await run(gitCommand(env), ['ls-files', '--error-unmatch', '-z', '--', rel], {
      env: literalPathspecEnv(env),
      cwd: gitRoot,
      timeout: 10000,
    });
    return String(res?.stdout || '').split('\u0000').some((entry) => entry === rel);
  } catch (err) {
    // --error-unmatch exits 1 when the path is not in the index. Any other
    // failure (missing git, timeout, corrupt index) must not turn a tracked
    // file into a bogus normalized path.
    if (Number(err?.code) === 1) return false;
    throw httpError(502, `检查文件跟踪状态失败：${commandFailure(err)}`, 'DIFF_FAILED');
  }
}

async function isTrackedInIndex(gitRoot, rel, env, run) {
  try {
    const res = await run(gitCommand(env), ['ls-files', '--error-unmatch', '--', rel], {
      env: literalPathspecEnv(env),
      cwd: gitRoot,
      timeout: 10000,
    });
    // Real git prints the matched path and exits 0 for tracked entries. Treat
    // an empty successful output as untracked so simple test doubles keep
    // exercising the synthesized-diff path.
    return Boolean(String(res?.stdout || '').trim());
  } catch (err) {
    // --error-unmatch exits 1 when the path is not in the index. Any other
    // failure (missing git, timeout, corrupt index) must not turn a tracked
    // file into a bogus synthesized "new file" diff.
    if (Number(err?.code) === 1) return false;
    throw httpError(502, `检查文件跟踪状态失败：${commandFailure(err)}`, 'DIFF_FAILED');
  }
}

async function readFilePrefix(abs, maxBytes) {
  const handle = await fsp.open(abs, 'r');
  try {
    const stat = await handle.stat();
    const size = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(size);
    if (size > 0) await handle.read(buffer, 0, size, 0);
    return { buffer, totalSize: stat.size };
  } finally {
    await handle.close().catch(() => {});
  }
}

function trimIncompleteUtf8Tail(buffer) {
  let end = buffer.length;
  if (!end) return buffer;
  let start = end - 1;
  while (start >= 0 && end - start <= 3 && (buffer[start] & 0xc0) === 0x80) start -= 1;
  if (start < 0) return buffer.subarray(0, 0);
  const lead = buffer[start];
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  return end - start < expected ? buffer.subarray(0, start) : buffer;
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (buf.length <= limit) return { text, truncated: false };
  let sliced = trimIncompleteUtf8Tail(buf.subarray(0, Math.min(buf.length, limit))).toString('utf8');
  const lastNewline = sliced.lastIndexOf('\n');
  if (lastNewline > limit * 0.5) sliced = sliced.slice(0, lastNewline + 1);
  return { text: sliced, truncated: true };
}

function synthesizeUntrackedDiff(rel, buffer, totalSize) {
  if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
    return { diff: `Binary file ${rel} (${totalSize} bytes)`, binary: true, truncated: false };
  }
  const text = trimIncompleteUtf8Tail(buffer).toString('utf8');
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const header = [
    `diff --git a/${rel} b/${rel}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${rel}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ];
  const diff = `${header.join('\n')}\n${lines.map((line) => `+${line}`).join('\n')}${lines.length ? '\n' : ''}`;
  return { diff, binary: false, truncated: totalSize > buffer.length };
}

/**
 * Return a unified diff for one repository-relative file. Handles staged and unstaged
 * changes, and synthesizes an added-file diff for untracked files.
 */
export async function getProjectFileDiff(
  rawPath,
  file,
  { staged = false, env = process.env, run = defaultRun, maxBytes = MAX_DIFF_BYTES, synthMaxBytes = DEFAULT_SYNTH_BYTES } = {},
) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) throw httpError(400, '当前工程不是 Git 仓库', 'NOT_GIT');
  const { rel, abs } = await normalizeRelativeFile(gitRoot, file, { env, run });
  const wantStaged = staged === true || staged === 1 || staged === '1' || staged === 'true';

  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  if (wantStaged) args.push('--cached');
  args.push('--', rel);

  let diff = '';
  try {
    const res = await run(gitCommand(env), args, { env: literalPathspecEnv(env), cwd: gitRoot, timeout: 20000 });
    diff = res.stdout || '';
  } catch (err) {
    throw httpError(502, `读取 Diff 失败：${commandFailure(err)}`, 'DIFF_FAILED');
  }

  let binary = /^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff);
  let untracked = false;
  let truncated = false;

  if (!diff && !wantStaged) {
    let stat = null;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      stat = null;
    }
    // An empty unstaged diff is expected for staged-only changes and other
    // tracked files whose worktree matches the index. Only synthesize a new
    // file diff when git confirms the path is not tracked at all.
    if (stat && !(await isTrackedInIndex(gitRoot, rel, env, run))) {
      if (stat.isSymbolicLink()) {
        // Keep the symlink metadata response, but do not disclose a target
        // outside the repository. Dangling links are treated conservatively.
        let target = '';
        try {
          const rootReal = await fsp.realpath(gitRoot).catch(() => path.resolve(gitRoot));
          const fileReal = await fsp.realpath(abs);
          if (isPathInsideRoot(rootReal, fileReal)) target = fs.readlinkSync(abs);
        } catch {
          target = '';
        }
        return {
          gitRoot,
          file: rel,
          staged: false,
          diff: `Symbolic link ${rel}${target ? ` -> ${target}` : ''}`,
          binary: true,
          truncated: false,
          untracked: true,
        };
      }
      if (stat.isFile()) {
        const rootReal = await fsp.realpath(gitRoot).catch(() => path.resolve(gitRoot));
        const fileReal = await fsp.realpath(abs).catch(() => path.resolve(abs));
        if (!isPathInsideRoot(rootReal, fileReal)) {
          throw httpError(400, '文件路径超出仓库范围', 'INVALID_FILE');
        }
        untracked = true;
        const { buffer, totalSize } = await readFilePrefix(abs, Math.max(1, synthMaxBytes));
        const syn = synthesizeUntrackedDiff(rel, buffer, totalSize);
        return {
          gitRoot,
          file: rel,
          staged: false,
          diff: syn.diff,
          binary: syn.binary,
          truncated: syn.truncated,
          untracked: true,
        };
      }
    }
  }

  const diffHash = crypto.createHash('sha256').update(diff).digest('hex');
  const cut = truncateUtf8(diff, Math.max(64, maxBytes));
  diff = cut.text;
  if (cut.truncated) truncated = true;

  return {
    gitRoot,
    file: rel,
    staged: wantStaged,
    diffHash: truncated ? null : diffHash,
    diff,
    binary,
    truncated,
    untracked,
  };
}

export async function requireGitRoot(rawPath) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) throw httpError(400, '当前工程不是 Git 仓库', 'NOT_GIT');
  return { projectPath, gitRoot };
}

export async function validateBranchName(name, env, run) {
  const value = String(name ?? '').trim();
  if (!value || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) {
    throw httpError(400, '分支名不合法', 'INVALID_BRANCH');
  }
  try {
    await run(gitCommand(env), ['check-ref-format', '--branch', value], { env, timeout: 10000 });
  } catch {
    throw httpError(400, `分支名不合法：${value}`, 'INVALID_BRANCH');
  }
  return value;
}

/** List local and remote branches with ahead/behind tracking information. */
export async function listBranches(rawPath, { env = process.env, run = defaultRun, limit = 200 } = {}) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) {
    return { projectPath, gitRoot: null, isGit: false, current: null, detached: false, local: [], remote: [] };
  }
  const [currentResult, refsResult] = await Promise.allSettled([
    run(gitCommand(env), ['branch', '--show-current'], { env, cwd: gitRoot, timeout: 10000 }),
    run(
      gitCommand(env),
      [
        'for-each-ref',
        '--format=%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(objectname:short)%00%(committerdate:iso8601)',
        'refs/heads',
        'refs/remotes',
      ],
      { env, cwd: gitRoot, timeout: 15000 },
    ),
  ]);
  if (refsResult.status === 'rejected') {
    return {
      projectPath,
      gitRoot,
      isGit: true,
      current: null,
      detached: false,
      local: [],
      remote: [],
      error: `读取分支失败：${commandFailure(refsResult.reason)}`,
    };
  }
  const current = currentResult.status === 'fulfilled' ? currentResult.value.stdout.trim() || null : null;
  const local = [];
  const remote = [];
  for (const line of String(refsResult.value.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [refname, short, upstream, track, hash, date] = line.split('\u0000');
    if (!refname) continue;
    if (refname.startsWith('refs/heads/')) {
      const name = short || refname.slice('refs/heads/'.length);
      const ahead = /ahead (\d+)/.exec(track || '');
      const behind = /behind (\d+)/.exec(track || '');
      local.push({
        name,
        current: name === current,
        upstream: upstream || null,
        ahead: ahead ? Number(ahead[1]) : 0,
        behind: behind ? Number(behind[1]) : 0,
        gone: /gone/.test(track || ''),
        hash: hash || null,
        date: date || null,
      });
    } else if (refname.startsWith('refs/remotes/')) {
      if (refname.endsWith('/HEAD')) continue;
      const rest = refname.slice('refs/remotes/'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) continue;
      remote.push({
        name: short || rest,
        remote: rest.slice(0, slash),
        branch: rest.slice(slash + 1),
        hash: hash || null,
        date: date || null,
      });
    }
  }
  const max = Math.max(1, Number(limit) || 200);
  return {
    projectPath,
    gitRoot,
    isGit: true,
    current,
    detached: !current,
    local: local.slice(0, max),
    remote: remote.slice(0, max),
  };
}

export function createBranch(rawPath, name, options = {}) {
  return lockedGitOp(rawPath, () => createBranchUnlocked(rawPath, name, options));
}

async function createBranchUnlocked(rawPath, name, { env = process.env, run = defaultRun, from = null } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const branchName = await validateBranchName(name, env, run);
  const args = ['switch', '-c', branchName];
  if (from) args.push(await validateBranchName(from, env, run));
  try {
    await run(gitCommand(env), args, { env, cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    const detail = commandFailure(err);
    if (/already exists/i.test(detail)) {
      throw httpError(409, `分支已存在：${branchName}`, 'BRANCH_EXISTS');
    }
    throw httpError(400, `创建分支失败：${detail}`, 'GIT_FAILED');
  }
  return listBranches(projectPath, { env, run });
}

export function switchBranch(rawPath, name, options = {}) {
  return lockedGitOp(rawPath, () => switchBranchUnlocked(rawPath, name, options));
}

async function switchBranchUnlocked(rawPath, name, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const branchName = await validateBranchName(name, env, run);
  try {
    await run(gitCommand(env), ['switch', branchName], { env, cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    throw httpError(400, `切换分支失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listBranches(projectPath, { env, run });
}

function validateRemoteName(value) {
  const remote = String(value ?? '').trim();
  if (!remote) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(remote)) {
    throw httpError(400, `远程名不合法：${remote.slice(0, 40)}`, 'INVALID_REMOTE');
  }
  return remote;
}

export async function fetchGitRemote(
  rawPath,
  { remote = '', prune = true, env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const remoteName = validateRemoteName(remote);
  const args = ['fetch'];
  if (prune !== false) args.push('--prune');
  if (remoteName) args.push(remoteName);
  let output = '';
  try {
    const res = await run(gitCommand(env), args, {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 120000,
    });
    output = `${res?.stdout || ''}${res?.stderr || ''}`.trim().slice(0, 2000);
  } catch (err) {
    throw httpError(502, `获取远程更新失败：${commandFailure(err)}`, 'GIT_FETCH_FAILED');
  }
  const branches = await listBranches(projectPath, { env, run });
  return { ...branches, ok: true, remote: remoteName || null, output };
}

export function pullChanges(rawPath, options = {}) {
  return lockedGitOp(rawPath, () => pullChangesUnlocked(rawPath, options));
}

async function pullChangesUnlocked(
  rawPath,
  { rebase = false, ffOnly = true, env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const branch = await currentBranchName(projectPath, { env, run });
  if (!branch) {
    throw httpError(400, '当前处于游离 HEAD，无法拉取分支；请先切换到本地分支', 'DETACHED_HEAD');
  }
  const args = ['pull'];
  if (rebase) args.push('--rebase');
  else if (ffOnly !== false) args.push('--ff-only');
  let output = '';
  try {
    const res = await run(gitCommand(env), args, {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 120000,
    });
    output = `${res?.stdout || ''}${res?.stderr || ''}`.trim().slice(0, 2000);
  } catch (err) {
    const detail = commandFailure(err);
    const nonFastForward = /non-fast-forward|not possible to fast-forward|divergent|conflict/i.test(detail);
    throw httpError(
      nonFastForward ? 409 : 502,
      nonFastForward
        ? `拉取失败（分支已分叉或存在冲突，无法快进）：${detail}`
        : `拉取失败：${detail}`,
      nonFastForward ? 'PULL_NOT_FAST_FORWARD' : 'GIT_PULL_FAILED',
    );
  }
  const branches = await listBranches(projectPath, { env, run });
  return { ...branches, ok: true, branch, rebase: Boolean(rebase), output };
}

export function deleteBranch(rawPath, name, options = {}) {
  return lockedGitOp(rawPath, () => deleteBranchUnlocked(rawPath, name, options));
}

async function deleteBranchUnlocked(
  rawPath,
  name,
  { force = false, env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const branchName = await validateBranchName(name, env, run);
  const current = await currentBranchName(projectPath, { env, run });
  if (branchName === current) {
    throw httpError(400, `不能删除当前所在分支（${branchName}），请先切换到其他分支`, 'BRANCH_IS_CURRENT');
  }
  try {
    await run(gitCommand(env), ['branch', force ? '-D' : '-d', '--', branchName], {
      env,
      cwd: gitRoot,
      timeout: 15000,
    });
  } catch (err) {
    const detail = commandFailure(err);
    if (!force && /not fully merged/i.test(detail)) {
      throw httpError(
        409,
        `分支 ${branchName} 尚未完全合并到上游或 HEAD`,
        'BRANCH_NOT_MERGED',
      );
    }
    throw httpError(400, `删除分支失败：${detail}`, 'GIT_FAILED');
  }
  const branches = await listBranches(projectPath, { env, run });
  return { ...branches, deleted: branchName, forced: Boolean(force) };
}

export async function stageFile(rawPath, file, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const { rel } = await normalizeRelativeFile(gitRoot, file, { followFinal: true, env, run });
  try {
    await run(gitCommand(env), ['add', '--', rel], { env: literalPathspecEnv(env), cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    throw httpError(502, `暂存失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listProjectChanges(projectPath, { env, run });
}

export async function unstageFile(rawPath, file, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const { rel } = await normalizeRelativeFile(gitRoot, file, { env, run });
  try {
    await run(gitCommand(env), ['restore', '--staged', '--', rel], {
      env: literalPathspecEnv(env),
      cwd: gitRoot,
      timeout: 15000,
    });
  } catch (err) {
    // An unborn branch has no HEAD for restore to use as its source. Removing
    // only the index entry also preserves edits made since the file was added.
    try {
      await run(gitCommand(env), ['rev-parse', '--verify', '--quiet', 'HEAD'], { env, cwd: gitRoot, timeout: 10000 });
    } catch (headError) {
      if (headError?.code === 1) {
        try {
          await run(gitCommand(env), ['rm', '--cached', '-f', '--', rel], {
            env: literalPathspecEnv(env), cwd: gitRoot, timeout: 15000,
          });
          return listProjectChanges(projectPath, { env, run });
        } catch (removeError) {
          throw httpError(502, `取消暂存失败：${commandFailure(removeError)}`, 'GIT_FAILED');
        }
      }
    }
    throw httpError(502, `取消暂存失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listProjectChanges(projectPath, { env, run });
}

export async function stageAllFiles(rawPath, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  try {
    await run(gitCommand(env), ['add', '-A', '--', '.'], {
      env: literalPathspecEnv(env),
      cwd: gitRoot,
      timeout: 15000,
    });
  } catch (err) {
    throw httpError(502, `暂存全部变更失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listProjectChanges(projectPath, { env, run });
}

export function commitChanges(rawPath, message, options = {}) {
  return lockedGitOp(rawPath, () => commitChangesUnlocked(rawPath, message, options));
}

async function commitChangesUnlocked(rawPath, message, { env = process.env, run = defaultRun } = {}) {
  const cleanMessage = String(message ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleanMessage || cleanMessage.length > 5000 || cleanMessage.includes('\u0000')) {
    throw httpError(400, '提交信息不能为空且最多 5000 个字符', 'INVALID_MESSAGE');
  }
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  let stdout = '';
  try {
    const res = await run(gitCommand(env), ['commit', '-m', cleanMessage], {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 30000,
    });
    stdout = res.stdout || '';
  } catch (err) {
    const detail = commandFailure(err);
    if (/nothing to commit|no changes added to commit/i.test(detail)) {
      throw httpError(409, '没有已暂存的变更可提交，请先暂存文件', 'NOTHING_TO_COMMIT');
    }
    throw httpError(502, `提交失败：${detail}`, 'GIT_COMMIT_FAILED');
  }
  const hash = /^\[[^\]]+\s+([0-9a-f]{4,40})\]/m.exec(stdout)?.[1] || null;
  return {
    ok: true,
    hash,
    output: stdout.trim().slice(0, 2000),
    changes: await listProjectChanges(projectPath, { env, run }),
  };
}

function normalizeCommitHash(value) {
  const hash = String(value ?? '').trim();
  if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) throw httpError(400, '提交哈希不合法', 'INVALID_COMMIT');
  return hash.toLowerCase();
}

function parseCommitRecords(stdout, { withBody = false } = {}) {
  return String(stdout || '')
    .split('\x1e')
    .map((record) => record.replace(/^\r?\n/, '').trimEnd())
    .filter(Boolean)
    .map((record) => {
      const parts = record.split('\x00');
      if (parts.length < 6 || !parts[0]) return null;
      if (withBody) {
        const [hash, shortHash, author, authorEmail, date, committer, committerEmail, committedAt, refs, subject, body] = parts;
        return {
          hash: hash.trim(),
          shortHash: (shortHash || hash.slice(0, 7)).trim(),
          author: author || '',
          authorEmail: authorEmail || '',
          date: date || null,
          committer: committer || '',
          committerEmail: committerEmail || '',
          committedAt: committedAt || null,
          refs: String(refs || '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
          subject: subject || '',
          body: body || '',
        };
      }
      const [hash, shortHash, author, date, refs, subject] = parts;
      return {
        hash: hash.trim(),
        shortHash: (shortHash || hash.slice(0, 7)).trim(),
        author: author || '',
        date: date || null,
        refs: String(refs || '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
        subject: subject || '',
      };
    })
    .filter(Boolean);
}

async function currentBranchName(rawPath, { env = process.env, run = defaultRun } = {}) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) return null;
  try {
    const res = await run(gitCommand(env), ['branch', '--show-current'], { env, cwd: gitRoot, timeout: 10000 });
    return res.stdout.trim() || null;
  } catch {
    return null;
  }
}

export function amendCommit(rawPath, message, options = {}) {
  return lockedGitOp(rawPath, () => amendCommitUnlocked(rawPath, message, options));
}

async function amendCommitUnlocked(rawPath, message, { env = process.env, run = defaultRun } = {}) {
  const cleanMessage = message === undefined || message === null ? '' : String(message).replace(/\r\n/g, '\n').trim();
  if (cleanMessage.length > 5000 || cleanMessage.includes('\u0000')) {
    throw httpError(400, '提交信息最多 5000 个字符', 'INVALID_MESSAGE');
  }
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const args = ['commit', '--amend'];
  if (cleanMessage) args.push('-m', cleanMessage);
  else args.push('--no-edit');
  let stdout = '';
  try {
    const res = await run(gitCommand(env), args, {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 30000,
    });
    stdout = res.stdout || '';
  } catch (err) {
    const detail = commandFailure(err);
    if (/no commit|does not have any commits yet|bad revision/i.test(detail)) {
      throw httpError(400, '当前仓库还没有可修改的提交', 'NO_COMMITS');
    }
    if (/nothing to commit|no changes added to commit/i.test(detail)) {
      throw httpError(409, '没有可 amend 的变更或提交信息', 'NOTHING_TO_AMEND');
    }
    throw httpError(502, `Amend 失败：${detail}`, 'GIT_AMEND_FAILED');
  }
  const hash = /^\[[^\]]+\s+([0-9a-f]{4,40})\]/m.exec(stdout)?.[1] || null;
  return {
    ok: true,
    hash,
    output: stdout.trim().slice(0, 2000),
    changes: await listProjectChanges(projectPath, { env, run }),
  };
}

function cleanHistoryFilter(value, label, maxLength = 120) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw httpError(400, `${label}不合法`, 'INVALID_FILTER');
  }
  return text;
}

export async function listCommits(
  rawPath,
  {
    file = '',
    limit = 20,
    offset = 0,
    search = '',
    author = '',
    since = '',
    until = '',
    branch = '',
    env = process.env,
    run = defaultRun,
  } = {},
) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  const max = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const start = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(offset) || 0)));
  const cleanSearch = cleanHistoryFilter(search, '搜索', 200);
  const cleanAuthor = cleanHistoryFilter(author, '作者', 100);
  const cleanSince = cleanHistoryFilter(since, '起始时间', 64);
  const cleanUntil = cleanHistoryFilter(until, '结束时间', 64);
  const cleanBranch = cleanHistoryFilter(branch, '分支', 200);
  if (cleanBranch && !/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(cleanBranch)) {
    throw httpError(400, '分支名不合法', 'INVALID_BRANCH');
  }
  if (!gitRoot) {
    return { projectPath, gitRoot: null, isGit: false, file: null, offset: start, limit: max, hasMore: false, nextOffset: start, commits: [], filters: null };
  }
  const filePath = String(file ?? '');
  const rel = filePath ? (await normalizeRelativeFile(gitRoot, filePath, { env, run })).rel : null;
  const args = ['log', '-n', String(max + 1), '--format=%H%x00%h%x00%an%x00%aI%x00%D%x00%s%x1e'];
  if (start > 0) args.push(`--skip=${start}`);
  if (cleanSearch) args.push('--fixed-strings', '--regexp-ignore-case', `--grep=${cleanSearch}`);
  if (cleanAuthor) args.push(`--author=${cleanAuthor}`);
  if (cleanSince) args.push(`--since=${cleanSince}`);
  if (cleanUntil) args.push(`--until=${cleanUntil}`);
  if (cleanBranch) args.push(cleanBranch);
  if (rel) args.push('--', rel);
  let stdout;
  try {
    const res = await run(gitCommand(env), args, {
      env: rel ? literalPathspecEnv(env) : env,
      cwd: gitRoot,
      timeout: 15000,
    });
    stdout = res.stdout || '';
  } catch (err) {
    const detail = commandFailure(err);
    if (/does not have any commits yet|unknown revision|bad default revision|bad revision/i.test(detail)) {
      return { projectPath, gitRoot, isGit: true, file: rel, offset: start, limit: max, hasMore: false, nextOffset: start, commits: [], empty: true };
    }
    throw httpError(502, `读取提交历史失败：${detail}`, 'GIT_LOG_FAILED');
  }
  const parsed = parseCommitRecords(stdout);
  const commits = parsed.slice(0, max);
  const hasMore = parsed.length > max;
  return {
    projectPath,
    gitRoot,
    isGit: true,
    file: rel,
    filters: { search: cleanSearch, author: cleanAuthor, since: cleanSince, until: cleanUntil, branch: cleanBranch },
    offset: start,
    limit: max,
    hasMore,
    nextOffset: start + commits.length,
    commits,
  };
}

export async function getCommitDetails(
  rawPath,
  hash,
  { env = process.env, run = defaultRun, maxBytes = MAX_DIFF_BYTES } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const cleanHash = normalizeCommitHash(hash);
  const format = '%H%x00%h%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%D%x00%s%x00%b';
  let metaStdout;
  try {
    const res = await run(gitCommand(env), ['show', '-s', `--format=${format}`, cleanHash], {
      env,
      cwd: gitRoot,
      timeout: 15000,
    });
    metaStdout = res.stdout || '';
  } catch (err) {
    const detail = commandFailure(err);
    if (/bad object|unknown revision|invalid object name|ambiguous argument/i.test(detail)) {
      throw httpError(404, `提交不存在：${cleanHash}`, 'COMMIT_NOT_FOUND');
    }
    throw httpError(502, `读取提交失败：${detail}`, 'GIT_SHOW_FAILED');
  }
  const commit = parseCommitRecords(`${metaStdout}\x1e`, { withBody: true })[0];
  if (!commit) throw httpError(404, `提交不存在：${cleanHash}`, 'COMMIT_NOT_FOUND');

  const files = [];
  try {
    const res = await run(gitCommand(env), ['show', '--numstat', '--format=', cleanHash], {
      env,
      cwd: gitRoot,
      timeout: 15000,
    });
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [addedRaw, deletedRaw, ...rest] = line.split('\t');
      const filePath = rest.join('\t').trim();
      if (!filePath) continue;
      const binary = addedRaw === '-' || deletedRaw === '-';
      files.push({
        path: filePath,
        additions: binary ? null : Number(addedRaw) || 0,
        deletions: binary ? null : Number(deletedRaw) || 0,
        binary,
      });
      if (files.length >= 200) break;
    }
  } catch {
    // File stats are best-effort; keep the diff.
  }

  let diff = '';
  let truncated = false;
  let diffError = null;
  try {
    const res = await run(
      gitCommand(env),
      ['show', '--no-color', '--no-ext-diff', '--no-textconv', '--format=', '--patch', cleanHash],
      { env, cwd: gitRoot, timeout: 20000 },
    );
    const cut = truncateUtf8(res.stdout || '', Math.max(64, maxBytes));
    diff = cut.text;
    truncated = cut.truncated;
  } catch (err) {
    diffError = commandFailure(err);
  }
  return { projectPath, gitRoot, commit, files, diff, truncated, diffError };
}

function normalizeStashIndex(value) {
  const raw = String(value ?? '0').trim();
  const match = /^(?:stash@\{(\d+)\}|(\d+))$/.exec(raw);
  const index = Number(match?.[1] ?? match?.[2]);
  if (!Number.isInteger(index) || index < 0 || index > 999) {
    throw httpError(400, 'Stash 索引不合法', 'INVALID_STASH');
  }
  return index;
}

export async function listStashes(rawPath, { limit = 20, env = process.env, run = defaultRun } = {}) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) return { projectPath, gitRoot: null, isGit: false, stashes: [] };
  let stdout = '';
  try {
    const res = await run(gitCommand(env), ['stash', 'list', '--format=%gd%x00%H%x00%aI%x00%gs%x1e'], {
      env,
      cwd: gitRoot,
      timeout: 15000,
    });
    stdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `读取 Stash 列表失败：${commandFailure(err)}`, 'STASH_LIST_FAILED');
  }
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  const stashes = String(stdout || '')
    .split('\x1e')
    .map((record) => record.replace(/^\r?\n/, '').trimEnd())
    .filter(Boolean)
    .map((record) => {
      const [ref, hash, date, message] = record.split('\x00');
      const indexMatch = /stash@\{(\d+)\}/.exec(ref || '');
      if (!indexMatch) return null;
      return {
        ref: ref.trim(),
        index: Number(indexMatch[1]),
        hash: (hash || '').trim(),
        date: date || null,
        message: (message || '').trim(),
      };
    })
    .filter(Boolean)
    .slice(0, max);
  return { projectPath, gitRoot, isGit: true, stashes };
}

export async function stashChanges(
  rawPath,
  { message = '', includeUntracked = true, keepIndex = false } = {},
  { env = process.env, run = defaultRun } = {},
) {
  const cleanMessage = String(message ?? '').replace(/\r\n/g, '\n').trim();
  if (cleanMessage.length > 200 || cleanMessage.includes('\u0000')) {
    throw httpError(400, 'Stash 说明最多 200 个字符', 'INVALID_STASH_MESSAGE');
  }
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const args = ['stash', 'push'];
  if (includeUntracked) args.push('--include-untracked');
  if (keepIndex) args.push('--keep-index');
  args.push('-m', cleanMessage || `AgentSplit stash ${new Date().toISOString()}`);
  let stdout = '';
  try {
    const res = await run(gitCommand(env), args, {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 30000,
    });
    stdout = `${res.stdout || ''}${res.stderr || ''}`;
  } catch (err) {
    const detail = commandFailure(err);
    if (/no local changes to save/i.test(detail)) {
      throw httpError(409, '没有可 Stash 的本地变更', 'NOTHING_TO_STASH');
    }
    throw httpError(502, `Stash 失败：${detail}`, 'STASH_FAILED');
  }
  if (/no local changes to save/i.test(stdout)) {
    throw httpError(409, '没有可 Stash 的本地变更', 'NOTHING_TO_STASH');
  }
  return {
    ok: true,
    output: stdout.trim().slice(0, 2000),
    changes: await listProjectChanges(projectPath, { env, run }),
    stashes: (await listStashes(projectPath, { env, run })).stashes,
  };
}

export async function stashAction(
  rawPath,
  action,
  index = 0,
  { expectedHash, env = process.env, run = defaultRun } = {},
) {
  const cleanAction = String(action || '').trim();
  if (!['pop', 'apply', 'drop'].includes(cleanAction)) {
    throw httpError(400, '不支持的 Stash 操作', 'INVALID_STASH_ACTION');
  }
  const stashIndex = normalizeStashIndex(index);
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(expectedHash)) {
    throw httpError(409, 'Stash 列表已更新，请刷新后重新选择', 'STASH_CHANGED');
  }
  let currentHash;
  try {
    const resolved = await run(gitCommand(env), ['rev-parse', '--verify', `stash@{${stashIndex}}`], {
      env, cwd: gitRoot, timeout: 10000,
    });
    currentHash = String(resolved.stdout || '').trim();
  } catch (err) {
    if (err?.code !== 128 && err?.code !== 1) {
      throw httpError(502, `读取 Stash 失败：${commandFailure(err)}`, 'STASH_FAILED');
    }
  }
  if (currentHash !== expectedHash) {
    throw httpError(409, 'Stash 列表已更新，请刷新后重新选择', 'STASH_CHANGED');
  }
  let stdout = '';
  try {
    const apply = async (hash) => {
      const res = await run(gitCommand(env), ['stash', 'apply', hash], {
        env: nonInteractiveEnv(env), cwd: gitRoot, timeout: 30000,
      });
      return `${res.stdout || ''}${res.stderr || ''}`;
    };
    stdout = cleanAction === 'apply'
      ? await apply(expectedHash)
      : await removeStashEntry(gitRoot, stashIndex, expectedHash, {
          command: gitCommand(env), env, run, apply: cleanAction === 'pop' ? apply : null,
        });
  } catch (err) {
    if (err?.status) throw err;
    const detail = commandFailure(err);
    if (cleanAction !== 'drop' && /conflict|would be overwritten|needs merge/i.test(detail)) {
      throw httpError(409, `Stash 应用冲突：${detail}`, 'STASH_CONFLICT');
    }
    throw httpError(502, `Stash ${cleanAction} 失败：${detail}`, 'STASH_FAILED');
  }
  return {
    ok: true,
    action: cleanAction,
    index: stashIndex,
    output: stdout.trim().slice(0, 2000),
    changes: await listProjectChanges(projectPath, { env, run }),
    stashes: (await listStashes(projectPath, { env, run })).stashes,
  };
}

function splitUnifiedDiff(diff) {
  // Split on LF only: a trailing CR is file content (CRLF files) and must reach `git apply` intact.
  const lines = String(diff || '').split('\n');
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('@@ ')) starts.push(i);
  }
  if (!starts.length) {
    return { header: lines.join('\n').replace(/\n+$/, ''), hunks: [] };
  }
  const header = lines.slice(0, starts[0]).join('\n').replace(/\n+$/, '');
  const hunks = starts.map((start, index) =>
    lines
      .slice(start, index + 1 < starts.length ? starts[index + 1] : lines.length)
      .join('\n')
      .replace(/\n+$/, ''),
  );
  return { header, hunks };
}

export async function getStashDiff(
  rawPath,
  index = 0,
  { expectedHash, env = process.env, run = defaultRun, maxBytes = MAX_DIFF_BYTES } = {},
) {
  const stashIndex = normalizeStashIndex(index);
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const ref = `stash@{${stashIndex}}`;
  if (expectedHash !== undefined && (typeof expectedHash !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(expectedHash))) {
    throw httpError(400, 'Stash 哈希不合法', 'INVALID_STASH');
  }
  const target = expectedHash || ref;
  let stdout = '';
  let thrown = null;
  try {
    const res = await run(
      gitCommand(env),
      ['stash', 'show', '--no-color', '--no-ext-diff', '--no-textconv', '-p', '--include-untracked', target],
      { env, cwd: gitRoot, timeout: 20000 },
    );
    stdout = res.stdout || '';
  } catch (err) {
    thrown = err;
    try {
      const res = await run(
        gitCommand(env),
        ['stash', 'show', '--no-color', '--no-ext-diff', '--no-textconv', '-p', target],
        { env, cwd: gitRoot, timeout: 20000 },
      );
      stdout = res.stdout || '';
      thrown = null;
    } catch (fallbackErr) {
      thrown = fallbackErr;
    }
  }
  if (thrown) {
    throw httpError(502, `读取 Stash Diff 失败：${commandFailure(thrown)}`, 'STASH_DIFF_FAILED');
  }
  const stash = (await listStashes(projectPath, { env, run })).stashes.find((item) => expectedHash ? item.hash === expectedHash : item.index === stashIndex) || null;
  const cut = truncateUtf8(stdout, Math.max(64, maxBytes));
  return { projectPath, gitRoot, index: stashIndex, ref, stash, diff: cut.text, truncated: cut.truncated };
}

export async function applyFileHunk(
  rawPath,
  file,
  hunkIndex,
  { reverse = false, expectedDiffHash, env = process.env, run = defaultRun } = {},
) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const { rel } = await normalizeRelativeFile(gitRoot, file, { followFinal: true, env, run });
  const index = Number(hunkIndex);
  if (!Number.isInteger(index) || index < 0) {
    throw httpError(400, 'Hunk 索引不合法', 'INVALID_HUNK');
  }
  if (typeof expectedDiffHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDiffHash)) {
    throw httpError(409, '请刷新 Diff 后重新选择变更块', 'DIFF_CHANGED');
  }
  const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  if (reverse) diffArgs.push('--cached');
  diffArgs.push('--', rel);
  let diffStdout = '';
  try {
    const res = await run(gitCommand(env), diffArgs, {
      env: literalPathspecEnv(env),
      cwd: gitRoot,
      timeout: 20000,
    });
    diffStdout = res.stdout || '';
  } catch (err) {
    throw httpError(502, `读取 Diff 失败：${commandFailure(err)}`, 'DIFF_FAILED');
  }
  if (crypto.createHash('sha256').update(diffStdout).digest('hex') !== expectedDiffHash) {
    throw httpError(409, '文件变更已更新，请查看最新 Diff 后重新选择变更块', 'DIFF_CHANGED');
  }
  if (Buffer.byteLength(diffStdout, 'utf8') > MAX_DIFF_BYTES) {
    throw httpError(409, 'Diff 已截断，无法按变更块操作，请在编辑器中查看完整差异', 'DIFF_TRUNCATED');
  }
  const { header, hunks } = splitUnifiedDiff(diffStdout);
  if (!hunks.length) throw httpError(409, '当前文件没有可应用的 Change Hunk', 'NO_HUNKS');
  if (index >= hunks.length) {
    throw httpError(400, `Hunk 索引超出范围（共 ${hunks.length} 块）`, 'INVALID_HUNK');
  }
  const patch = `${header}\n${hunks[index]}\n`;
  const applyArgs = ['apply', '--cached', '--whitespace=nowarn'];
  if (reverse) applyArgs.push('--reverse');
  applyArgs.push('-');
  try {
    await run(gitCommand(env), applyArgs, {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 15000,
      input: patch,
    });
  } catch (err) {
    throw httpError(409, `应用变更块失败：${commandFailure(err)}`, 'HUNK_APPLY_FAILED');
  }
  return {
    ok: true,
    file: rel,
    hunkIndex: index,
    reverse: Boolean(reverse),
    changes: await listProjectChanges(projectPath, { env, run }),
  };
}

export async function pushChanges(rawPath, { env = process.env, run = defaultRun } = {}) {
  const { gitRoot } = await requireGitRoot(rawPath);
  const branch = await currentBranchName(rawPath, { env, run });
  const gitEnv = nonInteractiveEnv(env);
  let stdout = '';
  let stderr = '';
  try {
    const res = await run(gitCommand(env), ['push'], { env: gitEnv, cwd: gitRoot, timeout: 60000 });
    stdout = res.stdout || '';
    stderr = res.stderr || '';
    return { ok: true, branch: branch || null, upstreamSet: false, output: `${stdout}${stderr}`.trim().slice(0, 2000) };
  } catch (err) {
    const detail = commandFailure(err);
    if (/has no upstream branch|no configured push destination|set-upstream/i.test(detail)) {
      if (!branch) {
        throw httpError(400, '当前处于游离 HEAD，无法自动设置上游分支', 'DETACHED_HEAD');
      }
      const remote = await resolvePushRemote(gitRoot, branch, env, run);
      try {
        const res = await run(gitCommand(env), ['push', '-u', remote, branch], {
          env: gitEnv,
          cwd: gitRoot,
          timeout: 60000,
        });
        return {
          ok: true,
          branch,
          upstreamSet: true,
          output: `${res.stdout || ''}${res.stderr || ''}`.trim().slice(0, 2000),
        };
      } catch (retryErr) {
        throw httpError(
          502,
          `推送失败（自动设置上游 ${branch} → ${remote}）：${commandFailure(retryErr)}`,
          'GIT_PUSH_FAILED',
        );
      }
    }
    throw httpError(502, `推送失败：${detail}`, 'GIT_PUSH_FAILED');
  }
}

/**
 * Merge one commit-ish into the current branch of a working tree. The source is
 * resolved to a full commit hash before use (no option injection), uncommitted
 * tracked changes block the merge, and conflicting merges abort by default and
 * return the conflict list.
 */
export function mergeRef(rawPath, source, options = {}) {
  return lockedGitOp(rawPath, () => mergeRefUnlocked(rawPath, source, options));
}

async function mergeRefUnlocked(
  rawPath,
  source,
  { env = process.env, run = defaultRun, noFf = false, message = '', expectedHead = '', abortOnConflict = true } = {},
) {
  const sourceText = String(source ?? '').trim();
  if (!sourceText || sourceText.length > 200 || /[\u0000-\u001f\u007f]/.test(sourceText) || sourceText.startsWith('-')) {
    throw httpError(400, '合并来源不合法', 'INVALID_SOURCE');
  }
  const cleanMessage = message === undefined || message === null ? '' : String(message).replace(/\r\n/g, '\n').trim();
  if (cleanMessage.length > 5000 || cleanMessage.includes('\u0000')) {
    throw httpError(400, '合并提交信息最多 5000 个字符', 'INVALID_MESSAGE');
  }
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  let sourceHash = '';
  try {
    const res = await run(gitCommand(env), ['rev-parse', '--verify', '--quiet', `${sourceText}^{commit}`], {
      env,
      cwd: gitRoot,
      timeout: 10000,
    });
    sourceHash = String(res.stdout || '').trim();
  } catch {
    throw httpError(400, `合并来源不存在或不是提交：${sourceText}`, 'INVALID_SOURCE');
  }
  if (!/^[0-9a-f]{40}$/i.test(sourceHash)) throw httpError(400, `合并来源不存在或不是提交：${sourceText}`, 'INVALID_SOURCE');
  let head = '';
  try {
    const res = await run(gitCommand(env), ['rev-parse', 'HEAD'], { env, cwd: gitRoot, timeout: 10000 });
    head = String(res.stdout || '').trim();
  } catch {
    throw httpError(400, '当前仓库还没有任何提交', 'NO_COMMITS');
  }
  const expected = String(expectedHead ?? '').trim().toLowerCase();
  if (expected) {
    if (!/^[0-9a-f]{4,40}$/.test(expected)) throw httpError(400, 'expectedHead 不合法', 'INVALID_EXPECTED_HEAD');
    if (!head.toLowerCase().startsWith(expected)) {
      throw httpError(409, `HEAD 已变化（当前 ${head.slice(0, 8)}，期望 ${expected}）`, 'HEAD_CHANGED');
    }
  }
  try {
    const res = await run(gitCommand(env), ['status', '--porcelain=v1', '-z', '--untracked-files=no'], {
      env,
      cwd: gitRoot,
      timeout: 15000,
    });
    if (String(res.stdout || '').trim()) {
      throw httpError(409, '工作区有未提交的修改，请先提交或暂存后再合并', 'WORKTREE_DIRTY');
    }
  } catch (err) {
    if (err?.status) throw err;
    throw httpError(502, `读取 Git 状态失败：${commandFailure(err)}`, 'GIT_STATUS_FAILED');
  }
  // Re-read HEAD immediately before merging so the check and merge are not
  // separated by unrelated work; a concurrent advance surfaces as HEAD_CHANGED.
  try {
    const fresh = String((await run(gitCommand(env), ['rev-parse', 'HEAD'], { env, cwd: gitRoot, timeout: 10000 })).stdout || '').trim();
    if (fresh && fresh !== head) {
      if (expected) {
        throw httpError(409, `HEAD 已变化（当前 ${fresh.slice(0, 8)}，期望 ${expected}）`, 'HEAD_CHANGED');
      }
      head = fresh;
    }
  } catch (err) {
    if (err?.status) throw err;
  }
  const args = ['merge', '--no-edit'];
  if (noFf === true) args.push('--no-ff');
  if (cleanMessage) args.push('-m', cleanMessage);
  args.push(sourceHash);
  try {
    const res = await run(gitCommand(env), args, { env: nonInteractiveEnv(env), cwd: gitRoot, timeout: 60000 });
    const output = `${res.stdout || ''}${res.stderr || ''}`.trim().slice(0, 2000);
    const alreadyUpToDate = /Already up[ -]to[ -]date/i.test(output);
    let newHead = head;
    try {
      const headRes = await run(gitCommand(env), ['rev-parse', 'HEAD'], { env, cwd: gitRoot, timeout: 10000 });
      newHead = String(headRes.stdout || '').trim() || head;
    } catch {
      // keep the pre-merge head when re-reading fails
    }
    if (expected && !alreadyUpToDate && newHead !== sourceHash) {
      // A merge commit's first parent must be the HEAD we validated before merging.
      let firstParent = '';
      try {
        firstParent = String((await run(gitCommand(env), ['rev-parse', '--verify', '--quiet', 'HEAD^1'], { env, cwd: gitRoot, timeout: 10000 })).stdout || '').trim();
      } catch {
        firstParent = '';
      }
      if (firstParent && firstParent !== head) {
        const err = httpError(
          409,
          `合并已完成（合并提交 ${newHead.slice(0, 8)}），但合并期间 HEAD 被外部 Git 进程推进（第一父提交 ${firstParent.slice(0, 8)} ≠ 校验的 ${head.slice(0, 8)}），请检查仓库历史`,
          'MERGE_HEAD_CONCURRENT',
        );
        err.mergeCompleted = true;
        err.head = newHead;
        throw err;
      }
    }
    return {
      ok: true,
      head: newHead,
      source: sourceText,
      sourceHash,
      alreadyUpToDate,
      noFf: noFf === true,
      output,
      changes: await listProjectChanges(projectPath, { env, run }),
    };
  } catch (err) {
    if (err?.status) throw err;
    const detail = commandFailure(err);
    let conflicts = [];
    try {
      const res = await run(gitCommand(env), ['diff', '--name-only', '--diff-filter=U'], { env, cwd: gitRoot, timeout: 15000 });
      conflicts = String(res.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 200);
    } catch {
      // conflict list unavailable; fall through to the generic error below
    }
    if (conflicts.length) {
      let aborted = false;
      if (abortOnConflict !== false) {
        try {
          await run(gitCommand(env), ['merge', '--abort'], { env: nonInteractiveEnv(env), cwd: gitRoot, timeout: 30000 });
          aborted = true;
        } catch {
          aborted = false;
        }
      }
      const error = httpError(
        409,
        `合并 ${sourceText} 产生冲突：${conflicts.join('、')}${aborted ? '（已自动中止合并，工作区保持原状）' : '（合并处于冲突状态，请手动解决或执行 git merge --abort）'}`,
        'MERGE_CONFLICT',
      );
      error.conflicts = conflicts;
      error.aborted = aborted;
      throw error;
    }
    if (/not something we can merge|bad object|unknown revision/i.test(detail)) {
      throw httpError(400, `无法合并 ${sourceText}：${detail}`, 'INVALID_SOURCE');
    }
    throw httpError(502, `合并失败：${detail}`, 'GIT_MERGE_FAILED');
  }
}

async function resolvePushRemote(gitRoot, branch, env, run) {
  const readConfig = async (key) => {
    try {
      const res = await run(gitCommand(env), ['config', '--get', key], {
        env: nonInteractiveEnv(env),
        cwd: gitRoot,
        timeout: 10000,
      });
      return String(res?.stdout || '').trim();
    } catch {
      return '';
    }
  };
  const configured =
    (await readConfig(`branch.${branch}.pushRemote`)) ||
    (await readConfig('remote.pushDefault')) ||
    (await readConfig(`branch.${branch}.remote`));
  if (configured) return configured;
  try {
    const res = await run(gitCommand(env), ['remote'], {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 10000,
    });
    const remotes = String(res?.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (remotes.includes('origin')) return 'origin';
    if (remotes.length === 1) return remotes[0];
    if (remotes.length > 1) {
      throw httpError(
        409,
        `当前分支未配置上游，且仓库存在多个远程（${remotes.join('、')}）；请先设置上游或 pushRemote`,
        'AMBIGUOUS_PUSH_REMOTE',
      );
    }
  } catch (err) {
    if (err?.status === 409) throw err;
    // Diagnostics are best-effort; keep the historical origin fallback.
  }
  return 'origin';
}

async function statusEntryFor(gitRoot, rel, { env, run }) {
  let stdout;
  try {
    const res = await run(gitCommand(env), ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', rel], {
      env: literalPathspecEnv(env),
      cwd: gitRoot,
      timeout: 20000,
    });
    stdout = res.stdout;
  } catch (err) {
    throw httpError(502, `读取 Git 状态失败：${commandFailure(err)}`, 'GIT_STATUS_FAILED');
  }
  const { changes } = parsePorcelainZ(stdout, 1000);
  return changes.find((change) => change.path === rel) || null;
}

export async function discardFile(rawPath, file, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const rawFile = String(file ?? '');
  const probe = rawFile.replace(/^\.\/+/, '');
  const canProbeLiteral =
    process.platform !== 'win32' &&
    probe.includes('\\') &&
    !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(probe) &&
    !probe.split('/').some((segment) => !segment || segment === '..');
  // Query only the target path: the capped change list omits entries past
  // MAX_CHANGES, which would otherwise misclassify untracked files as tracked.
  const literalEntry = canProbeLiteral ? await statusEntryFor(gitRoot, probe, { env, run }) : null;
  const { rel, abs } = await normalizeRelativeFile(gitRoot, rawFile, {
    preserveLiteralBackslash: Boolean(literalEntry),
    env,
    run,
  });
  const entry = literalEntry && rel === probe ? literalEntry : await statusEntryFor(gitRoot, rel, { env, run });
  if (entry && !entry.untracked && !entry.unstaged) {
    throw httpError(409, '该文件没有未暂存的改动可丢弃；如需撤回暂存请使用「取消暂存」', 'NOTHING_TO_DISCARD');
  }
  if (entry?.untracked) {
    // lstat/rm must never follow a symlinked/junction parent directory out of
    // the repository; verify the resolved parent stays inside gitRoot.
    let rootReal;
    let parentReal;
    try {
      rootReal = await fsp.realpath(gitRoot);
    } catch {
      rootReal = path.resolve(gitRoot);
    }
    try {
      parentReal = await fsp.realpath(path.dirname(abs));
    } catch {
      throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
    }
    const comparable = (value) => {
      const resolved = path.resolve(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const rootCmp = comparable(rootReal);
    const parentCmp = comparable(parentReal);
    const rootPrefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
    if (parentCmp !== rootCmp && !parentCmp.startsWith(rootPrefix)) {
      throw httpError(400, '文件路径超出仓库范围', 'INVALID_FILE');
    }
    const safeAbs = path.join(parentReal, path.basename(abs));
    let stat = null;
    try {
      stat = fs.lstatSync(safeAbs);
    } catch {
      stat = null;
    }
    if (!stat) throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw httpError(400, `只能丢弃普通文件：${rel}`, 'INVALID_FILE');
    }
    await fsp.rm(safeAbs, { force: true });
  } else {
    await assertRepoPathContained(gitRoot, abs, { followFinal: true });
    const args = entry?.status === 'added' && entry?.staged
      ? ['restore', '--staged', '--worktree', '--', rel]
      : ['restore', '--worktree', '--', rel];
    try {
      await run(gitCommand(env), args, { env: literalPathspecEnv(env), cwd: gitRoot, timeout: 15000 });
    } catch (err) {
      throw httpError(502, `丢弃变更失败：${commandFailure(err)}`, 'GIT_FAILED');
    }
  }
  return listProjectChanges(projectPath, { env, run });
}
