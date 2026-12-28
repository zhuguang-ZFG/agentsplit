import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireRemoteSlot, acquireRemoteDestinationLock, remoteRuntimeStatus } from '../src/remote-node-runtime.js';
import { searchCode, searchSymbols, findReferences, computeImpact, codeOutline } from '../src/capabilities/code-index.js';
import { rememberMemory, recallMemory } from '../src/capabilities/memory-store.js';
import { runScheduledScript, listPullRequests } from '../src/features/schedules.js';
import { PaneManager } from '../src/pane-manager.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('destination wait supports timeout, cancellation and subsequent progress', async () => {
  const lock = options => acquireRemoteDestinationLock({ id: 'dest' }, '/repo', options);
  const release = await lock();
  for (const queueTimeoutMs of [0, 15]) await assert.rejects(lock({ queueTimeoutMs }), { code: 'REMOTE_NODE_BUSY' });
  const controller = new AbortController();
  const waiting = lock({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { code: 'CANCELLED' });
  release();
  (await lock({ queueTimeoutMs: 0 }))();
  await assert.rejects(acquireRemoteSlot('idle', 1, { signal: controller.signal }), { code: 'CANCELLED' });
});

test('a status query cannot let a new arrival bypass an older slot waiter', async () => {
  const a = await acquireRemoteSlot('fifo', 1);
  const b = acquireRemoteSlot('fifo', 1, { queueTimeoutMs: 500 });
  assert.equal(remoteRuntimeStatus({ id: 'fifo', maxConcurrent: 2 }).queued, 1);
  await assert.rejects(acquireRemoteSlot('fifo', 2, { queueTimeoutMs: 0 }), { code: 'REMOTE_NODE_BUSY' });
  (await b).release();
  a.release();
});

test('index gaps and result limits are independent', t => {
  const root = temp(t);
  fs.writeFileSync(path.join(root, 'big.js'), ' '.repeat(1024 * 1024 + 1));
  fs.writeFileSync(path.join(root, 'many.js'), Array.from({ length: 501 }, (_, i) => 'const value' + i + ' = 1;').join('\n'));
  for (const result of [searchCode(root, 'missing'), searchSymbols(root, 'missing'), findReferences(root, 'missing'), computeImpact(root, { file: 'many.js' })]) {
    assert.equal(result.indexTruncated, true);
    assert.equal(result.resultsTruncated, false);
    assert.equal(result.truncated, true);
  }
  assert.equal(codeOutline(root, 'many.js').symbolsTruncated, true);
  assert.equal(searchSymbols(root, 'value', { limit: 2 }).resultsTruncated, true);
});

test('confidence zero ranks below fractional and full confidence', async t => {
  const opt = { configDir: temp(t), projectPath: process.cwd(), now: Date.now() };
  for (const confidence of [0, 0.1, 1]) await rememberMemory({ ...opt, confidence, text: 'ranking example ' + confidence });
  const { entries } = await recallMemory({ ...opt, query: 'ranking' });
  assert.deepEqual(entries.map(e => e.confidence), [1, 0.1, 0]);
  assert.ok(entries[0].score > entries[1].score && entries[1].score > entries[2].score);
});

test('PR polling rotates through 13 projects and preserves unpolled baselines', async () => {
  const panes = Array.from({ length: 13 }, (_, i) => ({ projectPath: path.resolve('project' + i) }));
  const visited = [];
  const options = {
    cursor: { offset: 0, cache: new Map() }, manager: { listPanes: () => panes },
    list: async (_, project) => { visited.push(project); return { items: [{ number: 1 }] }; },
  };
  assert.equal((await listPullRequests(options)).prs.length, 12);
  const second = await listPullRequests(options);
  assert.equal(visited.length, 24);
  assert.equal(new Set(visited).size, 13);
  assert.equal(second.prs.length, 13);
  assert.deepEqual(second.baselineOnly, [panes[12].projectPath]);
});

test('scheduled scripts wait for exit and distinguish failures and timeouts', async t => {
  const projectPath = temp(t);
  const run = (body, timeoutMs = 5000) => {
    fs.writeFileSync(path.join(projectPath, 'task.cjs'), body);
    return runScheduledScript({ projectPath, command: 'node task.cjs', timeoutMs });
  };
  assert.equal((await run('process.exit(0)')).exitCode, 0);
  await assert.rejects(run('process.exit(7)'), { code: 'AUTOMATION_SCRIPT_FAILED' });
  await assert.rejects(run('setTimeout(() => {}, 10000)', 200), { code: 'AUTOMATION_TIMEOUT' });
});

test('server rejects stale generation even when the pane restarts during replay', () => {
  const writes = [];
  const pane = { running: true, processGeneration: 'new', proc: { write: data => writes.push(data) } };
  const manager = { panes: new Map([['p', pane]]) };
  const write = generation => PaneManager.prototype.write.call(manager, 'p', 'echo ok\r', { processGeneration: generation });
  assert.equal(write('old'), false);
  assert.equal(write('new'), true);
  assert.deepEqual(writes, ['echo ok\r']);
});
