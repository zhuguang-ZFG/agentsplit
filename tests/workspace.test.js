import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listDirectories, discoverProjects, findGitRootUp, workspaceShortcuts } from '../src/workspace.js';

function makeTempTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-workspace-'));
  const mk = (rel) => {
    const full = path.join(root, rel);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };
  mk('home');
  mk('home/alpha/.git');
  mk('home/group/beta/.git');
  mk('home/group/plain');
  mk('home/group/node_modules/ignored/.git');
  mk('home/.hidden-repo/.git');
  mk('home/notes');
  mk('home/AppData/Local/ignored/.git');
  return root;
}

test('listDirectories marks git repos, sorts them first and reports parent/shortcuts', async () => {
  const root = makeTempTree();
  try {
    const home = path.join(root, 'home');
    const result = await listDirectories(home, { home, defaultCwd: home });
    assert.equal(result.path, home);
    assert.equal(result.parent, root);
    const names = result.directories.map((d) => d.name);
    assert.equal(names[0], 'alpha', 'git repos sort before plain folders');
    assert.ok(names.includes('group'));
    assert.ok(names.includes('notes'));
    assert.ok(!names.includes('AppData'));
    const alpha = result.directories.find((d) => d.name === 'alpha');
    assert.equal(alpha.isGit, true);
    assert.equal(alpha.path, path.join(home, 'alpha'));
    const notes = result.directories.find((d) => d.name === 'notes');
    assert.equal(notes.isGit, false);
    assert.ok(result.shortcuts.some((s) => s.name === '主目录' && s.path === path.resolve(home)));
    assert.ok(result.shortcuts.some((s) => s.path === path.resolve(home)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listDirectories expands ~ and rejects missing or non-directory paths', async () => {
  const root = makeTempTree();
  try {
    const home = path.join(root, 'home');
    const viaTilde = await listDirectories('~/group', { home, defaultCwd: home });
    assert.equal(viaTilde.path, path.join(home, 'group'));
    assert.ok(viaTilde.directories.some((d) => d.name === 'beta' && d.isGit));
    await assert.rejects(listDirectories(path.join(home, 'does-not-exist'), { home, defaultCwd: home }), (err) => err.status === 400);
    const file = path.join(home, 'notes', 'file.txt');
    fs.writeFileSync(file, 'x');
    await assert.rejects(listDirectories(file, { home, defaultCwd: home }), /不是目录/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discoverProjects finds git repos at depth 1 and 2 and skips ignored/hidden folders', async () => {
  const root = makeTempTree();
  try {
    const home = path.join(root, 'home');
    const result = await discoverProjects({ home, defaultCwd: path.join(home, 'notes'), env: {} });
    const paths = result.projects.map((p) => p.path);
    assert.ok(paths.includes(path.join(home, 'alpha')));
    assert.ok(paths.includes(path.join(home, 'group', 'beta')));
    const ignoredAppData = path.join(home, 'AppData');
    assert.ok(!paths.some((p) => p.includes('node_modules')));
    assert.ok(!paths.some((p) => p.includes('.hidden-repo')));
    assert.ok(!paths.some((p) => p === ignoredAppData || p.startsWith(`${ignoredAppData}${path.sep}`)));
    for (const project of result.projects) {
      assert.equal(project.isGit, true);
      assert.ok(project.name.length > 0);
    }
    const fallback = await discoverProjects({ home: path.join(home, 'notes'), defaultCwd: path.join(home, 'notes'), env: {} });
    assert.ok(fallback.projects.length >= 1);
    assert.equal(fallback.projects[0].path, path.join(home, 'notes'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discoverProjects honours AGENTSPLIT_PROJECT_ROOTS', async () => {
  const root = makeTempTree();
  try {
    const home = path.join(root, 'home');
    const extra = path.join(root, 'external');
    fs.mkdirSync(path.join(extra, 'gamma', '.git'), { recursive: true });
    const result = await discoverProjects({ home, defaultCwd: home, env: { AGENTSPLIT_PROJECT_ROOTS: extra } });
    assert.ok(result.projects.some((p) => p.path === path.join(extra, 'gamma')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRootUp walks up from a nested directory', () => {
  const root = makeTempTree();
  try {
    const nested = path.join(root, 'home', 'group', 'beta', 'src', 'deep');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(findGitRootUp(nested), path.join(root, 'home', 'group', 'beta'));
    assert.equal(findGitRootUp(path.join(root, 'home', 'notes')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workspaceShortcuts deduplicates and includes existing roots', () => {
  const shortcuts = workspaceShortcuts({ home: 'C:\\Users\\someone', defaultCwd: 'D:\\work\\app', platform: 'win32' });
  assert.ok(shortcuts.length >= 2);
  const paths = shortcuts.map((s) => s.path);
  assert.equal(new Set(paths).size, paths.length);
  const posix = workspaceShortcuts({ home: '/home/me', defaultCwd: '/work/app', platform: 'linux' });
  assert.equal(posix[0].path, '/');
  assert.ok(posix.some((s) => s.name === '默认目录'));
  assert.ok(posix.some((s) => s.name === '主目录'));
});
