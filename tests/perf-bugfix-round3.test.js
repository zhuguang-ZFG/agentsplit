import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyHunksToText, applyUnifiedPatch } from '../src/capabilities/apply-patch.js';
import { normalizePlan } from '../src/autonomy/plan-schema.js';
import { validatePlan } from '../src/autonomy/plan-validator.js';
import { PaneManager } from '../src/pane-manager.js';
import { embitProjectHome, readEmbitSessions, readEmbitSessionsAsync } from '../src/embit.js';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('applyHunksToText handles large repetitive files without match-array blowup', () => {
  const lines = Array.from({ length: 200000 }, (_, i) => (i % 2 === 0 ? 'a' : i === 199999 ? 'ANCHOR' : 'b'));
  const source = `${lines.join('\n')}\n`;
  // ~100k ambiguous candidates: nearest candidates tie, so it must return a
  // patch conflict instead of spreading matches into Math.min.
  assert.throws(
    () => applyHunksToText(source, [{
      oldStart: 100000, oldLines: 2, newStart: 100000, newLines: 3,
      lines: [{ type: ' ', text: 'a' }, { type: ' ', text: 'b' }, { type: '+', text: 'inserted' }],
    }]),
    (err) => err.code === 'PATCH_CONFLICT',
  );
  const applied = applyHunksToText(source, [{
    oldStart: 200000, oldLines: 1, newStart: 200000, newLines: 1,
    lines: [{ type: '-', text: 'ANCHOR' }, { type: '+', text: 'REPLACED' }],
  }]);
  assert.ok(applied.endsWith('a\nREPLACED\n'));
  assert.equal(applied.split('\n').length, lines.length + 1);
});

test('applyUnifiedPatch rejects oversized targets before reading them into memory', async (t) => {
  const root = tempDir(t, 'agentsplit-patch-size-');
  const target = path.join(root, 'huge.txt');
  fs.writeFileSync(target, Buffer.concat([Buffer.from('x\n'), Buffer.alloc(2 * 1024 * 1024, 0x79)]));
  const diff = [
    '--- a/huge.txt',
    '+++ b/huge.txt',
    '@@ -1,1 +1,1 @@',
    '-x',
    '+y',
  ].join('\n');
  await assert.rejects(
    applyUnifiedPatch({ root, diff }),
    (err) => err.code === 'INVALID_ARGUMENTS' && /超过单文件/.test(err.message),
  );
});

test('validatePlan autoSerialize avoids quadratic redundant dependencies', () => {
  const scope = (...paths) => ({ paths });
  const plan = normalizePlan({ steps: [
    { id: 'a', title: 'A', scope: scope('x.js'), acceptance: { commands: ['node --version'] } },
    { id: 'b', title: 'B', scope: scope('x.js', 'y.js'), acceptance: { commands: ['node --version'] } },
    { id: 'c', title: 'C', scope: scope('y.js'), acceptance: { commands: ['node --version'] } },
    { id: 'd', title: 'D', scope: scope('y.js', 'z.js'), acceptance: { commands: ['node --version'] } },
    { id: 'e', title: 'E', scope: scope('z.js'), acceptance: { commands: ['node --version'] } },
  ] });
  const result = validatePlan(plan, { autoSerialize: true });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.plan.steps.reduce((sum, step) => sum + step.deps.length, 0), 4);
  assert.deepEqual(result.order, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(validatePlan(normalizePlan(result.plan)).ok, true);

  const wide = normalizePlan({ steps: Array.from({ length: 40 }, (_, index) => ({
    id: `s${index}`,
    title: `S${index}`,
    scope: scope('shared.js'),
    acceptance: { commands: ['node --version'] },
  })) });
  const wideResult = validatePlan(wide, { autoSerialize: true });
  assert.equal(wideResult.ok, true, JSON.stringify(wideResult.errors));
  assert.equal(wideResult.plan.steps.reduce((sum, step) => sum + step.deps.length, 0), 39);
  assert.equal(validatePlan(normalizePlan(wideResult.plan)).ok, true);

  // Verify true reachability: no overlapping pair stays parallel in the DAG.
  const byId = new Map(result.plan.steps.map((step) => [step.id, step]));
  const reach = (start) => {
    const seen = new Set();
    const stack = [...(byId.get(start)?.deps || [])];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(byId.get(id)?.deps || []));
    }
    return seen;
  };
  const ancestorsOf = new Map(result.plan.steps.map((step) => [step.id, reach(step.id)]));
  for (const a of result.plan.steps) {
    for (const b of result.plan.steps) {
      if (a.id === b.id) continue;
      const overlap = (byId.get(a.id)?.scope.paths || []).some((pa) =>
        (byId.get(b.id)?.scope.paths || []).some((pb) => pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)));
      if (!overlap) continue;
      assert.ok(
        ancestorsOf.get(a.id).has(b.id) || ancestorsOf.get(b.id).has(a.id),
        `overlapping steps ${a.id} and ${b.id} remain parallel`,
      );
    }
  }
});

test('PaneManager process tree traversal scales on large snapshots and respects PID reuse', () => {
  const base = 10000;
  const total = 3000;
  const snapshot = new Map();
  for (let i = 0; i < total; i += 1) {
    const pid = base + i;
    snapshot.set(pid, { pid, ppid: i === 0 ? base - 1 : base + Math.floor((i - 1) / 2), createdAt: 2000 });
  }
  snapshot.set(base + total - 1, { ...snapshot.get(base + total - 1), createdAt: 100 });
  const manager = { sampler: { snapshot } };
  const pids = PaneManager.prototype._collectPaneProcessTreePids.call(manager, base - 1);
  assert.equal(pids.length, total - 1);
  assert.equal(pids.includes(base + total - 1), false);
  assert.equal(pids.includes(base), true);
});

test('readEmbitSessionsAsync keeps order and updatedAt with concurrent directory stats', async (t) => {
  const root = tempDir(t, 'agentsplit-embit-async-');
  const agentRoot = path.join(root, 'agent');
  const executable = path.join(agentRoot, 'embit-agent.cmd');
  const project = path.join(root, 'project');
  fs.mkdirSync(agentRoot, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(executable, '');
  const env = { EMBIT_HOME: path.join(root, 'embit-home') };
  const home = embitProjectHome(executable, project, env);
  fs.mkdirSync(home, { recursive: true });
  const lines = [];
  for (let i = 0; i < 12; i += 1) {
    const sessionDir = path.join(root, 'sessions', `s${i}`);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.utimesSync(sessionDir, new Date(1700000000000 + i * 1000), new Date(1700000000000 + i * 1000));
    lines.push(JSON.stringify({ sessionId: `sess_${i}`, sessionDir, workDir: project, clientKind: 'cli' }));
  }
  fs.writeFileSync(path.join(home, 'session_index.jsonl'), `${lines.join('\n')}\n`);
  const sync = readEmbitSessions(executable, project, env, { limit: 12 });
  const asyncResult = await readEmbitSessionsAsync(executable, project, env, { limit: 12 });
  assert.deepEqual(asyncResult, sync);
  assert.equal(asyncResult.length, 12);
  assert.deepEqual(asyncResult.map((item) => item.sessionId), lines.map((_, i) => `sess_${11 - i}`));
  assert.ok(asyncResult.every((item) => item.updatedAt > 0));
});
