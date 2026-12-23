import test from 'node:test';
import assert from 'node:assert/strict';
import { PendingOutputStore } from '../public/src/pending-output.js';

test('PendingOutputStore keeps bounded chunks per pane and preserves order', () => {
  const store = new PendingOutputStore({ maxChars: 8 });
  store.append('p1', 'aaaa');
  store.append('p1', 'bbbb');
  store.append('p2', 'zz');
  store.append('p1', 'cccc');
  assert.equal(store.size, 2);
  assert.deepEqual(store.takeChunks('p1'), ['bbbb', 'cccc']);
  assert.deepEqual(store.takeChunks('p1'), []);
  assert.deepEqual(store.takeChunks('p2'), ['zz']);
  assert.equal(store.size, 0);
});

test('PendingOutputStore trims an oversized single chunk to its newest tail', () => {
  const store = new PendingOutputStore({ maxChars: 4 });
  store.append('p1', '123456');
  assert.deepEqual(store.takeChunks('p1'), ['3456']);
});

test('PendingOutputStore trims without splitting surrogate pairs', () => {
  const keepWhole = new PendingOutputStore({ maxChars: 3 });
  keepWhole.append('p1', 'AB😀C');
  assert.deepEqual(keepWhole.takeChunks('p1'), ['😀C']);

  const skipBroken = new PendingOutputStore({ maxChars: 2 });
  skipBroken.append('p1', 'AB😀C');
  assert.deepEqual(skipBroken.takeChunks('p1'), ['C']);

  const tooSmall = new PendingOutputStore({ maxChars: 1 });
  tooSmall.append('p1', '😀');
  assert.deepEqual(tooSmall.takeChunks('p1'), []);
});

test('PendingOutputStore clear and delete drop buffered data', () => {
  const store = new PendingOutputStore({ maxChars: 32 });
  store.append('p1', 'one');
  store.append('p2', 'two');
  assert.equal(store.delete('p1'), true);
  assert.equal(store.delete('p1'), false);
  assert.deepEqual(store.takeChunks('p2'), ['two']);
  store.append('p3', 'x');
  store.clear();
  assert.equal(store.size, 0);
});
