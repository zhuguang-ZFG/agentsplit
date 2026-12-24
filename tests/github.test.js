import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseGithubRepo,
  listGithubRepos,
  cloneGithubRepo,
  describeProjectGithub,
  normalizeGithubRunStatus,
  getPullRequestDetails,
  getIssueDetails,
  getWorkflowRunDetails,
  listGithubNotifications,
  createPullRequest,
  submitPullRequestReview,
  mergePullRequest,
  checkoutPullRequest,
  createIssue,
  addIssueComment,
  setIssueState,
  markGithubNotificationsRead,
  rerunWorkflowRun,
  setPullRequestDraft,
  setPullRequestState,
  editPullRequest,
  addPullRequestLineComment,
  editIssue,
} from '../src/github.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-github-'));
}

function commandError(message, extra = {}) {
  const err = new Error(message);
  Object.assign(err, extra);
  return err;
}

test('parseGithubRepo normalizes GitHub URLs, SSH references and owner/repo shorthand', () => {
  const expected = {
    owner: 'octocat',
    name: 'Hello-World',
    fullName: 'octocat/Hello-World',
    url: 'https://github.com/octocat/Hello-World',
    cloneUrl: 'https://github.com/octocat/Hello-World.git',
  };
  for (const input of [
    'octocat/Hello-World',
    'octocat/Hello-World.git',
    'github.com/octocat/Hello-World',
    'https://github.com/octocat/Hello-World',
    'https://github.com/octocat/Hello-World/',
    'https://github.com/octocat/Hello-World.git',
    'https://github.com/octocat/Hello-World?tab=readme',
    'https://github.com/octocat/Hello-World#readme',
    'git@github.com:octocat/Hello-World.git',
    'ssh://git@github.com/octocat/Hello-World.git',
  ]) {
    assert.deepEqual(parseGithubRepo(input), expected, input);
  }
});

test('parseGithubRepo rejects invalid or non-GitHub references', () => {
  for (const input of [
    '',
    'octocat',
    'octocat/Hello-World/extra',
    'https://gitlab.com/octocat/Hello-World',
    'https://github.com/octocat',
    'https://github.com/octocat/Hello-World/tree/main',
    'git@gitlab.com:octocat/Hello-World.git',
    'octocat/..',
    '../repo',
    'octocat/re po',
    '-bad/repo',
    'owner/.git',
    'https://github.com/-bad/repo',
  ]) {
    assert.throws(
      () => parseGithubRepo(input),
      (err) => err.status === 400 && err.code === 'INVALID_REPO',
      input,
    );
  }
});

test('listGithubRepos reports unavailable state when gh is missing or logged out', async () => {
  const missing = await listGithubRepos({
    env: {},
    run: async () => {
      throw commandError('spawn gh ENOENT', { code: 'ENOENT' });
    },
  });
  assert.equal(missing.available, false);
  assert.equal(missing.authenticated, false);
  assert.deepEqual(missing.repos, []);
  assert.match(missing.reason, /gh/);

  const loggedOut = await listGithubRepos({
    env: {},
    run: async () => {
      throw commandError('not logged in', { stderr: 'You are not logged into any GitHub hosts.' });
    },
  });
  assert.equal(loggedOut.available, true);
  assert.equal(loggedOut.authenticated, false);
  assert.deepEqual(loggedOut.repos, []);
  assert.match(loggedOut.reason, /gh auth login/);
});

test('listGithubRepos maps gh repo list output and sorts by update time', async () => {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'auth') return { stdout: 'Logged in', stderr: '' };
    assert.equal(command, 'gh');
    assert.deepEqual(args.slice(0, 3), ['repo', 'list', '--limit']);
    assert.match(args.join(' '), /nameWithOwner,description,isPrivate,updatedAt,primaryLanguage,url/);
    return {
      stdout: JSON.stringify([
        {
          nameWithOwner: 'octocat/old',
          description: 'old one',
          isPrivate: false,
          updatedAt: '2025-01-01T00:00:00Z',
          primaryLanguage: { name: 'JavaScript' },
          url: 'https://github.com/octocat/old',
        },
        {
          nameWithOwner: 'octocat/private-repo',
          description: null,
          isPrivate: true,
          updatedAt: '2026-05-01T00:00:00Z',
          primaryLanguage: null,
          url: '',
        },
      ]),
      stderr: '',
    };
  };
  const result = await listGithubRepos({ env: {}, run });
  assert.equal(result.available, true);
  assert.equal(result.authenticated, true);
  assert.deepEqual(
    result.repos.map((repo) => repo.fullName),
    ['octocat/private-repo', 'octocat/old'],
  );
  assert.equal(result.repos[0].private, true);
  assert.equal(result.repos[0].url, 'https://github.com/octocat/private-repo');
  assert.equal(result.repos[0].description, '');
  assert.equal(result.repos[1].language, 'JavaScript');
  assert.ok(calls.some((call) => call[1] === 'repo' && call[2] === 'list'));
});

test('listGithubRepos surfaces gh repo list failures as error', async () => {
  const run = async (command, args) => {
    if (args[0] === 'auth') return { stdout: '', stderr: '' };
    throw commandError('network down', { stderr: 'HTTP 502: Bad Gateway' });
  };
  const result = await listGithubRepos({ env: {}, run });
  assert.equal(result.available, true);
  assert.equal(result.authenticated, true);
  assert.deepEqual(result.repos, []);
  assert.match(result.error, /HTTP 502/);
});

