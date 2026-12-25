// A receipt describes terminal input, never execution or acceptance of the task.
export function deliveryLabel(delivery) {
  switch (delivery) {
    case 'assigned': return '仅关联，未发送';
    case 'written': return '已写入窗格';
    case 'skipped': return '目标状态变化，已跳过写入';
    case 'failed': return '写入失败，请核对窗格';
    case 'unknown': return '写入结果未确认，请勿重复发送';
    default: return '此批次未记录写入结果';
  }
}

export function deliveryNeedsAttention(delivery) {
  return delivery === 'failed' || delivery === 'skipped' || delivery === 'unknown';
}

// 实时窗格状态只用于提示；idle 永远不会被当作任务成功。
export function paneState(meta) {
  if (!meta) return { tone: 'missing', label: '窗格已关闭或关联已变化' };
  if (!meta.running || meta.status === 'exited') {
    const code = meta.exitCode ?? meta.programStatus?.exitCode;
    return Number.isInteger(code) && code !== 0
      ? { tone: 'error', label: `已退出 · 退出码 ${code}` }
      : { tone: 'ended', label: '已退出（不代表成功）' };
  }
  if (meta.status === 'blocked') return { tone: 'waiting', label: '等待输入 / 审批' };
  if (meta.statusSource === 'program-status' && meta.programStatus?.state === 'error') return { tone: 'error', label: '出现错误' };
  if (!meta.agent && meta.commandFailure) return { tone: 'error', label: `命令失败 · 退出码 ${meta.commandFailure.exitCode}` };
  if (meta.statusSource === 'program-status' && meta.programStatus?.state === 'done') return { tone: 'idle', label: '程序报告完成，待核对' };
  if (meta.status === 'idle') return { tone: 'idle', label: '空闲（不代表完成）' };
  if (meta.status !== 'working') return { tone: 'unknown', label: '状态未知' };
  return { tone: 'running', label: '运行中' };
}

export function taskPane(task, pane, ctx) {
  if (!pane || pane.id !== task.paneId || !task.paneCreatedAt || String(pane.createdAt) !== String(task.paneCreatedAt)) return null;
  const path = task.worktreePath || task.projectPath || ctx.projectPath;
  if (!ctx.paneBelongsToProject(pane, path)) return null;
  const run = task.dispatch;
  if (run) {
    // A restart keeps the pane ID and creation time, but starts a new process.
    if (pane.remote || pane.restarts !== run.restarts || !ctx.samePath(pane.cwd, path)) return null;
    if (pane.running && (pane.agent?.id !== task.agentId || (run.pid != null && pane.agent.process?.pid !== run.pid) ||
        (task.sessionId && pane.agentSession?.id !== task.sessionId))) return null;
  }
  return pane;
}

export function taskSignal(task, pane, online) {
  if (task.status === 'done') return { tone: 'done', label: '看板已完成', needsAction: false };
  if (!task.paneId) return { tone: 'missing', label: '未关联窗格', needsAction: true };
  if (!online) return { tone: 'unknown', label: '实时连接已断开', needsAction: true };
  const state = paneState(pane);
  if (pane?.inputLocked) state.label += ' · 输入已锁定';
  state.needsAction = task.status === 'blocked' || deliveryNeedsAttention(task.dispatch?.delivery) ||
    Boolean(pane?.inputLocked) || (state.tone !== 'running' && state.tone !== 'idle');
  if (pane?.running && pane.statusSource === 'program-status' && Number.isInteger(pane.programStatus?.progress)) {
    state.progress = pane.programStatus.progress;
  }
  return state;
}
