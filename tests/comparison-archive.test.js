import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleAgentComparison } from '../src/agent-comparison.js';
import { comparisonTarget } from '../public/src/comparison-target.js';
import {
  COMPARISON_ARCHIVE_VERSION,
  MAX_STORED_OUTPUT,
  MAX_STORED_RECORD_BYTES,
  listComparisonRecords,
  readComparisonArchive,
  saveComparisonRecords,
  upsertComparisonRecord,
} from '../src/comparison-archive.js';

const ARCHIVE_FILE = 'agent-comparison.json';

function makeManager(panes) {
  const byId = new Map(panes.map((pane) => [pane.id, pane]));
  const written = [];
  return {
    written,
    getMeta: (id) => byId.get(id),
    write: (id, data) => {
      written.push({ id, data });
      return true;
    },
  };
}

function makePane(id, projectPath) {
  return {
    id,
    createdAt: 1,
    restarts: 0,
    running: true,
    remote: false,
    inputLocked: false,
    status: 'idle',
    agent: { id: 'omp', name: 'OMP', source: 'process', process: { pid: 42 } },
    agentSession: { id: `sess-${id}`, path: path.join(projectPath, `.${id}.jsonl`) },
    cwd: projectPath,
    projectPath,
  };
}

function makeRequest({ configDir, manager } = {}) {
  return async function request(requestPath, method = 'GET', body) {
    const url = new URL(`http://localhost${requestPath}`);
    let response;
    const handled = await handleAgentComparison({
      pathname: url.pathname,
      method,
      url,
      req: {},
      res: {},
      manager,
      configDir,
      readJsonBody: async () => body,
      sendJson: (_res, status, data) => { response = { status, data }; },
      log: { warn() {} },
    });
    assert.equal(handled, true);
    assert.ok(response, `${method} ${requestPath} returned no response`);
    return response;
  };
}

function record(prompt, at, paneCount = 2, output = 'ok') {
  return {
    prompt,
    at,
    panes: Array.from({ length: paneCount }, (_, i) => ({
      name: `Agent ${i}`,
      target: { id: `p${i}`, agentId: 'omp', source: 'process' },
      session: `s${i}`,
      output,
      usage: '',
      stopped: 0,
    })),
  };
}

function archiveUrl(projectPath, extra = '') {
  return `/api/agent-comparison/archive?projectPath=${encodeURIComponent(projectPath)}${extra}`;
}

