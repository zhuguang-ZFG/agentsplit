import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  rememberMemory, recallMemory, listMemoryEntries, deleteMemory, buildMemoryDigest,
} from '../src/capabilities/memory-store.js';
import { buildProjectMemoryDigestSync } from '../src/agents/memory-hint.js';
import { recordVerificationExperience } from '../src/capabilities/experience.js';
import {
  searchKnowledge, readKnowledgeDocument, buildKnowledgeDigestSync,
  createKnowledgeDocument, updateKnowledgeDocument, renameKnowledgeDocument, deleteKnowledgeDocument,
} from '../src/capabilities/knowledge-base.js';
import { EXTRA_MCP_TOOLS } from '../src/mcp-extra-tools.js';
import { MCP_TOOLS } from '../src/agent-mcp.js';
import { isToolAllowedForProfile } from '../src/capabilities/profiles.js';
import { startServer } from '../src/server.js';
import { renderMarkdownDocument } from '../public/src/memory-center.js';

test('rename holds the destination lock until source cleanup finishes', { timeout: 10000 }, async (t) => {
  const knowledgeDir = tempDir('ag-knowledge-lock-');
  t.after(() => fs.rmSync(knowledgeDir, { recursive: true, force: true }));
  const source = { knowledgeDir, relPath: 'z.md', content: 'original' };
  const doc = await createKnowledgeDocument(source);
  const copied = Promise.withResolvers();
  const release = Promise.withResolvers();
  const unlink = fs.promises.unlink;
  t.mock.method(fs.promises, 'unlink', async (file) => {
    if (path.basename(file) === source.relPath) {
      copied.resolve();
      await release.promise;
    }
    return unlink(file);
  });
  const move = renameKnowledgeDocument({ ...source, newPath: 'a.md', expectedHash: doc.hash });
  await copied.promise;
  const edit = updateKnowledgeDocument({ knowledgeDir, relPath: 'a.md', expectedHash: doc.hash, content: 'edited' });
  try {
    assert.equal(await Promise.race([edit.then(() => 'saved'), new Promise((r) => setTimeout(() => r('waiting'), 50))]), 'waiting');
  } finally { release.resolve(); }
  assert.equal((await move).hash, doc.hash);
  await edit;
  assert.equal(fs.readFileSync(path.join(knowledgeDir, 'a.md'), 'utf8'), 'edited');
});

