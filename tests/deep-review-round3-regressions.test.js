import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readProjectFile, searchProjectFiles, writeProjectFile } from '../src/project-files.js';
import { getProjectFileDiff } from '../src/git-changes.js';
import { getIssueDetails } from '../src/github.js';

function tempDir(prefix = 'agentsplit-round3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGitRepo() {
  const root = tempDir('agentsplit-round3-git-');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  return root;
}

function canCreateFileSymlink(root) {
  const source = path.join(root, `.symlink-source-${process.pid}`);
  const link = path.join(root, `.symlink-probe-${process.pid}`);
  try {
    fs.writeFileSync(source, 'x');
    fs.symlinkSync(source, link, 'file');
    fs.rmSync(link, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(source, { force: true });
    fs.rmSync(link, { force: true });
  }
}

test('ripgrep search returns all matches within the requested limit and marks truncation', async () => {
  const root = tempDir('agentsplit-round3-search-');
  try {
    fs.writeFileSync(
      path.join(root, 'many.txt'),
      Array.from({ length: 50 }, (_, index) => `needle line ${index + 1}`).join('\n') + '\n',
    );
    const full = await searchProjectFiles(root, 'needle', { limit: 100, env: process.env });
    assert.equal(full.results.length, 50);
    assert.equal(full.truncated, false);

    const limited = await searchProjectFiles(root, 'needle', { limit: 30, env: process.env });
    assert.equal(limited.results.length, 30);
    assert.equal(limited.truncated, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git diff and untracked previews do not split multibyte UTF-8 characters', async () => {
  const root = makeGitRepo();
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'x');
    const diffText = 'diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n+' + '中'.repeat(100) + '\n';
    const run = async (command, args) => {
      if (args[0] === 'diff') return { stdout: diffText, stderr: '' };
      if (args[0] === 'ls-files') return { stdout: 'a.txt\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    for (const maxBytes of [200, 201, 202]) {
      const result = await getProjectFileDiff(root, 'a.txt', { env: {}, run, maxBytes });
      assert.equal(result.truncated, true);
      assert.equal(result.diff.includes('\uFFFD'), false);
    }

    fs.writeFileSync(path.join(root, 'big.txt'), '中'.repeat(100000));
    const untrackedRun = async (command, args) => {
      if (args[0] === 'diff') return { stdout: '', stderr: '' };
      if (args[0] === 'ls-files') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const untracked = await getProjectFileDiff(root, 'big.txt', { env: {}, run: untrackedRun });
    assert.equal(untracked.untracked, true);
    assert.equal(untracked.truncated, true);
    assert.equal(untracked.diff.includes('\uFFFD'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readProjectFile rejects a file swapped to a symlink during open', async (t) => {
  const root = tempDir('agentsplit-round3-read-race-');
  const outside = path.join(path.dirname(root), `outside-read-${process.pid}-${Date.now()}.txt`);
  const target = path.join(root, 'target.txt');
  fs.writeFileSync(outside, 'SECRET');
  fs.writeFileSync(target, 'SAFE');
  if (!canCreateFileSymlink(root)) {
    fs.rmSync(outside, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
    t.skip('symlink creation is not available in this environment');
    return;
  }
  const originalOpen = fsp.open;
  let swapped = false;
  fsp.open = async function patchedOpen(file, flags, mode) {
    if (!swapped && path.resolve(String(file)) === target) {
      swapped = true;
      fs.rmSync(target, { force: true });
      fs.symlinkSync(outside, target, 'file');
    }
    return originalOpen.call(this, file, flags, mode);
  };
  try {
    await assert.rejects(
      readProjectFile(root, 'target.txt'),
      (err) => err.status === 400 && err.code === 'INVALID_FILE',
    );
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'SECRET');
  } finally {
    fsp.open = originalOpen;
    fs.rmSync(outside, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeProjectFile fallback refuses to follow a symlink swapped in before direct write', async (t) => {
  const root = tempDir('agentsplit-round3-write-race-');
  const outside = path.join(path.dirname(root), `outside-write-${process.pid}-${Date.now()}.txt`);
  const target = path.join(root, 'target.txt');
  fs.writeFileSync(outside, 'OUTSIDE');
  fs.writeFileSync(target, 'ORIGINAL');
  if (!canCreateFileSymlink(root)) {
    fs.rmSync(outside, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
    t.skip('symlink creation is not available in this environment');
    return;
  }
  const originalRename = fsp.rename;
  let swapped = false;
  fsp.rename = async function patchedRename(from, to) {
    if (!swapped && path.resolve(String(to)) === target) {
      swapped = true;
      fs.rmSync(target, { force: true });
      fs.symlinkSync(outside, target, 'file');
      throw Object.assign(new Error('simulated rename failure'), { code: 'EEXIST' });
    }
    return originalRename.call(this, from, to);
  };
  try {
    await assert.rejects(
      writeProjectFile(root, 'target.txt', 'NEW'),
      (err) => err.status === 500 && err.code === 'WRITE_FAILED',
    );
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'OUTSIDE');
  } finally {
    fsp.rename = originalRename;
    fs.rmSync(outside, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getIssueDetails paginates repository labels', async () => {
  const root = tempDir('agentsplit-round3-issue-labels-');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 5,
          title: 'Issue',
          state: 'OPEN',
          labels: [],
          assignees: [],
          body: '',
          comments: [],
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/labels')) {
      const page = Number(new URL(`http://x/${args[1]}`).searchParams.get('page') || 1);
      if (page === 1) {
        return {
          stdout: JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ name: `label-${index + 1}` }))),
          stderr: '',
        };
      }
      if (page === 2) return { stdout: JSON.stringify([{ name: 'label-101' }]), stderr: '' };
      throw new Error(`unexpected labels page ${page}`);
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getIssueDetails(repoDir, 5, { env: {}, run });
    assert.equal(result.repoLabels.length, 101);
    assert.equal(result.repoLabels[100], 'label-101');
    assert.equal(result.repoLabelsTruncated, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
