import { createProtocolError } from '../protocol.js';

function compactText(value, max = 600) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function boardCache() {
  return { board: null };
}

async function getBoard(bridge, cache) {
  if (cache?.board) return cache.board;
  const board = await bridge('GET', '/api/tasks');
  if (cache) cache.board = board;
  return board;
}

function bumpRevision(cache, result) {
  if (!cache?.board) return;
  const revision = Number(result?.revision);
  cache.board.revision = Number.isFinite(revision) ? revision : cache.board.revision + 1;
}

function invalidateBoard(cache) {
  if (cache) cache.board = null;
}

export function captureRunSnapshot(runRecord) {
  const steps = Object.values(runRecord?.steps || {})
    .map((step) => [String(step?.id || ''), step?.status || '', Number(step?.attempts) || 0, String(step?.taskId || '')])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify({
    planRevision: runRecord?.planRevision ?? null,
    replans: Number(runRecord?.replans) || 0,
    status: runRecord?.status || '',
    steps,
  });
}

export function resolveFailedStepId(runRecord) {
  const entries = Object.values(runRecord.steps || {});
  const escalated = entries.find((step) => step.status === 'escalated');
  if (escalated) return escalated.id;
  const reported = entries.find((step) => step.lastReport && ['failed', 'blocked'].includes(step.lastReport.status));
  return reported ? reported.id : '';
}

export async function resetTaskToTodo(bridge, taskId) {
  const board = await bridge('GET', '/api/tasks');
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) throw createProtocolError('TASK_NOT_FOUND', `任务不存在：${taskId}`, 409);
  if (task.status === 'todo') return board.revision;
  const result = await bridge('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'todo', revision: board.revision });
  return result.revision ?? board.revision + 1;
}

export async function markTaskDone(bridge, taskId) {
  if (!taskId) return;
  const board = await bridge('GET', '/api/tasks');
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) throw createProtocolError('TASK_NOT_FOUND', `任务不存在：${taskId}`, 409);
  if (task.status === 'done') return;
  await bridge('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'done', revision: board.revision });
}

async function retireReplacedTask(bridge, taskId, cache = null) {
  if (!taskId) return '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const board = await getBoard(bridge, cache);
    const task = board.tasks.find((item) => item.id === taskId);
    if (!task || task.status === 'done') return '';
    try {
      const result = await bridge('DELETE', `/api/tasks/${encodeURIComponent(taskId)}`, undefined, { revision: board.revision });
      bumpRevision(cache, result);
      if (cache?.board) cache.board.tasks = cache.board.tasks.filter((item) => item.id !== taskId);
      return '';
    } catch (error) {
      if (error?.status === 404) return '';
      if (error?.status === 409 && error?.code === 'TASK_REVISION' && attempt === 0) {
        invalidateBoard(cache);
        continue;
      }
      if (error?.status === 409) {
        try {
          const result = await bridge('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'blocked', revision: board.revision });
          bumpRevision(cache, result);
          return `旧任务 ${taskId} 无法删除（${error?.message || error}），已标记为受阻，请确认后释放工作区`;
        } catch (patchError) {
          invalidateBoard(cache);
          return `旧任务 ${taskId} 删除失败且归档失败：${error?.message || error}；${patchError?.message || patchError}`;
        }
      }
      invalidateBoard(cache);
      return `旧任务 ${taskId} 删除失败：${error?.message || error}`;
    }
  }
  invalidateBoard(cache);
  return `旧任务 ${taskId} 清理时版本冲突`;
}

export function taskCreateBody(goal, stepDef, taskIds) {
  const acceptance = stepDef.acceptance || {};
  const body = {
    title: stepDef.title.slice(0, 300),
    description: String(stepDef.prompt || stepDef.spec || stepDef.title).slice(0, 4000),
    projectPath: goal.projectPath,
    priority: stepDef.risk === 'high' ? 'high' : 'normal',
    acceptance: (acceptance.commands?.join(' && ') || (acceptance.manualGate ? '人工确认' : '')).slice(0, 3900),
    dependencies: (stepDef.deps || []).map((dep) => taskIds[dep]).filter(Boolean),
  };
  if (stepDef.isolation === 'worktree') {
    body.branch = stepDef.branch || `agentsplit/${goal.id}/${stepDef.id}`;
  }
  return body;
}

