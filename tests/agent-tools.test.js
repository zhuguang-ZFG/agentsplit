import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { readWebSession, resolveAgentServer, writeWebSession } from '../src/agent-discovery.js';
import { attentionEvent } from '../public/src/attention-event.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = path.join(ROOT, 'bin', 'agentsplit-mcp.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 100 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) throw new Error('condition timed out');
    await sleep(intervalMs);
  }
}

async function api(baseUrl, token, pathname, { method = 'GET', body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data };
}

function childEnv(configDir, extra = {}) {
  const env = { ...process.env, AGENTSPLIT_HOME: configDir, ...extra };
  delete env.AGENTSPLIT_URL;
  delete env.AGENTSPLIT_BASE_URL;
  delete env.AGENTSPLIT_TOKEN;
  return env;
}

function startMcpClient(env) {
  const child = spawn(process.execPath, [MCP_BIN], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message);
      }
    }
  });
  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}: ${stderr.join('')}`));
      }, 20000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  function notify(method, params) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }
  async function close() {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return { request, notify, close, child, stderr };
}


function runCliProcess(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timeout: ${args.join(' ')}`));
    }, 20000);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function callMcp(client, name, args = {}) {
  const response = await client.request('tools/call', { name, arguments: args });
  assert.ok(response.result, `tools/call ${name} failed: ${JSON.stringify(response.error)}`);
  assert.equal(response.result.resultType, 'complete');
  const text = response.result.content?.[0]?.text || '';
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  return { isError: response.result.isError === true, payload };
}

test('attentionEvent classifies blocked, error and exited panes', () => {
  assert.equal(attentionEvent({ id: 'p1', running: true, status: 'idle', exitCode: 0 }), null);
  const blocked = attentionEvent({
    id: 'p2', running: true, status: 'blocked', statusSource: 'manifest', statusRule: 'approval_prompt',
    statusMessage: 'approval needed', stateChangedAt: 10, agent: { name: 'Claude' }, projectPath: '/repo',
  });
  assert.equal(blocked.kind, 'permission');
  assert.equal(blocked.paneId, 'p2');
  const exited = attentionEvent({ id: 'p3', running: false, exitCode: 3, title: 'Shell', cwd: '/repo' });
  assert.equal(exited.kind, 'error');
  assert.match(exited.detail, /退出码 3/);
  assert.equal(attentionEvent({ id: 'p4', running: false, exitCode: 0 }), null);
  const failedShell = attentionEvent({
    id: 'p5', running: true, status: 'idle', agent: null, cwd: '/repo',
    commandFailure: { exitCode: 2, endedAt: 42 },
  });
  assert.equal(failedShell.kind, 'error');
  assert.equal(failedShell.since, 42);
});

