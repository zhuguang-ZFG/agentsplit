import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJsonStore, JsonStoreError } from '../src/index.js';

interface CounterDoc {
  version?: number;
  count: number;
  label?: string;
}

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsplit-persistence-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('@agentsplit/persistence JsonStore', () => {
  it('reads defaults, writes atomically, and stamps the schema version', async () => {
    const file = path.join(dir, 'counter.json');
    const store = createJsonStore<CounterDoc>({
      file,
      version: 2,
      defaults: () => ({ count: 0 }),
      validate: (value) => {
        const input = value as Partial<CounterDoc>;
        if (!Number.isInteger(input.count) || Number(input.count) < 0) throw new Error('invalid count');
        return { version: input.version, count: Number(input.count), label: input.label };
      },
    });
    await expect(store.read()).resolves.toEqual({ count: 0, version: 2 });
    await store.write({ count: 3, label: 'first' });
    await expect(store.read()).resolves.toEqual({ count: 3, label: 'first', version: 2 });
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as CounterDoc;
    expect(raw.version).toBe(2);
  });

  it('serializes concurrent updates without losing changes', async () => {
    const store = createJsonStore<CounterDoc>({
      file: path.join(dir, 'counter.json'),
      version: 1,
      defaults: () => ({ count: 0 }),
    });
    await Promise.all(Array.from({ length: 20 }, () => store.update((current) => ({ count: current.count + 1 }))));
    await expect(store.read()).resolves.toEqual({ count: 20, version: 1 });
  });

  it('runs version migrations and persists the migrated document', async () => {
    const file = path.join(dir, 'migrate.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, oldCount: 4 }), 'utf8');
    const store = createJsonStore<CounterDoc>({
      file,
      version: 2,
      defaults: () => ({ count: 0 }),
      migrations: {
        1: (data) => {
          const input = data as { oldCount?: number };
          return { count: Number(input.oldCount ?? 0) };
        },
      },
    });
    await expect(store.read()).resolves.toEqual({ count: 4, version: 2 });
    const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as CounterDoc;
    expect(persisted).toEqual({ count: 4, version: 2 });
  });

  it('quarantines corrupt files instead of overwriting them', async () => {
    const file = path.join(dir, 'corrupt.json');
    await fs.writeFile(file, '{ broken', 'utf8');
    const store = createJsonStore<CounterDoc>({
      file,
      version: 1,
      defaults: () => ({ count: 1 }),
    });
    await expect(store.read()).resolves.toEqual({ count: 1, version: 1 });
    const entries = await fs.readdir(dir);
    expect(entries.some((name) => name.startsWith('corrupt.json.corrupt-'))).toBe(true);
  });

  it('rejects invalid writes without replacing the previous document', async () => {
    const file = path.join(dir, 'safe.json');
    const store = createJsonStore<CounterDoc>({
      file,
      version: 1,
      defaults: () => ({ count: 0 }),
      validate: (value) => {
        const input = value as Partial<CounterDoc>;
        if (!Number.isInteger(input.count) || Number(input.count) < 0) throw new Error('invalid count');
        return { version: input.version, count: Number(input.count) };
      },
    });
    await store.write({ count: 2 });
    await expect(store.write({ count: -1 })).rejects.toThrow('invalid count');
    await expect(store.read()).resolves.toEqual({ count: 2, version: 1 });
  });

  it('rejects documents above the byte limit', async () => {
    const store = createJsonStore<CounterDoc>({
      file: path.join(dir, 'big.json'),
      version: 1,
      defaults: () => ({ count: 0 }),
      maxBytes: 20,
    });
    await expect(store.write({ count: 1, label: 'x'.repeat(100) })).rejects.toMatchObject({
      code: 'STORE_TOO_LARGE',
      status: 413,
    } satisfies Partial<JsonStoreError>);
  });
});
