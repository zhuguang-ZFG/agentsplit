import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleSessionHistory } from '../src/session-history.js';
import { encodeClaudeProjectDir } from '../src/agent-sessions.js';
import {
  createUsageIndex,
  isUsageCacheReusable,
  loadUsageIndex,
  usageCacheKey,
  usageIndexFile,
} from '../src/usage-index.js';

const RESPONSE_KEYS = ['coverage', 'limited', 'rows', 'scanned', 'today', 'truncated', 'unreadable'];
const FILE_LIMIT = 2 * 1024 * 1024;

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-usage-'));
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const configDir = path.join(base, 'config');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeDir };
  return { base, home, project, configDir, claudeDir, env };
}

function claudeFile(claudeDir, project, id) {
  const dir = path.join(claudeDir, 'projects', encodeClaudeProjectDir(project));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${id}.jsonl`);
}

function claudeLine(id, input, output, at = '2026-01-02T03:04:05.000Z') {
  return JSON.stringify({
    type: 'assistant',
    requestId: `req-${id}`,
    timestamp: at,
    message: {
      id: `msg-${id}`, role: 'assistant', model: 'claude-test',
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

function writeClaudeSession(claudeDir, project, id, input = 10, output = 5) {
  const file = claudeFile(claudeDir, project, id);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: project, timestamp: '2026-01-02T03:04:05.000Z' })}\n${claudeLine(id, input, output)}\n`);
  return file;
}

async function request(project, configDir, env) {
  const res = { destroyed: false };
  const url = new URL(`http://localhost/api/session-history/usage?path=${encodeURIComponent(project)}`);
  const handled = await handleSessionHistory({
    pathname: '/api/session-history/usage', method: 'GET', url, req: {}, res, env, configDir,
    sendJson: (_res, status, body) => { _res.status = status; _res.body = body; },
    readJsonBody: async () => ({}),
  });
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  return res.body;
}

function readIndex(configDir) {
  return loadUsageIndex(usageIndexFile(configDir));
}

test('cold request writes a versioned index and returns aggregated rows', async (t) => {
  const { project, configDir, claudeDir, env } = setup(t);
  writeClaudeSession(claudeDir, project, 'sess-a', 10, 5);
  writeClaudeSession(claudeDir, project, 'sess-b', 7, 3);

  const body = await request(project, configDir, env);
  assert.deepEqual(Object.keys(body).sort(), RESPONSE_KEYS);
  assert.equal(body.scanned, 2);
  assert.equal(body.truncated, 0);
  assert.equal(body.unreadable, 0);
  assert.equal(body.limited, false);
  assert.equal(body.rows.length, 2);
  assert.equal(body.rows.reduce((sum, row) => sum + row.input, 0), 17);
  assert.equal(body.rows.every((row) => row.tool === 'Claude' && row.events === 1), true);

  const index = await readIndex(configDir);
  assert.equal(index.version, 1);
  assert.equal(index.revision, 1);
  const entries = Object.values(index.entries);
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(entry.tool, 'Claude');
    assert.equal(entry.truncated, false);
    assert.equal(entry.bytesRead, entry.size);
    assert.equal(entry.rows.length, 1);
    assert.equal(entry.keys.length, 1);
    assert.ok(entry.updatedAt > 0);
  }
  const indexText = fs.readFileSync(usageIndexFile(configDir), 'utf8');
  assert.equal(indexText.includes(JSON.stringify(project).slice(1, -1)), false);
  assert.equal(indexText.includes('.jsonl'), false);
  for (const key of Object.keys(index.entries)) assert.match(key, /^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(usageIndexFile(configDir)).mode & 0o777, 0o600);
  }
});

test('second request with unchanged files reuses the cache without rewriting it', async (t) => {
  const { project, configDir, claudeDir, env } = setup(t);
  writeClaudeSession(claudeDir, project, 'sess-a', 10, 5);

  const first = await request(project, configDir, env);
  const before = await readIndex(configDir);
  const stamp = fs.statSync(usageIndexFile(configDir)).mtimeMs;

  const second = await request(project, configDir, env);
  const after = await readIndex(configDir);

  assert.deepEqual(second, first);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.entries, before.entries);
  assert.equal(fs.statSync(usageIndexFile(configDir)).mtimeMs, stamp);
});

