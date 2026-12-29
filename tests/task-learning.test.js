import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enrichDispatch } from '../src/capabilities/task-context.js';
import { projectHintFile } from '../src/agent-mcp-config.js';
import { recordVerificationExperience } from '../src/capabilities/experience.js';
import { listMemoryEntries, rememberMemory } from '../src/capabilities/memory-store.js';
import { createKnowledgeDocument, searchKnowledge, learningFolder, buildKnowledgeDigestSync, readKnowledgeCorpus } from '../src/capabilities/knowledge-base.js';

function fixture(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-learning-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const projectPath = path.join(configDir, 'project');
  const env = { AGENTSPLIT_KNOWLEDGE_DIR: path.join(configDir, 'notes') };
  const options = { configDir, env, projectPath };
  const check = { command: 'npm test', ok: true, exitCode: 0, outputTail: 'do not copy raw logs' };
  const record = (extra = {}) => recordVerificationExperience({ ...options, result: { ok: true, checks: [check] }, ...extra });
  return { options, check, record };
}

test('project launch hints omit private fields and notes superseded by failed checks', async (t) => {
  const { options, record, check } = fixture(t);
  const hint = () => fs.readFileSync(projectHintFile({ ...options, spec: {}, cliPath: 'test-cli' }), 'utf8');
  await rememberMemory({ ...options, text: 'migration token=short' });
  await createKnowledgeDocument({ ...options, relPath: 'private.md', content: '# migration password=short' });
  await createKnowledgeDocument({ ...options, relPath: 'guide.md', content: '# Migration guide' });
  const first = await record({ title: 'migration' });
  const { knowledgePath: relPath } = first;
  assert.ok(relPath);
  assert.match(fs.readFileSync(path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, relPath), 'utf8'), /npm test/);
  assert.ok(hint().includes(relPath));
  await record({ title: 'migration', result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] } });
  const updated = hint();
  assert.ok(!updated.includes(relPath));
  assert.doesNotMatch(updated, /token=short|password=short|private\.md/);
  assert.match(updated, /Migration guide/);
  assert.match(updated, /验证失败/);
  assert.equal((await searchKnowledge(options)).total, 3);
});

test('out-of-order verification results cannot replace a newer failure or success', async (t) => {
  const { record, options, check } = fixture(t);
  const failed = { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] };
  await record({ startedAt: 200, result: failed });
  assert.equal((await record({ startedAt: 100 })).recorded, false);
  assert.equal((await listMemoryEntries(options)).entries[0].kind, 'failed-attempt');
  const latest = await record({ startedAt: 400 });
  assert.equal((await record({ startedAt: 300, result: failed })).recorded, false);
  const current = (await listMemoryEntries(options)).entries[0];
  assert.deepEqual(current.verification, latest.entry.verification);
});

test('verification preserves quoted spaces and compares exact commands', async (t) => {
  const { options, record, check } = fixture(t);
  const command = 'npm test -- "a  b"';
  const result = { ok: true, checks: [{ ...check, command }] };
  assert.equal((await record({ commands: ['npm test -- "a b"'], result })).recorded, false);
  const saved = await record({ commands: [command], result });
  assert.ok(saved.entry.text.includes(command));
  assert.ok(saved.knowledgePath);
  assert.ok(fs.readFileSync(path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, saved.knowledgePath), 'utf8').includes(command));
  assert.equal((await record({ result: { ok: true, checks: [{ ...check, command: 'npm\ntest' }] } })).recorded, false);
});

test('launch and dispatch retain literal spaces in verification commands', async (t) => {
  const { options, record, check } = fixture(t);
  const command = 'npm test -- "migration  task"';
  await record({ result: { ok: true, checks: [{ ...check, command }] } });
  const hint = fs.readFileSync(projectHintFile({ ...options, spec: {}, cliPath: 'test-cli' }), 'utf8');
  const [prompt] = await enrichDispatch(options.configDir, options.env, [options], [{ prompt: 'migration' }]);
  assert.match(hint, /migration  task/);
  assert.match(prompt, /migration  task/);
});

test('trimmed verification failures update memory without deleting saved notes', async (t) => {
  const { options, record, check } = fixture(t);
  const initial = await record();
  const failed = await record({ commands: ['  npm test  '], result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] } });
  assert.equal(failed.entry?.id, initial.entry.id);
  assert.equal(failed.entry?.kind, 'failed-attempt');
  assert.ok(fs.existsSync(path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, initial.knowledgePath)));
});

test('learned paths isolate projects and suppress superseded notes', async (t) => {
  const { options, record, check } = fixture(t);
  const first = await record({ title: 'migration' });
  const { knowledgePath: relPath } = first;
  fs.writeFileSync(path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, relPath), '# migration approved\n');
  const other = { ...options, projectPath: options.projectPath + '-other' };
  const send = (task) => enrichDispatch(options.configDir, options.env, [task], [{ prompt: 'migration' }]);
  assert.match((await send(options))[0], /approved/);
  assert.doesNotMatch((await send(other))[0], /approved/);
  assert.doesNotMatch(buildKnowledgeDigestSync(other), /approved/);
  const failure = await record({ title: 'migration', result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] } });
  assert.doesNotMatch((await send(options))[0], /approved/);
  assert.doesNotMatch(buildKnowledgeDigestSync({ ...options, failedKeys: [failure.entry.verification.key] }), /approved/);
});

