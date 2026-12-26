import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { backoffDelayMs, createWebhookOutbox } from '../src/webhook-outbox.js';
import { createWebhookNotifier } from '../src/webhook.js';

const QUIET_LOGGER = { warn() {}, error() {}, info() {} };
const PUBLIC_RESOLVER = async () => [{ address: '93.184.216.34', family: 4 }];
const START = 1_700_000_000_000;

function makeClock(start = START) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
    },
  };
}

async function makeTempOutbox(name = 'webhook-outbox.json') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsplit-outbox-'));
  return {
    dir,
    file: path.join(dir, name),
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

function readEnvelope(file) {
  return fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw));
}

test('backoffDelayMs doubles from the base and caps at maxMs', () => {
  assert.equal(backoffDelayMs(1), 30000);
  assert.equal(backoffDelayMs(2), 60000);
  assert.equal(backoffDelayMs(3), 120000);
  assert.equal(backoffDelayMs(4), 240000);
  assert.equal(backoffDelayMs(5), 300000);
  assert.equal(backoffDelayMs(12), 300000);
  assert.equal(backoffDelayMs(1, { baseMs: 100, maxMs: 1000 }), 100);
  assert.equal(backoffDelayMs(4, { baseMs: 100, maxMs: 1000 }), 800);
  assert.equal(backoffDelayMs(5, { baseMs: 100, maxMs: 1000 }), 1000);
  assert.equal(backoffDelayMs(1, { baseMs: 0, maxMs: 1000 }), 0);
});

test('a failed send is enqueued as pending and a successful drain removes it', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000 });
    await outbox.init();

    const queued = await outbox.enqueue(
      { type: 'agent_idle', paneId: 'p1', title: 'done', body: 'ok' },
      { error: 'HTTP 500', status: 500 },
    );
    assert.equal(queued.queued, true);
    assert.equal(queued.existing, false);
    assert.equal(queued.entry.state, 'pending');
    assert.equal(queued.entry.attempts, 0);
    assert.equal(queued.entry.nextAttemptAt, clock.now());
    assert.equal(queued.entry.lastError, 'HTTP 500');
    assert.equal(queued.entry.lastStatus, 500);
    assert.equal(await outbox.pendingCount(), 1);

    const seen = [];
    const summary = await outbox.drain(async (entry) => {
      seen.push(entry.id);
      return { ok: true, status: 204 };
    });
    assert.deepEqual(summary, { processed: 1, delivered: 1, failed: 0, skipped: 0, dead: 0 });
    assert.deepEqual(seen, [queued.entry.id]);
    assert.equal(await outbox.pendingCount(), 0);
    assert.deepEqual(await outbox.list(), []);

    const envelope = await readEnvelope(file);
    assert.equal(envelope.version, 1);
    assert.deepEqual(envelope.entries, []);
  } finally {
    await cleanup();
  }
});

test('a failed drain increments attempts and schedules the next attempt with backoff', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000, maxMs: 4000 });
    const queued = await outbox.enqueue({ type: 'test', title: 't', body: 'b' });
    const enqueuedAt = clock.now();

    const first = await outbox.drain(async () => ({ ok: false, status: 503, error: 'busy' }));
    assert.equal(first.failed, 1);
    let [entry] = await outbox.list();
    assert.equal(entry.id, queued.entry.id);
    assert.equal(entry.attempts, 1);
    assert.equal(entry.state, 'pending');
    assert.equal(entry.lastError, 'busy');
    assert.equal(entry.lastStatus, 503);
    assert.equal(entry.lastAttemptAt, enqueuedAt);
    assert.equal(entry.nextAttemptAt, enqueuedAt + 1000);

    const notDue = await outbox.drain(async () => {
      throw new Error('must not run before nextAttemptAt');
    });
    assert.equal(notDue.processed, 0);

    clock.advance(1000);
    const second = await outbox.drain(async () => ({ ok: false, error: 'still down' }));
    assert.equal(second.processed, 1);
    [entry] = await outbox.list();
    assert.equal(entry.attempts, 2);
    assert.equal(entry.nextAttemptAt, clock.now() + 2000);
  } finally {
    await cleanup();
  }
});

