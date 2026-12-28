import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { readWebSession, resolveAgentServer, writeWebSession } from '../src/agent-discovery.js';
import { callTool, createMcpServer, runMcpStdio, MCP_TOOLS } from '../src/agent-mcp.js';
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

function fakeAgentPane(overrides = {}) {
  return {
    id: 'p1',
    title: 'Claude',
    cwd: 'C:/repo',
    projectPath: 'C:/repo',
    agent: { id: 'claude', name: 'Claude', source: 'process', via: 'process' },
    status: 'idle',
    statusSource: 'process',
    statusRule: null,
    statusMessage: null,
    programStatus: null,
    running: true,
    exitCode: null,
    inputLocked: false,
    remote: null,
    agentSession: null,
    pid: 4321,
    createdAt: 1,
    restarts: 0,
    stateChangedAt: 10,
    commandFailure: null,
    ...overrides,
  };
}

function fakeJson(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
}

function scriptedAgentFetch(states, { screen = 'agent final output', onInput } = {}) {
  const calls = [];
  let index = 0;
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path: target.pathname, body, query: Object.fromEntries(target.searchParams) });
    if (target.pathname === '/api/state') {
      const state = states[Math.min(index, states.length - 1)];
      index += 1;
      return fakeJson({ panes: [state] });
    }
    if (target.pathname === '/api/panes/p1/input' && method === 'POST') {
      onInput?.(body);
      return fakeJson({ ok: true, paneId: 'p1', bytes: Buffer.byteLength(body.data) });
    }
    if (target.pathname === '/api/panes/p1/screen') {
      return fakeJson({ paneId: 'p1', text: screen, totalLines: 3, truncated: false, pane: states[states.length - 1] });
    }
    if (target.pathname === '/api/project-budgets/check') {
      return fakeJson({ enabled: false, exceeded: false, warning: false, level: 0, periods: [] });
    }
    return fakeJson({ error: 'not found' }, 404);
  };
  return { fetchImpl, calls };
}

const FAKE_MCP_ENV = { AGENTSPLIT_URL: 'http://127.0.0.1:43123', AGENTSPLIT_TOKEN: 'fake-token' };

test('delegate_prompt waits through the status debounce and returns final output', async () => {
  const { fetchImpl, calls } = scriptedAgentFetch([
    fakeAgentPane(),
    fakeAgentPane(),
    fakeAgentPane(),
    fakeAgentPane({ status: 'working', stateChangedAt: 20 }),
    fakeAgentPane({ status: 'working', stateChangedAt: 20 }),
    fakeAgentPane({ status: 'idle', stateChangedAt: 30 }),
  ]);
  const result = await callTool('delegate_prompt', {
    paneId: 'p1', prompt: 'fix the failing test', timeoutMs: 5000, startTimeoutMs: 1000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'idle');
  assert.equal(result.output, 'agent final output');
  assert.equal(result.truncated, false);
  assert.equal(result.pane.id, 'p1');
  const input = calls.find((call) => call.path === '/api/panes/p1/input');
  assert.equal(input.method, 'POST');
  assert.deepEqual(input.body, { data: 'fix the failing test', submit: true, requireIdleAgent: true, claimTtlMs: 6000 });
  // Discovery + initial read + three polls (idle debounce, working, working, idle).
  assert.equal(calls.filter((call) => call.path === '/api/state').length, 6);
  const screenCall = calls.find((call) => call.path === '/api/panes/p1/screen');
  assert.ok(screenCall);
  assert.equal(screenCall.query.lines, '200');
  assert.equal(calls.at(-1).path, '/api/delegation-archive');
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).body.projectPath, 'C:/repo');
  assert.equal(calls.at(-1).body.record.outcome, 'idle');
  assert.equal(calls.at(-1).body.record.output, 'agent final output');
});

test('delegate_prompt stops on blocked panes and rejects unsafe targets', async () => {
  const blocked = fakeAgentPane({
    status: 'blocked', statusSource: 'manifest', statusRule: 'approval_prompt', statusMessage: 'Approve?', stateChangedAt: 40,
  });
  const blockedRun = scriptedAgentFetch([
    fakeAgentPane(), fakeAgentPane(), fakeAgentPane({ status: 'working', stateChangedAt: 20 }), blocked,
  ]);
  const blockedResult = await callTool('delegate_prompt', {
    paneId: 'p1', prompt: 'run tests', timeoutMs: 5000, startTimeoutMs: 1000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl: blockedRun.fetchImpl });
  assert.equal(blockedResult.ok, false);
  assert.equal(blockedResult.outcome, 'attention');
  assert.equal(blockedResult.attention.kind, 'permission');
  assert.equal(blockedResult.output, 'agent final output');

  const busy = scriptedAgentFetch([fakeAgentPane({ status: 'working', stateChangedAt: 20 })]);
  await assert.rejects(
    callTool('delegate_prompt', { paneId: 'p1', prompt: 'x' }, { env: FAKE_MCP_ENV, fetchImpl: busy.fetchImpl }),
    (error) => error.status === 409 && error.code === 'PANE_BUSY',
  );
  const locked = scriptedAgentFetch([fakeAgentPane({ inputLocked: true })]);
  await assert.rejects(
    callTool('delegate_prompt', { paneId: 'p1', prompt: 'x' }, { env: FAKE_MCP_ENV, fetchImpl: locked.fetchImpl }),
    (error) => error.status === 409 && error.code === 'INPUT_LOCKED',
  );
  const shell = scriptedAgentFetch([fakeAgentPane({ agent: null, statusSource: 'shell' })]);
  await assert.rejects(
    callTool('delegate_prompt', { paneId: 'p1', prompt: 'x' }, { env: FAKE_MCP_ENV, fetchImpl: shell.fetchImpl }),
    (error) => error.status === 409 && error.code === 'PANE_NOT_AGENT',
  );
  const multiline = scriptedAgentFetch([fakeAgentPane()]);
  await assert.rejects(
    callTool('delegate_prompt', { paneId: 'p1', prompt: 'line one\nline two' }, { env: FAKE_MCP_ENV, fetchImpl: multiline.fetchImpl }),
    (error) => error.code === 'INVALID_ARGUMENTS' && /单行/.test(error.message),
  );
});

