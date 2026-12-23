import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PaneManager } from '../src/pane-manager.js';
import { ProcessSampler } from '../src/processes.js';
import { KittyGraphicsBridge, encodePng } from '../src/kitty.js';
import { DEFAULT_SETTINGS, readSettings, writeSettings } from '../src/settings.js';
import { getPullRequestDetails, listGithubNotifications } from '../src/github.js';
import { revealFileLocation } from '../src/open-file.js';
import { isPathInsideProjectClient } from '../public/src/workspace-model.js';
import { apiFetch } from '../public/src/api.js';
import { parseCommandMarkPayload } from '../src/command-marks.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function tempDir(prefix = 'agentsplit-round2-') {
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

function createPaneManager(options = {}) {
  return new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processSampler: fakeSampler(),
    herdrBridge: false,
    headlessFlushMs: 0,
    logger: { warn() {}, log() {} },
    ...options,
  });
}

test('pane lock renewal never overwrites a peer lock and stale takeover rechecks freshness', () => {
  const root = tempDir('agentsplit-lock-safe-');
  const stateFile = path.join(root, 'panes.json');
  const lockFile = `${stateFile}.lock`;
  const manager = createPaneManager({ paneStateFile: stateFile });
  try {
    assert.equal(manager._ownsPaneState(), true);
    const ours = JSON.parse(fs.readFileSync(lockFile, 'utf8'));

    // Simulate a contender that observed a stale lock just before the owner
    // renewed it. The freshness re-check must restore the live lock.
    const staleObservation = { ...ours, mtimeMs: Date.now() - 10 * 60 * 1000 };
    assert.equal(manager._discardStalePaneStateLock(staleObservation), false);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, ours.token);
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.includes('.stale-')),
      [],
    );

    // A peer has taken over. The former owner must neither overwrite the lock
    // while refreshing nor keep writing pane state.
    const peer = { pid: process.pid, token: 'peer-token', updatedAt: Date.now() };
    fs.writeFileSync(lockFile, JSON.stringify(peer));
    assert.equal(manager._refreshPaneStateLock(), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockFile, 'utf8')), peer);
    assert.equal(manager._ownsPaneState(), false);
    assert.equal(manager.paneStateLockHeld, false);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'peer-token');
  } finally {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale PowerShell worker output cannot satisfy a replacement worker request', () => {
  const sampler = new ProcessSampler({ platform: 'win32', enabled: false, logger: { warn() {} } });
  const oldWorker = { name: 'old' };
  const newWorker = { name: 'new' };
  sampler.worker = newWorker;
  const timer = setTimeout(() => {}, 1000);
  timer.unref?.();
  let resolved = null;
  let rejected = null;
  sampler.pendingRequest = {
    prefix: '@@CWDS@@',
    timer,
    resolve: (value) => {
      resolved = value;
    },
    reject: (err) => {
      rejected = err;
    },
  };
  try {
    sampler._onWorkerStdout('@@CWDS@@{"stale":true}\n', oldWorker);
    assert.equal(resolved, null);
    assert.equal(rejected, null);
    sampler._onWorkerStdout('@@CWDS@@{"fresh":true}\n', newWorker);
    assert.deepEqual(resolved, { fresh: true });
    assert.equal(sampler.pendingRequest, null);

    sampler.worker = { ...newWorker };
    sampler.stdoutBuffer = 'partial';
    sampler._killWorker();
    assert.equal(sampler.stdoutBuffer, '');
  } finally {
    sampler.worker = null;
    sampler.stop();
  }
});

