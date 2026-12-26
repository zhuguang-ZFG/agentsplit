const SINGLE_LINE_CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

function compactHandoffText(value, max = 800) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * When the target pane is already executing a task-board task, prepend a
 * compact structured handoff so delegated prompts carry goal/scope/acceptance
 * without requiring the caller to repeat them manually. Best-effort: older
 * servers without /api/tasks simply produce no prefix.
 */
export async function activeTaskHandoffPrefix(api, paneId) {
  try {
    const board = await api('GET', '/api/tasks');
    const tasks = Array.isArray(board?.tasks) ? board.tasks : [];
    const task = tasks.find((item) => item && item.paneId === paneId
      && (item.status === 'in_progress' || item.status === 'running'));
    if (!task) return '';
    const parts = [`任务：${compactHandoffText(task.title || task.id, 160)}`];
    if (task.description) parts.push(`说明：${compactHandoffText(task.description, 600)}`);
    if (task.acceptance) parts.push(`验收：${compactHandoffText(task.acceptance, 300)}`);
    if (task.projectPath) parts.push(`工程：${compactHandoffText(task.projectPath, 260)}`);
    if (task.branch) parts.push(`分支：${compactHandoffText(task.branch, 120)}`);
    if (task.worktreePath) parts.push(`工作区：${compactHandoffText(task.worktreePath, 260)}`);
    const prefix = `[AgentSplit 自动交接] ${parts.join('；')}。请按任务目标、范围与验收标准执行，并在完成后汇报结果。 `;
    return SINGLE_LINE_CONTROL.test(prefix) ? '' : prefix;
  } catch {
    return '';
  }
}