test('delegate_prompt reports unchanged and timeout outcomes without hanging', async () => {
  const unchangedRun = scriptedAgentFetch([fakeAgentPane(), fakeAgentPane()]);
  const unchanged = await callTool('delegate_prompt', {
    paneId: 'p1', prompt: 'ping', timeoutMs: 5000, startTimeoutMs: 1000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl: unchangedRun.fetchImpl });
  assert.equal(unchanged.ok, false);
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal(unchanged.output, 'agent final output');

  const timeoutRun = scriptedAgentFetch([
    fakeAgentPane(), fakeAgentPane(), fakeAgentPane({ status: 'working', stateChangedAt: 20 }),
  ]);
  const timedOut = await callTool('delegate_prompt', {
    paneId: 'p1', prompt: 'long task', timeoutMs: 1000, startTimeoutMs: 1000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl: timeoutRun.fetchImpl });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.outcome, 'timeout');
  assert.equal(timedOut.pane.status, 'working');
});

test('delegate_prompt rejects idle panes that are not idleAgent targets', async () => {
  for (const [overrides, code] of [
    [{ remote: { kind: 'ssh', host: 'h' } }, 'PANE_REMOTE'],
    [{ agent: { id: 'claude', name: 'Claude', source: 'manual', via: 'manual' } }, 'PANE_NOT_READY'],
    [{ agent: { id: 'claude', name: 'Claude', source: 'signal', via: 'title' } }, 'PANE_NOT_READY'],
  ]) {
    const run = scriptedAgentFetch([fakeAgentPane(overrides)]);
    await assert.rejects(
      callTool('delegate_prompt', { paneId: 'p1', prompt: 'x' }, { env: FAKE_MCP_ENV, fetchImpl: run.fetchImpl }),
      (error) => error.status === 409 && error.code === code,
    );
    assert.equal(run.calls.some((call) => call.path.endsWith('/input')), false);
  }
});

test('delegate_prompt blocks over-budget projects unless overrideBudget is explicit', async () => {
  const exceeded = {
    enabled: true,
    exceeded: true,
    warning: true,
    level: 100,
    periods: [{ label: '今日', limit: 5, spent: 5.5, ratio: 1.1, level: 100, exceeded: true }],
  };
  const wrap = (states) => {
    const base = scriptedAgentFetch(states);
    return {
      calls: base.calls,
      fetchImpl: async (url, options = {}) => {
        if (new URL(String(url)).pathname === '/api/project-budgets/check') return fakeJson(exceeded);
        return base.fetchImpl(url, options);
      },
    };
  };
  const blocked = wrap([fakeAgentPane()]);
  await assert.rejects(
    callTool('delegate_prompt', { paneId: 'p1', prompt: 'x', pollMs: 100 }, { env: FAKE_MCP_ENV, fetchImpl: blocked.fetchImpl }),
    (error) => error.status === 409 && error.code === 'BUDGET_EXCEEDED' && /预算/.test(error.message),
  );
  assert.equal(blocked.calls.some((call) => call.path.endsWith('/input')), false);

  const forbidden = wrap([fakeAgentPane()]);
  await assert.rejects(
    callTool('delegate_prompt', { paneId: 'p1', prompt: 'x', pollMs: 100, overrideBudget: true }, { env: FAKE_MCP_ENV, fetchImpl: forbidden.fetchImpl }),
    (error) => error.status === 409 && error.code === 'BUDGET_OVERRIDE_FORBIDDEN',
  );
  assert.equal(forbidden.calls.some((call) => call.path.endsWith('/input')), false);

  const allowed = wrap([fakeAgentPane(), fakeAgentPane(), fakeAgentPane({ status: 'idle', stateChangedAt: 30 })]);
  const result = await callTool('delegate_prompt', {
    paneId: 'p1', prompt: 'x', pollMs: 100, overrideBudget: true,
  }, { env: { ...FAKE_MCP_ENV, AGENTSPLIT_ALLOW_BUDGET_OVERRIDE: '1' }, fetchImpl: allowed.fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'idle');
});

test('spawn_pane uses projectPath as the default working directory', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path: target.pathname, body });
    if (target.pathname === '/api/state') return fakeJson({ panes: [] });
    if (target.pathname === '/api/panes' && method === 'POST') return fakeJson({ pane: { id: 'p2' } });
    return fakeJson({ error: 'not found' }, 404);
  };
  const result = await callTool('spawn_pane', { adapterId: 'omp', projectPath: 'C:/repo' }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(result.pane.id, 'p2');
  const spawnCall = calls.find((call) => call.path === '/api/panes');
  assert.equal(spawnCall.body.projectPath, 'C:/repo');
  assert.equal(spawnCall.body.cwd, 'C:/repo');

  const explicit = [];
  const explicitFetch = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    explicit.push({ method, path: target.pathname, body });
    if (target.pathname === '/api/state') return fakeJson({ panes: [] });
    if (target.pathname === '/api/panes' && method === 'POST') return fakeJson({ pane: { id: 'p3' } });
    return fakeJson({ error: 'not found' }, 404);
  };
  await callTool('spawn_pane', { adapterId: 'omp', projectPath: 'C:/repo', cwd: 'C:/other' }, { env: FAKE_MCP_ENV, fetchImpl: explicitFetch });
  assert.equal(explicit.find((call) => call.path === '/api/panes').body.cwd, 'C:/other');
});

