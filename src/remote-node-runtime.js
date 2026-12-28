import crypto from 'node:crypto';
import path from 'node:path';
import { createProtocolError } from './protocol.js';

const MAX_CONCURRENT_LIMIT = 16;
const DEFAULT_MAX_CONCURRENT = 1;
export const REMOTE_HEALTH_TTL_MS = 60000;
const MAX_RECENT = 20;
const states = new Map();
const destinationLocks = new Map();

export function remoteDestinationKey(workspace, remotePath) {
  const remote = workspace?.remote || {};
  const rawPath = String(remotePath || '').trim();
  const normalizedPath = rawPath.startsWith('/')
    ? (path.posix.normalize(rawPath).replace(/\/+$/, '') || '/')
    : rawPath;
  return [
    remote.kind || '',
    remote.host || '',
    remote.container || '',
    remote.port != null ? String(remote.port) : '',
    remote.user || '',
    remote.identityFile || '',
    normalizedPath,
  ].join('\u0000');
}

/** Serialize writers with the same bounded, cancellable FIFO as execution slots. */
export async function acquireRemoteDestinationLock(workspace, remotePath, options = {}) {
  const key = remoteDestinationKey(workspace, remotePath);
  const state = destinationLocks.get(key) || { active: 0, limit: 1, queue: [] };
  destinationLocks.set(key, state);
  const prune = () => {
    if (!state.active && !state.queue.length && destinationLocks.get(key) === state) destinationLocks.delete(key);
  };
  try {
    const lease = await acquireLease(workspace.id, state, 1, options);
    return () => { lease.release(); prune(); };
  } catch (error) {
    prune();
    throw error;
  }
}

function normalizeLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_MAX_CONCURRENT;
  return Math.min(MAX_CONCURRENT_LIMIT, parsed);
}

function cleanText(value, max = 240) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
}

function stateFor(workspaceId) {
  let state = states.get(workspaceId);
  if (!state) {
    state = {
      active: 0,
      limit: DEFAULT_MAX_CONCURRENT,
      queue: [],
      current: new Map(),
      lastRun: null,
      recent: [],
      health: null,
    };
    states.set(workspaceId, state);
  }
  return state;
}

function busyError(workspaceId, state) {
  return createProtocolError('REMOTE_NODE_BUSY', `远程节点繁忙：${state.active}/${state.limit} 正在运行，${state.queue.length} 个排队`, 429, {
    workspaceId,
    active: state.active,
    maxConcurrent: state.limit,
    queued: state.queue.length,
  });
}

function drainQueue(state) {
  while (state.active < state.limit && state.queue.length) {
    const entry = state.queue.shift();
    if (entry.expired()) continue;
    state.active += 1;
    entry.resolve();
  }
}

function makeLease(state, queuedMs) {
  let released = false;
  return {
    queuedMs,
    release() {
      if (released) return;
      released = true;
      // A lease only affects the exact queue that issued it.
      state.active = Math.max(0, state.active - 1);
      drainQueue(state);
    },
  };
}

/**
 * Acquire one execution slot for a workspace. Callers must release() in a
 * finally path (or when a background job settles). Waiting requests are FIFO
 * and bounded by queueTimeoutMs so an agent never hangs indefinitely.
 */
export function acquireRemoteSlot(workspaceId, maxConcurrent, options) {
  return acquireLease(workspaceId, stateFor(workspaceId), maxConcurrent, options);
}

async function acquireLease(workspaceId, state, maxConcurrent, { queueTimeoutMs = 30000, signal } = {}) {
  const cancelled = () => createProtocolError('CANCELLED', '等待远程节点时已取消', 408);
  if (signal?.aborted) throw cancelled();
  const nextLimit = normalizeLimit(maxConcurrent);
  if (nextLimit > state.limit) {
    state.limit = nextLimit;
    // A widened limit must admit already-queued callers before new arrivals.
    drainQueue(state);
  } else {
    state.limit = nextLimit;
  }
  if (state.active < state.limit) {
    state.active += 1;
    return makeLease(state, 0);
  }
  const waitMs = Math.max(0, Math.min(600000, Number.isFinite(Number(queueTimeoutMs)) ? Number(queueTimeoutMs) : 30000));
  if (waitMs === 0) throw busyError(workspaceId, state);
  const queuedAt = Date.now();
  await new Promise((resolve, reject) => {
    const entry = { resolve, reject };
    let settled = false;
    let timer = null;
    const remove = () => {
      const index = state.queue.indexOf(entry);
      if (index >= 0) state.queue.splice(index, 1);
    };
    const done = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      remove();
      fn();
    };
    const onAbort = () => done(() => reject(createProtocolError('CANCELLED', '等待远程节点时已取消', 408)));
    timer = setTimeout(() => done(() => reject(busyError(workspaceId, state))), waitMs);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    entry.expired = () => {
      if (signal?.aborted) onAbort();
      else if (Date.now() - queuedAt >= waitMs) entry.reject(busyError(workspaceId, state));
      return settled;
    };
    entry.resolve = () => done(resolve);
    entry.reject = (error) => done(() => reject(error));
    state.queue.push(entry);
  });
  const lease = makeLease(state, Date.now() - queuedAt);
  if (signal?.aborted) { lease.release(); throw cancelled(); }
  return lease;
}