test('a changed file invalidates only its own entry', async (t) => {
  const { project, configDir, claudeDir, env } = setup(t);
  const fileA = writeClaudeSession(claudeDir, project, 'sess-a', 10, 5);
  const fileB = writeClaudeSession(claudeDir, project, 'sess-b', 7, 3);

  await request(project, configDir, env);
  const before = await readIndex(configDir);
  const keyA = usageCacheKey('Claude', fileA);
  const keyB = usageCacheKey('Claude', fileB);
  const stampA = before.entries[keyA].updatedAt;
  const stampB = before.entries[keyB].updatedAt;

  fs.appendFileSync(fileB, `${claudeLine('sess-b-2', 100, 40)}\n`);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(fileB, future, future);

  const body = await request(project, configDir, env);
  const after = await readIndex(configDir);

  assert.equal(after.entries[keyA].updatedAt, stampA);
  assert.notEqual(after.entries[keyB].updatedAt, stampB);
  assert.equal(after.entries[keyB].bytesRead, fs.statSync(fileB).size);
  const rowB = body.rows.find((row) => row.id === 'sess-b');
  assert.equal(rowB.input, 107);
  assert.equal(rowB.events, 2);
});

test('truncated tails are cached with their window and never reused as complete', async (t) => {
  const { project, configDir, claudeDir, env } = setup(t);
  const file = claudeFile(claudeDir, project, 'sess-big');
  // Filler keeps the file above the 2 MiB tail window while only a few lines carry usage.
  const filler = JSON.stringify({
    type: 'user', cwd: project, timestamp: '2026-01-02T03:04:05.000Z',
    message: { role: 'user', content: 'x'.repeat(200) },
  });
  const lines = [JSON.stringify({ type: 'user', cwd: project, timestamp: '2026-01-02T03:04:05.000Z' })];
  for (let i = 0; i < 8000; i += 1) lines.push(filler);
  for (let i = 0; i < 3; i += 1) lines.push(claudeLine(`tail-${i}`, 1, 1));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  assert.ok(fs.statSync(file).size > FILE_LIMIT);

  const first = await request(project, configDir, env);
  assert.equal(first.truncated, 1);
  const key = usageCacheKey('Claude', file);
  const index = await readIndex(configDir);
  const entry = index.entries[key];
  assert.equal(entry.truncated, true);
  assert.equal(entry.bytesRead, FILE_LIMIT);
  assert.ok(entry.size > entry.bytesRead);

  assert.equal(isUsageCacheReusable(entry, { tool: 'Claude', size: entry.size, mtimeMs: entry.mtimeMs, limit: FILE_LIMIT }), true);
  assert.equal(isUsageCacheReusable(entry, { tool: 'Claude', size: entry.size, mtimeMs: entry.mtimeMs, limit: FILE_LIMIT / 2 }), false);
  assert.equal(isUsageCacheReusable(entry, { tool: 'Claude', size: entry.size, mtimeMs: entry.mtimeMs, limit: entry.size }), false);

  const second = await request(project, configDir, env);
  assert.deepEqual(second, first);
  assert.equal((await readIndex(configDir)).revision, index.revision);
});

test('cache reuse requires the exact file identity and a covering limit', () => {
  const complete = { tool: 'Claude', size: 100, mtimeMs: 5, bytesRead: 100, truncated: false, rows: [], keys: [], updatedAt: 1 };
  assert.equal(isUsageCacheReusable(complete, { tool: 'Claude', size: 100, mtimeMs: 5, limit: 100 }), true);
  assert.equal(isUsageCacheReusable(complete, { tool: 'Claude', size: 100, mtimeMs: 5, limit: 200 }), true);
  assert.equal(isUsageCacheReusable(complete, { tool: 'Claude', size: 100, mtimeMs: 5, limit: 50 }), false);
  assert.equal(isUsageCacheReusable(complete, { tool: 'Claude', size: 100, mtimeMs: 6, limit: 200 }), false);
  assert.equal(isUsageCacheReusable(complete, { tool: 'Claude', size: 101, mtimeMs: 5, limit: 200 }), false);
  assert.equal(isUsageCacheReusable(complete, { tool: 'Codex', size: 100, mtimeMs: 5, limit: 200 }), false);
  const empty = { ...complete, size: 0, bytesRead: 0 };
  assert.equal(isUsageCacheReusable(empty, { tool: 'Claude', size: 0, mtimeMs: 5, limit: 10 }), true);
  const raced = { ...complete, size: 100, bytesRead: 0, truncated: true };
  assert.equal(isUsageCacheReusable(raced, { tool: 'Claude', size: 100, mtimeMs: 5, limit: 200 }), false);
});

