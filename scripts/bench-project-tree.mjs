import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { listProjectTree } from '../src/project-files.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsplit-tree-'));
try {
  for (let n = 0; n < 3000; n += 30) {
    await Promise.all(Array.from({ length: 30 }, (_, i) => fs.writeFile(path.join(root, 'file-' + (n + i)), 'test')));
  }
  const samples = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const result = await listProjectTree(root, { limit: 50 });
    if (result.entries.length !== 50 || !result.truncated || result.entries.some((entry) => entry.size !== 4)) throw Error('Invalid page');
    if (i) samples.push(Math.round((performance.now() - start) * 100) / 100);
  }
  const { user, system } = process.cpuUsage(cpu);
  samples.sort((a, b) => a - b);
  console.log({ medianMs: (samples[4] + samples[5]) / 2, maxMs: samples.at(-1), cpuMs: (user + system) / 1000, rssMiB: Math.round(process.memoryUsage().rss / 1048576) });
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