// A human decision can outlive the board task. Only a confirmed absence permits
// skipping the board write or creating a replacement. Revision errors still fail.
export async function prepareDecisionTask({ bridge, goal, run, stepId, effect, ensureTaskWorktree }) {
  const taskId = run.steps[stepId]?.taskId;
  if (!taskId || !['skip', 'retry'].includes(effect)) return;
  try {
    if (effect === 'skip') await markTaskDone(bridge, taskId);
    else await resetTaskToTodo(bridge, taskId);
    return;
  } catch (error) {
    if (error?.code !== 'TASK_NOT_FOUND') throw error;
    const board = await bridge('GET', '/api/tasks');
    const existing = new Set(board.tasks.map((task) => task.id));
    if (existing.has(taskId)) throw error;
    if (effect === 'skip') return '';
    const plan = goal.plans.find((item) => item.revision === run.planRevision);
    const step = plan?.steps.find((item) => item.id === stepId);
    if (!step) throw error;
    const ids = Object.fromEntries(Object.entries(run.steps).filter(([, state]) => existing.has(state.taskId))
      .map(([id, state]) => [id, state.taskId]));
    const created = await bridge('POST', '/api/tasks', taskCreateBody(goal, step, ids));
    const replacement = created?.task?.id;
    if (!replacement) throw createProtocolError('TASK_CREATE_FAILED', '重建任务失败', 502);
    try {
      await ensureTaskWorktree(goal, step, replacement);
      // Task deletion removes all incoming dependencies from the board.
      const dependents = plan.steps.filter((item) => item.deps.includes(stepId) && ids[item.id]);
      if (dependents.length) {
        const snapshot = await bridge('GET', '/api/tasks');
        for (const child of dependents) {
          const task = snapshot.tasks.find((item) => item.id === ids[child.id]);
          if (!task || task.dependencies.includes(replacement)) continue;
          const result = await bridge('PATCH', '/api/tasks/' + encodeURIComponent(task.id), {
            revision: snapshot.revision, dependencies: [...task.dependencies, replacement],
          });
          snapshot.revision = result.revision;
        }
      }
      return replacement;
    } catch (failure) {
      await cleanupReplanTasks({ bridge, staleTaskIds: [replacement] });
      throw failure;
    }
  }
}

/**
 * Create replacement tasks and allocate worktrees before any run state or old
 * task is touched. A failure rolls the newly-created tasks back so retries do
 * not duplicate them.
 */
export async function stageReplanTasks({ bridge, goal, runRecord, merged, ensureTaskWorktree }) {
  const stepsState = structuredClone(merged.nextStepsState);
  const taskIds = {};
  const createdTaskIds = [];
  const preserved = new Set([...(merged.preservedDoneIds || []), ...(merged.preservedRunningIds || [])]);
  const staleTaskIds = new Set();
  for (const [stepId, old] of Object.entries(runRecord?.steps || {})) {
    if (!preserved.has(stepId) && old?.taskId) staleTaskIds.add(old.taskId);
  }
  try {
    for (const stepDef of merged.nextPlanSteps) {
      const state = stepsState[stepDef.id];
      if (!state) continue;
      if (preserved.has(stepDef.id)) {
        const oldTaskId = runRecord?.steps?.[stepDef.id]?.taskId || state.taskId || '';
        if (oldTaskId) {
          taskIds[stepDef.id] = oldTaskId;
          state.taskId = oldTaskId;
          staleTaskIds.delete(oldTaskId);
        }
        continue;
      }
      const created = await bridge('POST', '/api/tasks', taskCreateBody(goal, stepDef, taskIds));
      const taskId = created?.task?.id;
      if (!taskId) throw createProtocolError('TASK_CREATE_FAILED', `创建重规划任务失败：${stepDef.title}`, 502);
      createdTaskIds.push(taskId);
      taskIds[stepDef.id] = taskId;
      state.taskId = taskId;
      await ensureTaskWorktree(goal, stepDef, taskId);
    }
  } catch (error) {
    const cache = boardCache();
    for (const taskId of createdTaskIds.reverse()) {
      try {
        const board = await getBoard(bridge, cache);
        if (!board.tasks.some((item) => item.id === taskId)) continue;
        const result = await bridge('DELETE', `/api/tasks/${encodeURIComponent(taskId)}`, undefined, { revision: board.revision });
        bumpRevision(cache, result);
        if (cache.board) cache.board.tasks = cache.board.tasks.filter((item) => item.id !== taskId);
      } catch {
        invalidateBoard(cache);
        // Best-effort rollback; surface the original preparation failure.
      }
    }
    if (error && typeof error === 'object') error.replanRollback = { createdTaskIds: [...createdTaskIds] };
    throw error;
  }
  return { stepsState, taskIds, staleTaskIds: [...staleTaskIds], warnings: [] };
}

