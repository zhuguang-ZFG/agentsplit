import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouteTable } from '../src/route-table.js';

function makeRes() {
  return {
    statusCode: 0,
    payload: null,
    writableEnded: false,
  };
}

async function runTable(table, method, pathname, body = {}) {
  const res = makeRes();
  const url = new URL(pathname, 'http://127.0.0.1');
  const handled = await table.handle({
    method, pathname: url.pathname, url, req: {}, res,
    readJsonBody: async () => body,
    sendJson: (_r, status, data) => { res.statusCode = status; res.payload = data; res.writableEnded = true; },
  });
  return { handled, ...res };
}

test('route table matches params, returns data and handles body', async () => {
  const table = createRouteTable([
    { method: 'GET', path: '/api/items/:id', handler: ({ params, query }) => ({ id: params.id, q: query.get('q') }) },
    { method: 'POST', path: '/api/items', handler: ({ body }) => ({ status: 201, data: { created: body.name } }) },
  ]);
  const get = await runTable(table, 'GET', '/api/items/a%20b?q=hi');
  assert.equal(get.handled, true);
  assert.equal(get.statusCode, 200);
  assert.deepEqual(get.payload, { id: 'a b', q: 'hi' });

  const post = await runTable(table, 'POST', '/api/items', { name: 'x' });
  assert.equal(post.statusCode, 201);
  assert.deepEqual(post.payload, { created: 'x' });

  const miss = await runTable(table, 'GET', '/api/other');
  assert.equal(miss.handled, false);
});

test('route table responds 405 with allowed methods and maps errors consistently', async () => {
  const table = createRouteTable([
    { method: 'GET', path: '/api/thing/:id', handler: ({ params }) => {
      if (params.id === 'bad') throw Object.assign(new Error('冲突'), { status: 409, code: 'CONFLICT_X', details: { fix: true } });
      return {};
    } },
  ]);
  const wrongMethod = await runTable(table, 'DELETE', '/api/thing/1');
  assert.equal(wrongMethod.statusCode, 405);
  assert.equal(wrongMethod.payload.code, 'METHOD_NOT_ALLOWED');

  const err = await runTable(table, 'GET', '/api/thing/bad');
  assert.equal(err.statusCode, 409);
  assert.deepEqual(err.payload, { error: '冲突', code: 'CONFLICT_X', details: { fix: true } });
});
