import test from 'node:test';
import assert from 'node:assert/strict';
import {
  githubCheckLabel,
  githubCheckTone,
  githubRunLabel,
  githubRunTone,
  githubUrlFromInput,
} from '../public/src/github-format.js';

test('githubUrlFromInput normalizes SSH, HTTPS, shorthand and invalid inputs', () => {
  assert.equal(githubUrlFromInput(''), null);
  assert.equal(githubUrlFromInput('git@github.com:owner/repo.git'), 'https://github.com/owner/repo');
  assert.equal(githubUrlFromInput('ssh://git@github.com/owner/repo/'), 'https://github.com/owner/repo');
  assert.equal(githubUrlFromInput('https://www.github.com/owner/repo.git'), 'https://github.com/owner/repo');
  assert.equal(githubUrlFromInput('github.com/owner/repo/extra'), 'https://github.com/owner/repo');
  assert.equal(githubUrlFromInput('owner/repo'), 'https://github.com/owner/repo');
  assert.equal(githubUrlFromInput('not a repository'), null);
  assert.equal(githubUrlFromInput('https://github.com/owner'), null);
});

test('GitHub workflow run and check helpers classify statuses consistently', () => {
  assert.equal(githubRunTone({ status: 'in_progress' }), 'running');
  assert.equal(githubRunTone({ status: 'completed', conclusion: 'success' }), 'success');
  assert.equal(githubRunTone({ status: 'completed', conclusion: 'timed_out' }), 'failure');
  assert.equal(githubRunTone({ status: 'completed', conclusion: 'cancelled' }), 'cancelled');
  assert.equal(githubRunTone({ status: 'completed', conclusion: 'skipped' }), 'neutral');
  assert.equal(githubRunLabel({ status: 'queued' }), '排队中');
  assert.equal(githubRunLabel({ status: 'completed', conclusion: 'success' }), '成功');
  assert.equal(githubRunLabel({ status: 'completed', conclusion: 'startup_failure' }), '启动失败');
  assert.equal(githubCheckTone({ status: 'in_progress' }), 'running');
  assert.equal(githubCheckTone({ state: 'success' }), 'success');
  assert.equal(githubCheckTone({ state: 'error' }), 'failure');
  assert.equal(githubCheckTone({ conclusion: 'neutral' }), 'success');
  assert.equal(githubCheckTone({ status: 'completed', conclusion: 'cancelled' }), 'neutral');
  assert.equal(githubCheckLabel({ status: 'in_progress' }), '运行中');
  assert.equal(githubCheckLabel({ state: 'pending' }), '等待中');
  assert.equal(githubCheckLabel({ conclusion: 'success' }), '成功');
  assert.equal(githubCheckLabel({}), '未知');
});
