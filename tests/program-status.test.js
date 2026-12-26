import test from 'node:test';
import assert from 'node:assert/strict';
import { OscScanner } from '../src/osc.js';
import { PROGRAM_STATUS_QUERY_REPLY, parseProgramStatus } from '../src/program-status.js';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';
import { isAvailableAgent } from '../public/src/comparison-target.js';

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

test('parses OSC 7501 root reports, state fields and clear', () => {
  assert.deepEqual(parseProgramStatus('state=working:app=claude-code:progress=42'), {
    type: 'report',
    state: 'working',
    app: 'claude-code',
    kind: null,
    progress: 42,
    title: null,
    message: null,
  });
  assert.deepEqual(
    parseProgramStatus(`state=blocked:kind=permission:app=deploy:msg=${b64('Approve?')}:title=${b64('Deploy')}`),
    {
      type: 'report',
      state: 'blocked',
      app: 'deploy',
      kind: 'permission',
      progress: null,
      title: 'Deploy',
      message: 'Approve?',
    },
  );
  assert.equal(parseProgramStatus('state=idle').state, 'idle');
  assert.equal(parseProgramStatus('state=done').state, 'done');
  assert.equal(parseProgramStatus('state=error').state, 'error');
  assert.deepEqual(parseProgramStatus('state=clear'), { type: 'clear' });
  // Empty id is the root record.
  assert.equal(parseProgramStatus('id=:state=working').state, 'working');
});

test('skips malformed pairs but rejects invalid reports as a whole', () => {
  const report = parseProgramStatus('junk:state=working:unknown=x:bad value=y:state=blocked:kind=question:progress=150');
  assert.equal(report.state, 'blocked');
  assert.equal(report.kind, 'question');
  assert.equal(report.progress, null);
  // Invalid app/kind values are treated as absent, not fatal.
  const partial = parseProgramStatus('state=blocked:kind=bogus:app=bad/value');
  assert.equal(partial.state, 'blocked');
  assert.equal(partial.kind, null);
  assert.equal(partial.app, null);
  // Missing/unknown state, malformed child ids, limits and bad base64 discard the report.
  for (const payload of [
    '',
    'app=claude',
    'state=busy',
    'state=working:id=../root',
    'state=working:id=bad id',
    'state=working:id=child/one',
    'state=working:id=-child',
    `state=working:id=${'a'.repeat(33)}`,
    `state=working:${'k'.repeat(17)}=1`,
    `state=working:msg=${b64('bad\nline')}`,
    'state=working:msg=A',
    `state=working:msg=${b64('x'.repeat(2049))}`,
    `state=working:title=${b64('x'.repeat(193))}`,
    `state=working:${'a'.repeat(4096)}`,
    'state=working:\u0001',
  ]) {
    assert.equal(parseProgramStatus(payload), null, payload.slice(0, 80));
  }
  // Bidi formatting controls are stripped from decoded display text.
  assert.equal(parseProgramStatus(`state=done:msg=${b64('ok\u202e')}`).message, 'ok');
});

test('parses OSC 7501 child sub-records without changing the root shape', () => {
  const child = parseProgramStatus(
    `id=child-1:state=blocked:kind=permission:app=deploy:progress=60:title=${b64('Deploy')}:msg=${b64('Approve?')}`,
  );
  assert.deepEqual(child, {
    type: 'report',
    id: 'child-1',
    state: 'blocked',
    app: 'deploy',
    kind: 'permission',
    progress: 60,
    title: 'Deploy',
    message: 'Approve?',
  });
  assert.deepEqual(parseProgramStatus('state=working:id=child_2'), {
    type: 'report',
    id: 'child_2',
    state: 'working',
    app: null,
    kind: null,
    progress: null,
    title: null,
    message: null,
  });
  // A 32-character id is accepted; the grammar rejects anything longer.
  assert.equal(parseProgramStatus(`state=idle:id=${'a'.repeat(32)}`).id, 'a'.repeat(32));
  assert.deepEqual(parseProgramStatus('id=child:state=clear'), { type: 'clear', id: 'child' });
  // Root reports still carry no id property at all.
  assert.deepEqual(parseProgramStatus('id=:state=clear'), { type: 'clear' });
  assert.equal('id' in parseProgramStatus('state=idle'), false);
  // Child records obey the same limits and state validation as the root.
  assert.equal(parseProgramStatus('id=child:state=busy'), null);
  assert.equal(parseProgramStatus(`id=child:state=working:msg=${b64('bad\nline')}`), null);
  assert.equal(parseProgramStatus(`id=child:state=working:title=${b64('x'.repeat(193))}`), null);
  assert.equal(parseProgramStatus(`id=child:state=working:${'a'.repeat(4096)}`), null);
});

