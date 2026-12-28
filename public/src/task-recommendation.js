import { agentHints } from './agent-hints.js';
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

// Prefer evidence from the same project and kind of work. Unreviewed work
// contributes no signal, and a single review cannot change the assignment.
function taskKind(task) {
  const title = task.title || '';
  if (/测试|回归|\b(test|spec)\b/i.test(title)) return 'test';
  if (/文档|说明|\b(docs?|readme)\b/i.test(title)) return 'docs';
  if (/审阅|评审|审查|\breview\b/i.test(title)) return 'review';
  if (/修复|修正|\b(fix|bug)\b/i.test(title)) return 'fix';
  return 'general';
}

function reviewScores(task, tasks, samePath) {
  const stats = new Map();
  const kind = taskKind(task);
  for (const past of tasks) {
    if (past.status !== 'done' || !past.agentId || !past.reviews?.length ||
        !past.projectPath || !samePath(task.projectPath, past.projectPath) || taskKind(past) !== kind) continue;
    const key = past.agentId.toLowerCase();
    const stat = stats.get(key) || { count: 0, passed: 0 };
    stat.count++;
    if (past.reviews[0].verdict === 'approved' && !past.reviews[0].findings?.length) stat.passed++;
    stats.set(key, stat);
  }
  return stats;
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
  const stats = reviewScores(task, tasks, samePath);
  let best = null;
  let rank = -1;
  let limited = false;
  for (const pane of panes) {
    if (!isAvailableAgent(pane) || !samePath(pane.cwd, path)) continue;
    if (reserved.get(pane.id) === String(pane.createdAt)) continue;
    const linked = pane.id === task.paneId;
    if (linked && String(pane.createdAt) !== task.paneCreatedAt) continue;
    const preferred = agentId && (pane.agent.id.toLowerCase() === agentId || pane.agent.name?.toLowerCase() === agentId);
    if (task.sessionId && (pane.agentSession?.id !== task.sessionId || (agentId && !preferred))) continue;
    const history = stats.get(pane.agent.id.toLowerCase());
    const quality = history?.count >= 3 ? (history.passed + 1) / (history.count + 2) : 0.5;
    const hints = agentHints(pane);
    const pressure = hints.quota === 0 || hints.context === 100 ? 0.95 :
      hints.quota < 10 || hints.context >= 90 ? 0.35 : 0;
    if (pressure) limited = true;
    const score = linked ? 2 : preferred ? 1 : quality * (1 - pressure);
    if (score > rank || (score === rank && pane.stateChangedAt < best.stateChangedAt)) {
      best = pane;
      rank = score;
    }
  }
  if (!best) return { reason: task.sessionId
    ? '此目录没有与任务会话匹配的空闲 Agent。请先恢复会话，或编辑任务更换关联。'
    : '此目录暂无可用 Agent。请启动本地 Agent，或等窗格空闲并解除输入锁定后刷新。' };
  let reason = '同目录空闲时间最长';
  if (task.sessionId) reason = '会话匹配';
  else if (rank === 2) reason = '原关联窗格';
  else if (rank === 1) reason = '任务指定的 Agent';
  else if (limited) reason = '参考终端显示或上报的剩余额度、上下文与审阅记录';
  else if ([...stats.values()].some((v) => v.count >= 3)) reason = '参考同类任务审阅记录和空闲时间';
  return { reason, pane: best, action: 'assign' };
}
