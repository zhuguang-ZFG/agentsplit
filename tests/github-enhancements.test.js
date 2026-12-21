import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  searchGithubRepos,
  cancelWorkflowRun,
  getPullRequestDetails,
  listGithubNotifications,
} from '../src/github.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-github-enhancements-'));
}

function commandError(message, extra = {}) {
  const err = new Error(message);
  Object.assign(err, extra);
  return err;
}

function makeGithubRepo() {
  const root = makeTempDir();
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  return { root, repoDir };
}

test('searchGithubRepos normalizes results and validates the query', async () => {
  const calls = [];
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, options });
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'Logged in', stderr: '' };
    assert.equal(command, 'gh');
    assert.equal(args[0], 'search');
    assert.equal(args[1], 'repos');
    return {
      stdout: JSON.stringify([
        {
          fullName: 'octocat/Hello-World',
          owner: { login: 'octocat' },
          name: 'Hello-World',
          description: 'demo repo',
          isPrivate: false,
          language: 'JavaScript',
          stargazersCount: 42,
          updatedAt: '2026-01-01T00:00:00Z',
          url: 'https://github.com/octocat/Hello-World',
        },
      ]),
      stderr: '',
    };
  };
  const result = await searchGithubRepos({ query: 'agent language:javascript', limit: 5, env: {}, run });
  assert.equal(result.authenticated, true);
  assert.equal(result.query, 'agent language:javascript');
  assert.deepEqual(result.repos, [
    {
      fullName: 'octocat/Hello-World',
      owner: 'octocat',
      name: 'Hello-World',
      description: 'demo repo',
      private: false,
      language: 'JavaScript',
      stars: 42,
      updatedAt: '2026-01-01T00:00:00Z',
      url: 'https://github.com/octocat/Hello-World',
    },
  ]);
  const searchCall = calls.find((item) => item.args[0] === 'search');
  assert.deepEqual(searchCall.args, [
    'search',
    'repos',
    '--limit',
    '5',
    '--json',
    'fullName,description,isPrivate,updatedAt,language,url,stargazersCount,owner,name',
    '--',
    'agent language:javascript',
  ]);
  assert.equal(searchCall.options.env.GH_PROMPT_DISABLED, '1');
  assert.equal(searchCall.options.env.NO_COLOR, '1');

  await assert.rejects(
    searchGithubRepos({ query: '   ', env: {}, run }),
    (err) => err.status === 400 && err.code === 'INVALID_QUERY',
  );

  const missing = await searchGithubRepos({
    query: 'agent',
    env: {},
    run: async () => {
      throw commandError('spawn gh ENOENT', { code: 'ENOENT' });
    },
  });
  assert.equal(missing.available, false);
  assert.equal(missing.authenticated, false);
  assert.deepEqual(missing.repos, []);
  assert.match(missing.reason, /gh/);
});

test('cancelWorkflowRun validates the run id and forwards --force', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'cancel') {
      return { stdout: 'Cancelled run\n', stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await cancelWorkflowRun(repoDir, '777', { force: true }, { env: {}, run });
    assert.deepEqual(result, {
      ok: true,
      id: '777',
      repo: 'octocat/hello',
      forced: true,
      output: 'Cancelled run',
    });
    assert.deepEqual(calls.find((call) => call.command === 'gh').args, [
      'run',
      'cancel',
      '777',
      '-R',
      'octocat/hello',
      '--force',
    ]);
    await assert.rejects(
      cancelWorkflowRun(repoDir, 'bad', {}, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_RUN',
    );
    const failRun = async (command, args) => {
      if (command === 'git') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      throw commandError('failed', { stderr: 'HTTP 422 cannot cancel' });
    };
    await assert.rejects(
      cancelWorkflowRun(repoDir, '777', {}, { env: {}, run: failRun }),
      (err) => err.status === 502 && err.code === 'RUN_CANCEL_FAILED' && /cannot cancel/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getPullRequestDetails normalizes merge state and status checks', async () => {
  const { root, repoDir } = makeGithubRepo();
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 42,
          title: 'Enhance GitHub',
          url: 'https://github.com/octocat/hello/pull/42',
          state: 'OPEN',
          isDraft: false,
          author: { login: 'alice' },
          baseRefName: 'main',
          headRefName: 'feature',
          headRefOid: 'abcdef1234567890abcdef1234567890abcdef12',
          additions: 5,
          deletions: 2,
          changedFiles: 1,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'BLOCKED',
          reviewDecision: 'REVIEW_REQUIRED',
          comments: [],
          reviews: [],
          files: [{ path: 'a.js', additions: 5, deletions: 2 }],
          labels: [{ name: 'enhancement' }],
          reviewRequests: [],
          statusCheckRollup: [
            {
              name: 'test',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
              workflowName: 'CI',
              detailsUrl: 'https://github.com/octocat/hello/actions/runs/1',
            },
            { context: 'deploy', state: 'PENDING', targetUrl: 'https://example.com/deploy' },
          ],
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') {
      return { stdout: 'diff --git a/a.js b/a.js\n+line\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1].includes('/pulls/42/comments')) {
      return { stdout: '[]', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1].includes('/labels')) {
      return { stdout: JSON.stringify([{ name: 'enhancement' }]), stderr: '' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getPullRequestDetails(repoDir, 42, { env: {}, run });
    assert.equal(result.pr.mergeStateStatus, 'BLOCKED');
    assert.deepEqual(result.pr.checks, [
      {
        name: 'test',
        workflow: 'CI',
        status: 'completed',
        conclusion: 'success',
        state: null,
        url: 'https://github.com/octocat/hello/actions/runs/1',
      },
      {
        name: 'deploy',
        workflow: '',
        status: '',
        conclusion: null,
        state: 'pending',
        url: 'https://example.com/deploy',
      },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listGithubNotifications links release notifications to the releases page', async () => {
  const run = async (command, args) => {
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'api' && args[1].startsWith('notifications?')) {
      return {
        stdout: JSON.stringify([
          {
            id: '1',
            unread: true,
            subject: {
              title: 'v0.1.35',
              type: 'Release',
              url: 'https://api.github.com/repos/acme/app/releases/123',
            },
            repository: { full_name: 'acme/app' },
          },
        ]),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const result = await listGithubNotifications({ env: {}, run });
  assert.equal(result.notifications[0].url, 'https://github.com/acme/app/releases');
});
