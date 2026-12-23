import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import headless from '@xterm/headless';
import {
  saveEmbitProjectCredential, clearEmbitProjectCredential, secureEmbitProjectCredential,
  copyEmbitProjectCredential, embitProjectHome,
} from '../src/embit.js';
import { splitTerminalInput, TerminalInputQueue } from '../public/src/terminal-input-queue.js';
import { serializeTerminalSnapshot } from '../src/terminal-snapshot.js';
import { parsePullRequestDiff } from '../public/src/pr-diff.js';

function credentialFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-credential-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, 'embit-agent.cmd');
  fs.writeFileSync(executable, '');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const env = { EMBIT_HOME: path.join(root, 'state') };
  const home = embitProjectHome(executable, project, env);
  const read = (cwd = project) => {
    const file = path.join(embitProjectHome(executable, cwd, env), 'credentials.json');
    if (!fs.existsSync(file)) return {};
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data.storage ? JSON.parse(Buffer.from(data.ciphertext, 'base64').toString()) : data;
  };
  // Synthetic codec only exercises async persistence, never actual user credentials.
  const credentialCrypto = {
    async protect(text) { await Promise.resolve(); return Buffer.from(text).toString('base64'); },
    async unprotect(text) { await Promise.resolve(); return Buffer.from(text, 'base64').toString(); },
  };
  const save = (apiKeyEnv, apiKey, options = {}) => saveEmbitProjectCredential(executable, project, env,
    { apiKeyEnv, apiKey, credentialStore: 'file', credentialCrypto, ...options });
  return { root, executable, project, env, home, read, save, credentialCrypto };
}

for (const storage of ['file', 'windows-dpapi']) {
  test('concurrent Embit credential saves preserve all keys in ' + storage, async (t) => {
    const ctx = credentialFixture(t);
    await Promise.all([
      ctx.save('FIRST_KEY', 'synthetic-first', { credentialStore: storage }),
      ctx.save('SECOND_KEY', 'synthetic-second', { credentialStore: storage }),
    ]);
    assert.deepEqual(ctx.read(), { FIRST_KEY: 'synthetic-first', SECOND_KEY: 'synthetic-second' });
  });
}

test('Embit save and clear serialize the full mutation and release the lock on failure', async (t) => {
  const ctx = credentialFixture(t);
  await ctx.save('FIRST_KEY', 'old');
  await Promise.all([
    ctx.save('SECOND_KEY', 'new'),
    clearEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, { apiKeyEnv: 'FIRST_KEY' }),
  ]);
  assert.deepEqual(ctx.read(), { SECOND_KEY: 'new' });
  const failed = ctx.save('THIRD_KEY', 'failed', { credentialStore: 'windows-dpapi',
    credentialCrypto: { ...ctx.credentialCrypto, protect() { throw new Error('synthetic failure'); } } });
  const succeeds = ctx.save('FOURTH_KEY', 'kept');
  await assert.rejects(failed, (err) => err.code === 'CREDENTIAL_WRITE_FAILED');
  await succeeds;
  assert.deepEqual(ctx.read(), { SECOND_KEY: 'new', FOURTH_KEY: 'kept' });
});

test('Embit migration and copy share the destination mutation queue with saves', async (t) => {
  const ctx = credentialFixture(t);
  await ctx.save('FIRST_KEY', 'first');
  await Promise.all([
    secureEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, { credentialCrypto: ctx.credentialCrypto }),
    ctx.save('SECOND_KEY', 'second', { credentialStore: undefined }),
  ]);
  assert.deepEqual(ctx.read(), { FIRST_KEY: 'first', SECOND_KEY: 'second' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.home, 'credentials.json'), 'utf8')).storage, 'windows-dpapi');
  const destination = path.join(ctx.root, 'destination');
  fs.mkdirSync(destination);
  await Promise.all([
    copyEmbitProjectCredential({ agentExecutable: ctx.executable, fromCwd: ctx.project,
      toCwd: destination, env: ctx.env, apiKeyEnv: 'FIRST_KEY', credentialStore: 'file', credentialCrypto: ctx.credentialCrypto }),
    saveEmbitProjectCredential(ctx.executable, destination, ctx.env,
      { apiKeyEnv: 'THIRD_KEY', apiKey: 'third', credentialStore: 'file' }),
  ]);
  assert.deepEqual(ctx.read(destination), { FIRST_KEY: 'first', THIRD_KEY: 'third' });
});

function wireText(chunks) {
  return Buffer.concat(chunks.map(chunk => Buffer.from(JSON.parse(JSON.stringify(chunk)), 'utf8'))).toString('utf8');
}

