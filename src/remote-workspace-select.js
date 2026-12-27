import { createProtocolError } from './protocol.js';
import {
  decorateRemoteWorkspace,
  getRemoteHealth,
  isRemoteHealthFresh,
  remoteRuntimeStatus,
} from './remote-node-runtime.js';
import { probeRemoteWorkspaces } from './remote-probe.js';

function describeAvailable(workspaces) {
  return (Array.isArray(workspaces) ? workspaces : [])
    .map((ws) => `${ws.name}${ws.role ? ` [role=${ws.role}]` : ''} (${ws.id})`)
    .join('; ');
}

function normalizeSelector(selector = {}) {
  const workspaceId = typeof selector.workspaceId === 'string' ? selector.workspaceId.trim() : '';
  const role = typeof selector.role === 'string' ? selector.role.trim() : '';
  const name = typeof selector.name === 'string' ? selector.name.trim() : '';
  if (workspaceId.length > 200 || role.length > 40 || name.length > 80) {
    throw createProtocolError('INVALID_ARGUMENTS', '远程工作区选择参数过长', 400);
  }
  return { workspaceId, role, name };
}

export function matchesWorkspaceSelector(workspace, selector = {}) {
  const { workspaceId, role, name } = selector;
  if (workspaceId && workspace.id !== workspaceId) return false;
  if (name && String(workspace.name || '').trim().toLowerCase() !== name.toLowerCase()) return false;
  if (role && String(workspace.role || '').trim().toLowerCase() !== role.toLowerCase()) return false;
  return true;
}

export function matchingRemoteWorkspaces(workspaces, selector = {}) {
  const normalized = normalizeSelector(selector);
  if (!normalized.workspaceId && !normalized.role && !normalized.name) {
    throw createProtocolError('INVALID_ARGUMENTS', '必须提供 workspaceId、role 或 name 之一来指定远程工作区', 400);
  }
  return (Array.isArray(workspaces) ? workspaces : []).filter((ws) => matchesWorkspaceSelector(ws, normalized));
}

function candidateScore(item) {
  const { status, health } = item;
  const limit = Math.max(1, status.maxConcurrent || 1);
  const activeRatio = status.active / limit;
  const freeSlot = status.active < limit ? 0 : 1;
  return [freeSlot, activeRatio, status.queued, Number.isFinite(health?.load1) ? health.load1 : Number.POSITIVE_INFINITY, item.workspace.name || ''];
}

function compareCandidates(a, b) {
  const left = candidateScore(a);
  const right = candidateScore(b);
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] < right[index]) return -1;
    if (left[index] > right[index]) return 1;
  }
  return 0;
}

/**
 * Resolve one execution workspace. A single match is returned directly; for
 * multiple role matches (fleet scaling/failover), stale health is refreshed
 * and the healthiest free candidate is selected deterministically.
 */
export async function selectRemoteWorkspace(workspaces, selector, { env, autoProbe = true, timeout = 8000 } = {}) {
  const normalized = normalizeSelector(selector);
  const matches = matchingRemoteWorkspaces(workspaces, normalized);
  if (!matches.length) {
    throw createProtocolError(
      'REMOTE_WORKSPACE_NOT_FOUND',
      `未找到匹配的远程工作区；请先调用 remote_workspaces(action="list")。现有节点：${describeAvailable(workspaces) || '无'}`,
      404,
    );
  }
  if (matches.length === 1) {
    const workspace = matches[0];
    return { workspace, candidates: matches, selectedBy: 'exact', probed: false };
  }
  const needsProbe = matches.filter((ws) => {
    const health = getRemoteHealth(ws.id);
    return autoProbe && !isRemoteHealthFresh(health);
  });
  if (needsProbe.length) {
    await probeRemoteWorkspaces(needsProbe, { env, timeout, force: true, record: true, concurrency: Math.min(6, needsProbe.length) });
  }
  const healthy = [];
  const failed = [];
  for (const workspace of matches) {
    const health = getRemoteHealth(workspace.id);
    if (health.status === 'unhealthy' && isRemoteHealthFresh(health)) {
      failed.push({ workspaceId: workspace.id, name: workspace.name, role: workspace.role || null, error: health.error || 'unhealthy' });
      continue;
    }
    healthy.push({ workspace, health, status: remoteRuntimeStatus(workspace) });
  }
  if (!healthy.length) {
    throw createProtocolError(
      'REMOTE_NODES_UNAVAILABLE',
      `匹配到的远程节点都不可用：${failed.map((item) => `${item.name}: ${item.error}`).join('; ')}`,
      502,
      { candidates: failed },
    );
  }
  healthy.sort(compareCandidates);
  const selected = healthy[0];
  return {
    workspace: selected.workspace,
    candidates: matches,
    selectedBy: healthy.length > 1 ? 'healthiest' : 'failover',
    probed: needsProbe.length > 0,
    alternatives: healthy.slice(1).map((item) => ({
      workspaceId: item.workspace.id,
      name: item.workspace.name,
      role: item.workspace.role || null,
      runtime: item.status,
      health: item.health,
    })),
  };
}

/** Decorate all saved workspaces with current queue/health metadata. */
export function withRemoteStatus(workspaces) {
  return (Array.isArray(workspaces) ? workspaces : []).map(decorateRemoteWorkspace);
}
