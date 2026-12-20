import test from 'node:test';
import assert from 'node:assert/strict';
import { OscScanner } from '../src/osc.js';
import { PROGRAM_STATUS_QUERY_REPLY, parseProgramStatus } from '../src/program-status.js';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';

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
  // Missing/unknown state, non-root ids, limits and bad base64 discard the report.
  for (const payload of [
    '',
    'app=claude',
    'state=busy',
    'state=working:id=child',
    'state=working:id=../root',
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
