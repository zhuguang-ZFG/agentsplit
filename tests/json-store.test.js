import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJsonStore } from '../src/store/json-store.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-jsonstore-'));
}

test('JsonStore reads defaults when missing and persists atomic writes', async () => {
  const file = path.join(tempDir(), 'state.json');
  const store = createJsonStore({
    file, version: 2,
    defaults: { items: [] },
    validate: (d) => ({ ...d, items: Array.isArray(d.items) ? d.items : [] }),
  });
  assert.deepEqual(await store.read(), { version: 2, items: [] });
  await store.write({ items: [1, 2] });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.version, 2);
  assert.deepEqual((await store.read()).items, [1, 2]);
});

test('JsonStore serializes concurrent updates without losing entries', async () => {
  const file = path.join(tempDir(), 'counter.json');
  const store = createJsonStore({ file, version: 1, defaults: { n: 0, list: [] }, validate: (d) => d });
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.update((current) => {
    current.n += 1;
    current.list.push(i);
    return current;
  })));
  const final = await store.read();
  assert.equal(final.n, 25);
  assert.equal(final.list.length, 25);
});

test('JsonStore runs migrations in order and writes backup before upgrade', async () => {
  const file = path.join(tempDir(), 'migrate.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, name: 'abc' }));
  const store = createJsonStore({
    file, version: 3, defaults: { name: '' },
    migrations: {
      1: (d) => ({ ...d, name: d.name.toUpperCase() }),
      2: (d) => ({ ...d, extra: true }),
    },
    validate: (d) => d,
  });
  const data = await store.read();
  assert.equal(data.version, 3);
  assert.equal(data.name, 'ABC');
  assert.equal(data.extra, true);
  await store.update((current) => ({ ...current, name: 'DONE' }));
  assert.ok(fs.existsSync(`${file}.bak-v1`));
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak-v1`, 'utf8')).name, 'abc');
});

test('JsonStore quarantines corrupt JSON and rejects data from newer schema version', async () => {
  const file = path.join(tempDir(), 'corrupt.json');
  fs.writeFileSync(file, '{broken json');
  const store = createJsonStore({ file, version: 1, defaults: { items: ['fallback'] }, validate: (d) => d });
  const data = await store.read();
  assert.deepEqual(data.items, ['fallback']);
  assert.ok(fs.readdirSync(path.dirname(file)).some((name) => name.includes('.corrupt-')));

  fs.writeFileSync(file, JSON.stringify({ version: 99, items: [] }));
  await assert.rejects(() => store.read(), (err) => err.code === 'STORE_VERSION_AHEAD');
});
