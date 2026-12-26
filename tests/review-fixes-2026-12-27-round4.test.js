import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyUnifiedPatch } from '../src/capabilities/apply-patch.js';
import { serializeFileMutation } from '../src/file-store.js';
import { writeSettings } from '../src/settings.js';
import { importSnippets } from '../src/snippets.js';
import { importTemplates } from '../src/templates.js';
import { mergeRef } from '../src/git-changes.js';

test('applyUnifiedPatch rollback keeps a concurrently modified earlier file', async () => {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-patch-rollback-')));
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  await fsp.writeFile(a, 'old-a\n');
  await fsp.writeFile(b, 'old-b\n');
  const diff = [
    '--- a/a.txt', '+++ b/a.txt', '@@ -1,1 +1,1 @@', '-old-a', '+new-a',
    '--- a/b.txt', '+++ b/b.txt', '@@ -1,1 +1,1 @@', '-old-b', '+new-b', '',
  ].join('\n');

  // Hold b.txt's mutation lock so the patch writes a.txt and then waits on b.
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const hold = serializeFileMutation(b, () => gate);
  const applying = applyUnifiedPatch({ root, diff });
  const deadline = Date.now() + 3000;
  while ((await fsp.readFile(a, 'utf8')) !== 'new-a\n') {
    if (Date.now() > deadline) throw new Error('patch did not write a.txt in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // Another writer changes both files while the patch is about to write b.txt.
  await fsp.writeFile(a, 'concurrent-a\n');
  await fsp.writeFile(b, 'concurrent-b\n');
  releaseGate();
  await hold;
  await assert.rejects(applying, (err) => err.code === 'PATCH_CONFLICT' && err.rollbackSkipped?.includes('a.txt'));
  assert.equal(await fsp.readFile(a, 'utf8'), 'concurrent-a\n');
  assert.equal(await fsp.readFile(b, 'utf8'), 'concurrent-b\n');
  await fsp.rm(root, { recursive: true, force: true });
});

test('writeSettings/importSnippets/importTemplates report exact persisted bytes for rollback checks', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentsplit-import-bytes-'));
  try {
    const settingsFile = path.join(dir, 'settings.json');
    let persistedSettings = null;
    await writeSettings(settingsFile, { terminalFontSize: 15 }, { onPersisted: (value) => { persistedSettings = value; } });
    assert.ok(persistedSettings && typeof persistedSettings === 'object');
    assert.equal(await fsp.readFile(settingsFile, 'utf8'), `${JSON.stringify(persistedSettings, null, 2)}\n`);

    const snippetsFile = path.join(dir, 'snippets.json');
    let persistedSnippets = null;
    await importSnippets(snippetsFile, [{ id: 's1', title: 'T', command: 'echo 1' }], {
      onPersisted: (value) => { persistedSnippets = value; },
    });
    assert.ok(persistedSnippets?.snippets?.length === 1);
    assert.equal(await fsp.readFile(snippetsFile, 'utf8'), `${JSON.stringify(persistedSnippets, null, 2)}\n`);

    const templatesFile = path.join(dir, 'templates.json');
    let persistedTemplates = null;
    await importTemplates(templatesFile, [{
      name: 'Shell',
      layout: { type: 'leaf', adapterId: 'shell', cwd: dir },
    }], { onPersisted: (value) => { persistedTemplates = value; } });
    assert.ok(persistedTemplates?.templates?.length === 1);
    assert.equal(await fsp.readFile(templatesFile, 'utf8'), `${JSON.stringify(persistedTemplates, null, 2)}\n`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('mergeRef serializes the same repository across subdirectory paths', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-merge-lock-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  try {
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    git('add', '-A');
    git('commit', '-m', 'init');
    const baseHead = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'feat');
    fs.writeFileSync(path.join(repo, 'feat.txt'), 'feat\n');
    git('add', '-A');
    git('commit', '-m', 'feat');
    git('checkout', 'main');
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);

    const outcomes = await Promise.allSettled([
      mergeRef(repo, 'feat', { expectedHead: baseHead }),
      mergeRef(sub, 'feat', { expectedHead: baseHead }),
    ]);
    const fulfilled = outcomes.filter((item) => item.status === 'fulfilled');
    const rejected = outcomes.filter((item) => item.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'HEAD_CHANGED');
    assert.notEqual(git('rev-parse', 'HEAD'), baseHead);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
