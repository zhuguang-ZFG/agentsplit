import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveCommandInvocation, terminateProcessTree } from './command-launch.js';
import { createProtocolError } from './protocol.js';
import { sanitizeAuditText } from './audit.js';
import { writeFileAtomicSync } from './file-store.js';
import {
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
  setRemoteHealth,
} from './remote-node-runtime.js';
import { prepareRemoteExecution } from './remote-command.js';
import { classifyRemoteFailure } from './remote-ssh.js';
import { emitProactiveEvent } from './proactive-events.js';

export const MAX_JOB_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_LOG_CHUNK_BYTES = 65536;
const DEFAULT_LOG_CHUNK_BYTES = 32768;
const MAX_JOB_HISTORY = 100;
const JOB_ID_RE = /^rj_[A-Za-z0-9_-]{8,80}$/;
const activeJobs = new Map();

function jobsRoot(configDir) {
  if (typeof configDir !== 'string' || !configDir.trim()) {
    throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录，无法管理远程作业', 503);
  }
  return path.join(configDir, 'remote-jobs');
}

function jobFiles(configDir, jobId) {
  const root = jobsRoot(configDir);
  return {
    meta: path.join(root, `${jobId}.json`),
    stdout: path.join(root, `${jobId}.out`),
    stderr: path.join(root, `${jobId}.err`),
  };
}

export function cleanRemoteJobId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!JOB_ID_RE.test(id)) throw createProtocolError('INVALID_ARGUMENTS', 'jobId 不合法', 400);
  return id;
}

