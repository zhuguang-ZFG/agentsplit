import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizePlan, topologicalOrder } from '../src/autonomy/plan-schema.js';
import { validatePlan } from '../src/autonomy/plan-validator.js';
import { routes as mergeDeskRoutes } from '../src/features/merge-desk.js';
import { gitDiffChanged, syncRemoteWorkspace } from '../src/remote-sync.js';
import { commands as mergeCommands } from '../public/src/features/merge-desk.js';
import { detectPaneModel, probeAgents } from '../src/agent-probe.js';
import { cleanupReplanTasks, releaseRunTasks } from '../src/autonomy/replan-tasks.js';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(repo, args, env = {}) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  });
}

function route(method, url) {
  const found = mergeDeskRoutes.find((item) => item.method === method && item.path === url);
  assert.ok(found, `missing route ${method} ${url}`);
  return found.handler;
}

test('topologicalOrder deduplicates repeated deps and scales linearly on long chains', () => {
  const steps = [
    { id: 'a', deps: [] },
    { id: 'b', deps: ['a', 'a', 'a'] },
    { id: 'c', deps: ['a', 'b'] },
  ];
  assert.deepEqual(topologicalOrder(steps), ['a', 'b', 'c']);
  assert.equal(topologicalOrder([{ id: 'x', deps: ['y'] }, { id: 'y', deps: ['x'] }]), null);

  const chain = Array.from({ length: 400 }, (_, index) => ({
    id: `s${index}`,
    deps: index ? [`s${index - 1}`] : [],
  }));
  assert.deepEqual(topologicalOrder(chain), chain.map((step) => step.id));
});

test('validatePlan auto-serializes overlapping parallel scopes without O(n^2) lookup regressions', () => {
  const steps = Array.from({ length: 24 }, (_, index) => ({
    id: `s${index}`,
    title: `Step ${index}`,
    deps: index ? [`s${index - 1}`] : [],
    scope: { paths: ['src/shared.js'] },
    acceptance: { commands: ['node --version'] },
    risk: 'low',
    isolation: 'worktree',
    estimateUsd: 0,
  }));
  // Remove dependency chains so pairs are actually parallel and overlapping.
  for (const step of steps) step.deps = [];
  const plan = { steps, openQuestions: [] };
  const result = validatePlan(plan, { autoSerialize: true });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errors.length, 0);
  assert.equal(result.order.length, steps.length);
  assert.deepEqual(result.order, topologicalOrder(result.plan.steps));
  // Ancestry propagation avoids quadratic redundant edges: 24 steps -> 23 deps.
  assert.equal(result.plan.steps.reduce((sum, step) => sum + step.deps.length, 0), 23);
  assert.equal(validatePlan(normalizePlan(result.plan), { autoSerialize: true }).ok, true);
  assert.ok(result.warnings.some((item) => item.includes('自动串行化')));

  const direct = validatePlan(plan);
  assert.equal(direct.ok, false);
  assert.ok(direct.errors.some((item) => item.code === 'PARALLEL_SCOPE_CONFLICT'));
});

test('incremental Git sync scopes changes and deletions to the archived subdirectory', async (t) => {
  const root = tempDir(t, 'agentsplit-sync-subdir-');
  const sub = path.join(root, 'project');
  fs.mkdirSync(sub);
  git(root, ['init', '-q']);
  for (const file of ['outside.txt', 'project/old.txt', 'project/outside.txt']) {
    fs.writeFileSync(path.join(root, file), 'base');
  }
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  fs.unlinkSync(path.join(root, 'outside.txt'));
  fs.unlinkSync(path.join(sub, 'old.txt'));
  fs.writeFileSync(path.join(sub, '[new].txt'), 'added');
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'update']);
  assert.deepEqual(await gitDiffChanged(sub, 'HEAD~1', 'HEAD'), {
    changed: ['[new].txt'], deleted: ['old.txt'],
  });
});

