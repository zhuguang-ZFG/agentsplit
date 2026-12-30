import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'docs', 'rewrite', 'r0', 'performance-baseline.json');
const require = createRequire(import.meta.url);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

async function serverChild() {
  const started = performance.now();
  const { startServer } = await import('../src/server.js');
  const temp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-bench-server-'));
  const env = {
    ...process.env,
    AGENTSPLIT_MAGPIE_AUTOSTART: '0',
    AGENTSPLIT_PROCESS_SCAN: '0',
    AGENTSPLIT_KNOWLEDGE_DIR: path.join(temp, 'knowledge'),
  };
  let handle;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir: path.join(temp, 'config'),
      env,
      logger: { warn() {}, error() {}, info() {}, debug() {} },
      autonomyIntervalMs: 600000,
    });
    const result = {
      ms: performance.now() - started,
      rssMiB: process.memoryUsage().rss / (1024 * 1024),
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    if (handle) await handle.close();
    fsSync.rmSync(temp, { recursive: true, force: true });
  }
  process.exit(0);
}

async function measureServerStartup() {
  const samples = [];
  const rss = [];
  for (let i = 0; i < 3; i += 1) {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--server-child'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    if (result.status !== 0) {
      throw new Error(`server startup sample failed: ${result.stderr || result.stdout}`);
    }
    const line = result.stdout.trim().split('\n').filter(Boolean).at(-1);
    const parsed = JSON.parse(line);
    samples.push(round(parsed.ms));
    rss.push(round(parsed.rssMiB));
  }
  return { samplesMs: samples, medianMs: round(median(samples)), rssSamplesMiB: rss, medianRssMiB: round(median(rss)) };
}

async function measureProjectFiles() {
  const { listProjectTree, searchProjectFiles } = await import('../src/project-files.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsplit-bench-files-'));
  try {
    const dirs = 100;
    const filesPerDir = 100;
    for (let d = 0; d < dirs; d += 1) {
      const dir = path.join(root, `d${String(d).padStart(3, '0')}`);
      await fs.mkdir(dir);
      for (let start = 0; start < filesPerDir; start += 50) {
        await Promise.all(Array.from({ length: Math.min(50, filesPerDir - start) }, (_, index) => {
          const fileIndex = start + index;
          const content = d === 50 && fileIndex === 50 ? 'needle-baseline\n' : 'baseline-content\n';
          return fs.writeFile(path.join(dir, `f${String(fileIndex).padStart(3, '0')}.txt`), content);
        }));
      }
    }
    const listSamples = [];
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      const result = await listProjectTree(root, { limit: 50 });
      if (!result.entries?.length) throw new Error('project tree benchmark returned no entries');
      listSamples.push(performance.now() - started);
    }
    const searchSamples = [];
    let engine = '';
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      const result = await searchProjectFiles(root, 'needle-baseline', { limit: 100, env: process.env });
      if (!result.results?.length) throw new Error('project search benchmark returned no matches');
      engine = result.engine || engine;
      searchSamples.push(performance.now() - started);
    }
    return {
      fileCount: dirs * filesPerDir,
      projectTreeMsSamples: listSamples.map((value) => round(value)),
      projectTreeMedianMs: round(median(listSamples)),
      searchMsSamples: searchSamples.map((value) => round(value)),
      searchMedianMs: round(median(searchSamples)),
      searchEngine: engine,
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function measureReplayThroughput() {
  const { PaneManager } = await import('../src/pane-manager.js');
  const manager = new PaneManager({
    runtime: { catalog: { adapters: [], byId: new Map(), index: [] } },
    processSampler: {
      onSnapshot: null,
      enabled: false,
      snapshot: new Map(),
      updatedAt: 0,
      intervalMs: 1000,
      start() {},
      stop() {},
      async refreshNow() {},
    },
    herdrBridge: false,
    headlessFlushMs: 0,
    replayLimit: 8 * 1024 * 1024,
    replayChunkLimit: 4096,
  });
  manager._scheduleEval = () => {};
  const pane = manager._newPaneRecord({
    id: 'bench-replay',
    title: 'Replay benchmark',
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  pane.proc = { write() {}, kill() {} };
  pane.running = true;
  manager.panes.set(pane.id, pane);
  const chunk = 'x'.repeat(64 * 1024);
  const chunks = 128;
  const started = performance.now();
  for (let i = 0; i < chunks; i += 1) manager._onData(pane, chunk);
  const ms = performance.now() - started;
  const bytes = chunk.length * chunks;
  return {
    bytes,
    ms: round(ms),
    mibPerSec: round((bytes / (1024 * 1024)) / (ms / 1000)),
  };
}

async function measurePtyEcho() {
  const pty = require('node-pty');
  const script = "process.stdout.write('READY\\n'); process.stdin.on('data', (data) => process.stdout.write('ECHO:' + data.toString()));";
  const child = pty.spawn(process.execPath, ['-e', script], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: { ...process.env, AGENTSPLIT_BENCH: '1' },
  });
  try {
    await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('PTY child did not become ready')), 10000);
      const subscription = child.onData((data) => {
        buffer += data;
        if (buffer.includes('READY')) {
          clearTimeout(timer);
          subscription.dispose();
          resolve();
        }
      });
    });
    const samples = [];
    for (let i = 0; i < 5; i += 1) {
      const marker = `__agentsplit_bench_${i}__`;
      const started = performance.now();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`PTY echo sample ${i} timed out`)), 10000);
        const subscription = child.onData((data) => {
          if (!data.includes(marker)) return;
          clearTimeout(timer);
          subscription.dispose();
          resolve();
        });
        child.write(`${marker}\r`);
      });
      samples.push(performance.now() - started);
    }
    return { samplesMs: samples.map((value) => round(value)), medianMs: round(median(samples)) };
  } finally {
    try { child.kill(); } catch { /* best effort */ }
  }
}

async function main() {
  if (process.argv[2] === '--server-child') {
    await serverChild();
    return;
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const result = {
    generatedAt: new Date().toISOString(),
    baselineCommit: commit,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      totalMemoryMiB: round(os.totalmem() / (1024 * 1024), 0),
    },
    measurements: {
      serverStartup: await measureServerStartup(),
      projectFiles: await measureProjectFiles(),
      replayThroughput: await measureReplayThroughput(),
      ptyEcho: await measurePtyEcho(),
    },
  };
  await fs.mkdir(path.dirname(OUTPUT), { recursive: true });
  await fs.writeFile(OUTPUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(result, null, 2));
}

await main();