export function beginRemoteActivity(workspaceId, meta = {}) {
  const state = stateFor(workspaceId);
  const runId = `rr_${crypto.randomUUID()}`;
  const activity = {
    id: runId,
    kind: cleanText(meta.kind || 'exec', 32),
    background: Boolean(meta.background),
    startedAt: Date.now(),
    ...(meta.jobId ? { jobId: cleanText(meta.jobId, 80) } : {}),
    ...(meta.role ? { role: cleanText(meta.role, 40) } : {}),
  };
  state.current.set(runId, activity);
  return activity;
}

export function finishRemoteActivity(workspaceId, runId, result = {}) {
  const state = stateFor(workspaceId);
  const activity = state.current.get(runId) || null;
  state.current.delete(runId);
  const finishedAt = Date.now();
  const startedAt = activity?.startedAt || finishedAt;
  const summary = {
    id: runId,
    kind: result.kind || activity?.kind || 'exec',
    background: result.background ?? activity?.background ?? false,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    ok: Boolean(result.ok),
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    timedOut: Boolean(result.timedOut),
    truncated: Boolean(result.truncated),
    ...(result.jobId || activity?.jobId ? { jobId: result.jobId || activity?.jobId } : {}),
    ...(result.error ? { error: cleanText(result.error, 200) } : {}),
  };
  state.lastRun = summary;
  state.recent = [summary, ...state.recent].slice(0, MAX_RECENT);
  return summary;
}

export function getRemoteHealth(workspaceId) {
  const health = stateFor(workspaceId).health;
  if (!health) return { status: 'unknown' };
  return { ...health, stale: Date.now() - health.checkedAt > REMOTE_HEALTH_TTL_MS };
}

export function isRemoteHealthFresh(health) {
  return Boolean(health && (health.status === 'healthy' || health.status === 'unhealthy')
    && Date.now() - health.checkedAt <= REMOTE_HEALTH_TTL_MS);
}

export function setRemoteHealth(workspaceId, health = {}) {
  const status = health.status === 'healthy' || health.status === 'unhealthy'
    ? health.status
    : health.ok ? 'healthy' : 'unhealthy';
  const record = {
    status,
    checkedAt: Number.isFinite(Number(health.checkedAt)) ? Number(health.checkedAt) : Date.now(),
    latencyMs: Number.isFinite(Number(health.latencyMs)) ? Math.max(0, Math.round(Number(health.latencyMs))) : null,
    ...(health.hostname ? { hostname: cleanText(health.hostname, 120) } : {}),
    ...(health.kernel ? { kernel: cleanText(health.kernel, 120) } : {}),
    ...(Number.isFinite(Number(health.cpus)) ? { cpus: Number(health.cpus) } : {}),
    ...(Number.isFinite(Number(health.load1)) ? { load1: Number(health.load1) } : {}),
    ...(Number.isFinite(Number(health.load5)) ? { load5: Number(health.load5) } : {}),
    ...(Number.isFinite(Number(health.load15)) ? { load15: Number(health.load15) } : {}),
    ...(Number.isFinite(Number(health.diskFreeBytes)) ? { diskFreeBytes: Number(health.diskFreeBytes) } : {}),
    ...(Number.isFinite(Number(health.diskTotalBytes)) ? { diskTotalBytes: Number(health.diskTotalBytes) } : {}),
    ...(Number.isFinite(Number(health.diskFreePct)) ? { diskFreePct: Number(health.diskFreePct) } : {}),
    ...(health.capabilities && typeof health.capabilities === 'object' && !Array.isArray(health.capabilities)
      ? { capabilities: Object.fromEntries(Object.entries(health.capabilities).slice(0, 40).map(([key, value]) => [cleanText(key, 40), cleanText(value, 240)])) }
      : {}),
    ...(health.error ? { error: cleanText(health.error, 240) } : {}),
    ...(health.failureKind ? { failureKind: cleanText(health.failureKind, 32) } : {}),
  };
  stateFor(workspaceId).health = record;
  return { ...record, stale: false };
}

export function remoteRuntimeStatus(workspace) {
  const state = stateFor(workspace.id);
  const limit = normalizeLimit(workspace.maxConcurrent);
  return {
    busy: state.active >= limit,
    active: state.active,
    maxConcurrent: limit,
    queued: state.queue.length,
    current: [...state.current.values()].map((item) => ({
      id: item.id,
      kind: item.kind,
      background: item.background,
      startedAt: item.startedAt,
      ...(item.jobId ? { jobId: item.jobId } : {}),
    })),
    ...(state.lastRun ? { lastRun: state.lastRun } : {}),
  };
}

export function decorateRemoteWorkspace(workspace) {
  return { ...workspace, runtime: remoteRuntimeStatus(workspace), health: getRemoteHealth(workspace.id) };
}

export function decorateRemoteWorkspaces(workspaces) {
  return (Array.isArray(workspaces) ? workspaces : []).map(decorateRemoteWorkspace);
}

export function resetRemoteRuntime() {
  for (const state of [...states.values(), ...destinationLocks.values()]) {
    for (const entry of state.queue.splice(0)) {
      try { entry.reject(createProtocolError('CANCELLED', '远程节点运行时已重置', 408)); } catch { /* ignore */ }
    }
  }
  states.clear();
}