function tempRoot(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agentsplit-comparison-${name}-`));
}

test('archive starts empty and validates project paths', async () => {
  const root = tempRoot('empty');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const request = makeRequest({ configDir });
    let response = await request(archiveUrl(projectPath));
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { revision: 0, projectPath, records: [] });

    response = await request(archiveUrl('relative/project'));
    assert.equal(response.status, 400);
    assert.equal(response.data.code, 'INVALID_PROJECT_PATH');

    response = await request('/api/agent-comparison/archive');
    assert.equal(response.status, 400);
    assert.equal(response.data.code, 'INVALID_PROJECT_PATH');

    response = await request('/api/agent-comparison/archive', 'PATCH');
    assert.equal(response.status, 405);

    response = await request('/api/agent-comparison', 'GET');
    assert.equal(response.status, 405);

    response = await request(archiveUrl(projectPath), 'GET');
    assert.equal(response.status, 200);
    response = await makeRequest({})(archiveUrl(projectPath));
    assert.equal(response.status, 503);
    assert.equal(response.data.code, 'ARCHIVE_UNAVAILABLE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PUT saves sanitized records and GET returns them newest first', async () => {
  const root = tempRoot('save');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const request = makeRequest({ configDir });
    let response = await request(archiveUrl(projectPath), 'PUT', {
      projectPath,
      records: [record('first round', 1000), record('second round', 2000)],
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.revision, 1);
    assert.equal(response.data.projectPath, projectPath);
    assert.equal(response.data.dropped, 0);
    assert.equal(response.data.records.length, 2);
    assert.equal(response.data.records[0].prompt, 'second round');
    assert.equal(response.data.records[1].prompt, 'first round');
    assert.ok(response.data.records.every((item) => typeof item.id === 'string' && item.id));

    response = await request(archiveUrl(projectPath, '&limit=1'));
    assert.equal(response.status, 200);
    assert.equal(response.data.revision, 1);
    assert.equal(response.data.records.length, 1);
    assert.equal(response.data.records[0].prompt, 'second round');

    response = await request(archiveUrl(projectPath));
    assert.equal(response.data.records.length, 2);

    response = await request(archiveUrl(projectPath), 'POST', {
      projectPath,
      records: [record('post round', 3000)],
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.revision, 2);
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['post round']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PUT with a stale revision returns 409 ARCHIVE_REVISION and preserves newer rounds', async () => {
  const root = tempRoot('revision');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const request = makeRequest({ configDir });
    let response = await request(archiveUrl(projectPath), 'GET');
    assert.equal(response.status, 200);
    assert.equal(response.data.revision, 0);

    response = await request(archiveUrl(projectPath), 'PUT', {
      projectPath, revision: 0, records: [record('first writer', 1000)],
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.revision, 1);

    // Second window still holds revision 0 (its pre-save snapshot).
    const staleRecords = [record('first writer', 1000), record('second writer', 2000)];
    response = await request(archiveUrl(projectPath), 'PUT', {
      projectPath, revision: 0, records: staleRecords,
    });
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'ARCHIVE_REVISION');
    assert.equal(response.data.revision, 1);
    response = await request(archiveUrl(projectPath), 'GET');
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['first writer']);

    // Retrying with the fresh revision merges both writers' rounds.
    response = await request(archiveUrl(projectPath), 'PUT', {
      projectPath, revision: 1, records: staleRecords,
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.revision, 2);
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['second writer', 'first writer']);

    response = await request(archiveUrl(projectPath), 'PUT', { projectPath, revision: 'bad', records: [] });
    assert.equal(response.status, 400);
    assert.equal(response.data.code, 'INVALID_REVISION');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keeps only the newest 8 rounds per project', async () => {
  const root = tempRoot('limit');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const request = makeRequest({ configDir });
    const records = Array.from({ length: 10 }, (_, i) => record(`round ${i}`, 1000 + i));
    const response = await request(archiveUrl(projectPath), 'PUT', { projectPath, records });
    assert.equal(response.status, 200);
    assert.equal(response.data.records.length, 8);
    assert.equal(response.data.dropped, 2);
    assert.deepEqual(response.data.records.map((item) => item.prompt), [
      'round 9', 'round 8', 'round 7', 'round 6', 'round 5', 'round 4', 'round 3', 'round 2',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('caps per-pane output, record bytes and prompt length while stripping control chars', async () => {
  const root = tempRoot('caps');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const request = makeRequest({ configDir });
    const noisy = record('noisy', 3000, 6, `\u001b[31mred\u001b[0m\u0000\u0007${'汉'.repeat(30000)}`);
    const longPrompt = record('p'.repeat(7000), 4000);
    let response = await request(archiveUrl(projectPath), 'PUT', { projectPath, records: [noisy, longPrompt] });
    assert.equal(response.status, 200);
    assert.equal(response.data.records.length, 2);

    const stored = response.data.records.find((item) => item.prompt === 'noisy');
    assert.ok(stored);
    assert.equal(stored.panes.length, 6);
    for (const pane of stored.panes) {
      assert.ok(pane.output.length <= MAX_STORED_OUTPUT);
      assert.ok(pane.output.startsWith('red'));
      assert.doesNotMatch(pane.output, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(stored), 'utf8') <= MAX_STORED_RECORD_BYTES);

    const cappedPrompt = response.data.records.find((item) => item.prompt !== 'noisy');
    assert.ok(cappedPrompt);
    assert.equal(cappedPrompt.prompt.length, 6000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects invalid paths and records without corrupting existing history', async () => {
  const root = tempRoot('invalid');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const request = makeRequest({ configDir });
    let response = await request(archiveUrl(projectPath), 'PUT', { projectPath, records: [record('kept', 1000)] });
    assert.equal(response.status, 200);

    response = await request(archiveUrl(projectPath), 'PUT', { projectPath: 'relative/path', records: [] });
    assert.equal(response.status, 400);
    assert.equal(response.data.code, 'INVALID_PROJECT_PATH');

    response = await request(archiveUrl(projectPath), 'PUT', { projectPath, records: 'nope' });
    assert.equal(response.status, 400);
    assert.equal(response.data.code, 'INVALID_RECORDS');

    response = await request(archiveUrl(projectPath), 'PUT', {
      projectPath,
      records: [null, { prompt: 'no panes', at: 1 }, { prompt: 'bad target', at: 2, panes: [{ target: {} }] }],
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.dropped, 3);
    assert.deepEqual(response.data.records, []);

    response = await request(archiveUrl(projectPath));
    assert.deepEqual(response.data.records, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('clears one project and leaves others untouched', async () => {
  const root = tempRoot('clear');
  const configDir = path.join(root, 'config');
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  try {
    const request = makeRequest({ configDir });
    await request(archiveUrl(projectA), 'PUT', { projectPath: projectA, records: [record('A round', 1000)] });
    await request(archiveUrl(projectB), 'PUT', { projectPath: projectB, records: [record('B round', 2000)] });

    let response = await request(archiveUrl(projectA));
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['A round']);
    response = await request(archiveUrl(projectB));
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['B round']);

    response = await request(archiveUrl(projectA), 'DELETE');
    assert.equal(response.status, 200);
    assert.equal(response.data.cleared, true);
    assert.ok(response.data.revision >= 3);

    response = await request(archiveUrl(projectA));
    assert.deepEqual(response.data.records, []);
    response = await request(archiveUrl(projectB));
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['B round']);

    response = await request(archiveUrl(projectA), 'DELETE');
    assert.equal(response.status, 200);
    assert.equal(response.data.cleared, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persists to disk with a versioned envelope and survives reload', async () => {
  const root = tempRoot('reload');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  const filePath = path.join(configDir, ARCHIVE_FILE);
  try {
    const request = makeRequest({ configDir });
    await request(archiveUrl(projectPath), 'PUT', {
      projectPath,
      records: [record('persisted', 5000, 2, 'output line')],
    });
    const archive = await readComparisonArchive(filePath, { log: { warn() {} } });
    assert.equal(archive.version, COMPARISON_ARCHIVE_VERSION);
    assert.equal(archive.revision, 1);
    const key = Object.keys(archive.projects)[0];
    assert.ok(key);
    assert.equal(archive.projects[key].projectPath, projectPath);
    assert.equal(archive.projects[key].records[0].prompt, 'persisted');
    assert.equal(archive.projects[key].records[0].panes[0].output, 'output line');
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).version, COMPARISON_ARCHIVE_VERSION);

    const reloaded = await makeRequest({ configDir })(archiveUrl(projectPath));
    assert.equal(reloaded.status, 200);
    assert.deepEqual(reloaded.data.records.map((item) => item.prompt), ['persisted']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('serializes concurrent saves into valid JSON', async () => {
  const root = tempRoot('concurrent');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  const filePath = path.join(configDir, ARCHIVE_FILE);
  try {
    const request = makeRequest({ configDir });
    const responses = await Promise.all(['a', 'b', 'c'].map((name, i) =>
      request(archiveUrl(projectPath), 'PUT', { projectPath, records: [record(name, 1000 + i)] })));
    assert.ok(responses.every((response) => response.status === 200));
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(onDisk.version, COMPARISON_ARCHIVE_VERSION);
    assert.equal(onDisk.revision, 3);

    const response = await request(archiveUrl(projectPath));
    assert.equal(response.status, 200);
    assert.equal(response.data.records.length, 1);
    assert.ok(['a', 'b', 'c'].includes(response.data.records[0].prompt));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quarantines a corrupt archive instead of crashing', async () => {
  const root = tempRoot('corrupt');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  const filePath = path.join(configDir, ARCHIVE_FILE);
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(filePath, '{not json');
    const request = makeRequest({ configDir });
    let response = await request(archiveUrl(projectPath));
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.records, []);
    const quarantined = fs.readdirSync(configDir).filter((name) => name.startsWith(`${ARCHIVE_FILE}.corrupt-`));
    assert.equal(quarantined.length, 1);
    assert.equal(fs.readFileSync(path.join(configDir, quarantined[0]), 'utf8'), '{not json');

    response = await request(archiveUrl(projectPath), 'PUT', { projectPath, records: [record('after corrupt', 1000)] });
    assert.equal(response.status, 200);
    response = await request(archiveUrl(projectPath));
    assert.deepEqual(response.data.records.map((item) => item.prompt), ['after corrupt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plain POST still dispatches to idle panes with a mock manager', async () => {
  const root = tempRoot('dispatch');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  try {
    const panes = [makePane('p1', projectPath), makePane('p2', projectPath)];
    const manager = makeManager(panes);
    const request = makeRequest({ configDir, manager });
    const response = await request('/api/agent-comparison', 'POST', {
      projectPath,
      prompt: 'compare this',
      targets: panes.map(comparisonTarget),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { sent: ['p1', 'p2'], failed: [] });
    assert.deepEqual(manager.written, [
      { id: 'p1', data: 'compare this\r' },
      { id: 'p2', data: 'compare this\r' },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('upserts one round by id and evicts the oldest rounds across projects', async () => {
  const root = tempRoot('evict');
  const configDir = path.join(root, 'config');
  const filePath = path.join(configDir, ARCHIVE_FILE);
  try {
    const projectPath = path.join(root, 'project');
    const saved = await saveComparisonRecords(filePath, projectPath, [record('first', 1000), record('second', 2000)]);
    const secondId = saved.records.find((item) => item.prompt === 'second').id;
    const upserted = await upsertComparisonRecord(filePath, projectPath, { ...record('second updated', 2000), id: secondId });
    assert.equal(upserted.records.length, 2);
    assert.deepEqual(upserted.records.map((item) => item.prompt), ['second updated', 'first']);

    for (let project = 0; project < 25; project += 1) {
      const target = path.join(root, `project-${project}`);
      await saveComparisonRecords(filePath, target, Array.from({ length: 8 }, (_, i) =>
        record(`p${project}-${i}`, project * 10 + i)));
    }
    const projectPath26 = path.join(root, 'project-26');
    await saveComparisonRecords(filePath, projectPath26, [record('newest', 999)]);

    const archive = await readComparisonArchive(filePath);
    const all = Object.values(archive.projects).flatMap((project) => project.records);
    assert.equal(all.length, 200);
    const key0 = Object.keys(archive.projects).find((key) => archive.projects[key].projectPath === path.join(root, 'project-0'));
    assert.ok(archive.projects[key0].records.length < 8);
    assert.ok(!archive.projects[key0].records.some((item) => item.at === 0));

    const listed = await listComparisonRecords(filePath, projectPath);
    assert.equal(listed.records[0].prompt, 'second updated');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses future-version and oversized archives without quarantining or overwriting them', async () => {
  const root = tempRoot('refusal');
  const configDir = path.join(root, 'config');
  const projectPath = path.join(root, 'project');
  const filePath = path.join(configDir, ARCHIVE_FILE);
  try {
    fs.mkdirSync(configDir, { recursive: true });
    const request = makeRequest({ configDir });

    const future = `${JSON.stringify({ version: COMPARISON_ARCHIVE_VERSION + 1, revision: 5, projects: {} })}\n`;
    fs.writeFileSync(filePath, future);
    for (const [method, body] of [
      ['GET'],
      ['PUT', { projectPath, revision: 5, records: [record('future write', 1000)] }],
    ]) {
      const response = await request(archiveUrl(projectPath), method, body);
      assert.equal(response.status, 409);
      assert.equal(response.data.code, 'STORE_VERSION_AHEAD');
      assert.match(response.data.error, /拒绝覆盖/);
      assert.equal(fs.readFileSync(filePath, 'utf8'), future);
    }
    assert.equal(fs.readdirSync(configDir).some((name) => name.startsWith(`${ARCHIVE_FILE}.corrupt-`)), false);

    fs.writeFileSync(filePath, '{');
    fs.truncateSync(filePath, 32 * 1024 * 1024 + 1);
    const oversizedSize = fs.statSync(filePath).size;
    for (const [method, body] of [
      ['GET'],
      ['PUT', { projectPath, records: [record('oversized write', 1000)] }],
    ]) {
      const response = await request(archiveUrl(projectPath), method, body);
      assert.equal(response.status, 413);
      assert.equal(response.data.code, 'STORE_TOO_LARGE');
      assert.equal(fs.statSync(filePath).size, oversizedSize);
    }
    assert.equal(fs.readdirSync(configDir).some((name) => name.startsWith(`${ARCHIVE_FILE}.corrupt-`)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