function writeJobFile(file, job) {
  // Retrying atomic replace matters on Windows where a reader or AV scanner
  // can briefly hold the target open and make rename fail with EPERM/EBUSY.
  writeFileAtomicSync(file, `${JSON.stringify(job, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function fileSize(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function hydrateJob(job) {
  const files = jobFiles(job.configDir, job.id);
  const active = activeJobs.has(job.id);
  // A job left in a transitional state after a restart has no live child.
  const status = (job.status === 'running' || job.status === 'cancelling') && !active ? 'interrupted' : job.status;
  return {
    ...job,
    status,
    outputBytes: { stdout: fileSize(files.stdout), stderr: fileSize(files.stderr) },
    ...(status === 'interrupted' ? { interrupted: true, error: job.error || '服务重启或作业进程已丢失' } : {}),
  };
}

function stripConfigDir(job) {
  const { configDir, ...rest } = job;
  return rest;
}

// A locked metadata file must not turn a completed job into an interrupted
// job on restart. Replay only the final snapshot, never the command.
function readJobRecord(file, id) {
  if (!fs.existsSync(file + '.pending')) return JSON.parse(fs.readFileSync(file, 'utf8'));
  let pending;
  try { pending = JSON.parse(fs.readFileSync(file + '.pending', 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (pending?.id !== id || !['done', 'failed', 'cancelled', 'timeout'].includes(pending.status)) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  try {
    writeJobFile(file, pending);
    fs.unlinkSync(file + '.pending');
  } catch { return { ...pending, persistencePending: true }; }
  return pending;
}

export function getRemoteJob(configDir, jobId) {
  const id = cleanRemoteJobId(jobId);
  const files = jobFiles(configDir, id);
  let parsed;
  try {
    parsed = readJobRecord(files.meta, id);
  } catch (error) {
    if (error?.code === 'ENOENT') throw createProtocolError('REMOTE_JOB_NOT_FOUND', `远程作业不存在：${id}`, 404);
    throw createProtocolError('REMOTE_JOB_CORRUPT', `远程作业记录无法读取：${id}`, 500);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.id !== id) {
    throw createProtocolError('REMOTE_JOB_CORRUPT', `远程作业记录不合法：${id}`, 500);
  }
  return stripConfigDir(hydrateJob({ ...parsed, configDir }));
}

export function listRemoteJobs(configDir, { workspaceId = '', limit = 20 } = {}) {
  const root = jobsRoot(configDir);
  let names = [];
  try {
    names = [...new Set(fs.readdirSync(root).map((name) => name.replace(/\.pending$/, ''))
      .filter((name) => name.endsWith('.json') && JOB_ID_RE.test(name.slice(0, -5))))];
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const cap = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 20));
  const jobs = [];
  for (const name of names) {
    try {
      const parsed = readJobRecord(path.join(root, name), name.slice(0, -5));
      if (!parsed || parsed.id !== name.slice(0, -5)) continue;
      const job = stripConfigDir(hydrateJob({ ...parsed, configDir }));
      if (workspaceId && job.workspace?.id !== workspaceId) continue;
      jobs.push(job);
    } catch { /* skip corrupt job files */ }
  }
  jobs.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
  return jobs.slice(0, cap);
}

function utf8SafeByteLength(buffer, bytes, eof) {
  if (eof || bytes <= 0) return bytes;
  let leadIndex = bytes - 1;
  let continuations = 0;
  while (leadIndex >= 0 && continuations < 3 && (buffer[leadIndex] & 0xc0) === 0x80) {
    leadIndex -= 1;
    continuations += 1;
  }
  if (leadIndex < 0) return bytes;
  const lead = buffer[leadIndex];
  let expected = 0;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  if (!expected) return bytes;
  const available = bytes - leadIndex;
  return available < expected ? leadIndex : bytes;
}

function readStreamChunk(file, offset, limit) {
  const total = fileSize(file);
  const start = Math.max(0, Math.min(total, Number.isInteger(offset) ? offset : 0));
  const length = Math.max(1, Math.min(MAX_LOG_CHUNK_BYTES, Number.isInteger(limit) ? limit : DEFAULT_LOG_CHUNK_BYTES));
  if (total === 0 || start >= total) {
    return { text: '', offset: start, nextOffset: total, totalBytes: total, eof: true, bytes: 0 };
  }
  const buffer = Buffer.alloc(Math.min(length, total - start));
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    const eof = start + bytes >= total;
    const safeBytes = utf8SafeByteLength(buffer, bytes, eof);
    return {
      text: buffer.subarray(0, safeBytes).toString('utf8'),
      offset: start,
      nextOffset: start + safeBytes,
      totalBytes: total,
      eof: start + safeBytes >= total,
      bytes: safeBytes,
    };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function getRemoteJobLog(configDir, jobId, { stream = 'both', offset = 0, limit = DEFAULT_LOG_CHUNK_BYTES } = {}) {
  const job = getRemoteJob(configDir, jobId);
  const files = jobFiles(configDir, job.id);
  const cleanOffset = Number.isInteger(Number(offset)) && Number(offset) >= 0 ? Math.trunc(Number(offset)) : 0;
  const cleanLimit = Number.isInteger(Number(limit)) ? Math.min(MAX_LOG_CHUNK_BYTES, Math.max(1, Math.trunc(Number(limit)))) : DEFAULT_LOG_CHUNK_BYTES;
  const requested = String(stream || 'both').toLowerCase();
  if (!['both', 'stdout', 'stderr'].includes(requested)) {
    throw createProtocolError('INVALID_ARGUMENTS', 'stream 必须是 both / stdout / stderr', 400);
  }
  if (requested === 'stdout' || requested === 'stderr') {
    return { ok: true, jobId: job.id, status: job.status, stream: requested, ...readStreamChunk(files[requested], cleanOffset, cleanLimit) };
  }
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    stream: 'both',
    stdout: readStreamChunk(files.stdout, cleanOffset, cleanLimit),
    stderr: readStreamChunk(files.stderr, cleanOffset, cleanLimit),
  };
}

function pruneJobs(configDir) {
  try {
    const root = jobsRoot(configDir);
    const metas = fs.readdirSync(root)
      .filter((name) => name.endsWith('.json'))
      .map((name) => ({ name, mtime: fs.statSync(path.join(root, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of metas.slice(MAX_JOB_HISTORY)) {
      const base = stale.name.slice(0, -5);
      if (activeJobs.has(base) || fs.existsSync(path.join(root, stale.name + '.pending'))) continue;
      for (const ext of ['.json', '.out', '.err']) {
        try { fs.rmSync(path.join(root, `${base}${ext}`), { force: true }); } catch { /* ignore */ }
      }
    }
  } catch { /* best effort */ }
}

function endWriteStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableEnded) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    stream.once('close', finish);
    stream.once('error', finish);
    try { stream.end(finish); } catch { finish(); }
  });
}

function readTailSync(file, maxBytes = 8192) {
  const size = fileSize(file);
  if (size === 0) return '';
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const bytes = fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.subarray(0, bytes).toString('utf8');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Start a background remote command job. The queue slot is held until the
 * child exits, and stdout/stderr stream to capped local job files for
 * incremental polling via getRemoteJobLog.
 */
export async function startRemoteJob({
  configDir, env, workspace, command, cwd, timeoutMs, queueTimeoutMs, signal, onSettled, causationDepth,
}) {
  const lease = await acquireRemoteSlot(workspace.id, workspace.maxConcurrent || 1, { queueTimeoutMs, signal });
  const jobId = `rj_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const files = jobFiles(configDir, jobId);
  const startedAt = Date.now();
  let activity = null;
  let stdoutStream = null;
  let stderrStream = null;
  let job = null;
  let child = null;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let finished = false;
  let spawnError = null;
  const cleanupStartFailure = (error) => {
    for (const stream of [stdoutStream, stderrStream]) {
      try { stream?.destroy(); } catch { /* ignore */ }
    }
    for (const file of [files.meta, files.stdout, files.stderr]) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    if (activity) {
      finishRemoteActivity(workspace.id, activity.id, { ok: false, background: true, jobId, error: error?.message || String(error) });
    }
    lease.release();
    try { onSettled?.(); } catch { /* best effort */ }
  };
  try {
    const prepared = prepareRemoteExecution(workspace, { command, cwd, env });
    fs.mkdirSync(path.dirname(files.meta), { recursive: true });
    fs.writeFileSync(files.stdout, '');
    fs.writeFileSync(files.stderr, '');
    activity = beginRemoteActivity(workspace.id, { kind: 'exec', background: true, jobId, role: workspace.role });
    job = {
      id: jobId,
      status: 'running',
      ok: null,
      exitCode: null,
      timedOut: false,
      cancelRequested: false,
      truncated: false,
      outputTruncated: { stdout: false, stderr: false },
      workspace: prepareWorkspaceSummary(workspace),
      commandPreview: sanitizeAuditText(command, 160),
      cwd: prepared.cwd || null,
      startedAt,
      finishedAt: null,
      durationMs: null,
      queueWaitMs: lease.queuedMs,
      timeoutMs,
      background: true,
      outputLimitBytes: MAX_JOB_OUTPUT_BYTES,
      ...(Number.isInteger(causationDepth) && causationDepth >= 0 ? { causationDepth } : {}),
    };
    writeJobFile(files.meta, job);
    stdoutStream = fs.createWriteStream(files.stdout);
    stderrStream = fs.createWriteStream(files.stderr);
    stdoutStream.on('error', (error) => { spawnError = spawnError || error; });
    stderrStream.on('error', (error) => { spawnError = spawnError || error; });
    const invocation = resolveCommandInvocation(prepared.invocation.command, prepared.invocation.args, { env });
    child = spawn(invocation.command, invocation.args, {
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    cleanupStartFailure(error);
    throw error;
  }
  const writeChunk = (stream, which, chunk) => {
    if (!stream || stream.destroyed || stream.writableEnded) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    const written = which === 'stdout' ? stdoutBytes : stderrBytes;
    const remaining = MAX_JOB_OUTPUT_BYTES - written;
    if (remaining <= 0) {
      if (which === 'stdout') stdoutTruncated = true; else stderrTruncated = true;
      return;
    }
    const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
    if (slice.length < buffer.length) {
      if (which === 'stdout') stdoutTruncated = true; else stderrTruncated = true;
    }
    stream.write(slice);
    if (which === 'stdout') stdoutBytes += slice.length; else stderrBytes += slice.length;
  };
  child.stdout.on('data', (chunk) => writeChunk(stdoutStream, 'stdout', chunk));
  child.stderr.on('data', (chunk) => writeChunk(stderrStream, 'stderr', chunk));

  let activityFinished = false;
  const completeActivity = (result) => {
    if (activityFinished) return;
    activityFinished = true;
    finishRemoteActivity(workspace.id, activity.id, { background: true, jobId, ...result });
  };
  const timer = setTimeout(() => {
    if (finished) return;
    job.timedOut = true;
    terminateProcessTree(child, { platform: process.platform, env, processGroup: process.platform !== 'win32' });
  }, timeoutMs);

  const finalize = (code, signal, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    activeJobs.delete(jobId);
    spawnError = error || spawnError;
    Promise.all([endWriteStream(stdoutStream), endWriteStream(stderrStream)]).then(() => {
      try {
        const finishedAt = Date.now();
        const cancelled = Boolean(job.cancelRequested);
        const status = cancelled ? 'cancelled' : job.timedOut ? 'timeout' : spawnError ? 'failed' : code === 0 ? 'done' : 'failed';
        const finalJob = {
          ...job,
          status,
          ok: status === 'done',
          exitCode: Number.isInteger(code) ? code : null,
          signal: signal || null,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          truncated: stdoutTruncated || stderrTruncated,
          outputTruncated: { stdout: stdoutTruncated, stderr: stderrTruncated },
          outputBytes: { stdout: stdoutBytes, stderr: stderrBytes },
        };
        if (spawnError) finalJob.error = String(spawnError.message || spawnError).slice(0, 240);
        if (status !== 'done') {
          const stderrTail = readTailSync(files.stderr, 8192);
          const failure = classifyRemoteFailure({
            ok: false,
            code: Number.isInteger(code) ? code : null,
            stderr: stderrTail,
            timedOut: job.timedOut,
            tooLarge: false,
            message: spawnError?.message || '',
          });
          finalJob.failureKind = failure.kind;
          if (!finalJob.error) {
            finalJob.error = job.timedOut
              ? `远程作业超过 ${timeoutMs} ms 已终止`
              : (failure.message || stderrTail || `remote job ${status}`).trim().slice(0, 240);
          }
          if (['auth', 'network', 'hostkey'].includes(failure.kind) || (Number.isInteger(code) && code === 255 && stderrTail.trim())) {
            setRemoteHealth(workspace.id, { status: 'unhealthy', error: stderrTail || failure.message, failureKind: failure.kind });
          }
        }
        let metaPersisted = false;
        for (let attempt = 0; attempt < 2 && !metaPersisted; attempt += 1) {
          try {
            writeJobFile(files.meta, finalJob);
            metaPersisted = true;
          } catch { /* best effort; retry once */ }
        }
        if (!metaPersisted) {
          try {
            writeJobFile(files.meta + '.pending', finalJob);
            metaPersisted = true;
            setTimeout(() => {
              try { readJobRecord(files.meta, jobId); } catch { /* retry on next read */ }
            }, 1000).unref();
          } catch (error) {
            console.error('Remote job metadata unavailable', jobId, error.code);
          }
        }
        if (!finalJob.ok && metaPersisted) {
          void emitProactiveEvent({
            type: 'remote.job.failed',
            id: `job:${jobId}:${finalJob.status}`,
            workspaceId: workspace.id,
            role: workspace.role || '',
            jobId,
            status: finalJob.status,
            command: finalJob.commandPreview || '',
            ...(Number.isInteger(finalJob.causationDepth) ? { causationDepth: finalJob.causationDepth } : {}),
            payload: { exitCode: finalJob.exitCode, failureKind: finalJob.failureKind || 'exit', error: finalJob.error || '', durationMs: finalJob.durationMs },
          });
        }
        completeActivity({
          ok: finalJob.ok,
          exitCode: finalJob.exitCode,
          timedOut: finalJob.timedOut,
          truncated: finalJob.truncated,
          error: finalJob.error,
        });
      } finally {
        lease.release();
        try { onSettled?.(); } catch { /* best effort */ }
      }
    }).catch((failure) => {
      completeActivity({ ok: false, exitCode: null, error: failure?.message || String(failure) });
      lease.release();
      try { onSettled?.(); } catch { /* best effort */ }
    });
  };

  activeJobs.set(jobId, { child, job, files, lease, activityId: activity.id });
  child.on('error', (error) => finalize(null, null, error));
  child.on('close', (code, signal) => finalize(code, signal, null));
  pruneJobs(configDir);
  return {
    ok: true,
    jobId,
    status: 'running',
    workspace: job.workspace,
    cwd: job.cwd,
    startedAt,
    queueWaitMs: lease.queuedMs,
  };
}

export function cancelRemoteJob(configDir, jobId) {
  const id = cleanRemoteJobId(jobId);
  const active = activeJobs.get(id);
  if (active) {
    active.job.cancelRequested = true;
    active.job.status = 'cancelling';
    try { writeJobFile(active.files.meta, active.job); } catch { /* best effort */ }
    terminateProcessTree(active.child, {
      platform: process.platform,
      env: process.env,
      processGroup: process.platform !== 'win32',
    });
    return { ok: true, jobId: id, cancelRequested: true, status: 'cancelling' };
  }
  const job = getRemoteJob(configDir, id);
  if (job.status === 'running' || job.status === 'cancelling') {
    const files = jobFiles(configDir, id);
    const finishedAt = Date.now();
    writeJobFile(files.meta, { ...job, status: 'cancelled', ok: false, finishedAt, durationMs: Math.max(0, finishedAt - job.startedAt), error: '作业进程已不存在，标记为已取消' });
    return { ok: true, jobId: id, cancelRequested: true, status: 'cancelled' };
  }
  return { ok: true, jobId: id, cancelRequested: false, alreadyFinished: true, status: job.status };
}

function prepareWorkspaceSummary(workspace) {
  const remote = workspace.remote || {};
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.role ? { role: workspace.role } : {}),
    kind: remote.kind || 'ssh',
    ...(remote.kind === 'docker' ? { container: remote.container } : {
      host: remote.host,
      ...(remote.user ? { user: remote.user } : {}),
      ...(remote.port ? { port: remote.port } : {}),
    }),
    ...(remote.cwd ? { cwd: remote.cwd } : {}),
    ...(workspace.maxConcurrent ? { maxConcurrent: workspace.maxConcurrent } : {}),
  };
}
