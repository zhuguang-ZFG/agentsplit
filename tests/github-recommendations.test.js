import test from 'node:test';
import assert from 'node:assert/strict';
import { searchGithubRepos } from '../src/github.js';
import {
  GITHUB_RECOMMENDATION_PRESETS,
  GITHUB_REPO_SORTS,
  normalizeGithubRepoSort,
} from '../public/src/github-recommendations.js';

function mockRun(calls) {
  return async (command, args) => {
    calls.push({ command, args });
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
          stargazersCount: 1234,
          updatedAt: '2026-01-01T00:00:00Z',
          url: 'https://github.com/octocat/Hello-World',
        },
      ]),
      stderr: '',
    };
  };
}

test('GitHub recommendation presets are unique, bounded and request star sorting', () => {
  const ids = new Set();
  for (const preset of GITHUB_RECOMMENDATION_PRESETS) {
    assert.ok(preset.id && !ids.has(preset.id));
    ids.add(preset.id);
    assert.ok(preset.label);
    assert.ok(preset.query.length <= 200);
    assert.match(preset.query, /stars:>\d+/);
    assert.match(preset.query, /archived:false/);
    assert.equal(preset.sort, 'stars');
  }
  assert.deepEqual(
    GITHUB_REPO_SORTS.map((item) => item.id),
    ['', 'stars', 'updated'],
  );
  assert.equal(normalizeGithubRepoSort('stars'), 'stars');
  assert.equal(normalizeGithubRepoSort(' updated '), 'updated');
  assert.equal(normalizeGithubRepoSort('best-match'), '');
  assert.equal(normalizeGithubRepoSort('bogus'), '');
});

test('searchGithubRepos forwards star/update sorting and rejects invalid sorts', async () => {
  const calls = [];
  const run = mockRun(calls);
  const result = await searchGithubRepos({
    query: 'ai workflow stars:>1000 archived:false',
    limit: 5,
    sort: 'stars',
    env: {},
    run,
  });
  assert.equal(result.authenticated, true);
  assert.equal(result.sort, 'stars');
  assert.equal(result.repos[0].stars, 1234);
  const starCall = calls.find((item) => item.args[0] === 'search');
  assert.deepEqual(starCall.args, [
    'search',
    'repos',
    '--limit',
    '5',
    '--json',
    'fullName,description,isPrivate,updatedAt,language,url,stargazersCount,owner,name',
    '--sort',
    'stars',
    '--order',
    'desc',
    '--',
    'ai workflow stars:>1000 archived:false',
  ]);

  calls.length = 0;
  const updated = await searchGithubRepos({ query: 'starter template', limit: 3, sort: 'updated', env: {}, run });
  assert.equal(updated.sort, 'updated');
  const updatedCall = calls.find((item) => item.args[0] === 'search');
  assert.ok(updatedCall.args.includes('--sort'));
  const sortIndex = updatedCall.args.indexOf('--sort');
  assert.equal(updatedCall.args[sortIndex + 1], 'updated');
  assert.equal(updatedCall.args[sortIndex + 2], '--order');
  assert.equal(updatedCall.args[sortIndex + 3], 'desc');

  await assert.rejects(
    searchGithubRepos({ query: 'agent', sort: 'forks', env: {}, run }),
    (err) => err.status === 400 && err.code === 'INVALID_SORT',
  );
});