for (const size of [1, 2, 3, 128 * 1024]) {
  test('terminal input survives per-message UTF-8 encoding with chunk size ' + size, () => {
    const text = 'x'.repeat(size - 1) + '😀𠮷e\u0301😀end';
    assert.equal(wireText(splitTerminalInput(text, size)), text);
    const queue = new TerminalInputQueue({ maxChunkChars: size });
    queue.enqueue('p', text);
    const chunks = [];
    let calls = 0;
    queue.drain('p', chunk => { if (++calls === 2) return false; chunks.push(chunk); return true; });
    queue.drain('p', chunk => { chunks.push(chunk); return true; });
    assert.equal(wireText(chunks), text);
    assert.equal(queue.chars, 0);
  });
}

test('terminal queue drops complete Unicode code points at its capacity boundary', () => {
  const queue = new TerminalInputQueue({ maxChars: 4, maxChunkChars: 1 });
  assert.deepEqual(queue.enqueue('p', 'x😀abc'), { queued: 3, dropped: 3, pending: 3 });
  const chunks = [];
  queue.drain('p', chunk => chunks.push(chunk));
  assert.equal(wireText(chunks), 'abc');
  assert.equal(queue.chars, 0);
  const tiny = new TerminalInputQueue({ maxChars: 1 });
  assert.equal(tiny.enqueue('p', '😀').pending, 0);
  assert.equal(tiny.chars, 0);
});

const write = (term, text) => new Promise(resolve => term.write(text, resolve));
const screen = term => Array.from({ length: term.rows }, (_, y) =>
  term.buffer.active.getLine(term.buffer.active.baseY + y)?.translateToString(true));

for (const fixture of [
  { name: 'ASCII', prefix: 'ABCDE' },
  { name: 'wide glyph', prefix: 'ABC界' },
  { name: 'combining glyph', prefix: 'ABCDE\u0301' },
  { name: 'styled space', prefix: 'ABCD\x1b[31;44m ' },
  { name: 'insert mode', prefix: 'ABCDE\x1b[4h' },
  { name: 'alternate screen', prefix: '\x1b[?1049hABCDE' },
  { name: 'scrolled bottom row', prefix: 'one\r\ntwo\r\nABCDE' },
]) {
  test('snapshot preserves pending wrap for ' + fixture.name, async (t) => {
    const original = new headless.Terminal({ cols: 5, rows: 3, scrollback: 20, allowProposedApi: true });
    const restored = new headless.Terminal({ cols: 5, rows: 3, scrollback: 20, allowProposedApi: true });
    t.after(() => { original.dispose(); restored.dispose(); });
    await write(original, fixture.prefix);
    assert.equal(original.buffer.active.cursorX, 5);
    await write(restored, serializeTerminalSnapshot(original));
    assert.deepEqual(screen(restored), screen(original));
    assert.equal(restored.buffer.active.cursorX, original.buffer.active.cursorX);
    assert.equal(restored.modes.insertMode, original.modes.insertMode);
    await write(original, '\x1b[0mZ');
    await write(restored, '\x1b[0mZ');
    assert.deepEqual(screen(restored), screen(original));
    assert.equal(restored.buffer.active.cursorX, original.buffer.active.cursorX);
    assert.equal(restored.buffer.active.cursorY, original.buffer.active.cursorY);
  });
}

test('PR diff hunk content cannot become a file header or corrupt subsequent comment anchors', () => {
  const diff = [
    'diff --git a/test.js b/test.js', '--- a/test.js', '+++ b/test.js', '@@ -1 +1,3 @@',
    ' let counter = 0;', '+++ counter;', '+console.log(counter);',
    '@@ -10 +12 @@', '-old;', '+new;',
    'diff --git a/query.sql b/query.sql', '--- a/query.sql', '+++ b/query.sql', '@@ -1,2 +1 @@',
    '--- comment', ' SELECT 1;', '',
  ].join('\n');
  const blocks = parsePullRequestDiff(diff);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].file, 'test.js');
  assert.deepEqual(blocks[0].lines.filter(line => line.type === 'add').map(line =>
    [line.file, line.line, line.rawCode, line.side]), [
    ['test.js', 2, '++ counter;', 'RIGHT'], ['test.js', 3, 'console.log(counter);', 'RIGHT'],
    ['test.js', 12, 'new;', 'RIGHT'],
  ]);
  assert.equal(blocks[1].file, 'query.sql');
  const deletion = blocks[1].lines.find(line => line.type === 'del');
  assert.deepEqual([deletion.file, deletion.line, deletion.rawCode, deletion.side], ['query.sql', 1, '-- comment', 'LEFT']);
  const context = blocks[1].lines.find(line => line.type === 'ctx');
  assert.deepEqual([context.oldLine, context.newLine], [2, 1]);
});
