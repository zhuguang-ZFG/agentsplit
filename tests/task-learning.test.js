import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enrichDispatch } from '../src/capabilities/task-context.js';
import { projectHintFile } from '../src/agent-mcp-config.js';
import { recordVerificationExperience, reviewExperience } from '../src/capabilities/experience.js';
import { listMemoryEntries, recallMemory, rememberMemory } from '../src/capabilities/memory-store.js';
import { createKnowledgeDocument, searchKnowledge, learningFolder, buildKnowledgeDigestSync, readKnowledgeCorpus } from '../src/capabilities/knowledge-base.js';

function fixture(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-learning-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const projectPath = path.join(configDir, 'project');
  const env = { AGENTSPLIT_KNOWLEDGE_DIR: path.join(configDir, 'notes') };
  const options = { configDir, env, projectPath };
  const check = { command: 'npm test', ok: true, exitCode: 0, outputTail: 'do not copy raw logs' };
  const record = (extra = {}) => recordVerificationExperience({ ...options, result: { ok: true, checks: [check] }, ...extra });
  const review = (entry, action = 'publish') => reviewExperience({ ...options, id: entry.id, revision: entry.verification.candidate.revision, action });
  return { options, check, record, review };
}

test('project launch hints omit private fields and notes superseded by failed checks', async (t) => {
  const { options, record, review, check } = fixture(t);
  const hint = () => fs.readFileSync(projectHintFile({ ...options, spec: {}, cliPath: 'test-cli' }), 'utf8');
  await rememberMemory({ ...options, text: 'migration token=short' });
  await createKnowledgeDocument({ ...options, relPath: 'private.md', content: '# migration password=short' });
  await createKnowledgeDocument({ ...options, relPath: 'guide.md', content: '# Migration guide' });
  const first = await record({ title: 'migration' });
  const { relPath } = first.entry.verification.candidate;
  await review(first.entry);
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
  assert.deepEqual(current.verification.candidate, latest.entry.verification.candidate);
});

test('verification preserves quoted spaces and compares exact commands', async (t) => {
  const { record, check } = fixture(t);
  const command = 'npm test -- "a  b"';
  const result = { ok: true, checks: [{ ...check, command }] };
  assert.equal((await record({ commands: ['npm test -- "a b"'], result })).recorded, false);
  const saved = await record({ commands: [command], result });
  assert.ok(saved.entry.text.includes(command));
  assert.ok(saved.entry.verification.candidate.content.includes(command));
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

test('trimmed verification failures revoke the original review', async (t) => {
  const { record, review, check } = fixture(t);
  const initial = await record();
  const failed = await record({ commands: ['  npm test  '], result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] } });
  assert.equal(failed.entry?.id, initial.entry.id);
  await assert.rejects(review(initial.entry), /已变化/);
});

test('mixed-case learned paths isolate projects and suppress superseded notes', async (t) => {
  const { options, record, check } = fixture(t);
  const first = await record({ title: 'migration' });
  const { relPath } = first.entry.verification.candidate;
  await createKnowledgeDocument({ ...options, relPath: relPath.toUpperCase(), content: '# migration approved' });
  const other = { ...options, projectPath: options.projectPath + '-other' };
  const send = (task) => enrichDispatch(options.configDir, options.env, [task], [{ prompt: 'migration' }]);
  assert.match((await send(options))[0], /approved/);
  assert.doesNotMatch((await send(other))[0], /approved/);
  assert.doesNotMatch(buildKnowledgeDigestSync(other), /approved/);
  const failure = await record({ title: 'migration', result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] } });
  assert.doesNotMatch((await send(options))[0], /approved/);
  assert.doesNotMatch(buildKnowledgeDigestSync({ ...options, failedKeys: [failure.entry.verification.key] }), /approved/);
  assert.equal((await searchKnowledge(options)).total, 1);
});

test('identical rechecks preserve an open review and its report', async (t) => {
  const { record, review } = fixture(t);
  const first = await record({ summary: 'migration plan' });
  const repeated = await record({ summary: 'migration plan' });
  assert.deepEqual(repeated.entry.verification.candidate, first.entry.verification.candidate);
  const background = await record();
  assert.deepEqual(background.entry.verification.candidate, first.entry.verification.candidate);
  await review(first.entry);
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

test('review is versioned, serial, create-only and excluded from recall until approval', async (t) => {
  const { options, record, review } = fixture(t);
  const first = await record({ summary: 'unreviewed note' });
  assert.equal((await searchKnowledge(options)).total, 0);
  assert.doesNotMatch(JSON.stringify(await recallMemory(options)), /unreviewed/);
  const second = await record({ summary: 'updated summary' });
  assert.equal(first.entry.id, second.entry.id);
  await assert.rejects(review(first.entry), /已变化/);
  const outcomes = await Promise.allSettled([review(second.entry), review(second.entry)]);
  assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal((await searchKnowledge(options)).total, 1);
  assert.equal((await record()).entry.verification.resolved, 'published');
  assert.equal((await listMemoryEntries(options)).entries.length, 1);
});

test('later failure revokes drafts, dismissal persists, partial and unsafe checks never qualify', async (t) => {
  const { record, review, check } = fixture(t);
  const initial = await record();
  const failed = await record({ result: { ok: false, checks: [{ ...check, ok: false, exitCode: 1 }] } });
  assert.equal(failed.entry.id, initial.entry.id);
  assert.equal(failed.entry.kind, 'failed-attempt');
  await assert.rejects(review(initial.entry), /已变化/);
  for (const checks of [[], [{ ...check, exitCode: 1 }], [{ ...check, timedOut: true }], [{ ...check, command: 'npm test --token private' }]]) {
    assert.equal((await record({ result: { ok: true, checks } })).recorded, false);
  }
  assert.equal((await record({ commands: ['npm test', 'npm run lint'] })).recorded, false);
  const next = await record({ summary: 'password=hidden' });
  assert.match(next.entry.verification.candidate.content, /失败 1 次/);
  assert.doesNotMatch(next.entry.verification.candidate.content, /hidden|raw logs/);
  await review(next.entry, 'dismiss');
  assert.equal((await record()).entry.verification.resolved, 'dismissed');
});

test('optional auto policy only publishes conventional checks and preserves conflicting files', async (t) => {
  const { options, record, check } = fixture(t);
  options.env.AGENTSPLIT_KNOWLEDGE_LEARNING = 'off';
  assert.equal((await record()).entry.verification.candidate, undefined);
  options.env.AGENTSPLIT_KNOWLEDGE_LEARNING = 'review';
  const initial = await record();
  const { relPath } = initial.entry.verification.candidate;
  await createKnowledgeDocument({ ...options, relPath, content: '# Manually edited' });
  options.env.AGENTSPLIT_KNOWLEDGE_LEARNING = 'auto';
  assert.ok((await record()).entry.verification.candidate);
  assert.equal(fs.readFileSync(path.join(options.env.AGENTSPLIT_KNOWLEDGE_DIR, relPath), 'utf8'), '# Manually edited');
  const other = await record({ result: { ok: true, checks: [{ ...check, command: 'npm run custom' }] } });
  assert.ok(other.entry.verification.candidate);
  const published = await record({ title: 'private title', summary: 'private summary' });
  assert.equal(published.entry.verification.resolved, 'published');
  assert.equal((await searchKnowledge(options)).total, 2);
  assert.equal((await searchKnowledge({ ...options, query: 'private' })).matched, 0);
});
