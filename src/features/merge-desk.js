import fs from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveCommandInvocation, runCommandCapture } from '../command-launch.js';
import { serializeFileMutation, writeFileAtomic } from '../file-store.js';
import { isRealPathInside, openVerifiedRegularFile } from '../project-files.js';
import { createProtocolError } from '../protocol.js';
import { runVerification, suggestVerifyCommands } from '../capabilities/verify.js';

const MAX_CONFLICTS = 80;
const MAX_CONTENT_BYTES = 256 * 1024;
const STAGE_READ_CONCURRENCY = 8;
const MISSING_WORKING = Object.freeze({ exists: false, content: '', binary: false, truncated: false, hash: '' });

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

function gitEnv(env = process.env) {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_EDITOR: 'true',
    GIT_PAGER: 'cat',
    GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM ?? '0',
  };
}

function gitCommand(env) {
  return String(env?.AGENTSPLIT_GIT || 'git');
}

async function runGit(cwd, args, { env = process.env, timeout = 30000, input } = {}) {
  return runCommandCapture(gitCommand(env), args, {
    cwd, env: gitEnv(env), timeoutMs: timeout, maxBuffer: 4 * 1024 * 1024, input,
  });
}

async function gitText(cwd, args, options = {}) {
  try {
    const result = await runGit(cwd, args, options);
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return { ok: false, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || ''), error };
  }
}

function cleanRelativeFile(value) {
  const raw = String(value || '').split(path.sep).join('/');
  if (!raw || raw.length > 1024 || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.includes('\0') || raw.includes(':')) {
    throw createProtocolError('INVALID_ARGUMENTS', '冲突文件路径不合法', 400);
  }
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw createProtocolError('INVALID_ARGUMENTS', '冲突文件路径不能越出工程目录', 400);
  }
  return parts.join('/');
}

async function resolveWorktree(rawPath, defaultCwd) {
  const target = path.resolve(String(rawPath || defaultCwd || ''));
  let stat;
  try { stat = await fs.stat(target); } catch { /* handled below */ }
  if (!stat?.isDirectory()) throw createProtocolError('INVALID_ARGUMENTS', `工程目录不存在：${target}`, 400);
  const top = await gitText(target, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw createProtocolError('NOT_GIT', '当前目录不是 Git 工作区', 400);
  const root = path.resolve(top.stdout.trim());
  const gitDirResult = await gitText(target, ['rev-parse', '--git-dir']);
  const gitDir = gitDirResult.ok ? path.resolve(target, gitDirResult.stdout.trim()) : path.join(root, '.git');
  return { target, root, gitDir };
}

async function detectOperation(gitDir) {
  const exists = async (name) => {
    try { await fs.access(path.join(gitDir, name)); return true; } catch { return false; }
  };
  if (await exists('rebase-merge') || await exists('rebase-apply')) return 'rebase';
  if (await exists('MERGE_HEAD')) return 'merge';
  if (await exists('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (await exists('REVERT_HEAD')) return 'revert';
  return '';
}

async function listConflictFiles(root, env) {
  const result = await gitText(root, ['diff', '--name-only', '--diff-filter=U', '-z'], { env });
  if (!result.ok) throw createProtocolError('GIT_FAILED', `无法读取冲突列表：${result.stderr || result.error?.message || ''}`, 502);
  const all = [...new Set(result.stdout.split('\0').filter(Boolean))];
  return { files: all.slice(0, MAX_CONFLICTS), total: all.length };
}

async function isConflictFile(root, file, env) {
  const result = await gitText(root, ['--literal-pathspecs', 'diff', '--name-only', '--diff-filter=U', '-z', '--', file], { env });
  if (!result.ok) throw createProtocolError('GIT_FAILED', `无法校验冲突状态：${result.stderr || result.error?.message || ''}`, 502);
  return result.stdout.split('\0').includes(file);
}

function decodeStageBuffer(buffer, truncated) {
  if (buffer.includes(0)) return { exists: true, content: '', binary: true, truncated: false };
  let bytes = buffer;
  if (truncated) {
    // Trim a split multi-byte UTF-8 sequence at the capture boundary.
    let start = bytes.length - 1;
    while (start >= 0 && bytes.length - start <= 3 && (bytes[start] & 0xc0) === 0x80) start -= 1;
    if (start >= 0) {
      const lead = bytes[start];
      let expected = 1;
      if ((lead & 0xe0) === 0xc0) expected = 2;
      else if ((lead & 0xf0) === 0xe0) expected = 3;
      else if ((lead & 0xf8) === 0xf0) expected = 4;
      if (bytes.length - start < expected) bytes = bytes.subarray(0, start);
    }
  }
  if (!isUtf8(bytes)) return { exists: true, content: '', binary: true, truncated };
  return { exists: true, content: bytes.toString('utf8'), binary: false, truncated };
}

function readStage(root, stage, file, env, { maxBytes = MAX_CONTENT_BYTES, timeout = 30000 } = {}) {
  const missing = { exists: false, content: '', binary: false, truncated: false };
  return new Promise((resolve) => {
    const childEnv = gitEnv(env);
    const invocation = resolveCommandInvocation(gitCommand(env), ['show', `:${stage}:${file}`], { env: childEnv });
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: root,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      resolve(missing);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already exited */ }
      finish(missing);
    }, timeout);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      const remaining = maxBytes - total;
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        total = maxBytes;
        // The stage definitely exists once Git streams content; stop reading a
        // huge blob instead of letting the capture buffer grow without bound.
        try { child.kill(); } catch { /* already exited */ }
        finish(decodeStageBuffer(Buffer.concat(chunks, total), true));
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    child.stderr.on('data', () => { /* status comes from the exit code */ });
    child.on('error', () => finish(missing));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(missing);
        return;
      }
      finish(decodeStageBuffer(Buffer.concat(chunks, total), false));
    });
  });
}

