import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyFileHunk, getProjectFileDiff, getStashDiff, listStashes, stashAction } from '../src/git-changes.js';
import { removeStashEntry } from '../src/git-stash-store.js';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repo(t, content = 'base\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-deep-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Review'); git(root, 'config', 'user.email', 'review@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'sample.txt'), content); git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  return root;
}

function makeStash(root, text) {
  fs.writeFileSync(path.join(root, 'sample.txt'), text + '\n');
  git(root, 'stash', 'push', '-qm', text);
  return git(root, 'rev-parse', 'refs/stash').trim();
}

const runGit = async (_command, args, { cwd } = {}) => ({ stdout: git(cwd, ...args), stderr: '' });

for (const action of ['apply', 'pop', 'drop']) {
  test(`stash ${action} cannot retarget after preflight validation`, async (t) => {
    const root = repo(t);
    const expectedHash = makeStash(root, 'selected A');
    let concurrentHash;
    let inserted = false;
    const run = async (command, args, opts) => {
      const result = await runGit(command, args, opts);
      if (!inserted && args.join(' ') === 'rev-parse --verify stash@{0}') {
        inserted = true;
        concurrentHash = makeStash(root, 'concurrent B');
      }
      return result;
    };
    if (action === 'apply') {
      await stashAction(root, action, 0, { expectedHash, run });
      assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'selected A\n');
    } else {
      await assert.rejects(stashAction(root, action, 0, { expectedHash, run }), (err) => err.code === 'STASH_CHANGED');
      assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'base\n');
    }
    assert.deepEqual((await listStashes(root)).stashes.map((s) => s.hash), [concurrentHash, expectedHash]);
    assert.equal(fs.existsSync(path.join(root, '.git', 'refs', 'stash.lock')), false);
  });
}

test('stash removal holds the Git ref lock during apply and preserves entries on failure', async (t) => {
  const root = repo(t);
  const expectedHash = makeStash(root, 'selected');
  const before = git(root, 'reflog', 'show', 'refs/stash');
  await assert.rejects(removeStashEntry(root, 0, expectedHash, {
    command: 'git', env: process.env, run: runGit,
    apply: async (hash) => {
      assert.equal(hash, expectedHash);
      assert.throws(() => git(root, '-c', 'core.filesRefLockTimeout=0', 'stash', 'store', '-m', 'concurrent', hash), /Command failed/);
      throw new Error('simulated apply conflict');
    },
  }), /simulated apply conflict/);
  assert.equal(git(root, 'reflog', 'show', 'refs/stash'), before);
  assert.equal(git(root, 'rev-parse', 'refs/stash').trim(), expectedHash);
  assert.equal(fs.existsSync(path.join(root, '.git', 'refs', 'stash.lock')), false);
});

test('removing the last packed stash does not resurrect an older tip', async (t) => {
  const root = repo(t);
  const expectedHash = makeStash(root, 'selected');
  git(root, 'pack-refs', '--all', '--prune');
  await stashAction(root, 'drop', 0, { expectedHash });
  assert.equal((await listStashes(root)).stashes.length, 0);
  assert.throws(() => git(root, 'rev-parse', '--verify', 'refs/stash'));
  assert.equal(fs.existsSync(path.join(root, '.git', 'packed-refs.lock')), false);
});

test('stash removal from linked worktrees targets the shared Git directory', async (t) => {
  const root = repo(t);
  const expectedHash = makeStash(root, 'shared');
  const linked = root + '-linked';
  t.after(() => fs.rmSync(linked, { recursive: true, force: true }));
  git(root, 'worktree', 'add', '--detach', linked);
  await stashAction(linked, 'drop', 0, { expectedHash });
  assert.equal((await listStashes(root)).stashes.length, 0);
});

test('a competing Git lock blocks pop before applying and is never removed', async (t) => {
  const root = repo(t);
  const expectedHash = makeStash(root, 'selected');
  const lock = path.join(root, '.git', 'refs', 'stash.lock');
  fs.writeFileSync(lock, 'another process');
  await assert.rejects(stashAction(root, 'pop', 0, { expectedHash }), (err) => err.code === 'STASH_BUSY');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another process');
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'base\n');
});

test('a selected Stash diff remains bound to its object after indices shift', async (t) => {
  const root = repo(t);
  const expectedHash = makeStash(root, 'selected-A');
  makeStash(root, 'concurrent-B');
  const preview = await getStashDiff(root, 0, { expectedHash });
  assert.match(preview.diff, /selected-A/);
  assert.doesNotMatch(preview.diff, /concurrent-B/);
  assert.equal(preview.stash.hash, expectedHash);
});

