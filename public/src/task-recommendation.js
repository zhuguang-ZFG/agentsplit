import { isAvailableAgent } from './comparison-target.js';

export function linkedWorktree(task, git, samePath) {
  return git.worktrees.find((wt) => !wt.isMain && wt.exists && !wt.prunable &&
    wt.branch === task.branch && samePath(wt.path, task.worktreePath));
}

// Work on the live project only. A matching branch name in another checkout
// is not permission to change the task's directory or borrow its panes.
export function recommendTaskStart(task, tasks, ctx, git) {
  const path = task.worktreePath || task.projectPath;
  if (!path) return { reason: '请先编辑任务，指定工程目录。' };
  if (!ctx.isCurrentProject() || !ctx.sameProject(path)) {
    return { reason: '请先打开任务工作区，再查看该目录的空闲 Agent。', action: 'open' };
  }
  return recommendInWorkspace(task, tasks, ctx.getProjectPanes(), ctx, git);
}

export function workspacesOverlap(a, b, ctx) {
  return Boolean(a && b && (ctx.isPathInsideProject(a, b) || ctx.isPathInsideProject(b, a)));
}

// Callers must restrict panes to the selected project before ranking them.
export function recommendInWorkspace(task, tasks, panes, ctx, git, root = task.worktreePath || git.gitRoot || task.projectPath) {
  const { samePath } = ctx;
  const path = task.worktreePath || task.projectPath;
  if (task.worktreePath) {
    const linked = linkedWorktree(task, git, samePath);
    if (!linked || linked.locked) return { reason: '独立工作区已锁定、失效或分支已变更，请先检查 Git Worktree。' };
  } else if (git.worktrees.some((wt) => wt.locked && samePath(wt.path, git.gitRoot))) {
    return { reason: '当前工作区已锁定，请先检查 Git Worktree。' };
  } else if (task.branch) {
    if (!git.isGit) return { reason: '当前目录不是 Git 仓库，无法核对任务分支。' };
    const checkout = git.worktrees.find((wt) => wt.branch === task.branch);
    if (!checkout) return { reason: '任务分支尚未检出，建议为它分配独立 Worktree。', action: 'allocate' };
    if (!checkout.exists || checkout.prunable || checkout.locked || checkout.bare) {
      return { reason: '分支所在工作区不可用，请先检查 Git Worktree。' };
    }
    if (!samePath(checkout.path, git.gitRoot)) {
      return { reason: `任务分支已在 ${checkout.path} 检出。请核对后将任务工程改为该目录。` };
    }
  }

  const reserved = new Map();
  for (const other of tasks) {
    if (other.id === task.id || (other.status !== 'in_progress' && other.status !== 'blocked') || other.workspaceReleased === true) continue;
    const occupied = other.worktreePath || other.projectPath;
    if (workspacesOverlap(occupied, root, ctx) || (path !== root && samePath(occupied, path))) {
      if (git.isGit && !task.worktreePath) {
        return { reason: '工作区与进行中或受阻任务重叠，建议用不同分支分配独立 Worktree。', action: 'allocate' };
      }
      return { reason: '工作区与进行中或受阻任务重叠，请先确认工作区已释放。' };
    }
    if (other.paneId) reserved.set(other.paneId, other.paneCreatedAt);
  }

  const agentId = (task.agentId || '').toLowerCase();
  let best = null;
  let rank = -1;
  for (const pane of panes) {
    if (!isAvailableAgent(pane) || !samePath(pane.cwd, path)) continue;
    if (reserved.get(pane.id) === String(pane.createdAt)) continue;
    const linked = pane.id === task.paneId;
    if (linked && String(pane.createdAt) !== task.paneCreatedAt) continue;
    const preferred = agentId && (pane.agent.id.toLowerCase() === agentId || pane.agent.name?.toLowerCase() === agentId);
    if (task.sessionId && (pane.agentSession?.id !== task.sessionId || (agentId && !preferred))) continue;
    const score = linked ? 2 : preferred ? 1 : 0;
    if (score > rank || (score === rank && pane.stateChangedAt < best.stateChangedAt)) {
      best = pane;
      rank = score;
    }
  }
  if (!best) return { reason: task.sessionId
    ? '此目录没有与任务会话匹配的空闲 Agent。请先恢复会话，或编辑任务更换关联。'
    : '此目录暂无可用 Agent。请启动本地 Agent，或等窗格空闲并解除输入锁定后刷新。' };
  const reason = task.sessionId ? '会话匹配' : rank === 2 ? '原关联窗格' : rank === 1 ? '任务指定的 Agent' : '同目录空闲时间最长';
  return { reason, pane: best, action: 'assign' };
}
