import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildAgentContextPrompt,
  formatContextBlock,
  sanitizeContextText,
} from '../public/src/context-bridge.js';
import {
  parseGithubNotificationTarget,
  pickLocalProjectForRepo,
} from '../public/src/notification-target.js';
import { parseGitIgnore, isIgnoredByRules } from '../src/gitignore.js';
import { searchProjectFiles } from '../src/project-files.js';
import {
  fetchGitRemote,
  pullChanges,
  deleteBranch,
  listBranches,
  createBranch,
} from '../src/git-changes.js';
import { handleGitApiRoute } from '../src/routes-git.js';
import { listProjectGithubItems } from '../src/github.js';
import { PaneManager } from '../src/pane-manager.js';
import { encodeClaudeProjectDir } from '../src/agent-sessions.js';

function makeTempDir(prefix = 'agentsplit-r4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function commitFile(repo, name, content, message) {
  fs.writeFileSync(path.join(repo, name), content, 'utf8');
  runGit(repo, ['add', '--', name]);
  runGit(repo, ['commit', '-m', message]);
}

test('context-bridge formats provenance, safe fences and strips ANSI/control chars', () => {
  const dirty = '```js\nconst x = 1;\u001b[31m RED\u001b[0m\u0007\n```';
  const clean = sanitizeContextText(dirty);
  assert.ok(!clean.includes('\u001b'));
  assert.ok(!clean.includes('\u0007'));
  const block = formatContextBlock({
    kind: 'diff',
    path: 'src/a.js',
    line: 12,
    content: dirty,
  });
  assert.ok(block.includes('src/a.js:12'));
  assert.ok(block.includes('````diff\n'), 'fence must be longer than embedded triple backticks');
  assert.ok(block.endsWith('\n````'));
});

test('context-bridge respects total char budget and reports omitted blocks', () => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    kind: 'terminal',
    title: `块 ${i + 1}`,
    content: `line ${i} `.repeat(200),
  }));
  const result = buildAgentContextPrompt({ items, instruction: '请修复问题', maxChars: 6000 });
  assert.ok(result.charCount <= 6000, `charCount ${result.charCount} must be <= 6000`);
  assert.equal(result.includedCount + result.omittedCount, 8);
  assert.ok(result.omittedCount > 0);
  assert.equal(result.truncated, true);
  assert.ok(result.text.includes('请修复问题'));

  const single = buildAgentContextPrompt({
    items: [{ kind: 'command', command: 'npm test', exitCode: 1, content: 'FAIL\nline2' }],
    instruction: '处理\n报错',
    singleLine: true,
  });
  assert.ok(!single.text.includes('\n'), 'singleLine prompt must not contain newlines');
  assert.ok(single.text.includes('npm test'));

  const empty = buildAgentContextPrompt({ items: [{ kind: 'text', content: '   ' }] });
  assert.equal(empty.includedCount, 0);
});

test('notification-target parses PR/issue URLs and rejects non-target URLs safely', () => {
  const pr = parseGithubNotificationTarget('https://github.com/Octo/Demo/pull/123/files#diff-1');
  assert.deepEqual(pr && { kind: pr.kind, number: pr.number, fullName: pr.fullName }, {
    kind: 'pr',
    number: 123,
    fullName: 'Octo/Demo',
  });
  const issue = parseGithubNotificationTarget('https://github.com/octo/demo/issues/45');
  assert.equal(issue?.kind, 'issue');
  assert.equal(issue?.number, 45);
  assert.equal(issue?.url, 'https://github.com/octo/demo/issues/45');
  const apiPr = parseGithubNotificationTarget('https://api.github.com/repos/octo/demo/pulls/77');
  assert.equal(apiPr?.kind, 'pr');
  assert.equal(apiPr?.number, 77);
  assert.equal(parseGithubNotificationTarget('https://github.com/octo/demo/commit/abc1234'), null);
  assert.equal(parseGithubNotificationTarget('https://evil.example.com/octo/demo/pull/1'), null);
  assert.equal(parseGithubNotificationTarget('https://user:pass@github.com/octo/demo/pull/1'), null);
  assert.equal(parseGithubNotificationTarget('http://github.com/octo/demo/pull/1'), null);
  assert.equal(parseGithubNotificationTarget('https://github.com/octo/demo/pull/0'), null);

  const picked = pickLocalProjectForRepo('octo/demo', [
    { path: '/other', fullName: 'other/repo' },
    { path: '/second', fullName: 'OCTO/DEMO' },
    { path: '/first', fullName: 'octo/demo' },
  ]);
  assert.equal(picked, '/second');
  assert.equal(pickLocalProjectForRepo('missing/repo', []), null);
});

