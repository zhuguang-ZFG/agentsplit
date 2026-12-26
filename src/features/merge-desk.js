import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { runCommandCapture } from '../command-launch.js';
import { writeFileAtomic } from '../file-store.js';
import { createProtocolError } from '../protocol.js';
import { runVerification, suggestVerifyCommands } from '../capabilities/verify.js';

const MAX_CONFLICTS = 80;
const MAX_CONTENT_BYTES = 256 * 1024;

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
  const raw = String(value || '').trim().replace(/\\/g, '/');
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
  return [...new Set(result.stdout.split('\0').filter(Boolean))].slice(0, MAX_CONFLICTS);
}

async function readStage(root, stage, file, env) {
  const result = await gitText(root, ['show', `:${stage}:${file}`], { env });
  if (!result.ok) return { exists: false, content: '', binary: false, truncated: false };
  const buffer = Buffer.from(result.stdout, 'utf8');
  const binary = buffer.includes(0);
  if (binary) return { exists: true, content: '', binary: true, truncated: false };
  const truncated = buffer.length > MAX_CONTENT_BYTES;
  return { exists: true, content: truncated ? result.stdout.slice(0, MAX_CONTENT_BYTES) : result.stdout, binary: false, truncated };
}

async function readWorking(root, file) {
  const abs = path.join(root, file);
  try {
    const stat = await fs.stat(abs);
    if (!stat.isFile()) return { exists: false, content: '', binary: false, truncated: false, hash: '' };
    if (stat.size > MAX_CONTENT_BYTES) {
      const raw = await fs.readFile(abs);
      return { exists: true, content: '', binary: raw.includes(0), truncated: true, hash: crypto.createHash('sha256').update(raw).digest('hex') };
    }
    const buffer = await fs.readFile(abs);
    const binary = buffer.includes(0);
    return {
      exists: true, binary, truncated: false, content: binary ? '' : buffer.toString('utf8'),
      hash: crypto.createHash('sha256').update(buffer).digest('hex'),
    };
  } catch {
    return { exists: false, content: '', binary: false, truncated: false, hash: '' };
  }
}

async function buildStatus(rawPath, defaultCwd, env) {
  const { root, gitDir } = await resolveWorktree(rawPath, defaultCwd);
  const operation = await detectOperation(gitDir);
  const files = await listConflictFiles(root, env);
  const conflicts = [];
  for (const file of files) {
    const [base, ours, theirs, working] = await Promise.all([
      readStage(root, 1, file, env), readStage(root, 2, file, env), readStage(root, 3, file, env), readWorking(root, file),
    ]);
    conflicts.push({ file, base, ours, theirs, working, hash: working.hash });
  }
  return { ok: true, path: root, operation, conflicts, conflictCount: conflicts.length };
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
      const file = cleanRelativeFile(body.file);
      const conflicts = await listConflictFiles(root, env);
      if (!conflicts.includes(file)) throw createProtocolError('NOT_CONFLICTED', `文件当前没有未解决冲突：${file}`, 409);
      const abs = path.join(root, file);
      const current = await readWorking(root, file);
      if (typeof body.expectedHash === 'string' && body.expectedHash !== current.hash) {
        throw createProtocolError('FILE_CHANGED', '冲突文件已被其他窗口修改，请刷新后重试', 409);
      }
      if (body.delete === true) {
        const removed = await gitText(root, ['rm', '-f', '--', file], { env });
        if (!removed.ok) await gitText(root, ['rm', '--cached', '--ignore-unmatch', '--', file], { env });
        try { await fs.rm(abs, { force: true }); } catch { /* already removed */ }
      } else {
        if (typeof body.content !== 'string') throw createProtocolError('INVALID_ARGUMENTS', '请提供解决后的文件内容', 400);
        if (Buffer.byteLength(body.content, 'utf8') > 2 * 1024 * 1024) throw createProtocolError('INVALID_ARGUMENTS', '解决结果超过 2 MB 上限', 400);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await writeFileAtomic(abs, body.content, { encoding: 'utf8' });
        const staged = await gitText(root, ['add', '--', file], { env });
        if (!staged.ok) throw createProtocolError('GIT_FAILED', `暂存解决结果失败：${staged.stderr || staged.error?.message || ''}`, 502);
      }
      const remaining = await listConflictFiles(root, env);
      return { ok: true, file, remaining, conflictCount: remaining.length };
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
        if (remaining.length) throw createProtocolError('CONFLICTS_REMAIN', `仍有 ${remaining.length} 个冲突未解决`, 409, { files: remaining });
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