test('saving A keeps the selected file B and its unsaved draft across a refresh', async () => {
  const controls = {};
  const querySelector = (id) => (controls[id] ??= { value: '' });
  const side = { exists: true, content: 'original' };
  const conflicts = ['A', 'C', 'B'].map((file) => ({ file, hash: file, base: side, working: side, ours: side, theirs: side }));
  const pending = Promise.withResolvers();
  const select = querySelector('#md-file');
  Object.defineProperty(select, 'innerHTML', { set(html) { this.value = html.includes('"A"') ? 'A' : 'C'; } });
  await mergeCommands(() => ({
    openModal: ({ onMount }) => onMount({ querySelector }), modalHeader: () => '', esc: String,
    apiFetch: async (url) => url.endsWith('/resolve') ? pending.promise : { path: 'repo', conflicts },
  }))[0].run();
  const save = controls['#md-save'].onclick();
  select.value = 'B';
  select.onchange();
  controls['#md-working'].value = 'draft';
  conflicts.shift();
  pending.resolve({ conflictCount: 2 });
  await save;
  assert.equal(select.value, 'B');
  assert.equal(controls['#md-working'].value, 'draft');
  select.value = 'C';
  select.onchange();
  assert.equal(controls['#md-working'].value, 'original');
  select.value = 'B';
  select.onchange();
  assert.equal(controls['#md-working'].value, 'draft');
});

