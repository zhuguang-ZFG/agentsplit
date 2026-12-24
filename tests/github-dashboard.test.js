import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GITHUB_DASHBOARD_VIEWS,
  githubDashboardItemMatches,
  githubDashboardStats,
  githubDashboardStateLabel,
  moveGithubDashboardView,
  normalizeGithubDashboardState,
  normalizeGithubDashboardView,
} from '../public/src/github-dashboard.js';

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
