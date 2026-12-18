import test from 'node:test';
import assert from 'node:assert/strict';
import { SocketClient } from '../public/src/api.js';

test('SocketClient ignores late close events from a replaced socket', () => {
  const created = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = FakeWebSocket.CONNECTING;
      created.push(this);
    }
    send() {}
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }
  const previous = {
    WebSocket: globalThis.WebSocket,
    window: globalThis.window,
    sessionStorage: globalThis.sessionStorage,
  };
  globalThis.WebSocket = FakeWebSocket;
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4310' } };
  globalThis.sessionStorage = { getItem: () => '' };
  try {
    const states = [];
    let closeCalls = 0;
    const client = new SocketClient({
      onStateChange: (state) => states.push(state),
      onClose: () => {
        closeCalls += 1;
      },
    });
    client.connect();
    const first = created[0];
    assert.equal(first.url, 'ws://127.0.0.1:4310/ws');
    assert.deepEqual(first.protocols, ['agentsplit']);
    first.readyState = FakeWebSocket.OPEN;
    first.onopen?.();
    assert.equal(client.state, 'open');

    client.reconnectNow();
    const second = created[1];
    assert.ok(second && second !== first);
    // The old socket's close event arrives after a new socket replaced it.
    first.onclose?.();
    assert.equal(client.state, 'connecting');
    assert.equal(closeCalls, 0);
    assert.equal(states.includes('closed'), false);

    second.readyState = FakeWebSocket.OPEN;
    second.onopen?.();
    assert.equal(client.state, 'open');

    // Current socket close is still handled and schedules a reconnect.
    second.readyState = FakeWebSocket.CLOSED;
    second.onclose?.();
    assert.equal(client.state, 'closed');
    assert.equal(closeCalls, 1);
    client.close();
  } finally {
    if (previous.WebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previous.WebSocket;
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
    if (previous.sessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = previous.sessionStorage;
  }
});

test('SocketClient sends the token via Sec-WebSocket-Protocol instead of the URL', () => {
  const created = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = FakeWebSocket.CONNECTING;
      created.push(this);
    }
    send() {}
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }
  const previous = {
    WebSocket: globalThis.WebSocket,
    window: globalThis.window,
    sessionStorage: globalThis.sessionStorage,
  };
  globalThis.WebSocket = FakeWebSocket;
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4310' } };
  globalThis.sessionStorage = { getItem: () => 'test-secret-token' };
  try {
    const client = new SocketClient({});
    client.connect();
    const socket = created[0];
    assert.equal(socket.url, 'ws://127.0.0.1:4310/ws');
    assert.deepEqual(socket.protocols, [
      'agentsplit',
      `agentsplit.token.${Buffer.from('test-secret-token', 'utf8').toString('base64url')}`,
    ]);
    client.close();
  } finally {
    if (previous.WebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previous.WebSocket;
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
    if (previous.sessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = previous.sessionStorage;
  }
});