test('rename rollback preserves a destination replaced by an external editor', async (t) => {
  const knowledgeDir = tempDir('ag-knowledge-rollback-');
  t.after(() => fs.rmSync(knowledgeDir, { recursive: true, force: true }));
  const source = { knowledgeDir, relPath: 'source.md', content: 'original' };
  const doc = await createKnowledgeDocument(source);
  const target = path.join(knowledgeDir, 'target.md');
  const unlink = fs.promises.unlink;
  t.mock.method(fs.promises, 'unlink', async (file) => {
    if (path.basename(file) !== source.relPath) return unlink(file);
    fs.writeFileSync(target, 'modified');
    throw new Error('source busy');
  });
  await assert.rejects(renameKnowledgeDocument({ ...source, newPath: 'target.md', expectedHash: doc.hash }), /source busy/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'modified');
  assert.equal(fs.readFileSync(path.join(knowledgeDir, source.relPath), 'utf8'), 'original');
});

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function api(baseUrl, pathname, { method = 'GET', body, token = 'full-token', client = '' } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (client) headers['X-AgentSplit-Client'] = client;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

test('memory manager lists project/global entries, deletes by scope and keeps launch digests in sync', async () => {
  const dir = tempDir('agentsplit-memory-manager-');
  try {
    const configDir = path.join(dir, 'config');
    const projectPath = path.join(dir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
    const saved = await rememberMemory({ configDir, projectPath, kind: 'command', text: 'Run targeted tests with node --test' });
    await rememberMemory({ configDir, projectPath, kind: 'pitfall', text: 'PowerShell grep is not ripgrep' });
    await rememberMemory({ configDir, scope: 'global', kind: 'convention', text: 'Verify builds before publishing' });
    await assert.rejects(
      rememberMemory({ configDir, projectPath, text: 'leaked key sk-1234567890abcdefghijklmn' }),
      (error) => error.code === 'MEMORY_SECRET',
    );

    const listed = await listMemoryEntries({ configDir, projectPath });
    assert.equal(listed.entries.length, 3);
    assert.deepEqual(listed.counts, { project: 2, global: 1 });
    assert.ok(listed.entries.some((entry) => entry.id === saved.entry.id && entry.scope === 'project'));
    const globalEntry = listed.entries.find((entry) => entry.scope === 'global');

    // Deleting with the wrong scope must not touch the other store.
    const wrongScope = await deleteMemory({ configDir, projectPath, scope: 'project', id: globalEntry.id });
    assert.equal(wrongScope.deleted, false);
    assert.equal((await listMemoryEntries({ configDir, projectPath })).entries.length, 3);

    const removed = await deleteMemory({ configDir, projectPath, scope: 'global', id: globalEntry.id });
    assert.equal(removed.deleted, true);
    assert.equal(removed.count, 0);
    await assert.rejects(
      deleteMemory({ configDir, projectPath, scope: 'invalid', id: saved.entry.id }),
      (error) => error.code === 'INVALID_ARGUMENTS',
    );

    const after = await listMemoryEntries({ configDir, projectPath });
    assert.equal(after.entries.length, 2);
    assert.deepEqual(after.counts, { project: 2, global: 0 });
    assert.equal((await recallMemory({ configDir, projectPath, query: 'targeted tests' })).entries.length, 1);
    assert.match(buildProjectMemoryDigestSync({ configDir, projectPath }), /targeted tests/);
    assert.match(await buildMemoryDigest({ configDir, projectPath }), /PowerShell grep/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launch index reads only enough recent valid headers and keeps the reference warning', (t) => {
  const knowledgeDir = tempDir('ag-kb-index-');
  t.after(() => fs.rmSync(knowledgeDir, { recursive: true, force: true }));
  const notes = ['# Old', '# Recent', '# Latest', 'invalid\0data'];
  notes.forEach((body, index) => {
    const file = path.join(knowledgeDir, index + '.md');
    fs.writeFileSync(file, body);
    fs.utimesSync(file, 100000 + index * 10, 100000 + index * 10);
  });
  const opened = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (path.dirname(file) === knowledgeDir) opened.push(path.basename(file));
    return open(file, ...args);
  });
  const digest = buildKnowledgeDigestSync({ knowledgeDir, maxDocs: 2 });
  assert.deepEqual(opened, ['3.md', '2.md', '1.md']);
  assert.match(digest, /Latest.*Recent/s);
  assert.doesNotMatch(digest, /Old|invalid/);
  assert.match(digest, /仅作参考数据/);
  assert.ok(buildKnowledgeDigestSync({ knowledgeDir, maxChars: 120 }).length <= 120);
  for (let i = 4; i < 120; i++) {
    fs.writeFileSync(path.join(knowledgeDir, i + '.md'), '# Note ' + i);
  }
  opened.length = 0;
  const defaultIndex = buildKnowledgeDigestSync({ knowledgeDir });
  assert.equal(opened.length, 8);
  assert.equal(defaultIndex.match(/^- Note /gm)?.length, 8);
});

test('knowledge search finds explicit summaries across fields and pages', async (t) => {
  const knowledgeDir = tempDir('ag-kb-summary-');
  t.after(() => fs.rmSync(knowledgeDir, { recursive: true, force: true }));
  for (const field of ['summary', 'description']) {
    fs.writeFileSync(path.join(knowledgeDir, field + '.md'),
      ['---', 'title: Release', field + ': 灰度发布 Runbook', '---', 'Unrelated body'].join('\n'));
  }
  const options = { knowledgeDir, query: 'release 灰度发布 RUNBOOK', limit: 1, sort: 'path' };
  const first = await searchKnowledge(options);
  assert.equal(first.matched, 2);
  assert.equal(first.documents[0].snippet, '灰度发布 Runbook');
  const second = await searchKnowledge({ ...options, offset: first.nextOffset });
  assert.equal(second.documents[0].path, 'summary.md');
  assert.equal(second.hasMore, false);
  assert.equal((await searchKnowledge({ ...options, query: '灰度发布 missing' })).matched, 0);
});

test('knowledge base searches read-only Markdown, filters tags/scope and rejects path escapes', async () => {
  const dir = tempDir('agentsplit-knowledge-read-');
  try {
    const configDir = path.join(dir, 'config');
    const kb = path.join(configDir, 'knowledge');
    fs.mkdirSync(path.join(kb, 'nested'), { recursive: true });
    fs.mkdirSync(path.join(kb, '.hidden'), { recursive: true });
    const outside = path.join(dir, 'outside.md');
    fs.writeFileSync(outside, '# Outside\noutside-only-token\n');
    fs.writeFileSync(path.join(kb, 'release.md'), [
      '---',
      'title: Release Runbook',
      'tags: [release, signing]',
      'scope: global',
      '---',
      'Verify Authenticode after packaging the Windows build.',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(kb, 'nested', 'terminal.markdown'), [
      '---',
      'title: 终端排障笔记',
      'tags:',
      '  - 中文',
      '  - 排障',
      'scope: personal',
      '---',
      '遇到端口占用时检查监听端口。',
      'Use ripgrep for searches.',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(kb, '.hidden', 'secret.md'), '# Hidden\nhidden-token\n');
    fs.writeFileSync(path.join(kb, 'ignored.txt'), 'ignored');
    fs.writeFileSync(path.join(kb, 'large.md'), `# Large\n${'x'.repeat(300 * 1024)}`);
    let symlinkMade = false;
    try {
      fs.symlinkSync(outside, path.join(kb, 'escape.md'));
      symlinkMade = true;
    } catch {
      // Windows without symlink privilege: path-escape checks below still cover traversal.
    }
    const before = fs.readdirSync(kb).sort();

    const listed = await searchKnowledge({ configDir, env: {}, limit: 20 });
    assert.equal(listed.exists, true);
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.documents.map((doc) => doc.path).sort(), ['nested/terminal.markdown', 'release.md']);
    const release = listed.documents.find((doc) => doc.path === 'release.md');
    assert.equal(release.title, 'Release Runbook');
    assert.deepEqual(release.tags, ['release', 'signing']);
    assert.equal(release.scope, 'global');
    assert.ok(!('content' in release));

    const english = await searchKnowledge({ configDir, env: {}, query: 'Authenticode signing' });
    assert.equal(english.matched, 1);
    assert.equal(english.documents[0].path, 'release.md');
    assert.match(english.documents[0].snippet, /Authenticode/);
    const chinese = await searchKnowledge({ configDir, env: {}, query: '端口 排障' });
    assert.equal(chinese.matched, 1);
    assert.equal(chinese.documents[0].path, 'nested/terminal.markdown');
    assert.equal((await searchKnowledge({ configDir, env: {}, query: 'Authenticode missingword' })).matched, 0);
    assert.equal((await searchKnowledge({ configDir, env: {}, tag: 'SIGNING' })).matched, 1);
    assert.equal((await searchKnowledge({ configDir, env: {}, scope: 'personal' })).matched, 1);
    assert.equal((await searchKnowledge({ configDir, env: {}, query: 'hidden-token' })).matched, 0);
    assert.equal((await searchKnowledge({ configDir, env: {}, query: 'outside-only-token' })).matched, 0);
    await assert.rejects(searchKnowledge({ configDir, env: {}, query: 'x'.repeat(301) }), (error) => error.code === 'INVALID_ARGUMENTS');

    const doc = await readKnowledgeDocument({ configDir, env: {}, relPath: 'nested/terminal.markdown' });
    assert.equal(doc.title, '终端排障笔记');
    assert.match(doc.content, /端口占用/);
    assert.ok(!doc.content.includes('tags:'));
    assert.match(doc.hash, /^[a-f0-9]{64}$/);
    await assert.rejects(readKnowledgeDocument({ configDir, env: {}, relPath: '../outside.md' }), (error) => error.code === 'INVALID_ARGUMENTS');
    await assert.rejects(readKnowledgeDocument({ configDir, env: {}, relPath: outside }), (error) => error.code === 'INVALID_ARGUMENTS');
    await assert.rejects(readKnowledgeDocument({ configDir, env: {}, relPath: 'ignored.txt' }), (error) => error.code === 'INVALID_ARGUMENTS');
    await assert.rejects(readKnowledgeDocument({ configDir, env: {}, relPath: 'missing.md' }), (error) => error.code === 'NOT_FOUND');
    if (symlinkMade) {
      await assert.rejects(readKnowledgeDocument({ configDir, env: {}, relPath: 'escape.md' }), (error) => error.code === 'INVALID_ARGUMENTS' || error.code === 'NOT_FOUND');
    }

    // Reads and searches must not mutate the directory or create missing roots.
    assert.deepEqual(fs.readdirSync(kb).sort(), before);
    const missingDir = path.join(dir, 'missing-kb');
    const missing = await searchKnowledge({ configDir, env: {}, knowledgeDir: missingDir });
    assert.equal(missing.exists, false);
    assert.equal(fs.existsSync(missingDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('knowledge metadata ignores fenced examples and preserves literal hashes', async (t) => {
  const knowledgeDir = tempDir('agentsplit-kb-markdown-');
  t.after(() => fs.rmSync(knowledgeDir, { recursive: true, force: true }));
  const content = ['~~~~md', '# Example', 'sample', '~~~', '## Nested', '~~~~', '# C#', 'Real summary'].join('\n');
  const doc = await createKnowledgeDocument({ knowledgeDir, relPath: 'guide.md', content });
  assert.equal(doc.title, 'C#');
  assert.equal(doc.summary, 'Real summary');
  assert.deepEqual(doc.headings, [{ level: 1, text: 'C#' }]);
  assert.equal(doc.content, content);
  const html = renderMarkdownDocument(content);
  assert.ok(html.includes('## Nested</code>'));
  assert.ok(html.includes('>C#</h1>'));
  assert.doesNotMatch(html, /<h2/);
  const results = await searchKnowledge({ knowledgeDir, query: 'sample' });
  assert.equal(results.documents[0].title, 'C#');
});

test('knowledge create and move reject destinations excluded from the index', async (t) => {
  const knowledgeDir = tempDir('agentsplit-kb-destination-');
  t.after(() => fs.rmSync(knowledgeDir, { recursive: true, force: true }));
  const source = { knowledgeDir, relPath: 'a/b/c/d/e/f/doc.md', content: 'original' };
  const doc = await createKnowledgeDocument(source);
  for (const newPath of ['a/node_modules/doc.md', 'a/b/c/d/e/f/g/doc.md']) {
    await assert.rejects(createKnowledgeDocument({ ...source, relPath: newPath }), { code: 'INVALID_ARGUMENTS' });
    await assert.rejects(renameKnowledgeDocument({ ...source, newPath, expectedHash: doc.hash }), { code: 'INVALID_ARGUMENTS' });
    assert.equal(fs.existsSync(path.join(knowledgeDir, newPath)), false);
  }
  assert.equal((await searchKnowledge({ knowledgeDir })).documents[0].path, source.relPath);
});

test('knowledge document writes enforce path safety, existence, and optimistic version hashes', async () => {
  const dir = tempDir('agentsplit-knowledge-write-');
  try {
    const configDir = path.join(dir, 'config');
    const kb = path.join(configDir, 'knowledge');
    const created = await createKnowledgeDocument({
      configDir,
      env: {},
      relPath: 'guides/deploy.md',
      content: '---\ntitle: Deploy Guide\ntags: [deploy]\n---\nFirst version.\n',
    });
    assert.equal(created.path, 'guides/deploy.md');
    assert.equal(created.title, 'Deploy Guide');
    assert.match(created.hash, /^[a-f0-9]{64}$/);
    assert.ok(fs.existsSync(path.join(kb, 'guides', 'deploy.md')));

    await assert.rejects(
      createKnowledgeDocument({ configDir, env: {}, relPath: 'guides/deploy.md', content: 'duplicate' }),
      (error) => error.code === 'KNOWLEDGE_EXISTS' && error.status === 409,
    );
    await assert.rejects(
      updateKnowledgeDocument({ configDir, env: {}, relPath: 'guides/deploy.md', content: 'changed', expectedHash: '0'.repeat(64) }),
      (error) => error.code === 'KNOWLEDGE_CONFLICT' && error.status === 409,
    );
    await assert.rejects(
      updateKnowledgeDocument({ configDir, env: {}, relPath: 'guides/deploy.md', content: 'changed' }),
      (error) => error.code === 'INVALID_ARGUMENTS',
    );
    const updated = await updateKnowledgeDocument({
      configDir,
      env: {},
      relPath: 'guides/deploy.md',
      content: '---\ntitle: Deploy Guide\ntags: [deploy, verified]\n---\nSecond version.\n',
      expectedHash: created.hash,
    });
    assert.notEqual(updated.hash, created.hash);
    assert.match(updated.content, /Second version/);
    assert.deepEqual(updated.tags, ['deploy', 'verified']);

    for (const badPath of ['../escape.md', '/abs.md', '.hidden/note.md', 'notes.txt', 'con.md', 'sub/../../evil.md']) {
      await assert.rejects(
        createKnowledgeDocument({ configDir, env: {}, relPath: badPath, content: 'x' }),
        (error) => error.code === 'INVALID_ARGUMENTS',
      );
    }
    await assert.rejects(
      createKnowledgeDocument({ configDir, env: {}, relPath: 'binary.md', content: 'a\0b' }),
      (error) => error.code === 'INVALID_ARGUMENTS',
    );

    const deleted = await deleteKnowledgeDocument({ configDir, env: {}, relPath: 'guides/deploy.md' });
    assert.equal(deleted.deleted, true);
    assert.equal(fs.existsSync(path.join(kb, 'guides', 'deploy.md')), false);
    await assert.rejects(deleteKnowledgeDocument({ configDir, env: {}, relPath: 'guides/deploy.md' }), (error) => error.code === 'NOT_FOUND');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('knowledge REST routes allow UI writes, keep MCP callers read-only, and expose the MCP tool', async () => {
  const root = tempDir('agentsplit-knowledge-http-');
  const configDir = path.join(root, 'config');
  const kb = path.join(root, 'knowledge');
  fs.mkdirSync(configDir, { recursive: true });
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1', port: 0, initialPane: false, processScan: false,
      configDir, token: 'full-token', readToken: 'read-token',
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0', AGENTSPLIT_KNOWLEDGE_DIR: kb },
      logger: { warn() {}, error() {} },
      autonomyIntervalMs: 600000,
    });
    const baseUrl = handle.baseUrl;

    const { entry } = await recordVerificationExperience({
      configDir, env: {}, projectPath: root, result: { ok: true, checks: [{ command: 'npm test', ok: true, exitCode: 0 }] },
    });
    const reviewPath = '/api/memory/entries/' + entry.id + '/review';
    const candidate = entry.verification.candidate;
    const review = { method: 'POST', body: { projectPath: root, revision: candidate.revision, action: 'publish' } };
    assert.equal((await api(baseUrl, reviewPath, { ...review, client: 'mcp' })).status, 403);
    assert.equal((await api(baseUrl, reviewPath, { ...review, token: 'read-token' })).status, 403);
    assert.equal(fs.existsSync(path.join(kb, candidate.relPath)), false);
    assert.equal((await api(baseUrl, reviewPath, review)).status, 200);
    assert.equal(fs.readFileSync(path.join(kb, candidate.relPath), 'utf8'), candidate.content);
    assert.equal((await api(baseUrl, reviewPath, review)).status, 409);

    const created = await api(baseUrl, '/api/knowledge/doc', {
      method: 'POST', body: { path: 'notes/ui.md', content: '---\ntitle: UI Note\ntags: [ui]\n---\nCreated from the UI.\n' },
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.path, 'notes/ui.md');
    const hash = created.data.hash;

    const readBack = await api(baseUrl, '/api/knowledge?q=Created', { token: 'read-token' });
    assert.equal(readBack.status, 200);
    assert.equal(readBack.data.matched, 1);
    const doc = await api(baseUrl, `/api/knowledge/doc?path=${encodeURIComponent('notes/ui.md')}`, { token: 'read-token' });
    assert.equal(doc.status, 200);
    assert.equal(doc.data.hash, hash);

    const readOnlyWrite = await api(baseUrl, '/api/knowledge/doc', {
      method: 'PUT', token: 'read-token', body: { path: 'notes/ui.md', content: 'blocked', expectedHash: hash },
    });
    assert.equal(readOnlyWrite.status, 403);
    assert.equal(readOnlyWrite.data.code, 'INSUFFICIENT_SCOPE');

    const mcpWrite = await api(baseUrl, '/api/knowledge/doc', {
      method: 'POST', client: 'mcp', body: { path: 'notes/mcp.md', content: 'agents stay read-only' },
    });
    assert.equal(mcpWrite.status, 403);
    assert.equal(mcpWrite.data.code, 'KNOWLEDGE_READ_ONLY');

    const updated = await api(baseUrl, '/api/knowledge/doc', {
      method: 'PUT', body: { path: 'notes/ui.md', content: 'Updated from the UI.\n', expectedHash: hash },
    });
    assert.equal(updated.status, 200);
    assert.match(updated.data.content, /Updated from the UI/);
    const conflict = await api(baseUrl, '/api/knowledge/doc', {
      method: 'PUT', body: { path: 'notes/ui.md', content: 'stale', expectedHash: hash },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'KNOWLEDGE_CONFLICT');

    const traversal = await api(baseUrl, `/api/knowledge/doc?path=${encodeURIComponent('../outside.md')}`);
    assert.equal(traversal.status, 400);
    const removed = await api(baseUrl, `/api/knowledge/doc?path=${encodeURIComponent('notes/ui.md')}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.deleted, true);
    const missing = await api(baseUrl, `/api/knowledge/doc?path=${encodeURIComponent('notes/ui.md')}`);
    assert.equal(missing.status, 404);

    const tool = EXTRA_MCP_TOOLS.find((item) => item.name === 'knowledge_search');
    assert.ok(tool);
    assert.ok(MCP_TOOLS.some((item) => item.name === 'knowledge_search'));
    for (const profile of ['core', 'executor', 'planner', 'reviewer']) {
      assert.equal(isToolAllowedForProfile('knowledge_search', profile), true);
    }
    assert.equal(isToolAllowedForProfile('knowledge_search', 'unknown'), false);
    let forwarded = null;
    await tool.handler({ query: 'release', tag: 'signing', limit: 5 }, {
      api: async (...args) => {
        forwarded = args;
        return { documents: [] };
      },
    });
    assert.equal(forwarded[0], 'GET');
    assert.equal(forwarded[1], '/api/knowledge');
    assert.deepEqual(forwarded[2].query, { q: 'release', tag: 'signing', scope: undefined, limit: 5 });
  } finally {
    if (handle) await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
