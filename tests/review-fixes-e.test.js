import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PaneManager } from '../src/pane-manager.js';
import { runCommandCapture } from '../src/command-launch.js';
import { getPullRequestDetails } from '../src/github.js';
import { startServer } from '../src/server.js';

function tempDir(prefix = 'agentsplit-review-e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeSampler() {
  return {
    onSnapshot: null,
    enabled: false,
    snapshot: new Map(),
    updatedAt: 0,
    intervalMs: 1000,
    start() {},
    stop() {},
    async refreshNow() {},
  };
}

function createManager(options = {}) {
  return new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processSampler: options.processSampler || fakeSampler(),
    herdrBridge: false,
    headlessFlushMs: 0,
    logger: { warn() {}, log() {} },
    ...options,
  });
}

test('a pane state lock taken over by a peer demotes the old owner before the next write', () => {
  const root = tempDir('agentsplit-lock-takeover-');
  const stateFile = path.join(root, 'panes.json');
  const lockFile = `${stateFile}.lock`;
  const manager = createManager({ paneStateFile: stateFile });
  try {
    assert.equal(manager._ownsPaneState(), true);
    const pane = manager._newPaneRecord({
      id: 'p1',
      title: 'Shell',
      cwd: root,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
    });
    manager.panes.set('p1', pane);
    // A stalled process can have its lock declared stale and replaced by a peer.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'peer-token', updatedAt: Date.now() }));
    manager._savePersistedPanes();
    assert.equal(manager.paneStateLockHeld, false);
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'peer-token');
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable lock is only treated as stale after the stale window', () => {
  const root = tempDir('agentsplit-lock-invalid-');
  const stateFile = path.join(root, 'panes.json');
  const lockFile = `${stateFile}.lock`;
  fs.writeFileSync(lockFile, '{ truncated');
  const manager = createManager({ paneStateFile: stateFile });
  try {
    assert.equal(manager._ownsPaneState(), false);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), '{ truncated');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockFile, old, old);
    assert.equal(manager._ownsPaneState(), true);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.pid);
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lock refresh atomically replaces the lock with a complete document', () => {
  const root = tempDir('agentsplit-lock-refresh-');
  const stateFile = path.join(root, 'panes.json');
  const lockFile = `${stateFile}.lock`;
  const manager = createManager({ paneStateFile: stateFile });
  try {
    assert.equal(manager._ownsPaneState(), true);
    for (let i = 0; i < 5; i += 1) manager._refreshPaneStateLock();
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    assert.equal(lock.token, manager.paneStateLockToken);
    assert.equal(lock.pid, process.pid);
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.endsWith('.tmp')),
      [],
    );
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runCommandCapture counts maxBuffer in UTF-8 bytes', async () => {
  const text = '\u4e2d'.repeat(200); // 200 characters, 600 bytes
  const ok = await runCommandCapture(
    process.execPath,
    ['-e', `process.stdout.write(${JSON.stringify(text)})`],
    { maxBuffer: 1024, timeoutMs: 10000 },
  );
  assert.equal(ok.stdout, text);
  await assert.rejects(
    runCommandCapture(
      process.execPath,
      ['-e', `process.stdout.write(${JSON.stringify(text)})`],
      { maxBuffer: 400, timeoutMs: 10000 },
    ),
    (err) => err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && err.stdout.length > 0,
  );
});

test('PR diff truncation never splits a multi-byte character', async () => {
  const root = tempDir('agentsplit-truncate-utf8-');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const diff = '\u4e2d'.repeat(500); // 1500 bytes
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ number: 1, title: 't' }), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'diff') return { stdout: diff, stderr: '' };
    if (args[0] === 'api') return { stdout: '[]', stderr: '' };
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getPullRequestDetails(repoDir, 1, { env: {}, run, maxDiffBytes: 1024 });
    assert.equal(result.truncated, true);
    assert.equal(result.diff, '\u4e2d'.repeat(341));
    assert.equal(result.diff.includes('\ufffd'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('oversized chunked uploads receive a 413 response and leave the server healthy', { timeout: 15000 }, async () => {
  const root = tempDir('agentsplit-413-');
  const configDir = path.join(root, 'config');
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    const total = 2 * 1024 * 1024;
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let pump = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pump);
        fn(value);
      };
      const req = http.request(
        `${handle.baseUrl}/api/settings`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'Content-Length': total },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => finish(resolve, { status: res.statusCode, body }));
        },
      );
      req.on('error', (err) => {
        // A still-uploading client may see EPIPE/ECONNRESET after the server
        // answered and closed the socket; only fail when no response arrived.
        if (!settled) finish(reject, err);
      });
      let sent = 0;
      pump = setInterval(() => {
        if (req.destroyed || sent >= total) {
          clearInterval(pump);
          if (!req.destroyed && sent >= total) req.end();
          return;
        }
        const piece = Buffer.alloc(Math.min(64 * 1024, total - sent), 0x20);
        sent += piece.length;
        req.write(piece);
      }, 5);
      timer = setTimeout(() => finish(reject, new Error('timed out waiting for 413')), 10000);
    });
    assert.equal(result.status, 413);
    assert.deepEqual(JSON.parse(result.body), { error: '请求体过大', code: 'BODY_TOO_LARGE' });
    const health = await fetch(`${handle.baseUrl}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
