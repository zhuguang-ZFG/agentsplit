import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findGitRootUp } from './workspace.js';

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

function defaultRun(command, args, { env, cwd, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        env: env || process.env,
        cwd,
        timeout,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = String(stdout || '');
          err.stderr = String(stderr || '');
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

function commandFailure(err) {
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

async function requireDirectory(rawPath) {
  const target = path.resolve(String(rawPath || '.').trim() || '.');
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw httpError(400, `目录不存在：${target}`, 'INVALID_DIR');
  }
  if (!stat.isDirectory()) throw httpError(400, `不是目录：${target}`, 'INVALID_DIR');
  return target;
}

function parsePorcelainZ(stdout) {
  const changes = [];
  const tokens = String(stdout || '').split('\u0000');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (!filePath || x === '!') continue;
    if (x === '?' && y === '?') {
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
    let oldPath = null;
    if (x === 'R' || x === 'C') {
      oldPath = tokens[i + 1] || null;
      i++;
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
  return changes;
}

function countChanges(changes) {
  const counts = { total: changes.length, staged: 0, unstaged: 0, untracked: 0 };
  for (const change of changes) {
    if (change.untracked) counts.untracked += 1;
    else {
      if (change.staged) counts.staged += 1;
      if (change.unstaged) counts.unstaged += 1;
    }
  }
  return counts;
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
  const max = Math.max(1, Number(limit) || MAX_CHANGES);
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
  const all = parsePorcelainZ(stdout);
  const truncated = all.length > max;
  const changes = truncated ? all.slice(0, max) : all;
  return {
    projectPath,
    gitRoot,
    isGit: true,
    changes,
    counts: countChanges(all),
    truncated,
  };
}

function normalizeRelativeFile(gitRoot, file) {
  const raw = String(file ?? '').trim();
  if (!raw || raw.includes('\u0000')) throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  if (/^(?:[A-Za-z]:)?[\\/]/.test(raw)) throw httpError(400, '只接受仓库内的相对路径', 'INVALID_FILE');
  const rel = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
  const segments = rel.split('/');
  if (!segments.length || segments.some((seg) => !seg || seg === '..')) {
    throw httpError(400, '文件路径不合法', 'INVALID_FILE');
  }
  const abs = path.resolve(gitRoot, ...segments);
  const rootAbs = path.resolve(gitRoot);
  if (!abs.startsWith(rootAbs + path.sep)) {
    throw httpError(400, '文件路径超出仓库范围', 'INVALID_FILE');
  }
  return { rel: segments.join('/'), abs };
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

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let sliced = buf.subarray(0, maxBytes).toString('utf8');
  const lastNewline = sliced.lastIndexOf('\n');
  if (lastNewline > maxBytes * 0.5) sliced = sliced.slice(0, lastNewline + 1);
  return { text: sliced, truncated: true };
}

function synthesizeUntrackedDiff(rel, buffer, totalSize) {
  if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
    return { diff: `Binary file ${rel} (${totalSize} bytes)`, binary: true, truncated: false };
  }
  const text = buffer.toString('utf8');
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
  const { rel, abs } = normalizeRelativeFile(gitRoot, file);
  const wantStaged = staged === true || staged === 1 || staged === '1' || staged === 'true';

  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  if (wantStaged) args.push('--cached');
  args.push('--', rel);

  let diff = '';
  try {
    const res = await run(gitCommand(env), args, { env, cwd: gitRoot, timeout: 20000 });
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
    if (stat && stat.isSymbolicLink()) {
      let target = '';
      try {
        target = fs.readlinkSync(abs);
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
    if (stat && stat.isFile()) {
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

  const cut = truncateUtf8(diff, Math.max(64, maxBytes));
  diff = cut.text;
  if (cut.truncated) truncated = true;

  return {
    gitRoot,
    file: rel,
    staged: wantStaged,
    diff,
    binary,
    truncated,
    untracked,
  };
}

async function requireGitRoot(rawPath) {
  const projectPath = await requireDirectory(rawPath);
  const gitRoot = findGitRootUp(projectPath);
  if (!gitRoot) throw httpError(400, '当前工程不是 Git 仓库', 'NOT_GIT');
  return { projectPath, gitRoot };
}

async function validateBranchName(name, env, run) {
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

export async function createBranch(rawPath, name, { env = process.env, run = defaultRun, from = null } = {}) {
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

export async function switchBranch(rawPath, name, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const branchName = await validateBranchName(name, env, run);
  try {
    await run(gitCommand(env), ['switch', branchName], { env, cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    throw httpError(400, `切换分支失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listBranches(projectPath, { env, run });
}

export async function stageFile(rawPath, file, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const { rel } = normalizeRelativeFile(gitRoot, file);
  try {
    await run(gitCommand(env), ['add', '--', rel], { env, cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    throw httpError(502, `暂存失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listProjectChanges(projectPath, { env, run });
}

export async function unstageFile(rawPath, file, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const { rel } = normalizeRelativeFile(gitRoot, file);
  try {
    await run(gitCommand(env), ['restore', '--staged', '--', rel], { env, cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    throw httpError(502, `取消暂存失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listProjectChanges(projectPath, { env, run });
}

export async function stageAllFiles(rawPath, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  try {
    await run(gitCommand(env), ['add', '-A', '--', '.'], { env, cwd: gitRoot, timeout: 15000 });
  } catch (err) {
    throw httpError(502, `暂存全部变更失败：${commandFailure(err)}`, 'GIT_FAILED');
  }
  return listProjectChanges(projectPath, { env, run });
}

export async function commitChanges(rawPath, message, { env = process.env, run = defaultRun } = {}) {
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

export async function pushChanges(rawPath, { env = process.env, run = defaultRun } = {}) {
  const { gitRoot } = await requireGitRoot(rawPath);
  let stdout = '';
  let stderr = '';
  try {
    const res = await run(gitCommand(env), ['push'], {
      env: nonInteractiveEnv(env),
      cwd: gitRoot,
      timeout: 60000,
    });
    stdout = res.stdout || '';
    stderr = res.stderr || '';
  } catch (err) {
    const detail = commandFailure(err);
    if (/has no upstream branch|no configured push destination|set-upstream/i.test(detail)) {
      throw httpError(400, '当前分支没有上游分支，请先执行 git push -u origin <branch>', 'NO_UPSTREAM');
    }
    throw httpError(502, `推送失败：${detail}`, 'GIT_PUSH_FAILED');
  }
  return { ok: true, output: `${stdout}${stderr}`.trim().slice(0, 2000) };
}

export async function discardFile(rawPath, file, { env = process.env, run = defaultRun } = {}) {
  const { projectPath, gitRoot } = await requireGitRoot(rawPath);
  const { rel, abs } = normalizeRelativeFile(gitRoot, file);
  const before = await listProjectChanges(projectPath, { env, run });
  const entry = before.changes.find((change) => change.path === rel);
  if (entry && !entry.untracked && !entry.unstaged) {
    throw httpError(409, '该文件没有未暂存的改动可丢弃；如需撤回暂存请使用「取消暂存」', 'NOTHING_TO_DISCARD');
  }
  if (entry?.untracked) {
    let stat = null;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      stat = null;
    }
    if (!stat) throw httpError(404, `文件不存在：${rel}`, 'FILE_NOT_FOUND');
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw httpError(400, `只能丢弃普通文件：${rel}`, 'INVALID_FILE');
    }
    await fsp.rm(abs, { force: true });
  } else {
    const args = entry?.status === 'added' && entry?.staged
      ? ['restore', '--staged', '--worktree', '--', rel]
      : ['restore', '--worktree', '--', rel];
    try {
      await run(gitCommand(env), args, { env, cwd: gitRoot, timeout: 15000 });
    } catch (err) {
      throw httpError(502, `丢弃变更失败：${commandFailure(err)}`, 'GIT_FAILED');
    }
  }
  return listProjectChanges(projectPath, { env, run });
}
