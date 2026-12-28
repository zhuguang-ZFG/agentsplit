import path from 'node:path';
import { createProtocolError } from '../protocol.js';
import { listRemoteWorkspaces } from '../remote-workspaces.js';
import { matchingRemoteWorkspaces, selectRemoteWorkspace } from '../remote-workspace-select.js';
import {
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
  setRemoteHealth,
} from '../remote-node-runtime.js';
import { probeRemoteWorkspaces } from '../remote-probe.js';
import {
  MAX_BACKGROUND_TIMEOUT_MS,
  MAX_SYNC_TIMEOUT_MS,
  cleanCommand,
  cleanCwd,
  cleanQueueTimeout,
  cleanTimeout,
  describeRemoteWorkspace,
  prepareRemoteExecution,
} from '../remote-command.js';
import { MAX_REMOTE_OUTPUT_BYTES, runRemoteInvocation } from '../remote-ssh.js';
import {
  cancelRemoteJob,
  getRemoteJob,
  getRemoteJobLog,
  listRemoteJobs,
  startRemoteJob,
} from '../remote-jobs.js';
import { cleanLocalProjectPath, cleanSyncSource, fetchRemoteArtifact, syncRemoteWorkspace } from '../remote-sync.js';
import { importRemoteNodes } from '../remote-node-import.js';
import {
  remoteWorkerCapabilities,
  remoteWorkerRun,
  remoteWorkerStatus,
  remoteWorkerLogs,
  remoteWorkerCancel,
  remoteWorkerList,
} from '../remote-worker.js';

function requireConfigDir(configDir) {
  if (typeof configDir !== 'string' || !configDir.trim()) {
    throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录，无法读取远程工作区', 503);
  }
  return configDir;
}

async function loadWorkspaces(configDir) {
  return (await listRemoteWorkspaces(path.join(requireConfigDir(configDir), 'remote-workspaces.json'))).workspaces;
}

function selectorFromQuery(query) {
  return {
    workspaceId: query.get('workspaceId') || undefined,
    role: query.get('role') || undefined,
    name: query.get('name') || undefined,
  };
}

function selectorFromBody(body) {
  return {
    workspaceId: body?.workspaceId,
    role: body?.role,
    name: body?.name,
  };
}

function queryInteger(query, name) {
  const raw = query.get(name);
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) ? value : null;
}

function setAudit(res, { target, summary }) {
  if (!res || !res.__audit) return;
  if (target) res.__audit.target = target;
  if (summary) res.__audit.summary = summary;
}

function workspaceLabel(workspace) {
  return `${workspace.name}${workspace.role ? ` [${workspace.role}]` : ''}`;
}

function markTransportFailure(workspace, result, error) {
  if (!result?.failureKind || !['auth', 'network', 'hostkey'].includes(result.failureKind)) return;
  setRemoteHealth(workspace.id, {
    status: 'unhealthy',
    error: error || result.stderr || result.failureKind,
    failureKind: result.failureKind,
  });
}

