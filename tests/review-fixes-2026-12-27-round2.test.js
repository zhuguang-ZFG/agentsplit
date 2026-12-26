import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyHunksToText, parseUnifiedDiff, applyUnifiedPatch } from '../src/capabilities/apply-patch.js';
import { evaluateBudgetStatus, budgetIndeterminateMessage } from '../src/project-budgets.js';
import { sendWebhook } from '../src/webhook.js';
import { describeProjectGithub } from '../src/github.js';

test('apply_patch: pure insertion after a line and no-newline transitions match git semantics', () => {
  const cases = [
    ['A\nB\n', 'A\nX\nB\n', '--- a/f\n+++ b/f\n@@ -1,0 +2 @@\n+X\n'],
    ['A\nB\nC\n', 'A\nB\nX\nC\n', '--- a/f\n+++ b/f\n@@ -2,0 +3 @@\n+X\n'],
    ['A\nB\n', 'X\nA\nB\n', '--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+X\n'],
    ['A', 'B\n', '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-A\n\\ No newline at end of file\n+B\n'],
    ['A\n', 'B', '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-A\n+B\n\\ No newline at end of file\n'],
    ['A', 'B', '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-A\n\\ No newline at end of file\n+B\n\\ No newline at end of file\n'],
  ];
  for (const [before, expected, diff] of cases) {
    const out = applyHunksToText(before, parseUnifiedDiff(diff)[0].hunks);
    assert.equal(out, expected, `diff: ${JSON.stringify(diff)}`);
  }
});

test('apply_patch: concurrent patches touching different lines both survive', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-patch-concurrent-'));
  try {
    const file = path.join(root, 'f.txt');
    fs.writeFileSync(file, 'a1\na2\na3\na4\na5\na6\n');
    const d1 = ['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,2 @@', ' a1', '-a2', '+A2', ''].join('\n');
    const d2 = ['--- a/f.txt', '+++ b/f.txt', '@@ -4,3 +4,3 @@', ' a4', '-a5', '+A5', ' a6', ''].join('\n');
    const results = await Promise.allSettled([applyUnifiedPatch({ root, diff: d1 }), applyUnifiedPatch({ root, diff: d2 })]);
    assert.deepEqual(results.map((item) => item.status), ['fulfilled', 'fulfilled']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'a1\nA2\na3\na4\nA5\na6\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('evaluateBudgetStatus marks below-limit checks with incomplete coverage as indeterminate', () => {
  const budget = { dayLimitUsd: 5, monthLimitUsd: null };
  const incomplete = evaluateBudgetStatus(budget, {
    today: '2026-12-27',
    rows: [{ day: '2026-12-27', reportedUsd: 1, estimatedUsd: 0 }],
    limited: true,
  });
  assert.equal(incomplete.exceeded, false);
  assert.equal(incomplete.coverageIncomplete, true);
  assert.equal(incomplete.indeterminate, true);
  assert.match(budgetIndeterminateMessage(incomplete), /无法确认/);

  const complete = evaluateBudgetStatus(budget, {
    today: '2026-12-27',
    rows: [{ day: '2026-12-27', reportedUsd: 1, estimatedUsd: 0 }],
  });
  assert.equal(complete.indeterminate, false);
});

test('sendWebhook includes a stalled DNS lookup in the delivery deadline', async () => {
  const started = Date.now();
  const result = await sendWebhook(
    { webhookEnabled: true, webhookUrl: 'https://hooks.example.com/notify' },
    { type: 'test', title: 't', body: 'b' },
    { timeoutMs: 500, resolveHost: () => new Promise(() => {}) },
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /超时/);
  assert.ok(Date.now() - started < 3000, 'stalled lookup must settle at the deadline');
});

test('describeProjectGithub strips token-like scp-style usernames from remoteUrl', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-gh-scp-'));
  try {
    const repoDir = path.join(root, 'proj');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const run = async (command, args) => {
      if (command === 'git' && args[0] === 'remote') return { stdout: 'ghp_secretToken@github.com:octocat/hello.git\n', stderr: '' };
      if (command === 'git' && args[0] === 'status') return { stdout: '## No commits yet on main\n', stderr: '' };
      if (command === 'git' && args[0] === 'log') throw new Error('no commits');
      if (command === 'gh' && args[0] === 'auth') throw new Error('spawn gh ENOENT');
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    };
    const result = await describeProjectGithub(repoDir, { env: {}, run });
    assert.equal(result.remoteUrl, 'github.com:octocat/hello.git');
    assert.equal(JSON.stringify(result).includes('ghp_secretToken'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