test('delegate_batch runs targets concurrently, keeps order and isolates per-target errors', async () => {
  const panes = {
    p1: fakeAgentPane({ id: 'p1', title: 'Agent 1' }),
    p2: fakeAgentPane({ id: 'p2', title: 'Agent 2' }),
  };
  const versions = { p1: 1, p2: 1 };
  const calls = [];
  const withStatus = (id, patch) => {
    panes[id] = { ...panes[id], ...patch };
    versions[id] += 1;
    return panes[id];
  };
  const api = async (method, pathname, { query, body } = {}) => {
    calls.push({ method, pathname, query, body });
    if (method === 'GET' && pathname === '/api/state') return { panes: [panes.p1, panes.p2] };
    if (method === 'GET' && pathname === '/api/project-budgets/check') return { exceeded: false };
    const inputMatch = /^\/api\/panes\/(p\d+)\/input$/.exec(pathname);
    if (method === 'POST' && inputMatch) return { ok: true, bytes: 5 };
    const waitMatch = /^\/api\/panes\/(p\d+)\/wait$/.exec(pathname);
    if (method === 'GET' && waitMatch) {
      const id = waitMatch[1];
      if (!panes[id]) return { paneId: id, exists: false, version: 0, pane: null, changed: false, timedOut: false };
      if (query?.timeoutMs === 0 || query?.since !== versions[id]) {
        return { paneId: id, exists: true, version: versions[id], pane: panes[id], changed: query?.since !== versions[id], timedOut: false };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      const next = withStatus(id, { status: 'idle', stateChangedAt: 30 + versions[id] });
      return { paneId: id, exists: true, version: versions[id], pane: next, changed: true, timedOut: false };
    }
    const screenMatch = /^\/api\/panes\/(p\d+)\/screen$/.exec(pathname);
    if (method === 'GET' && screenMatch) {
      const id = screenMatch[1];
      return { paneId: id, text: `output ${id}`, totalLines: 1, truncated: false, pane: panes[id] };
    }
    if (method === 'POST' && pathname === '/api/delegation-archive') {
      return { record: { id: `arch-${body.record.pane.id}` } };
    }
    throw Object.assign(new Error(`unexpected ${method} ${pathname}`), { status: 404 });
  };
  const batchTool = MCP_TOOLS.find((tool) => tool.name === 'delegate_batch');

  const before = calls.length;
  await assert.rejects(batchTool.handler({ tasks: [] }, { api }), (error) => error.code === 'INVALID_ARGUMENTS');
  await assert.rejects(batchTool.handler({ tasks: [{ paneId: 'p1', prompt: 'a' }, { paneId: 'p1', prompt: 'b' }] }, { api }), /重复窗格/);
  await assert.rejects(batchTool.handler({ tasks: [{ paneId: 'p1', prompt: 'line1\nline2' }] }, { api }), /单行/);
  assert.equal(calls.length, before, 'invalid batches must be rejected before any API call');

  const started = Date.now();
  const batch = await batchTool.handler({
    tasks: [{ paneId: 'p1', prompt: 'task A' }, { paneId: 'p2', prompt: 'task B' }],
    startTimeoutMs: 1000, timeoutMs: 5000,
  }, { api });
  const elapsed = Date.now() - started;
  assert.equal(batch.count, 2);
  assert.equal(batch.succeeded, 2);
  assert.deepEqual(batch.results.map((item) => item.paneId), ['p1', 'p2']);
  assert.deepEqual(batch.results.map((item) => item.outcome), ['idle', 'idle']);
  assert.deepEqual(batch.results.map((item) => item.output), ['output p1', 'output p2']);
  assert.deepEqual(batch.results.map((item) => item.archiveId), ['arch-p1', 'arch-p2']);
  assert.ok(elapsed >= 190 && elapsed < 320, `expected concurrent waits (~200ms), got ${elapsed}ms`);
  const inputs = calls.filter((call) => call.method === 'POST' && call.pathname.endsWith('/input'));
  assert.equal(inputs.length, 2, 'both prompts must be written');

  // A target that is not an idle agent reports its own error without failing the batch.
  panes.p2 = { ...panes.p2, status: 'working', stateChangedAt: 99 };
  const partial = await batchTool.handler({
    tasks: [{ paneId: 'p1', prompt: 'task A again' }, { paneId: 'p2', prompt: 'busy target' }, { paneId: 'p9', prompt: 'missing' }],
    startTimeoutMs: 1000, timeoutMs: 5000,
  }, { api });
  assert.equal(partial.succeeded, 1);
  assert.equal(partial.results[0].ok, true);
  assert.equal(partial.results[0].outcome, 'idle');
  assert.equal(partial.results[1].outcome, 'error');
  assert.equal(partial.results[1].code, 'PANE_BUSY');
  assert.equal(partial.results[1].status, 409);
  assert.equal(partial.results[2].outcome, 'error');
  assert.equal(partial.results[2].code, 'PANE_NOT_FOUND');
});

test('wait_for_pane idle rejects OSC 7501 error panes and list_panes accepts done panes', async () => {
  const programPane = (state, updatedAt) => fakeAgentPane({
    status: 'idle',
    statusSource: 'program-status',
    statusMessage: state === 'error' ? 'boom' : null,
    agent: { id: 'claude', name: 'Claude', source: 'program-status', via: 'osc7501' },
    programStatus: { state, app: 'claude-code', kind: null, progress: null, title: null, message: state === 'error' ? 'boom' : 'finished', updatedAt },
  });
  const errorPane = programPane('error', 100);
  const idleWait = await callTool('wait_for_pane', { paneId: 'p1', until: 'idle', timeoutMs: 0 }, {
    env: FAKE_MCP_ENV, fetchImpl: scriptedAgentFetch([errorPane]).fetchImpl,
  });
  assert.equal(idleWait.matched, false);
  assert.equal(idleWait.attention.kind, 'error');
  const attentionWait = await callTool('wait_for_pane', { paneId: 'p1', until: 'attention', timeoutMs: 0 }, {
    env: FAKE_MCP_ENV, fetchImpl: scriptedAgentFetch([errorPane]).fetchImpl,
  });
  assert.equal(attentionWait.matched, true);
  assert.equal(attentionWait.attention.kind, 'error');

  const donePane = programPane('done', 200);
  const fetchDone = async (url) => {
    const target = new URL(String(url));
    if (target.pathname === '/api/state') return fakeJson({ panes: [donePane] });
    return fakeJson({ error: 'not found' }, 404);
  };
  const listed = await callTool('list_panes', {}, { env: FAKE_MCP_ENV, fetchImpl: fetchDone });
  assert.equal(listed.panes[0].status, 'idle');
  assert.equal(listed.panes[0].programStatus.state, 'done');
  assert.equal(listed.panes[0].idleAgent, true);

  const errorListed = await callTool('list_panes', {}, {
    env: FAKE_MCP_ENV,
    fetchImpl: async (url) => {
      const target = new URL(String(url));
      if (target.pathname === '/api/state') return fakeJson({ panes: [errorPane] });
      return fakeJson({ error: 'not found' }, 404);
    },
  });
  assert.equal(errorListed.panes[0].idleAgent, false);
});

test('delegate_prompt accepts program-status done panes and detects a fresh done report', async () => {
  const donePane = (updatedAt) => fakeAgentPane({
    status: 'idle',
    statusSource: 'program-status',
    stateChangedAt: 10,
    agent: { id: 'claude', name: 'Claude', source: 'program-status', via: 'osc7501' },
    programStatus: { state: 'done', app: 'claude-code', kind: null, progress: null, title: null, message: 'finished', updatedAt },
  });
  const { fetchImpl, calls } = scriptedAgentFetch([donePane(100), donePane(100), donePane(200), donePane(200)]);
  const result = await callTool('delegate_prompt', {
    paneId: 'p1', prompt: 'follow up', timeoutMs: 2000, startTimeoutMs: 1000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'idle');
  assert.equal(result.pane.programStatus.state, 'done');
  const input = calls.find((call) => call.path === '/api/panes/p1/input');
  assert.equal(input.body.requireIdleAgent, true);
  assert.equal(input.body.claimTtlMs, 6000);
  assert.equal(calls.at(-1).path, '/api/delegation-archive');
  assert.equal(calls.at(-1).body.record.outcome, 'idle');
});

test('spawn_pane rejects unsupported remote/initialCommand combinations and oversized fields', async () => {
  const spawnTool = MCP_TOOLS.find((tool) => tool.name === 'spawn_pane');
  const calls = [];
  const api = async (method, pathname, { body } = {}) => {
    calls.push({ method, pathname, body });
    return { pane: { id: 'p9' } };
  };
  for (const [args, code] of [
    [{ adapterId: 'claude', remote: { kind: 'ssh', host: 'example.com' } }, 'REMOTE_REQUIRES_SHELL'],
    [{ adapterId: 'shell', remote: { kind: 'ssh', host: 'example.com' }, initialCommand: 'ls' }, 'INITIAL_COMMAND_UNSUPPORTED'],
    [{ adapterId: 'codex', initialCommand: 'npm test' }, 'INITIAL_COMMAND_UNSUPPORTED'],
    [{ adapterId: 'shell', initialCommand: 'x'.repeat(2001) }, 'INVALID_ARGUMENTS'],
    [{ adapterId: 'shell', title: 't'.repeat(81) }, 'INVALID_ARGUMENTS'],
  ]) {
    await assert.rejects(spawnTool.handler(args, { api }), (error) => error.code === code, JSON.stringify(args));
  }
  assert.equal(calls.length, 0, 'invalid spawn requests must be rejected before any HTTP call');
  const ok = await spawnTool.handler({ adapterId: 'shell', cwd: 'C:/repo', title: 'ok' }, { api });
  assert.equal(ok.pane.id, 'p9');
  assert.deepEqual(calls[0], {
    method: 'POST',
    pathname: '/api/panes',
    body: { adapterId: 'shell', cwd: 'C:/repo', title: 'ok' },
  });
});

test('wait_for_pane requireChange ignores the initial state until the pane transitions', async () => {
  const { fetchImpl, calls } = scriptedAgentFetch([
    fakeAgentPane(),
    fakeAgentPane(),
    fakeAgentPane({ status: 'working', stateChangedAt: 20 }),
    fakeAgentPane({ status: 'idle', stateChangedAt: 30 }),
  ]);
  const waited = await callTool('wait_for_pane', {
    paneId: 'p1', until: 'idle', requireChange: true, timeoutMs: 5000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(waited.matched, true);
  assert.equal(waited.changed, true);
  assert.equal(calls.filter((call) => call.path === '/api/state').length, 4);

  const immediateRun = scriptedAgentFetch([fakeAgentPane(), fakeAgentPane()]);
  const immediate = await callTool('wait_for_pane', {
    paneId: 'p1', until: 'idle', timeoutMs: 5000, pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl: immediateRun.fetchImpl });
  assert.equal(immediate.matched, true);
  assert.equal(immediate.changed, false);
  assert.equal(immediateRun.calls.filter((call) => call.path === '/api/state').length, 2);
});

test('list_attention reports timedOut only for real waits and immediate calls stay clean', async () => {
  const immediate = scriptedAgentFetch([fakeAgentPane()]);
  const result = await callTool('list_attention', {}, { env: FAKE_MCP_ENV, fetchImpl: immediate.fetchImpl });
  assert.deepEqual(result.items, []);
  assert.equal(result.timedOut, false);
  const waited = scriptedAgentFetch([fakeAgentPane()]);
  const timed = await callTool('list_attention', { timeoutMs: 100, pollMs: 100 }, { env: FAKE_MCP_ENV, fetchImpl: waited.fetchImpl });
  assert.deepEqual(timed.items, []);
  assert.equal(timed.timedOut, true);
});

test('MCP stdio processes concurrent requests, honors cancellation and closes without waiting', async () => {
  const working = fakeAgentPane({ status: 'working', stateChangedAt: 20 });
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    if (target.pathname === '/api/state') {
      return { ok: true, status: 200, json: async () => ({ panes: [working] }), text: async () => JSON.stringify({ panes: [working] }) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
  };
  const output = [];
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) output.push({ at: Date.now(), message: JSON.parse(line) });
      }
      callback();
    },
  });
  const input = new PassThrough();
  const start = Date.now();
  const finished = runMcpStdio({ input, output: writable, env: FAKE_MCP_ENV, fetchImpl });
  input.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'wait_for_pane', arguments: { paneId: 'p1', until: 'stopped', timeoutMs: 5000, pollMs: 100 } },
  })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  await waitFor(() => output.find((entry) => entry.message.id === 2), { timeoutMs: 2000 });
  assert.ok(Date.now() - start < 2000, 'ping must not wait behind wait_for_pane');
  assert.equal(output.some((entry) => entry.message.id === 1), false, 'long wait must still be running');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n`);
  input.end();
  await finished;
  assert.equal(output.some((entry) => entry.message.id === 1), false, 'cancelled request must not emit a response');
  assert.ok(Date.now() - start < 2500, 'cancellation must settle the request promptly');

  // Closing stdin aborts in-flight polls instead of waiting for their timeout.
  const longInput = Readable.from([`${JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'wait_for_pane', arguments: { paneId: 'p1', until: 'stopped', timeoutMs: 60000, pollMs: 100 } },
  })}\n`]);
  const closeStart = Date.now();
  await runMcpStdio({ input: longInput, output: new Writable({ write(_c, _e, cb) { cb(); } }), env: FAKE_MCP_ENV, fetchImpl });
  assert.ok(Date.now() - closeStart < 1500, 'stdin close must abort in-flight waits');
});

test('MCP server reuses the resolved server between calls and recovers after a disconnect', async () => {
  let stateCalls = 0;
  let tasksCalls = 0;
  let failTasks = false;
  let panes = [fakeAgentPane()];
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    if (target.pathname === '/api/state') {
      stateCalls += 1;
      return fakeJson({ panes });
    }
    if (target.pathname === '/api/tasks') {
      tasksCalls += 1;
      if (failTasks) {
        failTasks = false;
        throw new Error('connect ECONNREFUSED');
      }
      return fakeJson({ revision: 1, tasks: [] });
    }
    return fakeJson({ error: 'not found' }, 404);
  };
  const mcp = createMcpServer({ env: FAKE_MCP_ENV, fetchImpl });
  const call = async (name) => (await mcp.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} },
  })).result;
  const first = await call('list_tasks');
  assert.equal(first.isError, false);
  assert.equal(stateCalls, 1);
  const second = await call('list_tasks');
  assert.equal(second.isError, false);
  assert.equal(stateCalls, 1, 'cached server: no extra discovery probe');
  assert.equal(tasksCalls, 2);

  // A cached server can go stale after a daemon restart: re-resolve once and retry.
  failTasks = true;
  const third = await call('list_tasks');
  assert.equal(third.isError, false);
  assert.equal(stateCalls, 2, 're-resolved after the cached server became unreachable');
  assert.equal(tasksCalls, 4);

  // list_panes reads fresh state even when the server connection is cached.
  panes = [fakeAgentPane(), fakeAgentPane({ id: 'p2', title: 'Second' })];
  const listed = await call('list_panes');
  assert.equal(listed.isError, false);
  assert.equal(JSON.parse(listed.content[0].text).panes.length, 2);
  assert.equal(stateCalls, 3);
});

test('cached-server failures never replay mutating tools and a 401 re-resolves once', async () => {
  const env = { AGENTSPLIT_URL: 'http://127.0.0.1:43123', AGENTSPLIT_TOKEN: 't1' };
  let stateCalls = 0;
  let writes = 0;
  let dropWriteResponse = false;
  let requiredToken = 't1';
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    const auth = options.headers?.Authorization || '';
    if (auth !== `Bearer ${requiredToken}`) return fakeJson({ error: 'unauthorized' }, 401);
    if (target.pathname === '/api/state') {
      stateCalls += 1;
      return fakeJson({ panes: [fakeAgentPane()] });
    }
    if (target.pathname === '/api/panes/p1/input' && method === 'POST') {
      writes += 1;
      if (dropWriteResponse) {
        dropWriteResponse = false;
        // The server processed the input but the response was lost.
        throw new Error('socket hang up');
      }
      return fakeJson({ ok: true, paneId: 'p1', bytes: 5 });
    }
    return fakeJson({ error: 'not found' }, 404);
  };
  const mcp = createMcpServer({ env, fetchImpl });
  let nextId = 1;
  const call = async (name, args = {}) => (await mcp.handleMessage({
    jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args },
  })).result;

  const listed = await call('list_panes');
  assert.equal(listed.isError, false);
  assert.equal(stateCalls, 1);

  // Cached server becomes unreachable while sending a prompt: no replay.
  dropWriteResponse = true;
  const dropped = await call('send_input', { paneId: 'p1', data: 'hello', submit: true });
  assert.equal(dropped.isError, true);
  assert.match(dropped.content[0].text, /无法连接 AgentSplit/);
  assert.equal(writes, 1, 'mutating tool must not be replayed after a lost response');
  assert.equal(stateCalls, 1, 'no re-resolve for a mutating tool');

  // The failed call cleared the cache, so the next call re-resolves.
  const afterDrop = await call('list_panes');
  assert.equal(afterDrop.isError, false);
  assert.equal(stateCalls, 2);

  // Token rotation: the cached token gets 401, which is safe to retry after re-resolving.
  requiredToken = 't2';
  env.AGENTSPLIT_TOKEN = 't2';
  const rotated = await call('send_input', { paneId: 'p1', data: 'again', submit: true });
  assert.equal(rotated.isError, false);
  assert.equal(writes, 2);
  assert.equal(stateCalls, 3);
});


test('probe_agents forwards path and paneId to the probe endpoint', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    calls.push({ path: target.pathname, query: Object.fromEntries(target.searchParams) });
    if (target.pathname === '/api/state') return fakeJson({ panes: [] });
    if (target.pathname === '/api/agents/probe') return fakeJson({ panes: [], adapters: [] });
    return fakeJson({ error: 'not found' }, 404);
  };
  const result = await callTool('probe_agents', { path: 'C:/repo', paneId: 'p1' }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.deepEqual(result, { panes: [], adapters: [] });
  assert.deepEqual(
    calls.find((call) => call.path === '/api/agents/probe').query,
    { path: 'C:/repo', paneId: 'p1' },
  );
});

test('audit_log forwards filters to the audit endpoint', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    calls.push({ path: target.pathname, query: Object.fromEntries(target.searchParams) });
    if (target.pathname === '/api/state') return fakeJson({ panes: [] });
    if (target.pathname === '/api/audit') return fakeJson({ entries: [] });
    return fakeJson({ error: 'not found' }, 404);
  };
  const result = await callTool('audit_log', { actor: 'mcp', limit: 5 }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.deepEqual(result, { entries: [] });
  assert.deepEqual(calls.find((call) => call.path === '/api/audit').query, { actor: 'mcp', limit: '5' });
});

test('call_agent reuses an idle matching pane, delegates and reports the detected model', async () => {
  const idleInitial = fakeAgentPane({ id: 'p1', stateChangedAt: 10 });
  const working = fakeAgentPane({ id: 'p1', status: 'working', stateChangedAt: 20 });
  const idleFinal = fakeAgentPane({ id: 'p1', stateChangedAt: 30 });
  const states = [idleInitial, idleInitial, working, idleFinal];
  let stateIndex = 0;
  let probeCalls = 0;
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path: target.pathname, query: Object.fromEntries(target.searchParams), body });
    if (target.pathname === '/api/agents/probe') {
      probeCalls += 1;
      if (target.searchParams.get('paneId') === 'p1') {
        return fakeJson({
          panes: [{ id: 'p1', model: { name: 'claude-reuse', source: 'claude-session' } }],
          adapters: [],
        });
      }
      return fakeJson({
        adapters: [{ id: 'claude', name: 'Claude Code', capabilities: { installed: true, delegatable: true } }],
        panes: [{
          id: 'p1', agentId: 'claude', cwd: 'C:/repo', projectPath: 'C:/repo', status: 'idle',
          stateChangedAt: 10, idleAgent: true,
          delegation: { ready: true, reason: null },
          model: { name: 'claude-reuse', source: 'claude-session' },
        }],
      });
    }
    if (target.pathname === '/api/state') {
      const current = states[Math.min(stateIndex, states.length - 1)];
      stateIndex += 1;
      return fakeJson({ panes: [current] });
    }
    if (target.pathname === '/api/panes/p1/input' && method === 'POST') {
      return fakeJson({ ok: true, paneId: 'p1', bytes: Buffer.byteLength(body.data) });
    }
    if (target.pathname === '/api/panes/p1/screen') {
      return fakeJson({ paneId: 'p1', text: 'reuse output', totalLines: 2, truncated: false, pane: idleFinal });
    }
    if (target.pathname === '/api/project-budgets/check') {
      return fakeJson({ enabled: false, exceeded: false, warning: false, level: 0, periods: [] });
    }
    if (target.pathname === '/api/delegation-archive' && method === 'POST') {
      return fakeJson({ record: { id: 'arc-reuse' } });
    }
    return fakeJson({ error: 'not found' }, 404);
  };
  const result = await callTool('call_agent', {
    agentId: 'claude', prompt: 'summarize the test failures', projectPath: 'C:/repo', pollMs: 100,
  }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'idle');
  assert.equal(result.output, 'reuse output');
  assert.deepEqual(result.model, { name: 'claude-reuse', source: 'claude-session' });
  assert.equal(result.agentId, 'claude');
  assert.equal(result.spawned, false);
  assert.equal(result.closed, false);
  assert.equal(result.paneKept, false);
  assert.equal(calls.some((call) => call.path === '/api/panes' && call.method === 'POST'), false);
  assert.equal(calls.some((call) => call.method === 'DELETE'), false);
  assert.equal(probeCalls, 2);
  assert.deepEqual(calls.find((call) => call.path === '/api/agents/probe').query, { path: 'C:/repo' });
});

test('call_agent spawns a pane when none is idle, waits until ready and closes it after completion', async () => {
  const codexAgent = { id: 'codex', name: 'Codex', source: 'process', via: 'process' };
  const spawned = fakeAgentPane({ id: 'p9', title: 'Codex', agent: codexAgent, status: 'unknown', statusSource: 'identity', stateChangedAt: 1 });
  const ready = fakeAgentPane({ id: 'p9', title: 'Codex', agent: codexAgent, status: 'idle', statusSource: 'manifest', stateChangedAt: 2 });
  const working = fakeAgentPane({ id: 'p9', title: 'Codex', agent: codexAgent, status: 'working', statusSource: 'manifest', stateChangedAt: 3 });
  const done = fakeAgentPane({ id: 'p9', title: 'Codex', agent: codexAgent, status: 'idle', statusSource: 'manifest', stateChangedAt: 4 });
  const waitResponses = [
    { pane: spawned, version: 1, changed: false },
    { pane: ready, version: 2, changed: true },
    { pane: ready, version: 3, changed: false },
    { pane: working, version: 4, changed: true },
    { pane: done, version: 5, changed: true },
  ];
  let waitIndex = 0;
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path: target.pathname, query: Object.fromEntries(target.searchParams), body });
    if (target.pathname === '/api/agents/probe') {
      if (target.searchParams.get('paneId') === 'p9') {
        return fakeJson({
          panes: [{ id: 'p9', model: { name: 'gpt-spawn', source: 'codex-session' } }],
          adapters: [],
        });
      }
      return fakeJson({
        adapters: [{ id: 'codex', name: 'Codex', capabilities: { installed: true, delegatable: true } }],
        panes: [],
      });
    }
    if (target.pathname === '/api/panes' && method === 'POST') {
      return fakeJson({ pane: spawned });
    }
    if (target.pathname === '/api/panes/p9/wait' && method === 'GET') {
      const entry = waitResponses[Math.min(waitIndex, waitResponses.length - 1)];
      waitIndex += 1;
      return fakeJson({ paneId: 'p9', exists: true, version: entry.version, pane: entry.pane, changed: entry.changed, timedOut: false });
    }
    if (target.pathname === '/api/state') {
      return fakeJson({ panes: [ready] });
    }
    if (target.pathname === '/api/panes/p9/input' && method === 'POST') {
      return fakeJson({ ok: true, paneId: 'p9', bytes: Buffer.byteLength(body.data) });
    }
    if (target.pathname === '/api/panes/p9/screen') {
      return fakeJson({ paneId: 'p9', text: 'spawned output', totalLines: 1, truncated: false, pane: done });
    }
    if (target.pathname === '/api/project-budgets/check') {
      return fakeJson({ enabled: false, exceeded: false, warning: false, level: 0, periods: [] });
    }
    if (target.pathname === '/api/delegation-archive' && method === 'POST') {
      return fakeJson({ record: { id: 'arc-spawn' } });
    }
    if (target.pathname === '/api/panes/p9' && method === 'DELETE') {
      return fakeJson({ ok: true, paneId: 'p9' });
    }
    return fakeJson({ error: 'not found' }, 404);
  };
  const result = await callTool('call_agent', {
    agentId: 'codex', prompt: 'fix the flaky test', projectPath: 'C:/repo', pollMs: 100, startTimeoutMs: 2000, timeoutMs: 2000,
  }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'idle');
  assert.equal(result.output, 'spawned output');
  assert.deepEqual(result.model, { name: 'gpt-spawn', source: 'codex-session' });
  assert.equal(result.agentId, 'codex');
  assert.equal(result.spawned, true);
  assert.equal(result.closed, true);
  assert.equal(result.paneKept, false);
  const spawnCall = calls.find((call) => call.path === '/api/panes' && call.method === 'POST');
  assert.deepEqual(spawnCall.body, { adapterId: 'codex', projectPath: 'C:/repo', cwd: 'C:/repo' });
  assert.ok(calls.some((call) => call.method === 'DELETE' && call.path === '/api/panes/p9'));
});

test('call_agent keeps a spawned pane open when the agent needs attention', async () => {
  const codexAgent = { id: 'codex', name: 'Codex', source: 'process', via: 'process' };
  const blocked = fakeAgentPane({
    id: 'p9', title: 'Codex', agent: codexAgent,
    status: 'blocked', statusSource: 'manifest', statusRule: 'trust_prompt', statusMessage: 'trust this directory?',
    stateChangedAt: 2,
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = options.method || 'GET';
    calls.push({ method, path: target.pathname });
    if (target.pathname === '/api/agents/probe') {
      return fakeJson({
        adapters: [{ id: 'codex', name: 'Codex', capabilities: { installed: true, delegatable: true } }],
        panes: [],
      });
    }
    if (target.pathname === '/api/state') return fakeJson({ panes: [] });
    if (target.pathname === '/api/panes' && method === 'POST') return fakeJson({ pane: blocked });
    if (target.pathname === '/api/panes/p9/wait') {
      return fakeJson({ paneId: 'p9', exists: true, version: 1, pane: blocked, changed: false, timedOut: false });
    }
    return fakeJson({ error: 'not found' }, 404);
  };
  const result = await callTool('call_agent', {
    agentId: 'codex', prompt: 'hello', projectPath: 'C:/repo', pollMs: 100, startTimeoutMs: 1000,
  }, { env: FAKE_MCP_ENV, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'attention');
  assert.equal(result.spawned, true);
  assert.equal(result.closed, false);
  assert.equal(result.paneKept, true);
  assert.match(result.reason, /保留窗格/);
  assert.equal(result.attention?.kind, 'permission');
  assert.equal(calls.some((call) => call.method === 'DELETE'), false);
  assert.equal(calls.some((call) => call.path === '/api/panes/p9/input'), false);
});

test('call_agent fails fast for adapters without automatic status detection', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    calls.push({ path: target.pathname });
    if (target.pathname === '/api/agents/probe') {
      return fakeJson({
        adapters: [{
          id: 'aider', name: 'Aider',
          capabilities: { installed: true, delegatable: false, delegationBlocker: 'no-status-detector' },
        }],
        panes: [],
      });
    }
    if (target.pathname === '/api/state') return fakeJson({ panes: [] });
    return fakeJson({ error: 'not found' }, 404);
  };
  await assert.rejects(
    callTool('call_agent', { agentId: 'aider', prompt: 'hello', projectPath: 'C:/repo' }, { env: FAKE_MCP_ENV, fetchImpl }),
    (error) => error.status === 409 && error.code === 'AGENT_NOT_DELEGATABLE',
  );
  await assert.rejects(
    callTool('call_agent', { agentId: 'aider', prompt: 'line one\nline two', projectPath: 'C:/repo' }, { env: FAKE_MCP_ENV, fetchImpl }),
    /单行/,
  );
  await assert.rejects(
    callTool('call_agent', { agentId: 'codex', prompt: 'hello' }, { env: FAKE_MCP_ENV, fetchImpl }),
    /cwd 或 projectPath/,
  );
  assert.equal(calls.some((call) => call.path === '/api/panes'), false);
});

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
      // Keep the real shell's first prompt independent of the user's PowerShell profile.
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0', AGENTSPLIT_SHELL_NO_PROFILE: '1' },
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
    const initNew = await mcp.request('initialize', {
      protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'agent-tools-test', version: '1.0.0' },
    });
    assert.equal(initNew.result.protocolVersion, '2026-07-28');
    assert.equal(init.result.serverInfo.name, 'agentsplit');
    assert.ok(init.result.capabilities.tools);
    assert.match(init.result.instructions, /delegate_prompt/);
    assert.match(init.result.instructions, /idleAgent/);
    assert.match(init.result.instructions, /Proactive collaboration/);
    mcp.notify('notifications/initialized', {});

    const discover = await mcp.request('server/discover', {});
    assert.ok(discover.result.supportedVersions.includes('2026-07-28'));
    assert.equal(discover.result.resultType, 'complete');
    assert.equal(discover.result.cacheScope, 'private');
    assert.match(discover.result.instructions, /delegate_prompt/);
    assert.match(discover.result.instructions, /Proactive collaboration/);
    const ping = await mcp.request('ping', {});
    assert.deepEqual(ping.result, {});

    const listed = await mcp.request('tools/list', {});
    assert.equal(listed.result.resultType, 'complete');
    assert.equal(typeof listed.result.ttlMs, 'number');
    assert.equal(listed.result.cacheScope, 'private');
    const names = listed.result.tools.map((tool) => tool.name);
    for (const expected of [
      'list_panes', 'read_pane', 'send_input', 'spawn_pane', 'wait_for_pane', 'delegate_prompt', 'delegate_batch', 'call_agent', 'list_attention', 'agent_comparison',
      'probe_agents', 'audit_log', 'diagnostics_bundle',
      'list_tasks', 'create_task', 'update_task', 'preview_dispatch', 'dispatch_tasks',
      'session_history', 'session_usage', 'worktree_risks', 'merge_preflight',
      'list_checkpoints', 'create_checkpoint', 'restore_checkpoint',
      'search_project', 'list_project_files', 'read_file', 'write_file', 'list_scripts', 'run_script', 'list_ports',
      'git_status', 'git_diff', 'git_log', 'git_branches',
      'git_stage', 'git_unstage', 'git_stage_all', 'git_commit', 'git_push', 'git_branch', 'git_switch', 'git_fetch', 'git_pull', 'git_merge',
      'worktree_list', 'worktree_create', 'worktree_remove', 'list_project_sessions', 'restart_pane', 'close_pane',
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

    const staged = await callMcp(mcp, 'git_stage', { path: repo, file: 'hello.txt' });
    assert.equal(staged.isError, false);
    const unstaged = await callMcp(mcp, 'git_unstage', { path: repo, file: 'hello.txt' });
    assert.equal(unstaged.isError, false);
    const stageAll = await callMcp(mcp, 'git_stage_all', { path: repo });
    assert.equal(stageAll.isError, false);
    const committed = await callMcp(mcp, 'git_commit', { path: repo, message: 'agent commit' });
    assert.equal(committed.isError, false);
    assert.ok(committed.payload.hash);
    const logAfterCommit = await callMcp(mcp, 'git_log', { path: repo, limit: 5 });
    assert.ok(logAfterCommit.payload.commits.some((commit) => commit.subject === 'agent commit'));
    const mergeNoop = await callMcp(mcp, 'git_merge', { path: repo, source: 'HEAD' });
    assert.equal(mergeNoop.isError, false);
    assert.equal(mergeNoop.payload.alreadyUpToDate, true);
    const createdBranch = await callMcp(mcp, 'git_branch', { path: repo, name: 'agent-feature' });
    assert.equal(createdBranch.isError, false);
    const switched = await callMcp(mcp, 'git_switch', { path: repo, name: 'agent-feature' });
    assert.equal(switched.isError, false);
    const createdWorktree = await callMcp(mcp, 'worktree_create', { path: repo, branch: 'agent-wt' });
    assert.equal(createdWorktree.isError, false);
    const worktreePath = createdWorktree.payload.worktree?.path || createdWorktree.payload.projectPath;
    assert.ok(worktreePath && fs.existsSync(worktreePath));
    const listedWorktrees = await callMcp(mcp, 'worktree_list', { path: repo });
    assert.equal(listedWorktrees.isError, false);
    assert.ok(listedWorktrees.payload.worktrees.some((item) => item.path === worktreePath));
    const removedWorktree = await callMcp(mcp, 'worktree_remove', { path: repo, worktreePath });
    assert.equal(removedWorktree.isError, false);
    assert.equal(fs.existsSync(worktreePath), false);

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