test('pane screen/input endpoints, MCP stdio tools and CLI share the running server', { timeout: 90000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-agent-tools-'));
  const configDir = path.join(root, 'config');
  const token = 'test-token-agent-tools';
  let handle = null;
  let mcp = null;
  try {
    const fakeAgent = path.join(root, 'fake-external-agent.js');
    fs.writeFileSync(fakeAgent, [
      'const args = process.argv.slice(2);',
      "const prompt = args[args.indexOf('-p') + 1] || '';",
      "if (prompt.includes('FAIL_AUTH')) { process.stderr.write('Authentication required. Please use /login command to sign in to your account\\n'); process.exit(1); }",
      "if (prompt.includes('FAIL_MODEL')) { process.stderr.write('Error: Select a model before sending a message\\n'); process.exit(1); }",
      "process.stdout.write(JSON.stringify({ argv: args, cwd: process.cwd() }) + '\\n');",
    ].join('\n'));
    const externalEnv = { AGENTSPLIT_WORKBUDDY_CLI: fakeAgent, AGENTSPLIT_ZCODE_CLI: fakeAgent };
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      token,
      initialPane: false,
      processScan: false,
      configDir,
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    writeWebSession(path.join(configDir, 'web-session.json'), {
      pid: process.pid,
      baseUrl: handle.baseUrl,
      url: handle.url,
      token,
      startedAt: Date.now(),
    });

    // Discovery: session file and env override.
    const session = readWebSession(path.join(configDir, 'web-session.json'));
    assert.equal(session.baseUrl, handle.baseUrl);
    assert.equal(session.token, token);
    const resolved = await resolveAgentServer({ env: { AGENTSPLIT_HOME: configDir } });
    assert.equal(resolved.baseUrl, handle.baseUrl);
    assert.equal(resolved.source, 'web-session.json');
    assert.equal(resolved.state.version, handle.version);
    const fromEnv = await resolveAgentServer({ env: { AGENTSPLIT_HOME: configDir, AGENTSPLIT_URL: handle.baseUrl, AGENTSPLIT_TOKEN: token } });
    assert.equal(fromEnv.source, 'env');
    await assert.rejects(
      resolveAgentServer({ env: { AGENTSPLIT_HOME: path.join(root, 'empty-config'), AGENTSPLIT_URL: handle.baseUrl, AGENTSPLIT_TOKEN: 'wrong-token' } }),
      /无法连接 AgentSplit 服务/,
    );

    // Spawn a real shell pane through REST.
    const created = await api(handle.baseUrl, token, '/api/panes', {
      method: 'POST',
      body: { adapterId: 'shell', cwd: root, cols: 90, rows: 30 },
    });
    assert.equal(created.status, 201);
    const paneId = created.data.pane.id;
    await waitFor(async () => {
      const screen = await api(handle.baseUrl, token, `/api/panes/${paneId}/screen?lines=40`);
      return screen.status === 200 && screen.data.text.length > 0 ? screen : null;
    }, { timeoutMs: 15000 });

    // Screen endpoint rejects wrong method / unknown panes.
    const wrongMethod = await api(handle.baseUrl, token, `/api/panes/${paneId}/screen`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    const missingScreen = await api(handle.baseUrl, token, '/api/panes/nope/screen');
    assert.equal(missingScreen.status, 404);
    const emptyInput = await api(handle.baseUrl, token, `/api/panes/${paneId}/input`, { method: 'POST', body: { data: '' } });
    assert.equal(emptyInput.status, 400);
    const missingInput = await api(handle.baseUrl, token, '/api/panes/nope/input', { method: 'POST', body: { data: 'x' } });
    assert.equal(missingInput.status, 404);

    // Input endpoint reaches the PTY; wait for real command output on screen.
    fs.writeFileSync(path.join(root, 'out.js'), "console.log(['AGENT','OUT','42'].join('_'));\n");
    const sent = await api(handle.baseUrl, token, `/api/panes/${paneId}/input`, {
      method: 'POST',
      body: { data: 'node out.js', submit: true },
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.ok, true);
    const output = await waitFor(async () => {
      const screen = await api(handle.baseUrl, token, `/api/panes/${paneId}/screen?lines=80`);
      return screen.data.text.includes('AGENT_OUT_42') ? screen : null;
    }, { timeoutMs: 20000 });
    assert.match(output.data.text, /AGENT_OUT_42/);
    assert.equal(output.data.pane.id, paneId);

    // Input lock is enforced by the server.
    const locked = await api(handle.baseUrl, token, `/api/panes/${paneId}/input-lock`, { method: 'POST', body: { locked: true } });
    assert.equal(locked.status, 200);
    const rejected = await api(handle.baseUrl, token, `/api/panes/${paneId}/input`, { method: 'POST', body: { data: 'echo locked', submit: true } });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.code, 'INPUT_LOCKED');
    const unlocked = await api(handle.baseUrl, token, `/api/panes/${paneId}/input-lock`, { method: 'POST', body: { locked: false } });
    assert.equal(unlocked.status, 200);

    // MCP stdio server (discovery via AGENTSPLIT_HOME/web-session.json).
    mcp = startMcpClient(childEnv(configDir, externalEnv));
    const init = await mcp.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-tools-test', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'agentsplit');
    assert.ok(init.result.capabilities.tools);
    mcp.notify('notifications/initialized', {});

    const discover = await mcp.request('server/discover', {});
    assert.ok(discover.result.supportedVersions.includes('2026-07-28'));
    assert.equal(discover.result.resultType, 'complete');
    assert.equal(discover.result.cacheScope, 'private');
    const ping = await mcp.request('ping', {});
    assert.deepEqual(ping.result, {});

    const listed = await mcp.request('tools/list', {});
    assert.equal(listed.result.resultType, 'complete');
    assert.equal(typeof listed.result.ttlMs, 'number');
    assert.equal(listed.result.cacheScope, 'private');
    const names = listed.result.tools.map((tool) => tool.name);
    for (const expected of [
      'list_panes', 'read_pane', 'send_input', 'spawn_pane', 'wait_for_pane', 'list_attention', 'agent_comparison',
      'list_tasks', 'create_task', 'update_task', 'preview_dispatch', 'dispatch_tasks',
      'session_history', 'session_usage', 'worktree_risks', 'merge_preflight',
      'list_checkpoints', 'create_checkpoint', 'restore_checkpoint',
      'search_project', 'list_project_files', 'read_file', 'write_file', 'list_scripts', 'run_script', 'list_ports',
      'git_status', 'git_diff', 'git_log', 'git_branches', 'list_project_sessions', 'restart_pane', 'close_pane',
      'run_workbuddy', 'run_zcode',
    ]) {
      assert.ok(names.includes(expected), `missing MCP tool ${expected}`);
    }
    for (const tool of listed.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
    }

    const panes = await callMcp(mcp, 'list_panes', { projectPath: root });
    assert.equal(panes.isError, false);
    const listedPane = panes.payload.panes.find((pane) => pane.id === paneId);
    assert.ok(listedPane);
    assert.equal(listedPane.running, true);
    assert.equal(listedPane.cwd, root);

    const read = await callMcp(mcp, 'read_pane', { paneId, lines: 80 });
    assert.equal(read.isError, false);
    assert.match(read.payload.text, /AGENT_OUT_42/);

    const sentViaMcp = await callMcp(mcp, 'send_input', { paneId, data: 'echo MCP_INPUT_OK', submit: true });
    assert.equal(sentViaMcp.isError, false);
    assert.equal(sentViaMcp.payload.ok, true);
    await waitFor(async () => {
      const screen = await callMcp(mcp, 'read_pane', { paneId, lines: 60 });
      return screen.payload.text.includes('MCP_INPUT_OK') ? screen : null;
    }, { timeoutMs: 15000 });

    const waited = await callMcp(mcp, 'wait_for_pane', { paneId, until: 'idle', timeoutMs: 1000 });
    assert.equal(waited.isError, false);
    assert.equal(waited.payload.matched, true);

    const noAttention = await callMcp(mcp, 'list_attention', { projectPath: root });
    assert.equal(noAttention.isError, false);
    assert.ok(Array.isArray(noAttention.payload.items));

    // Project file, search, scripts, ports, git and session tools through MCP.
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'agent-tools-demo', scripts: { hello: 'node out.js' } }));
    const tree = await callMcp(mcp, 'list_project_files', { path: root });
    assert.equal(tree.isError, false);
    assert.ok(tree.payload.entries.some((entry) => entry.name === 'out.js'));

    const search = await callMcp(mcp, 'search_project', { path: root, q: 'AGENT' });
    assert.equal(search.isError, false);
    assert.ok(search.payload.results.some((item) => JSON.stringify(item).includes('out.js')));

    const fileRead = await callMcp(mcp, 'read_file', { path: root, file: 'out.js' });
    assert.equal(fileRead.isError, false);
    assert.match(fileRead.payload.content, /console\.log/);
    assert.ok(fileRead.payload.hash);

    const fileWrite = await callMcp(mcp, 'write_file', { path: root, file: 'out.js', content: "console.log('WRITTEN_BY_AGENT');\n", expectedHash: fileRead.payload.hash });
    assert.equal(fileWrite.isError, false);
    const staleWrite = await callMcp(mcp, 'write_file', { path: root, file: 'out.js', content: 'stale', expectedHash: fileRead.payload.hash });
    assert.equal(staleWrite.isError, true);
    assert.equal(staleWrite.payload.status, 409);

    const scripts = await callMcp(mcp, 'list_scripts', { path: root });
    assert.equal(scripts.isError, false);
    assert.ok(scripts.payload.scripts.some((script) => script.name === 'hello'));

    const ports = await callMcp(mcp, 'list_ports', { path: root });
    assert.equal(ports.isError, false);
    assert.ok(Array.isArray(ports.payload.ports));

    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git('init');
    git('config', 'user.email', 'agent-tools@example.com');
    git('config', 'user.name', 'Agent Tools');
    fs.writeFileSync(path.join(repo, 'hello.txt'), 'first line\n');
    git('add', 'hello.txt');
    git('commit', '-m', 'initial commit');
    fs.writeFileSync(path.join(repo, 'hello.txt'), 'first line\nsecond line\n');
    const status = await callMcp(mcp, 'git_status', { path: repo });
    assert.equal(status.isError, false);
    assert.ok(status.payload.changes.some((change) => change.path === 'hello.txt'));
    const diff = await callMcp(mcp, 'git_diff', { path: repo, file: 'hello.txt' });
    assert.equal(diff.isError, false);
    assert.match(diff.payload.diff, /second line/);
    const log = await callMcp(mcp, 'git_log', { path: repo, limit: 5 });
    assert.equal(log.isError, false);
    assert.ok(log.payload.commits.some((commit) => commit.subject === 'initial commit'));
    const branches = await callMcp(mcp, 'git_branches', { path: repo });
    assert.equal(branches.isError, false);
    assert.ok(Array.isArray(branches.payload.local));

    const sessions = await callMcp(mcp, 'list_project_sessions', { path: root, refresh: true });
    assert.equal(sessions.isError, false);
    assert.ok(Array.isArray(sessions.payload.sessions));

    const spawned = await callMcp(mcp, 'spawn_pane', { adapterId: 'shell', cwd: root });
    assert.equal(spawned.isError, false);
    const extraPaneId = spawned.payload.pane.id;
    const restarted = await callMcp(mcp, 'restart_pane', { paneId: extraPaneId });
    assert.equal(restarted.isError, false);
    assert.equal(restarted.payload.pane.id, extraPaneId);
    const closed = await callMcp(mcp, 'close_pane', { paneId: extraPaneId });
    assert.equal(closed.isError, false);

    // WorkBuddy AI / ZCode tools run through the fake CLI overrides configured for the MCP child.
    const workbuddy = await callMcp(mcp, 'run_workbuddy', { prompt: 'hello workbuddy', cwd: root });
    assert.equal(workbuddy.isError, false);
    assert.equal(workbuddy.payload.ok, true);
    assert.ok(workbuddy.payload.output.argv.includes('hello workbuddy'));
    assert.ok(workbuddy.payload.output.argv.includes('--output-format'));
    assert.equal(workbuddy.payload.output.cwd, root);

    const zcode = await callMcp(mcp, 'run_zcode', { prompt: 'hello zcode', cwd: root });
    assert.equal(zcode.isError, false);
    assert.equal(zcode.payload.ok, true);
    assert.ok(zcode.payload.output.argv.includes('hello zcode'));
    assert.ok(zcode.payload.output.argv.includes('--json'));
    assert.equal(zcode.payload.output.cwd, root);

    const workbuddyAuth = await callMcp(mcp, 'run_workbuddy', { prompt: 'FAIL_AUTH', cwd: root });
    assert.equal(workbuddyAuth.isError, false);
    assert.equal(workbuddyAuth.payload.ok, false);
    assert.match(workbuddyAuth.payload.hint, /登录/);
    const zcodeModel = await callMcp(mcp, 'run_zcode', { prompt: 'FAIL_MODEL', cwd: root });
    assert.equal(zcodeModel.isError, false);
    assert.equal(zcodeModel.payload.ok, false);
    assert.match(zcodeModel.payload.hint, /模型/);

    // Task board tools through MCP.
    const createdTask = await callMcp(mcp, 'create_task', { title: 'Agent MCP task', projectPath: root, priority: 'high' });
    assert.equal(createdTask.isError, false);
    const taskId = createdTask.payload.task.id;
    let revision = createdTask.payload.revision;

    const tasks = await callMcp(mcp, 'list_tasks', { projectPath: root });
    assert.ok(tasks.payload.tasks.some((task) => task.id === taskId));
    assert.equal(tasks.payload.tasks.find((task) => task.id === taskId).activity, undefined);

    const updatedTask = await callMcp(mcp, 'update_task', { id: taskId, revision, status: 'done' });
    assert.equal(updatedTask.isError, false);
    assert.equal(updatedTask.payload.task.status, 'done');
    revision = updatedTask.payload.revision;

    const deletedTask = await callMcp(mcp, 'delete_task', { id: taskId, revision });
    assert.equal(deletedTask.isError, false);
    assert.equal(deletedTask.payload.deleted, taskId);

    // Error paths: unknown tool is a protocol error; tool failures are isError results.
    const unknownTool = await mcp.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    const missingPane = await callMcp(mcp, 'read_pane', { paneId: 'missing' });
    assert.equal(missingPane.isError, true);
    assert.equal(missingPane.payload.status, 404);
    const invalidArgs = await callMcp(mcp, 'send_input', { paneId });
    assert.equal(invalidArgs.isError, true);
    const unknownMethod = await mcp.request('no/such/method', {});
    assert.equal(unknownMethod.error.code, -32601);
    await mcp.close();
    mcp = null;

    // One-shot CLI (no MCP client needed).
    const env = childEnv(configDir, externalEnv);
    const cliList = await runCliProcess(['list'], env);
    assert.equal(cliList.status, 0, cliList.stderr);
    assert.ok(JSON.parse(cliList.stdout).tools.some((tool) => tool.name === 'list_panes'));
    const cliStatus = await runCliProcess(['status'], env);
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    assert.equal(JSON.parse(cliStatus.stdout).baseUrl, handle.baseUrl);
    assert.equal(JSON.parse(cliStatus.stdout).externalAgents.workbuddy.available, true);
    assert.equal(JSON.parse(cliStatus.stdout).externalAgents.zcode.available, true);
    const cliCall = await runCliProcess(['call', 'list_panes', JSON.stringify({ projectPath: root })], env);
    assert.equal(cliCall.status, 0, cliCall.stderr);
    assert.ok(JSON.parse(cliCall.stdout).panes.some((pane) => pane.id === paneId));
    const cliError = await runCliProcess(['call', 'read_pane', JSON.stringify({ paneId: 'missing' })], env);
    assert.equal(cliError.status, 1);
    assert.equal(JSON.parse(cliError.stderr).status, 404);
    const cliWorkbuddy = await runCliProcess(['call', 'run_workbuddy', JSON.stringify({ prompt: 'cli workbuddy', cwd: root })], env);
    assert.equal(cliWorkbuddy.status, 0, cliWorkbuddy.stderr);
    assert.equal(JSON.parse(cliWorkbuddy.stdout).ok, true);

    // Exiting shell pane surfaces as an attention item.
    const exitSent = await api(handle.baseUrl, token, `/api/panes/${paneId}/input`, { method: 'POST', body: { data: 'exit 3', submit: true } });
    assert.equal(exitSent.status, 200);
    const stopped = await waitFor(async () => {
      const state = await api(handle.baseUrl, token, '/api/state');
      const pane = state.data.panes.find((item) => item.id === paneId);
      return pane && !pane.running ? pane : null;
    }, { timeoutMs: 15000 });
    assert.equal(stopped.exitCode, 3);
    const cliAttention = await runCliProcess(['call', 'list_attention', JSON.stringify({ projectPath: root })], env);
    assert.equal(cliAttention.status, 0, cliAttention.stderr);
    const attention = JSON.parse(cliAttention.stdout);
    assert.ok(attention.items.some((item) => item.paneId === paneId && item.kind === 'error'));
  } finally {
    if (mcp) await mcp.close().catch(() => {});
    if (handle) await handle.close().catch(() => {});
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        await sleep(200);
      }
    }
  }
});