export const routes = [
  {
    method: 'POST', path: '/api/remote-exec',
    handler: async ({ body, configDir, env, res }) => {
      const command = cleanCommand(body?.command);
      const requestedCwd = cleanCwd(body?.cwd);
      const background = body?.background === true;
      const timeoutMs = cleanTimeout(body?.timeoutMs, {
        max: background ? MAX_BACKGROUND_TIMEOUT_MS : MAX_SYNC_TIMEOUT_MS,
      });
      const queueTimeoutMs = cleanQueueTimeout(body?.queueTimeoutMs);
      const workspaces = await loadWorkspaces(configDir);
      const selection = await selectRemoteWorkspace(workspaces, selectorFromBody(body), { env, autoProbe: true });
      const workspace = selection.workspace;
      if (workspace.remote?.kind !== 'ssh' && workspace.remote?.kind !== 'docker') {
        throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', 'remote_exec 仅支持 SSH 或 Linux Docker 工作区', 400);
      }
      if (background) {
        const started = await startRemoteJob({
          configDir, env, workspace, command, cwd: requestedCwd, timeoutMs, queueTimeoutMs,
        });
        setAudit(res, {
          target: `remote_exec:${workspace.id}`,
          summary: `remote_exec background start ${workspaceLabel(workspace)} job=${started.jobId}`,
        });
        return { ...started, workspace: describeRemoteWorkspace(workspace), selectedBy: selection.selectedBy };
      }
      const lease = await acquireRemoteSlot(workspace.id, workspace.maxConcurrent || 1, { queueTimeoutMs });
      const activity = beginRemoteActivity(workspace.id, { kind: 'exec', role: workspace.role });
      const started = Date.now();
      try {
        const prepared = prepareRemoteExecution(workspace, { command, cwd: requestedCwd, env });
        const result = await runRemoteInvocation(prepared.invocation, {
          env, timeout: timeoutMs, maxBuffer: MAX_REMOTE_OUTPUT_BYTES,
        });
        const durationMs = Date.now() - started;
        const base = {
          ok: Boolean(result.ok),
          workspace: { ...describeRemoteWorkspace(workspace), runtimeCwd: prepared.cwd || null },
          command,
          cwd: prepared.cwd || null,
          exitCode: result.ok ? 0 : result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: Boolean(result.timedOut),
          truncated: Boolean(result.tooLarge),
          durationMs,
          queueWaitMs: lease.queuedMs,
          selectedBy: selection.selectedBy,
          ...(result.ok ? {} : {
            failureKind: result.failureKind || 'exit',
            ...(result.timedOut ? { error: `远程命令超过 ${timeoutMs} ms 已终止` } : {}),
            ...(result.tooLarge ? { error: `远程命令输出超过 ${MAX_REMOTE_OUTPUT_BYTES} 字节上限，已终止` } : {}),
            ...(!result.timedOut && !result.tooLarge && result.code === null ? { error: result.message } : {}),
          }),
        };
        if (!result.ok || result.timedOut) markTransportFailure(workspace, result, base.error);
        finishRemoteActivity(workspace.id, activity.id, {
          ok: base.ok,
          exitCode: base.exitCode,
          timedOut: base.timedOut,
          truncated: base.truncated,
          error: base.error,
        });
        setAudit(res, {
          target: `remote_exec:${workspace.id}`,
          summary: `remote_exec ${workspaceLabel(workspace)} ok=${base.ok} exit=${base.exitCode ?? '-'} ${durationMs}ms`,
        });
        return base;
      } catch (error) {
        finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: null, error: error?.message || String(error) });
        throw error;
      } finally {
        lease.release();
      }
    },
  },
  {
    method: 'GET', path: '/api/remote-probe',
    handler: async ({ query, configDir, env }) => {
      const workspaces = await loadWorkspaces(configDir);
      const selector = selectorFromQuery(query);
      const hasSelector = Boolean(selector.workspaceId || selector.role || selector.name);
      const targets = hasSelector ? matchingRemoteWorkspaces(workspaces, selector) : workspaces;
      if (hasSelector && !targets.length) {
        throw createProtocolError('REMOTE_WORKSPACE_NOT_FOUND', '未找到匹配的远程工作区；请先调用 remote_workspaces(action="list")', 404);
      }
      if (!targets.length) return { ok: true, probedAt: Date.now(), results: [] };
      const force = query.get('refresh') !== '0';
      const timeoutQuery = query.get('timeoutMs');
      const timeoutRaw = timeoutQuery === null || timeoutQuery === '' ? Number.NaN : Number(timeoutQuery);
      const timeout = Number.isInteger(timeoutRaw) ? Math.max(1000, Math.min(30000, timeoutRaw)) : 8000;
      const results = await probeRemoteWorkspaces(targets, { env, timeout, force, record: true });
      return { ok: true, probedAt: Date.now(), results };
    },
  },
  {
    method: 'POST', path: '/api/remote-sync',
    handler: async ({ body, configDir, env, res }) => {
      const workspaces = await loadWorkspaces(configDir);
      const selection = await selectRemoteWorkspace(workspaces, selectorFromBody(body), { env, autoProbe: true });
      const workspace = selection.workspace;
      if (workspace.remote?.kind !== 'ssh' && workspace.remote?.kind !== 'docker') {
        throw createProtocolError('REMOTE_TYPE_UNSUPPORTED', 'remote_sync 仅支持 SSH 或 Linux Docker 工作区', 400);
      }
      const source = cleanSyncSource(body?.source);
      const localPath = body?.localPath || workspace.localProjectPath || '';
      if (!localPath) throw createProtocolError('INVALID_ARGUMENTS', '缺少 localPath；请在请求中传入或配置工作区 localProjectPath', 400);
      cleanLocalProjectPath(localPath);
      const queueTimeoutMs = cleanQueueTimeout(body?.queueTimeoutMs);
      const result = await syncRemoteWorkspace({
        configDir, env, workspace, localPath, remotePath: body?.remotePath, source, queueTimeoutMs,
        incremental: body?.incremental !== false,
      });
      setAudit(res, {
        target: `remote_sync:${workspace.id}`,
        summary: `remote_sync ${workspaceLabel(workspace)} ok=${result.ok} ${result.source} ${result.archiveBytes}B ${result.durationMs}ms`,
      });
      return { ...result, selectedBy: selection.selectedBy };
    },
  },
  {
    method: 'GET', path: '/api/remote-jobs',
    handler: async ({ query, configDir }) => {
      const workspaceId = query.get('workspaceId') || '';
      const limitRaw = queryInteger(query, 'limit');
      const limit = limitRaw !== null ? Math.max(1, Math.min(200, limitRaw)) : 20;
      return { ok: true, jobs: listRemoteJobs(requireConfigDir(configDir), { workspaceId, limit }) };
    },
  },
  {
    method: 'GET', path: '/api/remote-jobs/:id/logs',
    handler: async ({ params, query, configDir }) => {
      const offsetRaw = queryInteger(query, 'offset');
      const limitRaw = queryInteger(query, 'limit');
      return getRemoteJobLog(requireConfigDir(configDir), params.id, {
        stream: query.get('stream') || 'both',
        offset: offsetRaw !== null ? Math.max(0, offsetRaw) : 0,
        limit: limitRaw !== null ? limitRaw : undefined,
      });
    },
  },
  {
    method: 'GET', path: '/api/remote-jobs/:id',
    handler: async ({ params, configDir }) => getRemoteJob(requireConfigDir(configDir), params.id),
  },
  {
    method: 'POST', path: '/api/remote-jobs/:id/cancel',
    handler: async ({ params, configDir, res }) => {
      const result = cancelRemoteJob(requireConfigDir(configDir), params.id);
      setAudit(res, {
        target: `remote_job:${params.id}`,
        summary: `remote_job cancel ${params.id} requested=${result.cancelRequested} status=${result.status}`,
      });
      return result;
    },
  },
  {
    method: 'POST', path: '/api/remote-import',
    handler: async ({ body, configDir, res }) => {
      if (typeof body?.filePath !== 'string' || !body.filePath.trim()) {
        throw createProtocolError('INVALID_ARGUMENTS', '缺少 nodes.json 路径 filePath', 400);
      }
      const result = await importRemoteNodes({
        preview: body.preview === true, expectedRevision: body.expectedRevision, expectedSource: body.expectedSource,
        configDir: requireConfigDir(configDir),
        filePath: body.filePath,
        sshConfigPath: typeof body?.sshConfigPath === 'string' ? body.sshConfigPath : '',
      });
      setAudit(res, {
        target: `remote_import:${path.basename(result.filePath)}`,
        summary: `remote_import preview=${result.preview} imported=${result.imported} updated=${result.updated} unchanged=${result.unchanged} skipped=${result.skipped.length}`,
      });
      return result;
    },
  },
  {
    method: 'POST', path: '/api/remote-fetch',
    handler: async ({ body, configDir, env, res }) => {
      const workspaces = await loadWorkspaces(configDir);
      const selection = await selectRemoteWorkspace(workspaces, selectorFromBody(body), { env, autoProbe: true });
      const workspace = selection.workspace;
      const remotePath = body?.remotePath || workspace.remoteProjectPath || '';
      if (!remotePath) throw createProtocolError('INVALID_ARGUMENTS', '缺少 remotePath 或工作区 remoteProjectPath', 400);
      const localPath = body?.localPath || workspace.localProjectPath || '';
      if (!localPath) throw createProtocolError('INVALID_ARGUMENTS', '缺少 localPath 或工作区 localProjectPath', 400);
      const result = await fetchRemoteArtifact({
        env, workspace, remotePath, localPath, queueTimeoutMs: cleanQueueTimeout(body?.queueTimeoutMs),
      });
      setAudit(res, {
        target: `remote_fetch:${workspace.id}`,
        summary: `remote_fetch ${workspaceLabel(workspace)} ok=${result.ok} ${result.fileCount} files ${result.bytes}B`,
      });
      return { ...result, selectedBy: selection.selectedBy };
    },
  },
  {
    method: 'POST', path: '/api/remote-worker',
    handler: async ({ body, configDir, env, res }) => {
      const action = String(body?.action || 'capabilities').trim().toLowerCase();
      const selector = {
        workspaceId: body?.workspaceId,
        role: body?.role,
        name: body?.name,
      };
      if (action === 'capabilities' || action === 'probe') {
        return remoteWorkerCapabilities({ configDir, env, ...selector });
      }
      if (action === 'run' || action === 'start') {
        const result = await remoteWorkerRun({
          configDir, env, ...selector, command: body?.command, cwd: body?.cwd,
          timeoutMs: body?.timeoutMs, queueTimeoutMs: body?.queueTimeoutMs,
          localPath: body?.localPath, remotePath: body?.remotePath, source: body?.source,
          incremental: body?.incremental,
        });
        setAudit(res, { target: `remote_worker:${result.jobId || 'none'}`, summary: `remote_worker run ok=${result.ok} job=${result.jobId || '-'}` });
        return result;
      }
      if (action === 'status') return remoteWorkerStatus({ configDir, jobId: body?.jobId });
      if (action === 'logs') return remoteWorkerLogs({ configDir, jobId: body?.jobId, stream: body?.stream, offset: body?.offset, limit: body?.limit });
      if (action === 'cancel') {
        const result = remoteWorkerCancel({ configDir, jobId: body?.jobId });
        setAudit(res, { target: `remote_worker:${body?.jobId}`, summary: `remote_worker cancel status=${result.status}` });
        return result;
      }
      if (action === 'list') return remoteWorkerList({ configDir, workspaceId: body?.workspaceId || '', limit: body?.limit });
      throw createProtocolError('INVALID_ARGUMENTS', 'action 必须是 capabilities / run / status / logs / cancel / list', 400);
    },
  },
];

export function start() {
  return () => {};
}
