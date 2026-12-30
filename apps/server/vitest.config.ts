import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@agentsplit/protocol': path.resolve(root, '../../packages/protocol/src/index.ts'),
      '@agentsplit/persistence': path.resolve(root, '../../packages/persistence/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
  },
});