async function hashHandle(handle) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let binary = false;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    const slice = buffer.subarray(0, bytesRead);
    if (!binary && slice.includes(0)) binary = true;
    hash.update(slice);
  }
  return { hash: hash.digest('hex'), binary };
}

async function resolveSafeWorkingTarget(rootReal, file, { createParents = false } = {}) {
  const segments = file.split('/');
  const name = segments.pop();
  let current = rootReal;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const next = path.join(current, segment);
    let stat = null;
    try {
      stat = await fs.lstat(next);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (!stat) {
      if (!createParents) {
        current = path.join(current, segment, ...segments.slice(index + 1));
        return { target: path.join(current, name), parent: current };
      }
      try {
        await fs.mkdir(next);
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
      stat = await fs.lstat(next);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createProtocolError('INVALID_ARGUMENTS', `冲突文件路径包含符号链接或非目录：${file}`, 400);
    }
    const real = await fs.realpath(next);
    if (!isRealPathInside(rootReal, real)) {
      throw createProtocolError('INVALID_ARGUMENTS', `冲突文件路径越出仓库：${file}`, 400);
    }
    current = real;
  }
  const target = path.join(current, name);
  let stat = null;
  try {
    stat = await fs.lstat(target);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createProtocolError('INVALID_ARGUMENTS', `冲突文件不是普通文件：${file}`, 400);
    }
    const real = await fs.realpath(target);
    if (!isRealPathInside(rootReal, real)) {
      throw createProtocolError('INVALID_ARGUMENTS', `冲突文件路径越出仓库：${file}`, 400);
    }
  }
  return { target, parent: current };
}

