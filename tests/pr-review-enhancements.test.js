import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommandCapture } from '../src/command-launch.js';
import {
  buildPullRequestReviewThreads,
  getPullRequestDetails,
  addPullRequestLineComment,
  replyPullRequestComment,
  setPullRequestThreadResolved,
  submitPullRequestReview,
} from '../src/github.js';
import {
  buildCodeSuggestionFence,
  parseDiffGitHeader,
  parsePullRequestDiff,
  unquoteGitDiffPath,
} from '../public/src/pr-diff.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-pr-review-'));
}

function makeGithubRepo() {
  const root = makeTempDir();
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  return { root, repoDir };
}

function remoteRun(calls, extra) {
  return async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    return extra(command, args, options);
  };
}

test('parsePullRequestDiff handles CRLF, quoted paths, renames, deletions and dual gutters', () => {
  const diff = [
    'diff --git "a/dir b/file name.js" "b/dir b/file name.js"',
    '--- "a/dir b/file name.js"',
    '+++ "b/dir b/file name.js"',
    '@@ -4,2 +4,2 @@',
    '-old line',
    '+new line',
    ' context',
    'diff --git a/old.js b/new.js',
    'rename from old.js',
    'rename to new.js',
    'diff --git a/gone.js b/gone.js',
    '--- a/gone.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    '',
  ].join('\r\n');
  const blocks = parsePullRequestDiff(diff);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].file, 'dir b/file name.js');
  const addLine = blocks[0].lines.find((line) => line.type === 'add');
  assert.equal(addLine.file, 'dir b/file name.js');
  assert.equal(addLine.oldLine, null);
  assert.equal(addLine.newLine, 4);
  assert.equal(addLine.rawCode, 'new line');
  const delLine = blocks[0].lines.find((line) => line.type === 'del');
  assert.equal(delLine.line, 4);
  assert.equal(delLine.side, 'LEFT');
  const ctxLine = blocks[0].lines.find((line) => line.type === 'ctx');
  assert.equal(ctxLine.oldLine, 5);
  assert.equal(ctxLine.newLine, 5);
  assert.equal(blocks[1].file, 'new.js');
  assert.equal(blocks[1].oldFile, 'old.js');
  assert.equal(blocks[2].file, 'gone.js');
  assert.equal(blocks[2].deleted, true);
  assert.equal(blocks[2].lines.find((line) => line.type === 'del').side, 'LEFT');
});

test('unquoteGitDiffPath decodes quoted UTF-8 octal escapes and diff headers', () => {
  assert.equal(unquoteGitDiffPath('"a/\\344\\275\\240\\345\\245\\275.js"'), 'a/你好.js');
  assert.deepEqual(parseDiffGitHeader('diff --git "a/x y.js" "b/x y.js"'), {
    oldPath: 'x y.js',
    newPath: 'x y.js',
  });
  assert.deepEqual(parseDiffGitHeader('diff --git a/foo b/bar b/foo b/bar'), {
    oldPath: 'foo b/bar',
    newPath: 'foo b/bar',
  });
  assert.equal(parseDiffGitHeader('diff --git a/a.js b/b-c.js').newPath, 'b-c.js');
});

test('buildCodeSuggestionFence selects a fence longer than embedded backticks', () => {
  const fenced = buildCodeSuggestionFence(['const x = 1;', '```js', 'nested', '```']);
  assert.match(fenced, /^````suggestion\n/);
  assert.match(fenced, /\n````$/);
  assert.match(fenced, /nested/);
  assert.equal(buildCodeSuggestionFence(['one line']), '```suggestion\none line\n```');
});