for (const source of ['git', 'worktree']) {
  test(source + ' sync retries interrupted deletion batches before advancing its marker', async (t) => {
    const configDir = tempDir(t, 'ag-sync-batches-');
    const localPath = path.join(configDir, 'project');
    fs.mkdirSync(localPath);
    if (source === 'git') git(localPath, ['init', '-q']);
    const files = Array.from({ length: 505 }, (_, i) => 'file-' + i + '-' + 'x'.repeat(36));
    const commit = (label) => {
      if (source !== 'git') return;
      git(localPath, ['add', '-A']);
      git(localPath, ['commit', '-qm', label]);
    };
    for (const file of [...files, 'keep']) fs.writeFileSync(path.join(localPath, file), 'data');
    commit('initial');
    const workspace = { id: 'batch-' + source, remote: { kind: 'ssh', host: 'example.invalid' } };
    const options = { configDir, localPath, workspace, source, remotePath: '/home/test/project' };
    let marker = '';
    let batches = 0;
    const deleted = new Set();
    const execute = async (_, script, { input }) => {
      if (script.includes('cat --')) return { ok: true, stdout: marker };
      assert.ok(script.length <= 20000);
      const markers = [...script.matchAll(/'(pending-[a-f0-9]+|[a-f0-9]{24})' >/g)].map((match) => match[1]);
      if (script.includes('&& ag_safe_rm ')) {
        assert.ok(markers[0].startsWith('pending-'));
        marker = markers[0];
        if (++batches === 2) return { ok: false, code: 1, stderr: 'simulated interruption' };
        const names = [...script.matchAll(/'file-[^']+'/g)];
        assert.ok(names.length <= 500);
        for (const [name] of names) deleted.add(name.slice(1, -1));
        if (markers.length === 1) assert.equal(input.length, 0);
      }
      marker = markers.at(-1);
      return { ok: true };
    };
    assert.ok((await syncRemoteWorkspace(options, execute)).ok);
    const initial = marker;
    for (const file of files) fs.unlinkSync(path.join(localPath, file));
    commit('remove');
    assert.equal((await syncRemoteWorkspace(options, execute)).ok, false);
    assert.equal(marker, 'pending-' + initial);
    assert.equal(batches, 2);
    const retry = await syncRemoteWorkspace(options, execute);
    assert.equal(retry.deletedFiles, files.length);
    assert.deepEqual(deleted, new Set(files));
    assert.match(marker, /^[a-f0-9]{24}$/);
    assert.notEqual(marker, initial);
    assert.equal((await syncRemoteWorkspace(options, execute)).skipped, true);
  });
}

test('merge desk cannot save placeholder or partial previews as file contents', async () => {
  const controls = {};
  const querySelector = (id) => (controls[id] ??= { value: '' });
  const text = { exists: true, content: 'complete' };
  const binary = { exists: true, binary: true, content: '' };
  const partial = { exists: true, truncated: true, content: 'prefix' };
  const conflicts = [
    { file: 'large', base: text, working: partial, ours: partial, theirs: text },
    { file: 'binary', base: text, working: binary, ours: binary, theirs: { exists: false } },
    { file: 'empty', base: text, working: { exists: true, content: '' }, ours: text, theirs: text },
  ];
  querySelector('#md-file').value = 'large';
  await mergeCommands(() => ({
    openModal: ({ onMount }) => onMount({ querySelector }), modalHeader: () => '', esc: String,
    apiFetch: async () => ({ conflicts }),
  }))[0].run();
  assert.equal(controls['#md-save'].disabled, true);
  assert.equal(controls['#md-use-ours'].disabled, true);
  assert.equal(controls['#md-use-both'].disabled, true);
  controls['#md-use-theirs'].onclick();
  assert.equal(controls['#md-working'].value, 'complete');
  assert.equal(controls['#md-save'].disabled, false);
  controls['#md-file'].value = 'binary';
  controls['#md-file'].onchange();
  assert.equal(controls['#md-save'].disabled, true);
  assert.equal(controls['#md-use-theirs'].disabled, true);
  controls['#md-file'].value = 'empty';
  controls['#md-file'].onchange();
  assert.equal(controls['#md-save'].disabled, false);
  assert.equal(controls['#md-working'].placeholder, '');
});

test('merge desk ignores stale workspace responses and clears old actions on path edits', async () => {
  const controls = {};
  const querySelector = (id) => (controls[id] ??= { value: '' });
  const requests = [];
  const text = { exists: true, content: 'complete' };
  const conflicts = [{ file: 'same', base: text, working: text, ours: text, theirs: text }];
  querySelector('#md-file').value = 'same';
  await mergeCommands(() => ({
    openModal: ({ onMount }) => onMount({ querySelector }), modalHeader: () => '', esc: String,
    apiFetch: () => new Promise((resolve) => requests.push(resolve)),
  }))[0].run();
  controls['#md-path'].value = 'new';
  controls['#md-path'].oninput();
  const refresh = controls['#md-refresh'].onclick();
  requests[1]({ path: 'new', conflicts, operation: 'merge', conflictCount: 1 });
  await refresh;
  requests[0]({ path: 'old', conflicts: [] });
  await Promise.resolve();
  assert.match(controls['#md-summary'].textContent, /new$/);
  assert.equal(controls['#md-save'].disabled, false);
  assert.equal(controls['#md-continue'].disabled, true);
  controls['#md-path'].value = 'another';
  controls['#md-path'].oninput();
  for (const id of ['#md-save', '#md-delete', '#md-abort', '#md-continue']) assert.equal(controls[id].disabled, true);
  assert.equal(controls['#md-working'].value, '');
});

test('merge-desk resolves only the exact selected Git filename', async (t) => {
  const root = tempDir(t, 'agentsplit-merge-names-');
  git(root, ['init', '-q']);
  const names = ['[a].txt', 'a.txt', ' a.txt', '[ab].txt', 'legacy.txt'];
  function commitFiles(label) {
    for (const name of names) fs.writeFileSync(path.join(root, name), label + '\n');
    fs.writeFileSync(path.join(root, 'legacy.txt'), Buffer.from(label + '\xff\n', 'latin1'));
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', label]);
  }
  commitFiles('base');
  git(root, ['checkout', '-qb', 'side']);
  commitFiles('side');
  git(root, ['checkout', '-q', '-']);
  commitFiles('main');
  assert.throws(() => git(root, ['merge', 'side']));
  const status = await route('GET', '/api/merge-desk/status')({ query: new URLSearchParams(), defaultCwd: root });
  assert.equal(status.conflictCount, names.length);
  const legacy = status.conflicts.find((item) => item.file === 'legacy.txt');
  for (const side of [legacy.base, legacy.ours, legacy.theirs, legacy.working]) {
    assert.equal(side.binary, true);
    assert.equal(side.content, '');
  }
  const resolve = route('POST', '/api/merge-desk/resolve');
  const deletion = status.conflicts.find((item) => item.file === '[ab].txt');
  const removed = await resolve({ body: { file: deletion.file, expectedHash: deletion.hash, delete: true }, defaultCwd: root });
  assert.ok(removed.remaining.includes('a.txt'));
  assert.ok(fs.existsSync(path.join(root, 'a.txt')));
  assert.ok(!fs.existsSync(path.join(root, deletion.file)));
  for (const file of ['[a].txt', ' a.txt']) {
    const expectedHash = status.conflicts.find((item) => item.file === file).hash;
    const result = await resolve({ body: { file, expectedHash, content: 'done' }, defaultCwd: root });
    assert.ok(result.remaining.includes('a.txt'));
    assert.ok(!result.remaining.includes(file));
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'done');
  }
});