test('Kitty PNG direct transfers enforce declared dimensions and structure', () => {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const pngWithDimensions = (width, height) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
      PNG_SIGNATURE,
      chunk('IHDR', ihdr),
      chunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  };

  const bridge = new KittyGraphicsBridge({ maxPixels: 16 });
  const huge = pngWithDimensions(1000, 1000);
  const rejected = bridge.push(`\x1b_Gf=100,a=t,i=1;${huge.toString('base64')}\x1b\\`);
  assert.match(rejected.responses[0] || '', /EFBIG/);
  assert.equal(bridge.images.size, 0);

  const valid = encodePng(2, 2, Buffer.alloc(16, 255), 4);
  const accepted = bridge.push(`\x1b_Gf=100,a=T;${valid.toString('base64')}\x1b\\`);
  assert.match(accepted.data, /\x1b\]1337;File=inline=1/);

  const malformed = Buffer.concat([PNG_SIGNATURE, Buffer.from([0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0])]);
  const bad = bridge.push(`\x1b_Gf=100,a=t,i=2;${malformed.toString('base64')}\x1b\\`);
  assert.match(bad.responses[0] || '', /EINVAL/);
});

test('late agent override response cannot switch projects or steal focus', async () => {
  const uiSource = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const from = uiSource.indexOf('async function chooseAgentOverride(');
  const to = uiSource.indexOf('async function saveRename(', from);
  assert.ok(from >= 0 && to > from);
  let resolveResponse;
  const calls = { api: 0, focus: 0, close: 0, toast: 0 };
  const pane = { id: 'p', projectPath: 'A', status: 'running' };
  const state = {
    panes: new Map([['p', pane]]),
    prevStatus: new Map(),
    projectPath: 'A',
    defaultCwd: 'A',
    focusedPaneId: 'p',
  };
  const ctx = vm.createContext({
    state,
    Map,
    encodeURIComponent,
    normalizeProjectKey: (value) => String(value).toLowerCase(),
    paneBelongsToProject: (meta) => meta.projectPath === state.projectPath,
    apiFetch: () => {
      calls.api += 1;
      return new Promise((resolve) => {
        resolveResponse = resolve;
      });
    },
    notifyTransition() {},
    updatePaneUI() {},
    renderSidebar() {},
    updateTopbar() {},
    closeModal: () => {
      calls.close += 1;
    },
    setFocus: () => {
      calls.focus += 1;
    },
    showToast: () => {
      calls.toast += 1;
    },
  });
  vm.runInContext(uiSource.slice(from, to), ctx);

  const pending = ctx.chooseAgentOverride('p', 'codex');
  state.projectPath = 'B';
  resolveResponse({ pane: { ...pane, agentOverride: 'codex', projectPath: 'A' } });
  await pending;
  assert.equal(state.panes.get('p').agentOverride, 'codex');
  assert.equal(calls.focus, 0);
  assert.equal(calls.close, 1);

  state.projectPath = 'A';
  const pendingSame = ctx.chooseAgentOverride('p', null);
  resolveResponse({ pane: { ...state.panes.get('p'), agentOverride: null } });
  await pendingSame;
  assert.equal(calls.focus, 1);
  assert.equal(state.panes.get('p').agentOverride, null);
  assert.equal(calls.toast, 0);
});

