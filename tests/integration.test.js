import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'agentsplit.js');
const FIXTURE_DIR = path.join(ROOT, 'tests', 'fixtures');
const FAKE_CLAUDE = path.join(FIXTURE_DIR, 'agents', '@anthropic-ai', 'claude-code', 'cli.js');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wsProtocolsForToken(token) {
  const encoded = Buffer.from(String(token), 'utf8').toString('base64url');
  return ['agentsplit', `agentsplit.token.${encoded}`];
}

function requestWithHeaders(baseUrl, requestPath, headers) {
  return new Promise((resolve, reject) => {
    const target = new URL(baseUrl);
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: requestPath,
        method: 'GET',
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function spawnCli(options = {}) {
  const { env: extraEnv = {} } = options;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-it-'));
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    AGENTSPLIT_HOME: home,
    AGENTSPLIT_INSTALL_EXTENSIONS: '0',
    AGENTSPLIT_PROCESS_INTERVAL_MS: '300',
    AGENTSPLIT_IDLE_SETTLE_MS: '250',
    AGENTSPLIT_MAGPIE_AUTOSTART: '0',
    AGENTSPLIT_NO_TOKEN: '1',
    FAKE_CLAUDE_WORK_MS: '3000',
    ...extraEnv,
  };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
  }
  // The test may run inside an AgentSplit pane. Do not inherit the host
  // daemon's desktop-only pane caps or Electron runtime markers.
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'AGENTSPLIT_DAEMON_CHILD',
    'AGENTSPLIT_DAEMON_CWD',
    'AGENTSPLIT_DAEMON_PORT',
    'AGENTSPLIT_MAX_PANES',
    'AGENTSPLIT_MAX_TOTAL_PANES',
  ]) {
    delete env[key];
  }
  env.AGENTSPLIT_HOME = home;
  if (process.platform === 'win32') env.AGENTSPLIT_SHELL_NO_PROFILE = '1';
  const child = spawn(
    process.execPath,
    [CLI, '--port', '0', '--no-open', '--cwd', FIXTURE_DIR, '--no-initial-pane'],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const ready = new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = /AgentSplit listening on (http:\/\/\S+)/.exec(stdout);
      if (match) {
        clearInterval(timer);
        const url = new URL(match[1]);
        resolve({ baseUrl: `${url.protocol}//${url.host}`, url: match[1] });
      } else if (child.exitCode !== null) {
        clearInterval(timer);
        reject(new Error(`server exited early (${child.exitCode}): ${stderr || stdout}`));
      } else if (Date.now() - started > 15000) {
        clearInterval(timer);
        reject(new Error(`server start timeout: ${stderr || stdout}`));
      }
    }, 40);
  });
  return {
    child,
    home,
    ready,
    get output() {
      return { stdout, stderr };
    },
    async stop() {
      try {
        child.kill();
      } catch {
        // ignore
      }
      await wait(150);
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

async function api(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

test('end-to-end: real PTY detects fake Claude via process tree, tracks working→blocked→idle, and enforces 6 panes', { timeout: 90000 }, async () => {
  const server = spawnCli();
  let ws = null;
  const events = [];
  try {
    const { baseUrl } = await server.ready;

    const initial = await api(baseUrl, '/api/state');
    assert.equal(initial.status, 200);
    assert.equal(initial.data.maxPanes, 6);
    assert.equal(initial.data.adapters.length, 29);
    assert.equal(initial.data.panes.length, 0);
    assert.equal(initial.data.processScan, true);
    assert.equal(typeof initial.data.home, 'string');
    assert.equal(typeof initial.data.defaultCwd, 'string');

    // Project picker endpoints: directory listing and auto-discovered projects.
    const fsList = await api(baseUrl, `/api/fs/list?path=${encodeURIComponent(FIXTURE_DIR)}`);
    assert.equal(fsList.status, 200);
    assert.equal(fsList.data.path, FIXTURE_DIR);
    assert.ok(fsList.data.directories.some((d) => d.name === 'agents'));
    assert.ok(Array.isArray(fsList.data.shortcuts) && fsList.data.shortcuts.length > 0);
    const badDir = await api(baseUrl, `/api/fs/list?path=${encodeURIComponent(path.join(FIXTURE_DIR, 'no-such-dir'))}`);
    assert.equal(badDir.status, 400);
    const projects = await api(baseUrl, '/api/projects');
    assert.equal(projects.status, 200);
    assert.ok(Array.isArray(projects.data.projects));
    assert.ok(Array.isArray(projects.data.roots));
    const emptySessions = await api(baseUrl, `/api/projects/sessions?path=${encodeURIComponent(FIXTURE_DIR)}&refresh=1`);
    assert.equal(emptySessions.status, 200);
    assert.deepEqual(emptySessions.data.sessions, []);

    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws`;
    ws = new WebSocket(wsUrl);
    ws.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()));
      } catch {
        // ignore
      }
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const waitFor = async (predicate, timeoutMs, label) => {
      const start = Date.now();
      for (;;) {
        for (let i = events.length - 1; i >= 0; i--) {
          if (predicate(events[i])) return events[i];
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(`timeout waiting for ${label}; events=${JSON.stringify(events.slice(-12).map((e) => ({ type: e.type, id: e.paneId || e.pane?.id, status: e.pane?.status, agent: e.pane?.agent?.id, source: e.pane?.agent?.source })))}`);
        }
        await wait(25);
      }
    };

    await waitFor((m) => m.type === 'hello', 5000, 'hello');
    ws.send(JSON.stringify({ type: 'attach', seqs: {} }));
    await waitFor((m) => m.type === 'sync', 5000, 'sync');

    // 1. Spawn a real PTY shell pane.
    const created = await api(baseUrl, '/api/panes', {
      method: 'POST',
      body: { adapterId: 'shell', cwd: FIXTURE_DIR, cols: 100, rows: 30 },
    });
    assert.equal(created.status, 201);
    const pane = created.data.pane;
    assert.equal(pane.id, 'p1');
    assert.equal(pane.running, true);
    assert.equal(pane.agent, null);
    await waitFor((m) => m.type === 'pane' && m.pane?.id === 'p1', 5000, 'first pane event');

    // Give the shell a moment to print its prompt, then launch the fake Claude
    // through the shell so it is detected as a descendant process (not argv hint).
    await wait(700);
    const command = `node "${FAKE_CLAUDE}"\r`;
    ws.send(JSON.stringify({ type: 'input', paneId: 'p1', data: command }));

    // 2. Process-tree detection through @anthropic-ai/claude-code in the path.
    const detected = await waitFor(
      (m) => m.type === 'pane' && m.pane?.id === 'p1' && m.pane.agent?.id === 'claude' && m.pane.agent?.source === 'process',
      12000,
      'process detection of claude',
    );
    assert.equal(detected.pane.agent.hasManifest, true);

    // 3. Working state (OSC spinner title rule).
    const working = await waitFor(
      (m) => m.type === 'pane' && m.pane?.id === 'p1' && m.pane.agent?.id === 'claude' && m.pane.status === 'working',
      8000,
      'working status',
    );
    assert.equal(working.pane.statusRule, 'osc_title_working');

    // 4. Blocked state after the fake prints Claude's permission prompt.
    const blocked = await waitFor(
      (m) => m.type === 'pane' && m.pane?.id === 'p1' && m.pane.agent?.id === 'claude' && m.pane.status === 'blocked',
      10000,
      'blocked status',
    );
    assert.equal(blocked.pane.statusRule, 'generic_permission_prompt');

    // Project-scoped discovery reports which AgentSplit pane runs which agent.
    const paneSessions = await api(baseUrl, `/api/projects/sessions?path=${encodeURIComponent(FIXTURE_DIR)}&refresh=1`);
    assert.equal(paneSessions.status, 200);
    assert.equal(paneSessions.data.projectPath, FIXTURE_DIR);
    assert.equal(paneSessions.data.processScan, true);
    const discoveredPane = paneSessions.data.sessions.find((s) => s.source === 'pane' && s.paneId === 'p1');
    assert.ok(discoveredPane, 'in-app Claude pane should be discovered for the project');
    assert.equal(discoveredPane.agent.id, 'claude');
    assert.equal(discoveredPane.status, 'blocked');
    assert.equal(discoveredPane.statusRule, 'generic_permission_prompt');

    // 5. Answer "y" → prompt box → idle (after settle delay).
    ws.send(JSON.stringify({ type: 'input', paneId: 'p1', data: 'y' }));
    const idle = await waitFor(
      (m) => m.type === 'pane' && m.pane?.id === 'p1' && m.pane.status === 'idle' && m.pane.statusRule === 'live_prompt_box',
      8000,
      'idle prompt box after answering',
    );
    assert.equal(idle.pane.agent.id, 'claude');

    // 6. Resize propagates to the pane metadata.
    ws.send(JSON.stringify({ type: 'resize', paneId: 'p1', cols: 120, rows: 35 }));
    const resized = await waitFor(
      (m) => m.type === 'pane' && m.pane?.id === 'p1' && m.pane.cols === 120 && m.pane.rows === 35,
      4000,
      'resize meta',
    );
    assert.equal(resized.pane.cols, 120);

    // 7. Exiting the fake CLI returns the pane to the shell: stale title/screen
    // must not keep identifying Claude once the process disappears.
    ws.send(JSON.stringify({ type: 'input', paneId: 'p1', data: 'q' }));
    const backToShell = await waitFor(
      (m) => m.type === 'pane' && m.pane?.id === 'p1' && m.pane.agent === null && m.pane.status === 'idle',
      12000,
      'agent cleared after exit',
    );
    assert.equal(backToShell.pane.statusSource, 'shell');

    // External terminal discovery: an agent launched outside AgentSplit, with
    // its cwd in the project, is found by process scan + cwd (PEB / /proc).
    const externalAgent = spawn(process.execPath, [FAKE_CLAUDE], {
      cwd: FIXTURE_DIR,
      stdio: 'ignore',
      env: { ...process.env, NODE_OPTIONS: '', FAKE_CLAUDE_WORK_MS: '60000' },
    });
    try {
      let externalSession = null;
      const scanStart = Date.now();
      while (Date.now() - scanStart < 10000 && !externalSession) {
        await wait(220);
        const scan = await api(baseUrl, `/api/projects/sessions?path=${encodeURIComponent(FIXTURE_DIR)}&refresh=1`);
        assert.equal(scan.status, 200);
        externalSession = scan.data.sessions.find((s) => s.source === 'external' && s.pid === externalAgent.pid) || null;
      }
      assert.ok(externalSession, `external fake agent (pid ${externalAgent.pid}) should be discovered in the project`);
      assert.equal(externalSession.agent.id, 'claude');
      assert.equal(externalSession.cwd.toLowerCase().replace(/[\\/]+$/, ''), FIXTURE_DIR.toLowerCase());
      assert.ok(externalSession.location.label.includes('外部'));
      // The in-app pane is back to a plain shell, so it must not be listed as an agent session.
      const scanAfter = await api(baseUrl, `/api/projects/sessions?path=${encodeURIComponent(FIXTURE_DIR)}`);
      assert.equal(scanAfter.data.sessions.some((s) => s.source === 'pane'), false);
      // An unrelated project path must not include this session. Do not use
      // os.homedir(): on Linux CI the checkout lives below the home directory.
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-other-'));
      try {
        const otherScan = await api(baseUrl, `/api/projects/sessions?path=${encodeURIComponent(otherDir)}`);
        assert.equal(otherScan.status, 200);
        assert.equal(otherScan.data.sessions.some((s) => s.pid === externalAgent.pid), false);
      } finally {
        fs.rmSync(otherDir, { recursive: true, force: true });
      }
    } finally {
      try {
        externalAgent.kill();
      } catch {
        // ignore
      }
    }

    // 8. Maximum six panes is enforced by the API.
    for (let i = 0; i < 5; i++) {
      const extra = await api(baseUrl, '/api/panes', {
        method: 'POST',
        body: { adapterId: 'shell', cwd: FIXTURE_DIR, cols: 80, rows: 24 },
      });
      assert.equal(extra.status, 201, `pane ${i + 2} should be created`);
    }
    const stateAtSix = await api(baseUrl, '/api/state');
    assert.equal(stateAtSix.data.panes.length, 6);
    const seventh = await api(baseUrl, '/api/panes', {
      method: 'POST',
      body: { adapterId: 'shell', cwd: FIXTURE_DIR },
    });
    assert.equal(seventh.status, 409);
    assert.equal(seventh.data.code, 'MAX_PANES');

    // 9. Closing a pane frees a slot.
    const deleted = await api(baseUrl, '/api/panes/p6', { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    const reopened = await api(baseUrl, '/api/panes', {
      method: 'POST',
      body: { adapterId: 'shell', cwd: FIXTURE_DIR },
    });
    assert.equal(reopened.status, 201);
    assert.equal(reopened.data.pane.id, 'p7');

    // 10. Manual override and rename PATCH endpoints.
    const renamed = await api(baseUrl, '/api/panes/p1', { method: 'PATCH', body: { title: '主终端' } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.pane.title, '主终端');
    const overridden = await api(baseUrl, '/api/panes/p1', { method: 'PATCH', body: { agentOverride: 'codex' } });
    assert.equal(overridden.status, 200);
    assert.equal(overridden.data.pane.agent.id, 'codex');
    assert.equal(overridden.data.pane.agent.source, 'manual');
    const cleared = await api(baseUrl, '/api/panes/p1', { method: 'PATCH', body: { agentOverride: null } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.pane.agent, null);

    // Clean up all panes so the child server has no lingering shells.
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p7']) {
      await api(baseUrl, `/api/panes/${id}`, { method: 'DELETE' }).catch(() => {});
    }
    await wait(250);
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    await server.stop();
  }
});

test('token auth protects REST and WebSocket; healthz stays public', { timeout: 20000 }, async () => {
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-secret-token',
      initialPane: false,
      processScan: false,
      env: { ...process.env },
    });
    const health = await fetch(`${handle.baseUrl}/healthz`);
    assert.equal(health.status, 200);

    const unauthorized = await fetch(`${handle.baseUrl}/api/state`);
    assert.equal(unauthorized.status, 401);
    const unauthorizedFs = await fetch(`${handle.baseUrl}/api/fs/list`);
    assert.equal(unauthorizedFs.status, 401);
    const unauthorizedProjects = await fetch(`${handle.baseUrl}/api/projects`);
    assert.equal(unauthorizedProjects.status, 401);
    const unauthorizedSessions = await fetch(`${handle.baseUrl}/api/projects/sessions`);
    assert.equal(unauthorizedSessions.status, 401);
    const unauthorizedEmbit = await fetch(`${handle.baseUrl}/api/embit/status`);
    assert.equal(unauthorizedEmbit.status, 401);
    const unauthorizedOmp = await fetch(`${handle.baseUrl}/api/omp/status`);
    assert.equal(unauthorizedOmp.status, 401);
    const unauthorizedPi = await fetch(`${handle.baseUrl}/api/pi/status`);
    assert.equal(unauthorizedPi.status, 401);
    const unauthorizedGithubRepos = await fetch(`${handle.baseUrl}/api/github/repos`);
    assert.equal(unauthorizedGithubRepos.status, 401);
    const unauthorizedGithubClone = await fetch(`${handle.baseUrl}/api/github/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorizedGithubClone.status, 401);
    const unauthorizedGithubProject = await fetch(`${handle.baseUrl}/api/github/project`);
    assert.equal(unauthorizedGithubProject.status, 401);
    const unauthorizedGitChanges = await fetch(`${handle.baseUrl}/api/git/changes`);
    assert.equal(unauthorizedGitChanges.status, 401);
    const unauthorizedGitDiff = await fetch(`${handle.baseUrl}/api/git/diff?file=a.txt`);
    assert.equal(unauthorizedGitDiff.status, 401);
    const unauthorizedTemplates = await fetch(`${handle.baseUrl}/api/templates`);
    assert.equal(unauthorizedTemplates.status, 401);
    const unauthorizedFileOpen = await fetch(`${handle.baseUrl}/api/files/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorizedFileOpen.status, 401);
    const unauthorizedClipboardImage = await fetch(`${handle.baseUrl}/api/clipboard/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorizedClipboardImage.status, 401);
    const unauthorizedMagpieStatus = await fetch(`${handle.baseUrl}/api/magpie/status`);
    assert.equal(unauthorizedMagpieStatus.status, 401);
    const unauthorizedMagpieStart = await fetch(`${handle.baseUrl}/api/magpie/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorizedMagpieStart.status, 401);
    const unauthorizedMagpieStop = await fetch(`${handle.baseUrl}/api/magpie/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorizedMagpieStop.status, 401);
    for (const [method, pathname] of [
      ['GET', '/api/settings'],
      ['PUT', '/api/settings'],
      ['GET', '/api/git/branches'],
      ['POST', '/api/git/branch'],
      ['POST', '/api/git/switch'],
      ['POST', '/api/git/stage'],
      ['POST', '/api/git/stage-all'],
      ['POST', '/api/git/unstage'],
      ['POST', '/api/git/discard'],
      ['POST', '/api/git/commit'],
      ['GET', '/api/git/commit'],
      ['GET', '/api/git/commits'],
      ['POST', '/api/git/amend'],
      ['POST', '/api/git/push'],
      ['GET', '/api/git/stashes'],
      ['GET', '/api/git/stash/diff'],
      ['POST', '/api/git/stash'],
      ['POST', '/api/git/hunk'],
      ['POST', '/api/files/reveal'],
      ['GET', '/api/github/pr?number=1'],
      ['GET', '/api/github/issue?number=1'],
      ['GET', '/api/github/run?id=1'],
      ['GET', '/api/github/notifications'],
      ['POST', '/api/github/pr/create'],
      ['POST', '/api/github/pr/review'],
      ['POST', '/api/github/pr/merge'],
      ['POST', '/api/github/pr/checkout'],
      ['POST', '/api/github/issue/create'],
      ['POST', '/api/github/issue/comment'],
      ['POST', '/api/github/issue/state'],
      ['POST', '/api/github/notifications/read'],
      ['POST', '/api/github/run/rerun'],
      ['POST', '/api/github/pr/draft'],
      ['POST', '/api/github/pr/edit'],
      ['POST', '/api/github/pr/state'],
      ['POST', '/api/github/pr/comment'],
      ['POST', '/api/github/pr/comment/reply'],
      ['POST', '/api/github/pr/thread/resolve'],
      ['POST', '/api/github/issue/edit'],
      ['GET', '/api/project/tree'],
      ['GET', '/api/project/search'],
      ['GET', '/api/project/file'],
      ['PUT', '/api/project/file'],
      ['GET', '/api/project/scripts'],
      ['POST', '/api/project/run-script'],
      ['GET', '/api/project/ports'],
      ['GET', '/api/magpie/quota'],
      ['GET', '/api/magpie/usage'],
      ['POST', '/api/magpie/select-model'],
      ['GET', '/api/magpie/plugins'],
      ['POST', '/api/magpie/plugin'],
      ['POST', '/api/embit/configure'],
      ['POST', '/api/embit/credential'],
      ['GET', '/api/ccs/status'],
      ['POST', '/api/ccs/backup'],
      ['GET', '/api/ccs/providers'],
      ['POST', '/api/ccs/import'],
      ['POST', '/api/ccs/rollback'],
      ['GET', '/api/magpie/providers'],
      ['POST', '/api/magpie/provider'],
      ['GET', '/api/magpie/profiles'],
      ['POST', '/api/magpie/profile'],
      ['POST', '/api/magpie/profile/apply'],
    ]) {
      const response = await fetch(`${handle.baseUrl}${pathname}`, {
        method,
        headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      assert.equal(response.status, 401, `${method} ${pathname}`);
    }

    const wrong = await fetch(`${handle.baseUrl}/api/state`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
    const queryToken = await fetch(`${handle.baseUrl}/api/state?token=test-secret-token`);
    assert.equal(queryToken.status, 401);

    const crossOrigin = await fetch(`${handle.baseUrl}/api/state`, {
      headers: { Authorization: 'Bearer test-secret-token', Origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal((await crossOrigin.json()).code, 'CROSS_ORIGIN');
    const sameOrigin = await fetch(`${handle.baseUrl}/api/state`, {
      headers: { Authorization: 'Bearer test-secret-token', Origin: handle.baseUrl },
    });
    assert.equal(sameOrigin.status, 200);

    // DNS-rebinding style requests can match Origin to Host; when bound to
    // loopback, non-loopback Host headers must be rejected before auth/routes.
    for (const guardedPath of ['/api/state', '/healthz']) {
      const blockedHost = await requestWithHeaders(handle.baseUrl, guardedPath, {
        Host: `evil.example:${handle.port}`,
        Origin: `http://evil.example:${handle.port}`,
        Authorization: 'Bearer test-secret-token',
      });
      assert.equal(blockedHost.status, 403, `${guardedPath} with non-loopback Host`);
      assert.equal(JSON.parse(blockedHost.body).code, 'INVALID_HOST');
    }
    const loopbackHost = await requestWithHeaders(handle.baseUrl, '/api/state', {
      Host: `localhost:${handle.port}`,
      Authorization: 'Bearer test-secret-token',
    });
    assert.equal(loopbackHost.status, 200);

    const right = await fetch(`${handle.baseUrl}/api/state`, {
      headers: { Authorization: 'Bearer test-secret-token' },
    });
    assert.equal(right.status, 200);
    const body = await right.json();
    assert.equal(body.serverId, handle.serverId);
    assert.equal(body.panes.length, 0);

    const embitStatus = await fetch(`${handle.baseUrl}/api/embit/status?path=${encodeURIComponent(process.cwd())}`, {
      headers: { Authorization: 'Bearer test-secret-token' },
    });
    assert.equal(embitStatus.status, 200);
    const embitInfo = await embitStatus.json();
    assert.equal(typeof embitInfo.installed, 'boolean');
    assert.equal(typeof embitInfo.initialized, 'boolean');
    const badEmbitStatus = await fetch(
      `${handle.baseUrl}/api/embit/status?path=${encodeURIComponent(path.join(process.cwd(), 'definitely-missing-dir'))}`,
      { headers: { Authorization: 'Bearer test-secret-token' } },
    );
    assert.equal(badEmbitStatus.status, 400);
    for (const agentId of ['omp', 'pi']) {
      const response = await fetch(
        `${handle.baseUrl}/api/${agentId}/status?path=${encodeURIComponent(process.cwd())}`,
        { headers: { Authorization: 'Bearer test-secret-token' } },
      );
      assert.equal(response.status, 200, agentId);
      const info = await response.json();
      assert.equal(typeof info.installed, 'boolean', agentId);
      assert.equal(typeof info.herdrExtension, 'boolean', agentId);
    }

    // Vendored xterm bundles, including the renderer/search/link/Unicode addons, are served.
    for (const file of ['xterm.js', 'addon-fit.js', 'addon-webgl.js', 'addon-search.js', 'addon-web-links.js', 'addon-unicode11.js', 'addon-image.js']) {
      const asset = await fetch(`${handle.baseUrl}/vendor/${file}`);
      assert.equal(asset.status, 200, file);
      assert.match(asset.headers.get('content-type') || '', /javascript/, file);
      assert.ok((await asset.text()).length > 1000, file);
    }

    // Cross-origin browser WebSocket upgrades are refused even with a token.
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `${handle.baseUrl.replace(/^http/, 'ws')}/ws`,
          wsProtocolsForToken('test-secret-token'),
          { origin: 'http://evil.example' },
        );
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('error', reject);
      }),
    );

    // WebSocket without token gets a 401 during upgrade.
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${handle.baseUrl.replace(/^http/, 'ws')}/ws`);
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('error', reject);
      }),
    );

    // Query-string tokens are no longer accepted for WebSocket upgrades either.
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${handle.baseUrl.replace(/^http/, 'ws')}/ws?token=test-secret-token`);
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('error', reject);
      }),
    );

    const wsOk = new WebSocket(
      `${handle.baseUrl.replace(/^http/, 'ws')}/ws`,
      wsProtocolsForToken('test-secret-token'),
    );
    const hello = await new Promise((resolve, reject) => {
      wsOk.once('message', (raw) => resolve(JSON.parse(raw.toString())));
      wsOk.once('error', reject);
    });
    assert.equal(hello.type, 'hello');
    wsOk.close();
  } finally {
    await handle?.close();
  }
});

