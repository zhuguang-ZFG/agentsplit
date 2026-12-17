import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNotificationPayload } from '../src/notification.js';

test('normalizeNotificationPayload sanitizes strings and validates pane ids', () => {
  const payload = normalizeNotificationPayload({
    title: 't'.repeat(200),
    body: 'b'.repeat(700),
    paneId: 'p12',
    silent: true,
  });
  assert.equal(payload.title.length, 120);
  assert.equal(payload.body.length, 500);
  assert.equal(payload.paneId, 'p12');
  assert.equal(payload.silent, true);

  assert.deepEqual(normalizeNotificationPayload(null), {
    title: 'AgentSplit',
    body: '',
    paneId: '',
    silent: false,
  });
  assert.equal(normalizeNotificationPayload({ paneId: 'p1; rm -rf /' }).paneId, '');
  assert.equal(normalizeNotificationPayload({ paneId: 'pane1' }).paneId, '');
  assert.equal(normalizeNotificationPayload({ paneId: 'p1234567' }).paneId, '');
  assert.equal(normalizeNotificationPayload({ silent: 'yes' }).silent, false);
});