test('merge-desk status/resolve streams large conflict stages and reports true conflict counts', async (t) => {
  const root = tempDir(t, 'agentsplit-merge-desk-');
  git(root, ['init', '-q']);
  fs.writeFileSync(path.join(root, 'small.txt'), 'base\n');
  fs.writeFileSync(path.join(root, 'large.txt'), 'base\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(root, 'small.txt'), 'theirs\n');
  fs.writeFileSync(path.join(root, 'large.txt'), 'theirs\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'theirs']);
  git(root, ['checkout', '-q', '-']);
  fs.writeFileSync(path.join(root, 'small.txt'), 'ours\n');
  const largeOurs = `ours\n${'A'.repeat(300 * 1024)}\n`;
  fs.writeFileSync(path.join(root, 'large.txt'), largeOurs);
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'ours']);
  try {
    git(root, ['merge', 'feature']);
    assert.fail('expected merge conflict');
  } catch (error) {
    assert.match(String(error.stdout || ''), /CONFLICT/);
  }

  const env = { AGENTSPLIT_GIT: 'git' };
  const status = await route('GET', '/api/merge-desk/status')({
    query: new URLSearchParams({ path: root }),
    defaultCwd: root,
    env,
  });
  assert.equal(status.ok, true);
  assert.equal(status.operation, 'merge');
  assert.equal(status.conflictCount, 2);
  assert.equal(status.conflictsTruncated, false);
  assert.equal(status.conflicts.length, 2);
  const small = status.conflicts.find((item) => item.file === 'small.txt');
  const large = status.conflicts.find((item) => item.file === 'large.txt');
  assert.equal(small.base.content, 'base\n');
  assert.equal(small.ours.content, 'ours\n');
  assert.equal(small.theirs.content, 'theirs\n');
  assert.equal(small.working.hash.length, 64);
  assert.equal(large.ours.exists, true);
  assert.equal(large.ours.truncated, true);
  assert.ok(large.ours.content.length <= 256 * 1024);
  assert.equal(large.working.truncated, true);
  assert.equal(large.working.hash.length, 64);
  assert.equal(large.hash, large.working.hash);

  const resolve = route('POST', '/api/merge-desk/resolve');
  await assert.rejects(
    resolve({ body: { path: root, file: 'small.txt', expectedHash: '0'.repeat(64), content: 'wrong\n' }, defaultCwd: root, env }),
    /FILE_CHANGED|已被其他窗口修改/,
  );
  const first = await resolve({
    body: { path: root, file: 'small.txt', expectedHash: small.hash, content: 'resolved\n' },
    defaultCwd: root, env,
  });
  assert.equal(first.ok, true);
  assert.deepEqual(first.remaining, ['large.txt']);
  assert.equal(first.conflictCount, 1);

  const second = await resolve({
    body: { path: root, file: 'large.txt', expectedHash: large.hash, content: 'resolved-large\n' },
    defaultCwd: root, env,
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.remaining, []);
  assert.equal(second.conflictCount, 0);
});

test('probeAgents keeps per-pane models correct when several Codex panes share one project', async (t) => {
  const root = tempDir(t, 'agentsplit-probe-cache-');
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  };
  const now = new Date();
  const dayDir = path.join(
    env.CODEX_HOME, 'sessions',
    String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'),
  );
  fs.mkdirSync(dayDir, { recursive: true });
  for (const [id, model] of [['11111111-1111-4111-8111-111111111111', 'gpt-one'], ['22222222-2222-4222-8222-222222222222', 'gpt-two']]) {
    const file = path.join(dayDir, `rollout-${id}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { id, cwd, timestamp: now.toISOString() } }),
      JSON.stringify({ type: 'turn_context', payload: { model } }),
    ].join('\n') + '\n');
    assert.deepEqual(
      await detectPaneModel({
        pane: { cwd, agent: { id: 'codex' }, agentSession: { agent: 'codex', id, path: file } },
        env,
        adapter: { id: 'codex' },
      }),
      { name: model, source: 'codex-session' },
    );
  }

  const adapters = [{ id: 'codex', name: 'Codex', executablePath: 'C:/bin/codex', manifestDef: null }];
  const panes = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'].map((id, index) => ({
    id: `p${index}`, title: `Codex ${index}`, cwd, projectPath: cwd,
    agent: { id: 'codex', name: 'Codex', source: 'process' },
    status: 'idle', statusSource: 'manifest', programStatus: null,
    running: true, remote: null, inputLocked: false, delegatePending: false, stateChangedAt: index,
    agentSession: { agent: 'codex', id, path: null },
  }));
  const manager = {
    runtime: { catalog: { adapters, byId: new Map(adapters.map((item) => [item.id, item])) } },
    listPanes: () => panes,
    herdrBridge: null,
    sampler: { enabled: true },
  };
  const result = await probeAgents({ manager, env });
  assert.deepEqual(result.panes.map((item) => item.model.name), ['gpt-one', 'gpt-two']);
  assert.deepEqual(result.panes.map((item) => item.id), ['p0', 'p1']);
});

test('replan task cleanup and release reuse one board snapshot per batch', async () => {
  const makeBridge = (ids) => {
    let reads = 0;
    let revision = 1;
    const tasks = ids.map((id) => ({ id, title: id, status: 'todo', projectPath: '/tmp/x' }));
    const bridge = async (method, url, body, options) => {
      if (method === 'GET') {
        reads += 1;
        return { revision, tasks: tasks.map((task) => ({ ...task })) };
      }
      const id = url.split('/').pop();
      if (method === 'DELETE') {
        assert.equal(options.revision, revision);
        revision += 1;
        const index = tasks.findIndex((task) => task.id === id);
        if (index >= 0) tasks.splice(index, 1);
        return { revision };
      }
      if (method === 'PATCH') {
        assert.equal(body.revision, revision);
        revision += 1;
        const task = tasks.find((item) => item.id === id);
        if (task) Object.assign(task, body);
        return { revision };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };
    return { bridge, get reads() { return reads; }, tasks };
  };

  const cleanup = makeBridge(['a', 'b', 'c']);
  const warnings = await cleanupReplanTasks({ bridge: cleanup.bridge, staleTaskIds: ['a', 'b', 'c'] });
  assert.deepEqual(warnings, []);
  assert.equal(cleanup.reads, 1);
  assert.equal(cleanup.tasks.length, 0);

  const release = makeBridge(['a', 'b', 'c']);
  const runRecord = {
    steps: {
      s1: { status: 'cancelled', taskId: 'a' },
      s2: { status: 'cancelled', taskId: 'b' },
      s3: { status: 'cancelled', taskId: 'c' },
    },
  };
  const releaseWarnings = await releaseRunTasks({ bridge: release.bridge, runRecord, manager: null });
  assert.deepEqual(releaseWarnings, []);
  assert.equal(release.reads, 1);
  assert.deepEqual(release.tasks.map((task) => task.status), ['blocked', 'blocked', 'blocked']);
});
