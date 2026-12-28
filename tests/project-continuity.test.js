import { parseProgramStatus, programStatusMeta } from '../src/program-status.js';
import { agentHints, claimedConflicts } from '../public/src/agent-hints.js';
import { screenHints } from '../src/program-status.js';

test('local terminal hints expire independently and explicit reports take priority', () => {
  const first = screenHints('│ 5h limit: [██ ] 8% left (resets 15:00) │\n● Update(src/a.js)', null, 1000);
  const pane = { running: true, screenHints: first };
  assert.deepEqual(agentHints(pane, 2000), { quota: 8, file: 'src/a.js' });
  pane.screenHints = screenHints('剩余额度：8%\n• Edited src/b.js (+1 -2)', first, 120000);
  assert.deepEqual(agentHints(pane, 121000), { file: 'src/b.js' });
  pane.programStatus = { updatedAt: 120000, hints: { file: 'c.js', quota: 0 } };
  assert.deepEqual(agentHints(pane, 121000), { quota: 0, file: 'c.js' });
  pane.running = false;
  assert.deepEqual(agentHints(pane, 121000), {});
  assert.equal(screenHints('Editing ../unsafe\nWrite(/etc/foo)\nQuota remaining: 101%\n50% context left'), null);
});
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectBrief, knowledgeDraft } from '../public/src/project-brief.js';
import { recommendInWorkspace } from '../public/src/task-recommendation.js';
import { createKnowledgeDocument, updateKnowledgeDocument, knowledgeHistory } from '../src/capabilities/knowledge-base.js';
import { importRemoteNodes } from '../src/remote-node-import.js';
import { planWorkspaceImport, listRemoteWorkspaces } from '../src/remote-workspaces.js';
import { getRemoteJob, listRemoteJobs } from '../src/remote-jobs.js';
import { syncRemoteWorkspace } from '../src/remote-sync.js';
import { listProjectTree } from '../src/project-files.js';

function temp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'continuity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('import preview detects stale sources, concurrent edits and partial validation failures', async (t) => {
  const configDir = temp(t);
  const filePath = path.join(configDir, 'nodes.json');
  const sshConfigPath = path.join(configDir, 'ssh');
  const file = path.join(configDir, 'remote-workspaces.json');
  const input = { configDir, filePath, sshConfigPath };
  fs.writeFileSync(filePath, JSON.stringify({ schemaVersion: 1, nodes: [{ id: 'a', sshAlias: 'a' }] }));
  fs.writeFileSync(sshConfigPath, 'Host a\n  HostName example.com\n');
  const plan = await importRemoteNodes({ ...input, preview: true });
  assert.equal(plan.imported, 1);
  assert.equal(fs.existsSync(file), false);
  fs.appendFileSync(sshConfigPath, '# changed');
  await assert.rejects(importRemoteNodes({ ...input, expectedSource: plan.source }), { code: 'IMPORT_CHANGED' });
  await assert.rejects(planWorkspaceImport(file, {}, (_, save) => {
    save({ name: 'a', remote: { kind: 'ssh', host: 'example.com' } });
    save(null);
  }), { code: 'INVALID_WORKSPACE' });
  assert.equal((await listRemoteWorkspaces(file)).workspaces.length, 0);
  await importRemoteNodes(input);
  await assert.rejects(importRemoteNodes({ ...input, expectedRevision: plan.revision }), { code: 'WORKSPACE_CHANGED' });
});

