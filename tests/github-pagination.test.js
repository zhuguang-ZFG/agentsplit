import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listProjectGithubItems } from '../src/github.js';
import { listCommits } from '../src/git-changes.js';
import { startServer } from '../src/server.js';
import {
  formatGithubDashboardCount,
  githubDashboardLoadMoreKinds,
  githubDashboardSectionHasMore,
} from '../public/src/github-dashboard.js';

test('dashboard pagination helpers honor metadata, counts and active view', () => {
  assert.equal(formatGithubDashboardCount(20, true), '20+');
  assert.equal(formatGithubDashboardCount(20, false), '20');
  assert.equal(formatGithubDashboardCount(0, false), '0');
  assert.equal(formatGithubDashboardCount(Number.NaN, false), '0');
  const more = { prs: true, issues: false, runs: true };
  assert.deepEqual(githubDashboardLoadMoreKinds('all', more, true, true), ['prs', 'runs', 'commits']);
  assert.deepEqual(githubDashboardLoadMoreKinds('all', more, true, false), ['commits']);
  assert.deepEqual(githubDashboardLoadMoreKinds('all', more, false, false), []);
  assert.deepEqual(githubDashboardLoadMoreKinds('prs', more, true, true), ['prs']);
  assert.deepEqual(githubDashboardLoadMoreKinds('issues', more, true, true), []);
  assert.deepEqual(githubDashboardLoadMoreKinds('actions', more, false, true), ['runs']);
  assert.deepEqual(githubDashboardLoadMoreKinds('commits', more, true, true), ['commits']);
  assert.deepEqual(githubDashboardLoadMoreKinds('prs', more, true, false), []);
  assert.deepEqual(githubDashboardLoadMoreKinds('unknown', more, true, true), ['prs', 'runs', 'commits']);
  assert.equal(githubDashboardSectionHasMore({ hasMore: { prs: false } }, 'prs', 20, 20), false);
  assert.equal(githubDashboardSectionHasMore({ hasMore: { prs: true } }, 'prs', 20, 0), true);
  assert.equal(githubDashboardSectionHasMore({}, 'prs', 20, 20), true);
  assert.equal(githubDashboardSectionHasMore({}, 'prs', 20, 19), false);
});

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-github-pagination-'));
}

function makePr(number, decision = '') {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/octocat/demo/pull/${number}`,
    isDraft: false,
    author: { login: 'alice' },
    headRefName: `branch-${number}`,
    labels: [],
    reviewDecision: decision,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    updatedAt: '2026-01-02T00:00:00Z',
  };
}

function makeIssue(number, index) {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/octocat/demo/issues/${number}`,
    author: { login: 'bob' },
    labels: index % 2 ? [{ name: 'bug' }] : [],
    assignees: index % 3 === 0 ? [{ login: 'alice' }] : [],
    milestone: index % 4 === 0 ? { title: 'v1' } : null,
    updatedAt: '2026-01-02T00:00:00Z',
  };
}

function makeRun(number, title) {
  return {
    databaseId: number,
    workflowName: 'CI',
    displayTitle: title,
    status: 'completed',
    conclusion: 'success',
    headBranch: 'main',
    event: 'push',
    createdAt: '2026-01-02T00:00:00Z',
    url: `https://github.com/octocat/demo/actions/runs/${number}`,
  };
}

