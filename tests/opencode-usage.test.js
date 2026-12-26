import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectOpenCodeUsage, openCodeDatabasePath, usageCoverage } from '../src/opencode-usage.js';
import { collectProjectUsage } from '../src/session-history.js';
import { checkProjectBudget, saveProjectBudget } from '../src/project-budgets.js';
import { usageDay } from '../src/usage-index.js';

async function createDatabase(file, sessions, messages = []) {
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session (
    id TEXT PRIMARY KEY, directory TEXT, model TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
    tokens_cache_read INTEGER, tokens_cache_write INTEGER,
    time_created INTEGER, time_updated INTEGER
  )`);
  const insertSession = db.prepare(`INSERT INTO session (id, directory, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of sessions) {
    insertSession.run(
      row.id, row.directory, row.model, row.cost,
      row.input, row.output, row.reasoning || 0, row.cacheRead, row.cacheWrite,
      row.created, row.updated,
    );
  }
  if (messages.length) {
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    const insertMessage = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
    for (const row of messages) {
      insertMessage.run(row.id, row.sessionId, row.time || 1, row.time || 1, JSON.stringify(row.data));
    }
  }
  db.close();
}

function makeDelegateProject(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-opencode-usage-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const other = path.join(base, 'other');
  const configDir = path.join(base, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const dbFile = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  return { base, home, project, other, configDir, dbFile, env: { HOME: home, USERPROFILE: home, OPENCODE_DB: dbFile, CLAUDE_CONFIG_DIR: path.join(home, '.claude') } };
}

test('OpenCode session-level fallback marks positive cost as estimated and zero cost as unknown', async (t) => {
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
  const { project, other, configDir, dbFile, env } = makeDelegateProject(t);
  const now = Date.now();
  const slash = (value) => value.replace(/\\/g, '/');
  await createDatabase(dbFile, [
    { id: 'ses_1', directory: slash(project), model: JSON.stringify({ id: 'gpt-x', providerID: 'openai' }), cost: 0.75, input: 100, output: 50, cacheRead: 20, cacheWrite: 5, created: now - 5000, updated: now },
    { id: 'ses_2', directory: project, model: 'plain-model', cost: 0, input: 10, output: 4, cacheRead: 0, cacheWrite: 0, created: now - 1000, updated: now - 500 },
    { id: 'ses_other', directory: slash(other), model: 'gpt-x', cost: 9, input: 999, output: 999, cacheRead: 0, cacheWrite: 0, created: now, updated: now },
  ]);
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
  // OpenCode computes cost locally, so positive values are estimates, not reported billing.
  assert.equal(first.estimated, 1);
  assert.equal(first.estimatedUsd, 0.75);
  assert.equal(first.reported, 0);
  const second = collected.rows.find((row) => row.id === 'ses_2');
  assert.equal(second.model, 'plain-model');
  // cost 0 is ambiguous (free or unpriced model) and must not count as a known $0.
  assert.equal(second.events, 1);
  assert.equal(second.reported, 0);
  assert.equal(second.estimated, 0);
  assert.equal(second.reportedUsd, 0);
  assert.equal(second.estimatedUsd, 0);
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

test('OpenCode messages give per-day and per-model attribution with reasoning folded into output', async (t) => {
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
  const { project, dbFile, env } = makeDelegateProject(t);
  const todayNoon = new Date();
  todayNoon.setHours(12, 0, 0, 0);
  const yesterdayNoon = new Date(todayNoon);
  yesterdayNoon.setDate(todayNoon.getDate() - 1);
  const dayA = usageDay(yesterdayNoon.getTime());
  const dayB = usageDay(todayNoon.getTime());
  const slash = (value) => value.replace(/\\/g, '/');
  await createDatabase(
    dbFile,
    [
      { id: 'ses_msg', directory: slash(project), model: 'fallback-model', cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, created: yesterdayNoon.getTime(), updated: todayNoon.getTime() },
      { id: 'ses_legacy', directory: slash(project), model: 'legacy', cost: 0, input: 5, output: 6, reasoning: 4, cacheRead: 1, cacheWrite: 0, created: todayNoon.getTime(), updated: todayNoon.getTime() },
    ],
    [
      {
        id: 'msg_1', sessionId: 'ses_msg', time: yesterdayNoon.getTime(),
        data: { role: 'assistant', modelID: 'm-a', providerID: 'openai', cost: 0.5, time: { created: yesterdayNoon.getTime(), completed: yesterdayNoon.getTime() + 1000 }, tokens: { input: 100, output: 20, reasoning: 30, cache: { read: 10, write: 5 } } },
      },
      {
        id: 'msg_2', sessionId: 'ses_msg', time: todayNoon.getTime(),
        data: { role: 'assistant', modelID: 'm-b', cost: 0, time: { created: todayNoon.getTime(), completed: todayNoon.getTime() + 1000 }, tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } },
      },
      {
        id: 'msg_zero', sessionId: 'ses_msg', time: todayNoon.getTime(),
        data: { role: 'assistant', modelID: 'm-b', cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      },
      {
        id: 'msg_user', sessionId: 'ses_msg', time: todayNoon.getTime(),
        data: { role: 'user', text: 'hi' },
      },
    ],
  );

  const collected = await collectOpenCodeUsage(project, env);
  assert.equal(collected.available, true);
  const msgRows = collected.rows.filter((row) => row.id === 'ses_msg');
  assert.equal(msgRows.length, 2);
  const rowA = msgRows.find((row) => row.model === 'm-a');
  assert.ok(rowA);
  assert.equal(rowA.day, dayA);
  assert.equal(rowA.input, 100);
  assert.equal(rowA.output, 50, 'reasoning tokens are folded into output');
  assert.equal(rowA.cacheRead, 10);
  assert.equal(rowA.cacheWrite, 5);
  assert.equal(rowA.estimated, 1);
  assert.equal(rowA.estimatedUsd, 0.5);
  assert.equal(rowA.reported, 0);
  const rowB = msgRows.find((row) => row.model === 'm-b');
  assert.ok(rowB);
  assert.equal(rowB.day, dayB);
  assert.equal(rowB.input, 7);
  assert.equal(rowB.output, 3);
  assert.equal(rowB.events, 1, 'zero-token and user messages are skipped');
  assert.equal(rowB.reported, 0);
  assert.equal(rowB.estimated, 0, 'zero cost stays unknown');

  const legacy = collected.rows.find((row) => row.id === 'ses_legacy');
  assert.ok(legacy, 'sessions without message rows fall back to session totals');
  assert.equal(legacy.model, 'legacy');
  assert.equal(legacy.day, dayB);
  assert.equal(legacy.input, 5);
  assert.equal(legacy.output, 10, 'session reasoning is folded into output');
  assert.equal(legacy.cacheRead, 1);
  assert.equal(legacy.estimated, 0);
  assert.equal(legacy.reported, 0);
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