test('OscScanner emits OSC 7501 reports and feature-detection queries across chunks', () => {
  const scanner = new OscScanner();
  let result = scanner.push('x\x1b]7501;state=wor');
  assert.deepEqual(result.programStatuses, []);
  assert.equal(result.programStatusQueries, 0);
  result = scanner.push('king:app=claude\x07');
  assert.equal(result.programStatuses.length, 1);
  assert.equal(result.programStatuses[0].state, 'working');
  assert.equal(result.programStatuses[0].app, 'claude');

  result = scanner.push('\x1b]7501;?\x07\x1b]7501;?\x1b\\\x1b]7501;state=clear\x07');
  assert.equal(result.programStatusQueries, 2);
  assert.deepEqual(result.programStatuses, [{ type: 'clear' }]);
  assert.equal(
    PROGRAM_STATUS_QUERY_REPLY,
    '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\',
  );
});

test('PaneManager tracks child sub-records separately from the root status', async () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({ runtime, processScan: false, herdrBridge: false, logger: { warn() {} } });
  const pane = manager._newPaneRecord({
    id: 'p-child',
    title: 'Test',
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  pane.running = true;
  pane.rootPid = 4322;
  const written = [];
  pane.proc = { write: (data) => written.push(data), kill() {} };
  pane.term = {
    cols: 80,
    rows: 24,
    write(data, callback) {
      callback?.();
    },
    dispose() {},
    registerMarker() {
      return { line: 0, dispose() {} };
    },
    buffer: { active: { baseY: 0, length: 0, cursorX: 0 } },
  };
  manager.panes.set(pane.id, pane);
  try {
    manager._onData(pane, `\x1b]7501;state=working:app=claude-code:progress=50\x07`);
    assert.equal(await waitFor(() => pane.status === 'working'), true);
    manager._onData(pane, `\x1b]7501;id=child1:state=blocked:kind=permission:msg=${b64('Approve?')}\x07`);
    assert.equal(await waitFor(() => pane.programStatusChildren?.size === 1), true);
    assert.equal(pane.programStatus.rawState, 'working');
    let meta = manager._buildMeta(pane);
    assert.equal(meta.programStatus.state, 'working');
    assert.deepEqual(meta.programStatusChildren, [
      { id: 'child1', state: 'blocked', app: null, kind: 'permission', progress: null, title: null, message: 'Approve?' },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pane.status, 'working');
    assert.equal(pane.statusSource, 'program-status');

    // Child updates replace the same record without touching the root.
    manager._onData(pane, '\x1b]7501;id=child1:state=working:progress=30\x07');
    assert.equal(await waitFor(() => manager._buildMeta(pane).programStatusChildren[0]?.state === 'working'), true);
    meta = manager._buildMeta(pane);
    assert.equal(meta.programStatusChildren.length, 1);
    assert.equal(meta.programStatusChildren[0].progress, 30);
    assert.equal(meta.programStatus.state, 'working');

    manager._onData(pane, '\x1b]7501;id=child2:state=idle\x07');
    assert.equal(await waitFor(() => manager._buildMeta(pane).programStatusChildren.length === 2), true);
    manager._onData(pane, '\x1b]7501;id=child1:state=clear\x07');
    assert.equal(await waitFor(() => manager._buildMeta(pane).programStatusChildren.length === 1), true);
    assert.equal(manager._buildMeta(pane).programStatusChildren[0].id, 'child2');
    assert.equal(pane.programStatus.rawState, 'working');

    // The root clear removes both the root record and every child.
    manager._onData(pane, '\x1b]7501;state=clear\x07');
    assert.equal(await waitFor(() => pane.programStatus === null), true);
    assert.equal(pane.programStatusChildren, null);
    assert.deepEqual(manager._buildMeta(pane).programStatusChildren, []);

    // More than 16 children evicts the oldest record.
    for (let i = 0; i < 17; i += 1) {
      manager._onData(pane, `\x1b]7501;id=c${i}:state=working\x07`);
    }
    assert.equal(pane.programStatusChildren.size, 16);
    assert.equal(pane.programStatusChildren.has('c0'), false);
    assert.equal(pane.programStatusChildren.has('c16'), true);
    assert.deepEqual(manager._buildMeta(pane).programStatusChildren.map((child) => child.id).sort(), [
      'c1', 'c10', 'c11', 'c12', 'c13', 'c14', 'c15', 'c16', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9',
    ]);

    // A shell prompt clears transient root state and its children together.
    manager._onData(pane, '\x1b]7501;state=working:app=claude-code\x07');
    manager._onData(pane, '\x1b]7501;id=child3:state=blocked\x07');
    assert.equal(pane.programStatus.rawState, 'working');
    // Root reports keep unrelated children; child3 evicts the oldest at the cap.
    assert.equal(pane.programStatusChildren.size, 16);
    assert.equal(pane.programStatusChildren.has('child3'), true);
    assert.equal(pane.programStatusChildren.has('c1'), false);
    manager._handleHeadlessCommandMark(pane, { kind: 'A' });
    assert.equal(await waitFor(() => pane.programStatus === null), true);
    assert.equal(pane.programStatusChildren, null);
    assert.deepEqual(manager._buildMeta(pane).programStatusChildren, []);

    // Fresh and exited panes never inherit stale child records.
    const fresh = manager._newPaneRecord({
      id: 'p-fresh',
      title: 'Fresh',
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
    });
    assert.equal(fresh.programStatusChildren, undefined);
    assert.deepEqual(manager._buildMeta(fresh).programStatusChildren, []);
    fresh.programStatusChildren = new Map([['stale', { id: 'stale', receivedAt: 1 }]]);
    fresh.quickExitRetried = true;
    manager._onExit(fresh, { exitCode: 0 }, null);
    assert.equal(fresh.programStatusChildren, null);
    assert.deepEqual(manager._buildMeta(fresh).programStatusChildren, []);
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('PaneManager applies OSC 7501 status above screen detection and clears on prompt', async () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({ runtime, processScan: false, herdrBridge: false, logger: { warn() {} } });
  const pane = manager._newPaneRecord({
    id: 'p1',
    title: 'Test',
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  pane.running = true;
  pane.rootPid = 4321;
  const written = [];
  pane.proc = { write: (data) => written.push(data), kill() {} };
  pane.term = {
    cols: 80,
    rows: 24,
    write(data, callback) {
      callback?.();
    },
    dispose() {},
    registerMarker() {
      return { line: 0, dispose() {} };
    },
    buffer: { active: { baseY: 0, length: 0, cursorX: 0 } },
  };
  manager.panes.set(pane.id, pane);
  try {
    manager._onData(
      pane,
      `\x1b]7501;state=working:app=claude-code:progress=50:msg=${b64('reading files')}\x07`,
    );
    assert.equal(await waitFor(() => pane.status === 'working' && pane.identity.agentId === 'claude'), true);
    assert.equal(pane.identity.source, 'program-status');
    assert.equal(pane.statusSource, 'program-status');
    assert.equal(pane.statusMessage, 'reading files');
    const meta = manager._buildMeta(pane);
    assert.equal(meta.programStatus.state, 'working');
    assert.equal(meta.programStatus.progress, 50);
    assert.equal(meta.programStatus.app, 'claude-code');

    manager._onData(pane, '\x1b]7501;?\x07');
    assert.equal(written.filter((item) => item === PROGRAM_STATUS_QUERY_REPLY).length, 1);

    manager._onData(pane, `\x1b]7501;state=blocked:kind=question:app=claude-code:msg=${b64('Approve?')}\x07`);
    assert.equal(await waitFor(() => pane.status === 'blocked'), true);
    assert.equal(pane.statusMessage, 'Approve?');

    // A new shell prompt drops transient working/blocked reports.
    manager._handleHeadlessCommandMark(pane, { kind: 'A' });
    assert.equal(await waitFor(() => pane.programStatus === null), true);
    assert.equal(await waitFor(() => pane.status === 'idle'), true);

    // done/error records survive a shell prompt until replaced or cleared.
    manager._onData(pane, `\x1b]7501;state=done:app=claude-code:msg=${b64('finished')}\x07`);
    assert.equal(await waitFor(() => pane.programStatus?.rawState === 'done'), true);
    assert.equal(await waitFor(() => pane.status === 'idle' && pane.statusSource === 'program-status'), true);
    manager._handleHeadlessCommandMark(pane, { kind: 'A' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pane.programStatus?.rawState, 'done');

    manager._onData(pane, '\x1b]7501;state=clear\x07');
    assert.equal(await waitFor(() => pane.programStatus === null), true);
    assert.equal(await waitFor(() => pane.statusSource === 'shell'), true);
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('PaneManager delegation claim blocks concurrent callers until the pane leaves idle', async () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({ runtime, processScan: false, herdrBridge: false, logger: { warn() {} } });
  const pane = manager._newPaneRecord({
    id: 'p1', title: 'Test', cwd: process.cwd(), cols: 80, rows: 24, requestedAdapterId: 'shell',
  });
  pane.running = true;
  pane.rootPid = 4321;
  pane.proc = { write() {}, kill() {} };
  pane.term = {
    cols: 80,
    rows: 24,
    write(data, callback) {
      callback?.();
    },
    dispose() {},
    registerMarker() {
      return { line: 0, dispose() {} };
    },
    buffer: { active: { baseY: 0, length: 0, cursorX: 0 } },
  };
  manager.panes.set(pane.id, pane);
  try {
    manager._onData(pane, '\x1b]7501;state=idle:app=claude-code\x07');
    assert.equal(await waitFor(() => pane.status === 'idle' && pane.identity.agentId === 'claude'), true);
    const initial = manager._buildMeta(pane);
    assert.equal(Number.isInteger(initial.programStatus.updatedAt) && initial.programStatus.updatedAt > 0, true);
    assert.equal(isAvailableAgent(initial), true);
    assert.equal(initial.delegatePending, false);

    assert.equal(manager.claimIdleAgent('p1'), true);
    const claimed = manager._buildMeta(pane);
    assert.equal(claimed.delegatePending, true);
    assert.equal(isAvailableAgent(claimed), false);
    assert.equal(manager.claimIdleAgent('p1'), false, 'a claimed pane cannot be claimed again');

    // Leaving idle releases the claim so the pane becomes targetable again.
    manager._setStatus(pane, 'working', 'program-status', null, true);
    assert.equal(manager._buildMeta(pane).delegatePending, false);
    manager._setStatus(pane, 'idle', 'program-status', null, false);
    assert.equal(isAvailableAgent(manager._buildMeta(pane)), true);

    // An expired claim (pane never started working) also releases itself.
    assert.equal(manager.claimIdleAgent('p1', { ttlMs: 100 }), true);
    assert.equal(manager._buildMeta(pane).delegatePending, true);
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(manager._buildMeta(pane).delegatePending, false);
    assert.equal(isAvailableAgent(manager._buildMeta(pane)), true);
  } finally {
    manager.panes.clear();
    manager.close();
  }
});

test('PaneManager._scheduleEval keeps the earliest pending evaluation', async () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({ runtime, processScan: false, herdrBridge: false, logger: { warn() {} } });
  const pane = manager._newPaneRecord({
    id: 'p1', title: 'Test', cwd: process.cwd(), cols: 80, rows: 24, requestedAdapterId: 'shell',
  });
  manager.panes.set(pane.id, pane);
  const evaluated = [];
  manager._evaluatePane = () => {
    evaluated.push(Date.now());
  };
  try {
    manager._scheduleEval(pane, 60);
    const started = Date.now();
    manager._scheduleEval(pane, 0);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(evaluated.length, 1);
    assert.ok(evaluated[0] - started < 45, `immediate eval was delayed ${evaluated[0] - started}ms`);

    // A later, longer request must not delay an already scheduled immediate eval.
    manager._scheduleEval(pane, 0);
    manager._scheduleEval(pane, 60);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(evaluated.length, 2);
  } finally {
    manager.panes.clear();
    manager.close();
  }
});
