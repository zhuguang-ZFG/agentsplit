import { createProtocolError } from '../protocol.js';

function compactText(value, max = 600) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function resolveFailedStepId(runRecord) {
  const entries = Object.values(runRecord.steps || {});
  const escalated = entries.find((step) => step.status === 'escalated');
  if (escalated) return escalated.id;
  const reported = entries.find((step) => step.lastReport && ['failed', 'blocked'].includes(step.lastReport.status));
  if (reported) return reported.id;
  const running = entries.find((step) => step.status === 'running');
  return running ? running.id : '';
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

async function retireReplacedTask(bridge, taskId) {
  if (!taskId) return;
  try {
    await bridge('DELETE', `/api/tasks/${encodeURIComponent(taskId)}`);
  } catch (error) {
    if (error?.status !== 409) return;
    try {
      const board = await bridge('GET', '/api/tasks');
      const task = board.tasks.find((item) => item.id === taskId);
      if (task && task.status !== 'done') {
        await bridge('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'blocked', revision: board.revision });
      }
    } catch {
      // Best-effort archival; the goal.taskIds mapping is already replaced.
    }
  }
}

export async function prepareReplanTasks({ bridge, goal, runRecord, merged, ensureTaskWorktree }) {
  const stepsState = structuredClone(merged.nextStepsState);
  const taskIds = {};
  const board = await bridge('GET', '/api/tasks');
  const existingTaskIds = new Set(board.tasks.map((task) => task.id));
  for (const stepId of merged.replacedStepIds || []) {
    const oldTaskId = runRecord?.steps?.[stepId]?.taskId;
    if (!oldTaskId || !existingTaskIds.has(oldTaskId)) continue;
    await retireReplacedTask(bridge, oldTaskId);
    existingTaskIds.delete(oldTaskId);
  }
  for (const stepDef of merged.nextPlanSteps) {
    const state = stepsState[stepDef.id];
    if (!state) continue;
    if (['done', 'running'].includes(state.status)) {
      if (state.taskId) taskIds[stepDef.id] = state.taskId;
      continue;
    }
    let taskId = state.taskId && existingTaskIds.has(state.taskId) ? state.taskId : '';
    if (taskId) {
      await resetTaskToTodo(bridge, taskId).catch(() => {});
    } else {
      const body = {
        title: stepDef.title.slice(0, 300),
        description: String(stepDef.prompt || stepDef.spec || stepDef.title).slice(0, 4000),
        projectPath: goal.projectPath,
        priority: stepDef.risk === 'high' ? 'high' : 'normal',
        acceptance: (stepDef.acceptance?.commands?.join(' && ') || (stepDef.acceptance?.manualGate ? '人工确认' : '')).slice(0, 3900),
        dependencies: (stepDef.deps || []).map((dep) => taskIds[dep] || stepsState[dep]?.taskId).filter(Boolean),
      };
      if (stepDef.isolation === 'worktree') body.branch = stepDef.branch || `agentsplit/${goal.id}/${stepDef.id}`;
      const created = await bridge('POST', '/api/tasks', body);
      taskId = created.task.id;
      existingTaskIds.add(taskId);
    }
    await ensureTaskWorktree(goal, stepDef, taskId);
    state.taskId = taskId;
    taskIds[stepDef.id] = taskId;
  }
  return { stepsState, taskIds };
}

export function buildReplanEffect({ merged, prepared, meta }) {
  return {
    kind: 'replan',
    steps: prepared.stepsState,
    planSteps: merged.nextPlanSteps,
    taskIds: prepared.taskIds,
    summary: compactText(meta.summary || '重规划已应用', 300),
    failedStepId: meta.failedStepId || '',
    reason: compactText(meta.reason || '', 300),
    provider: meta.provider || '',
    mode: meta.mode || 'propose',
    humanNote: compactText(meta.humanNote || '', 300),
  };
}
