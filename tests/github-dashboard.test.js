import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GITHUB_ACTIONS_STATUS_OPTIONS,
  GITHUB_DASHBOARD_LIMIT,
  GITHUB_DASHBOARD_VIEWS,
  GITHUB_ISSUE_FILTERS,
  GITHUB_PR_REVIEW_FILTERS,
  githubActionsStatusLabel,
  githubDashboardHasMore,
  githubDashboardItemMatches,
  githubDashboardStats,
  githubDashboardStateLabel,
  githubIssueFilterLabel,
  githubIssueMatchesFilter,
  githubPrReviewDecisionLabel,
  githubPrReviewFilterLabel,
  githubPullRequestMatchesFilter,
  moveGithubDashboardView,
  nextGithubDashboardLimit,
  normalizeGithubActionsStatus,
  normalizeGithubDashboardLimit,
  normalizeGithubDashboardState,
  normalizeGithubDashboardView,
  normalizeGithubIssueFilter,
  normalizeGithubPrReviewFilter,
} from '../public/src/github-dashboard.js';

test('GitHub dashboard pagination limits grow in steps up to 50', () => {
  assert.deepEqual(GITHUB_DASHBOARD_LIMIT, { initial: 20, step: 20, max: 50 });
  assert.equal(normalizeGithubDashboardLimit(undefined), 20);
  assert.equal(normalizeGithubDashboardLimit(5), 20);
  assert.equal(normalizeGithubDashboardLimit(35), 35);
  assert.equal(normalizeGithubDashboardLimit(99), 50);
  assert.equal(nextGithubDashboardLimit(20), 40);
  assert.equal(nextGithubDashboardLimit(40), 50);
  assert.equal(nextGithubDashboardLimit(50), 50);
  assert.equal(githubDashboardHasMore(20, 19), false);
  assert.equal(githubDashboardHasMore(20, 20), true);
  assert.equal(githubDashboardHasMore(40, 40), true);
  assert.equal(githubDashboardHasMore(50, 50), false);
  assert.equal(githubDashboardHasMore(20, Number.NaN), false);
});

test('GitHub dashboard views normalize and expose stable labels', () => {
  assert.deepEqual(GITHUB_DASHBOARD_VIEWS.map((view) => view.id), ['all', 'prs', 'issues', 'actions', 'commits']);
  assert.equal(normalizeGithubDashboardView('actions'), 'actions');
  assert.equal(normalizeGithubDashboardView('unknown'), 'all');
});

test('GitHub dashboard state filter accepts open, closed, and all only', () => {
  assert.equal(normalizeGithubDashboardState('open'), 'open');
  assert.equal(normalizeGithubDashboardState('closed'), 'closed');
  assert.equal(normalizeGithubDashboardState('all'), 'all');
  assert.equal(normalizeGithubDashboardState('invalid'), 'open');
  assert.equal(normalizeGithubDashboardState(null), 'open');
});

test('GitHub Actions status filters normalize and label supported values', () => {
  assert.deepEqual(GITHUB_ACTIONS_STATUS_OPTIONS.map((option) => option.id), ['all', 'success', 'failure', 'in_progress', 'cancelled']);
  assert.equal(normalizeGithubActionsStatus('failure'), 'failure');
  assert.equal(normalizeGithubActionsStatus('in_progress'), 'in_progress');
  assert.equal(normalizeGithubActionsStatus('timeout'), 'all');
  assert.equal(normalizeGithubActionsStatus(undefined), 'all');
  assert.equal(githubActionsStatusLabel('success'), '成功');
  assert.equal(githubActionsStatusLabel('failure'), '失败');
  assert.equal(githubActionsStatusLabel('cancelled'), '已取消');
  assert.equal(githubActionsStatusLabel('unknown'), '全部状态');
});

test('GitHub PR review filters classify draft, review, approval and conflicts', () => {
  assert.deepEqual(GITHUB_PR_REVIEW_FILTERS.map((option) => option.id), [
    'all',
    'review_required',
    'changes_requested',
    'approved',
    'draft',
    'conflicting',
  ]);
  assert.equal(normalizeGithubPrReviewFilter('changes_requested'), 'changes_requested');
  assert.equal(normalizeGithubPrReviewFilter('bogus'), 'all');
  assert.equal(githubPrReviewFilterLabel('approved'), '已通过');
  assert.equal(githubPrReviewFilterLabel('bogus'), '全部 PR');
  assert.equal(githubPrReviewDecisionLabel('REVIEW_REQUIRED'), '待审查');
  assert.equal(githubPrReviewDecisionLabel('approved'), '已通过');
  assert.equal(githubPrReviewDecisionLabel(''), '');

  const prs = [
    { draft: false, reviewDecision: 'review_required', mergeable: 'mergeable' },
    { draft: false, reviewDecision: 'changes_requested', mergeable: 'conflicting' },
    { draft: false, reviewDecision: 'approved', mergeable: 'conflicting' },
    { draft: true, reviewDecision: 'approved', mergeable: 'mergeable' },
  ];
  assert.deepEqual(prs.filter((pr) => githubPullRequestMatchesFilter(pr, 'review_required')), [prs[0]]);
  assert.deepEqual(prs.filter((pr) => githubPullRequestMatchesFilter(pr, 'changes_requested')), [prs[1]]);
  assert.deepEqual(prs.filter((pr) => githubPullRequestMatchesFilter(pr, 'approved')), [prs[2], prs[3]]);
  assert.deepEqual(prs.filter((pr) => githubPullRequestMatchesFilter(pr, 'draft')), [prs[3]]);
  assert.deepEqual(prs.filter((pr) => githubPullRequestMatchesFilter(pr, 'conflicting')), [prs[1], prs[2]]);
  assert.equal(prs.filter((pr) => githubPullRequestMatchesFilter(pr, 'all')).length, 4);
});

