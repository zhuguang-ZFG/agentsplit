import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregatePaneResources,
  createProcessChildrenIndex,
  normalizeUsageMap,
  paneTreePids,
  parseCpuTimeSeconds,
  parsePosixUsage,
} from '../src/pane-resources.js';

test('parseCpuTimeSeconds handles ps time formats', () => {
  assert.equal(parseCpuTimeSeconds('00:00:05'), 5);
  assert.equal(parseCpuTimeSeconds('10:00:05'), 36005);
  assert.equal(parseCpuTimeSeconds('1-02:03:04'), 86400 + 2 * 3600 + 3 * 60 + 4);
  assert.equal(parseCpuTimeSeconds('12:34.5'), 754.5);
  assert.equal(parseCpuTimeSeconds(''), null);
  assert.equal(parseCpuTimeSeconds('bad'), null);
});

test('parsePosixUsage and normalizeUsageMap parse both platforms', () => {
  const posix = parsePosixUsage(' 101 00:00:02 1024\n 202 00:01:00 2048\nbad line\n');
  assert.deepEqual(posix.get(101), { pid: 101, cpuSeconds: 2, memoryBytes: 1024 * 1024 });
  assert.deepEqual(posix.get(202), { pid: 202, cpuSeconds: 60, memoryBytes: 2 * 1024 * 1024 });
  const win = normalizeUsageMap([{ pid: 5, cpuSeconds: 1.5, workingSetBytes: 4096 }]);
  assert.deepEqual(win.get(5), { pid: 5, cpuSeconds: 1.5, memoryBytes: 4096 });
  assert.deepEqual(normalizeUsageMap({ pid: 6, cpuSeconds: 2, workingSetBytes: 8192 }).get(6), {
    pid: 6,
    cpuSeconds: 2,
    memoryBytes: 8192,
  });
});

test('paneTreePids and aggregation honor a supplied shared process index', () => {
  const snapshot = new Map([
    [10, { pid: 10, ppid: 1 }],
    [11, { pid: 11, ppid: 10 }],
    [12, { pid: 12, ppid: 11 }],
    [20, { pid: 20, ppid: 1 }],
  ]);
  const children = createProcessChildrenIndex(snapshot);
  assert.deepEqual(Array.from(paneTreePids(snapshot, 10, children)).sort((a, b) => a - b), [10, 11, 12]);
  assert.deepEqual(Array.from(paneTreePids(snapshot, 20, children)), [20]);

  const supplied = new Map([[10, [11]], [20, []]]);
  assert.deepEqual(Array.from(paneTreePids(snapshot, 10, supplied)), [10, 11]);
  const aggregated = aggregatePaneResources({
    panes: [{ id: 'p1', pid: 10, running: true }],
    snapshot,
    usage: new Map([
      [10, { pid: 10, cpuSeconds: 1, memoryBytes: 100 }],
      [11, { pid: 11, cpuSeconds: 2, memoryBytes: 200 }],
      [12, { pid: 12, cpuSeconds: 3, memoryBytes: 300 }],
    ]),
    previous: new Map(),
    now: 1000,
    cpuCount: 1,
    children: supplied,
  });
  assert.equal(aggregated.panes.p1.processCount, 2);
  assert.equal(aggregated.panes.p1.memoryBytes, 300);
});

test('paneTreePids follows descendants and aggregatePaneResources computes CPU/memory', () => {
  const snapshot = new Map([
    [10, { pid: 10, ppid: 1 }],
    [11, { pid: 11, ppid: 10 }],
    [12, { pid: 12, ppid: 11 }],
    [20, { pid: 20, ppid: 1 }],
  ]);
  assert.deepEqual(Array.from(paneTreePids(snapshot, 10)).sort((a, b) => a - b), [10, 11, 12]);
  const usage = new Map([
    [10, { pid: 10, cpuSeconds: 2, memoryBytes: 1000 }],
    [11, { pid: 11, cpuSeconds: 3, memoryBytes: 2000 }],
    [20, { pid: 20, cpuSeconds: 9, memoryBytes: 9000 }],
  ]);
  const first = aggregatePaneResources({
    panes: [
      { id: 'p1', pid: 10, running: true },
      { id: 'p2', pid: 20, running: false },
    ],
    snapshot,
    usage,
    previous: new Map(),
    now: 1000,
    cpuCount: 4,
  });
  assert.equal(first.panes.p1.processCount, 2);
  assert.equal(first.panes.p1.memoryBytes, 3000);
  assert.equal(first.panes.p1.cpuPercent, 0);
  assert.equal(first.panes.p2.cpuPercent, 0);

  const usageNext = new Map([
    [10, { pid: 10, cpuSeconds: 2.5, memoryBytes: 1000 }],
    [11, { pid: 11, cpuSeconds: 4, memoryBytes: 2500 }],
  ]);
  const second = aggregatePaneResources({
    panes: [{ id: 'p1', pid: 10, running: true }],
    snapshot,
    usage: usageNext,
    previous: first.next,
    now: 3000,
    cpuCount: 4,
  });
  assert.equal(second.panes.p1.cpuPercent, 75);
  assert.equal(second.panes.p1.memoryBytes, 3500);
});
