const VIEWS = Object.freeze([
  { id: 'all', label: '概览' },
  { id: 'prs', label: 'PR' },
  { id: 'issues', label: 'Issue' },
  { id: 'actions', label: 'Actions' },
  { id: 'commits', label: '提交' },
]);

export const GITHUB_DASHBOARD_VIEWS = VIEWS;

export const GITHUB_ACTIONS_STATUS_OPTIONS = Object.freeze([
  { id: 'all', label: '全部状态' },
  { id: 'success', label: '成功' },
  { id: 'failure', label: '失败' },
  { id: 'in_progress', label: '运行中' },
  { id: 'cancelled', label: '已取消' },
]);

export function normalizeGithubActionsStatus(value) {
  return GITHUB_ACTIONS_STATUS_OPTIONS.some((option) => option.id === value) ? value : 'all';
}

export function githubActionsStatusLabel(value) {
  return GITHUB_ACTIONS_STATUS_OPTIONS.find((option) => option.id === normalizeGithubActionsStatus(value))?.label || '全部状态';
}

export function normalizeGithubDashboardView(value) {
  return VIEWS.some((item) => item.id === value) ? value : 'all';
}

export function normalizeGithubDashboardState(value) {
  return value === 'closed' || value === 'all' ? value : 'open';
}

export function githubDashboardStateLabel(value) {
  const state = normalizeGithubDashboardState(value);
  return state === 'closed' ? '已关闭的' : state === 'all' ? '全部' : '打开的';
}

export function moveGithubDashboardView(value, key) {
  const current = normalizeGithubDashboardView(value);
  const index = VIEWS.findIndex((item) => item.id === current);
  if (key === 'Home') return VIEWS[0].id;
  if (key === 'End') return VIEWS[VIEWS.length - 1].id;
  const direction = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 0;
  if (!direction) return current;
  return VIEWS[(index + direction + VIEWS.length) % VIEWS.length].id;
}

export function githubDashboardStats(data) {
  const prs = Array.isArray(data?.prs) ? data.prs : [];
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  const runs = Array.isArray(data?.runs) ? data.runs : [];
  const runningRuns = runs.filter((run) => run?.status && run.status !== 'completed').length;
  const failedRuns = runs.filter((run) => ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(run?.conclusion)).length;
  return {
    prs: prs.length,
    issues: issues.length,
    runs: runs.length,
    runningRuns,
    failedRuns,
    dirty: Boolean(data?.branch?.dirty),
    changedFiles: Number(data?.branch?.changedFiles) || 0,
  };
}

export function githubDashboardItemMatches(item, query) {
  const needle = String(query || '').trim().toLocaleLowerCase();
  if (!needle) return true;
  if (!item || typeof item !== 'object') return false;
  const haystack = [
    item.title,
    item.displayTitle,
    item.workflow,
    item.type,
    item.repository,
    item.author,
    item.headBranch,
    item.headRefName,
    item.baseRefName,
    item.reason,
    item.number ? `#${item.number}` : '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase();
  return haystack.includes(needle);
}