async function readWorking(root, file, rootReal = '') {
  const abs = path.join(root, file);
  let opened;
  try {
    opened = await openVerifiedRegularFile(abs, { rootReal: rootReal || root });
  } catch {
    // Missing files, symlinks and paths escaping the repository all read as absent.
    return { ...MISSING_WORKING };
  }
  try {
    const stat = opened.stat;
    if (stat.size > MAX_CONTENT_BYTES) {
      const { hash, binary } = await hashHandle(opened.handle);
      return { exists: true, content: '', binary, truncated: true, hash };
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await opened.handle.read(buffer, offset, stat.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const bytes = offset === stat.size ? buffer : buffer.subarray(0, offset);
    return {
      ...decodeStageBuffer(bytes, false),
      hash: crypto.createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return { ...MISSING_WORKING };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function buildStatus(rawPath, defaultCwd, env) {
  const { root, gitDir } = await resolveWorktree(rawPath, defaultCwd);
  const rootReal = await fs.realpath(root).catch(() => root);
  const operation = await detectOperation(gitDir);
  const { files, total } = await listConflictFiles(root, env);
  // Each conflict needs three `git show` calls; run them with bounded
  // concurrency so a large conflict set does not serialize 240+ subprocesses.
  const conflicts = await mapLimit(files, STAGE_READ_CONCURRENCY, async (file) => {
    const [base, ours, theirs, working] = await Promise.all([
      readStage(root, 1, file, env), readStage(root, 2, file, env), readStage(root, 3, file, env), readWorking(root, file, rootReal),
    ]);
    return { file, base, ours, theirs, working, hash: working.hash };
  });
  return {
    ok: true, path: root, operation, conflicts,
    conflictCount: total,
    conflictsTruncated: total > conflicts.length,
  };
}

export const routes = [
  {
    method: 'GET', path: '/api/merge-desk/status',
    handler: ({ query, defaultCwd, env }) => buildStatus(query.get('path'), defaultCwd, env),
  },
  {
    method: 'POST', path: '/api/merge-desk/resolve',
    handler: async ({ body, defaultCwd, env }) => {
      const { root } = await resolveWorktree(body.path, defaultCwd);
      const rootReal = await fs.realpath(root).catch(() => root);
      const file = cleanRelativeFile(body.file);
      if (typeof body.expectedHash !== 'string') {
        throw createProtocolError('INVALID_ARGUMENTS', '缺少 expectedHash，请刷新冲突文件后重试', 400);
      }
      const lockTarget = (await resolveSafeWorkingTarget(rootReal, file)).target;
      await serializeFileMutation(lockTarget, async () => {
        if (!(await isConflictFile(root, file, env))) {
          throw createProtocolError('NOT_CONFLICTED', `文件当前没有未解决冲突：${file}`, 409);
        }
        const current = await readWorking(root, file, rootReal);
        if (body.expectedHash !== current.hash) {
          throw createProtocolError('FILE_CHANGED', '冲突文件已被其他窗口修改，请刷新后重试', 409);
        }
        if (body.delete === true) {
          const { target } = await resolveSafeWorkingTarget(rootReal, file);
          let removed = await gitText(root, ['--literal-pathspecs', 'rm', '-f', '--', file], { env });
          if (!removed.ok) removed = await gitText(root, ['--literal-pathspecs', 'rm', '-f', '--cached', '--ignore-unmatch', '--', file], { env });
          if (!removed.ok) {
            throw createProtocolError('GIT_FAILED', `移除冲突文件失败：${removed.stderr || removed.error?.message || ''}`, 502);
          }
          try { await fs.rm(target, { force: true }); } catch { /* already removed */ }
        } else {
          if (typeof body.content !== 'string') throw createProtocolError('INVALID_ARGUMENTS', '请提供解决后的文件内容', 400);
          if (Buffer.byteLength(body.content, 'utf8') > 2 * 1024 * 1024) throw createProtocolError('INVALID_ARGUMENTS', '解决结果超过 2 MB 上限', 400);
          const { target } = await resolveSafeWorkingTarget(rootReal, file, { createParents: true });
          await writeFileAtomic(target, body.content, { encoding: 'utf8' });
          const staged = await gitText(root, ['--literal-pathspecs', 'add', '--', file], { env });
          if (!staged.ok) throw createProtocolError('GIT_FAILED', `暂存解决结果失败：${staged.stderr || staged.error?.message || ''}`, 502);
        }
      });
      const remaining = await listConflictFiles(root, env);
      return {
        ok: true, file, remaining: remaining.files, conflictCount: remaining.total,
        conflictsTruncated: remaining.total > remaining.files.length,
      };
    },
  },
  {
    method: 'POST', path: '/api/merge-desk/action',
    handler: async ({ body, defaultCwd, env }) => {
      const { root, gitDir } = await resolveWorktree(body.path, defaultCwd);
      const action = String(body.action || '').trim();
      if (!['abort', 'continue'].includes(action)) throw createProtocolError('INVALID_ARGUMENTS', '只支持 abort 或 continue', 400);
      const operation = await detectOperation(gitDir);
      if (!operation) throw createProtocolError('NO_OPERATION', '当前没有进行中的 merge / rebase / cherry-pick', 409);
      if (action === 'continue') {
        const remaining = await listConflictFiles(root, env);
        if (remaining.total) throw createProtocolError('CONFLICTS_REMAIN', `仍有 ${remaining.total} 个冲突未解决`, 409, { files: remaining.files });
      }
      const command = operation === 'merge' ? ['merge'] : [operation];
      const result = await gitText(root, [...command, `--${action}`], { env, timeout: 120000 });
      if (!result.ok) throw createProtocolError('GIT_FAILED', `${operation} --${action} 失败：${result.stderr || result.error?.message || ''}`, 409);
      return { ok: true, action, operation, path: root, output: `${result.stdout}${result.stderr}`.slice(0, 1000), ...(await buildStatus(root, defaultCwd, env)) };
    },
  },
  {
    method: 'POST', path: '/api/merge-desk/verify',
    handler: async ({ body, defaultCwd, env }) => {
      const { root } = await resolveWorktree(body.path, defaultCwd);
      const commands = Array.isArray(body.commands) && body.commands.length ? body.commands : await suggestVerifyCommands(root);
      return runVerification({ cwd: root, commands, env, timeoutMs: Number(body.timeoutMs) || 120000 });
    },
  },
];

export function start() {
  return () => {};
}
