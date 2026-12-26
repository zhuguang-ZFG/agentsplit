import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectOpenCodeUsage, openCodeDatabasePath, usageCoverage } from '../src/opencode-usage.js';
import { collectProjectUsage } from '../src/session-history.js';
import { checkProjectBudget, saveProjectBudget } from '../src/project-budgets.js';

async function createDatabase(file, rows) {
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session (
    id TEXT PRIMARY KEY, directory TEXT, model TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
    time_created INTEGER, time_updated INTEGER
  )`);
  const insert = db.prepare('INSERT INTO session (id, directory, model, cost, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of rows) {
    insert.run(row.id, row.directory, row.model, row.cost, row.input, row.output, row.cacheRead, row.cacheWrite, row.created, row.updated);
  }
  db.close();
}

test('OpenCode usage is collected from its local database and counted by budgets', async (t) => {
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    t.skip('node:sqlite unavailable');
    return;
  }
  if (typeof sqlite.DatabaseSync !== 'function') {
    t.skip('node:sqlite unavailable');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-opencode-usage-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const other = path.join(base, 'other');
  const configDir = path.join(base, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const dbFile = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  const now = Date.now();
  const slash = (value) => value.replace(/\\/g, '/');
  await createDatabase(dbFile, [
    { id: 'ses_1', directory: slash(project), model: JSON.stringify({ id: 'gpt-x', providerID: 'openai' }), cost: 0.75, input: 100, output: 50, cacheRead: 20, cacheWrite: 5, created: now - 5000, updated: now },
    { id: 'ses_2', directory: project, model: 'plain-model', cost: 0, input: 10, output: 4, cacheRead: 0, cacheWrite: 0, created: now - 1000, updated: now - 500 },
    { id: 'ses_other', directory: slash(other), model: 'gpt-x', cost: 9, input: 999, output: 999, cacheRead: 0, cacheWrite: 0, created: now, updated: now },
  ]);
  const env = { HOME: home, USERPROFILE: home, OPENCODE_DB: dbFile, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  assert.equal(openCodeDatabasePath(env), dbFile);

  const collected = await collectOpenCodeUsage(project, env);
  assert.equal(collected.available, true);
  assert.equal(collected.rows.length, 2);
  const first = collected.rows.find((row) => row.id === 'ses_1');
  assert.equal(first.tool, 'OpenCode');
  assert.equal(first.model, 'gpt-x');
  assert.equal(first.input, 100);
  assert.equal(first.output, 50);
  assert.equal(first.cacheRead, 20);
  assert.equal(first.cacheWrite, 5);
  assert.equal(first.reportedUsd, 0.75);
  assert.equal(first.reported, 1);
  const second = collected.rows.find((row) => row.id === 'ses_2');
  assert.equal(second.model, 'plain-model');
  assert.equal(second.reported, 1);
  assert.equal(second.reportedUsd, 0);
  const coverage = usageCoverage(collected);
  assert.equal(coverage.openCode, 'ok');
  assert.deepEqual(coverage.excluded, ['Embit']);
  assert.equal(coverage.counted.includes('OpenCode'), true);

  const usage = await collectProjectUsage(project, env, { configDir });
  assert.equal(usage.rows.some((row) => row.tool === 'OpenCode' && row.id === 'ses_1'), true);
  assert.equal(usage.coverage.openCode, 'ok');

  await saveProjectBudget({ configDir, projectPath: project, dayLimitUsd: 0.5, monthLimitUsd: null });
  const status = await checkProjectBudget({ configDir, projectPath: project, env });
  assert.equal(status.exceeded, true);
  assert.equal(status.periods[0].spent, 0.75);
  assert.equal(status.usage.coverage.openCode, 'ok');
});

test('missing or unreadable OpenCode databases degrade to empty coverage', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-opencode-missing-'));
  try {
    const env = { HOME: base, USERPROFILE: base, OPENCODE_DB: path.join(base, 'missing.db') };
    const missing = await collectOpenCodeUsage(base, env);
    assert.equal(missing.available, false);
    assert.equal(missing.reason, 'missing');
    assert.deepEqual(missing.rows, []);
    const coverage = usageCoverage(missing);
    assert.equal(coverage.openCode, 'missing');
    assert.equal(coverage.counted.includes('OpenCode'), false);

    const bad = path.join(base, 'bad.db');
    fs.writeFileSync(bad, 'not sqlite');
    const failed = await collectOpenCodeUsage(base, { ...env, OPENCODE_DB: bad });
    assert.equal(failed.available, false);
    assert.equal(failed.rows.length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
