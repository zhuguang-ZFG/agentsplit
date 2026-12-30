import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const executable = path.resolve(process.argv[2] || 'target/release/agentsplit-native.exe');
const desktop = process.argv.includes('--desktop');
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsplit-native-smoke-'));
const env = { ...process.env, AGENTSPLIT_HOME: home };
delete env.AGENTSPLIT_TOKEN;
delete env.AGENTSPLIT_READ_TOKEN;
const child = spawn(executable, desktop ? [] : ['--port', '0'], {
  cwd: home, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
});
let diagnostics = '';
child.stdout.on('data', (data) => { diagnostics += data; });
child.stderr.on('data', (data) => { diagnostics += data; });
let spawnError;
let session;
child.on('error', (error) => { spawnError = error; });
try {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error('Native process exited: ' + diagnostics);
    try {
      session = JSON.parse(await fs.readFile(path.join(home, 'native-session.json'), 'utf8'));
      const response = await fetch(session.baseUrl + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) break;
    } catch { /* Wait for registration and listener startup. */ }
    session = null;
    await delay(100);
  }
  assert.ok(session, 'Native process did not start: ' + diagnostics);
  const get = async (route, authenticated = true) => fetch(session.baseUrl + route, {
    headers: authenticated ? { Authorization: 'Bearer ' + session.token } : {},
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal((await get('/api/state', false)).status, 401);
  const state = await get('/api/state');
  assert.equal(state.status, 200);
  assert.ok((await state.json()).serverId);
  for (const route of ['/', '/app.js', '/vendor/xterm.js', '/vendor/xterm.css']) {
    const response = await get(route);
    assert.equal(response.status, 200, route);
    assert.ok((await response.text()).length > 100, route);
  }
  const mcp = path.join(path.dirname(executable), ...(desktop ? ['bin'] : []), 'agentsplit-mcp-native' + (process.platform === 'win32' ? '.exe' : ''));
  const mcpEnv = { ...env, AGENTSPLIT_MCP_PROFILE: 'full' };
  delete mcpEnv.AGENTSPLIT_URL;
  delete mcpEnv.AGENTSPLIT_BASE_URL;
  const result = await promisify(execFile)(mcp, ['call', 'list_tasks', '{}'], { cwd: home, env: mcpEnv, windowsHide: true, timeout: 10_000 });
  assert.deepEqual(JSON.parse(result.stdout).tasks, []);
  if (desktop) {
    const response = await fetch(session.baseUrl + '/api/desktop/getInfo', {
      method: 'POST', headers: { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    const info = await response.json();
    assert.equal(info.runtime, 'rust');
    assert.equal(info.isPackaged, true);
    const stop = await fetch(session.baseUrl + '/api/desktop/stopDaemon', {
      method: 'POST', headers: { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(10_000),
    });
    assert.equal(stop.status, 200);
    const deadline = Date.now() + 10_000;
    while (child.exitCode === null && Date.now() < deadline) await delay(100);
    assert.equal(child.exitCode, 0, 'Desktop did not exit cleanly');
    await assert.rejects(fs.access(path.join(home, 'native-session.json')), { code: 'ENOENT' });
  }
  console.log(JSON.stringify({ executable, mode: desktop ? 'desktop' : 'server', startup: 'passed', authenticatedApi: 'passed', bundledAssets: 'passed', packagedMcp: 'passed', ...(desktop ? { gracefulExit: 'passed' } : {}), visualAcceptance: 'not-tested' }));
} finally {
  if (child.pid && child.exitCode === null && !spawnError) {
    if (session) {
      try {
        const response = await fetch(session.baseUrl + '/api/state', { headers: { Authorization: 'Bearer ' + session.token }, signal: AbortSignal.timeout(1000) });
        const state = await response.json();
        for (const pane of state.panes || []) {
          await fetch(session.baseUrl + '/api/panes/' + encodeURIComponent(pane.id), { method: 'DELETE', headers: { Authorization: 'Bearer ' + session.token }, signal: AbortSignal.timeout(1000) });
        }
      } catch { /* The process may already have stopped. */ }
    }
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  await fs.rm(home, { recursive: true, force: true });
}