test('identical rechecks keep one note and preserve manual edits', async (t) => {
  const { options, record } = fixture(t);
  const first = await record({ summary: 'migration plan' });
  assert.ok(first.knowledgePath);
  const file = path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, first.knowledgePath);
  fs.writeFileSync(file, '# migration plan\n');
  const repeated = await record({ summary: 'migration plan' });
  assert.equal(repeated.knowledgePath, first.knowledgePath);
  const background = await record();
  assert.equal(background.knowledgePath, first.knowledgePath);
  assert.equal(fs.readFileSync(file, 'utf8'), '# migration plan\n');
  assert.equal((await listMemoryEntries(options)).entries.length, 1);
});

test('batch recall isolates projects, handles Chinese, omits secrets and preserves single-line prompts', async (t) => {
  const { options } = fixture(t);
  const { configDir, env, projectPath } = options;
  const other = projectPath + '-other';
  await rememberMemory({ ...options, text: '数据库迁移先备份' });
  await rememberMemory({ ...options, text: '数据库 token=short' });
  await createKnowledgeDocument({ ...options, relPath: 'sql.md', content: '# 数据库\u001b指南\nprivate body' });
  await createKnowledgeDocument({ ...options, relPath: learningFolder(other) + '/other.md', content: '# 数据库跨工程' });
  const tasks = [projectPath, other].map((p) => ({ title: '修复数据库迁移', projectPath: p }));
  const items = tasks.map(() => ({ prompt: 'go' }));
  const [first, second] = await enrichDispatch(configDir, env, tasks, items);
  assert.match(first, /sql.md/);
  assert.match(first, /先备份/);
  assert.doesNotMatch(first, /跨工程|token|private body|[\p{Cc}\p{Cf}]/u);
  assert.match(second, /跨工程/);
  assert.doesNotMatch(buildKnowledgeDigestSync(options), /跨工程/);
  assert.match(buildKnowledgeDigestSync({ ...options, projectPath: other }), /跨工程/);
  assert.doesNotMatch(second, /先备份/);
  env.AGENTSPLIT_TASK_RECALL = '0';
  assert.deepEqual(await enrichDispatch(configDir, env, tasks, items), ['go', 'go']);
  const full = 'x'.repeat(6000);
  assert.deepEqual(await enrichDispatch(configDir, {}, tasks, [{ prompt: full }]), [full]);
});

test('dispatch excludes unrelated learned folders before consuming scan limits', async (t) => {
  const { options } = fixture(t);
  const other = learningFolder(options.projectPath + '-other');
  const mine = learningFolder(options.projectPath);
  await createKnowledgeDocument({ ...options, relPath: other + '/first.md', content: '# migration foreign' });
  await createKnowledgeDocument({ ...options, relPath: 'shared.md', content: '# migration shared' });
  const { allDocs, scan } = await readKnowledgeCorpus({ ...options, learningFolders: [mine], maxFiles: 1 });
  assert.deepEqual(allDocs.map((doc) => doc.path), ['shared.md']);
  assert.equal(scan.truncated, false);
  assert.equal((await searchKnowledge(options)).total, 2);
  const send = (projectPath) => enrichDispatch(options.configDir, options.env, [{ projectPath }], [{ prompt: 'migration' }]);
  const [[one], [two]] = await Promise.all([send(options.projectPath), send(options.projectPath + '-other')]);
  assert.doesNotMatch(one, /foreign/);
  assert.match(two, /foreign/);
});

test('successful verification publishes immediately without task title or agent summary', async (t) => {
  const { options, record } = fixture(t);
  const published = await record({ title: 'private title', summary: 'private summary' });
  assert.ok(published.knowledgePath);
  const note = fs.readFileSync(path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, published.knowledgePath), 'utf8');
  assert.match(note, /npm test/);
  assert.doesNotMatch(note, /private title|private summary/);
  assert.equal((await searchKnowledge(options)).total, 1);
  assert.equal((await searchKnowledge({ ...options, query: 'private' })).matched, 0);
  assert.equal((await listMemoryEntries(options)).entries.length, 1);
});

test('invalid checks never record; failures keep memory and saved notes', async (t) => {
  const { options, record, check } = fixture(t);
  for (const checks of [[], [{ ...check, exitCode: 1 }], [{ ...check, timedOut: true }], [{ ...check, command: 'npm test --token private' }]]) {
    assert.equal((await record({ result: { ok: true, checks } })).recorded, false);
  }
  assert.equal((await record({ commands: ['npm test', 'npm run lint'] })).recorded, false);
  const initial = await record();
  const file = path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, initial.knowledgePath);
  const before = fs.readFileSync(file, 'utf8');
  const failed = await record({
    title: 'private title', summary: 'password=hidden',
    result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] },
  });
  assert.equal(failed.entry.id, initial.entry.id);
  assert.equal(failed.entry.kind, 'failed-attempt');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.doesNotMatch(failed.entry.text, /hidden|raw logs/);
});

test('all successful commands publish notes and preserve existing files', async (t) => {
  const { options, record, check } = fixture(t);
  const custom = await record({ result: { ok: true, checks: [{ ...check, command: 'npm run custom' }] } });
  assert.ok(custom.knowledgePath);
  const customFile = path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, custom.knowledgePath);
  assert.match(fs.readFileSync(customFile, 'utf8'), /npm run custom/);
  fs.writeFileSync(customFile, '# Manually edited\n');
  const repeated = await record({ result: { ok: true, checks: [{ ...check, command: 'npm run custom' }] } });
  assert.equal(repeated.knowledgePath, custom.knowledgePath);
  assert.equal(fs.readFileSync(customFile, 'utf8'), '# Manually edited\n');
  const version = await record({ result: { ok: true, checks: [{ ...check, command: 'node --version' }] } });
  assert.equal(version.recorded, true);
  assert.equal(version.knowledgePath, undefined);
});
