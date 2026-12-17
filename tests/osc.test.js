import test from 'node:test';
import assert from 'node:assert/strict';
import { OscScanner, TERMINAL_COLOR_REPLIES } from '../src/osc.js';

test('parses OSC titles, progress and colour queries split across chunks', () => {
  const scanner = new OscScanner();
  let result = scanner.push('hello \x1b]0;Clau');
  assert.equal(result.title, null);
  assert.equal(scanner.title, '');

  result = scanner.push('de Code\x07world ');
  assert.equal(result.title, 'Claude Code');
  assert.equal(scanner.title, 'Claude Code');

  // OSC 9;4 progress, split right before the BEL.
  result = scanner.push('\x1b]9;4;1;42');
  assert.equal(result.progress, null);
  result = scanner.push('\x07');
  assert.equal(result.progress, '4;1;42');
  assert.equal(scanner.progress, '4;1;42');

  // ST-terminated title.
  result = scanner.push('\x1b]2;✳ Claude Code\x1b\\');
  assert.equal(result.title, '✳ Claude Code');

  // Colour queries.
  result = scanner.push('\x1b]11;?\x07 and \x1b]10;?\x1b\\');
  assert.deepEqual(result.colorQueries, [11, 10]);
  assert.match(TERMINAL_COLOR_REPLIES[10], /^\x1b\]10;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\x07$/);
  assert.match(TERMINAL_COLOR_REPLIES[11], /^\x1b\]11;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\x07$/);
});

test('handles multiple OSC sequences in one chunk and sanitizes control chars', () => {
  const scanner = new OscScanner();
  const result = scanner.push('\x1b]0;one\x07\x1b]9;4;3;0\x07\x1b]0;  two\x00\x07');
  assert.equal(result.title, 'two');
  assert.equal(result.progress, '4;3;0');
  assert.equal(scanner.title, 'two');
});

test('parses OSC 52 clipboard writes with BEL/ST, chunking and large payloads', () => {
  const scanner = new OscScanner();
  const hello = Buffer.from('你好 clipboard', 'utf8').toString('base64');
  let result = scanner.push(`\x1b]52;c;${hello.slice(0, 5)}`);
  assert.deepEqual(result.clipboardWrites, []);
  result = scanner.push(`${hello.slice(5)}\x07`);
  assert.deepEqual(result.clipboardWrites, [{ selection: 'c', text: '你好 clipboard' }]);

  const stPayload = Buffer.from('from-st').toString('base64');
  result = scanner.push(`\x1b]52;;${stPayload}\x1b\\`);
  assert.deepEqual(result.clipboardWrites, [{ selection: 'c', text: 'from-st' }]);

  // Larger than the old 8 KiB pending cap, split across many chunks.
  const big = 'x'.repeat(12000);
  const bigPayload = Buffer.from(big).toString('base64');
  result = scanner.push(`\x1b]52;c;${bigPayload.slice(0, 5000)}`);
  assert.deepEqual(result.clipboardWrites, []);
  result = scanner.push(`${bigPayload.slice(5000)}\x07`);
  assert.equal(result.clipboardWrites.length, 1);
  assert.equal(result.clipboardWrites[0].text, big);

  // Reads are reported separately; other selections, empty/invalid/oversized payloads are ignored.
  result = scanner.push('\x1b]52;c;?\x07');
  assert.deepEqual(result.clipboardReads, [{ selection: 'c' }]);
  result = scanner.push('\x1b]52;p;?\x07');
  assert.deepEqual(result.clipboardReads, []);
  for (const seq of [
    `\x1b]52;p;${hello}\x07`,
    '\x1b]52;c;\x07',
    '\x1b]52;c;not*base64!\x07',
    `\x1b]52;c;${'A'.repeat(96 * 1024 + 4)}\x07`,
  ]) {
    result = scanner.push(seq);
    assert.deepEqual(result.clipboardWrites, [], seq.slice(0, 20));
    assert.deepEqual(result.clipboardReads, [], seq.slice(0, 20));
  }
});

test('non-OSC output and trailing ESC do not leak state', () => {
  const scanner = new OscScanner();
  let result = scanner.push('plain text without sequences');
  assert.equal(result.title, null);
  assert.deepEqual(result.colorQueries, []);

  // Trailing ESC is kept for the next chunk.
  result = scanner.push('\x1b');
  assert.equal(result.title, null);
  result = scanner.push(']0;Codex\x07');
  assert.equal(result.title, 'Codex');

  scanner.reset();
  assert.equal(scanner.title, '');
  assert.equal(scanner.progress, '');
});