test('buildPullRequestReviewThreads groups replies, resolves metadata and marks outdated', () => {
  const inline = [
    {
      id: 10,
      inReplyToId: null,
      author: 'alice',
      body: 'root',
      path: 'a.js',
      line: 9,
      originalLine: 9,
      outdated: false,
      side: 'RIGHT',
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 11,
      inReplyToId: 10,
      author: 'bob',
      body: 'reply',
      path: 'a.js',
      line: 9,
      originalLine: 9,
      outdated: false,
      side: 'RIGHT',
      createdAt: '2026-01-02T00:00:00Z',
    },
    {
      id: 12,
      inReplyToId: null,
      author: 'carol',
      body: 'old note',
      path: 'b.js',
      line: 2,
      originalLine: 2,
      outdated: true,
      side: 'LEFT',
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];
  const meta = [
    { id: 'PRRT_1', isResolved: true, isOutdated: false, comments: { nodes: [{ databaseId: 10 }] } },
  ];
  const threads = buildPullRequestReviewThreads(inline, meta);
  assert.equal(threads.length, 2);
  assert.equal(threads[0].threadId, 'PRRT_1');
  assert.equal(threads[0].resolved, true);
  assert.equal(threads[0].rootCommentId, 10);
  assert.equal(threads[0].canResolve, true);
  assert.deepEqual(threads[0].comments.map((item) => item.id), [10, 11]);
  assert.equal(threads[1].resolved, false);
  assert.equal(threads[1].outdated, true);
  assert.equal(threads[1].side, 'LEFT');
});

test('runCommandCapture forwards stdin input to the child process', async () => {
  const script = "process.stdin.setEncoding('utf8'); let s=''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => process.stdout.write('got:' + s));";
  const res = await runCommandCapture(process.execPath, ['-e', script], { input: 'hello stdin', timeoutMs: 10000 });
  assert.equal(res.stdout, 'got:hello stdin');
});

test('getPullRequestDetails returns review threads with multi-line inline comment metadata', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = remoteRun(calls, async (command, args) => {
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
          files: [{ path: 'a.js', additions: 1, deletions: 0 }],
        }),
      };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') {
      return { stdout: 'diff --git a/a.js b/a.js\n@@ -1 +1,2 @@\n+new\n+line\n' };
    }
    if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/pulls/7/comments')) {
      return {
        stdout: JSON.stringify([
          {
            id: 100,
            user: { login: 'bob' },
            body: 'multi-line note',
            path: 'a.js',
            line: 7,
            original_line: 7,
            start_line: 5,
            start_side: 'RIGHT',
            side: 'RIGHT',
            diff_hunk: '@@ -1 +1,2 @@',
            created_at: '2026-01-01T00:00:00Z',
            html_url: 'https://github.com/octocat/hello/pull/7#discussion_r100',
          },
        ]),
      };
    }
    if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/labels')) {
      return { stdout: '[]' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: 'PRRT_abc',
                      isResolved: false,
                      isOutdated: false,
                      path: 'a.js',
                      line: 7,
                      diffSide: 'RIGHT',
                      startLine: 5,
                      startDiffSide: 'RIGHT',
                      comments: { nodes: [{ databaseId: 100 }] },
                    },
                  ],
                },
              },
            },
          },
        }),
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await getPullRequestDetails(repoDir, 7, { env: {}, run });
    assert.equal(result.inlineComments[0].startLine, 5);
    assert.equal(result.inlineComments[0].diffHunk, '@@ -1 +1,2 @@');
    assert.equal(result.reviewThreads.length, 1);
    assert.equal(result.reviewThreads[0].threadId, 'PRRT_abc');
    assert.equal(result.reviewThreads[0].startLine, 5);
    assert.equal(result.reviewThreads[0].comments[0].body, 'multi-line note');
    const graphqlCall = calls.find((item) => item.command === 'gh' && item.args[1] === 'graphql');
    assert.ok(graphqlCall.args.some((arg) => arg.includes('reviewThreads(first:100)')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('addPullRequestLineComment supports multi-line ranges and validates range bounds', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = remoteRun(calls, async (command, args) => {
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ headRefOid: 'abcdef1234567890abcdef1234567890abcdef12' }) };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'POST') {
      return { stdout: JSON.stringify({ id: 55, html_url: 'https://github.com/octocat/hello/pull/7#discussion_r55' }) };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await addPullRequestLineComment(
      repoDir,
      7,
      { body: 'range note', path: 'a.js', line: 9, side: 'RIGHT', startLine: 7, startSide: 'RIGHT' },
      { env: {}, run },
    );
    assert.equal(result.ok, true);
    assert.equal(result.startLine, 7);
    assert.equal(result.startSide, 'RIGHT');
    const call = calls.find((item) => item.command === 'gh' && item.args[1] === '--method');
    assert.ok(call.args.includes('line=9'));
    assert.ok(call.args.includes('start_line=7'));
    assert.ok(call.args.includes('start_side=RIGHT'));

    const single = await addPullRequestLineComment(
      repoDir,
      7,
      { body: 'line note', path: 'a.js', line: 9, side: 'RIGHT' },
      { env: {}, run },
    );
    assert.equal(single.startLine, undefined);
    const singleCall = calls.filter((item) => item.command === 'gh' && item.args[1] === '--method').at(-1);
    assert.equal(singleCall.args.includes('start_line=9'), false);

    await assert.rejects(
      addPullRequestLineComment(repoDir, 7, { body: 'bad', path: 'a.js', line: 4, startLine: 9 }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_LINE',
    );
    await assert.rejects(
      addPullRequestLineComment(repoDir, 7, { body: 'bad', path: 'a.js', line: 9, startLine: 7, startSide: 'TOP' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_SIDE',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('replyPullRequestComment validates and posts to the replies endpoint', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = remoteRun(calls, async (command, args) => {
    if (command === 'gh' && args[0] === 'api') {
      return { stdout: JSON.stringify({ id: 77, html_url: 'https://github.com/octocat/hello/pull/7#discussion_r77' }) };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await replyPullRequestComment(repoDir, 7, { commentId: 10, body: 'reply body' }, { env: {}, run });
    assert.equal(result.ok, true);
    assert.equal(result.id, 77);
    const apiCall = calls.find((item) => item.command === 'gh' && item.args[0] === 'api');
    assert.deepEqual(apiCall.args.slice(0, 4), ['api', '--method', 'POST', 'repos/octocat/hello/pulls/7/comments/10/replies']);
    assert.ok(apiCall.args.includes('body=reply body'));
    await assert.rejects(
      replyPullRequestComment(repoDir, 7, { commentId: 0, body: 'x' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_COMMENT',
    );
    await assert.rejects(
      replyPullRequestComment(repoDir, 7, { commentId: 10, body: '  ' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BODY',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setPullRequestThreadResolved invokes GraphQL mutation and handles GraphQL errors', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = remoteRun(calls, async (command, args) => {
    if (command === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
      if (String(args.join(' ')).includes('unresolveReviewThread')) {
        return { stdout: JSON.stringify({ errors: [{ message: 'thread not found' }] }) };
      }
      return { stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } } }) };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await setPullRequestThreadResolved(repoDir, { threadId: 'PRRT_1', resolved: true }, { env: {}, run });
    assert.equal(result.ok, true);
    assert.equal(result.resolved, true);
    const call = calls.find((item) => item.command === 'gh' && item.args[1] === 'graphql');
    assert.ok(call.args.some((arg) => arg.startsWith('query=mutation($threadId:ID!){resolveReviewThread')));
    await assert.rejects(
      setPullRequestThreadResolved(repoDir, { threadId: 'PRRT_1', resolved: false }, { env: {}, run }),
      (err) => err.status === 502 && err.code === 'PR_THREAD_RESOLVE_FAILED' && /thread not found/.test(err.message),
    );
    await assert.rejects(
      setPullRequestThreadResolved(repoDir, { threadId: 'bad id', resolved: true }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_THREAD',
    );
    await assert.rejects(
      setPullRequestThreadResolved(repoDir, { threadId: 'PRRT_1', resolved: 'yes' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_RESOLVED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('submitPullRequestReview bundles queued inline comments through stdin review payload', async () => {
  const { root, repoDir } = makeGithubRepo();
  const calls = [];
  const run = remoteRun(calls, async (command, args) => {
    if (command === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'POST') {
      return { stdout: JSON.stringify({ id: 88, html_url: 'https://github.com/octocat/hello/pull/7#pullrequestreview-88' }) };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'review') {
      return { stdout: 'reviewed\n' };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await submitPullRequestReview(
      repoDir,
      7,
      {
        action: 'request-changes',
        body: '',
        commitId: 'abcdef1234567890abcdef1234567890abcdef12',
        comments: [
          { path: 'a.js', line: 9, side: 'RIGHT', startLine: 7, startSide: 'RIGHT', body: 'nit' },
          { path: 'b.js', line: 2, side: 'LEFT', body: 'old line' },
        ],
      },
      { env: {}, run },
    );
    assert.equal(result.ok, true);
    assert.equal(result.commentCount, 2);
    assert.equal(result.id, 88);
    const call = calls.find((item) => item.command === 'gh' && item.args[1] === '--method');
    assert.ok(call.args.includes('repos/octocat/hello/pulls/7/reviews'));
    assert.deepEqual(call.args.slice(0, 5), ['api', '--method', 'POST', 'repos/octocat/hello/pulls/7/reviews', '--input']);
    assert.ok(call.args.includes('-'));
    const payload = JSON.parse(call.options.input);
    assert.equal(payload.event, 'REQUEST_CHANGES');
    assert.equal(payload.body, '');
    assert.equal(payload.commit_id, 'abcdef1234567890abcdef1234567890abcdef12');
    assert.deepEqual(payload.comments, [
      { path: 'a.js', line: 9, side: 'RIGHT', start_line: 7, start_side: 'RIGHT', body: 'nit' },
      { path: 'b.js', line: 2, side: 'LEFT', body: 'old line' },
    ]);
    await assert.rejects(
      submitPullRequestReview(repoDir, 7, { action: 'comment', body: '   ' }, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BODY',
    );
    await assert.rejects(
      submitPullRequestReview(
        repoDir,
        7,
        { action: 'comment', body: 'x', comments: Array.from({ length: 51 }, (_, i) => ({ path: 'a.js', line: i + 1, body: 'n' })) },
        { env: {}, run },
      ),
      (err) => err.status === 400 && err.code === 'INVALID_COMMENTS',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