test('cloneGithubRepo prefers gh repo clone when authenticated and stages into the target path', async () => {
  const root = makeTempDir();
  const parent = path.join(root, 'projects');
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'auth') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'repo' && args[1] === 'clone') {
      assert.equal(command, 'gh');
      assert.equal(args[2], 'octocat/hello');
      const dest = args[3];
      assert.match(path.basename(dest), /^\.hello\.agentsplit-clone-/);
      fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dest, 'README.md'), 'hello');
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await cloneGithubRepo(
      { repo: 'https://github.com/octocat/hello', dir: parent },
      { env: {}, run, home: root },
    );
    assert.equal(result.method, 'gh');
    assert.equal(result.path, path.join(parent, 'hello'));
    assert.equal(result.repo.fullName, 'octocat/hello');
    assert.equal(fs.readFileSync(path.join(result.path, 'README.md'), 'utf8'), 'hello');
    assert.deepEqual(
      fs.readdirSync(parent).filter((name) => name.includes('.agentsplit-clone-')),
      [],
    );
    assert.ok(calls.some((call) => call[0] === 'gh' && call[1] === 'repo' && call[2] === 'clone'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloneGithubRepo falls back to git clone when gh is missing and defaults to ~/projects', async () => {
  const root = makeTempDir();
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'auth') {
      throw commandError('spawn gh ENOENT', { code: 'ENOENT' });
    }
    assert.equal(command, 'git');
    assert.equal(args[0], 'clone');
    const dest = args[args.length - 1];
    fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
    return { stdout: '', stderr: '' };
  };
  try {
    const result = await cloneGithubRepo({ repo: 'octocat/hello' }, { env: {}, run, home: root });
    assert.equal(result.method, 'git');
    assert.equal(result.path, path.join(root, 'projects', 'hello'));
    assert.ok(fs.existsSync(path.join(result.path, '.git')));
    const gitCall = calls.find((call) => call[0] === 'git');
    assert.equal(gitCall[1], 'clone');
    assert.equal(gitCall[2], '--');
    assert.equal(gitCall[3], 'https://github.com/octocat/hello.git');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloneGithubRepo rejects existing targets without running the clone command', async () => {
  const root = makeTempDir();
  const parent = path.join(root, 'projects');
  const target = path.join(parent, 'hello');
  fs.mkdirSync(target, { recursive: true });
  let ran = false;
  try {
    await assert.rejects(
      cloneGithubRepo(
        { repo: 'octocat/hello', dir: parent },
        {
          env: {},
          run: async () => {
            ran = true;
            return { stdout: '', stderr: '' };
          },
          home: root,
        },
      ),
      (err) => err.status === 409 && err.code === 'TARGET_EXISTS' && err.details?.existingPath === target,
    );
    assert.equal(ran, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloneGithubRepo cleans up the staging directory and reports clone failures', async () => {
  const root = makeTempDir();
  const parent = path.join(root, 'projects');
  const run = async (command, args) => {
    if (args[0] === 'auth') return { stdout: '', stderr: '' };
    const dest = args[args.length - 1];
    fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
    throw commandError('clone failed', {
      stderr: "fatal: repository 'https://github.com/octocat/missing.git/' not found",
    });
  };
  try {
    await assert.rejects(
      cloneGithubRepo({ repo: 'octocat/missing', dir: parent }, { env: {}, run, home: root }),
      (err) => err.status === 502 && err.code === 'CLONE_FAILED' && /not found/.test(err.message),
    );
    assert.deepEqual(fs.readdirSync(parent), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub reports non-git directories and rejects missing paths', async () => {
  const root = makeTempDir();
  try {
    const result = await describeProjectGithub(root, {
      env: {},
      run: async () => {
        throw new Error('should not run git or gh for non-git directories');
      },
    });
    assert.equal(result.isGit, false);
    assert.equal(result.github, false);
    assert.equal(result.reason, '当前工程不是 Git 仓库');
    await assert.rejects(
      describeProjectGithub(path.join(root, 'missing'), { env: {} }),
      (err) => err.status === 400 && err.code === 'INVALID_DIR',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub summarizes git status, commit, repo info, PRs and Actions runs', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'hello');
  const subDir = path.join(repoDir, 'src');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ command, args, cwd: opts.cwd });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'git@github.com:octocat/Hello-World.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## main...origin/main [ahead 2, behind 1]\n M README.md\n?? new.txt\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      return { stdout: 'abc1234\u0000Fix bug\u0000Octo Cat\u00002026-01-02T03:04:05Z\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'auth') {
      return { stdout: 'Logged in', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'repo' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          nameWithOwner: 'octocat/Hello-World',
          description: 'demo repo',
          url: 'https://github.com/octocat/Hello-World',
          isPrivate: false,
          isArchived: false,
          defaultBranchRef: { name: 'main' },
          pushedAt: '2026-01-02T00:00:00Z',
          viewerPermission: 'WRITE',
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            number: 7,
            title: 'Fix tests',
            url: 'https://github.com/octocat/Hello-World/pull/7',
            isDraft: true,
            author: { login: 'alice' },
            headRefName: 'fix-tests',
            labels: [{ name: 'bug' }, { name: 'ui' }],
            reviewDecision: 'APPROVED',
            additions: 10,
            deletions: 2,
            changedFiles: 2,
            mergeable: 'MERGEABLE',
            updatedAt: '2026-01-02T01:00:00Z',
          },
        ]),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            number: 12,
            title: 'Add docs',
            url: 'https://github.com/octocat/Hello-World/issues/12',
            author: { login: 'bob' },
            labels: [{ name: 'documentation' }, { name: 'good first issue' }],
            assignees: [{ login: 'carol' }, { login: 'dave' }],
            milestone: { title: 'v1.0' },
            updatedAt: '2026-01-02T02:00:00Z',
          },
        ]),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            databaseId: 99,
            workflowName: 'CI',
            displayTitle: 'Fix bug',
            status: 'completed',
            conclusion: 'success',
            headBranch: 'main',
            event: 'push',
            createdAt: '2026-01-02T03:00:00Z',
            url: 'https://github.com/octocat/Hello-World/actions/runs/99',
          },
        ]),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(subDir, { env: {}, run, limit: 20, state: 'closed', runStatus: 'failure' });
    assert.equal(result.isGit, true);
    assert.equal(result.github, true);
    assert.equal(result.gitRoot, repoDir);
    assert.equal(result.remoteUrl, 'git@github.com:octocat/Hello-World.git');
    assert.equal(result.repo.fullName, 'octocat/Hello-World');
    assert.equal(result.repo.description, 'demo repo');
    assert.equal(result.repo.private, false);
    assert.equal(result.repo.archived, false);
    assert.equal(result.repo.defaultBranch, 'main');
    assert.equal(result.repo.pushedAt, '2026-01-02T00:00:00Z');
    assert.equal(result.repo.viewerPermission, 'WRITE');
    assert.deepEqual(result.branch, { name: 'main', ahead: 2, behind: 1, dirty: true, changedFiles: 2 });
    assert.deepEqual(result.latestCommit, {
      shortHash: 'abc1234',
      subject: 'Fix bug',
      author: 'Octo Cat',
      date: '2026-01-02T03:04:05Z',
    });
    assert.equal(result.authenticated, true);
    assert.equal(result.authReason, null);
    assert.deepEqual(result.prs, [
      {
        number: 7,
        title: 'Fix tests',
        url: 'https://github.com/octocat/Hello-World/pull/7',
        draft: true,
        author: 'alice',
        headBranch: 'fix-tests',
        labels: ['bug', 'ui'],
        reviewDecision: 'approved',
        additions: 10,
        deletions: 2,
        changedFiles: 2,
        mergeable: 'mergeable',
        updatedAt: '2026-01-02T01:00:00Z',
      },
    ]);
    assert.deepEqual(result.issues, [
      {
        number: 12,
        title: 'Add docs',
        url: 'https://github.com/octocat/Hello-World/issues/12',
        author: 'bob',
        labels: ['documentation', 'good first issue'],
        assignees: ['carol', 'dave'],
        milestone: 'v1.0',
        updatedAt: '2026-01-02T02:00:00Z',
      },
    ]);
    assert.deepEqual(result.runs, [
      {
        id: 99,
        workflow: 'CI',
        title: 'Fix bug',
        status: 'completed',
        conclusion: 'success',
        branch: 'main',
        event: 'push',
        createdAt: '2026-01-02T03:00:00Z',
        url: 'https://github.com/octocat/Hello-World/actions/runs/99',
      },
    ]);
    assert.equal(result.error, null);
    const gitCalls = calls.filter((call) => call.command === 'git');
    assert.ok(gitCalls.length >= 3);
    assert.ok(gitCalls.every((call) => call.cwd === repoDir));
    const ghCalls = calls.filter((call) => call.command === 'gh' && call.args[0] !== 'auth');
    assert.ok(ghCalls.length >= 3);
    assert.ok(ghCalls.every((call) => call.cwd === repoDir));
    assert.ok(
      ghCalls.some((call) => call.args.includes('-R') && call.args.includes('octocat/Hello-World')),
    );
    assert.ok(
      ghCalls.filter((call) => ['pr', 'issue'].includes(call.args[0])).every((call) => {
        const limitIndex = call.args.indexOf('--limit');
        const stateIndex = call.args.indexOf('--state');
        return limitIndex >= 0 && call.args[limitIndex + 1] === '20' && stateIndex >= 0 && call.args[stateIndex + 1] === 'closed';
      }),
    );
    const prListCall = ghCalls.find((call) => call.args[0] === 'pr' && call.args[1] === 'list');
    const issueListCall = ghCalls.find((call) => call.args[0] === 'issue' && call.args[1] === 'list');
    assert.match(prListCall.args[prListCall.args.indexOf('--json') + 1], /reviewDecision,additions,deletions,changedFiles,mergeable/);
    assert.match(issueListCall.args[issueListCall.args.indexOf('--json') + 1], /labels,assignees,milestone/);
    assert.deepEqual(normalizeGithubRunStatus('failure'), 'failure');
    assert.deepEqual(normalizeGithubRunStatus('success'), 'success');
    assert.deepEqual(normalizeGithubRunStatus('invalid'), 'all');
    const runListCall = ghCalls.find((call) => call.args[0] === 'run' && call.args[1] === 'list');
    const runStatusIndex = runListCall.args.indexOf('--status');
    assert.ok(runStatusIndex >= 0 && runListCall.args[runStatusIndex + 1] === 'failure');
    assert.equal(runListCall.args[runListCall.args.indexOf('--limit') + 1], '20');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub reports non-GitHub remotes without calling gh', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  let ghCalled = false;
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://gitlab.com/team/proj.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## main\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      throw commandError('no commits', { stderr: 'fatal: does not have any commits yet' });
    }
    if (command === 'gh') {
      ghCalled = true;
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.isGit, true);
    assert.equal(result.github, false);
    assert.equal(result.remoteUrl, 'https://gitlab.com/team/proj.git');
    assert.match(result.reason, /github\.com/);
    assert.equal(result.latestCommit, null);
    assert.deepEqual(result.branch, { name: 'main', ahead: 0, behind: 0, dirty: false, changedFiles: 0 });
    assert.equal(ghCalled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub handles missing origin and detached HEAD', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      throw commandError('no origin', { stderr: "error: No such remote 'origin'" });
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## HEAD (no branch)\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      return { stdout: 'deadbee\u0000Detached\u0000Alice\u00002026-03-01T00:00:00Z\n', stderr: '' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.isGit, true);
    assert.equal(result.github, false);
    assert.equal(result.remoteUrl, '');
    assert.equal(result.reason, 'Git 仓库没有 origin 远程地址');
    assert.deepEqual(result.branch, { name: '', ahead: 0, behind: 0, dirty: false, changedFiles: 0 });
    assert.equal(result.latestCommit.shortHash, 'deadbee');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub keeps local info when gh is unavailable and redacts remote credentials', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://x-access-token:secret-token@github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## No commits yet on main\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      throw commandError('no commits', { stderr: 'fatal: does not have any commits yet' });
    }
    if (command === 'gh' && args[0] === 'auth') {
      throw commandError('spawn gh ENOENT', { code: 'ENOENT' });
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.isGit, true);
    assert.equal(result.github, true);
    assert.equal(result.remoteUrl, 'https://github.com/octocat/hello.git');
    assert.equal(result.repo.fullName, 'octocat/hello');
    assert.equal(result.authenticated, false);
    assert.match(result.authReason, /gh/);
    assert.deepEqual(result.branch, { name: 'main', ahead: 0, behind: 0, dirty: false, changedFiles: 0 });
    assert.equal(result.latestCommit, null);
    assert.deepEqual(result.prs, []);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.runs, []);
    assert.equal(JSON.stringify(result).includes('secret-token'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub strips query and fragment secrets from remoteUrl', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git?access_token=query-secret#fragment-secret\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## No commits yet on main\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      throw commandError('no commits', { stderr: 'fatal: does not have any commits yet' });
    }
    if (command === 'gh' && args[0] === 'auth') {
      throw commandError('spawn gh ENOENT', { code: 'ENOENT' });
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.remoteUrl, 'https://github.com/octocat/hello.git');
    assert.equal(JSON.stringify(result).includes('query-secret'), false);
    assert.equal(JSON.stringify(result).includes('fragment-secret'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub strips credentials from malformed remote URLs', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return {
        stdout: 'https://alice:super-secret@example.com:bad/repo.git?token=query-secret#frag-secret\n',
        stderr: '',
      };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## No commits yet on main\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      throw commandError('no commits', { stderr: 'fatal: does not have any commits yet' });
    }
    if (command === 'gh' && args[0] === 'auth') {
      throw commandError('spawn gh ENOENT', { code: 'ENOENT' });
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.remoteUrl, 'https://example.com:bad/repo.git');
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('alice'), false);
    assert.equal(serialized.includes('super-secret'), false);
    assert.equal(serialized.includes('query-secret'), false);
    assert.equal(serialized.includes('frag-secret'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeProjectGithub reports gh failures without discarding local info', async () => {
  const root = makeTempDir();
  const repoDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## feature...origin/feature [behind 3]\n M a.js\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      return { stdout: 'def5678\u0000Second\u0000Bob\u00002026-02-02T00:00:00Z\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'auth') {
      return { stdout: 'ok', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'repo' && args[1] === 'view') {
      throw commandError('boom', { stderr: 'HTTP 500: Internal Server Error' });
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      return { stdout: '[]', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'list') {
      return { stdout: '[]', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'list') {
      throw commandError('net', { stderr: 'dial tcp: timeout' });
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  try {
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.github, true);
    assert.equal(result.authenticated, true);
    assert.deepEqual(result.branch, { name: 'feature', ahead: 0, behind: 3, dirty: true, changedFiles: 1 });
    assert.equal(result.latestCommit.shortHash, 'def5678');
    assert.equal(result.repo.fullName, 'octocat/hello');
    assert.deepEqual(result.prs, []);
    assert.deepEqual(result.issues, []);
    assert.match(result.error, /HTTP 500/);
    assert.match(result.error, /dial tcp/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloneGithubRepo reports missing git command and timeout distinctly', async () => {
  const root = makeTempDir();
  const parent = path.join(root, 'projects');
  try {
    await assert.rejects(
      cloneGithubRepo(
        { repo: 'octocat/hello', dir: parent },
        {
          env: {},
          run: async (command, args) => {
            if (args[0] === 'auth') throw commandError('missing gh', { code: 'ENOENT' });
            throw commandError('missing git', { code: 'ENOENT' });
          },
          home: root,
        },
      ),
      (err) => err.status === 500 && err.code === 'COMMAND_MISSING' && /git/.test(err.message),
    );
    await assert.rejects(
      cloneGithubRepo(
        { repo: 'octocat/hello', dir: parent },
        {
          env: {},
          run: async (command, args) => {
            if (args[0] === 'auth') throw commandError('missing gh', { code: 'ENOENT' });
            throw commandError('killed', { killed: true, signal: 'SIGTERM' });
          },
          home: root,
        },
      ),
      (err) => err.status === 504 && err.code === 'CLONE_TIMEOUT',
    );
    assert.deepEqual(fs.readdirSync(parent), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeGithubRepo() {
  const root = makeTempDir();
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  return { root, repoDir };
}

test('getPullRequestDetails normalizes PR metadata, comments, reviews and diff', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 7,
          title: 'Fix tests',
          body: 'PR body',
          url: 'https://github.com/octocat/hello/pull/7',
          state: 'OPEN',
          isDraft: false,
          author: { login: 'alice' },
          baseRefName: 'main',
          headRefName: 'fix',
          headRefOid: 'abcdef1234567890abcdef1234567890abcdef12',
          additions: 10,
          deletions: 3,
          changedFiles: 2,
          mergeable: 'MERGEABLE',
          reviewDecision: 'REVIEW_REQUIRED',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-02T00:00:00Z',
          comments: [{ author: { login: 'bob' }, body: 'comment', createdAt: '2026-01-03T00:00:00Z' }],
          reviews: [{ author: { login: 'carol' }, state: 'APPROVED', body: 'lgtm', submittedAt: '2026-01-04T00:00:00Z' }],
          files: [{ path: 'a.js', additions: 8, deletions: 1 }],
          commits: [
            {
              oid: 'abcdef1234567890abcdef1234567890abcdef12',
              messageHeadline: 'Add feature',
              authors: [{ login: 'alice', name: 'Alice' }],
              authoredDate: '2026-01-01T12:00:00Z',
            },
          ],
          labels: [{ name: 'bug' }, { name: 'ui' }],
          reviewRequests: [{ login: 'dave' }, { name: 'core', slug: 'core', organization: { login: 'acme' } }],
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') {
      return { stdout: 'diff --git a/a.js b/a.js\n+new line\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1].includes('/pulls/7/comments?')) {
      return {
        stdout: JSON.stringify([
          {
            id: 9,
            user: { login: 'carol' },
            body: 'inline note',
            path: 'a.js',
            line: 9,
            side: 'RIGHT',
            created_at: '2026-01-05T00:00:00Z',
            html_url: 'https://github.com/octocat/hello/pull/7#discussion_r9',
          },
        ]),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'api' && args[1].includes('/labels?')) {
      return { stdout: JSON.stringify([{ name: 'bug' }, { name: 'ui' }]), stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getPullRequestDetails(repoDir, '7', { env: {}, run });
    assert.equal(result.number, 7);
    assert.equal(result.pr.title, 'Fix tests');
    assert.equal(result.pr.author, 'alice');
    assert.equal(result.pr.baseBranch, 'main');
    assert.equal(result.pr.headBranch, 'fix');
    assert.equal(result.pr.comments[0].author, 'bob');
    assert.equal(result.pr.reviews[0].state, 'APPROVED');
    assert.equal(result.pr.files[0].path, 'a.js');
    assert.deepEqual(result.pr.commits, [
      {
        sha: 'abcdef1234567890abcdef1234567890abcdef12',
        shortSha: 'abcdef1',
        title: 'Add feature',
        author: 'alice',
        date: '2026-01-01T12:00:00Z',
        url: 'https://github.com/octocat/hello/commit/abcdef1234567890abcdef1234567890abcdef12',
      },
    ]);
    const prViewCall = calls.find((item) => item.command === 'gh' && item.args[0] === 'pr' && item.args[1] === 'view');
    assert.match(prViewCall.args[prViewCall.args.indexOf('--json') + 1], /(?:^|,)commits(?:,|$)/);
    assert.deepEqual(result.pr.labels, ['bug', 'ui']);
    assert.deepEqual(result.pr.reviewRequests, ['dave', 'acme/core']);
    assert.equal(result.pr.headSha, 'abcdef1234567890abcdef1234567890abcdef12');
    assert.deepEqual(result.repoLabels, ['bug', 'ui']);
    assert.equal(result.inlineComments.length, 1);
    assert.equal(result.inlineComments[0].path, 'a.js');
    assert.equal(result.inlineComments[0].line, 9);
    assert.equal(result.inlineComments[0].author, 'carol');
    assert.match(result.diff, /\+new line/);
    assert.equal(result.truncated, false);
    assert.equal(result.diffError, null);
    const diffCall = calls.find((item) => item.command === 'gh' && item.args[1] === 'diff');
    assert.equal(diffCall.options.env.GH_PROMPT_DISABLED, '1');
    assert.equal(diffCall.options.cwd, repoDir);
    await assert.rejects(
      getPullRequestDetails(repoDir, 'bad', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_PR',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPullRequest validates inputs and invokes gh pr create', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'branch') {
      return { stdout: 'feature/x\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'create') {
      return { stdout: 'https://github.com/octocat/hello/pull/12\n', stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await createPullRequest(
      repoDir,
      { title: 'Add feature', body: 'Details', base: 'main', draft: true },
      { env: { GH_TOKEN: 'x' }, run },
    );
    assert.equal(result.ok, true);
    assert.equal(result.url, 'https://github.com/octocat/hello/pull/12');
    assert.equal(result.branch, 'feature/x');
    const call = calls.find((item) => item.command === 'gh');
    assert.deepEqual(call.args.slice(0, 7), ['pr', 'create', '--title', 'Add feature', '--body', 'Details', '--base']);
    assert.ok(call.args.includes('--draft'));
    assert.equal(call.options.env.GH_PROMPT_DISABLED, '1');
    await assert.rejects(
      createPullRequest(repoDir, { title: '   ' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_TITLE',
    );
    await assert.rejects(
      createPullRequest(repoDir, { title: 'x', base: 'bad..base' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BRANCH',
    );
    const detachedRun = async (command, args) => {
      if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      if (command === 'git' && args[0] === 'branch') return { stdout: '\n', stderr: '' };
      throw new Error('unexpected');
    };
    await assert.rejects(
      createPullRequest(repoDir, { title: 'x' }, { env: {}, run: detachedRun }),
      (err) => err.status === 400 && err.code === 'DETACHED_HEAD',
    );
    const failingRun = async (command, args) => {
      if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      if (command === 'git' && args[0] === 'branch') return { stdout: 'feature/x\n', stderr: '' };
      if (command === 'gh') throw Object.assign(new Error('gh failed'), { stderr: 'not pushed' });
      throw new Error('unexpected');
    };
    await assert.rejects(
      createPullRequest(repoDir, { title: 'x' }, { env: {}, run: failingRun }),
      (err) => err.status === 502 && err.code === 'PR_CREATE_FAILED' && /not pushed/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mergePullRequest and checkoutPullRequest invoke gh pr merge/checkout with validation', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
      return { stdout: 'Merged pull request #9\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'checkout') {
      return { stdout: 'Switched to branch fix\n', stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const merged = await mergePullRequest(repoDir, 9, { method: 'squash', deleteBranch: true }, { env: {}, run });
    assert.equal(merged.ok, true);
    assert.equal(merged.method, 'squash');
    assert.equal(merged.deleteBranch, true);
    const mergeCall = calls.find((call) => call.args[1] === 'merge');
    assert.deepEqual(mergeCall.args, ['pr', 'merge', '9', '--squash', '-R', 'octocat/hello', '--delete-branch']);
    await assert.rejects(
      mergePullRequest(repoDir, 9, { method: 'bogus' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_MERGE_METHOD',
    );
    await assert.rejects(
      mergePullRequest(repoDir, 'bad', {}, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_PR',
    );
    const checked = await checkoutPullRequest(repoDir, 9, { env: {}, run });
    assert.equal(checked.ok, true);
    const checkoutCall = calls.find((call) => call.args[1] === 'checkout');
    assert.deepEqual(checkoutCall.args, ['pr', 'checkout', '9', '-R', 'octocat/hello']);

    const failing = async (command, args) => {
      if (command === 'git') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      throw Object.assign(new Error('gh failed'), { stderr: 'not mergeable' });
    };
    await assert.rejects(
      mergePullRequest(repoDir, 9, {}, { env: {}, run: failing }),
      (err) => err.status === 502 && err.code === 'PR_MERGE_FAILED' && /not mergeable/.test(err.message),
    );
    await assert.rejects(
      checkoutPullRequest(repoDir, 9, { env: {}, run: failing }),
      (err) => err.status === 502 && err.code === 'PR_CHECKOUT_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createIssue, addIssueComment and setIssueState validate and invoke gh issue writes', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'create') {
      return { stdout: 'https://github.com/octocat/hello/issues/21\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && ['comment', 'close', 'reopen'].includes(args[1])) {
      return { stdout: `issue ${args[1]} ok\n`, stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const created = await createIssue(repoDir, { title: 'Found bug', body: 'Details' }, { env: {}, run });
    assert.equal(created.ok, true);
    assert.equal(created.number, 21);
    assert.equal(created.url, 'https://github.com/octocat/hello/issues/21');
    const createCall = calls.find((call) => call.args[1] === 'create');
    assert.deepEqual(createCall.args, ['issue', 'create', '-R', 'octocat/hello', '--title', 'Found bug', '--body', 'Details']);

    const commented = await addIssueComment(repoDir, 21, 'Thanks', { env: {}, run });
    assert.equal(commented.ok, true);
    assert.deepEqual(
      calls.find((call) => call.args[1] === 'comment').args,
      ['issue', 'comment', '21', '-R', 'octocat/hello', '--body', 'Thanks'],
    );
    const closed = await setIssueState(repoDir, 21, { state: 'close', comment: 'done' }, { env: {}, run });
    assert.equal(closed.state, 'closed');
    assert.deepEqual(
      calls.find((call) => call.args[1] === 'close').args,
      ['issue', 'close', '21', '-R', 'octocat/hello', '--comment', 'done'],
    );
    const reopened = await setIssueState(repoDir, 21, { state: 'reopen' }, { env: {}, run });
    assert.equal(reopened.state, 'open');
    assert.deepEqual(
      calls.find((call) => call.args[1] === 'reopen').args,
      ['issue', 'reopen', '21', '-R', 'octocat/hello'],
    );

    await assert.rejects(
      createIssue(repoDir, { title: '', body: 'x' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_TITLE',
    );
    await assert.rejects(
      addIssueComment(repoDir, 21, '  ', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BODY',
    );
    await assert.rejects(
      setIssueState(repoDir, 21, { state: 'bogus' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_STATE',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('submitPullRequestReview validates action/body and invokes gh pr review', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'review') {
      return { stdout: 'Reviewed pull request #7\n', stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await submitPullRequestReview(
      repoDir,
      7,
      { action: 'request-changes', body: 'Please add tests' },
      { env: {}, run },
    );
    assert.equal(result.ok, true);
    assert.equal(result.action, 'request-changes');
    const call = calls.find((item) => item.command === 'gh');
    assert.deepEqual(call.args, ['pr', 'review', '7', '--request-changes', '--body', 'Please add tests']);
    await assert.rejects(
      submitPullRequestReview(repoDir, 7, { action: 'bogus', body: 'x' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_ACTION',
    );
    await assert.rejects(
      submitPullRequestReview(repoDir, 7, { action: 'comment', body: '  ' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BODY',
    );
    await assert.rejects(
      submitPullRequestReview(repoDir, 0, { action: 'approve' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_PR',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getIssueDetails normalizes Issue body, labels and comments', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 15374,
          title: 'Bug report',
          state: 'OPEN',
          stateReason: null,
          author: { login: 'alice', name: 'Alice' },
          labels: [{ name: 'bug' }, 'help wanted'],
          assignees: [{ login: 'alice', name: 'Alice' }, { login: 'bob' }],
          body: 'Issue body',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-02T00:00:00Z',
          url: 'https://github.com/octocat/hello/issues/15374',
          comments: [{ author: { login: 'bob' }, body: 'Same here', createdAt: '2026-01-03T00:00:00Z' }],
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === 'repos/octocat/hello/labels?per_page=100&page=1') {
      return { stdout: JSON.stringify([{ name: 'bug' }, { name: 'ui' }, { name: 'help wanted' }]), stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getIssueDetails(repoDir, '15374', { env: {}, run });
    assert.equal(result.number, 15374);
    assert.equal(result.issue.title, 'Bug report');
    assert.equal(result.issue.author, 'alice');
    assert.equal(result.issue.authorName, 'Alice');
    assert.deepEqual(result.issue.labels, ['bug', 'help wanted']);
    assert.deepEqual(result.issue.assignees, ['alice', 'bob']);
    assert.deepEqual(result.repoLabels, ['bug', 'ui', 'help wanted']);
    assert.equal(result.issue.comments[0].author, 'bob');
    const call = calls.find((item) => item.command === 'gh' && item.args[0] === 'issue');
    assert.deepEqual(call.args.slice(0, 5), ['issue', 'view', '15374', '-R', 'octocat/hello']);
    assert.match(call.args[call.args.indexOf('--json') + 1], /(?:^|,)assignees(?:,|$)/);
    assert.equal(call.options.env.GH_PROMPT_DISABLED, '1');
    await assert.rejects(
      getIssueDetails(repoDir, 'bad', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_ISSUE',
    );
    const failingRun = async (command, args) => {
      if (command === 'git') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      throw Object.assign(new Error('gh failed'), { stderr: 'not found' });
    };
    await assert.rejects(
      getIssueDetails(repoDir, 5, { env: {}, run: failingRun }),
      (err) => err.status === 502 && err.code === 'ISSUE_VIEW_FAILED' && /not found/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setPullRequestState closes or reopens a PR and validates inputs', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && ['close', 'reopen'].includes(args[1])) {
      return { stdout: `${args[1]} done\n`, stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const closed = await setPullRequestState(repoDir, 7, { state: 'close', deleteBranch: true }, { env: {}, run });
    assert.equal(closed.ok, true);
    assert.equal(closed.state, 'closed');
    assert.equal(closed.deleteBranch, true);
    assert.deepEqual(
      calls.find((item) => item.command === 'gh' && item.args[1] === 'close').args,
      ['pr', 'close', '7', '-R', 'octocat/hello', '--delete-branch'],
    );

    const reopened = await setPullRequestState(repoDir, 7, { state: 'reopen' }, { env: {}, run });
    assert.equal(reopened.state, 'open');
    assert.equal(reopened.deleteBranch, false);
    assert.deepEqual(
      calls.find((item) => item.command === 'gh' && item.args[1] === 'reopen').args,
      ['pr', 'reopen', '7', '-R', 'octocat/hello'],
    );

    await assert.rejects(
      setPullRequestState(repoDir, 7, { state: 'merge' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_STATE',
    );
    await assert.rejects(
      setPullRequestState(repoDir, 'bad', { state: 'close' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_PR',
    );
    await assert.rejects(
      setPullRequestState(repoDir, 7, { state: 'reopen', deleteBranch: true }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_DELETE_BRANCH',
    );

    const failingRun = async (command, args) => {
      if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      throw Object.assign(new Error('gh failed'), { stderr: 'permission denied' });
    };
    await assert.rejects(
      setPullRequestState(repoDir, 7, { state: 'close' }, { env: {}, run: failingRun }),
      (err) => err.status === 502 && err.code === 'PR_STATE_FAILED' && /permission denied/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('editIssue validates fields and invokes gh issue edit', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'edit') {
      return { stdout: 'https://github.com/octocat/hello/issues/5\n', stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await editIssue(
      repoDir,
      5,
      {
        title: 'Updated title',
        body: 'Updated body',
        addLabels: 'bug, ui',
        removeLabels: ['old'],
        addAssignees: 'alice, @me',
        removeAssignees: ['bob'],
      },
      { env: {}, run },
    );
    assert.equal(result.ok, true);
    assert.equal(result.number, 5);
    assert.deepEqual(result.operations, {
      title: 'Updated title',
      body: 'Updated body',
      addLabels: ['bug', 'ui'],
      removeLabels: ['old'],
      addAssignees: ['alice', '@me'],
      removeAssignees: ['bob'],
    });
    const editCall = calls.find((item) => item.command === 'gh' && item.args[0] === 'issue' && item.args[1] === 'edit');
    const args = editCall.args;
    assert.deepEqual(args.slice(0, 5), ['issue', 'edit', '5', '-R', 'octocat/hello']);
    const pair = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(pair('--title'), 'Updated title');
    assert.equal(pair('--body'), 'Updated body');
    assert.equal(pair('--add-label'), 'bug');
    assert.equal(args.filter((arg) => arg === '--add-label').length, 2);
    assert.equal(pair('--remove-label'), 'old');
    assert.equal(pair('--add-assignee'), 'alice');
    assert.ok(args.includes('@me'));
    assert.equal(pair('--remove-assignee'), 'bob');

    const cleared = await editIssue(repoDir, 5, { body: '' }, { env: {}, run });
    assert.equal(cleared.operations.body, '');
    assert.equal(cleared.operations.title, null);
    const clearCall = calls.filter((item) => item.command === 'gh' && item.args[0] === 'issue' && item.args[1] === 'edit').at(-1);
    assert.equal(clearCall.args[clearCall.args.indexOf('--body') + 1], '');

    await assert.rejects(
      editIssue(repoDir, 5, {}, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_EDIT',
    );
    await assert.rejects(
      editIssue(repoDir, 5, { title: '   ' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_TITLE',
    );
    await assert.rejects(
      editIssue(repoDir, 5, { addAssignees: 'bad login' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_ASSIGNEE',
    );
    await assert.rejects(
      editIssue(repoDir, 5, { addLabels: Array.from({ length: 21 }, (_, index) => `label${index}`) }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_LABEL',
    );
    await assert.rejects(
      editIssue(repoDir, 'bad', { title: 'x' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_ISSUE',
    );

    const failingRun = async (command, args) => {
      if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      throw Object.assign(new Error('gh failed'), { stderr: 'not found' });
    };
    await assert.rejects(
      editIssue(repoDir, 5, { title: 'x' }, { env: {}, run: failingRun }),
      (err) => err.status === 502 && err.code === 'ISSUE_EDIT_FAILED' && /not found/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listGithubNotifications normalizes unread notifications and maps HTML links', async () => {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'api' && args[1].startsWith('notifications?')) {
      return {
        stdout: JSON.stringify([
          {
            id: '1',
            unread: true,
            reason: 'review_requested',
            updated_at: '2026-01-01T00:00:00Z',
            subject: {
              title: 'Fix bug',
              type: 'PullRequest',
              url: 'https://api.github.com/repos/acme/app/pulls/42',
            },
            repository: { full_name: 'acme/app', html_url: 'https://github.com/acme/app' },
          },
          {
            id: '2',
            unread: false,
            reason: 'mention',
            updated_at: '2026-01-02T00:00:00Z',
            subject: {
              title: 'Question',
              type: 'Issue',
              url: 'https://api.github.com/repos/acme/app/issues/7',
            },
            repository: { full_name: 'acme/app' },
          },
          {
            id: '3',
            unread: true,
            reason: 'subscribed',
            subject: { title: 'Commit', type: 'Commit', url: 'https://api.github.com/repos/acme/app/commits/abc123' },
            repository: { full_name: 'acme/app' },
          },
        ]),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const result = await listGithubNotifications({ env: {}, run, limit: 10 });
  assert.equal(result.authenticated, true);
  assert.equal(result.unreadCount, 2);
  assert.equal(result.notifications.length, 3);
  assert.equal(result.notifications[0].url, 'https://github.com/acme/app/pull/42');
  assert.equal(result.notifications[1].url, 'https://github.com/acme/app/issues/7');
  assert.equal(result.notifications[2].url, 'https://github.com/acme/app/commit/abc123');
  const apiCall = calls.find((item) => item.command === 'gh' && item.args[0] === 'api');
  assert.equal(apiCall.args[1], 'notifications?all=false&per_page=10');
  assert.equal(apiCall.options.env.GH_PROMPT_DISABLED, '1');

  const unauthRun = async (command, args) => {
    if (args[0] === 'auth') throw Object.assign(new Error('not logged in'), { stderr: 'not logged in' });
    throw new Error('unexpected');
  };
  const unauth = await listGithubNotifications({ env: {}, run: unauthRun });
  assert.equal(unauth.authenticated, false);
  assert.equal(unauth.unreadCount, 0);
  assert.match(unauth.reason, /未登录/);

  const failingRun = async (command, args) => {
    if (args[0] === 'auth') return { stdout: 'ok', stderr: '' };
    throw Object.assign(new Error('api failed'), { stderr: 'HTTP 403 forbidden' });
  };
  const failed = await listGithubNotifications({ env: {}, run: failingRun });
  assert.equal(failed.authenticated, true);
  assert.match(failed.error, /HTTP 403 forbidden/);
});

test('getWorkflowRunDetails reads jobs, failed steps and --log-failed output', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
      return { stdout: 'test\tRun tests\tFAILED assertion\n'.repeat(20), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          databaseId: 5001,
          name: 'CI',
          workflowName: 'CI',
          displayTitle: 'Fix build',
          status: 'completed',
          conclusion: 'failure',
          headBranch: 'main',
          headSha: 'abcdef1234567890',
          event: 'push',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:10:00Z',
          url: 'https://github.com/octocat/hello/actions/runs/5001',
          jobs: [
            {
              databaseId: 9,
              name: 'test',
              status: 'completed',
              conclusion: 'failure',
              steps: [
                { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                { number: 2, name: 'Run tests', status: 'completed', conclusion: 'failure' },
              ],
            },
          ],
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getWorkflowRunDetails(repoDir, '5001', { env: {}, run, maxLogBytes: 120 });
    assert.equal(result.run.id, 5001);
    assert.equal(result.run.workflow, 'CI');
    assert.equal(result.run.conclusion, 'failure');
    assert.equal(result.run.jobs[0].name, 'test');
    assert.equal(result.run.jobs[0].steps[1].conclusion, 'failure');
    assert.equal(result.logTruncated, true);
    assert.equal(result.logAvailable, true);
    assert.match(result.failedLog, /FAILED assertion/);
    assert.ok(result.failedLog.length <= 120);
    assert.equal(result.logError, null);
    const logCall = calls.find((item) => item.args?.includes('--log-failed'));
    assert.deepEqual(logCall.args.slice(0, 5), ['run', 'view', '5001', '-R', 'octocat/hello']);

    const successCalls = [];
    const successRun = async (command, args, options) => {
      successCalls.push({ command, args, options });
      if (command === 'git') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      if (command === 'gh' && args.includes('--log-failed')) throw new Error('should not request failed logs');
      if (command === 'gh') {
        return {
          stdout: JSON.stringify({ databaseId: 5002, workflowName: 'CI', status: 'completed', conclusion: 'success', jobs: [] }),
          stderr: '',
        };
      }
      throw new Error('unexpected');
    };
    const success = await getWorkflowRunDetails(repoDir, '5002', { env: {}, run: successRun });
    assert.equal(success.run.conclusion, 'success');
    assert.equal(success.logAvailable, false);
    assert.equal(successCalls.some((item) => item.args?.includes('--log-failed')), false);

    const logFailureRun = async (command, args) => {
      if (command === 'git') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      if (args.includes('--log-failed')) throw Object.assign(new Error('failed'), { stderr: 'no logs' });
      return {
        stdout: JSON.stringify({ databaseId: 5003, workflowName: 'CI', status: 'completed', conclusion: 'timed_out', jobs: [] }),
        stderr: '',
      };
    };
    const logFailure = await getWorkflowRunDetails(repoDir, '5003', { env: {}, run: logFailureRun });
    assert.equal(logFailure.logAvailable, false);
    assert.match(logFailure.logError, /no logs/);
    await assert.rejects(
      getWorkflowRunDetails(repoDir, 'abc', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_RUN',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('markGithubNotificationsRead marks all or one thread as read', async () => {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'api' && args[1] === '--method' && args[2] === 'PUT') return { stdout: '', stderr: '' };
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const all = await markGithubNotificationsRead({}, { env: {}, run });
  assert.deepEqual(all, { ok: true, all: true, id: null, output: '' });
  assert.ok(calls.some((call) => call.args.join(' ') === 'api --method PUT notifications'));
  const one = await markGithubNotificationsRead({ id: '12345' }, { env: {}, run });
  assert.equal(one.all, false);
  assert.equal(one.id, '12345');
  assert.ok(calls.some((call) => call.args.join(' ') === 'api --method PUT notifications/threads/12345'));
  await assert.rejects(
    markGithubNotificationsRead({ id: '../bad' }, { env: {}, run }),
    (err) => err.status === 400 && err.code === 'INVALID_NOTIFICATION',
  );
  const unauthRun = async (command, args) => {
    if (args[0] === 'auth') throw Object.assign(new Error('not logged in'), { stderr: 'not logged in' });
    throw new Error('unexpected');
  };
  await assert.rejects(
    markGithubNotificationsRead({}, { env: {}, run: unauthRun }),
    (err) => err.status === 400 && err.code === 'GH_AUTH_REQUIRED',
  );
});

test('rerunWorkflowRun validates run id and forwards --failed', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    if (command === 'gh' && args[0] === 'run' && args[1] === 'rerun') return { stdout: 'rerun requested\n', stderr: '' };
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const all = await rerunWorkflowRun(repoDir, '5001', {}, { env: {}, run });
    assert.equal(all.ok, true);
    assert.equal(all.failedOnly, false);
    const failed = await rerunWorkflowRun(repoDir, '5001', { failedOnly: true }, { env: {}, run });
    assert.equal(failed.failedOnly, true);
    assert.ok(calls.some((call) => call.args.join(' ') === 'run rerun 5001 -R octocat/hello --failed'));
    await assert.rejects(
      rerunWorkflowRun(repoDir, 'abc', {}, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_RUN',
    );
    const failRun = async (command, args) => {
      if (command === 'git') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      throw Object.assign(new Error('failed'), { stderr: 'HTTP 422 cannot rerun' });
    };
    await assert.rejects(
      rerunWorkflowRun(repoDir, '5001', {}, { env: {}, run: failRun }),
      (err) => err.status === 502 && err.code === 'RUN_RERUN_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('addPullRequestLineComment validates and posts inline review comments', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ headRefOid: 'abcdef1234567890abcdef1234567890abcdef12' }), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'POST') {
      return {
        stdout: JSON.stringify({ id: 99, html_url: 'https://github.com/octocat/hello/pull/7#discussion_r99' }),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await addPullRequestLineComment(
      repoDir,
      7,
      { body: 'Check this line', path: 'a.js', line: 9, side: 'RIGHT' },
      { env: {}, run },
    );
    assert.equal(result.ok, true);
    assert.equal(result.id, 99);
    assert.match(result.url, /discussion_r99/);
    assert.ok(calls.some((call) => call.command === 'gh' && call.args[1] === 'view'));
    const postCall = calls.find((call) => call.args[1] === '--method' && call.args[2] === 'POST');
    assert.equal(postCall.args[3], 'repos/octocat/hello/pulls/7/comments');
    assert.ok(postCall.args.includes('body=Check this line'));
    assert.ok(postCall.args.includes('path=a.js'));
    assert.ok(postCall.args.includes('line=9'));
    assert.ok(postCall.args.includes('side=RIGHT'));
    assert.ok(postCall.args.includes('commit_id=abcdef1234567890abcdef1234567890abcdef12'));

    calls.length = 0;
    const withCommit = await addPullRequestLineComment(
      repoDir,
      7,
      {
        body: 'Left line',
        path: 'a.js',
        line: 3,
        side: 'left',
        commitId: 'deadbeef',
      },
      { env: {}, run },
    );
    assert.equal(withCommit.side, 'LEFT');
    assert.equal(calls.some((call) => call.args[1] === 'view'), false);
    for (const [input, code] of [
      [{ body: '', path: 'a.js', line: 1 }, 'INVALID_BODY'],
      [{ body: 'x', path: '', line: 1 }, 'INVALID_FILE'],
      [{ body: 'x', path: 'a.js', line: 0 }, 'INVALID_LINE'],
      [{ body: 'x', path: 'a.js', line: 1, side: 'TOP' }, 'INVALID_SIDE'],
      [{ body: 'x', path: 'a.js', line: 1, commitId: 'bad hash' }, 'INVALID_COMMIT'],
    ]) {
      await assert.rejects(
        addPullRequestLineComment(repoDir, 7, input, { env: {}, run }),
        (err) => err.status === 400 && err.code === code,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setPullRequestDraft and editPullRequest validate and invoke gh pr commands', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'ready') return { stdout: 'ready\n', stderr: '' };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'edit') return { stdout: 'edited\n', stderr: '' };
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const drafted = await setPullRequestDraft(repoDir, 7, true, { env: {}, run });
    assert.equal(drafted.draft, true);
    assert.ok(calls.some((call) => call.args.join(' ') === 'pr ready 7 --undo -R octocat/hello'));
    const ready = await setPullRequestDraft(repoDir, 7, false, { env: {}, run });
    assert.equal(ready.draft, false);
    assert.ok(calls.some((call) => call.args.join(' ') === 'pr ready 7 -R octocat/hello'));
    await assert.rejects(
      setPullRequestDraft(repoDir, 7, 'yes', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_DRAFT',
    );

    const edited = await editPullRequest(
      repoDir,
      7,
      {
        addLabels: 'bug, ui',
        removeLabels: ['old'],
        addReviewers: 'alice, acme/core',
        removeReviewers: ['bob'],
      },
      { env: {}, run },
    );
    assert.deepEqual(edited.operations.addLabels, ['bug', 'ui']);
    const editCall = calls.find((call) => call.args[0] === 'pr' && call.args[1] === 'edit');
    assert.ok(editCall.args.includes('--add-label'));
    assert.ok(editCall.args.includes('ui'));
    assert.ok(editCall.args.includes('--remove-label'));
    assert.ok(editCall.args.includes('--add-reviewer'));
    assert.ok(editCall.args.includes('acme/core'));
    assert.ok(editCall.args.includes('--remove-reviewer'));
    await assert.rejects(
      editPullRequest(repoDir, 7, {}, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_EDIT',
    );
    await assert.rejects(
      editPullRequest(repoDir, 7, { addReviewers: 'bad login' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_REVIEWER',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
