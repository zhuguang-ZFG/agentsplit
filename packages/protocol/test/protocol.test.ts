import { describe, expect, it } from 'vitest';
import {
  CLIENT_EVENTS,
  ERROR_CODES,
  PROTOCOL_VERSION,
  SERVER_EVENTS,
  WS_PROTOCOL_VERSION,
  errorResponseSchema,
  healthResponseSchema,
  stateSnapshotSchema,
  wsHelloSchema,
} from '../src/index.js';

describe('@agentsplit/protocol skeleton', () => {
  it('pins protocol and websocket versions', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(WS_PROTOCOL_VERSION).toBe(2);
  });

  it('exposes the documented event and error catalog', () => {
    expect(SERVER_EVENTS).toContain('hello');
    expect(SERVER_EVENTS).toContain('input-rejected');
    expect(CLIENT_EVENTS).toEqual(['attach', 'input', 'resize', 'ping', 'hello']);
    expect(ERROR_CODES.INSUFFICIENT_SCOPE.status).toBe(403);
    expect(ERROR_CODES.STORE_VERSION.status).toBe(409);
  });

  it('validates core response envelopes', () => {
    expect(healthResponseSchema.parse({ ok: true, service: 'agentsplit', protocolVersion: 1 })).toEqual({
      ok: true,
      service: 'agentsplit',
      protocolVersion: 1,
    });
    expect(() => healthResponseSchema.parse({ ok: false, service: 'agentsplit', protocolVersion: 1 })).toThrow();
    expect(stateSnapshotSchema.parse({ stateVersion: 0, attentionVersion: 2, protocolVersion: 1 })).toEqual({
      stateVersion: 0,
      attentionVersion: 2,
      protocolVersion: 1,
    });
    expect(errorResponseSchema.parse({ error: '参数无效', code: 'INVALID_ARGUMENTS' }).code).toBe('INVALID_ARGUMENTS');
  });

  it('validates websocket hello capability negotiation', () => {
    expect(wsHelloSchema.parse({ type: 'hello', wsProtocolVersion: 2 })).toEqual({
      type: 'hello',
      wsProtocolVersion: 2,
      capabilities: [],
    });
    expect(() => wsHelloSchema.parse({ type: 'hello', wsProtocolVersion: 0 })).toThrow();
  });
});
