import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createMagpieManager, updateMagpieProvider } from '../src/magpie.js';

function fixture(t, options = {}) {
  const { env: extraEnv, ...managerOptions } = options;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-magpie-regression-'));
  const executable = path.join(root, 'magpie.exe');
  fs.writeFileSync(executable, '');
  const state = { ready: false, children: [] };
  const logFile = path.join(root, 'magpie.log');
  const manager = createMagpieManager({
    env: { AGENTSPLIT_MAGPIE: executable, AGENTSPLIT_MAGPIE_WEB: '0', ...extraEnv },
    platform: 'win32', repoRoot: root, resourcesPath: root, logFile,
    probeCacheMs: 0, timeoutMs: 1000, restartDelaysMs: [10],
    fetchImpl: async () => {
      if (!state.ready) throw new Error('Connection refused');
      return { ok: true, json: async () => ({ data: [] }) };
    },
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { state.ready = false; child.emit('exit', 0, null); return true; };
      state.children.push(child);
      state.ready = true;
      return child;
    },
    ...managerOptions,
  });
  t.after(() => { manager.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, executable, logFile, state, manager };
}

test('Magpie assembles split secrets before exposing or persisting log lines', async (t) => {
  const { manager, state, logFile } = fixture(t);
  await manager.start();
  const { stdout, stderr } = state.children[0];
  // Separate streams must not splice their incomplete lines together.
  stdout.write('Authorization: Bear');
  stderr.write('api_');
  stdout.write('er synthetic-bearer-secret');
  stderr.write('key=synthetic-api-secret\n');
  assert.equal(manager.getLogs().lines.some((line) => line.includes('synthetic-bearer-secret')), false);
  stdout.write('\r'); stdout.write('\n');
  stdout.write('http://127.0.0.1/?'); stdout.write('k=synthetic-web-secret\n');
  stderr.write('password=synthetic-eof-secret');
  const ended = once(stderr, 'end');
  stderr.end();
  await ended;
  const logged = manager.getLogs().lines.join('\n');
  const persisted = fs.readFileSync(logFile, 'utf8');
  for (const text of [logged, persisted]) {
    assert.doesNotMatch(text, /synthetic-(?:bearer|api|web|eof)-secret/);
    assert.match(text, /Bearer <redacted>/);
    assert.match(text, /api_key=<redacted>/);
    assert.match(text, /password=<redacted>/);
  }
});

test('Magpie waits for the complete web address and preserves split UTF-8', async (t) => {
  const { manager, state } = fixture(t);
  await manager.start();
  const { stdout } = state.children[0];
  const prefix = Buffer.from('喜鹊 magpie web on http://127.0.0.1:');
  stdout.write(prefix.subarray(0, 1)); stdout.write(prefix.subarray(1));
  assert.equal((await manager.status()).webUrl, null);
  stdout.write('60001/?k=synthetic-web-token');
  assert.equal((await manager.status()).webUrl, null);
  stdout.end('\n');
  assert.equal((await manager.status()).webUrl, 'http://127.0.0.1:60001/?k=synthetic-web-token');
  assert.match(manager.getLogs().lines.join('\n'), /喜鹊/);
});

test('Magpie discards oversized incomplete lines without exposing secret continuations', async (t) => {
  const { manager, state } = fixture(t);
  await manager.start();
  const { stdout } = state.children[0];
  stdout.write('Authorization: Bearer ' + 'x'.repeat(128 * 1024));
  stdout.write('synthetic-tail-secret\nnext ordinary line\n');
  const logs = manager.getLogs().lines.join('\n');
  assert.doesNotMatch(logs, /synthetic-tail-secret/);
  assert.match(logs, /next ordinary line/);
});

test('invalid replacement Magpie keys cause no provider writes', async (t) => {
  const { executable, root } = fixture(t);
  const config = path.join(root, 'config', 'magpie');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'providers.json'), JSON.stringify({ providers: [
    { id: 'sample', name: 'Old', chat: 'https://old.example', key: 'old-key' },
  ] }));
  for (const apiKey of ['invalid key', 'x'.repeat(513)]) {
    const calls = [];
    await assert.rejects(updateMagpieProvider({
      id: 'sample', name: 'Changed', baseUrl: 'https://new.example', models: ['new-model'], apiKey,
      env: { AGENTSPLIT_MAGPIE: executable, XDG_CONFIG_HOME: path.dirname(config) },
      run: async (_command, args) => { calls.push(args); return { stdout: '', stderr: '' }; },
    }), (err) => err.code === 'INVALID_API_KEY');
    assert.deepEqual(calls, []);
  }
});

for (const cancel of [null, 'stop', 'dispose']) {
  test(`Magpie handles a crash in the final startup probe${cancel ? ` followed by ${cancel}` : ''}`, async (t) => {
    let ctx, probes = 0;
    ctx = fixture(t, { fetchImpl: async () => {
      probes += 1;
      if (probes === 3) {
        ctx.state.ready = false;
        ctx.state.children[0].emit('exit', 1, null);
      }
      if (!ctx.state.ready) throw new Error('Connection refused');
      return { ok: true, json: async () => ({ data: [] }) };
    } });
    await assert.rejects(ctx.manager.start(), (err) => err.code === 'MAGPIE_START_FAILED');
    if (cancel) await ctx.manager[cancel]();
    const deadline = Date.now() + 2000;
    while (!cancel && ctx.state.children.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (cancel) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(ctx.state.children.length, cancel ? 1 : 2);
    if (!cancel) {
      const status = await ctx.manager.status();
      assert.equal(status.running, true);
      assert.equal(status.restartCount, 1);
    }
  });
}

test('Magpie restarts if the child crashes while waiting for its web address', async (t) => {
  let ctx, crashScheduled = false;
  ctx = fixture(t, {
    env: { AGENTSPLIT_MAGPIE_WEB: '1' },
    fetchImpl: async () => {
      if (!ctx.state.ready) throw new Error('Connection refused');
      if (ctx.state.children.length === 1 && !crashScheduled) {
        crashScheduled = true;
        setTimeout(() => {
          ctx.state.ready = false;
          ctx.state.children[0].emit('exit', 1, null);
        }, 10);
      } else if (ctx.state.children.length === 2) {
        ctx.state.children[1].stdout.write('magpie web on http://127.0.0.1:60001/\n');
      }
      return { ok: true, json: async () => ({ data: [] }) };
    },
  });
  await assert.rejects(ctx.manager.start(), (err) => err.code === 'MAGPIE_START_FAILED');
  const deadline = Date.now() + 2000;
  while (ctx.state.children.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(ctx.state.children.length, 2);
  assert.equal((await ctx.manager.status()).running, true);
});
