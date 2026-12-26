/** Resolve and run machine verification for one autonomous run step. */
export async function verifyRunStep({ runRecord, goal, stepDef, stepState, bridge, verify, env, makeDecision, iso }) {
  const acceptance = stepDef?.acceptance || { commands: [] };
  const commands = acceptance.commands || [];
  if (!commands.length) {
    if (acceptance.manualGate) {
      const decision = makeDecision({
        runId: runRecord.id, stepId: stepState.id, kind: 'escalation',
        title: `步骤「${stepState.title}」需要人工验收`,
        detail: '该步骤未配置机器验收命令，请确认结果或选择跳过。',
        options: [{ id: 'skip', label: '验收通过', effect: 'skip' }, { id: 'retry', label: '退回重做', effect: 'retry' }, { id: 'cancel', label: '终止运行', effect: 'cancel' }],
      });
      return {
        passed: false,
        effects: [
          { kind: 'decision', decision },
          { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } },
        ],
      };
    }
    return { passed: true, effects: [{ kind: 'step', stepId: stepState.id, patch: { status: 'done', verification: { ok: true, mode: 'no-commands', at: iso() } } }] };
  }
  let cwd = goal.projectPath;
  if (stepDef?.isolation === 'worktree') {
    const board = await bridge('GET', '/api/tasks');
    const task = board.tasks.find((item) => item.id === stepState.taskId);
    if (!task?.worktreePath || typeof task.worktreePath !== 'string' || !task.worktreePath.trim()) {
      const decision = makeDecision({
        runId: runRecord.id, stepId: stepState.id, kind: 'escalation',
        title: `步骤「${stepState.title}」缺少独立 Worktree`,
        detail: '该步骤要求 Worktree 隔离，但关联任务没有有效的工作区路径，拒绝在主工程执行验收。',
        options: [{ id: 'retry', label: '重试该步骤', effect: 'retry' }, { id: 'skip', label: '跳过（视为完成）', effect: 'skip' }, { id: 'cancel', label: '终止本次运行', effect: 'cancel' }],
      });
      return {
        passed: false,
        effects: [
          { kind: 'decision', decision },
          { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } },
        ],
      };
    }
    cwd = task.worktreePath;
  }
  const result = await verify({ cwd, commands, timeoutMs: stepDef.verifyTimeoutMs || 120000, env });
  return { passed: result.ok, result };
}
