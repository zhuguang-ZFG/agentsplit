import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKnowledgeDocument, renameKnowledgeDocument } from '../src/capabilities/knowledge-base.js';
import { syncRemoteWorkspace } from '../src/remote-sync.js';
import { commands } from '../public/src/features/merge-desk.js';
import { createAutomationService } from '../src/automation.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rename preserves external source edits made after copying', async (t) => {
  const knowledgeDir = tempDir(t);
  const source = { knowledgeDir, relPath: 'a.md', content: 'before' };
  const doc = await createKnowledgeDocument(source);
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    await copy(...args);
    fs.writeFileSync(args[0], 'external');
  });
  await assert.rejects(renameKnowledgeDocument({ ...source, newPath: 'b.md', expectedHash: doc.hash }), { code: 'KNOWLEDGE_CONFLICT' });
  assert.deepEqual(fs.readdirSync(knowledgeDir), ['a.md']);
  assert.equal(fs.readFileSync(path.join(knowledgeDir, 'a.md'), 'utf8'), 'external');
});

test('rename never removes a replacement created at the original path during cleanup', async (t) => {
  const knowledgeDir = tempDir(t);
  const source = { knowledgeDir, relPath: 'a.md', content: 'before' };
  const doc = await createKnowledgeDocument(source);
  const unlink = fs.promises.unlink;
  t.mock.method(fs.promises, 'unlink', async (file) => {
    fs.writeFileSync(path.join(knowledgeDir, 'a.md'), 'new');
    return unlink(file);
  });
  await renameKnowledgeDocument({ ...source, newPath: 'b.md', expectedHash: doc.hash });
  assert.equal(fs.readFileSync(path.join(knowledgeDir, 'a.md'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(knowledgeDir, 'b.md'), 'utf8'), 'before');
});

function workspaceSync(t) {
  const configDir = tempDir(t);
  const localPath = path.join(configDir, 'project');
  fs.mkdirSync(localPath);
  const workspace = { id: 'sync', remote: { kind: 'ssh', host: 'example.invalid' } };
  const options = { workspace, configDir, localPath, remotePath: '/home/test/project', source: 'worktree' };
  const remote = { marker: '', scripts: [], fail: false };
  const sync = () => syncRemoteWorkspace(options, async (_, script) => {
    if (script.includes('cat --')) return { ok: true, stdout: remote.marker };
    remote.scripts.push(script);
    const ids = [...script.matchAll(/'(pending-[a-f0-9]+|[a-f0-9]{24})' >/g)].map((match) => match[1]);
    remote.marker = ids.find((id) => id.startsWith('pending-')) || '';
    if (remote.fail) return { ok: false, code: 1, stderr: 'interrupted' };
    remote.marker = ids.at(-1);
    return { ok: true };
  });
  return { localPath, file: (name) => path.join(localPath, name), sync, remote };
}

for (const incremental of [false, true]) {
  test('worktree changes during archive reject stale ' + (incremental ? 'incremental' : 'full') + ' uploads', async (t) => {
    const { localPath, file, sync, remote } = workspaceSync(t);
    fs.writeFileSync(file('a'), 'initial');
    if (incremental) await sync();
    fs.writeFileSync(file('a'), 'version1');
    const read = fs.readdirSync;
    let scans = 0;
    t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      if (dir === localPath && ++scans === 2) fs.writeFileSync(file('a'), 'version2');
      return read(dir, ...args);
    });
    await assert.rejects(sync(), { code: 'REMOTE_SYNC_SOURCE_CHANGED' });
    assert.equal(remote.scripts.length, Number(incremental));
    assert.equal((await sync()).skipped, false);
    assert.equal((await sync()).skipped, true);
  });
}

test('full upload without a usable manifest can retry after interruption', async (t) => {
  const { localPath, file, sync, remote } = workspaceSync(t);
  fs.writeFileSync(file('a'), 'initial');
  const read = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === localPath) throw new Error('manifest unavailable');
    return read(dir, ...args);
  });
  assert.equal((await sync()).ok, true);
  remote.fail = true;
  assert.equal((await sync()).ok, false);
  assert.equal(remote.marker, '');
  remote.fail = false;
  assert.equal((await sync()).ok, true);
});