test('finished job metadata replays after restart without running commands', (t) => {
  const root = temp(t);
  const id = 'rj_12345678';
  const file = path.join(root, 'remote-jobs', id + '.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ id, status: 'running' }));
  fs.writeFileSync(file + '.pending', JSON.stringify({ id, status: 'done', ok: true }));
  assert.equal(listRemoteJobs(root).length, 1);
  assert.equal(getRemoteJob(root, id).status, 'done');
  assert.equal(fs.existsSync(file + '.pending'), false);
  assert.equal(JSON.parse(fs.readFileSync(file)).ok, true);
});

test('remote checkout replacement invalidates the old temporary marker', async (t) => {
  const configDir = temp(t);
  const localPath = path.join(configDir, 'project');
  fs.mkdirSync(localPath);
  fs.writeFileSync(path.join(localPath, 'a'), 'x');
  let marker, present;
  const sync = () => syncRemoteWorkspace({ configDir, localPath, remotePath: '/home/test/repo', source: 'worktree',
    workspace: { id: 'test', remote: { kind: 'ssh', host: 'example.invalid' } } }, async (_, script) => {
    if (script.includes('cat --')) {
      assert.ok(script.includes('[ -d ' + "'/home/test/repo/.agentsplit-sync-" + marker + "' ]"));
      return { ok: true, stdout: present ? marker : '' };
    }
    marker = script.match(/'([a-f0-9]{24})' >/)[1];
    assert.ok(script.includes("mkdir -- '/home/test/repo/.agentsplit-sync-" + marker + "'"));
    present = true;
    return { ok: true };
  });
  await sync();
  assert.equal((await sync()).skipped, true);
  present = false;
  assert.equal((await sync()).skipped, false);
});

test('history is opt-in, bounded and guarded by the current document hash', async (t) => {
  const input = { configDir: temp(t), env: {}, relPath: 'doc.md' };
  let doc = await createKnowledgeDocument({ ...input, content: 'first' });
  doc = await updateKnowledgeDocument({ ...input, expectedHash: doc.hash, content: 'next' });
  assert.deepEqual((await knowledgeHistory(input)).versions, []);
  const old = doc.hash;
  for (let i = 0; i < 7; i++) doc = await updateKnowledgeDocument({ ...input, keepHistory: true, expectedHash: doc.hash, content: 'v' + i });
  await assert.rejects(updateKnowledgeDocument({ ...input, expectedHash: old, content: 'stale', keepHistory: true }), { code: 'KNOWLEDGE_CONFLICT' });
  const { versions } = await knowledgeHistory(input);
  assert.equal(versions.length, 5);
  assert.equal(versions[0].markdown.trim(), 'v5');
  await knowledgeHistory({ ...input, clear: true });
  assert.deepEqual((await knowledgeHistory(input)).versions, []);
});

test('brief detects replaced panes, unresolved dependencies and review work', () => {
  const task = { title: 'fix', id: 'a', status: 'in_progress', paneId: 'x', paneCreatedAt: '1', dependencies: ['b'] };
  const done = { title: 'done', status: 'done', reviews: [{ summary: 'checked', findings: [{ text: 'issue' }] }] };
  const result = projectBrief([task, done], [{ path: 'a.js' }], [{ id: 'x', running: true, createdAt: 2 }]);
  for (const text of ['核对窗格', '依赖', '待复审', 'a.js']) assert.ok(result.summary.includes(text));
  assert.ok(knowledgeDraft(done).includes('issue'));
});

test('review evidence ranks eligible peers below explicit agent choice', () => {
  const task = { id: 'now', title: 'fix', projectPath: '/repo' };
  const past = Array.from({ length: 3 }, (_, i) => ({ ...task, id: String(i), agentId: 'b', status: 'done', reviews: [{ verdict: 'approved' }] }));
  const panes = ['a', 'b'].map((id) => ({ id, agent: { id, source: 'process' }, status: 'idle', running: true, cwd: '/repo' }));
  const choose = () => recommendInWorkspace(task, past, panes, { samePath: (a, b) => a === b }, { worktrees: [] }).pane.id;
  assert.equal(choose(), 'b');
  task.agentId = 'a';
  assert.equal(choose(), 'a');
  panes[0].inputLocked = true;
  assert.equal(choose(), 'b');
});

test('tree pages preserve directory priority, truncation and file sizes', async (t) => {
  const root = temp(t);
  fs.mkdirSync(path.join(root, 'z'));
  fs.writeFileSync(path.join(root, 'b'), '22');
  fs.writeFileSync(path.join(root, 'a'), '1');
  const page = await listProjectTree(root, { limit: 2 });
  assert.equal(page.truncated, true);
  assert.deepEqual(page.entries.map((e) => e.name), ['z', 'a']);
  assert.equal(page.entries[1].size, 1);
});

test('advisory file claims expire and cannot cross working directories', () => {
  const parse = (file) => parseProgramStatus('state=working:context=93:quota=0:file=' + Buffer.from(file).toString('base64'));
  const report = parse('src/main.js');
  assert.deepEqual(report.hints, { context: 93, quota: 0, file: 'src/main.js' });
  assert.equal(parse('../file').hints.file, undefined);
  const panes = [1, 2].map((id) => ({ id, cwd: '/a', running: true, status: 'working', agent: {},
    programStatus: programStatusMeta({ ...report, rawState: report.state, receivedAt: 1000 }) }));
  assert.equal(claimedConflicts(panes, 2000).length, 1);
  assert.equal(claimedConflicts(panes, 121000).length, 0);
  panes[0].cwd = '/b';
  assert.equal(claimedConflicts(panes, 2000).length, 0);
});