/** Remove obsolete tasks after the new run state has been committed. */
export async function cleanupReplanTasks({ bridge, staleTaskIds = [] }) {
  const warnings = [];
  const cache = boardCache();
  for (const taskId of staleTaskIds) {
    const warning = await retireReplacedTask(bridge, taskId, cache);
    if (warning) warnings.push(warning);
  }
  return warnings;
}

/** Legacy combined helper: stage, then clean up immediately. */
export async function prepareReplanTasks(args) {
  const staged = await stageReplanTasks(args);
  const warnings = await cleanupReplanTasks({ bridge: args.bridge, staleTaskIds: staged.staleTaskIds });
  return { ...staged, warnings };
}

export function selectDispatchSteps(candidates, tasks, goal, capacity) {
  const taskById = new Map((tasks || []).map((task) => [task.id, task]));
  const ready = [];
  const locked = new Set();
  for (const task of tasks || []) {
    if ((task.status !== 'in_progress' && task.status !== 'blocked') || task.workspaceReleased === true) continue;
    const activePath = String(task.worktreePath || task.projectPath || goal.projectPath);
    locked.add(process.platform === 'win32' ? activePath.toLowerCase() : activePath);
  }
  for (const step of candidates) {
    const task = taskById.get(step.taskId);
    const workspacePath = String(task?.worktreePath || task?.projectPath || goal.projectPath);
    const key = process.platform === 'win32' ? workspacePath.toLowerCase() : workspacePath;
    if (locked.has(key)) continue;
    locked.add(key);
    ready.push(step);
    if (ready.length >= Math.min(capacity, 6)) break;
  }
  return ready;
}

/** Sync cancelled run steps to the board, releasing workspaces when no agent is active. */
export async function releaseRunTasks({ bridge, runRecord, manager }) {
  const warnings = [];
  const cache = boardCache();
  for (const step of Object.values(runRecord?.steps || {})) {
    if (step.status === 'done' || !step.taskId) continue;
    let board;
    try {
      board = await getBoard(bridge, cache);
    } catch {
      invalidateBoard(cache);
      continue;
    }
    const task = board.tasks.find((item) => item.id === step.taskId);
    if (!task || task.status === 'done' || task.workspaceReleased === true) continue;
    const pane = task.paneId && manager?.getMeta ? manager.getMeta(task.paneId) : null;
    const agentActive = Boolean(pane?.running && (pane.status === 'working' || pane.status === 'blocked'));
    const patch = { status: 'blocked', revision: board.revision };
    if (!agentActive) patch.workspaceReleased = true;
    try {
      const result = await bridge('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, patch);
      bumpRevision(cache, result);
      if (agentActive) {
        warnings.push(`任务「${task.title}」仍有运行中的 Agent，工作区保持占用；确认后可将 workspaceReleased 设为 true`);
      }
    } catch (error) {
      invalidateBoard(cache);
      warnings.push(`任务「${task.title}」取消同步失败：${error?.message || error}`);
    }
  }
  return warnings;
}

export function buildReplanEffect({ merged, prepared, meta }) {
  return {
    kind: 'replan',
    steps: prepared.stepsState,
    planSteps: merged.nextPlanSteps,
    taskIds: prepared.taskIds,
    warnings: prepared.warnings || [],
    summary: compactText(meta.summary || '重规划已应用', 300),
    failedStepId: meta.failedStepId || '',
    reason: compactText(meta.reason || '', 300),
    provider: meta.provider || '',
    mode: meta.mode || 'propose',
    humanNote: compactText(meta.humanNote || '', 300),
  };
}