test('dead-letters an entry after maxAttempts and never drains it again', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 10, maxMs: 20, maxAttempts: 2 });
    const queued = await outbox.enqueue({ type: 'test', title: 't', body: 'dead' });

    const first = await outbox.drain(async () => ({ ok: false, error: 'nope' }));
    assert.equal(first.dead, 0);
    clock.advance(10);
    const second = await outbox.drain(async () => ({ ok: false, error: 'nope' }));
    assert.equal(second.dead, 1);

    const [entry] = await outbox.list();
    assert.equal(entry.id, queued.entry.id);
    assert.equal(entry.attempts, 2);
    assert.equal(entry.state, 'dead');
    assert.equal(await outbox.pendingCount(), 0);

    clock.advance(10_000);
    const later = await outbox.drain(async () => {
      throw new Error('dead entries must not be sent');
    });
    assert.equal(later.processed, 0);

    const purged = await outbox.purgeDead();
    assert.equal(purged.removed, 1);
    assert.deepEqual(await outbox.list(), []);
  } finally {
    await cleanup();
  }
});

test('a skipped send consumes attempts and eventually marks the entry dead', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000, maxMs: 4000, maxAttempts: 2 });
    await outbox.enqueue({ type: 'test', title: 't', body: 'disabled' });

    const skipped = await outbox.drain(async () => ({ ok: false, skipped: true, reason: 'disabled' }));
    assert.equal(skipped.skipped, 1);
    assert.equal(skipped.failed, 0);
    let [entry] = await outbox.list();
    assert.equal(entry.state, 'pending');
    assert.equal(entry.attempts, 1);
    assert.equal(entry.lastError, 'disabled');
    assert.equal(entry.nextAttemptAt, clock.now() + 1000);

    // Not due yet: nothing is processed and the delivered hook is not called.
    let called = 0;
    const early = await outbox.drain(async () => { called += 1; return { ok: true, status: 200 }; });
    assert.equal(early.processed, 0);
    assert.equal(called, 0);

    clock.advance(1000);
    const skippedAgain = await outbox.drain(async () => ({ ok: false, skipped: true, reason: 'disabled' }));
    assert.equal(skippedAgain.skipped, 1);
    assert.equal(skippedAgain.dead, 1);
    [entry] = await outbox.list();
    assert.equal(entry.state, 'dead');
    assert.equal(entry.attempts, entry.maxAttempts);
    assert.equal(await outbox.pendingCount(), 0);
  } finally {
    await cleanup();
  }
});

test('retry revives a dead entry and the next drain succeeds', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 10, maxMs: 20, maxAttempts: 1 });
    const queued = await outbox.enqueue({ type: 'test', title: 't', body: 'retry' });
    await outbox.drain(async () => ({ ok: false, error: 'down' }));

    const retried = await outbox.retry(queued.entry.id);
    assert.equal(retried.retried, true);
    assert.equal(retried.entry.state, 'pending');
    assert.equal(retried.entry.attempts, 0);
    assert.equal(retried.entry.nextAttemptAt, clock.now());

    const summary = await outbox.drain(async () => ({ ok: true, status: 200 }));
    assert.equal(summary.delivered, 1);
    assert.equal(await outbox.pendingCount(), 0);

    const missing = await outbox.retry('whk_missing');
    assert.deepEqual(missing, { retried: false, reason: 'not-found' });
  } finally {
    await cleanup();
  }
});

test('duplicate enqueues reuse the pending or dead entry instead of growing', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 10, maxMs: 20, maxAttempts: 1 });
    const event = { type: 'test', paneId: 'p1', title: 't', body: 'same' };
    const first = await outbox.enqueue(event);
    const duplicate = await outbox.enqueue({ ...event });
    assert.equal(duplicate.queued, true);
    assert.equal(duplicate.existing, true);
    assert.equal(duplicate.entry.id, first.entry.id);
    assert.equal((await outbox.list()).length, 1);

    await outbox.drain(async () => ({ ok: false, error: 'down' }));
    assert.equal((await outbox.list())[0].state, 'dead');
    const deadDuplicate = await outbox.enqueue({ ...event }, { error: 'down', status: 502 });
    assert.equal(deadDuplicate.existing, true);
    assert.equal(deadDuplicate.entry.id, first.entry.id);
    assert.equal(deadDuplicate.entry.state, 'dead');
    assert.equal((await outbox.list()).length, 1);

    const distinct = await outbox.enqueue({ ...event, body: 'other' });
    assert.equal(distinct.existing, false);
    assert.equal((await outbox.list()).length, 2);
  } finally {
    await cleanup();
  }
});

