import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../crates/desktop/src/bridge.js', import.meta.url), 'utf8');
function desktop(token, response = { ok: true, json: async () => 'clipboard text' }) {
  const requests = [];
  const sockets = [];
  const listeners = new Map();
  class Socket {
    constructor(url) { this.url = url; this.listeners = new Map(); sockets.push(this); }
    addEventListener(kind, callback) { this.listeners.set(kind, callback); }
    close() { this.closed = true; }
    message(event) { this.listeners.get('message')({ data: JSON.stringify(event) }); }
  }
  const window = {
    location: { hash: '', href: 'http://127.0.0.1:4310/' },
    URL,
    WebSocket: Socket,
    fetch: async (path, options) => { requests.push({ path, ...options }); return response; },
    addEventListener: (kind, callback) => listeners.set(kind, callback),
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  vm.runInNewContext(source.replaceAll('__ACCESS_TOKEN__', JSON.stringify(token)).replaceAll('__WINDOW_LABEL__', 'test-window'), { window });
  return { bridge: window.agentsplitDesktop, requests, sockets, unload: () => listeners.get('beforeunload')() };
}

test('native desktop bridge keeps authenticated calls after URL token is removed', async () => {
  const token = 'quoted-"-token-\n-unicode-你好';
  const { bridge, requests, sockets, unload } = desktop(token);
  assert.equal(await bridge.readClipboard(), 'clipboard text');
  assert.equal(requests[0].headers.Authorization, 'Bearer ' + token);
  assert.deepEqual(JSON.parse(requests[0].body), { windowLabel: 'test-window' });
  assert.equal(new URL(sockets[0].url).searchParams.get('token'), token);
  assert.equal(Object.isFrozen(bridge), true);
  unload();
  assert.equal(sockets[0].closed, true);
});

test('native desktop bridge isolates window events, removes callbacks and preserves API errors', async () => {
  const { bridge, sockets } = desktop('token', { ok: false, json: async () => ({ error: 'request denied', code: 'TEST_DENIED' }) });
  const events = [];
  const unsubscribe = bridge.onWindowStateChanged((value) => events.push(value));
  sockets[0].message({ type: 'desktop-window-state', windowLabel: 'another-window', payload: { zoomPercent: 200 } });
  assert.equal(events.length, 0);
  sockets[0].message({ type: 'desktop-window-state', windowLabel: 'test-window', payload: { zoomPercent: 125 } });
  assert.equal(events.length, 1);
  assert.equal(events[0].zoomPercent, 125);
  unsubscribe();
  sockets[0].message({ type: 'desktop-window-state', windowLabel: 'test-window', payload: { zoomPercent: 150 } });
  assert.equal(events.length, 1);
  await assert.rejects(bridge.openExternal('https://example.com'), (error) => error.code === 'TEST_DENIED' && error.message === 'request denied');
});

test('native desktop file drops retain full paths and target window identity', () => {
  const { bridge, sockets } = desktop('token');
  const received = [];
  bridge.onFileDrop((event) => received.push(event));
  const paths = ['C:\\one\\same.txt', 'D:\\two\\same.txt'];
  sockets[0].message({ type: 'desktop-file-drop', windowLabel: 'another-window', payload: { paths } });
  assert.equal(received.length, 0);
  sockets[0].message({ type: 'desktop-file-drop', windowLabel: 'test-window', paths, payload: { paths, physicalPosition: { x: 400, y: 200 } } });
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [{ paths, physicalPosition: { x: 400, y: 200 } }]);
});
