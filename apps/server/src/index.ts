import { buildApp } from './app.js';

const host = process.env.AGENTSPLIT_REWRITE_HOST || '127.0.0.1';
const port = Number(process.env.AGENTSPLIT_REWRITE_PORT || 0);
const app = buildApp({ logger: process.env.AGENTSPLIT_REWRITE_LOG === '1' });

async function shutdown(signal: string): Promise<void> {
  try {
    await app.close();
  } finally {
    process.stdout.write(`[rewrite-server] ${signal} shutdown complete\n`);
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal).finally(() => process.exit(0));
  });
}

const address = await app.listen({ host, port });
process.stdout.write(`[rewrite-server] listening on ${address}\n`);