test('corrupt settings are not overwritten by a settings write', async () => {
  const root = tempDir('agentsplit-settings-corrupt-');
  try {
    const file = path.join(root, 'settings.json');
    fs.writeFileSync(file, '{ broken');
    assert.equal((await readSettings(file)).terminalFontSize, DEFAULT_SETTINGS.terminalFontSize);
    await assert.rejects(
      writeSettings(file, { terminalFontSize: 16 }),
      (err) => err.code === 'SETTINGS_CORRUPT' && err.status === 500,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');

    const clean = path.join(root, 'clean.json');
    const saved = await writeSettings(clean, { terminalFontSize: 16 });
    assert.equal(saved.terminalFontSize, 16);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeGithubContext() {
  const root = tempDir('agentsplit-github-round2-');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  return { root, repoDir };
}

function githubRemote(run) {
  return async (command, args, options) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    return run(command, args, options);
  };
}

test('getPullRequestDetails paginates inline comments, labels and review threads', async () => {
  const { root, repoDir } = makeGithubContext();
  const pageOf = (endpoint) => Number(new URL(`http://x/${endpoint}`).searchParams.get('page') || 1);
  const comment = (id) => ({
    id,
    user: { login: 'bob' },
    body: `comment-${id}`,
    path: 'a.js',
    line: (id % 20) + 1,
    side: 'RIGHT',
    created_at: '2026-01-01T00:00:00Z',
  });
  const thread = (id) => ({
    id: `PRRT_${id}`,
    isResolved: false,
    isOutdated: false,
    path: 'a.js',
    line: (id % 20) + 1,
    diffSide: 'RIGHT',
    comments: { nodes: [{ databaseId: id }] },
  });
  const run = githubRemote(async (command, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ number: 7, title: 'Paginated PR', state: 'OPEN' }), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'diff') {
      return { stdout: 'diff --git a/a.js b/a.js\n+line\n', stderr: '' };
    }
    if (args[0] === 'api' && String(args[1]).includes('/pulls/7/comments')) {
      const page = pageOf(args[1]);
      if (page === 1) return { stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => comment(i + 1))), stderr: '' };
      if (page === 2) return { stdout: JSON.stringify([comment(101)]), stderr: '' };
      throw new Error(`unexpected comments page ${page}`);
    }
    if (args[0] === 'api' && String(args[1]).includes('/labels')) {
      const page = pageOf(args[1]);
      if (page === 1) {
        return {
          stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ name: `label-${i + 1}` }))),
          stderr: '',
        };
      }
      if (page === 2) return { stdout: JSON.stringify([{ name: 'label-101' }]), stderr: '' };
      throw new Error(`unexpected labels page ${page}`);
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      const query = String(args.find((arg) => String(arg).startsWith('query=')) || '');
      const after = args.includes('after=c1');
      if (!after) {
        assert.ok(query.includes('reviewThreads(first:100)'));
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: Array.from({ length: 100 }, (_, i) => thread(i + 1)),
                    pageInfo: { hasNextPage: true, endCursor: 'c1' },
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      assert.ok(query.includes('reviewThreads(first:100,after:$after)'));
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [thread(101)],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await getPullRequestDetails(repoDir, 7, { env: {}, run });
    assert.equal(result.inlineComments.length, 101);
    assert.equal(result.inlineComments[100].body, 'comment-101');
    assert.equal(result.repoLabels.length, 101);
    assert.deepEqual(result.repoLabels.slice(-2), ['label-100', 'label-101']);
    assert.equal(result.reviewThreads.length, 101);
    assert.equal(result.reviewThreads[100].threadId, 'PRRT_101');
    assert.equal(result.inlineCommentsTruncated, false);
    assert.deepEqual(result.apiErrors, []);
    assert.equal(result.rateLimited, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GitHub rate limits surface RATE_LIMITED and reset metadata', async () => {
  const resetSeconds = Math.floor(Date.now() / 1000) + 600;
  const runNotifications = async (command, args) => {
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'api' && String(args[1]).startsWith('notifications?')) {
      throw Object.assign(new Error('gh failed'), {
        stderr: 'HTTP 403: API rate limit exceeded for user ID 1',
      });
    }
    if (args[0] === 'api' && args[1] === 'rate_limit') {
      return {
        stdout: JSON.stringify({ resources: { core: { reset: resetSeconds }, graphql: { reset: resetSeconds } } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const notifications = await listGithubNotifications({ env: {}, run: runNotifications });
  assert.equal(notifications.authenticated, true);
  assert.equal(notifications.code, 'RATE_LIMITED');
  assert.equal(notifications.rateLimited, true);
  assert.equal(notifications.rateLimitResetAt, resetSeconds * 1000);
  assert.match(notifications.error, /限流/);
  assert.match(notifications.error, /API rate limit exceeded/i);

  const { root, repoDir } = makeGithubContext();
  const runPr = githubRemote(async (command, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ number: 7, title: 'Partial PR', state: 'OPEN' }), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'diff') return { stdout: '', stderr: '' };
    if (args[0] === 'api' && String(args[1]).includes('/pulls/7/comments')) {
      throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 403: API rate limit exceeded' });
    }
    if (args[0] === 'api' && String(args[1]).includes('/labels')) {
      return { stdout: JSON.stringify([{ name: 'bug' }]), stderr: '' };
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      return {
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[1] === 'rate_limit') {
      return {
        stdout: JSON.stringify({ resources: { core: { reset: resetSeconds }, graphql: { reset: resetSeconds } } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
  try {
    const result = await getPullRequestDetails(repoDir, 7, { env: {}, run: runPr });
    assert.equal(result.rateLimited, true);
    assert.equal(result.rateLimitResetAt, resetSeconds * 1000);
    assert.deepEqual(result.repoLabels, ['bug']);
    const inlineFailure = result.apiErrors.find((item) => item.area === 'inlineComments');
    assert.ok(inlineFailure);
    assert.equal(inlineFailure.code, 'RATE_LIMITED');
    assert.equal(inlineFailure.rateLimited, true);
    assert.equal(inlineFailure.resetAt, resetSeconds * 1000);
    assert.match(inlineFailure.message, /限流/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('revealFileLocation awaits spawn and reports launch failures', async () => {
  const root = tempDir('agentsplit-reveal-round2-');
  const file = path.join(root, 'note.txt');
  fs.writeFileSync(file, 'x');
  try {
    const failingSpawn = () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      return child;
    };
    await assert.rejects(
      revealFileLocation({ path: file }, { platform: 'linux', spawn: failingSpawn }),
      (err) => err.status === 500 && err.code === 'REVEAL_FAILED',
    );

    const okSpawn = () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('spawn'));
      return child;
    };
    const ok = await revealFileLocation({ path: file }, { platform: 'linux', spawn: okSpawn });
    assert.equal(ok.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POSIX root project contains absolute pane paths', () => {
  assert.equal(isPathInsideProjectClient('/work/proj', '/', 'linux'), true);
  assert.equal(isPathInsideProjectClient('/', '/', 'linux'), true);
  assert.equal(isPathInsideProjectClient('/work/proj', '/work/proj2', 'linux'), false);
  assert.equal(isPathInsideProjectClient('D:/Work/Proj/sub', 'D:/work/proj', 'win32'), true);
  assert.equal(isPathInsideProjectClient('D:/Work/Proj2', 'D:/work/proj', 'win32'), false);
});

test('apiFetch distinguishes caller cancellation from timeout and network failures', async () => {
  const previousFetch = globalThis.fetch;
  const previousStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  try {
    globalThis.fetch = (_path, options) =>
      new Promise((_resolve, reject) => {
        const signal = options?.signal;
        const rejectAbort = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) {
          rejectAbort();
          return;
        }
        signal?.addEventListener('abort', rejectAbort, { once: true });
      });

    const caller = new AbortController();
    const pending = apiFetch('/api/test', { signal: caller.signal, timeoutMs: 0 });
    caller.abort();
    await assert.rejects(pending, (err) => err.code === 'ABORTED' && err.name === 'AbortError');

    await assert.rejects(apiFetch('/api/test', { timeoutMs: 10 }), (err) => err.code === 'TIMEOUT');

    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    await assert.rejects(apiFetch('/api/test'), (err) => err.code === 'NETWORK');
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = previousStorage;
  }
});

test('command mark exit codes reject overflow and invalid ranges', () => {
  assert.deepEqual(parseCommandMarkPayload('133;D;0'), { kind: 'D', exitCode: 0 });
  assert.deepEqual(parseCommandMarkPayload('133;D;255'), { kind: 'D', exitCode: 255 });
  assert.deepEqual(parseCommandMarkPayload('133;D;-1'), { kind: 'D', exitCode: -1 });
  assert.deepEqual(parseCommandMarkPayload('133;D;2147483647'), { kind: 'D', exitCode: 2147483647 });
  assert.deepEqual(parseCommandMarkPayload('133;D;2147483648'), { kind: 'D', exitCode: null });
  assert.deepEqual(parseCommandMarkPayload(`133;D;${'9'.repeat(400)}`), { kind: 'D', exitCode: null });
  assert.deepEqual(parseCommandMarkPayload('133;D;not-a-code'), { kind: 'D', exitCode: null });
});