test('maxEntries drops the oldest dead entries first and reports outbox-full', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 10, maxMs: 20, maxAttempts: 1, maxEntries: 2 });
    const a = await outbox.enqueue({ type: 'test', title: 'a' });
    await outbox.drain(async () => ({ ok: false, error: 'down' }));
    clock.advance(5);
    const b = await outbox.enqueue({ type: 'test', title: 'b' });
    await outbox.drain(async () => ({ ok: false, error: 'down' }));
    assert.equal((await outbox.list()).length, 2);

    const c = await outbox.enqueue({ type: 'test', title: 'c' });
    assert.equal(c.queued, true);
    assert.equal(c.existing, false);
    let ids = (await outbox.list()).map((entry) => entry.id);
    assert.deepEqual(ids, [b.entry.id, c.entry.id]);
    assert.equal(ids.includes(a.entry.id), false);

    const d = await outbox.enqueue({ type: 'test', title: 'd' });
    assert.equal(d.queued, true);
    ids = (await outbox.list()).map((entry) => entry.id);
    assert.deepEqual(ids, [c.entry.id, d.entry.id]);
    assert.equal(ids.includes(b.entry.id), false);

    const full = await outbox.enqueue({ type: 'test', title: 'e' });
    assert.deepEqual(full, { queued: false, reason: 'outbox-full' });
    assert.equal((await outbox.list()).length, 2);
  } finally {
    await cleanup();
  }
});

test('entries survive a restart from disk', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const first = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000 });
    const queued = await first.enqueue({ type: 'test', title: 'persisted', body: 'b' }, { error: 'down', status: 500 });
    const envelope = await readEnvelope(file);
    assert.ok(envelope.revision >= 1);

    const second = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000 });
    await second.init();
    const reloaded = await second.list();
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].id, queued.entry.id);
    assert.deepEqual(reloaded[0].event, queued.entry.event);
    assert.equal(reloaded[0].lastError, 'down');
    assert.equal(reloaded[0].lastStatus, 500);

    const summary = await second.drain(async () => ({ ok: true, status: 200 }));
    assert.equal(summary.delivered, 1);

    const third = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000 });
    assert.deepEqual(await third.list(), []);
  } finally {
    await cleanup();
  }
});

test('corrupt outbox files are quarantined without crashing', async () => {
  const { dir, file, cleanup } = await makeTempOutbox();
  try {
    await fs.writeFile(file, '{ not json', 'utf8');
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER });
    await outbox.init();
    assert.deepEqual(await outbox.list(), []);
    const names = await fs.readdir(dir);
    assert.ok(names.some((name) => name.startsWith('webhook-outbox.json.corrupt-')));

    const queued = await outbox.enqueue({ type: 'test', title: 'after corrupt' });
    assert.equal(queued.queued, true);
    assert.equal((await readEnvelope(file)).version, 1);

    const shapeFile = path.join(dir, 'shape.json');
    await fs.writeFile(shapeFile, JSON.stringify({ version: 1, entries: 'nope' }), 'utf8');
    const shape = createWebhookOutbox({ file: shapeFile, logger: QUIET_LOGGER });
    await shape.init();
    assert.deepEqual(await shape.list(), []);
    assert.equal((await shape.enqueue({ type: 'test', title: 'shape' })).queued, true);
  } finally {
    await cleanup();
  }
});

test('concurrent enqueues and drains keep the file parseable', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, baseMs: 1000, maxEntries: 50 });
    await outbox.init();
    const events = Array.from({ length: 12 }, (_, index) => ({
      type: 'test',
      paneId: `p${index}`,
      title: `event-${index}`,
      body: 'body',
    }));
    const drains = Array.from({ length: 4 }, () => outbox.drain(async () => ({ ok: true, status: 200 })));
    await Promise.all([...events.map((event) => outbox.enqueue(event)), ...drains]);

    const envelope = await readEnvelope(file);
    assert.equal(envelope.version, 1);
    assert.ok(Array.isArray(envelope.entries));
    assert.equal(envelope.entries.length, (await outbox.list()).length);

    await outbox.drain(async () => ({ ok: true, status: 200 }));
    const after = await readEnvelope(file);
    assert.equal(after.version, 1);
    assert.ok(Array.isArray(after.entries));
    assert.equal(await outbox.pendingCount(), 0);
  } finally {
    await cleanup();
  }
});