test('GitHub repository endpoints list via gh and clone into a new project directory', { timeout: 20000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-gh-it-'));
  const cloneDir = path.join(tempRoot, 'projects');
  const requestedOverviewFilters = [];
  const requestedRunFilters = [];
  const githubRun = async (command, args) => {
    if (args[0] === 'auth') return { stdout: 'Logged in', stderr: '' };
    if (args[0] === 'repo' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            nameWithOwner: 'octocat/hello',
            description: 'demo repo',
            isPrivate: false,
            updatedAt: '2026-01-01T00:00:00Z',
            primaryLanguage: { name: 'JavaScript' },
            url: 'https://github.com/octocat/hello',
          },
        ]),
        stderr: '',
      };
    }
    if (args[0] === 'repo' && args[1] === 'clone') {
      const dest = args[3];
      fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dest, 'index.js'), 'console.log("hello");\n');
      return { stdout: '', stderr: '' };
    }
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'status') {
      return { stdout: '## main...origin/main [behind 2]\n M index.js\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'log') {
      return { stdout: 'abc1234\u0000Initial commit\u0000Octo Cat\u00002026-01-01T00:00:00Z\n', stderr: '' };
    }
    if (args[0] === 'repo' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          nameWithOwner: 'octocat/hello',
          description: 'demo repo',
          url: 'https://github.com/octocat/hello',
          isPrivate: false,
          isArchived: false,
          defaultBranchRef: { name: 'main' },
          pushedAt: '2026-01-01T00:00:00Z',
          viewerPermission: 'WRITE',
        }),
        stderr: '',
      };
    }
    if (['pr', 'issue', 'run'].includes(args[0]) && args[1] === 'list') {
      const limitIndex = args.indexOf('--limit');
      const stateIndex = args.indexOf('--state');
      requestedOverviewFilters.push({ limit: limitIndex >= 0 ? args[limitIndex + 1] : '', state: stateIndex >= 0 ? args[stateIndex + 1] : '' });
      if (args[0] === 'run') {
        const statusIndex = args.indexOf('--status');
        requestedRunFilters.push({ limit: limitIndex >= 0 ? args[limitIndex + 1] : '', status: statusIndex >= 0 ? args[statusIndex + 1] : '' });
      }
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            number: 3,
            title: 'Add feature',
            url: 'https://github.com/octocat/hello/pull/3',
            isDraft: false,
            author: { login: 'octocat' },
            headRefName: 'feature',
            labels: [{ name: 'feature' }],
            reviewDecision: 'REVIEW_REQUIRED',
            additions: 8,
            deletions: 1,
            changedFiles: 2,
            mergeable: 'MERGEABLE',
            updatedAt: '2026-01-02T00:00:00Z',
          },
        ]),
        stderr: '',
      };
    }
    if (args[0] === 'issue' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            number: 5,
            title: 'Question about usage',
            url: 'https://github.com/octocat/hello/issues/5',
            author: { login: 'octocat' },
            labels: [{ name: 'question' }],
            assignees: [{ login: 'alice' }],
            milestone: { title: 'v1' },
            updatedAt: '2026-01-02T02:00:00Z',
          },
        ]),
        stderr: '',
      };
    }
    if (args[0] === 'run' && args[1] === 'list') {
      return {
        stdout: JSON.stringify([
          {
            databaseId: 42,
            workflowName: 'CI',
            displayTitle: 'Add feature',
            status: 'completed',
            conclusion: 'success',
            headBranch: 'feature',
            event: 'pull_request',
            createdAt: '2026-01-02T01:00:00Z',
            url: 'https://github.com/octocat/hello/actions/runs/42',
          },
        ]),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-secret-token',
      initialPane: false,
      processScan: false,
      env: { ...process.env },
      githubRun,
    });
    const authHeaders = { Authorization: 'Bearer test-secret-token' };
    const repoHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

    const reposResponse = await fetch(`${handle.baseUrl}/api/github/repos`, { headers: authHeaders });
    assert.equal(reposResponse.status, 200);
    const repos = await reposResponse.json();
    assert.equal(repos.authenticated, true);
    assert.deepEqual(
      repos.repos.map((repo) => repo.fullName),
      ['octocat/hello'],
    );
    const methodResponse = await fetch(`${handle.baseUrl}/api/github/clone`, { headers: authHeaders });
    assert.equal(methodResponse.status, 405);

    const badRepo = await fetch(`${handle.baseUrl}/api/github/clone`, {
      method: 'POST',
      headers: repoHeaders,
      body: JSON.stringify({ repo: 'not a repo', dir: cloneDir }),
    });
    assert.equal(badRepo.status, 400);
    assert.equal((await badRepo.json()).code, 'INVALID_REPO');

    const cloneResponse = await fetch(`${handle.baseUrl}/api/github/clone`, {
      method: 'POST',
      headers: repoHeaders,
      body: JSON.stringify({ repo: 'octocat/hello', dir: cloneDir }),
    });
    assert.equal(cloneResponse.status, 201);
    const cloned = await cloneResponse.json();
    assert.equal(cloned.project.name, 'hello');
    assert.equal(cloned.project.path, path.join(cloneDir, 'hello'));
    assert.equal(cloned.project.isGit, true);
    assert.equal(cloned.method, 'gh');
    assert.equal(cloned.repo.url, 'https://github.com/octocat/hello');
    assert.ok(fs.existsSync(path.join(cloned.project.path, '.git')));
    assert.ok(fs.existsSync(path.join(cloned.project.path, 'index.js')));

    const listingResponse = await fetch(`${handle.baseUrl}/api/fs/list?path=${encodeURIComponent(cloneDir)}`, {
      headers: authHeaders,
    });
    assert.equal(listingResponse.status, 200);
    const listing = await listingResponse.json();
    assert.ok(listing.directories.some((dir) => dir.name === 'hello' && dir.isGit));

    const existingResponse = await fetch(`${handle.baseUrl}/api/github/clone`, {
      method: 'POST',
      headers: repoHeaders,
      body: JSON.stringify({ repo: 'octocat/hello', dir: cloneDir }),
    });
    assert.equal(existingResponse.status, 409);
    const existingBody = await existingResponse.json();
    assert.equal(existingBody.code, 'TARGET_EXISTS');
    assert.equal(existingBody.existingPath, path.join(cloneDir, 'hello'));

    const projectResponse = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=20&state=open&refresh=1`,
      { headers: authHeaders },
    );
    assert.equal(projectResponse.status, 200);
    const project = await projectResponse.json();
    assert.equal(project.isGit, true);
    assert.equal(project.github, true);
    assert.equal(project.repo.fullName, 'octocat/hello');
    assert.equal(project.repo.description, 'demo repo');
    assert.equal(project.repo.defaultBranch, 'main');
    assert.equal(project.repo.viewerPermission, 'WRITE');
    assert.deepEqual(project.branch, { name: 'main', ahead: 0, behind: 2, dirty: true, changedFiles: 1 });
    assert.equal(project.latestCommit.shortHash, 'abc1234');
    assert.equal(project.authenticated, true);
    assert.equal(project.prs.length, 1);
    assert.equal(project.prs[0].number, 3);
    assert.equal(project.prs[0].title, 'Add feature');
    assert.deepEqual(project.prs[0].labels, ['feature']);
    assert.equal(project.prs[0].reviewDecision, 'review_required');
    assert.equal(project.prs[0].additions, 8);
    assert.equal(project.prs[0].deletions, 1);
    assert.equal(project.prs[0].changedFiles, 2);
    assert.equal(project.prs[0].mergeable, 'mergeable');
    assert.equal(project.issues.length, 1);
    assert.equal(project.issues[0].number, 5);
    assert.deepEqual(project.issues[0].labels, ['question']);
    assert.deepEqual(project.issues[0].assignees, ['alice']);
    assert.equal(project.issues[0].milestone, 'v1');
    assert.equal(project.runs.length, 1);
    assert.equal(project.runs[0].id, 42);
    assert.equal(project.runs[0].conclusion, 'success');
    assert.equal(project.error, null);
    assert.deepEqual(requestedOverviewFilters.slice(0, 3), [
      { limit: '20', state: 'open' },
      { limit: '20', state: 'open' },
      { limit: '20', state: '' },
    ]);
    const closedItems = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=1&state=closed&refresh=1`,
      { headers: authHeaders },
    );
    assert.equal(closedItems.status, 200);
    assert.deepEqual(requestedOverviewFilters.slice(-3), [
      { limit: '1', state: 'closed' },
      { limit: '1', state: 'closed' },
      { limit: '1', state: '' },
    ]);
    const allItems = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=99&state=all&refresh=1`,
      { headers: authHeaders },
    );
    assert.equal(allItems.status, 200);
    assert.deepEqual(requestedOverviewFilters.slice(-3), [
      { limit: '50', state: 'all' },
      { limit: '50', state: 'all' },
      { limit: '50', state: '' },
    ]);
    assert.deepEqual(requestedRunFilters.slice(-1), [{ limit: '50', status: '' }]);
    const failedRuns = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=1&state=closed&runStatus=failure&refresh=1`,
      { headers: authHeaders },
    );
    assert.equal(failedRuns.status, 200);
    assert.deepEqual(requestedRunFilters.slice(-1), [{ limit: '1', status: 'failure' }]);
    const successfulRuns = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=1&state=closed&runStatus=success`,
      { headers: authHeaders },
    );
    assert.equal(successfulRuns.status, 200);
    assert.deepEqual(requestedRunFilters.slice(-1), [{ limit: '1', status: 'success' }]);
    const invalidRunStatus = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=1&state=closed&runStatus=invalid`,
      { headers: authHeaders },
    );
    assert.equal(invalidRunStatus.status, 200);
    assert.equal(requestedRunFilters.length, 5);
    const lowerLimit = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(cloned.project.path)}&limit=1`,
      { headers: authHeaders },
    );
    assert.equal(lowerLimit.status, 200);
    assert.deepEqual(requestedOverviewFilters.slice(-3), [
      { limit: '1', state: 'open' },
      { limit: '1', state: 'open' },
      { limit: '1', state: '' },
    ]);
    assert.deepEqual(requestedRunFilters.slice(-1), [{ limit: '1', status: '' }]);
    const projectMethod = await fetch(`${handle.baseUrl}/api/github/project`, {
      method: 'POST',
      headers: repoHeaders,
      body: '{}',
    });
    assert.equal(projectMethod.status, 405);

    const plainDir = path.join(tempRoot, 'plain');
    fs.mkdirSync(plainDir, { recursive: true });
    const nonGitResponse = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(plainDir)}&refresh=1`,
      { headers: authHeaders },
    );
    assert.equal(nonGitResponse.status, 200);
    const nonGit = await nonGitResponse.json();
    assert.equal(nonGit.isGit, false);
    assert.equal(nonGit.github, false);
    const missingProject = await fetch(
      `${handle.baseUrl}/api/github/project?path=${encodeURIComponent(path.join(tempRoot, 'missing'))}`,
      { headers: authHeaders },
    );
    assert.equal(missingProject.status, 400);
  } finally {
    await handle?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('git changes, diff, templates, clipboard image and file-open endpoints work end to end', { timeout: 30000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-tools-it-'));
  const repoDir = path.join(tempRoot, 'repo');
  const configDir = path.join(tempRoot, 'home');
  const pasteDir = path.join(tempRoot, 'paste');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const appFile = path.join(repoDir, 'app.js');
  fs.writeFileSync(appFile, 'const x = 2;\n');
  const gitCalls = [];
  const gitRun = async (command, args) => {
    gitCalls.push([command, ...args]);
    if (command === 'git' && args[0] === 'status') {
      return { stdout: ' M app.js\0?? new.txt\0', stderr: '' };
    }
    if (command === 'git' && args[0] === 'diff') {
      return {
        stdout:
          'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n',
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  const openCalls = [];
  const openFile = async (input) => {
    openCalls.push(input);
    if (input.path.endsWith('missing.js')) {
      const err = new Error(`文件不存在：${input.path}`);
      err.status = 404;
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }
    return { ok: true, opener: 'editor', file: input.path, line: input.line, column: input.column };
  };
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      clipboardDir: pasteDir,
      env: { ...process.env },
      gitRun,
      openFile,
    });
    const headers = { 'Content-Type': 'application/json' };

    const changesResponse = await fetch(
      `${handle.baseUrl}/api/git/changes?path=${encodeURIComponent(repoDir)}`,
    );
    assert.equal(changesResponse.status, 200);
    const changes = await changesResponse.json();
    assert.equal(changes.isGit, true);
    assert.deepEqual(
      changes.changes.map((change) => [change.path, change.status]),
      [
        ['app.js', 'modified'],
        ['new.txt', 'untracked'],
      ],
    );

    const diffResponse = await fetch(
      `${handle.baseUrl}/api/git/diff?path=${encodeURIComponent(repoDir)}&file=app.js&staged=0`,
    );
    assert.equal(diffResponse.status, 200);
    const diff = await diffResponse.json();
    assert.equal(diff.file, 'app.js');
    assert.match(diff.diff, /-const x = 1;/);
    assert.match(diff.diff, /\+const x = 2;/);
    const badDiff = await fetch(
      `${handle.baseUrl}/api/git/diff?path=${encodeURIComponent(repoDir)}&file=${encodeURIComponent('../secret')}`,
    );
    assert.equal(badDiff.status, 400);
    const diffMethod = await fetch(`${handle.baseUrl}/api/git/diff`, { method: 'POST', headers, body: '{}' });
    assert.equal(diffMethod.status, 405);

    const layout = {
      type: 'split',
      dir: 'row',
      ratio: 0.4,
      a: { type: 'leaf', adapterId: 'claude', cwd: repoDir, title: 'Claude' },
      b: { type: 'leaf', adapterId: 'shell', cwd: repoDir, title: 'Shell' },
    };
    const saveTemplateResponse = await fetch(`${handle.baseUrl}/api/templates`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Claude + Shell', layout }),
    });
    assert.equal(saveTemplateResponse.status, 201);
    const saved = await saveTemplateResponse.json();
    assert.ok(saved.template.id);
    assert.equal(saved.template.name, 'Claude + Shell');
    assert.equal(saved.template.layout.ratio, 0.4);
    assert.ok(fs.existsSync(path.join(configDir, 'templates.json')));
    const templatesResponse = await fetch(`${handle.baseUrl}/api/templates`);
    assert.equal(templatesResponse.status, 200);
    const templates = await templatesResponse.json();
    assert.equal(templates.templates.length, 1);
    assert.equal(templates.templates[0].layout.dir, 'row');
    const badTemplate = await fetch(`${handle.baseUrl}/api/templates`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Bad', layout: { type: 'leaf', adapterId: 'unknown-agent' } }),
    });
    assert.equal(badTemplate.status, 400);
    const deleteTemplateResponse = await fetch(
      `${handle.baseUrl}/api/templates/${encodeURIComponent(saved.template.id)}`,
      { method: 'DELETE' },
    );
    assert.equal(deleteTemplateResponse.status, 200);
    const deleteMissing = await fetch(`${handle.baseUrl}/api/templates/nope`, { method: 'DELETE' });
    assert.equal(deleteMissing.status, 404);
    const templatesAfter = await (await fetch(`${handle.baseUrl}/api/templates`)).json();
    assert.deepEqual(templatesAfter.templates, []);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');
    const imageResponse = await fetch(`${handle.baseUrl}/api/clipboard/image`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dataUrl: `data:image/png;base64,${png}` }),
    });
    assert.equal(imageResponse.status, 201);
    const image = await imageResponse.json();
    assert.equal(path.dirname(image.path), pasteDir);
    assert.ok(fs.existsSync(image.path));
    assert.deepEqual(fs.readFileSync(image.path), Buffer.from(png, 'base64'));
    const badImage = await fetch(`${handle.baseUrl}/api/clipboard/image`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dataUrl: 'data:image/png;base64,AAAA' }),
    });
    assert.equal(badImage.status, 400);
    const imageMethod = await fetch(`${handle.baseUrl}/api/clipboard/image`);
    assert.equal(imageMethod.status, 405);

    const openResponse = await fetch(`${handle.baseUrl}/api/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: appFile, line: 3, column: 2 }),
    });
    assert.equal(openResponse.status, 200);
    const opened = await openResponse.json();
    assert.equal(opened.opener, 'editor');
    assert.equal(opened.line, 3);
    assert.equal(opened.column, 2);
    assert.deepEqual(openCalls[0], { path: appFile, line: 3, column: 2 });
    const openMissing = await fetch(`${handle.baseUrl}/api/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: path.join(repoDir, 'missing.js') }),
    });
    assert.equal(openMissing.status, 404);
    const openMissingBody = await openMissing.json();
    assert.equal(openMissingBody.code, 'FILE_NOT_FOUND');
    const openMethod = await fetch(`${handle.baseUrl}/api/files/open`);
    assert.equal(openMethod.status, 405);
  } finally {
    await handle?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Magpie gateway endpoints start, probe and stop the embedded CLI via injected process and fetch', { timeout: 20000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-magpie-it-'));
  const fakeExe = path.join(tempRoot, 'magpie.exe');
  fs.writeFileSync(fakeExe, '');
  let reachable = false;
  const spawnCalls = [];
  const magpieSpawn = (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 5555;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      reachable = false;
      setImmediate(() => child.emit('exit', 0, null));
      return true;
    };
    spawnCalls.push({ command, args, options, child });
    queueMicrotask(() => {
      reachable = true;
      child.stdout.write('● magpie web on http://127.0.0.1:60123/?k=test-token\n');
    });
    return child;
  };
  const magpieFetch = async (url) => {
    if (!reachable) throw new Error('connect ECONNREFUSED');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        object: 'list',
        data: [{ id: 'deepseek/deepseek-chat' }, { id: 'group/coding' }],
      }),
    };
  };
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      env: { ...process.env, AGENTSPLIT_MAGPIE: fakeExe, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      magpieSpawn,
      magpieFetch,
      magpieTimeoutMs: 2000,
    });
    const statusResponse = await fetch(`${handle.baseUrl}/api/magpie/status`);
    assert.equal(statusResponse.status, 200);
    const initial = await statusResponse.json();
    assert.equal(initial.available, true);
    assert.equal(initial.executable, fakeExe);
    assert.equal(initial.running, false);
    assert.equal(initial.url, 'http://127.0.0.1:3425');

    const startResponse = await fetch(`${handle.baseUrl}/api/magpie/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(startResponse.status, 200);
    const started = await startResponse.json();
    assert.equal(started.running, true);
    assert.equal(started.managed, true);
    assert.equal(started.pid, 5555);
    assert.equal(started.webUrl, 'http://127.0.0.1:60123/?k=test-token');
    assert.equal(started.models.count, 2);
    assert.deepEqual(started.models.groups, ['group/coding']);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].command, fakeExe);
    assert.deepEqual(spawnCalls[0].args, ['serve', '--web=127.0.0.1:0']);

    const startGet = await fetch(`${handle.baseUrl}/api/magpie/start`);
    assert.equal(startGet.status, 405);
    const statusPost = await fetch(`${handle.baseUrl}/api/magpie/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(statusPost.status, 405);

    const stopResponse = await fetch(`${handle.baseUrl}/api/magpie/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(stopResponse.status, 200);
    const stopped = await stopResponse.json();
    assert.equal(stopped.running, false);
    assert.equal(stopped.managed, false);
    assert.equal(stopped.webUrl, null);
    assert.equal(stopped.error, null);
    assert.equal(spawnCalls[0].child.killed, true);
    const stopGet = await fetch(`${handle.baseUrl}/api/magpie/stop`);
    assert.equal(stopGet.status, 405);
  } finally {
    await handle?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('settings, branch, staging, PR, Magpie CLI and CCS endpoints work end to end', { timeout: 30000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ext-it-'));
  const repoDir = path.join(tempRoot, 'repo');
  const configDir = path.join(tempRoot, 'home');
  const ccsHome = path.join(tempRoot, '.cc-switch');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'x\n');
  fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'ProjectSearchNeedle\nsecond line\n');
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: 'integration-demo',
      packageManager: 'npm@10.0.0',
      scripts: { hello: 'echo SCRIPT_OK', 'bad name': 'echo bad' },
    }),
  );
  fs.mkdirSync(ccsHome, { recursive: true });
  {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(ccsHome, 'cc-switch.db'));
    try {
      db.exec(
        'CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT, name TEXT, settings_config TEXT, category TEXT, sort_index INTEGER, created_at INTEGER)',
      );
      db.prepare(
        'INSERT INTO providers (id, app_type, name, settings_config, category, sort_index, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'ccs-it-1',
        'claude',
        'CCS IT Provider',
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: 'https://relay.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-integration-secret' },
        }),
        'custom',
        0,
        0,
      );
    } finally {
      db.close();
    }
  }
  fs.writeFileSync(path.join(ccsHome, 'settings.json'), '{}');
  const xdgConfigHome = path.join(tempRoot, 'xdg');
  fs.mkdirSync(path.join(xdgConfigHome, 'magpie'), { recursive: true });
  fs.writeFileSync(
    path.join(xdgConfigHome, 'magpie', 'providers.json'),
    JSON.stringify({
      providers: [
        {
          id: 'it-existing',
          name: 'IT Existing',
          anthropic: 'https://it.example.com',
          key: 'sk-it-existing-secret',
          models: ['claude-it'],
        },
      ],
    }),
  );
  fs.writeFileSync(path.join(xdgConfigHome, 'magpie', 'profiles.json'), JSON.stringify({ work: {}, home: {} }));

  const gitRun = async (command, args) => {
    assert.equal(command, 'git');
    if (args[0] === 'rev-parse' && args[2] === 'stash@{0}') return { stdout: 'a'.repeat(40) + '\n', stderr: '' };
    if (args[0] === 'status') return { stdout: ' M app.js\0', stderr: '' };
    if (args[0] === 'remote' && args[1] === 'get-url') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (args[0] === 'branch' && args[1] === '--show-current') return { stdout: 'main\n', stderr: '' };
    if (args[0] === 'for-each-ref') {
      return {
        stdout: 'refs/heads/main\u0000main\u0000origin/main\u0000\u0000abc1234\u00002026-01-01\n',
        stderr: '',
      };
    }
    if (args[0] === 'check-ref-format') return { stdout: '', stderr: '' };
    if (['switch', 'add', 'restore', 'push'].includes(args[0])) return { stdout: 'ok\n', stderr: '' };
    if (args[0] === 'commit') {
      return { stdout: args.includes('--amend') ? '[main dead1234] amended commit\n' : '[main abc1234] test commit\n', stderr: '' };
    }
    if (args[0] === 'log') {
      return {
        stdout: [
          '1111111111111111111111111111111111111111',
          'abc1234',
          'Alice',
          '2026-01-02T03:04:05Z',
          'HEAD -> main',
          'test commit',
        ].join('\x00') + '\x1e',
        stderr: '',
      };
    }
    if (args[0] === 'show' && args.includes('-s')) {
      return {
        stdout: [
          '1111111111111111111111111111111111111111',
          'abc1234',
          'Alice',
          'alice@example.com',
          '2026-01-02T03:04:05Z',
          'Alice',
          'alice@example.com',
          '2026-01-02T03:04:05Z',
          'HEAD -> main',
          'test commit',
          'commit body\n',
        ].join('\x00'),
        stderr: '',
      };
    }
    if (args[0] === 'show' && args.includes('--numstat')) return { stdout: '1\t0\tapp.js\n', stderr: '' };
    if (args[0] === 'show') return { stdout: 'diff --git a/app.js b/app.js\n+new\n', stderr: '' };
    if (args[0] === 'stash' && args[1] === 'list') {
      return {
        stdout: ['stash@{0}', 'a'.repeat(40), '2026-01-02T00:00:00Z', 'On main: wip'].join('\x00') + '\x1e',
        stderr: '',
      };
    }
    if (args[0] === 'stash' && ['push', 'pop', 'apply', 'drop'].includes(args[1])) {
      return { stdout: 'stash ok\n', stderr: '' };
    }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const githubRun = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') {
      return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'branch') return { stdout: 'feature/x\n', stderr: '' };
    if (command === 'gh' && args[0] === 'auth' && args[1] === 'status') {
      return { stdout: 'ok', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 7,
          title: 'Fix tests',
          body: 'PR body',
          url: 'https://github.com/octocat/hello/pull/7',
          state: 'OPEN',
          author: { login: 'alice' },
          baseRefName: 'main',
          headRefName: 'fix',
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          files: [{ path: 'app.js', additions: 1, deletions: 0 }],
          commits: [
            {
              oid: 'abc1234',
              messageHeadline: 'Commit title',
              authors: [{ login: 'alice' }],
              authoredDate: '2026-01-01T00:00:00Z',
            },
          ],
          comments: [],
          reviews: [],
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') {
      return { stdout: 'diff --git a/app.js b/app.js\n+new\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'create') {
      return { stdout: 'https://github.com/octocat/hello/pull/12\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'review') {
      return { stdout: 'Reviewed\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
      return { stdout: 'Merged pull request #7\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'checkout') {
      return { stdout: 'Switched to branch fix\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'pr' && ['ready', 'edit', 'close', 'reopen'].includes(args[1])) {
      return { stdout: 'pr updated\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && String(args[1] || '').startsWith('repos/octocat/hello/labels?')) {
      return { stdout: JSON.stringify([{ name: 'bug' }, { name: 'ui' }, { name: 'help wanted' }]), stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
      const joined = args.join(' ');
      if (joined.includes('resolveReviewThread')) {
        return {
          stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } } }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'rerun') {
      return { stdout: 'rerun requested\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'PUT') {
      return { stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'POST') {
      return {
        stdout: JSON.stringify({ id: 55, html_url: 'https://github.com/octocat/hello/pull/7#discussion_r55' }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'create') {
      return { stdout: 'https://github.com/octocat/hello/issues/21\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'issue' && ['comment', 'close', 'reopen', 'edit'].includes(args[1])) {
      return { stdout: 'issue updated\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api' && String(args[1] || '').startsWith('notifications?')) {
      return {
        stdout: JSON.stringify([
          {
            id: 'n1',
            unread: true,
            reason: 'mention',
            updated_at: '2026-01-01T00:00:00Z',
            subject: { title: 'Mention', type: 'Issue', url: 'https://api.github.com/repos/octocat/hello/issues/9' },
            repository: { full_name: 'octocat/hello' },
          },
        ]),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'issue' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 5,
          title: 'Issue title',
          state: 'OPEN',
          author: { login: 'alice' },
          labels: [{ name: 'bug' }],
          assignees: [{ login: 'alice', name: 'Alice' }],
          body: 'Issue body',
          url: 'https://github.com/octocat/hello/issues/5',
          comments: [{ author: { login: 'bob' }, body: 'Comment' }],
        }),
        stderr: '',
      };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
      return { stdout: 'test\tRun tests\tFAILED\n', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'run' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          databaseId: 5001,
          workflowName: 'CI',
          displayTitle: 'Build',
          status: 'completed',
          conclusion: 'failure',
          headBranch: 'main',
          url: 'https://github.com/octocat/hello/actions/runs/5001',
          jobs: [{ databaseId: 1, name: 'test', status: 'completed', conclusion: 'failure', steps: [] }],
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const magpieCalls = [];
  const magpieCliRun = async (command, args, options) => {
    magpieCalls.push({ command, args, options });
    if (args[0] === 'quota') {
      return {
        stdout: JSON.stringify([{ provider: 'p', name: 'P', kind: 'subscription', windows: [], error: null }]),
        stderr: '',
      };
    }
    if (args[0] === 'usage') return { stdout: 'no calls last 7 days\n', stderr: '' };
    if (args[0] === 'plugin' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          loaded: [{ spec: '@magpie-community/foo@latest', provides: ['foo'] }],
          plugins: [{ spec: '@magpie-community/foo@latest', addedAt: '2026-01-01T00:00:00Z' }],
          providers: [{ id: 'foo', name: 'Foo', spec: '@magpie-community/foo@latest', methods: [{ label: 'Login' }] }],
        }),
        stderr: '',
      };
    }
    if (args[0] === 'plugin' && args[1] === 'dump') {
      return {
        stdout: JSON.stringify({ plugins: [{ id: 'budget', enabled: true, state: 'active', source: 'default' }], file: 'plugins.yml', preset: 'all' }),
        stderr: '',
      };
    }
    if (args[0] === 'plugins') return { stdout: '@magpie-community/foo@latest  on\n', stderr: '' };
    if (args[0] === 'plugin') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'provider' && args[1] === 'show') {
      return { stdout: `magpie: no provider "${args[2] || ''}"\n`, stderr: '' };
    }
    if (args[0] === 'provider' && args[1] === 'add') return { stdout: '✓ added\n', stderr: '' };
    if (args[0] === 'provider' && ['set', 'rm', 'key'].includes(args[1])) return { stdout: '✓ ok\n', stderr: '' };
    if (args[0] === 'provider' && args[1] === 'test') return { stdout: '✓ chat ok\n', stderr: '' };
    if (['save', 'use', 'rm'].includes(args[0])) return { stdout: `✓ ${args[0]} ${args[1]}\n`, stderr: '' };
    return { stdout: 'switched\n', stderr: '' };
  };
  const magpieBin = path.join(tempRoot, process.platform === 'win32' ? 'magpie.exe' : 'magpie');
  fs.writeFileSync(magpieBin, '');
  if (process.platform !== 'win32') fs.chmodSync(magpieBin, 0o755);
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      env: { ...process.env, AGENTSPLIT_CCS_HOME: ccsHome, XDG_CONFIG_HOME: xdgConfigHome, AGENTSPLIT_MAGPIE: magpieBin },
      gitRun,
      githubRun,
      magpieCliRun,
      revealSpawn: () => ({ on() {}, unref() {} }),
      portsRun: async () => ({ stdout: '', stderr: '' }),
      ccsProbePort: async () => false,
    });
    const headers = { 'Content-Type': 'application/json' };
    const settingsGet = await (await fetch(`${handle.baseUrl}/api/settings`)).json();
    assert.equal(settingsGet.settings.terminalFontSize, 13);
    const settingsPut = await fetch(`${handle.baseUrl}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        terminalFontSize: 17,
        magpieAutoStart: false,
        shortcuts: { commandPalette: 'Ctrl+Alt+P' },
      }),
    });
    assert.equal(settingsPut.status, 200);
    const settingsBody = await settingsPut.json();
    assert.equal(settingsBody.settings.terminalFontSize, 17);
    assert.equal(settingsBody.settings.magpieAutoStart, false);
    assert.equal(settingsBody.settings.shortcuts.commandPalette, 'Ctrl+Alt+P');
    assert.equal(settingsBody.settings.shortcuts.projectSearch, 'Ctrl+Shift+S');
    assert.ok(fs.existsSync(path.join(configDir, 'settings.json')));

    const branches = await fetch(`${handle.baseUrl}/api/git/branches?path=${encodeURIComponent(repoDir)}`).then((r) => r.json());
    assert.equal(branches.current, 'main');
    assert.equal(branches.local[0].name, 'main');
    const createBranchRes = await fetch(`${handle.baseUrl}/api/git/branch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, name: 'feature/x' }),
    });
    assert.equal(createBranchRes.status, 200);
    const switchRes = await fetch(`${handle.baseUrl}/api/git/switch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, name: 'main' }),
    });
    assert.equal(switchRes.status, 200);
    const stageRes = await fetch(`${handle.baseUrl}/api/git/stage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, file: 'app.js' }),
    });
    assert.equal(stageRes.status, 200);
    const stageBody = await stageRes.json();
    assert.equal(stageBody.ok, true);
    assert.equal(stageBody.changes.changes[0].path, 'app.js');
    for (const endpoint of ['unstage', 'discard']) {
      const res = await fetch(`${handle.baseUrl}/api/git/${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: repoDir, file: 'app.js' }),
      });
      assert.equal(res.status, 200, endpoint);
    }
    const stageAllRes = await fetch(`${handle.baseUrl}/api/git/stage-all`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir }),
    });
    assert.equal(stageAllRes.status, 200);
    assert.equal((await stageAllRes.json()).changes.isGit, true);
    const commitRes = await fetch(`${handle.baseUrl}/api/git/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, message: 'test commit' }),
    });
    assert.equal(commitRes.status, 200);
    const commitBody = await commitRes.json();
    assert.equal(commitBody.hash, 'abc1234');
    assert.equal(commitBody.ok, true);
    const pushRes = await fetch(`${handle.baseUrl}/api/git/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir }),
    });
    assert.equal(pushRes.status, 200);
    assert.equal((await pushRes.json()).ok, true);
    const amendRes = await fetch(`${handle.baseUrl}/api/git/amend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, message: 'amend message' }),
    });
    assert.equal(amendRes.status, 200);
    assert.equal((await amendRes.json()).hash, 'dead1234');
    const commitsRes = await fetch(`${handle.baseUrl}/api/git/commits?path=${encodeURIComponent(repoDir)}&file=app.js`);
    assert.equal(commitsRes.status, 200);
    const commitsBody = await commitsRes.json();
    assert.equal(commitsBody.commits[0].shortHash, 'abc1234');
    const commitDetailRes = await fetch(
      `${handle.baseUrl}/api/git/commit?path=${encodeURIComponent(repoDir)}&hash=abc1234`,
    );
    assert.equal(commitDetailRes.status, 200);
    const commitDetail = await commitDetailRes.json();
    assert.equal(commitDetail.commit.subject, 'test commit');
    assert.equal(commitDetail.files[0].path, 'app.js');
    assert.match(commitDetail.diff, /\+new/);
    const stashPushRes = await fetch(`${handle.baseUrl}/api/git/stash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, action: 'push', message: 'wip' }),
    });
    assert.equal(stashPushRes.status, 200);
    assert.equal((await stashPushRes.json()).stashes[0].index, 0);
    const stashesRes = await fetch(`${handle.baseUrl}/api/git/stashes?path=${encodeURIComponent(repoDir)}`);
    assert.equal(stashesRes.status, 200);
    assert.equal((await stashesRes.json()).stashes.length, 1);
    const stashPopRes = await fetch(`${handle.baseUrl}/api/git/stash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, action: 'apply', index: 0, expectedHash: 'a'.repeat(40) }),
    });
    assert.equal(stashPopRes.status, 200);
    assert.equal((await stashPopRes.json()).action, 'apply');

    const prRes = await fetch(`${handle.baseUrl}/api/github/pr?path=${encodeURIComponent(repoDir)}&number=7`);
    assert.equal(prRes.status, 200);
    const prBody = await prRes.json();
    assert.equal(prBody.pr.title, 'Fix tests');
    assert.equal(prBody.pr.commits[0].shortSha, 'abc1234');
    assert.match(prBody.diff, /\+new/);
    const createPrRes = await fetch(`${handle.baseUrl}/api/github/pr/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, title: 'Feature', body: 'Body', base: 'main' }),
    });
    assert.equal(createPrRes.status, 201);
    const createdPr = await createPrRes.json();
    assert.equal(createdPr.url, 'https://github.com/octocat/hello/pull/12');
    const reviewRes = await fetch(`${handle.baseUrl}/api/github/pr/review`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7, action: 'comment', body: 'looks good' }),
    });
    assert.equal(reviewRes.status, 200);
    const mergeRes = await fetch(`${handle.baseUrl}/api/github/pr/merge`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7, method: 'squash', deleteBranch: true }),
    });
    assert.equal(mergeRes.status, 200);
    assert.equal((await mergeRes.json()).method, 'squash');
    const checkoutRes = await fetch(`${handle.baseUrl}/api/github/pr/checkout`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7 }),
    });
    assert.equal(checkoutRes.status, 200);
    assert.equal((await checkoutRes.json()).ok, true);
    const prCommentRes = await fetch(`${handle.baseUrl}/api/github/pr/comment`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path: repoDir,
        number: 7,
        file: 'app.js',
        line: 2,
        side: 'RIGHT',
        body: 'Inline note',
        commitId: 'abcdef123456',
      }),
    });
    assert.equal(prCommentRes.status, 201);
    assert.equal((await prCommentRes.json()).id, 55);
    const multilineCommentRes = await fetch(`${handle.baseUrl}/api/github/pr/comment`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path: repoDir,
        number: 7,
        file: 'app.js',
        line: 4,
        side: 'RIGHT',
        startLine: 2,
        startSide: 'RIGHT',
        body: 'Range note',
        commitId: 'abcdef123456',
      }),
    });
    assert.equal(multilineCommentRes.status, 201);
    const multilineComment = await multilineCommentRes.json();
    assert.equal(multilineComment.startLine, 2);
    const replyRes = await fetch(`${handle.baseUrl}/api/github/pr/comment/reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7, commentId: 10, body: 'Reply note' }),
    });
    assert.equal(replyRes.status, 201);
    assert.equal((await replyRes.json()).ok, true);
    const threadResolveRes = await fetch(`${handle.baseUrl}/api/github/pr/thread/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, threadId: 'PRRT_1', resolved: true }),
    });
    assert.equal(threadResolveRes.status, 200);
    assert.equal((await threadResolveRes.json()).resolved, true);
    const batchReviewRes = await fetch(`${handle.baseUrl}/api/github/pr/review`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path: repoDir,
        number: 7,
        action: 'request-changes',
        body: 'Please fix',
        comments: [{ path: 'app.js', line: 2, side: 'RIGHT', body: 'nit' }],
      }),
    });
    assert.equal(batchReviewRes.status, 200);
    assert.equal((await batchReviewRes.json()).commentCount, 1);
    const createIssueRes = await fetch(`${handle.baseUrl}/api/github/issue/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, title: 'New issue', body: 'Issue body' }),
    });
    assert.equal(createIssueRes.status, 201);
    const createdIssue = await createIssueRes.json();
    assert.equal(createdIssue.number, 21);
    assert.equal(createdIssue.url, 'https://github.com/octocat/hello/issues/21');
    const issueCommentRes = await fetch(`${handle.baseUrl}/api/github/issue/comment`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 5, body: 'Thanks' }),
    });
    assert.equal(issueCommentRes.status, 200);
    const issueStateRes = await fetch(`${handle.baseUrl}/api/github/issue/state`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 5, state: 'close', comment: 'fixed' }),
    });
    assert.equal(issueStateRes.status, 200);
    assert.equal((await issueStateRes.json()).state, 'closed');
    const issueEditRes = await fetch(`${handle.baseUrl}/api/github/issue/edit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path: repoDir,
        number: 5,
        title: 'Updated issue title',
        addLabels: ['ui'],
        addAssignees: ['alice'],
      }),
    });
    assert.equal(issueEditRes.status, 200);
    const issueEdited = await issueEditRes.json();
    assert.equal(issueEdited.ok, true);
    assert.equal(issueEdited.operations.title, 'Updated issue title');
    assert.deepEqual(issueEdited.operations.addLabels, ['ui']);
    assert.deepEqual(issueEdited.operations.addAssignees, ['alice']);
    const treeRes = await fetch(`${handle.baseUrl}/api/project/tree?path=${encodeURIComponent(repoDir)}`);
    assert.equal(treeRes.status, 200);
    const treeBody = await treeRes.json();
    assert.ok(treeBody.entries.some((entry) => entry.name === 'notes.txt' && entry.type === 'file'));
    assert.equal(treeBody.entries.some((entry) => entry.name === '.git'), false);
    const searchRes = await fetch(
      `${handle.baseUrl}/api/project/search?path=${encodeURIComponent(repoDir)}&q=ProjectSearchNeedle`,
    );
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.equal(searchBody.results[0].path, 'notes.txt');
    assert.equal(searchBody.results[0].line, 1);
    const filteredSearchRes = await fetch(
      `${handle.baseUrl}/api/project/search?path=${encodeURIComponent(repoDir)}&q=ProjectSearchNeedle&case=1&type=txt&include=*.txt`,
    );
    assert.equal(filteredSearchRes.status, 200);
    const filteredSearch = await filteredSearchRes.json();
    assert.ok(filteredSearch.results.some((item) => item.path === 'notes.txt' && item.line === 1));
    const revealRes = await fetch(`${handle.baseUrl}/api/files/reveal`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: path.join(repoDir, 'notes.txt'), mode: 'reveal' }),
    });
    assert.equal(revealRes.status, 200);
    assert.equal((await revealRes.json()).ok, true);
    const previewRes = await fetch(
      `${handle.baseUrl}/api/project/file?path=${encodeURIComponent(repoDir)}&file=app.js`,
    );
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.file, 'app.js');
    assert.equal(preview.content, 'x\n');
    assert.equal(preview.binary, false);
    assert.equal(typeof preview.hash, 'string');
    const saveRes = await fetch(`${handle.baseUrl}/api/project/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        path: repoDir,
        file: 'app.js',
        content: 'saved\n',
        expectedHash: preview.hash,
      }),
    });
    assert.equal(saveRes.status, 200);
    await saveRes.json();
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), 'saved\n');
    const staleSaveRes = await fetch(`${handle.baseUrl}/api/project/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        path: repoDir,
        file: 'app.js',
        content: 'stale\n',
        expectedHash: preview.hash,
      }),
    });
    assert.equal(staleSaveRes.status, 409);
    assert.equal((await staleSaveRes.json()).code, 'FILE_CHANGED');
    const portsRes = await fetch(
      `${handle.baseUrl}/api/project/ports?path=${encodeURIComponent(repoDir)}&paneId=p1&refresh=1`,
    );
    assert.equal(portsRes.status, 404);
    const projectPortsRes = await fetch(`${handle.baseUrl}/api/project/ports?path=${encodeURIComponent(repoDir)}`);
    assert.equal(projectPortsRes.status, 200);
    assert.equal((await projectPortsRes.json()).available, true);
    const scriptsRes = await fetch(`${handle.baseUrl}/api/project/scripts?path=${encodeURIComponent(repoDir)}`);
    assert.equal(scriptsRes.status, 200);
    const scriptsBody = await scriptsRes.json();
    assert.equal(scriptsBody.packageManager, 'npm');
    assert.equal(scriptsBody.scripts[0].name, 'hello');
    assert.equal(scriptsBody.skipped, 1);
    const runScriptRes = await fetch(`${handle.baseUrl}/api/project/run-script`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, name: 'hello' }),
    });
    assert.equal(runScriptRes.status, 201);
    const runScriptBody = await runScriptRes.json();
    assert.equal(runScriptBody.pane.title, '脚本: hello');
    assert.equal(runScriptBody.pane.command, 'npm run hello');
    const deletePaneRes = await fetch(`${handle.baseUrl}/api/panes/${runScriptBody.pane.id}`, { method: 'DELETE' });
    assert.equal(deletePaneRes.status, 200);
    const badTreeRes = await fetch(
      `${handle.baseUrl}/api/project/tree?path=${encodeURIComponent(repoDir)}&dir=${encodeURIComponent('../')}`,
    );
    assert.equal(badTreeRes.status, 400);
    const notificationsRes = await fetch(`${handle.baseUrl}/api/github/notifications?refresh=1`);
    assert.equal(notificationsRes.status, 200);
    const notificationsBody = await notificationsRes.json();
    assert.equal(notificationsBody.authenticated, true);
    assert.equal(notificationsBody.unreadCount, 1);
    assert.equal(notificationsBody.notifications[0].url, 'https://github.com/octocat/hello/issues/9');
    const notificationsMethod = await fetch(`${handle.baseUrl}/api/github/notifications`, { method: 'POST', headers });
    assert.equal(notificationsMethod.status, 405);
    const markReadRes = await fetch(`${handle.baseUrl}/api/github/notifications/read`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(markReadRes.status, 200);
    assert.equal((await markReadRes.json()).all, true);
    const issueRes = await fetch(`${handle.baseUrl}/api/github/issue?path=${encodeURIComponent(repoDir)}&number=5`);
    assert.equal(issueRes.status, 200);
    const issueBody = await issueRes.json();
    assert.equal(issueBody.issue.title, 'Issue title');
    assert.deepEqual(issueBody.issue.assignees, ['alice']);
    assert.ok(issueBody.repoLabels.includes('ui'));
    assert.equal(issueBody.issue.comments[0].author, 'bob');
    const runRes = await fetch(`${handle.baseUrl}/api/github/run?path=${encodeURIComponent(repoDir)}&id=5001`);
    assert.equal(runRes.status, 200);
    const runBody = await runRes.json();
    assert.equal(runBody.run.conclusion, 'failure');
    assert.match(runBody.failedLog, /FAILED/);
    const runMethod = await fetch(`${handle.baseUrl}/api/github/run`, { method: 'POST', headers });
    assert.equal(runMethod.status, 405);
    const rerunRes = await fetch(`${handle.baseUrl}/api/github/run/rerun`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, id: '5001', failedOnly: true }),
    });
    assert.equal(rerunRes.status, 200);
    assert.equal((await rerunRes.json()).failedOnly, true);
    const draftRes = await fetch(`${handle.baseUrl}/api/github/pr/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7, draft: true }),
    });
    assert.equal(draftRes.status, 200);
    assert.equal((await draftRes.json()).draft, true);
    const editPrRes = await fetch(`${handle.baseUrl}/api/github/pr/edit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7, addLabels: ['bug'], addReviewers: ['alice'] }),
    });
    assert.equal(editPrRes.status, 200);
    assert.equal((await editPrRes.json()).ok, true);
    const prStateRes = await fetch(`${handle.baseUrl}/api/github/pr/state`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir, number: 7, state: 'close' }),
    });
    assert.equal(prStateRes.status, 200);
    const prStateBody = await prStateRes.json();
    assert.equal(prStateBody.ok, true);
    assert.equal(prStateBody.state, 'closed');

    const quotaRes = await fetch(`${handle.baseUrl}/api/magpie/quota`);
    assert.equal(quotaRes.status, 200);
    const quota = await quotaRes.json();
    assert.equal(quota.entries[0].name, 'P');
    const usageRes = await fetch(`${handle.baseUrl}/api/magpie/usage?range=7d`);
    assert.equal(usageRes.status, 200);
    assert.equal((await usageRes.json()).text, 'no calls last 7 days');
    const selectRes = await fetch(`${handle.baseUrl}/api/magpie/select-model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agent: 'claude', model: 'deepseek/deepseek-chat' }),
    });
    assert.equal(selectRes.status, 200);
    assert.equal((await selectRes.json()).ok, true);

    const pluginsRes = await fetch(`${handle.baseUrl}/api/magpie/plugins`);
    assert.equal(pluginsRes.status, 200);
    const pluginsBody = await pluginsRes.json();
    assert.equal(pluginsBody.installed[0].spec, '@magpie-community/foo@latest');
    assert.equal(pluginsBody.installed[0].enabled, true);
    assert.equal(pluginsBody.builtins[0].id, 'budget');
    const pluginOffRes = await fetch(`${handle.baseUrl}/api/magpie/plugin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'off', spec: '@magpie-community/foo@latest' }),
    });
    assert.equal(pluginOffRes.status, 200);
    assert.equal((await pluginOffRes.json()).action, 'off');
    const pluginUpdateRes = await fetch(`${handle.baseUrl}/api/magpie/plugin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'update' }),
    });
    assert.equal(pluginUpdateRes.status, 200);
    const badPluginRes = await fetch(`${handle.baseUrl}/api/magpie/plugin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'bogus', spec: 'foo' }),
    });
    assert.equal(badPluginRes.status, 400);

    const ccsStatusRes = await fetch(`${handle.baseUrl}/api/ccs/status?path=${encodeURIComponent(repoDir)}`);
    assert.equal(ccsStatusRes.status, 200);
    const ccsStatus = await ccsStatusRes.json();
    assert.equal(ccsStatus.found, true);
    assert.equal(ccsStatus.hasDatabase, true);
    assert.equal(ccsStatus.proxyListening, false);
    const backupRes = await fetch(`${handle.baseUrl}/api/ccs/backup`, { method: 'POST', headers, body: '{}' });
    assert.equal(backupRes.status, 201);
    const backup = await backupRes.json();
    assert.equal(backup.ok, true);
    assert.ok(fs.existsSync(path.join(backup.target, 'cc-switch.db')));

    const ccsProvidersRes = await fetch(`${handle.baseUrl}/api/ccs/providers`);
    assert.equal(ccsProvidersRes.status, 200);
    const ccsProviders = await ccsProvidersRes.json();
    assert.equal(ccsProviders.found, true);
    assert.equal(ccsProviders.importableCount, 1);
    assert.equal(ccsProviders.providers[0].id, 'ccs-it-1');
    assert.equal(ccsProviders.providers[0].protocol, 'anthropic');
    assert.equal(JSON.stringify(ccsProviders).includes('sk-integration-secret'), false);
    const ccsImportRes = await fetch(`${handle.baseUrl}/api/ccs/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ids: ['ccs-it-1'] }),
    });
    assert.equal(ccsImportRes.status, 200);
    const ccsImport = await ccsImportRes.json();
    assert.equal(ccsImport.ok, true);
    assert.equal(ccsImport.imported.length, 1);
    assert.equal(JSON.stringify(ccsImport).includes('sk-integration-secret'), false);
    const importCall = magpieCalls.find((call) => call.args?.[0] === 'provider' && call.args?.[1] === 'add');
    assert.ok(importCall);
    assert.ok(importCall.args.includes('anthropic=https://relay.example.com'));
    assert.ok(importCall.args.includes('key=__agentsplit_pending__'));
    assert.equal(importCall.args.includes('key=sk-integration-secret'), false);
    const keyCall = magpieCalls.find((call) => call.args?.[0] === 'provider' && call.args?.[1] === 'key');
    assert.ok(keyCall);
    assert.equal(keyCall.options?.input, 'sk-integration-secret\n');
    const ccsImportBad = await fetch(`${handle.baseUrl}/api/ccs/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ids: [] }),
    });
    assert.equal(ccsImportBad.status, 400);
    assert.ok(ccsImport.batchId);
    const rollbackRes = await fetch(`${handle.baseUrl}/api/ccs/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ batchId: ccsImport.batchId }),
    });
    assert.equal(rollbackRes.status, 200);
    const rollback = await rollbackRes.json();
    assert.equal(rollback.ok, true);
    assert.equal(rollback.counts.removed, 1);
    const rollbackAgain = await fetch(`${handle.baseUrl}/api/ccs/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ batchId: ccsImport.batchId }),
    });
    assert.equal(rollbackAgain.status, 409);

    const providersRes = await fetch(`${handle.baseUrl}/api/magpie/providers`);
    assert.equal(providersRes.status, 200);
    const providersBody = await providersRes.json();
    assert.equal(providersBody.providers.length, 1);
    assert.equal(providersBody.providers[0].id, 'it-existing');
    assert.equal(providersBody.providers[0].hasKey, true);
    assert.equal(JSON.stringify(providersBody).includes('sk-it-existing-secret'), false);
    const testProviderRes = await fetch(`${handle.baseUrl}/api/magpie/provider`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'test', id: 'it-existing' }),
    });
    assert.equal(testProviderRes.status, 200);
    assert.equal((await testProviderRes.json()).ok, true);
    const addProviderRes = await fetch(`${handle.baseUrl}/api/magpie/provider`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'add',
        name: 'IT New',
        protocol: 'anthropic',
        baseUrl: 'https://new.example.com',
        apiKey: 'sk-it-new-secret',
        models: 'm1',
      }),
    });
    assert.equal(addProviderRes.status, 200);
    const addedProvider = await addProviderRes.json();
    assert.equal(addedProvider.ok, true);
    assert.equal(JSON.stringify(addedProvider).includes('sk-it-new-secret'), false);
    const updateProviderRes = await fetch(`${handle.baseUrl}/api/magpie/provider`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'update',
        id: 'it-existing',
        name: 'IT Renamed',
        baseUrl: 'https://updated.example.com',
        apiKey: 'sk-it-rotated-secret',
        models: 'm2',
      }),
    });
    assert.equal(updateProviderRes.status, 200);
    const setCall = magpieCalls.find((call) => call.args?.[0] === 'provider' && call.args?.[1] === 'set');
    assert.ok(setCall);
    assert.ok(setCall.args.includes('anthropic=https://updated.example.com'));
    assert.ok(setCall.args.includes('models=m2'));
    assert.equal(setCall.args.some((arg) => arg.includes('sk-it-rotated-secret')), false);

    const profilesRes = await fetch(`${handle.baseUrl}/api/magpie/profiles?path=${encodeURIComponent(repoDir)}`);
    assert.equal(profilesRes.status, 200);
    const profilesBody = await profilesRes.json();
    assert.deepEqual(
      profilesBody.profiles.map((item) => item.name),
      ['home', 'work'],
    );
    assert.equal(profilesBody.boundProfile, null);
    const bindRes = await fetch(`${handle.baseUrl}/api/magpie/profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'bind', name: 'work', path: repoDir }),
    });
    assert.equal(bindRes.status, 200);
    const boundProfiles = await fetch(`${handle.baseUrl}/api/magpie/profiles?path=${encodeURIComponent(repoDir)}`).then((r) =>
      r.json(),
    );
    assert.equal(boundProfiles.boundProfile, 'work');
    const applyProfileRes = await fetch(`${handle.baseUrl}/api/magpie/profile/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoDir }),
    });
    assert.equal(applyProfileRes.status, 200);
    const appliedProfile = await applyProfileRes.json();
    assert.equal(appliedProfile.applied, true);
    assert.equal(appliedProfile.profile, 'work');
    assert.ok(magpieCalls.some((call) => call.args?.[0] === 'use' && call.args?.[1] === 'work'));
    const saveProfileRes = await fetch(`${handle.baseUrl}/api/magpie/profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'save', name: 'saved-profile' }),
    });
    assert.equal(saveProfileRes.status, 200);
    assert.ok(magpieCalls.some((call) => call.args?.[0] === 'save' && call.args?.[1] === 'saved-profile'));
    const unbindRes = await fetch(`${handle.baseUrl}/api/magpie/profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'unbind', path: repoDir }),
    });
    assert.equal(unbindRes.status, 200);
    const unboundProfiles = await fetch(`${handle.baseUrl}/api/magpie/profiles?path=${encodeURIComponent(repoDir)}`).then((r) =>
      r.json(),
    );
    assert.equal(unboundProfiles.boundProfile, null);
    const missingBind = await fetch(`${handle.baseUrl}/api/magpie/profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'bind', name: 'missing', path: repoDir }),
    });
    assert.equal(missingBind.status, 404);
  } finally {
    await handle?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('clipboard-read broadcasts and clipboard-reply writes OSC 52 responses to the pane', { timeout: 20000 }, async () => {
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-secret-token',
      initialPane: false,
      processScan: false,
      env: { ...process.env },
    });
    const ws = new WebSocket(
      `${handle.baseUrl.replace(/^http/, 'ws')}/ws`,
      wsProtocolsForToken('test-secret-token'),
    );
    const inbox = [];
    ws.on('message', (raw) => {
      try {
        inbox.push(JSON.parse(raw.toString()));
      } catch {
        // ignore malformed test messages
      }
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'attach', seqs: {} }));
    await wait(120);

    handle.manager.emit('clipboard-read', { paneId: 'p1', selection: 'c' });
    await wait(120);
    assert.deepEqual(
      inbox.find((message) => message.type === 'clipboard-read'),
      { type: 'clipboard-read', paneId: 'p1', selection: 'c' },
    );

    const writes = [];
    handle.manager.write = (paneId, data) => {
      writes.push({ paneId, data });
      return true;
    };
    ws.send(JSON.stringify({ type: 'clipboard-reply', paneId: 'p1', selection: 'c', text: '你好 clipboard' }));
    await wait(120);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].paneId, 'p1');
    assert.equal(writes[0].data, `\x1b]52;c;${Buffer.from('你好 clipboard', 'utf8').toString('base64')}\x1b\\`);

    ws.send(JSON.stringify({ type: 'clipboard-reply', paneId: 'p1', selection: 'c', text: '' }));
    await wait(120);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].data, '\x1b]52;c;\x1b\\');

    // A rejected write (locked or stopped pane) reports input-rejected instead of failing silently.
    handle.manager.write = () => false;
    ws.send(JSON.stringify({ type: 'clipboard-reply', paneId: 'p1', selection: 'c', text: 'blocked' }));
    await wait(120);
    const rejected = inbox.filter((message) => message.type === 'input-rejected' && message.paneId === 'p1');
    assert.ok(rejected.length >= 1);
    assert.equal(typeof rejected.at(-1).locked, 'boolean');
    ws.close();
  } finally {
    await handle?.close();
  }
});

test('restorePanes persists shell panes and restores them on server restart', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-restore-'));
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    AGENTSPLIT_HOME: path.join(dir, 'home'),
    AGENTSPLIT_PROCESS_SCAN: '0',
    AGENTSPLIT_SHELL_NO_PROFILE: '1',
  };
  let first = null;
  let second = null;
  try {
    first = await startServer({
      host: '127.0.0.1',
      port: 0,
      cwd: FIXTURE_DIR,
      initialPane: true,
      restorePanes: true,
      processScan: false,
      env,
    });
    assert.equal(first.manager.count(), 1);
    const original = first.manager.getMeta('p1');
    assert.equal(original.title, '终端 1');
    await first.close();
    first = null;
    const stateFile = path.join(env.AGENTSPLIT_HOME, 'panes.json');
    assert.equal(fs.existsSync(stateFile), true);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.panes.length, 1);
    assert.equal(saved.panes[0].id, 'p1');
    assert.equal(saved.panes[0].requestedAdapterId, 'shell');

    second = await startServer({
      host: '127.0.0.1',
      port: 0,
      cwd: FIXTURE_DIR,
      initialPane: true,
      restorePanes: true,
      processScan: false,
      env,
    });
    assert.equal(second.manager.count(), 1);
    const restored = second.manager.getMeta('p1');
    assert.ok(restored);
    assert.equal(restored.id, 'p1');
    assert.equal(restored.title, '终端 1');
    assert.equal(restored.running, true);
  } finally {
    await first?.close();
    await second?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  }
});

test('binding a non-loopback host without a token is refused', async () => {
  await assert.rejects(
    startServer({ host: '0.0.0.0', port: 0, initialPane: false, processScan: false, env: { ...process.env } }),
    /非回环地址/,
  );
});
