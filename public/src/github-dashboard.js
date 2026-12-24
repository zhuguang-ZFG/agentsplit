const VIEWS = Object.freeze([
  { id: 'all', label: '概览' },
  { id: 'prs', label: 'PR' },
  { id: 'issues', label: 'Issue' },
  { id: 'actions', label: 'Actions' },
  { id: 'commits', label: '提交' },
]);

export const GITHUB_DASHBOARD_VIEWS = VIEWS;
export const GITHUB_DASHBOARD_LIMIT = Object.freeze({ initial: 20, step: 20, max: 50 });

export function normalizeGithubDashboardLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return GITHUB_DASHBOARD_LIMIT.initial;
  return Math.max(GITHUB_DASHBOARD_LIMIT.initial, Math.min(GITHUB_DASHBOARD_LIMIT.max, Math.floor(n)));
}

export function nextGithubDashboardLimit(current) {
  return Math.min(GITHUB_DASHBOARD_LIMIT.max, normalizeGithubDashboardLimit(current) + GITHUB_DASHBOARD_LIMIT.step);
}

export function githubDashboardHasMore(current, loadedCount) {
  const limit = normalizeGithubDashboardLimit(current);
  const loaded = Number(loadedCount);
  return limit < GITHUB_DASHBOARD_LIMIT.max && Number.isFinite(loaded) && loaded >= limit;
}

export function githubDashboardSectionHasMore(data, section, currentLimit, loadedCount) {
  const metadata = data?.hasMore;
  if (metadata && typeof metadata === 'object' && typeof metadata[section] === 'boolean') return metadata[section];
  return githubDashboardHasMore(currentLimit, loadedCount);
}

export function formatGithubDashboardCount(loadedCount, hasMore) {
  const n = Number(loadedCount);
  const count = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return hasMore ? `${count}+` : String(count);
}

export function githubDashboardLoadMoreKinds(viewValue, hasMoreBySection, commitsHasMore, githubAvailable) {
  const view = normalizeGithubDashboardView(viewValue);
  const more = hasMoreBySection && typeof hasMoreBySection === 'object' ? hasMoreBySection : {};
  const kinds = [];
  if (view === 'all') {
    if (githubAvailable) {
      for (const kind of ['prs', 'issues', 'runs']) {
        if (more[kind]) kinds.push(kind);
      }
    }
    if (commitsHasMore) kinds.push('commits');
  } else if (view === 'prs' || view === 'issues' || view === 'actions') {
    const kind = view === 'actions' ? 'runs' : view;
    if (githubAvailable && more[kind]) kinds.push(kind);
  } else if (view === 'commits' && commitsHasMore) {
    kinds.push('commits');
  }
  return kinds;
}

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

export const GITHUB_PR_REVIEW_FILTERS = Object.freeze([
  { id: 'all', label: '全部 PR' },
  { id: 'review_required', label: '待审查' },
  { id: 'changes_requested', label: '需修改' },
  { id: 'approved', label: '已通过' },
  { id: 'draft', label: '草稿' },
  { id: 'conflicting', label: '有冲突' },
]);

export function normalizeGithubPrReviewFilter(value) {
  return GITHUB_PR_REVIEW_FILTERS.some((option) => option.id === value) ? value : 'all';
}

export function githubPrReviewFilterLabel(value) {
  return GITHUB_PR_REVIEW_FILTERS.find((option) => option.id === normalizeGithubPrReviewFilter(value))?.label || '全部 PR';
}

export function githubPrReviewDecisionLabel(value) {
  const decision = String(value || '').trim().toLowerCase();
  if (decision === 'approved') return '已通过';
  if (decision === 'changes_requested') return '需修改';
  if (decision === 'review_required') return '待审查';
  return '';
}

export function githubPullRequestMatchesFilter(pr, filterValue) {
  const filter = normalizeGithubPrReviewFilter(filterValue);
  if (filter === 'all') return true;
  if (!pr || typeof pr !== 'object') return false;
  if (filter === 'draft') return Boolean(pr.draft);
  if (filter === 'conflicting') return String(pr.mergeable || '').trim().toLowerCase() === 'conflicting';
  const decision = String(pr.reviewDecision || '').trim().toLowerCase();
  return decision === filter;
}

export const GITHUB_ISSUE_FILTERS = Object.freeze([
  { id: 'all', label: '全部 Issue' },
  { id: 'assigned', label: '已指派' },
  { id: 'unassigned', label: '未指派' },
  { id: 'milestone', label: '有里程碑' },
  { id: 'labeled', label: '有标签' },
  { id: 'unlabeled', label: '无标签' },
]);

export function normalizeGithubIssueFilter(value) {
  return GITHUB_ISSUE_FILTERS.some((option) => option.id === value) ? value : 'all';
}

export function githubIssueFilterLabel(value) {
  return GITHUB_ISSUE_FILTERS.find((option) => option.id === normalizeGithubIssueFilter(value))?.label || '全部 Issue';
}

export function githubIssueMatchesFilter(issue, filterValue) {
  const filter = normalizeGithubIssueFilter(filterValue);
  if (filter === 'all') return true;
  if (!issue || typeof issue !== 'object') return false;
  const hasAssignees = Array.isArray(issue.assignees) && issue.assignees.length > 0;
  const hasLabels = Array.isArray(issue.labels) && issue.labels.length > 0;
  const hasMilestone = Boolean(String(issue.milestone || '').trim());
  if (filter === 'assigned') return hasAssignees;
  if (filter === 'unassigned') return !hasAssignees;
  if (filter === 'milestone') return hasMilestone;
  if (filter === 'labeled') return hasLabels;
  if (filter === 'unlabeled') return !hasLabels;
  return false;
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
