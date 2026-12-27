import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendDelegation,
  clearDelegations,
  DELEGATION_ARCHIVE_VERSION,
  handleDelegationArchive,
  listDelegations,
  MAX_DELEGATION_OUTPUT,
  MAX_DELEGATION_RECORD_BYTES,
} from '../src/delegation-archive.js';

function makeDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-delegation-archive-')));
}

function makeHandler(configDir) {
  return async function request(requestPath, method = 'GET', body) {
    const url = new URL(`http://localhost${requestPath}`);
    let response;
    const handled = await handleDelegationArchive({
      pathname: url.pathname,
      method,
      url,
      req: {},
      res: {},
      configDir,
      readJsonBody: async () => body,
      sendJson: (_res, status, data) => { response = { status, data }; },
      log: { warn() {} },
    });
    assert.equal(handled, true);
    assert.ok(response);
    return response;
  };
}

function record(overrides = {}) {
  return {
    at: 1000,
    prompt: 'run tests and report evidence',
    outcome: 'idle',
    ok: true,
    elapsedMs: 1234,
    bytes: 30,
    output: 'tests passed',
    truncated: false,
    pane: { id: 'p1', title: 'Claude', cwd: '/repo', projectPath: '/repo', agentId: 'claude', agentName: 'Claude', status: 'idle', secret: 'drop-me' },
    attention: null,
    ...overrides,
  };
}

test('delegation archive stores sanitized results, lists newest first and clears one project', async () => {
  const root = makeDir();
  try {
    const request = makeHandler(root);
    const empty = await request('/api/delegation-archive?projectPath=/repo');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.records, []);

    const first = await request('/api/delegation-archive', 'POST', { projectPath: '/repo', record: record() });
    assert.equal(first.status, 200);
    assert.ok(first.data.record.id);
    assert.equal(first.data.record.pane.secret, undefined);
    assert.equal(first.data.count, 1);

    const second = await request('/api/delegation-archive', 'POST', {
      projectPath: '/repo',
      record: record({ at: 2000, prompt: 'second', outcome: 'attention', ok: false, output: '\u001b[31mblocked\u001b[0m\nApprove?', attention: { kind: 'permission', detail: 'Approve?', since: 1500 } }),
    });
    assert.equal(second.status, 200);
    assert.equal(second.data.record.output, 'blocked\nApprove?');
    assert.equal(second.data.record.attention.kind, 'permission');

    const other = await request('/api/delegation-archive', 'POST', { projectPath: '/other', record: record({ prompt: 'other project' }) });
    assert.equal(other.status, 200);

    const listed = await request('/api/delegation-archive?projectPath=/repo&limit=1');
    assert.equal(listed.status, 200);
    assert.equal(listed.data.records.length, 1);
    assert.equal(listed.data.records[0].prompt, 'second');

    const all = await request('/api/delegation-archive?projectPath=/repo');
    assert.deepEqual(all.data.records.map((item) => item.prompt), ['second', 'run tests and report evidence']);

    const cleared = await request('/api/delegation-archive?projectPath=/repo', 'DELETE');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.cleared, true);
    assert.deepEqual((await request('/api/delegation-archive?projectPath=/repo')).data.records, []);
    assert.equal((await request('/api/delegation-archive?projectPath=/other')).data.records.length, 1);

    const badPath = await request('/api/delegation-archive?projectPath=relative');
    assert.equal(badPath.status, 400);
    assert.equal(badPath.data.code, 'INVALID_PROJECT_PATH');
    const badRecord = await request('/api/delegation-archive', 'POST', { projectPath: '/repo', record: { prompt: '' } });
    assert.equal(badRecord.status, 400);
    assert.equal(badRecord.data.code, 'INVALID_DELEGATION_RECORD');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('delegation archive enforces output, record size and per-project caps', async () => {
  const root = makeDir();
  try {
    const file = path.join(root, 'delegation-archive.json');
    const huge = await appendDelegation(file, '/repo', record({
      prompt: 'p'.repeat(10000),
      output: `start\u001b[32m${'x'.repeat(50000)}`,
      truncated: true,
    }), { log: { warn() {} } });
    assert.ok(huge.record.output.length <= MAX_DELEGATION_OUTPUT);
    assert.equal(huge.record.output.startsWith('start'), true);
    assert.ok(Buffer.byteLength(JSON.stringify(huge.record), 'utf8') <= MAX_DELEGATION_RECORD_BYTES);

    for (let i = 0; i < 105; i += 1) {
      await appendDelegation(file, '/repo', record({ at: 2000 + i, prompt: `round ${i}` }), { log: { warn() {} } });
    }
    const listed = await listDelegations(file, '/repo', { limit: 200, log: { warn() {} } });
    assert.equal(listed.records.length, 100);
    assert.equal(listed.records[0].prompt, 'round 104');
    assert.equal(listed.records.at(-1).prompt, 'round 5');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('delegation archive survives reload, quarantines corrupt files and serializes concurrent appends', async () => {
  const root = makeDir();
  try {
    const file = path.join(root, 'delegation-archive.json');
    await Promise.all(Array.from({ length: 12 }, (_, i) => appendDelegation(file, '/repo', record({ at: 1000 + i, prompt: `concurrent ${i}` }), { log: { warn() {} } })));
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.projects[Object.keys(parsed.projects)[0]].records.length, 12);
    const persisted = await listDelegations(file, '/repo', { log: { warn() {} } });
    assert.equal(persisted.records.length, 12);

    const cleared = await clearDelegations(file, '/repo', { log: { warn() {} } });
    assert.equal(cleared.cleared, true);

    fs.writeFileSync(file, '{not-json');
    const recovered = await listDelegations(file, '/repo', { log: { warn() {} } });
    assert.deepEqual(recovered.records, []);
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('delegation-archive.json.corrupt-')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses future-version and oversized archives without quarantining or overwriting them', async () => {
  const root = makeDir();
  const file = path.join(root, 'delegation-archive.json');
  try {
    const request = makeHandler(root);
    const future = `${JSON.stringify({ version: DELEGATION_ARCHIVE_VERSION + 1, revision: 5, projects: {} })}\n`;
    fs.writeFileSync(file, future);
    for (const [requestPath, method, body] of [
      ['/api/delegation-archive?projectPath=/repo', 'GET'],
      ['/api/delegation-archive', 'POST', { projectPath: '/repo', record: record({ prompt: 'future write' }) }],
    ]) {
      const response = await request(requestPath, method, body);
      assert.equal(response.status, 409);
      assert.equal(response.data.code, 'STORE_VERSION_AHEAD');
      assert.match(response.data.error, /拒绝覆盖/);
      assert.equal(fs.readFileSync(file, 'utf8'), future);
    }
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('delegation-archive.json.corrupt-')), false);

    fs.writeFileSync(file, '{');
    fs.truncateSync(file, 32 * 1024 * 1024 + 1);
    const oversizedSize = fs.statSync(file).size;
    for (const [requestPath, method, body] of [
      ['/api/delegation-archive?projectPath=/repo', 'GET'],
      ['/api/delegation-archive', 'POST', { projectPath: '/repo', record: record({ prompt: 'oversized write' }) }],
    ]) {
      const response = await request(requestPath, method, body);
      assert.equal(response.status, 413);
      assert.equal(response.data.code, 'STORE_TOO_LARGE');
      assert.equal(fs.statSync(file).size, oversizedSize);
    }
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('delegation-archive.json.corrupt-')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
