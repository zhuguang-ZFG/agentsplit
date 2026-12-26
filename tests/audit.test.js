import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendAudit,
  auditFilePath,
  normalizeAuditEntry,
  readAuditLog,
  sanitizeAuditText,
} from '../src/audit.js';

test('normalizeAuditEntry sanitizes secrets, control chars and derives result from status', () => {
  const entry = normalizeAuditEntry({
    actor: 'mcp',
    method: 'post',
    route: '/api/tasks/../x?token=abc123',
    status: 409,
    ms: 1735000000000,
    reqId: 'r-1234',
    project: 'C:/repo',
    target: '/api/panes/p1/input',
    durationMs: 42.6,
    summary: 'Bearer sk-secret123456789 api_key=supersecret',
  });
  assert.equal(entry.actor, 'mcp');
  assert.equal(entry.method, 'POST');
  assert.equal(entry.status, 409);
  assert.equal(entry.result, 'denied');
  assert.equal(entry.reqId, 'r-1234');
  assert.equal(entry.durationMs, 43);
  assert.equal(entry.summary.includes('secret123456789'), false);
  assert.equal(entry.summary.includes('supersecret'), false);
  assert.equal(entry.route.includes('abc123'), false);
  assert.equal(entry.ts, new Date(1735000000000).toISOString());
  const fallback = normalizeAuditEntry({ actor: 'weird', status: 503, route: '/api/x' });
  assert.equal(fallback.actor, 'ui');
  assert.equal(fallback.result, 'error');
  assert.match(sanitizeAuditText('ghp_abcdefghijklmnop 123'), /redacted/);
});

test('appendAudit and readAuditLog filter, order and bound results', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectA = path.join(dir, 'repo');
  const projectB = path.join(dir, 'other');
  await appendAudit(dir, { actor: 'ui', method: 'POST', route: '/api/tasks', status: 201, ms: 1000, reqId: 'r-a', project: projectA });
  await appendAudit(dir, { actor: 'mcp', method: 'POST', route: '/api/panes', status: 200, ms: 2000, reqId: 'r-b', project: projectA });
  await appendAudit(dir, { actor: 'read', method: 'POST', route: '/api/tasks', status: 403, ms: 3000, reqId: 'r-c', project: projectB });
  assert.ok(fs.existsSync(auditFilePath(dir)));

  const all = await readAuditLog(dir, {});
  assert.deepEqual(all.map((entry) => entry.reqId), ['r-c', 'r-b', 'r-a']);
  assert.deepEqual((await readAuditLog(dir, { actor: 'mcp' })).map((entry) => entry.reqId), ['r-b']);
  assert.deepEqual((await readAuditLog(dir, { project: projectA })).map((entry) => entry.reqId), ['r-b', 'r-a']);
  assert.deepEqual((await readAuditLog(dir, { since: 2500 })).map((entry) => entry.reqId), ['r-c']);
  assert.deepEqual((await readAuditLog(dir, { limit: 1 })).map((entry) => entry.reqId), ['r-c']);
  assert.deepEqual(await readAuditLog(path.join(dir, 'missing'), {}), []);
});

test('appendAudit rotates oversize files and keeps three older generations', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-audit-rot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await appendAudit(dir, { method: 'POST', route: '/api/a', status: 200, summary: 'x'.repeat(150) }, { maxBytes: 180 });
  for (let index = 0; index < 3; index += 1) {
    await appendAudit(
      dir,
      { method: 'POST', route: `/api/b${index}`, status: 200, summary: 'y'.repeat(150) },
      { maxBytes: 180 },
    );
  }
  const file = auditFilePath(dir);
  assert.equal(fs.existsSync(`${file}.1`), true);
  assert.equal(fs.existsSync(`${file}.2`), true);
  assert.equal(fs.existsSync(`${file}.3`), true);
  const current = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(current.length, 1);
  assert.match(current[0], /\/api\/b2/);
});
