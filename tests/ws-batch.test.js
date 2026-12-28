import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import headless from '@xterm/headless';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';
import { PaneManager } from '../src/pane-manager.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntime } from '../src/config.js';

const { Terminal: HeadlessTerminal } = headless;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectWs(url, events) {
  const ws = new WebSocket(url);
  ws.on('message', (raw) => {
    try {
      events.push(JSON.parse(raw.toString()));
    } catch {
      // ignore malformed frames
    }
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function waitForMessage(events, predicate, timeoutMs = 3000, label = 'message') {
  const start = Date.now();
  for (;;) {
    const found = events.find(predicate);
    if (found) return found;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await wait(10);
  }
}

test('WebSocket output is batched in order and attach flushes without duplicates', { timeout: 20000 }, async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-batch-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const env = { ...process.env, AGENTSPLIT_HOME: configDir };
  const runtime = loadRuntime({ env });
  const manager = new PaneManager({
    runtime, env,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  const term = new HeadlessTerminal({ cols: 80, rows: 10, scrollback: 20, allowProposedApi: true });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'Batch Test',
    cwd: process.cwd(),
    cols: 80,
    rows: 10,
    requestedAdapterId: 'shell',
  });
  pane.proc = { write() {}, kill() {} };
  pane.running = true;
  pane.term = term;
  manager.panes.set(pane.id, pane);

  const handle = await startServer({
    paneManager: manager,
    host: '127.0.0.1',
    port: 0,
    initialPane: false,
    processScan: false,
    outputBatchMs: 40,
    env, configDir,
  });
  const ws1Events = [];
  const wsUrl = `${handle.baseUrl.replace(/^http/, 'ws')}/ws`;
  const ws1 = await connectWs(wsUrl, ws1Events);
  let ws2 = null;
  try {
    await waitForMessage(ws1Events, (m) => m.type === 'hello', 3000, 'hello');
    ws1.send(JSON.stringify({ type: 'attach', seqs: {} }));
    await waitForMessage(ws1Events, (m) => m.type === 'sync', 3000, 'sync');
    ws1Events.length = 0;

    manager._onData(pane, 'one-');
    manager._onData(pane, 'two-');
    manager._onData(pane, 'three');
    const batched = await waitForMessage(ws1Events, (m) => m.type === 'output', 3000, 'batched output');
    assert.equal(batched.paneId, 'p1');
    assert.equal(batched.data, 'one-two-three');
    assert.equal(batched.seq, 3);
    await wait(90);
    assert.equal(ws1Events.filter((m) => m.type === 'output').length, 1);

    // Queue output for the existing client, then attach a second client. The
    // server must flush pending output before replaying to the new client so
    // that client does not receive the same chunk twice.
    manager._onData(pane, 'four');
    const ws2Events = [];
    ws2 = await connectWs(wsUrl, ws2Events);
    await waitForMessage(ws2Events, (m) => m.type === 'hello', 3000, 'hello 2');
    ws2.send(JSON.stringify({ type: 'attach', seqs: {} }));
    await waitForMessage(ws2Events, (m) => m.type === 'sync', 3000, 'sync 2');
    const replay = ws2Events.find((m) => m.type === 'replay');
    assert.ok(replay, 'new client should receive replay');
    assert.equal(replay.seq, 4);
    assert.match(replay.data, /four/);
    assert.equal(
      ws2Events.some((m) => m.type === 'output' && m.data === 'four'),
      false,
      'new client must not receive flushed batch in addition to replay',
    );
    const flushed = await waitForMessage(
      ws1Events,
      (m) => m.type === 'output' && m.seq === 4,
      3000,
      'flushed output',
    );
    assert.equal(flushed.data, 'four');
  } finally {
    try {
      ws1.close();
    } catch {
      // ignore
    }
    try {
      ws2?.close();
    } catch {
      // ignore
    }
    await handle.close();
  }
});

test('broadcast terminates slow WebSocket clients instead of queueing unbounded output', { timeout: 10000 }, async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-batch-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const env = { ...process.env, AGENTSPLIT_HOME: configDir };
  const runtime = loadRuntime({ env });
  const manager = new PaneManager({
    runtime, env,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  const handle = await startServer({
    paneManager: manager,
    host: '127.0.0.1',
    port: 0,
    initialPane: false,
    processScan: false,
    env, configDir,
  });
  try {
    const fake = new EventEmitter();
    fake.readyState = WebSocket.OPEN;
    fake.bufferedAmount = 0;
    fake.sent = [];
    fake.terminated = false;
    fake.send = (payload) => fake.sent.push(payload);
    fake.terminate = () => {
      fake.terminated = true;
    };
    handle.wss.emit('connection', fake);
    fake.emit('message', Buffer.from(JSON.stringify({ type: 'attach', seqs: {} })));
    const sentBefore = fake.sent.length;
    fake.bufferedAmount = 16 * 1024 * 1024;
    manager.emit('clipboard-write', { paneId: 'p1', selection: 'c', text: 'slow' });
    assert.equal(fake.terminated, true);
    assert.equal(fake.sent.length, sentBefore);
  } finally {
    await handle.close();
  }
});
