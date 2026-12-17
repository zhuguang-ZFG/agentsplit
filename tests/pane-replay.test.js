import test from 'node:test';
import assert from 'node:assert/strict';
import { PaneManager } from '../src/pane-manager.js';
import { loadRuntime } from '../src/config.js';

test('getReplay resets to the retained buffer when missed chunks were dropped', () => {
  const runtime = loadRuntime({ env: process.env });
  const manager = new PaneManager({
    runtime,
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  try {
    manager.panes.set('p1', {
      seq: 5,
      replay: [
        { seq: 3, data: 'c' },
        { seq: 4, data: 'd' },
        { seq: 5, data: 'e' },
      ],
    });

    // Client last saw seq 1; chunks 2 fell out of the ring buffer.
    assert.deepEqual(manager.getReplay('p1', 1), {
      data: 'cde',
      seq: 5,
      reset: true,
      truncated: true,
    });
    // Client only missed chunks still present: incremental append is safe.
    assert.deepEqual(manager.getReplay('p1', 3), {
      data: 'de',
      seq: 5,
      reset: false,
      truncated: false,
    });
    assert.deepEqual(manager.getReplay('p1', 5), {
      data: '',
      seq: 5,
      reset: false,
      truncated: false,
    });
    assert.deepEqual(manager.getReplay('p1'), {
      data: 'cde',
      seq: 5,
      reset: true,
      truncated: false,
    });
    assert.equal(manager.getReplay('missing', 1), null);
  } finally {
    manager.panes.clear();
    manager.close();
  }
});
