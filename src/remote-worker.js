import path from 'node:path';
import { createProtocolError } from './protocol.js';
import { listRemoteWorkspaces } from './remote-workspaces.js';
import { selectRemoteWorkspace } from './remote-workspace-select.js';
import { probeRemoteWorkspace } from './remote-probe.js';
import { cleanCommand, cleanCwd, cleanTimeout, cleanQueueTimeout, describeRemoteWorkspace, prepareRemoteExecution, MAX_BACKGROUND_TIMEOUT_MS } from './remote-command.js';
import { startRemoteJob, getRemoteJob, getRemoteJobLog, cancelRemoteJob, listRemoteJobs } from './remote-jobs.js';
import { syncRemoteWorkspace, cleanSyncSource } from './remote-sync.js';

export const REMOTE_WORKER_PROTOCOL = 'agentsplit-remote-worker/v1';

const destinationLocks = new Map();

async function acquireDestinationLock(key) {
  const previous = destinationLocks.get(key) || Promise.resolve();
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const tail = previous.then(() => gate);
  destinationLocks.set(key, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (destinationLocks.get(key) === tail) destinationLocks.delete(key);
  };
}

async function loadAndSelect(configDir, selector, env) {
  if (!configDir) throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录');
  const workspaces = (await listRemoteWorkspaces(path.join(configDir, 'remote-workspaces.json'))).workspaces;
  return selectRemoteWorkspace(workspaces, selector, { env, autoProbe: true });
}

function selectorOf(input = {}) {
  return { workspaceId: input.workspaceId, role: input.role, name: input.name };
}

/** Probe one VPS worker and return its stable capability envelope. */
export async function remoteWorkerCapabilities({ configDir, env, ...input }) {
  const selection = await loadAndSelect(configDir, selectorOf(input), env);
  const workspace = selection.workspace;
  const health = await probeRemoteWorkspace(workspace, { env, timeout: 12000, force: true, record: true });
  return {
    ok: health.status === 'healthy',
    protocol: REMOTE_WORKER_PROTOCOL,
    workspace: describeRemoteWorkspace(workspace),
    capabilities: health.capabilities || {},
    health,
    selectedBy: selection.selectedBy,
  };
}

/** Start a headless worker job, optionally syncing a local project snapshot first. */
export async function remoteWorkerRun({ configDir, env, localPath, remotePath, source, incremental, ...input }) {
  const workspace = (await loadAndSelect(configDir, selectorOf(input), env)).workspace;
  const command = cleanCommand(input.command);
  const requestedCwd = cleanCwd(input.cwd);
  const timeoutMs = cleanTimeout(input.timeoutMs, { max: MAX_BACKGROUND_TIMEOUT_MS, fallback: 600000 });
  const queueTimeoutMs = cleanQueueTimeout(input.queueTimeoutMs);
  // Validate the command and target before syncing so policy/type failures
  // cannot mutate the remote checkout first.
  prepareRemoteExecution(workspace, { command, cwd: requestedCwd, env });
  let sync = null;
  let cwd = requestedCwd;
  let releaseDestination = null;
  if (localPath) {
    const destinationPath = remotePath || workspace.remoteProjectPath || '';
    const destinationKey = [
      workspace.remote?.kind || '',
      workspace.remote?.host || workspace.remote?.container || '',
      workspace.remote?.user || '',
      destinationPath,
    ].join('\u0000');
    releaseDestination = await acquireDestinationLock(destinationKey);
  }
  let handedOff = false;
  try {
    if (localPath) {
      sync = await syncRemoteWorkspace({
        configDir, env, workspace, localPath, remotePath, source: cleanSyncSource(source),
        incremental: incremental !== false, queueTimeoutMs,
      });
      if (!sync.ok) return { ok: false, protocol: REMOTE_WORKER_PROTOCOL, phase: 'sync', sync };
      if (!cwd) cwd = sync.remotePath;
    }
    const started = await startRemoteJob({
      configDir, env, workspace, command, cwd, timeoutMs, queueTimeoutMs,
      ...(Number.isInteger(input.causationDepth) && input.causationDepth > 0 ? { causationDepth: input.causationDepth } : {}),
      ...(releaseDestination ? { onSettled: releaseDestination } : {}),
    });
    handedOff = true;
    releaseDestination = null;
    return {
      ...started,
      protocol: REMOTE_WORKER_PROTOCOL,
      workspace: describeRemoteWorkspace(workspace),
      ...(sync ? { sync } : {}),
    };
  } finally {
    if (!handedOff) {
      try { releaseDestination?.(); } catch { /* best effort */ }
    }
  }
}

export function remoteWorkerStatus({ configDir, jobId }) {
  return { ok: true, protocol: REMOTE_WORKER_PROTOCOL, job: getRemoteJob(configDir, jobId) };
}

export function remoteWorkerLogs({ configDir, jobId, stream = 'both', offset = 0, limit }) {
  return { ...getRemoteJobLog(configDir, jobId, { stream, offset, limit }), protocol: REMOTE_WORKER_PROTOCOL };
}

export function remoteWorkerCancel({ configDir, jobId }) {
  return { ...cancelRemoteJob(configDir, jobId), protocol: REMOTE_WORKER_PROTOCOL };
}

export function remoteWorkerList({ configDir, workspaceId = '', limit = 20 }) {
  return { ok: true, protocol: REMOTE_WORKER_PROTOCOL, jobs: listRemoteJobs(configDir, { workspaceId, limit }) };
}
