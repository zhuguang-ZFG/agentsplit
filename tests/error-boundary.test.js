import test from 'node:test';
import assert from 'node:assert/strict';
import { installErrorBoundary, normalizeClientError, recentClientErrors } from '../public/src/error-boundary.js';

function fakeTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    listenerCount() {
      return [...listeners.values()].reduce((total, set) => total + set.size, 0);
    },
  };
}

test('error boundary records, dedupes and reports window errors and rejections', () => {
  const target = fakeTarget();
  const seen = [];
  const boundary = installErrorBoundary({
    target,
    onError: (entry) => seen.push(entry),
    dedupeMs: 60000,
    maxEntries: 2,
  });

  target.dispatch('error', { error: new Error('boundary-unique-a'), message: 'ignored', filename: 'app.js' });
  target.dispatch('error', { error: new Error('boundary-unique-a'), message: 'ignored', filename: 'app.js' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'error');
  assert.equal(seen[0].message, 'boundary-unique-a');
  assert.equal(seen[0].source, 'app.js');

  target.dispatch('unhandledrejection', { reason: new Error('boundary-unique-b') });
  target.dispatch('unhandledrejection', { reason: 'boundary-unique-c' });
  assert.equal(seen.length, 3);
  assert.equal(seen[1].kind, 'unhandledrejection');
  assert.equal(seen[2].message, 'boundary-unique-c');

  // Ring buffer keeps only the newest entries.
  const recent = recentClientErrors();
  assert.equal(recent.at(-1).message, 'boundary-unique-c');
  assert.equal(boundary.errors().at(-1).message, 'boundary-unique-c');

  boundary.uninstall();
  assert.equal(target.listenerCount(), 0);
  assert.deepEqual(normalizeClientError('error', '  a\u0000b  '), {
    at: normalizeClientError('error', '  a\u0000b  ').at,
    kind: 'error',
    message: 'a b',
    source: '',
  });
});
