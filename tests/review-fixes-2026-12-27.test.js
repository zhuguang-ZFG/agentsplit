import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyUnifiedPatch, parseUnifiedDiff } from '../src/capabilities/apply-patch.js';
import { createJsonStore } from '../src/store/json-store.js';
import { createMcpServer } from '../src/agent-mcp.js';
import { runWithInput } from '../src/git-changes.js';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';
import * as inbox from '../src/features/inbox-rules.js';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('apply_patch: removed lines starting with "-- " stay inside the hunk', () => {
  const diff = [
    '--- a/query.sql', '+++ b/query.sql', '@@ -1,3 +1,2 @@',
    ' SELECT 1;', '--- old comment', ' SELECT 2;', '',
  ].join('\n');
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  const removed = files[0].hunks[0].lines.find((line) => line.type === '-');
  assert.equal(removed.text, '-- old comment');
});

test('apply_patch: rejects binary/non-UTF-8 targets without modifying bytes', async () => {
  const root = tempDir('agentsplit-patch-bin-');
  try {
    const original = Buffer.concat([Buffer.from('line1\n'), Buffer.from([0xff, 0xfe, 0x00, 0x41]), Buffer.from('\nline2\n')]);
    fs.writeFileSync(path.join(root, 'bin.dat'), original);
    const diff = [
      '--- a/bin.dat', '+++ b/bin.dat', '@@ -1,2 +1,2 @@',
      ' line1', '-line2', '+line2-changed', '',
    ].join('\n');
    await assert.rejects(
      applyUnifiedPatch({ root, diff }),
      (err) => err.code === 'INVALID_ARGUMENTS' && /二进制/.test(err.message),
    );
    assert.deepEqual(fs.readFileSync(path.join(root, 'bin.dat')), original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('apply_patch: preserves a UTF-8 BOM when rewriting a file', async () => {
  const root = tempDir('agentsplit-patch-bom-');
  try {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    fs.writeFileSync(path.join(root, 'bom.txt'), Buffer.concat([bom, Buffer.from('a\nb\n')]));
    const diff = ['--- a/bom.txt', '+++ b/bom.txt', '@@ -1,2 +1,2 @@', ' a', '-b', '+B', ''].join('\n');
    await applyUnifiedPatch({ root, diff });
    const after = fs.readFileSync(path.join(root, 'bom.txt'));
    assert.deepEqual(after.subarray(0, 3), bom);
    assert.equal(after.subarray(3).toString('utf8'), 'a\nB\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('apply_patch: rejects symlinked directories that escape the workspace', async (t) => {
  const base = tempDir('agentsplit-patch-link-');
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  try {
    fs.writeFileSync(path.join(outside, 'target.txt'), 'ORIGINAL\n');
    try {
      fs.symlinkSync(outside, path.join(root, 'lnk'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('symlink creation is not permitted on this host');
      return;
    }
    const diff = ['--- a/lnk/target.txt', '+++ b/lnk/target.txt', '@@ -1 +1 @@', '-ORIGINAL', '+PWNED', ''].join('\n');
    await assert.rejects(
      applyUnifiedPatch({ root, diff }),
      (err) => err.code === 'INVALID_ARGUMENTS',
    );
    assert.equal(fs.readFileSync(path.join(outside, 'target.txt'), 'utf8'), 'ORIGINAL\n');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('apply_patch: multi-file patch rolls back already written files on failure', async () => {
  const base = tempDir('agentsplit-patch-rb-');
  const root = path.join(base, 'root');
  const lockedDir = path.join(root, 'locked');
  fs.mkdirSync(lockedDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(root, 'first.txt'), 'one\n');
    fs.writeFileSync(path.join(lockedDir, 'second.txt'), 'two\n');
    if (process.platform === 'win32') fs.chmodSync(path.join(lockedDir, 'second.txt'), 0o444);
    else fs.chmodSync(lockedDir, 0o555);
    const diff = [
      '--- a/first.txt', '+++ b/first.txt', '@@ -1 +1 @@', '-one', '+ONE',
      '--- a/locked/second.txt', '+++ b/locked/second.txt', '@@ -1 +1 @@', '-two', '+TWO', '',
    ].join('\n');
    await assert.rejects(applyUnifiedPatch({ root, diff }));
    assert.equal(fs.readFileSync(path.join(root, 'first.txt'), 'utf8'), 'one\n');
    assert.equal(fs.readFileSync(path.join(lockedDir, 'second.txt'), 'utf8'), 'two\n');
  } finally {
    try { fs.chmodSync(path.join(lockedDir, 'second.txt'), 0o666); } catch { /* ignore */ }
    try { fs.chmodSync(lockedDir, 0o755); } catch { /* ignore */ }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('JsonStore persists version even when validate returns a fresh object without it', async () => {
  const dir = tempDir('agentsplit-jsonstore-version-');
  try {
    const file = path.join(dir, 'board.json');
    const store = createJsonStore({
      file,
      version: 2,
      defaults: () => ({ revision: 0, items: [] }),
      migrations: { 1: (data) => data },
      quarantine: false,
      validate: (value) => ({
        revision: value?.revision ?? 0,
        items: Array.isArray(value?.items) ? value.items : [],
      }),
    });
    await store.write({ revision: 1, items: ['a'] });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
    const before = fs.statSync(file).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const data = await store.read();
    assert.equal(data.version, 2);
    assert.equal(data.revision, 1);
    assert.equal(fs.statSync(file).mtimeMs, before, 'read must not rewrite a versioned file');
    assert.equal(fs.existsSync(`${file}.bak-v1`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orchestrator: concurrent planGoal waits for in-flight approvePlan and stays unapproved', async () => {
  const configDir = tempDir('agentsplit-orch-race-');
  const projectPath = tempDir('agentsplit-proj-race-');
  const state = { revision: 1, tasks: [] };
  let nextId = 1;
  let releaseCreate;
  let markStarted;
  const gate = new Promise((resolve) => { releaseCreate = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  let delayNextCreate = true;
  const taskBoard = async (method, pathname, body = {}) => {
    if (method === 'GET' && pathname === '/api/tasks') return { revision: state.revision, tasks: structuredClone(state.tasks) };
    if (method === 'POST' && pathname === '/api/tasks') {
      if (delayNextCreate) {
        delayNextCreate = false;
        markStarted();
        await gate;
      }
      const task = { id: `t${nextId++}`, status: 'todo', dependencies: [], ...body };
      state.tasks.push(task);
      state.revision += 1;
      return { revision: state.revision, task: structuredClone(task) };
    }
    throw new Error(`unexpected task board call: ${method} ${pathname}`);
  };
  const orchestrator = createOrchestrator({ configDir, taskBoard });
  try {
    const goal = await orchestrator.createGoal({
      title: 'race',
      projectPath,
      steps: [{ id: 's1', title: '第一步', spec: 'x', acceptance: { commands: ['node --version'] } }],
    });
    await orchestrator.planGoal(goal.id);
    const approving = orchestrator.approvePlan(goal.id);
    await started;
    const replanning = orchestrator.planGoal(goal.id, {
      plan: { steps: [{ id: 'n1', title: '新步骤', acceptance: { commands: ['node --version'] } }] },
    });
    releaseCreate();
    await Promise.all([approving, replanning]);
    const finalGoal = await orchestrator.getGoal(goal.id);
    assert.equal(finalGoal.planRevision, 2);
    assert.equal(finalGoal.approvedRevision, 1);
    assert.equal(finalGoal.status, 'planned');
    assert.equal(state.tasks.length, 1);
  } finally {
    releaseCreate();
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(projectPath, { recursive: true, force: true });
  }
});

test('inbox-rules: concurrent identical events are deduplicated atomically and notify once', async () => {
  const configDir = tempDir('agentsplit-inbox-race-');
  const broadcasts = [];
  let notifications = 0;
  const cleanup = await inbox.start({
    configDir,
    broadcast: (message) => broadcasts.push(message),
    webhookNotifier: { notify: async () => { notifications += 1; return { ok: true }; } },
    logger: { warn() {} },
  });
  try {
    const createRoute = inbox.routes.find((route) => route.method === 'POST' && route.path === '/api/inbox/rules');
    const ingestRoute = inbox.routes.find((route) => route.method === 'POST' && route.path === '/api/inbox/events');
    const historyRoute = inbox.routes.find((route) => route.method === 'GET' && route.path === '/api/inbox/history');
    await createRoute.handler({
      configDir,
      body: { name: 'all-boom', match: { keyword: 'boom' }, actions: { system: true, webhook: true } },
    });
    const event = {
      paneId: 'p1', kind: 'blocked', agent: 'codex', project: '/repo',
      detail: 'boom happened', createdAt: 1000, key: 'evt-dup-1',
    };
    const results = await Promise.all([
      ingestRoute.handler({ configDir, body: event }),
      ingestRoute.handler({ configDir, body: event }),
    ]);
    assert.equal(results.filter((result) => result.event).length, 1);
    assert.equal(results.filter((result) => result.duplicate === true).length, 1);
    const history = await historyRoute.handler({ configDir, query: new Map() });
    assert.equal(history.history.length, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(notifications, 1);
  } finally {
    cleanup();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('runWithInput decodes multi-byte UTF-8 split across stdout chunks', async () => {
  const script = "const b=Buffer.from('中文路径');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),40);";
  const result = await runWithInput(process.execPath, ['-e', script], { timeout: 10000, input: '' });
  assert.equal(result.stdout, '中文路径');
});

test('MCP responds to requests whose id is explicitly null and ignores notifications', async () => {
  const server = createMcpServer({ env: { ...process.env }, configDir: tempDir('agentsplit-mcp-idnull-') });
  const response = await server.handleMessage({ jsonrpc: '2.0', id: null, method: 'ping' });
  assert.deepEqual(response, { jsonrpc: '2.0', id: null, result: {} });
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});