test('gitignore rules support negation, anchoring, dir-only and last-match-wins', () => {
  const rules = parseGitIgnore('*.log\n!important.log\n/build/\n/docs/*.md\nroot.txt\n/anchored.txt\n');
  assert.equal(isIgnoredByRules(rules, 'a/b/debug.log', false), true);
  assert.equal(isIgnoredByRules(rules, 'sub/important.log', false), false);
  assert.equal(isIgnoredByRules(rules, 'build/x.js', false), true);
  assert.equal(isIgnoredByRules(rules, 'nested/build/x.js', false), false);
  assert.equal(isIgnoredByRules(rules, 'docs/a/b.md', false), false);
  assert.equal(isIgnoredByRules(rules, 'docs/keep.md', false), true);
  assert.equal(isIgnoredByRules(rules, 'root.txt', false), true);
  assert.equal(isIgnoredByRules(rules, 'a/root.txt', false), true);
  assert.equal(isIgnoredByRules(rules, 'anchored.txt', false), true);
  assert.equal(isIgnoredByRules(rules, 'a/anchored.txt', false), false);
});

test('Node search fallback honors .gitignore and paginates via offset', async () => {
  const root = makeTempDir('agentsplit-r4-search-');
  try {
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n*.log\n', 'utf8');
    fs.mkdirSync(path.join(root, 'ignored'), { recursive: true });
    for (let i = 0; i < 30; i += 1) {
      fs.writeFileSync(path.join(root, `file-${String(i).padStart(2, '0')}.txt`), 'needle-value\n', 'utf8');
      fs.writeFileSync(path.join(root, `noise-${i}.log`), 'needle-value\n', 'utf8');
      fs.writeFileSync(path.join(root, 'ignored', `ign-${i}.txt`), 'needle-value\n', 'utf8');
    }
    const page1 = await searchProjectFiles(root, 'needle-value', { useRg: false, limit: 12, offset: 0 });
    const page2 = await searchProjectFiles(root, 'needle-value', { useRg: false, limit: 12, offset: 12 });
    assert.equal(page1.results.length, 12);
    assert.equal(page1.hasMore, true);
    assert.equal(page2.results.length, 12);
    for (const item of [...page1.results, ...page2.results]) {
      assert.ok(!item.path.includes('ignored/'), `ignored file leaked: ${item.path}`);
      assert.ok(!item.path.endsWith('.log'), `*.log leaked: ${item.path}`);
    }
    const paths1 = new Set(page1.results.map((r) => `${r.path}:${r.line}`));
    for (const item of page2.results) assert.ok(!paths1.has(`${item.path}:${item.line}`), 'pages overlap');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git fetch/pull (ff-only & rebase) and branch deletion work on a real local remote', async () => {
  const root = makeTempDir('agentsplit-r4-git-');
  try {
    const origin = path.join(root, 'origin.git');
    runGit(root, ['init', '--bare', '-b', 'main', origin]);
    const repoA = path.join(root, 'a');
    runGit(root, ['clone', origin, repoA]);
    runGit(repoA, ['checkout', '-b', 'main']);
    commitFile(repoA, 'base.txt', 'base\n', 'base commit');
    runGit(repoA, ['push', '-u', 'origin', 'main']);

    const repoB = path.join(root, 'b');
    runGit(root, ['clone', origin, repoB]);
    commitFile(repoB, 'remote.txt', 'from B\n', 'B adds remote file');
    runGit(repoB, ['push']);

    // A is now behind by 1.
    await createBranch(repoA, 'feature/merged');
    runGit(repoA, ['switch', 'main']);
    await createBranch(repoA, 'feature/unmerged');
    commitFile(repoA, 'local-branch.txt', 'unmerged\n', 'unmerged work');
    runGit(repoA, ['switch', 'main']);

    const fetched = await fetchGitRemote(repoA);
    assert.equal(fetched.ok, true);
    assert.ok(fetched.local.find((b) => b.name === 'main')?.behind >= 1);

    const pulled = await pullChanges(repoA, { ffOnly: true });
    assert.equal(pulled.ok, true);
    assert.ok(fs.existsSync(path.join(repoA, 'remote.txt')));
    assert.equal(pulled.local.find((b) => b.name === 'main')?.behind, 0);

    await assert.rejects(deleteBranch(repoA, 'main'), (err) => err.code === 'BRANCH_IS_CURRENT');
    const delMerged = await deleteBranch(repoA, 'feature/merged');
    assert.equal(delMerged.deleted, 'feature/merged');
    assert.ok(!delMerged.local.some((b) => b.name === 'feature/merged'));

    await assert.rejects(
      deleteBranch(repoA, 'feature/unmerged'),
      (err) => err.status === 409 && err.code === 'BRANCH_NOT_MERGED',
    );
    const delForced = await deleteBranch(repoA, 'feature/unmerged', { force: true });
    assert.equal(delForced.forced, true);
    assert.ok(!delForced.local.some((b) => b.name === 'feature/unmerged'));

    // Divergence: A commits local-a.txt, B commits remote-b.txt and pushes.
    commitFile(repoA, 'local-a.txt', 'A\n', 'local A commit');
    commitFile(repoB, 'remote-b.txt', 'B\n', 'remote B commit 2');
    runGit(repoB, ['push']);
    await assert.rejects(
      pullChanges(repoA, { ffOnly: true }),
      (err) => err.code === 'PULL_NOT_FAST_FORWARD' && err.status === 409,
    );
    const rebased = await pullChanges(repoA, { rebase: true });
    assert.equal(rebased.ok, true);
    assert.ok(fs.existsSync(path.join(repoA, 'local-a.txt')));
    assert.ok(fs.existsSync(path.join(repoA, 'remote-b.txt')));

    await assert.rejects(fetchGitRemote(repoA, { remote: '--evil flag' }), (err) => err.code === 'INVALID_REMOTE');

    // Route wiring smoke test with real git.
    const responses = [];
    let mutated = 0;
    const fakeRes = {};
    const handled = await handleGitApiRoute({
      pathname: '/api/git/fetch',
      method: 'POST',
      url: new URL('http://localhost/api/git/fetch'),
      req: {},
      res: fakeRes,
      env: process.env,
      defaultCwd: repoA,
      readJsonBody: async () => ({ path: repoA }),
      sendJson: (_res, status, data) => responses.push({ status, data }),
      onMutated: () => {
        mutated += 1;
      },
    });
    assert.equal(handled, true);
    assert.equal(responses[0].status, 200);
    assert.equal(responses[0].data.ok, true);
    assert.equal(mutated, 1);

    const branchList = await listBranches(repoA);
    assert.equal(branchList.current, 'main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GitHub cursor paths use GraphQL/REST engines with non-overlapping pages', async () => {
  const root = makeTempDir('agentsplit-r4-gh-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  try {
    const allPrs = Array.from({ length: 35 }, (_, i) => ({
      __typename: 'PullRequest',
      number: 1000 - i,
      title: `PR ${i + 1}`,
      url: `https://github.com/octocat/demo/pull/${1000 - i}`,
      isDraft: false,
      author: { login: 'alice' },
      headRefName: `b-${i}`,
      labels: { nodes: [] },
      reviewDecision: null,
      updatedAt: '2026-01-01T00:00:00Z',
    }));
    const allRuns = Array.from({ length: 25 }, (_, i) => ({
      id: 5000 + i,
      name: 'CI',
      display_title: `Run ${i + 1}`,
      status: 'completed',
      conclusion: 'success',
      head_branch: 'main',
      event: 'push',
      created_at: '2026-01-01T00:00:00Z',
      html_url: `https://github.com/octocat/demo/actions/runs/${5000 + i}`,
    }));
    const graphqlArgs = [];
    const run = async (command, args) => {
      if (command === 'git' && args[0] === 'remote') {
        return { stdout: 'https://github.com/octocat/demo.git\n', stderr: '' };
      }
      if (command === 'gh' && args[0] === 'auth') return { stdout: 'ok', stderr: '' };
      if (command === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
        graphqlArgs.push(args.join(' '));
        const queryArg = args.find((a) => a.startsWith('query=')) || '';
        assert.ok(queryArg.includes('field:CREATED_AT'), 'GraphQL must order by CREATED_AT');
        const firstArg = args.find((a) => a.startsWith('first='));
        const afterArg = args.find((a) => a.startsWith('after='));
        const first = Number(firstArg.split('=')[1]);
        const afterIdx = afterArg ? allPrs.findIndex((p) => `cursor-${p.number}` === afterArg.slice(6)) : -1;
        const startIdx = afterIdx >= 0 ? afterIdx + 1 : 0;
        const slice = allPrs.slice(startIdx, startIdx + first);
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  edges: slice.map((p) => ({ cursor: `cursor-${p.number}`, node: p })),
                  pageInfo: {
                    hasNextPage: startIdx + slice.length < allPrs.length,
                    endCursor: slice.length ? `cursor-${slice[slice.length - 1].number}` : null,
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      if (command === 'gh' && args[0] === 'api' && args[1].startsWith('repos/octocat/demo/actions/runs?')) {
        const qs = new URLSearchParams(args[1].split('?')[1]);
        const perPage = Number(qs.get('per_page'));
        const page = Number(qs.get('page'));
        const startIdx = (page - 1) * perPage;
        return {
          stdout: JSON.stringify({
            total_count: allRuns.length,
            workflow_runs: allRuns.slice(startIdx, startIdx + perPage),
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    };

    const p1 = await listProjectGithubItems('prs', repo, { env: {}, run, limit: 10 });
    assert.equal(p1.engine, 'graphql');
    assert.equal(p1.items.length, 10);
    assert.equal(p1.items[0].number, 1000);
    assert.equal(p1.hasMore, true);
    assert.ok(p1.nextCursor);
    const p2 = await listProjectGithubItems('prs', repo, { env: {}, run, limit: 10, cursor: p1.nextCursor });
    assert.equal(p2.engine, 'graphql');
    assert.equal(p2.items.length, 10);
    assert.equal(p2.items[0].number, 990);
    assert.ok(graphqlArgs.length >= 2);

    // Non-aligned REST offset must not skip or overlap when following nextCursor.
    const r1 = await listProjectGithubItems('runs', repo, { env: {}, run, limit: 5, offset: 3 });
    assert.equal(r1.engine, 'rest');
    assert.deepEqual(r1.items.map((x) => x.id), [5003, 5004, 5005, 5006, 5007]);
    assert.ok(r1.nextCursor);
    const r2 = await listProjectGithubItems('runs', repo, { env: {}, run, limit: 5, cursor: r1.nextCursor });
    assert.deepEqual(r2.items.map((x) => x.id), [5008, 5009, 5010, 5011, 5012]);

    // Mixing an Actions cursor into a PR list must fail instead of cross-applying.
    await assert.rejects(
      listProjectGithubItems('prs', repo, { env: {}, run, cursor: r1.nextCursor }),
      (err) => err.status === 502 && err.code === 'GITHUB_LIST_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude --fork-session launches fork and claims new session jsonl', () => {
  const root = makeTempDir('agentsplit-r4-fork-');
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir, { recursive: true });
  const claudeHome = path.join(root, 'claude-config');
  const claude = {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    executablePath: '/usr/bin/claude',
    builtin: true,
  };
  const runtime = { catalog: { byId: new Map([['claude', claude]]), index: [] } };
  const manager = new PaneManager({
    runtime,
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    const baseId = '11111111-1111-4111-8111-111111111111';
    const pane = manager._newPaneRecord({
      id: 'fork1',
      title: 'Claude fork',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'claude',
    });
    pane.resumeSession = { agent: 'claude', id: baseId, path: null, source: 'claude:external', fork: true };
    manager._prepareAgentSession(pane, claude);
    assert.equal(pane.forkClaudeBaseId, baseId);
    assert.equal(pane.agentSession.source, 'claude:fork-pending');
    assert.equal(pane.agentSession.id, null);
    const launch = manager._launchCommandFor(claude, dir, pane);
    assert.ok(launch.includes(`--resume ${manager._quoteArg(baseId)}`));
    assert.ok(launch.includes('--fork-session'));
    assert.ok(!launch.includes('--session-id'));

    // Simulate the forked Claude process creating a brand-new .jsonl file.
    const sessionsDir = path.join(claudeHome, 'projects', encodeClaudeProjectDir(path.resolve(dir)));
    fs.mkdirSync(sessionsDir, { recursive: true });
    const forkId = '22222222-2222-4222-8222-222222222222';
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(sessionsDir, `${forkId}.jsonl`),
      `${JSON.stringify({ type: 'user', cwd: dir, timestamp: nowIso, sessionId: forkId, message: { content: 'hi' } })}\n`,
      'utf8',
    );
    pane.running = true;
    pane.startedAt = Date.now() - 1000;
    pane.lastClaudeForkCheck = 0;
    manager._maybeTrackClaudeForkSession(pane);
    assert.equal(pane.agentSession.id, forkId);
    assert.equal(pane.agentSession.source, 'claude:fork');
    assert.equal(pane.forkClaudeBaseId, '');
    assert.equal(pane.resumeSession.fork, false);

    // Non-fork resume must NOT include --fork-session.
    const plainPane = manager._newPaneRecord({
      id: 'plain1',
      title: 'Plain resume',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'claude',
    });
    plainPane.resumeSession = { agent: 'claude', id: baseId, fork: false };
    manager._prepareAgentSession(plainPane, claude);
    const plainLaunch = manager._launchCommandFor(claude, dir, plainPane);
    assert.ok(plainLaunch.includes('--resume'));
    assert.ok(!plainLaunch.includes('--fork-session'));
    assert.equal(plainPane.forkClaudeBaseId, '');
    manager.dispose?.();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
