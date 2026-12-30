import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ROUTES, healthResponseSchema, stateSnapshotSchema } from '@agentsplit/protocol';
import { buildApp } from '../src/app.js';

let app: FastifyInstance | null = null;

afterEach(async () => {
  if (app) await app.close();
  app = null;
});

describe('rewrite server shell', () => {
  it('serves the typed health endpoint', async () => {
    app = buildApp();
    const response = await app.inject({ method: 'GET', url: ROUTES.health });
    expect(response.statusCode).toBe(200);
    expect(healthResponseSchema.parse(response.json())).toMatchObject({
      ok: true,
      service: 'agentsplit',
    });
  });

  it('serves the typed initial state snapshot', async () => {
    app = buildApp();
    const response = await app.inject({ method: 'GET', url: ROUTES.state });
    expect(response.statusCode).toBe(200);
    expect(stateSnapshotSchema.parse(response.json())).toEqual({
      stateVersion: 0,
      attentionVersion: 0,
      protocolVersion: 1,
    });
  });

  it('returns 404 for unknown routes', async () => {
    app = buildApp();
    const response = await app.inject({ method: 'GET', url: '/api/v1/missing' });
    expect(response.statusCode).toBe(404);
  });
});
