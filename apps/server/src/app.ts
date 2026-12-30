import Fastify, { type FastifyInstance } from 'fastify';
import {
  PROTOCOL_VERSION,
  ROUTES,
  healthResponseSchema,
  stateSnapshotSchema,
} from '@agentsplit/protocol';

export interface BuildAppOptions {
  logger?: boolean;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.get(ROUTES.health, async () => healthResponseSchema.parse({
    ok: true,
    service: 'agentsplit',
    protocolVersion: PROTOCOL_VERSION,
  }));

  app.get(ROUTES.state, async () => stateSnapshotSchema.parse({
    stateVersion: 0,
    attentionVersion: 0,
    protocolVersion: PROTOCOL_VERSION,
  }));

  return app;
}
