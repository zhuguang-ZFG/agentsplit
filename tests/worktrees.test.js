import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import {
  addWorktree,
  defaultWorktreePath,
  listWorktrees,
  parseWorktreeList,
  pruneWorktrees,
  removeWorktree,
} from '../src/worktrees.js';

function makeTempDir() {
  // Git reports on-disk casing, which can differ from %TEMP% on Windows (D:\Temp vs D:\temp).
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-worktrees-')));
}

function git(cwd, args, env = process.env) {
  return execFileSync('git', args, {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createRepo(root, name = 'repo') {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'AgentSplit Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'initial']);
  return repo;
}

function branchExists(repo, branch) {
  try {
    git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

test('parseWorktreeList handles main, linked, locked, detached and prunable worktrees', () => {
  const parsed = parseWorktreeList(
    [
      'worktree /tmp/demo-repo',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /tmp/demo-feat',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/feat/login',
      'locked maintenance',
      '',
      'worktree /tmp/demo-detached',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n'),
  );
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].path, path.resolve('/tmp/demo-repo'));
  assert.equal(parsed[0].branch, 'main');
  assert.equal(parsed[0].detached, false);
  assert.equal(parsed[1].branch, 'feat/login');
  assert.equal(parsed[1].locked, true);
  assert.equal(parsed[1].prunable, false);
  assert.equal(parsed[2].branch, null);
  assert.equal(parsed[2].detached, true);
  assert.equal(parsed[2].prunable, true);
  assert.equal(parsed[2].exists, false);
});

test('worktree lifecycle works against a real Git repository', async (t) => {
  const root = makeTempDir();
  let repo;
  try {
    try {
      repo = createRepo(root);
    } catch (err) {
      t.skip(`git unavailable: ${err.message}`);
      return;
    }
    const env = { ...process.env };
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });

    assert.equal(defaultWorktreePath(repo, 'feat/login page'), path.join(root, 'repo-worktrees', 'feat-login-page'));
    const plainInfo = await listWorktrees(plain, { env });
    assert.equal(plainInfo.isGit, false);
    assert.deepEqual(plainInfo.worktrees, []);

    const initial = await listWorktrees(repo, { env });
    assert.equal(initial.isGit, true);
    assert.equal(initial.worktrees.length, 1);
    assert.equal(initial.worktrees[0].isMain, true);
    assert.equal(initial.worktrees[0].isCurrent, true);
    assert.equal(initial.worktrees[0].branch, 'main');
    assert.equal(initial.worktrees[0].exists, true);

    const featurePath = path.join(root, 'wt-feature');
    const created = await addWorktree(repo, { branch: 'feat/login', targetPath: featurePath }, { env });
    assert.equal(created.createdBranch, true);
    assert.equal(created.projectPath, featurePath);
    assert.equal(created.worktree.branch, 'feat/login');
    assert.equal(created.worktree.isMain, false);
    assert.equal(created.worktree.isCurrent, false);
    assert.equal(created.worktree.exists, true);
    assert.equal(fs.readFileSync(path.join(featurePath, 'README.md'), 'utf8'), '# demo\n');
    assert.equal(git(featurePath, ['branch', '--show-current']).trim(), 'feat/login');

    const fromWorktree = await listWorktrees(featurePath, { env });
    assert.equal(fromWorktree.isGit, true);
    assert.equal(fromWorktree.worktrees.length, 2);
    const mainEntry = fromWorktree.worktrees.find((item) => item.isMain);
    const linkedEntry = fromWorktree.worktrees.find((item) => !item.isMain);
    assert.equal(mainEntry.isCurrent, false);
    assert.equal(linkedEntry.isCurrent, true);
    assert.equal(linkedEntry.path, featurePath);

    git(repo, ['branch', 'existing']);
    const existingPath = path.join(root, 'wt-existing');
    const reused = await addWorktree(repo, { branch: 'existing', targetPath: existingPath }, { env });
    assert.equal(reused.createdBranch, false);
    assert.equal(reused.worktree.branch, 'existing');
    assert.equal(git(existingPath, ['branch', '--show-current']).trim(), 'existing');

    await assert.rejects(
      addWorktree(repo, { branch: 'existing', targetPath: path.join(root, 'wt-existing-2') }, { env }),
      (err) => err.status === 409 && err.code === 'BRANCH_CHECKED_OUT',
    );
    await assert.rejects(
      addWorktree(repo, { branch: 'bad branch', targetPath: path.join(root, 'wt-bad') }, { env }),
      (err) => err.status === 400 && err.code === 'INVALID_BRANCH',
    );
    await assert.rejects(
      addWorktree(repo, { branch: 'bad-base', base: 'missing-ref', targetPath: path.join(root, 'wt-bad-base') }, { env }),
      (err) => err.status === 400 && err.code === 'INVALID_BASE',
    );
    await assert.rejects(
      addWorktree(repo, { branch: 'inside', targetPath: path.join(repo, 'nested') }, { env }),
      (err) => err.status === 400 && err.code === 'INVALID_TARGET',
    );
    const occupied = path.join(root, 'occupied');
    fs.mkdirSync(occupied);
    await assert.rejects(
      addWorktree(repo, { branch: 'occupied', targetPath: occupied }, { env }),
      (err) => err.status === 409 && err.code === 'TARGET_EXISTS',
    );

    await assert.rejects(
      removeWorktree(repo, { path: repo }, { env }),
      (err) => err.status === 400 && err.code === 'MAIN_WORKTREE',
    );
    await assert.rejects(
      removeWorktree(featurePath, { path: featurePath }, { env }),
      (err) => err.status === 400 && err.code === 'WORKTREE_IN_USE',
    );
    await assert.rejects(
      removeWorktree(repo, { path: path.join(root, 'missing-wt') }, { env }),
      (err) => err.status === 404 && err.code === 'WORKTREE_NOT_FOUND',
    );

    fs.writeFileSync(path.join(existingPath, 'dirty.txt'), 'unsaved\n');
    await assert.rejects(
      removeWorktree(repo, { path: existingPath }, { env }),
      (err) => err.status === 409 && err.code === 'WORKTREE_DIRTY',
    );
    const forced = await removeWorktree(repo, { path: existingPath, force: true }, { env });
    assert.equal(forced.removed, true);
    assert.equal(forced.branch, 'existing');
    assert.equal(fs.existsSync(existingPath), false);
    assert.equal(branchExists(repo, 'existing'), true);
    assert.equal(forced.worktrees.length, 2);

    const removed = await removeWorktree(repo, { path: featurePath }, { env });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(featurePath), false);
    assert.equal(branchExists(repo, 'feat/login'), true);
    assert.equal(removed.worktrees.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worktree API lists, creates and removes worktrees', { timeout: 30000 }, async (t) => {
  const root = makeTempDir();
  let repo;
  try {
    try {
      repo = createRepo(root);
    } catch (err) {
      t.skip(`git unavailable: ${err.message}`);
      return;
    }
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    let handle = null;
    try {
      handle = await startServer({
        host: '127.0.0.1',
        port: 0,
        initialPane: false,
        processScan: false,
        configDir: path.join(root, 'config'),
        env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
        logger: { warn() {}, error() {} },
      });
      const base = handle.baseUrl;
      const initial = await fetch(`${base}/api/git/worktrees?path=${encodeURIComponent(repo)}`);
      assert.equal(initial.status, 200);
      const initialData = await initial.json();
      assert.equal(initialData.isGit, true);
      assert.equal(initialData.worktrees.length, 1);
      assert.equal(initialData.worktrees[0].isMain, true);

      const notGit = await fetch(`${base}/api/git/worktrees?path=${encodeURIComponent(plain)}`);
      assert.equal(notGit.status, 200);
      assert.equal((await notGit.json()).isGit, false);

      const createdResponse = await fetch(`${base}/api/git/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repo, branch: 'api-feature' }),
      });
      assert.equal(createdResponse.status, 201);
      const created = await createdResponse.json();
      assert.equal(created.branch, 'api-feature');
      assert.equal(created.projectPath, defaultWorktreePath(repo, 'api-feature'));
      assert.equal(created.worktree.branch, 'api-feature');
      assert.equal(fs.existsSync(created.projectPath), true);

      const invalidResponse = await fetch(`${base}/api/git/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repo, branch: 'bad branch' }),
      });
      assert.equal(invalidResponse.status, 400);
      assert.equal((await invalidResponse.json()).code, 'INVALID_BRANCH');

      const afterCreate = await (await fetch(`${base}/api/git/worktrees?path=${encodeURIComponent(repo)}`)).json();
      assert.equal(afterCreate.worktrees.length, 2);
      const linked = afterCreate.worktrees.find((item) => item.branch === 'api-feature');
      assert.equal(linked.isMain, false);

      const removedResponse = await fetch(`${base}/api/git/worktrees`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repo, worktreePath: created.projectPath }),
      });
      assert.equal(removedResponse.status, 200);
      const removed = await removedResponse.json();
      assert.equal(removed.removed, true);
      assert.equal(removed.worktrees.length, 1);
      assert.equal(fs.existsSync(created.projectPath), false);

      const staleResponse = await fetch(`${base}/api/git/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repo, branch: 'stale-api' }),
      });
      assert.equal(staleResponse.status, 201);
      const staleCreated = await staleResponse.json();
      fs.rmSync(staleCreated.projectPath, { recursive: true, force: true });
      const dryPrune = await fetch(`${base}/api/git/worktrees/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repo, dryRun: true }),
      });
      assert.equal(dryPrune.status, 200);
      const dryData = await dryPrune.json();
      assert.equal(dryData.dryRun, true);
      assert.equal(dryData.count, 1);
      const pruneResponse = await fetch(`${base}/api/git/worktrees/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repo }),
      });
      assert.equal(pruneResponse.status, 200);
      const pruneData = await pruneResponse.json();
      assert.equal(pruneData.count, 1);
      assert.equal(pruneData.worktrees.some((item) => item.branch === 'stale-api'), false);
    } finally {
      await handle?.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneWorktrees removes only stale metadata and lists candidates on dry run', async (t) => {
  const root = makeTempDir();
  let repo;
  try {
    try {
      repo = createRepo(root);
    } catch (err) {
      t.skip(`git unavailable: ${err.message}`);
      return;
    }
    const env = { ...process.env };
    const stalePath = path.join(root, 'wt-stale');
    const livePath = path.join(root, 'wt-live');
    await addWorktree(repo, { branch: 'stale-branch', targetPath: stalePath }, { env });
    await addWorktree(repo, { branch: 'live-branch', targetPath: livePath }, { env });
    fs.rmSync(stalePath, { recursive: true, force: true });

    const before = await listWorktrees(repo, { env });
    const stale = before.worktrees.find((item) => item.path === stalePath);
    assert.ok(stale?.prunable === true);

    const dry = await pruneWorktrees(repo, { dryRun: true }, { env });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.count, 1);
    assert.equal(dry.pruned.length, 0);
    assert.equal(dry.candidates.length, 1);
    assert.match(dry.candidates[0].reason, /non-existent|prunable/i);
    assert.equal((await listWorktrees(repo, { env })).worktrees.length, 3);

    const pruned = await pruneWorktrees(repo, {}, { env });
    assert.equal(pruned.dryRun, false);
    assert.equal(pruned.count, 1);
    assert.equal(pruned.pruned.length, 1);
    const after = pruned.worktrees;
    assert.equal(after.some((item) => item.path === stalePath), false);
    assert.equal(after.some((item) => item.path === livePath), true);
    assert.equal(fs.existsSync(livePath), true);
    assert.equal(branchExists(repo, 'stale-branch'), true);
    assert.equal(branchExists(repo, 'live-branch'), true);

    const again = await pruneWorktrees(repo, {}, { env });
    assert.equal(again.count, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('addWorktree canonicalizes a target under a symlinked parent directory', async (t) => {
  const root = makeTempDir();
  let repo;
  try {
    try {
      repo = createRepo(root);
    } catch (err) {
      t.skip(`git unavailable: ${err.message}`);
      return;
    }
    const env = { ...process.env };
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    const link = path.join(root, 'linked-parent');
    try {
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('symlinks are not permitted on this machine');
      return;
    }
    const target = path.join(link, 'wt-symlink');
    const created = await addWorktree(repo, { branch: 'symlink-branch', targetPath: target }, { env });
    const canonical = fs.realpathSync.native(path.join(outside, 'wt-symlink'));
    assert.equal(created.projectPath, canonical);
    assert.equal(created.worktree.branch, 'symlink-branch');
    assert.equal(fs.readFileSync(path.join(outside, 'wt-symlink', 'README.md'), 'utf8'), '# demo\n');
    const listing = git(repo, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/').toLowerCase();
    const expected = fs.realpathSync.native(outside).replace(/\\/g, '/').toLowerCase();
    assert.ok(listing.includes(expected));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