test('GitHub Issue quick filters classify assignment, milestone, and labels', () => {
  assert.deepEqual(GITHUB_ISSUE_FILTERS.map((option) => option.id), [
    'all',
    'assigned',
    'unassigned',
    'milestone',
    'labeled',
    'unlabeled',
  ]);
  assert.equal(normalizeGithubIssueFilter('assigned'), 'assigned');
  assert.equal(normalizeGithubIssueFilter('unknown'), 'all');
  assert.equal(githubIssueFilterLabel('milestone'), '有里程碑');
  assert.equal(githubIssueFilterLabel('unknown'), '全部 Issue');
  const issues = [
    { assignees: ['alice'], labels: ['bug'], milestone: 'v1' },
    { assignees: [], labels: [], milestone: '' },
    { assignees: ['bob'], labels: ['docs'], milestone: '' },
  ];
  assert.deepEqual(issues.filter((issue) => githubIssueMatchesFilter(issue, 'assigned')), [issues[0], issues[2]]);
  assert.deepEqual(issues.filter((issue) => githubIssueMatchesFilter(issue, 'unassigned')), [issues[1]]);
  assert.deepEqual(issues.filter((issue) => githubIssueMatchesFilter(issue, 'milestone')), [issues[0]]);
  assert.deepEqual(issues.filter((issue) => githubIssueMatchesFilter(issue, 'labeled')), [issues[0], issues[2]]);
  assert.deepEqual(issues.filter((issue) => githubIssueMatchesFilter(issue, 'unlabeled')), [issues[1]]);
  assert.equal(issues.filter((issue) => githubIssueMatchesFilter(issue, 'all')).length, 3);
});

test('GitHub dashboard status labels follow open, closed, and all filters', () => {
  assert.equal(githubDashboardStateLabel('open'), '打开的');
  assert.equal(githubDashboardStateLabel('closed'), '已关闭的');
  assert.equal(githubDashboardStateLabel('all'), '全部');
  assert.equal(githubDashboardStateLabel('invalid'), '打开的');
});

test('GitHub dashboard tabs navigate with wrapping arrow keys and Home/End', () => {
  assert.equal(moveGithubDashboardView('all', 'ArrowLeft'), 'commits');
  assert.equal(moveGithubDashboardView('commits', 'ArrowRight'), 'all');
  assert.equal(moveGithubDashboardView('prs', 'ArrowDown'), 'issues');
  assert.equal(moveGithubDashboardView('actions', 'Home'), 'all');
  assert.equal(moveGithubDashboardView('issues', 'End'), 'commits');
  assert.equal(moveGithubDashboardView('issues', 'Enter'), 'issues');
});

test('githubDashboardStats summarizes PR, issue, action and workspace state', () => {
  assert.deepEqual(
    githubDashboardStats({
      prs: [{ number: 1 }],
      issues: [{ number: 2 }, { number: 3 }],
      runs: [
        { status: 'in_progress' },
        { status: 'completed', conclusion: 'failure' },
        { status: 'completed', conclusion: 'success' },
      ],
      branch: { dirty: true, changedFiles: 4 },
    }),
    { prs: 1, issues: 2, runs: 3, runningRuns: 1, failedRuns: 1, dirty: true, changedFiles: 4 },
  );
});

test('githubDashboardItemMatches searches useful dashboard fields', () => {
  const item = { title: 'Improve terminal layout', author: 'octocat', headBranch: 'feature/github-ui', number: 42 };
  assert.equal(githubDashboardItemMatches(item, ''), true);
  assert.equal(githubDashboardItemMatches(item, 'terminal'), true);
  assert.equal(githubDashboardItemMatches(item, 'feature/github'), true);
  assert.equal(githubDashboardItemMatches(item, '#42'), true);
  assert.equal(githubDashboardItemMatches(item, 'unrelated'), false);
});
