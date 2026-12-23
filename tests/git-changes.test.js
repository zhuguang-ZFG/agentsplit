import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runWithInput,
  listProjectChanges,
  getProjectFileDiff,
  listBranches,
  createBranch,
  switchBranch,
  stageFile,
  unstageFile,
  discardFile,
  stageAllFiles,
  commitChanges,
  amendCommit,
  pushChanges,
  listCommits,
  getCommitDetails,
  listStashes,
  stashChanges,
  stashAction,
  getStashDiff,
  applyFileHunk,
} from '../src/git-changes.js';

test('runWithInput rejects oversized output promptly instead of waiting for exit', async () => {
  const started = Date.now();
  await assert.rejects(
    runWithInput(
      process.execPath,
      ['-e', 'process.stdout.write("x".repeat(17 * 1024 * 1024))'],
      { timeout: 10000, input: '' },
    ),
    (err) => err.code === 'OUTPUT_LIMIT' && /16 MB/.test(err.message),
  );
  assert.ok(Date.now() - started < 5000, 'overflow must settle without waiting for the timeout');
});

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-gitchanges-'));
}

function commandError(message, extra = {}) {
  const err = new Error(message);
  Object.assign(err, extra);
  return err;
}

test('listProjectChanges returns isGit false for plain directories and rejects missing paths', async () => {
  const root = makeTempDir();
  try {
    const result = await listProjectChanges(root, {
      env: {},
      run: async () => {
        throw new Error('should not run git for non-git directories');
      },
    });
    assert.equal(result.isGit, false);
    assert.equal(result.gitRoot, null);
    assert.deepEqual(result.changes, []);
    assert.deepEqual(result.counts, { total: 0, staged: 0, unstaged: 0, untracked: 0 });
    await assert.rejects(
      listProjectChanges(path.join(root, 'missing'), { env: {} }),
      (err) => err.status === 400 && err.code === 'INVALID_DIR',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listProjectChanges parses staged, unstaged, untracked, rename and conflict entries', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  const sub = path.join(repo, 'src');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  let seen = null;
  const run = async (command, args, opts = {}) => {
    seen = { command, args, cwd: opts.cwd };
    return {
      stdout: [
        ' M src/app.js\0',
        'M  README.md\0',
        'MM both.txt\0',
        '?? new.txt\0',
        'R  new-name.js\0old-name.js\0',
        'UU conflict.txt\0',
        'D  gone.txt\0',
      ].join(''),
      stderr: '',
    };
  };
  try {
    const result = await listProjectChanges(sub, { env: {}, run });
    assert.equal(seen.command, 'git');
    assert.deepEqual(seen.args, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    assert.equal(seen.cwd, repo);
    assert.equal(result.isGit, true);
    assert.equal(result.gitRoot, repo);
    assert.equal(result.truncated, false);
    assert.deepEqual(
      result.changes.map((change) => change.path),
      ['src/app.js', 'README.md', 'both.txt', 'new.txt', 'new-name.js', 'conflict.txt', 'gone.txt'],
    );
    const byPath = Object.fromEntries(result.changes.map((change) => [change.path, change]));
    assert.equal(byPath['src/app.js'].status, 'modified');
    assert.equal(byPath['src/app.js'].staged, false);
    assert.equal(byPath['src/app.js'].unstaged, true);
    assert.equal(byPath['README.md'].status, 'modified');
    assert.equal(byPath['README.md'].staged, true);
    assert.equal(byPath['README.md'].unstaged, false);
    assert.equal(byPath['both.txt'].staged, true);
    assert.equal(byPath['both.txt'].unstaged, true);
    assert.equal(byPath['new.txt'].status, 'untracked');
    assert.equal(byPath['new.txt'].untracked, true);
    assert.equal(byPath['new-name.js'].status, 'renamed');
    assert.equal(byPath['new-name.js'].oldPath, 'old-name.js');
    assert.equal(byPath['new-name.js'].staged, true);
    assert.equal(byPath['conflict.txt'].status, 'conflicted');
    assert.equal(byPath['gone.txt'].status, 'deleted');
    assert.deepEqual(result.counts, { total: 7, staged: 5, unstaged: 3, untracked: 1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listProjectChanges caps the list and reports truncation', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const run = async () => ({ stdout: ' M a.txt\0 M b.txt\0?? c.txt\0', stderr: '' });
  try {
    const result = await listProjectChanges(repo, { env: {}, run, limit: 2 });
    assert.equal(result.changes.length, 2);
    assert.equal(result.truncated, true);
    assert.equal(result.counts.total, 3);
    assert.equal(result.counts.untracked, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listProjectChanges reports git failures without throwing', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const run = async () => {
    throw commandError('git failed', { stderr: 'fatal: not a git repository' });
  };
  try {
    const result = await listProjectChanges(repo, { env: {}, run });
    assert.equal(result.isGit, true);
    assert.deepEqual(result.changes, []);
    assert.match(result.error, /not a git repository/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileDiff returns diff output for unstaged and staged files', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'new\n');
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    return {
      stdout:
        'diff --git a/src/app.js b/src/app.js\n--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n',
      stderr: '',
    };
  };
  try {
    const unstaged = await getProjectFileDiff(repo, 'src/app.js', { env: {}, run });
    assert.equal(calls[0].command, 'git');
    assert.deepEqual(calls[0].args, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'src/app.js']);
    assert.equal(unstaged.file, 'src/app.js');
    assert.equal(unstaged.staged, false);
    assert.equal(unstaged.binary, false);
    assert.equal(unstaged.untracked, false);
    assert.match(unstaged.diff, /-old\n\+new/);

    const staged = await getProjectFileDiff(repo, 'src\\app.js', { env: {}, run, staged: true });
    assert.deepEqual(calls[1].args, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--cached',
      '--',
      'src/app.js',
    ]);
    assert.equal(staged.staged, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileDiff synthesizes diffs for untracked text and binary files', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'new.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
  const run = async () => ({ stdout: '', stderr: '' });
  try {
    const text = await getProjectFileDiff(repo, 'new.txt', { env: {}, run });
    assert.equal(text.untracked, true);
    assert.equal(text.binary, false);
    assert.equal(
      text.diff,
      'diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    );
    const binary = await getProjectFileDiff(repo, 'blob.bin', { env: {}, run });
    assert.equal(binary.untracked, true);
    assert.equal(binary.binary, true);
    assert.match(binary.diff, /Binary file blob\.bin \(4 bytes\)/);
    const truncated = await getProjectFileDiff(repo, 'new.txt', { env: {}, run, synthMaxBytes: 1 });
    assert.equal(truncated.truncated, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileDiff marks binary git diffs and truncates long output', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  try {
    const binRun = async () => ({ stdout: 'Binary files a/img.png and b/img.png differ\n', stderr: '' });
    const binary = await getProjectFileDiff(repo, 'img.png', { env: {}, run: binRun });
    assert.equal(binary.binary, true);

    const longRun = async () => ({
      stdout: `diff --git a/a.txt b/a.txt\n@@ -0,0 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `+line-${i}`).join('\n')}\n`,
      stderr: '',
    });
    const truncated = await getProjectFileDiff(repo, 'a.txt', { env: {}, run: longRun, maxBytes: 80 });
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.diff.length > 0);
    assert.ok(truncated.diff.length < 120);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileDiff does not read through untracked symlinks', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const outside = path.join(root, 'secret.txt');
  fs.writeFileSync(outside, 'TOP_SECRET_OUTSIDE_REPO');
  try {
    try {
      fs.symlinkSync(outside, path.join(repo, 'link.txt'), 'file');
    } catch {
      return; // Symlink creation may require privileges on Windows.
    }
    const run = async () => ({ stdout: '', stderr: '' });
    const result = await getProjectFileDiff(repo, 'link.txt', { env: {}, run });
    assert.equal(result.untracked, true);
    assert.equal(result.binary, true);
    assert.match(result.diff, /Symbolic link link\.txt/);
    assert.equal(result.diff.includes('TOP_SECRET'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileDiff does not read through a symlinked/junction parent directory', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE_REPO');
  try {
    try {
      fs.symlinkSync(outsideDir, path.join(repo, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // Symlink creation may require privileges on some platforms.
    }
    const run = async () => ({ stdout: '', stderr: '' });
    await assert.rejects(
      getProjectFileDiff(repo, 'linkdir/secret.txt', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_FILE',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listBranches parses local/remote branches with tracking state', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === 'branch' && args[1] === '--show-current') {
      return { stdout: 'main\n', stderr: '' };
    }
    if (args[0] === 'for-each-ref') {
      return {
        stdout: [
          'refs/heads/main\u0000main\u0000origin/main\u0000ahead 2, behind 1\u0000abc1234\u00002026-01-01',
          'refs/heads/old\u0000old\u0000\u0000gone\u0000def5678\u00002025-01-01',
          'refs/remotes/origin/main\u0000origin/main\u0000\u0000\u0000abc1234\u00002026-01-01',
          'refs/remotes/origin/HEAD\u0000origin/HEAD\u0000\u0000\u0000abc1234\u00002026-01-01',
        ].join('\n'),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const result = await listBranches(repo, { env: {}, run });
    assert.equal(result.isGit, true);
    assert.equal(result.current, 'main');
    assert.equal(result.detached, false);
    assert.deepEqual(
      result.local.map((b) => [b.name, b.current, b.ahead, b.behind, b.gone]),
      [
        ['main', true, 2, 1, false],
        ['old', false, 0, 0, true],
      ],
    );
    assert.deepEqual(result.remote.map((b) => b.name), ['origin/main']);
    assert.equal(calls.length, 2);

    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const nonGit = await listBranches(plain, { env: {}, run });
    assert.equal(nonGit.isGit, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createBranch and switchBranch validate names and surface git failures', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === 'check-ref-format') return { stdout: '', stderr: '' };
    if (args[0] === 'switch') return { stdout: '', stderr: '' };
    if (args[0] === 'branch') return { stdout: 'feature/x\n', stderr: '' };
    if (args[0] === 'for-each-ref') return { stdout: '', stderr: '' };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const created = await createBranch(repo, 'feature/x', { env: {}, run });
    assert.equal(created.current, 'feature/x');
    assert.ok(calls.some((args) => args.join(' ') === 'switch -c feature/x'));
    await switchBranch(repo, 'main', { env: {}, run });
    assert.ok(calls.some((args) => args.join(' ') === 'switch main'));

    const invalidRun = async (command, args) => {
      if (args[0] === 'check-ref-format') throw Object.assign(new Error('bad'), { stderr: 'fatal: invalid ref' });
      throw new Error('unexpected');
    };
    await assert.rejects(
      createBranch(repo, 'bad..name', { env: {}, run: invalidRun }),
      (err) => err.status === 400 && err.code === 'INVALID_BRANCH',
    );
    const existsRun = async (command, args) => {
      if (args[0] === 'check-ref-format') return { stdout: '', stderr: '' };
      if (args[0] === 'switch') throw Object.assign(new Error('exists'), { stderr: "fatal: a branch named 'x' already exists" });
      if (args[0] === 'branch') return { stdout: 'main\n', stderr: '' };
      if (args[0] === 'for-each-ref') return { stdout: '', stderr: '' };
      throw new Error('unexpected');
    };
    await assert.rejects(
      createBranch(repo, 'x', { env: {}, run: existsRun }),
      (err) => err.status === 409 && err.code === 'BRANCH_EXISTS',
    );
    const switchFailRun = async (command, args) => {
      if (args[0] === 'check-ref-format') return { stdout: '', stderr: '' };
      if (args[0] === 'switch') throw Object.assign(new Error('dirty'), { stderr: 'error: local changes would be overwritten' });
      throw new Error('unexpected');
    };
    await assert.rejects(
      switchBranch(repo, 'other', { env: {}, run: switchFailRun }),
      (err) => err.status === 400 && err.code === 'GIT_FAILED' && /local changes/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stageFile, unstageFile and discardFile run the right git commands', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new');
  const calls = [];
  let status = ' M tracked.txt\0?? new.txt\0';
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === 'status') return { stdout: status, stderr: '' };
    if (args[0] === 'add' || args[0] === 'restore') return { stdout: '', stderr: '' };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const staged = await stageFile(repo, 'tracked.txt', { env: {}, run });
    assert.deepEqual(calls[0], ['add', '--', 'tracked.txt']);
    assert.equal(staged.isGit, true);
    const unstaged = await unstageFile(repo, 'tracked.txt', { env: {}, run });
    assert.ok(calls.some((args) => args.join(' ') === 'restore --staged -- tracked.txt'));
    assert.equal(unstaged.isGit, true);

    const discardedUntracked = await discardFile(repo, 'new.txt', { env: {}, run });
    assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
    assert.equal(discardedUntracked.isGit, true);

    status = ' M tracked.txt\0';
    await discardFile(repo, 'tracked.txt', { env: {}, run });
    assert.ok(calls.some((args) => args.join(' ') === 'restore --worktree -- tracked.txt'));

    status = 'M  tracked.txt\0';
    const beforeCalls = calls.length;
    await assert.rejects(
      discardFile(repo, 'tracked.txt', { env: {}, run }),
      (err) => err.status === 409 && err.code === 'NOTHING_TO_DISCARD',
    );
    assert.ok(calls.slice(beforeCalls).every((args) => args[0] === 'status'));
    assert.equal(calls.slice(beforeCalls).some((args) => args[0] === 'restore'), false);

    await assert.rejects(
      stageFile(repo, '../escape.txt', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_FILE',
    );
    const failRun = async (command, args) => {
      if (args[0] === 'status') return { stdout: status, stderr: '' };
      throw Object.assign(new Error('fail'), { stderr: 'fatal: boom' });
    };
    await assert.rejects(
      stageFile(repo, 'tracked.txt', { env: {}, run: failRun }),
      (err) => err.status === 502 && err.code === 'GIT_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stageAllFiles, commitChanges and pushChanges validate input and run git non-interactively', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  let status = ' M tracked.txt\0';
  const run = async (command, args, opts = {}) => {
    calls.push({ command, args, opts });
    if (args[0] === 'status') return { stdout: status, stderr: '' };
    if (args[0] === 'add') return { stdout: '', stderr: '' };
    if (args[0] === 'commit') return { stdout: '[main abc1234] commit message\n', stderr: '' };
    if (args[0] === 'push') return { stdout: '', stderr: 'Everything up-to-date\n' };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const staged = await stageAllFiles(repo, { env: {}, run });
    assert.ok(calls.some((call) => call.args.join(' ') === 'add -A -- .'));
    assert.equal(staged.isGit, true);

    const committed = await commitChanges(repo, '  commit message  ', { env: {}, run });
    const commitCall = calls.find((call) => call.args[0] === 'commit');
    assert.deepEqual(commitCall.args, ['commit', '-m', 'commit message']);
    assert.equal(commitCall.opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(committed.hash, 'abc1234');
    assert.equal(committed.ok, true);

    const pushed = await pushChanges(repo, { env: {}, run });
    const pushCall = calls.find((call) => call.args[0] === 'push');
    assert.deepEqual(pushCall.args, ['push']);
    assert.equal(pushCall.opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.match(pushed.output, /Everything up-to-date/);

    for (const bad of ['', '   ', 'x'.repeat(5001), 'bad\u0000message']) {
      await assert.rejects(
        commitChanges(repo, bad, { env: {}, run }),
        (err) => err.status === 400 && err.code === 'INVALID_MESSAGE',
      );
    }

    const nothingRun = async (command, args) => {
      if (args[0] === 'commit') {
        throw Object.assign(new Error('nothing'), { stdout: 'nothing to commit, working tree clean' });
      }
      throw new Error('unexpected');
    };
    await assert.rejects(
      commitChanges(repo, 'msg', { env: {}, run: nothingRun }),
      (err) => err.status === 409 && err.code === 'NOTHING_TO_COMMIT',
    );

    const pushCalls = [];
    const noUpstreamRun = async (command, args, opts = {}) => {
      pushCalls.push({ args, opts });
      if (args[0] === 'branch' && args[1] === '--show-current') return { stdout: 'feature/x\n', stderr: '' };
      if (args[0] === 'push' && args.length === 1) {
        throw Object.assign(new Error('push'), { stderr: 'fatal: The current branch feature/x has no upstream branch.' });
      }
      if (args[0] === 'push' && args.join(' ') === 'push -u origin feature/x') {
        return { stdout: 'branch set up\n', stderr: '' };
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    const autoUpstream = await pushChanges(repo, { env: {}, run: noUpstreamRun });
    assert.equal(autoUpstream.upstreamSet, true);
    assert.equal(autoUpstream.branch, 'feature/x');
    assert.ok(pushCalls.some((call) => call.args.join(' ') === 'push -u origin feature/x'));
    const upstreamCall = pushCalls.find((call) => call.args.join(' ') === 'push -u origin feature/x');
    assert.equal(upstreamCall.opts.env.GIT_TERMINAL_PROMPT, '0');

    const detachedRun = async (command, args) => {
      if (args[0] === 'branch') return { stdout: '\n', stderr: '' };
      if (args[0] === 'push') {
        throw Object.assign(new Error('push'), { stderr: 'fatal: The current branch has no upstream branch.' });
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    await assert.rejects(
      pushChanges(repo, { env: {}, run: detachedRun }),
      (err) => err.status === 400 && err.code === 'DETACHED_HEAD',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listCommits and getCommitDetails parse history, file filters, stats and diffs', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  const logOutput =
    ['1111111111111111111111111111111111111111', 'abc1234', 'Alice', '2026-01-02T03:04:05Z', 'HEAD -> main, tag: v1', 'Add feature'].join('\x00') +
    '\x1e' +
    ['2222222222222222222222222222222222222222', 'def5678', 'Bob', '2026-01-01T00:00:00Z', '', 'Initial'].join('\x00') +
    '\x1e';
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === 'log') return { stdout: logOutput, stderr: '' };
    if (args[0] === 'show' && args.includes('-s')) {
      return {
        stdout: [
          '1111111111111111111111111111111111111111',
          'abc1234',
          'Alice',
          'alice@example.com',
          '2026-01-02T03:04:05Z',
          'Bob',
          'bob@example.com',
          '2026-01-02T04:05:06Z',
          'HEAD -> main',
          'Add feature',
          'Body line 1\nBody line 2\n',
        ].join('\x00'),
        stderr: '',
      };
    }
    if (args[0] === 'show' && args.includes('--numstat')) {
      return { stdout: '3\t1\tsrc/a.js\n-\t-\timage.png\n', stderr: '' };
    }
    if (args[0] === 'show') {
      return { stdout: `diff --git a/src/a.js b/src/a.js\n+hello\n+${'x'.repeat(120)}\n`, stderr: '' };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const commits = await listCommits(repo, {
      limit: 5,
      file: 'src/a.js',
      author: 'Alice',
      since: '2026-01-01',
      until: '2026-02-01',
      branch: 'main',
      env: {},
      run,
    });
    assert.equal(commits.isGit, true);
    assert.equal(commits.file, 'src/a.js');
    assert.equal(commits.commits.length, 2);
    assert.equal(commits.commits[0].shortHash, 'abc1234');
    assert.deepEqual(commits.commits[0].refs, ['HEAD -> main', 'tag: v1']);
    assert.equal(commits.filters.author, 'Alice');
    const logCall = calls.find((args) => args[0] === 'log');
    assert.ok(logCall.includes('--author=Alice'));
    assert.ok(logCall.includes('--since=2026-01-01'));
    assert.ok(logCall.includes('--until=2026-02-01'));
    assert.ok(logCall.includes('main'));
    assert.ok(logCall.includes('--'));
    assert.equal(logCall[logCall.length - 1], 'src/a.js');
    await assert.rejects(
      listCommits(repo, { branch: '--no-pager', env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BRANCH',
    );

    const details = await getCommitDetails(repo, 'abc1234', { env: {}, run });
    assert.equal(details.commit.author, 'Alice');
    assert.equal(details.commit.authorEmail, 'alice@example.com');
    assert.equal(details.commit.subject, 'Add feature');
    assert.match(details.commit.body, /Body line 1/);
    assert.deepEqual(details.files, [
      { path: 'src/a.js', additions: 3, deletions: 1, binary: false },
      { path: 'image.png', additions: null, deletions: null, binary: true },
    ]);
    assert.match(details.diff, /\+hello/);
    assert.equal(details.truncated, false);

    const truncated = await getCommitDetails(repo, 'abc1234', { env: {}, run, maxBytes: 64 });
    assert.equal(truncated.truncated, true);

    await assert.rejects(
      getCommitDetails(repo, 'not-a-hash', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_COMMIT',
    );
    const missingRun = async (command, args) => {
      if (args[0] === 'show') throw Object.assign(new Error('missing'), { stderr: 'fatal: bad object deadbeef' });
      throw new Error('unexpected');
    };
    await assert.rejects(
      getCommitDetails(repo, 'deadbeef', { env: {}, run: missingRun }),
      (err) => err.status === 404 && err.code === 'COMMIT_NOT_FOUND',
    );

    const emptyRun = async () => {
      throw Object.assign(new Error('empty'), { stderr: "fatal: your current branch 'main' does not have any commits yet" });
    };
    const empty = await listCommits(repo, { env: {}, run: emptyRun });
    assert.equal(empty.commits.length, 0);
    assert.equal(empty.empty, true);

    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const nonGit = await listCommits(plain, { env: {}, run });
    assert.equal(nonGit.isGit, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('amendCommit validates messages and supports --no-edit and failure codes', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ args, opts });
    if (args[0] === 'status') return { stdout: 'M  a.txt\0', stderr: '' };
    if (args[0] === 'commit') return { stdout: '[main deadbeef] amended message\n', stderr: '' };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const amended = await amendCommit(repo, '  amended message  ', { env: {}, run });
    assert.equal(amended.hash, 'deadbeef');
    assert.equal(amended.ok, true);
    const commitCall = calls.find((call) => call.args[0] === 'commit');
    assert.deepEqual(commitCall.args, ['commit', '--amend', '-m', 'amended message']);
    assert.equal(commitCall.opts.env.GIT_TERMINAL_PROMPT, '0');

    await amendCommit(repo, '', { env: {}, run });
    const noEditCall = calls.filter((call) => call.args[0] === 'commit').at(-1);
    assert.deepEqual(noEditCall.args, ['commit', '--amend', '--no-edit']);

    await assert.rejects(
      amendCommit(repo, 'x'.repeat(5001), { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_MESSAGE',
    );
    const nothingRun = async (command, args) => {
      if (args[0] === 'commit') throw Object.assign(new Error('nothing'), { stderr: 'nothing to commit, working tree clean' });
      throw new Error('unexpected');
    };
    await assert.rejects(
      amendCommit(repo, 'msg', { env: {}, run: nothingRun }),
      (err) => err.status === 409 && err.code === 'NOTHING_TO_AMEND',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listStashes, stashChanges and stashAction parse and run stash operations', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  const stashHash = 'a'.repeat(40);
  const stashLine = ['stash@{0}', stashHash, '2026-01-02T00:00:00Z', 'On main: wip'].join('\x00') + '\x1e';
  const run = async (command, args, opts = {}) => {
    calls.push({ args, opts });
    if (args[0] === 'rev-parse') return { stdout: stashHash + '\n', stderr: '' };
    if (args[0] === 'status') return { stdout: ' M a.txt\0', stderr: '' };
    if (args[0] === 'stash' && args[1] === 'list') return { stdout: stashLine, stderr: '' };
    if (args[0] === 'stash' && args[1] === 'push') return { stdout: 'Saved working directory and index state\n', stderr: '' };
    if (args[0] === 'stash' && ['pop', 'apply', 'drop'].includes(args[1])) {
      return { stdout: `Dropped stash@\\{${args[2].slice(7, -1)}}\n`, stderr: '' };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const listed = await listStashes(repo, { env: {}, run });
    assert.equal(listed.isGit, true);
    assert.equal(listed.stashes.length, 1);
    assert.equal(listed.stashes[0].index, 0);
    assert.equal(listed.stashes[0].message, 'On main: wip');

    const pushed = await stashChanges(
      repo,
      { message: 'wip', includeUntracked: true, keepIndex: true },
      { env: {}, run },
    );
    assert.equal(pushed.ok, true);
    const pushCall = calls.find((call) => call.args[0] === 'stash' && call.args[1] === 'push');
    assert.ok(pushCall.args.includes('--include-untracked'));
    assert.ok(pushCall.args.includes('--keep-index'));
    assert.equal(pushCall.args[pushCall.args.length - 1], 'wip');
    assert.equal(pushed.stashes.length, 1);

    const applied = await stashAction(repo, 'apply', 0, { expectedHash: stashHash, env: {}, run });
    assert.equal(applied.action, 'apply');
    assert.ok(calls.some((call) => call.args.join(' ') === `stash apply ${stashHash}`));

    await assert.rejects(
      stashAction(repo, 'bad', 0, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_STASH_ACTION',
    );
    await assert.rejects(
      stashAction(repo, 'drop', -1, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_STASH',
    );

    const conflictRun = async (command, args) => {
      if (args[0] === 'rev-parse') return { stdout: stashHash + '\n', stderr: '' };
      if (args[0] === 'stash' && args[1] === 'apply') {
        throw Object.assign(new Error('conflict'), { stderr: 'CONFLICT (content): Merge conflict in a.txt' });
      }
      throw new Error('unexpected');
    };
    await assert.rejects(
      stashAction(repo, 'apply', 0, { expectedHash: stashHash, env: {}, run: conflictRun }),
      (err) => err.status === 409 && err.code === 'STASH_CONFLICT',
    );
    const nothingRun = async (command, args) => {
      if (args[0] === 'stash' && args[1] === 'push') {
        throw Object.assign(new Error('nothing'), { stdout: 'No local changes to save\n' });
      }
      throw new Error('unexpected');
    };
    await assert.rejects(
      stashChanges(repo, { message: 'x' }, { env: {}, run: nothingRun }),
      (err) => err.status === 409 && err.code === 'NOTHING_TO_STASH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getStashDiff reads patch context and truncates long output', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const calls = [];
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === 'stash' && args[1] === 'list') {
      return {
        stdout: ['stash@{0}', 'abc1234', '2026-01-02T00:00:00Z', 'On main: wip'].join('\x00') + '\x1e',
        stderr: '',
      };
    }
    if (args[0] === 'stash' && args[1] === 'show') {
      return {
        stdout: `diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-old\n+new\n+${'x'.repeat(100)}\n`,
        stderr: '',
      };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const result = await getStashDiff(repo, 0, { env: {}, run });
    assert.equal(result.ref, 'stash@{0}');
    assert.equal(result.stash.message, 'On main: wip');
    assert.match(result.diff, /\+new/);
    assert.equal(result.truncated, false);
    const showCall = calls.find((args) => args[1] === 'show');
    assert.ok(showCall.includes('--include-untracked'));
    const truncated = await getStashDiff(repo, 0, { env: {}, run, maxBytes: 64 });
    assert.equal(truncated.truncated, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('applyFileHunk applies a single hunk to index and supports reverse unstaging', async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const diffText = [
    'diff --git a/a.txt b/a.txt',
    'index 111..222 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,2 +1,2 @@',
    ' first',
    '-old1',
    '+new1',
    '@@ -10,2 +10,2 @@',
    ' tenth',
    '-old2',
    '+new2',
    '',
  ].join('\n');
  const calls = [];
  const run = async (command, args, opts = {}) => {
    calls.push({ args, opts });
    if (args[0] === 'diff') return { stdout: diffText, stderr: '' };
    if (args[0] === 'apply') return { stdout: '', stderr: '' };
    if (args[0] === 'status') return { stdout: ' M a.txt\0', stderr: '' };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  try {
    const expectedDiffHash = createHash('sha256').update(diffText).digest('hex');
    const staged = await applyFileHunk(repo, 'a.txt', 1, { env: {}, run, expectedDiffHash });
    assert.equal(staged.ok, true);
    assert.equal(staged.hunkIndex, 1);
    const applyCall = calls.find((call) => call.args[0] === 'apply');
    assert.deepEqual(applyCall.args.slice(0, 3), ['apply', '--cached', '--whitespace=nowarn']);
    assert.ok(applyCall.opts.input.includes('@@ -10,2 +10,2 @@'));
    assert.equal(applyCall.opts.input.includes('@@ -1,2 +1,2 @@'), false);
    assert.ok(applyCall.opts.input.includes('diff --git a/a.txt b/a.txt'));

    calls.length = 0;
    const unstaged = await applyFileHunk(repo, 'a.txt', 0, { reverse: true, env: {}, run, expectedDiffHash });
    assert.equal(unstaged.reverse, true);
    const diffCall = calls.find((call) => call.args[0] === 'diff');
    assert.ok(diffCall.args.includes('--cached'));
    const reverseCall = calls.find((call) => call.args[0] === 'apply');
    assert.ok(reverseCall.args.includes('--reverse'));

    await assert.rejects(
      applyFileHunk(repo, 'a.txt', 9, { env: {}, run, expectedDiffHash }),
      (err) => err.status === 400 && err.code === 'INVALID_HUNK',
    );
    await assert.rejects(
      applyFileHunk(repo, 'a.txt', -1, { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_HUNK',
    );
    const noHunkRun = async (command, args) => {
      if (args[0] === 'diff') return { stdout: '', stderr: '' };
      throw new Error('unexpected');
    };
    await assert.rejects(
      applyFileHunk(repo, 'a.txt', 0, { env: {}, run: noHunkRun, expectedDiffHash: createHash('sha256').update('').digest('hex') }),
      (err) => err.status === 409 && err.code === 'NO_HUNKS',
    );
    const conflictRun = async (command, args) => {
      if (args[0] === 'diff') return { stdout: diffText, stderr: '' };
      if (args[0] === 'apply') throw Object.assign(new Error('fail'), { stderr: 'patch does not apply' });
      throw new Error('unexpected');
    };
    await assert.rejects(
      applyFileHunk(repo, 'a.txt', 0, { env: {}, run: conflictRun, expectedDiffHash }),
      (err) => err.status === 409 && err.code === 'HUNK_APPLY_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileDiff rejects traversal, absolute paths and non-git directories', async () => {
  const root = makeTempDir();
  const plain = path.join(root, 'plain');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(plain, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const run = async () => ({ stdout: '', stderr: '' });
  try {
    await assert.rejects(
      getProjectFileDiff(plain, 'a.txt', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'NOT_GIT',
    );
    for (const bad of ['../secret', 'C:\\secret.txt', '/etc/passwd', 'a/../../x', '']) {
      await assert.rejects(
        getProjectFileDiff(repo, bad, { env: {}, run }),
        (err) => err.status === 400 && err.code === 'INVALID_FILE',
        bad,
      );
    }
    const missing = await getProjectFileDiff(repo, 'missing.txt', { env: {}, run });
    assert.equal(missing.diff, '');
    assert.equal(missing.untracked, false);
    await assert.rejects(
      getProjectFileDiff(path.join(root, 'no-such-dir'), 'a.txt', { env: {}, run }),
      (err) => err.status === 400 && err.code === 'INVALID_DIR',
    );
    const failedRun = async () => {
      throw commandError('diff failed', { stderr: 'fatal: bad object' });
    };
    await assert.rejects(
      getProjectFileDiff(repo, 'a.txt', { env: {}, run: failedRun }),
      (err) => err.status === 502 && err.code === 'DIFF_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