function makeGithubRunner() {
  const allPrs = Array.from({ length: 25 }, (_, index) => makePr(index + 1, (index + 1) % 5 === 0 ? 'APPROVED' : 'REVIEW_REQUIRED'));
  const allIssues = Array.from({ length: 12 }, (_, index) => makeIssue(index + 1, index));
  const allRuns = Array.from({ length: 30 }, (_, index) => makeRun(index + 1, index % 3 === 0 ? 'MATCH run' : 'other run'));
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/demo.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'auth') {
      return { stdout: 'Logged in', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      const limit = Number(args[args.indexOf('--limit') + 1]);
      const searchIndex = args.indexOf('--search');
      const search = searchIndex >= 0 ? String(args[searchIndex + 1] || '').toLowerCase() : '';
      const list = search ? allPrs.filter((item) => item.title.toLowerCase().includes(search)) : allPrs;
      return { stdout: JSON.stringify(list.slice(0, limit)), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'list') {
      const limit = Number(args[args.indexOf('--limit') + 1]);
      return { stdout: JSON.stringify(allIssues.slice(0, limit)), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'list') {
      const limit = Number(args[args.indexOf('--limit') + 1]);
      return { stdout: JSON.stringify(allRuns.slice(0, limit)), stderr: '' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  return { run, calls };
}

test('listProjectGithubItems paginates PRs, applies search/filter and reports hasMore', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const { run, calls } = makeGithubRunner();
  try {
    const first = await listProjectGithubItems('prs', repo, { env: {}, run, limit: 20, offset: 0 });
    assert.equal(first.items.length, 20);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 20);
    assert.equal(first.scanLimit, 500);

    const second = await listProjectGithubItems('prs', repo, {
      env: {},
      run,
      limit: 20,
      offset: first.nextOffset,
    });
    assert.equal(second.items.length, 5);
    assert.equal(second.items[0].number, 21);
    assert.equal(second.hasMore, false);
    assert.equal(second.nextOffset, 25);

    const filtered = await listProjectGithubItems('prs', repo, {
      env: {},
      run,
      limit: 20,
      offset: 0,
      filter: 'approved',
    });
    assert.equal(filtered.items.length, 4);
    assert.ok(filtered.items.every((item) => item.reviewDecision === 'approved'));
    assert.equal(filtered.hasMore, true);
    assert.equal(filtered.nextOffset, 20);

    const searched = await listProjectGithubItems('prs', repo, {
      env: {},
      run,
      limit: 20,
      offset: 0,
      search: 'PR 25',
    });
    assert.deepEqual(searched.items.map((item) => item.number), [25]);
    assert.equal(searched.hasMore, false);
    const searchCall = [...calls].reverse().find((call) => call.includes('pr') && call.includes('--search'));
    assert.ok(searchCall);
    assert.equal(searchCall[searchCall.indexOf('--search') + 1], 'PR 25');
    assert.equal(searchCall[searchCall.indexOf('--limit') + 1], '21');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listProjectGithubItems applies Issue quick filters and Actions text search', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const { run, calls } = makeGithubRunner();
  try {
    const labeled = await listProjectGithubItems('issues', repo, {
      env: {},
      run,
      limit: 20,
      offset: 0,
      filter: 'labeled',
    });
    assert.ok(labeled.items.length > 0);
    assert.ok(labeled.items.every((item) => item.labels.length > 0));
    assert.equal(labeled.hasMore, false);

    const runsFirst = await listProjectGithubItems('runs', repo, {
      env: {},
      run,
      limit: 5,
      offset: 0,
      search: 'match',
    });
    assert.equal(runsFirst.items.length, 5);
    assert.equal(runsFirst.hasMore, true);
    assert.equal(runsFirst.nextOffset, 5);
    assert.equal(runsFirst.scanned, 30);
    assert.ok(runsFirst.items.every((item) => /match/i.test(item.title)));
    const runSearchCall = [...calls]
      .reverse()
      .find((call) => call[0] === 'gh' && call[1] === 'run' && call.includes('--limit'));
    assert.ok(runSearchCall);
    assert.equal(runSearchCall[runSearchCall.indexOf('--limit') + 1], '500');

    const runsSecond = await listProjectGithubItems('runs', repo, {
      env: {},
      run,
      limit: 5,
      offset: runsFirst.nextOffset,
      search: 'match',
    });
    assert.equal(runsSecond.items.length, 5);
    assert.equal(runsSecond.hasMore, false);
    assert.equal(runsSecond.nextOffset, 10);
    assert.ok(runsSecond.items.every((item) => /match/i.test(item.title)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GET /api/github/list returns offset pages and validates kind', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const prs = Array.from({ length: 25 }, (_, index) => makePr(index + 1, 'APPROVED'));
  const githubRun = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/demo.git\n', stderr: '' };
    if (command === 'gh' && args[0] === 'auth') return { stdout: 'Logged in', stderr: '' };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      const limit = Number(args[args.indexOf('--limit') + 1]);
      return { stdout: JSON.stringify(prs.slice(0, limit)), stderr: '' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      token: 'pagination-test-token',
      initialPane: false,
      processScan: false,
      env: { ...process.env, AGENTSPLIT_HOME: path.join(root, 'home') },
      githubRun,
    });
    const headers = { Authorization: 'Bearer pagination-test-token' };
    const firstRes = await fetch(
      `${handle.baseUrl}/api/github/list?path=${encodeURIComponent(repo)}&kind=prs&limit=20&offset=0&filter=approved`,
      { headers },
    );
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.equal(first.items.length, 20);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 20);

    const secondRes = await fetch(
      `${handle.baseUrl}/api/github/list?path=${encodeURIComponent(repo)}&kind=prs&limit=20&offset=${first.nextOffset}&filter=approved`,
      { headers },
    );
    assert.equal(secondRes.status, 200);
    const second = await secondRes.json();
    assert.equal(second.items.length, 5);
    assert.equal(second.hasMore, false);
    assert.equal(second.nextOffset, 25);

    const invalidRes = await fetch(
      `${handle.baseUrl}/api/github/list?path=${encodeURIComponent(repo)}&kind=commits`,
      { headers },
    );
    assert.equal(invalidRes.status, 400);
    assert.equal((await invalidRes.json()).code, 'INVALID_LIST_KIND');
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listProjectGithubItems rejects invalid kinds and control characters in search', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const { run } = makeGithubRunner();
  try {
    await assert.rejects(
      listProjectGithubItems('commits', repo, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_LIST_KIND',
    );
    await assert.rejects(
      listProjectGithubItems('prs', repo, { env: {}, run, search: 'bad\nsearch' }),
      (err) => err.status === 400 && err.code === 'INVALID_SEARCH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listCommits supports offset pagination and literal case-insensitive search', async () => {
  const root = makeTempDir();
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alice',
      GIT_AUTHOR_EMAIL: 'alice@example.com',
      GIT_COMMITTER_NAME: 'Alice',
      GIT_COMMITTER_EMAIL: 'alice@example.com',
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env });
    git('init', '-q');
    for (let index = 1; index <= 12; index += 1) {
      fs.writeFileSync(path.join(repo, 'note.txt'), String(index));
      git('add', 'note.txt');
      git('commit', '-q', '-m', index % 4 === 0 ? `Special commit ${index}` : `Commit ${index}`);
    }
    const first = await listCommits(repo, { limit: 5, offset: 0, env: {} });
    assert.equal(first.commits.length, 5);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 5);
    assert.equal(first.limit, 5);

    const second = await listCommits(repo, { limit: 5, offset: first.nextOffset, env: {} });
    assert.equal(second.commits.length, 5);
    assert.equal(second.hasMore, true);
    assert.equal(second.nextOffset, 10);
    assert.ok(second.commits[0].subject !== first.commits[0].subject);

    const searched = await listCommits(repo, { limit: 10, search: 'special', env: {} });
    assert.equal(searched.commits.length, 3);
    assert.ok(searched.commits.every((item) => /special/i.test(item.subject)));
    assert.equal(searched.hasMore, false);
    assert.equal(searched.filters.search, 'special');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