test('a smaller partial read never replaces a complete cached entry', async (t) => {
  const { configDir } = setup(t);
  const store = createUsageIndex(configDir);
  await store.load();
  const key = 'a'.repeat(64);
  const entry = { tool: 'Claude', size: 400, mtimeMs: 9, bytesRead: 400, truncated: false, rows: [], keys: [], updatedAt: 0 };
  assert.equal(store.set(key, entry), true);
  const stamp = store.index.entries[key].updatedAt;
  assert.equal(store.set(key, { ...entry, bytesRead: 100, truncated: true }), false);
  assert.equal(store.index.entries[key].bytesRead, 400);
  assert.equal(store.index.entries[key].updatedAt, stamp);
  assert.equal(store.set(key, { ...entry, bytesRead: 400, truncated: false }), true);
  assert.notEqual(store.index.entries[key].updatedAt, stamp);

  const saved = await store.save();
  assert.equal(saved.revision, 1);
  const reloaded = await readIndex(configDir);
  assert.equal(reloaded.entries[key].bytesRead, 400);
  assert.equal(reloaded.version, 1);
  const leftovers = fs.readdirSync(configDir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('a corrupt index is quarantined and reporting still succeeds', async (t) => {
  const { project, configDir, claudeDir, env } = setup(t);
  writeClaudeSession(claudeDir, project, 'sess-a', 12, 6);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(usageIndexFile(configDir), '{"version":1,"entries":');

  const body = await request(project, configDir, env);
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].input, 12);
  const quarantined = fs.readdirSync(configDir).filter((name) => name.includes('.corrupt-'));
  assert.equal(quarantined.length, 1);
  const index = await readIndex(configDir);
  assert.equal(Object.keys(index.entries).length, 1);
});

test('concurrent usage requests keep the index valid and their totals consistent', async (t) => {
  const { project, configDir, claudeDir, env } = setup(t);
  writeClaudeSession(claudeDir, project, 'sess-a', 10, 5);
  writeClaudeSession(claudeDir, project, 'sess-b', 7, 3);

  const [first, second] = await Promise.all([
    request(project, configDir, env),
    request(project, configDir, env),
  ]);
  assert.deepEqual(first, second);
  assert.equal(first.rows.reduce((sum, row) => sum + row.input, 0), 17);

  const text = fs.readFileSync(usageIndexFile(configDir), 'utf8');
  const parsed = JSON.parse(text);
  assert.equal(parsed.version, 1);
  assert.equal(Object.keys(parsed.entries).length, 2);
  assert.deepEqual(fs.readdirSync(configDir).filter((name) => name.endsWith('.tmp')), []);
});

test('config directories are isolated and a broken cache path falls back to live scanning', async (t) => {
  const { base, project, configDir, claudeDir, env } = setup(t);
  writeClaudeSession(claudeDir, project, 'sess-a', 10, 5);

  const other = path.join(base, 'config-other');
  await request(project, configDir, env);
  assert.equal(fs.existsSync(usageIndexFile(configDir)), true);
  assert.equal(fs.existsSync(usageIndexFile(other)), false);

  const otherBody = await request(project, other, env);
  assert.equal(otherBody.rows.length, 1);
  assert.equal(fs.existsSync(usageIndexFile(other)), true);

  const broken = path.join(base, 'not-a-dir');
  fs.writeFileSync(broken, 'x');
  const fallback = await request(project, broken, env);
  assert.deepEqual(Object.keys(fallback).sort(), RESPONSE_KEYS);
  assert.equal(fallback.rows[0].input, 10);

  const noConfig = await request(project, undefined, env);
  assert.equal(noConfig.rows[0].input, 10);
});
