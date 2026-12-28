import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TerminalInputQueue,
  splitTerminalInput,
} from '../public/src/terminal-input-queue.js';

test('splitTerminalInput preserves text and chunk boundaries', () => {
  assert.deepEqual(splitTerminalInput('', 4), []);
  assert.deepEqual(splitTerminalInput('abcdef', 4), ['abcd', 'ef']);
  assert.deepEqual(splitTerminalInput('abcd', 4), ['abcd']);
});

test('TerminalInputQueue queues offline input per pane and drains in order', () => {
  const queue = new TerminalInputQueue({ maxChars: 16, maxChunkChars: 4 });
  queue.enqueue('p1', 'ab');
  queue.enqueue('p2', 'zz');
  queue.enqueue('p1', 'cdef');
  assert.equal(queue.pending('p1'), 6);
  assert.equal(queue.pending('p2'), 2);
  assert.equal(queue.chars, 8);
  const sent = [];
  const result = queue.drain('p1', (chunk) => {
    sent.push(chunk);
    return true;
  });
  assert.deepEqual(result, { sent: 6, remaining: 0, failed: false });
  assert.deepEqual(sent, ['abcd', 'ef']);
  assert.equal(queue.pending('p1'), 0);
  assert.equal(queue.pending('p2'), 2);
  assert.equal(queue.chars, 2);
});

test('TerminalInputQueue retains unsent chunks after a failed send', () => {
  const queue = new TerminalInputQueue({ maxChars: 16, maxChunkChars: 3 });
  queue.enqueue('p1', 'abcdefg');
  const sent = [];
  let attempts = 0;
  const result = queue.drain('p1', (chunk) => {
    attempts += 1;
    if (attempts === 2) return false;
    sent.push(chunk);
    return true;
  });
  assert.deepEqual(sent, ['abc']);
  assert.deepEqual(result, { sent: 3, remaining: 4, failed: true });
  assert.equal(queue.pending('p1'), 4);
  const retried = [];
  assert.deepEqual(
    queue.drain('p1', (chunk) => {
      retried.push(chunk);
      return true;
    }),
    { sent: 4, remaining: 0, failed: false },
  );
  assert.deepEqual(retried, ['def', 'g']);
});

test('TerminalInputQueue rejects the entire unsent batch beyond the bound and reports dropped chars', () => {
  const queue = new TerminalInputQueue({ maxChars: 5 });
  const first = queue.enqueue('p1', 'abc');
  assert.equal(first.dropped, 0);
  const second = queue.enqueue('p1', 'defgh');
  assert.equal(second.dropped, 8);
  assert.equal(queue.pending('p1'), 0);
  let out = '';
  queue.drain('p1', (chunk) => {
    out += chunk;
    return true;
  });
  assert.equal(out, '');
  assert.equal(queue.chars, 0);
});
