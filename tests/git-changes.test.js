import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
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
  pushChanges,
} from '../src/git-changes.js';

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

    const noUpstreamRun = async (command, args) => {
      if (args[0] === 'push') {
        throw Object.assign(new Error('push'), { stderr: 'fatal: The current branch feature has no upstream branch.' });
      }
      throw new Error('unexpected');
    };
    await assert.rejects(
      pushChanges(repo, { env: {}, run: noUpstreamRun }),
      (err) => err.status === 400 && err.code === 'NO_UPSTREAM',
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