test('stored entries never include URLs, tokens or other secrets', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER });
    const queued = await outbox.enqueue({
      type: 'test',
      title: 't',
      body: 'b',
      webhookUrl: 'https://example.com/hook?token=SUPERSECRET',
      url: 'https://example.com/hook',
      token: 'SUPERSECRET',
      authorization: 'Bearer SUPERSECRET',
    }, { error: 'down', status: 500 });

    const raw = await fs.readFile(file, 'utf8');
    assert.equal(raw.includes('SUPERSECRET'), false);
    assert.equal(raw.includes('example.com'), false);
    const entry = (await readEnvelope(file)).entries[0];
    assert.deepEqual(Object.keys(entry).sort(), [
      'attempts', 'enqueuedAt', 'event', 'id', 'lastAttemptAt', 'lastError',
      'lastStatus', 'maxAttempts', 'nextAttemptAt', 'state',
    ]);
    assert.deepEqual(Object.keys(entry.event).sort(), ['body', 'title', 'type']);
    assert.equal(entry.id, queued.entry.id);
  } finally {
    await cleanup();
  }
});

test('notifier enqueues a failed sendWebhook and drainOutbox retries it', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000 });
    let fail = true;
    let calls = 0;
    const notifier = createWebhookNotifier({
      getConfig: () => ({ webhookEnabled: true, webhookUrl: 'https://example.com/hook', webhookFormat: 'json' }),
      fetchImpl: async () => {
        calls += 1;
        if (fail) throw new Error('network down');
        return { status: 200 };
      },
      resolveHost: PUBLIC_RESOLVER,
      logger: QUIET_LOGGER,
      minIntervalMs: 0,
      outbox,
    });

    const event = { type: 'test', title: 't', body: 'b' };
    const failed = await notifier.notify(event);
    assert.equal(failed.ok, false);
    assert.equal(failed.skipped, undefined);
    assert.equal(await outbox.pendingCount(), 1);
    const [pending] = await outbox.list();
    assert.equal(pending.lastError, 'network down');

    fail = false;
    const drained = await notifier.drainOutbox();
    assert.equal(drained.processed, 1);
    assert.equal(drained.delivered, 1);
    assert.equal(await outbox.pendingCount(), 0);
    assert.deepEqual(await notifier.listOutbox(), []);
    assert.equal(calls, 2);
  } finally {
    await cleanup();
  }
});

test('notifier dedupe does not block outbox retries and drainOutbox is single-flight', async () => {
  const { file, cleanup } = await makeTempOutbox();
  try {
    const clock = makeClock();
    const outbox = createWebhookOutbox({ file, logger: QUIET_LOGGER, now: clock.now, baseMs: 1000 });
    let fail = true;
    let calls = 0;
    const notifier = createWebhookNotifier({
      getConfig: () => ({ webhookEnabled: true, webhookUrl: 'https://example.com/hook' }),
      fetchImpl: async () => {
        calls += 1;
        if (fail) throw new Error('down');
        return { status: 200 };
      },
      resolveHost: PUBLIC_RESOLVER,
      logger: QUIET_LOGGER,
      minIntervalMs: 0,
      outbox,
    });

    const event = { type: 'test', title: 'dedupe', body: 'b' };
    await notifier.notify(event);
    const duplicate = await notifier.notify({ ...event });
    assert.equal(duplicate.skipped, true);
    assert.equal(duplicate.reason, 'duplicate');
    assert.equal(await outbox.pendingCount(), 1);

    await outbox.enqueue({ type: 'test', title: 'second', body: 'b' });
    fail = false;
    calls = 0;
    const [first, second] = await Promise.all([notifier.drainOutbox(), notifier.drainOutbox()]);
    assert.equal(first.processed, 2);
    assert.equal(second.processed, 2);
    assert.equal(calls, 2);
    assert.equal(await outbox.pendingCount(), 0);
  } finally {
    await cleanup();
  }
});

test('notifier without an outbox stays backward compatible', async () => {
  const notifier = createWebhookNotifier({
    getConfig: () => ({ webhookEnabled: true, webhookUrl: 'https://example.com/hook' }),
    fetchImpl: async () => ({ status: 200 }),
    resolveHost: PUBLIC_RESOLVER,
    logger: QUIET_LOGGER,
    minIntervalMs: 0,
  });
  const result = await notifier.notify({ type: 'test', title: 't', body: 'b' });
  assert.equal(result.ok, true);
  assert.deepEqual(await notifier.drainOutbox(), { processed: 0 });
  assert.deepEqual(await notifier.listOutbox(), []);
  assert.deepEqual(await notifier.retryOutbox('whk_missing'), { retried: false, reason: 'no-outbox' });
  assert.deepEqual(await notifier.purgeDeadOutbox(), { removed: 0 });
});
