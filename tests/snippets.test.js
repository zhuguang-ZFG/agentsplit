import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SNIPPETS,
  deleteSnippet,
  normalizeSnippet,
  normalizeSnippets,
  readSnippets,
  upsertSnippet,
} from '../src/snippets.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-snippets-'));
  return { dir, file: path.join(dir, 'snippets.json') };
}

test('normalizeSnippet validates fields and sanitizes control characters', () => {
  const snippet = normalizeSnippet({
    title: '  Build  ',
    description: ' run tests\n',
    command: 'npm test\r\n\x00echo done  ',
  });
  assert.match(snippet.id, /^sn_[a-f0-9]{12}$/);
  assert.equal(snippet.title, 'Build');
  assert.equal(snippet.description, 'run tests');
  assert.equal(snippet.command, 'npm test\necho done');
  assert.throws(() => normalizeSnippet({ title: '', command: 'x' }), /标题不能为空/);
  assert.throws(() => normalizeSnippet({ title: 'x', command: '   ' }), /命令不能为空/);
  assert.throws(() => normalizeSnippet({ id: 'bad id', title: 'x', command: 'y' }), /ID 不合法/);
});

test('normalizeSnippets drops malformed/duplicate persisted entries', () => {
  const list = normalizeSnippets({
    snippets: [
      { id: 's1', title: 'A', command: 'echo a' },
      { id: 's1', title: 'Dup', command: 'echo b' },
      { id: 's2', title: '', command: 'bad' },
      { id: 's3', title: 'C', command: 'echo c' },
    ],
  });
  assert.deepEqual(list.map((item) => item.id), ['s1', 's3']);
});

test('upsertSnippet creates, updates, reorders, persists and deleteSnippet removes', async () => {
  const { dir, file } = tempFile();
  try {
    const created = await upsertSnippet(file, { title: 'One', command: 'echo 1' });
    assert.equal(created.snippets.length, 1);
    const second = await upsertSnippet(file, { title: 'Two', command: 'echo 2' });
    assert.equal(second.snippets.length, 2);
    assert.equal(second.snippets[0].title, 'Two');
    const updated = await upsertSnippet(file, { id: created.snippet.id, title: 'One!', command: 'echo 11' });
    assert.equal(updated.snippet.id, created.snippet.id);
    assert.equal(updated.snippet.title, 'One!');
    assert.equal(updated.snippets[0].id, created.snippet.id);
    assert.equal(updated.snippets.length, 2);
    assert.deepEqual(await readSnippets(file), updated.snippets);
    const removed = await deleteSnippet(file, created.snippet.id);
    assert.equal(removed.deleted, created.snippet.id);
    assert.equal(removed.snippets.length, 1);
    await assert.rejects(() => deleteSnippet(file, created.snippet.id), /片段不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertSnippet enforces the snippet limit', async () => {
  const { dir, file } = tempFile();
  try {
    const snippets = Array.from({ length: MAX_SNIPPETS }, (_, index) => ({
      id: `s${index}`,
      title: `T${index}`,
      command: `echo ${index}`,
    }));
    fs.writeFileSync(file, JSON.stringify({ snippets }));
    await assert.rejects(() => upsertSnippet(file, { title: 'Overflow', command: 'x' }), /最多保存/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