test('an interrupted upload without deletes still recovers deletions on retry', async (t) => {
  const { file, sync, remote } = workspaceSync(t);
  fs.writeFileSync(file('a'), 'initial');
  await sync();
  const marker = remote.marker;
  fs.writeFileSync(file('a'), 'changed');
  remote.fail = true;
  assert.equal((await sync()).ok, false);
  assert.equal(remote.marker, 'pending-' + marker);
  remote.fail = false;
  fs.unlinkSync(file('a'));
  assert.equal((await sync()).deletedFiles, 1);
  assert.ok(remote.scripts.at(-1).includes("ag_safe_rm 'a'"));
  assert.equal((await sync()).skipped, true);
});

test('worktree manifests track names inherited from Object.prototype', async (t) => {
  const { file, sync, remote } = workspaceSync(t);
  for (const name of ['constructor', '__proto__']) fs.writeFileSync(file(name), 'v1');
  await sync();
  fs.unlinkSync(file('constructor'));
  fs.writeFileSync(file('__proto__'), 'v2');
  const result = await sync();
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.changedFiles, 1);
  assert.ok(remote.scripts.at(-1).includes("ag_safe_rm 'constructor'"));
  assert.equal((await sync()).skipped, true);
});

async function checkSaveRefresh(failRefresh) {
  const controls = {};
  const querySelector = (id) => (controls[id] ??= { value: '' });
  const side = { exists: true, content: 'original' };
  const conflicts = ['A', 'B'].map((file) => ({ file, hash: file, base: side, working: side, ours: side, theirs: side }));
  const pending = Promise.withResolvers();
  const select = querySelector('#md-file');
  Object.defineProperty(select, 'innerHTML', { set(html) { this.value = html.includes('"A"') ? 'A' : 'B'; } });
  let reads = 0;
  await commands(() => ({
    openModal: ({ onMount }) => onMount({ querySelector }), modalHeader: () => '', esc: String,
    apiFetch: async (url) => {
      if (url.endsWith('/resolve')) return pending.promise;
      reads++;
      if (failRefresh && reads === 2) throw new Error('offline');
      return { path: 'repo', conflicts: [...conflicts] };
    },
  }))[0].run();
  const editor = controls['#md-working'];
  editor.value = 'submitted';
  const save = controls['#md-save'].onclick();
  assert.equal(editor.readOnly, true);
  assert.equal(controls['#md-use-ours'].disabled, true);
  select.value = 'B';
  select.onchange();
  assert.equal(editor.readOnly, false);
  select.value = 'A';
  select.onchange();
  assert.equal(editor.readOnly, true);
  assert.equal(editor.value, 'submitted');
  await controls['#md-refresh'].onclick();
  assert.equal(reads, 1);
  conflicts.shift();
  pending.resolve({ conflictCount: 1 });
  await save;
  assert.equal(reads, 2);
  if (failRefresh) {
    assert.equal(editor.readOnly, true);
    assert.equal(controls['#md-save'].disabled, true);
    assert.match(controls['#md-error'].textContent, /已暂存/);
    await controls['#md-refresh'].onclick();
    assert.equal(reads, 3);
  }
  assert.equal(select.value, 'B');
  assert.equal(editor.readOnly, false);
}

test('saving freezes only the submitted editor and coalesces refresh until the write settles', () => checkSaveRefresh(false));
test('staged editor stays locked until a failed refresh is retried', () => checkSaveRefresh(true));

for (const persistent of [false, true]) {
  test('queued rule read ' + (persistent ? 'fails explicitly after bounded retries' : 'recovers without duplicate actions'), async (t) => {
    const configDir = tempDir(t);
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    let calls = 0;
    const service = await createAutomationService({ configDir, autoStart: false, callbacks: {
      async notify() { calls++; entered.resolve(); await gate.promise; },
    } });
    const type = 'task.completed';
    await service.createRule({ name: 'sample', enabled: true, trigger: { type: 'event', event: type }, actions: [{ type: 'notify', title: 'sample' }] });
    const send = (taskId) => service.ingestEvent({ type, taskId });
    const first = send('t1');
    await entered.promise;
    assert.equal((await send('t2')).results[0].status, 'queued');
    const get = service.store.getRule;
    let attempts = 0;
    service.store.getRule = async (id) => {
      attempts++;
      if (persistent || attempts === 1) throw new Error('temporary read failure');
      return get(id);
    };
    gate.resolve();
    await first;
    await service.whenIdle();
    assert.equal(calls, persistent ? 1 : 2);
    if (persistent) assert.equal(attempts, 3);
    const repeated = (await send('t2')).results[0];
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.reason, persistent ? 'failed' : 'done');
    if (persistent) assert.match(repeated.entry.error, /temporary read failure/);
    await service.stop();
  });
}
