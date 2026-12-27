import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { serializeFileMutation } from '../src/file-store.js';
import { writeProjectFile } from '../src/project-files.js';
import { handleCheckpoints } from '../src/checkpoints.js';
import { saveSessionIndex, loadSessionIndex, sessionEntryKey } from '../src/session-index.js';
import { routes as settingsRoutes } from '../src/features/settings-routes.js';
import { routes as teamSyncRoutes } from '../src/features/team-sync.js';
import { readSnippets, upsertSnippet } from '../src/snippets.js';
import { resolveWorkspaceSelection } from '../public/src/features/remote-files.js';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

test('saveSessionIndex keeps the richer cached entry for the same unchanged transcript', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-index-merge-'));
  try {
    const file = path.join(root, 'session-recall-index.json');
    const key = sessionEntryKey('Claude', path.join(root, 'session.jsonl'));
    const base = {
      tool: 'Claude', id: 'session-1', project: path.join(root, 'proj'),
      createdAt: 1000, updatedAt: 2000, size: 1000, mtimeMs: 5000,
    };
    const rich = {
      ...base, bytesRead: 1000, storedAt: 1,
      snippets: [{ role: 'user', text: 'full tail content that must survive' }],
    };
    const shorter = {
      ...base, bytesRead: 400, storedAt: 2,
      snippets: [{ role: 'user', text: 'partial' }],
    };
    await saveSessionIndex(file, { version: 1, revision: 1, entries: { [key]: rich } });
    await saveSessionIndex(file, { version: 1, revision: 2, entries: { [key]: shorter } });
    const loaded = await loadSessionIndex(file);
    assert.equal(loaded.entries[key].bytesRead, 1000);
    assert.equal(loaded.entries[key].snippets[0].text, 'full tail content that must survive');

    // A genuinely fuller read of the same unchanged source still updates.
    const fuller = { ...rich, bytesRead: 1000, snippets: [{ role: 'assistant', text: 'newer richer read' }], storedAt: 3 };
    await saveSessionIndex(file, { version: 1, revision: 3, entries: { [key]: fuller } });
    const after = await loadSessionIndex(file);
    assert.equal(after.entries[key].snippets[0].text, 'newer richer read');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('concurrent team-sync publish on two remotes persists one consistent key pair', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-team-sync-'));
  try {
    const configDir = path.join(root, 'config');
    await fsp.mkdir(configDir, { recursive: true });
    const remotes = [];
    for (const name of ['remote-a', 'remote-b']) {
      const dir = path.join(root, name);
      await fsp.mkdir(dir, { recursive: true });
      git(dir, 'init', '--bare', '-q');
      remotes.push(dir);
    }
    const publish = teamSyncRoutes.find((route) => route.path === '/api/team-sync/publish').handler;
    const call = (remote) => publish({
      body: { remote, branch: 'main', confirm: true, message: 'snapshot' },
      configDir,
      env: process.env,
    });
    const [first, second] = await Promise.all([call(remotes[0]), call(remotes[1])]);
    const stored = JSON.parse(await fsp.readFile(path.join(configDir, 'team-sync-key.json'), 'utf8'));
    const fingerprint = sha256(stored.publicKeyPem).slice(0, 32);
    assert.equal(first.fingerprint, fingerprint);
    assert.equal(second.fingerprint, fingerprint);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('checkpoint restore waits on the target file lock and does not clobber a concurrent save', async () => {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-cp-lock-')));
  const repo = path.join(root, 'repo');
  const configDir = path.join(root, 'config');
  await fsp.mkdir(repo, { recursive: true });
  const callCheckpoint = async (method, pathname, body = {}, query = '') => {
    let status = 0;
    let payload = null;
    await handleCheckpoints({
      pathname,
      method,
      url: new URL(`http://127.0.0.1${pathname}${query}`),
      req: {},
      res: { writableEnded: false },
      env: process.env,
      configDir,
      defaultCwd: repo,
      readJsonBody: async () => body,
      sendJson: (_res, code, data) => { status = code; payload = data; },
      onMutated: () => {},
    });
    return { status, payload };
  };
  const countCheckpointDirs = async () => {
    const storage = path.join(configDir, 'checkpoints-v1');
    const keys = await fsp.readdir(storage).catch(() => []);
    let total = 0;
    for (const key of keys) {
      const entries = await fsp.readdir(path.join(storage, key), { withFileTypes: true }).catch(() => []);
      total += entries.filter((entry) => entry.isDirectory()).length;
    }
    return total;
  };
  try {
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    await fsp.writeFile(path.join(repo, 'a.txt'), 'base\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-m', 'init');

    await fsp.writeFile(path.join(repo, 'a.txt'), 'checkpoint\n');
    const created = await callCheckpoint('POST', '/api/checkpoints', { path: repo, label: 'cp1' });
    assert.equal(created.status, 201);
    const id = created.payload.checkpoint.id;

    await fsp.writeFile(path.join(repo, 'a.txt'), 'latest\n');
    const diff = await callCheckpoint('GET', '/api/checkpoints/diff', {}, `?path=${encodeURIComponent(repo)}&id=${id}`);
    assert.equal(diff.status, 200);
    const change = diff.payload.changes.find((item) => item.path === 'a.txt');
    assert.ok(change?.currentHash);
    const preview = { 'a.txt': change.currentHash };
    const latestHash = sha256('latest\n');

    const absA = path.join(repo, 'a.txt');
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const holding = serializeFileMutation(absA, () => gate);
    let restoreDone = false;
    const restorePromise = callCheckpoint('POST', '/api/checkpoints/restore', {
      path: repo, id, files: ['a.txt'], preview,
    }).then((result) => { restoreDone = true; return result; });
    // Wait until restore has saved its pre-restore safety checkpoint and is
    // blocked on the per-file lock held above.
    const deadline = Date.now() + 8000;
    while ((await countCheckpointDirs()) < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(await countCheckpointDirs(), 2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(restoreDone, false, 'restore must wait for the target file lock');

    const saving = writeProjectFile(repo, 'a.txt', 'concurrent\n', { expectedHash: latestHash });
    releaseGate();
    await holding;
    const restored = await restorePromise;
    assert.equal(restored.status, 200);
    await assert.rejects(saving, (err) => err?.code === 'FILE_CHANGED' && err?.status === 409);
    assert.equal(await fsp.readFile(absA, 'utf8'), 'checkpoint\n');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('config import rollback keeps concurrent edits made before its writes', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-import-race-'));
  const configDir = path.join(root, 'config');
  const settingsFile = path.join(configDir, 'settings.json');
  const snippetsFile = path.join(configDir, 'snippets.json');
  const templateFile = path.join(configDir, 'templates.json');
  await fsp.mkdir(configDir, { recursive: true });
  const handler = settingsRoutes.find(
    (route) => route.method === 'POST' && route.path === '/api/config/import',
  ).handler;
  let runtimeCalls = 0;
  let concurrentEdit = null;
  try {
    await assert.rejects(
      handler({
        settingsFile,
        snippetsFile,
        templateFile,
        body: {
          mode: 'merge',
          config: {
            app: 'AgentSplit',
            version: 1,
            settings: { notificationsEnabled: false },
            snippets: [{ id: 'sn_import', title: 'Imported', command: 'echo import' }],
            templates: [{ name: 'Template', layout: { type: 'leaf', adapterId: 'shell' } }],
          },
        },
        applySettingsToRuntime: () => {
          runtimeCalls += 1;
          if (runtimeCalls !== 1) return;
          // Simulate another request updating snippets after this import's
          // preflight but before the import reaches its snippets write.
          concurrentEdit = upsertSnippet(snippetsFile, {
            id: 'sn_concurrent', title: 'Concurrent', command: 'echo concurrent',
          });
          fs.writeFileSync(templateFile, '{not json');
        },
      }),
      (error) => error?.code === 'TEMPLATES_CORRUPT' && !error.rollbackSkipped,
    );
    assert.ok(concurrentEdit);
    await concurrentEdit;
    const snippets = await readSnippets(snippetsFile, { strict: true });
    assert.deepEqual(snippets.map((item) => item.id), ['sn_concurrent']);
    await assert.rejects(fsp.access(settingsFile));
    assert.equal(await fsp.readFile(templateFile, 'utf8'), '{not json');
  } finally {
    await concurrentEdit?.catch?.(() => {});
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('checkpoint working-file reads reject a symlink swapped in before open', async (t) => {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-cp-symlink-')));
  const repo = path.join(root, 'repo');
  const configDir = path.join(root, 'config');
  const outside = path.join(root, 'outside.txt');
  await fsp.mkdir(repo, { recursive: true });
  try {
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    await fsp.writeFile(path.join(repo, 'a.txt'), 'base\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-m', 'init');
    await fsp.writeFile(path.join(repo, 'a.txt'), 'changed\n');
    await fsp.writeFile(outside, 'SECRET\n');
    const probe = path.join(repo, '.symlink-probe');
    try {
      await fsp.symlink(outside, probe, 'file');
      await fsp.rm(probe, { force: true });
    } catch {
      t.skip('symlink creation is not available in this environment');
      return;
    }
    const target = path.join(repo, 'a.txt');
    const originalOpen = fsp.open;
    let swapped = false;
    fsp.open = async function patchedOpen(file, flags, mode) {
      if (!swapped && path.resolve(String(file)) === target) {
        swapped = true;
        await fsp.rm(target, { force: true });
        await fsp.symlink(outside, target, 'file');
      }
      return originalOpen.call(this, file, flags, mode);
    };
    try {
      let status = 0;
      let payload = null;
      await handleCheckpoints({
        pathname: '/api/checkpoints',
        method: 'POST',
        url: new URL('http://127.0.0.1/api/checkpoints'),
        req: {},
        res: { writableEnded: false },
        env: process.env,
        configDir,
        defaultCwd: repo,
        readJsonBody: async () => ({ path: repo, label: 'cp' }),
        sendJson: (_res, code, data) => { status = code; payload = data; },
        onMutated: () => {},
      });
      assert.equal(swapped, true);
      assert.equal(status, 400);
      assert.equal(payload.code, 'UNSAFE_PATH');
      let listStatus = 0;
      let listPayload = null;
      await handleCheckpoints({
        pathname: '/api/checkpoints',
        method: 'GET',
        url: new URL(`http://127.0.0.1/api/checkpoints?path=${encodeURIComponent(repo)}`),
        req: {},
        res: { writableEnded: false },
        env: process.env,
        configDir,
        defaultCwd: repo,
        readJsonBody: async () => ({}),
        sendJson: (_res, code, data) => { listStatus = code; listPayload = data; },
        onMutated: () => {},
      });
      assert.equal(listStatus, 200);
      assert.deepEqual(listPayload.checkpoints, []);
      assert.equal(await fsp.readFile(outside, 'utf8'), 'SECRET\n');
    } finally {
      fsp.open = originalOpen;
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('resolveWorkspaceSelection preserves user choice during refresh and selects a newly created workspace', () => {
  const workspaces = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  // Refresh of A completes after the user switched to B: B must stay selected.
  assert.deepEqual(
    resolveWorkspaceSelection({ workspaces, selectedAtStart: 'a', selectedNow: 'b', keepId: 'a' }),
    { targetId: 'b', userChanged: true, selectionChanged: false },
  );
  // Creating C while A remained selected switches to C and resets the editor.
  assert.deepEqual(
    resolveWorkspaceSelection({ workspaces, selectedAtStart: 'a', selectedNow: 'a', keepId: 'c' }),
    { targetId: 'c', userChanged: false, selectionChanged: true },
  );
  // Plain refresh keeps the current workspace selected.
  assert.deepEqual(
    resolveWorkspaceSelection({ workspaces, selectedAtStart: 'a', selectedNow: 'a', keepId: 'a' }),
    { targetId: 'a', userChanged: false, selectionChanged: false },
  );
  // Deleted selection falls back to the first available workspace.
  assert.deepEqual(
    resolveWorkspaceSelection({ workspaces: [{ id: 'a' }], selectedAtStart: 'b', selectedNow: 'b', keepId: 'b' }),
    { targetId: 'a', userChanged: false, selectionChanged: true },
  );
});
