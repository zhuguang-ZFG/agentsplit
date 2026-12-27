import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  encodeClaudeProjectDir,
  readClaudeSessions,
  readClaudeSessionsAsync,
} from '../src/agent-sessions.js';
import {
  buildCodeIndex,
  computeImpact,
  findReferences,
  indexSummary,
  searchCode,
  searchSymbols,
} from '../src/capabilities/code-index.js';
import { isUsageCacheReusable } from '../src/usage-index.js';
import { getRemoteJob } from '../src/remote-jobs.js';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeClaudeSession(claudeHome, sessionId, cwd, { timestamp = Date.now(), mtime = null, raw = null } = {}) {
  const dir = path.join(claudeHome, 'projects', encodeClaudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  const content = raw ?? `${[
    JSON.stringify({ type: 'mode', mode: 'normal', sessionId }),
    JSON.stringify({ type: 'user', cwd, sessionId, timestamp: new Date(timestamp).toISOString() }),
  ].join('\n')}\n`;
  fs.writeFileSync(file, content);
  if (mtime != null) fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

test('readClaudeSessionsAsync matches the synchronous reader and handles malformed or missing directories', async (t) => {
  const root = tempDir(t, 'agentsplit-claude-async-');
  const claudeHome = path.join(root, 'claude');
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const now = Date.now();
  const recentId = '11111111-1111-4111-8111-111111111111';
  const oldId = '22222222-2222-4222-8222-222222222222';
  const foreignId = '33333333-3333-4333-8333-333333333333';
  writeClaudeSession(claudeHome, recentId, project, { timestamp: now - 3000, mtime: now - 1000 });
  writeClaudeSession(claudeHome, oldId, project, { timestamp: now - 120000, mtime: now - 100000 });
  writeClaudeSession(claudeHome, foreignId, other, {
    timestamp: now - 500,
    mtime: now - 500,
  });
  writeClaudeSession(claudeHome, 'not-json', project, { raw: 'not json\n', mtime: now - 500 });
  writeClaudeSession(claudeHome, 'no-cwd', project, {
    raw: `${JSON.stringify({ type: 'mode', sessionId: 'no-cwd' })}\n`,
    mtime: now - 500,
  });
  const env = { CLAUDE_CONFIG_DIR: claudeHome };

  for (const options of [{}, { limit: 1 }, { sinceMs: now - 5000 }, { limit: 50 }]) {
    const sync = readClaudeSessions(project, env, options);
    const asyncResult = await readClaudeSessionsAsync(project, env, options);
    assert.deepEqual(asyncResult, sync);
  }
  assert.deepEqual(await readClaudeSessionsAsync(project, { CLAUDE_CONFIG_DIR: path.join(root, 'missing') }), []);
});

test('code index keeps search, references and impact behavior after scan optimizations', (t) => {
  const root = tempDir(t, 'agentsplit-code-index-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), [
    'export function alpha() { return 1; }',
    'export const value = alpha();',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'b.js'), [
    "import { alpha } from './a.js';",
    'export function beta() { return alpha(); }',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'binary.js'), Buffer.concat([
    Buffer.from('export function hidden() {}'),
    Buffer.from([0, 1, 2]),
  ]));

  const index = buildCodeIndex(root, { force: true });
  assert.equal(index.files.has('src/a.js'), true);
  assert.equal(index.files.has('src/b.js'), true);
  assert.equal(index.files.has('src/binary.js'), false);
  assert.equal(indexSummary(root).files, 2);

  const symbols = searchSymbols(root, 'alpha');
  assert.ok(symbols.results.some((item) => item.file === 'src/a.js' && item.name === 'alpha'));

  const refs = findReferences(root, 'alpha');
  assert.ok(refs.results.some((item) => item.file === 'src/b.js' && item.line === 2));

  const impact = computeImpact(root, { file: 'src/a.js', depth: 1 });
  assert.ok(impact.affected.some((item) => item.file === 'src/b.js'));
  const symbolImpact = computeImpact(root, { symbol: 'alpha', depth: 1 });
  assert.ok(symbolImpact.references.some((item) => item.file === 'src/b.js'));

  const matches = searchCode(root, 'alpha');
  assert.ok(matches.results.some((item) => item.file === 'src/a.js'));
  assert.ok(!matches.results.some((item) => item.file === 'src/binary.js'));
});

test('truncated usage cache entries are not reused when a larger read window is allowed', () => {
  const entry = {
    tool: 'Claude', size: 1000, mtimeMs: 5, bytesRead: 500, truncated: true,
    rows: [], keys: [], updatedAt: 1,
  };
  assert.equal(isUsageCacheReusable(entry, { tool: 'Claude', size: 1000, mtimeMs: 5, limit: 500 }), true);
  assert.equal(isUsageCacheReusable(entry, { tool: 'Claude', size: 1000, mtimeMs: 5, limit: 800 }), false);
  assert.equal(isUsageCacheReusable(entry, { tool: 'Claude', size: 1000, mtimeMs: 5, limit: 1000 }), false);
});

test('stale cancelling remote jobs hydrate as interrupted instead of staying transitional', (t) => {
  const configDir = tempDir(t, 'agentsplit-remote-job-');
  const root = path.join(configDir, 'remote-jobs');
  fs.mkdirSync(root, { recursive: true });
  const jobId = 'rj_cancelling_12345678';
  fs.writeFileSync(path.join(root, `${jobId}.json`), JSON.stringify({
    id: jobId,
    status: 'cancelling',
    startedAt: Date.now() - 1000,
    workspace: { id: 'rw_x' },
  }));
  const job = getRemoteJob(configDir, jobId);
  assert.equal(job.status, 'interrupted');
  assert.equal(job.interrupted, true);
});