test('middle stash removal preserves remaining entries and Git reflog integrity', async (t) => {
  const root = repo(t);
  const first = makeStash(root, 'first');
  const selected = makeStash(root, 'middle');
  const latest = makeStash(root, 'latest');
  await stashAction(root, 'drop', 1, { expectedHash: selected });
  assert.deepEqual((await listStashes(root)).stashes.map((s) => s.hash), [latest, first]);
  git(root, 'fsck', '--no-dangling');
  await stashAction(root, 'pop', 1, { expectedHash: first });
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'first\n');
  assert.deepEqual((await listStashes(root)).stashes.map((s) => s.hash), [latest]);
});

test('a failed reference write rolls back the stash log and releases all locks', async (t) => {
  const root = repo(t);
  const first = makeStash(root, 'first');
  makeStash(root, 'latest');
  const before = (await listStashes(root)).stashes;
  const log = fs.readFileSync(path.join(root, '.git', 'logs', 'refs', 'stash'));
  const rename = fsp.rename;
  let failed = false;
  const canonical = (file) => {
    try {
      return fs.realpathSync.native(file).toLowerCase();
    } catch {
      return path.resolve(file).toLowerCase();
    }
  };
  const expectedRef = canonical(path.join(root, '.git', 'refs', 'stash'));
  const fault = t.mock.method(fsp, 'rename', async (from, to) => {
    if (!failed && canonical(to) === expectedRef) {
      failed = true; throw Object.assign(new Error('simulated disk failure'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  await assert.rejects(stashAction(root, 'drop', 1, { expectedHash: first }), (err) => err.code === 'STASH_FAILED');
  fault.mock.restore();
  assert.equal(failed, true);
  assert.deepEqual((await listStashes(root)).stashes, before);
  assert.deepEqual(fs.readFileSync(path.join(root, '.git', 'logs', 'refs', 'stash')), log);
  assert.equal(fs.existsSync(path.join(root, '.git', 'refs', 'stash.lock')), false);
  assert.equal(fs.existsSync(path.join(root, '.git', 'logs', 'refs', 'stash.lock')), false);
});

for (const action of ['apply', 'pop', 'drop']) {
  test(`stash ${action} rejects a stale index and accepts a refreshed selection`, async (t) => {
    const root = repo(t);
    const file = path.join(root, 'sample.txt');
    fs.writeFileSync(file, 'stash A\n'); git(root, 'stash', 'push', '-qm', 'A');
    const shown = (await listStashes(root)).stashes[0];
    fs.writeFileSync(file, 'stash B\n'); git(root, 'stash', 'push', '-qm', 'B');
    const before = (await listStashes(root)).stashes;
    await assert.rejects(stashAction(root, action, shown.index, { expectedHash: shown.hash }), (err) => err.status === 409 && err.code === 'STASH_CHANGED');
    await assert.rejects(stashAction(root, action, 0), (err) => err.code === 'STASH_CHANGED');
    assert.deepEqual((await listStashes(root)).stashes, before);
    assert.equal(fs.readFileSync(file, 'utf8'), 'base\n');
    await stashAction(root, action, 0, { expectedHash: before[0].hash });
    assert.equal(fs.readFileSync(file, 'utf8'), action === 'drop' ? 'base\n' : 'stash B\n');
    assert.equal((await listStashes(root)).stashes.length, action === 'apply' ? 2 : 1);
  });
}

test('truncated diffs never permit hunk actions beyond the visible preview', async (t) => {
  const root = repo(t, Array.from({ length: 16000 }, (_, i) => 'old-' + i + '-' + 'x'.repeat(40)).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'sample.txt'), Array.from({ length: 16000 }, (_, i) => 'new-' + i + '-' + 'y'.repeat(40)).join('\n') + '\n');
  const diff = await getProjectFileDiff(root, 'sample.txt');
  assert.equal(diff.truncated, true);
  assert.equal(diff.diffHash, null);
  const full = await getProjectFileDiff(root, 'sample.txt', { maxBytes: 4 * 1024 * 1024 });
  await assert.rejects(applyFileHunk(root, 'sample.txt', 0, { expectedDiffHash: full.diffHash }), (err) => err.status === 409 && err.code === 'DIFF_TRUNCATED');
  assert.equal(git(root, 'diff', '--cached'), '');
});
