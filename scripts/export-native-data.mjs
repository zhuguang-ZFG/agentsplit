import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog, publicAdapter, SHELL_ADAPTER } from '../src/catalog.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { MCP_TOOLS } from '../src/agent-mcp.js';
import { PROFILES } from '../src/capabilities/profiles.js';
import { buildExtendedRoutes } from '../src/extended-routes.js';
import { createFeatureRouteTable } from '../src/features/runtime.js';

// Wildcard domains own their method checks. Export method metadata only;
// the native dispatcher remains the sole owner of its handlers.
function routeMethods() {
  const methods = new Map();
  const routes = [...buildExtendedRoutes(), ...createFeatureRouteTable().routes];
  for (const { path, method } of routes) {
    if (method === '*') continue;
    if (!methods.has(path)) methods.set(path, new Set());
    methods.get(path).add(method);
  }
  return Object.fromEntries([...methods.keys()].sort().map((path) => [path, [...methods.get(path)].sort().join(', ')]));
}

// Build-time metadata only. The native executable does not load Node modules.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, 'crates/server/data');
const { adapters, errors } = buildCatalog();
if (errors.length) throw new Error(errors.join('\n'));
const generated = {
  'route-methods.json': routeMethods(),
  'catalog.json': {
    adapters: adapters.map((adapter) => ({
      ...publicAdapter(adapter),
      commandEnv: adapter.commandEnv,
      searchPaths: adapter.searchPaths,
      packageHints: adapter.packageHints,
      titlePatterns: adapter.titlePatterns,
      outputPatterns: adapter.outputPatterns,
    })),
    shellAdapter: publicAdapter(SHELL_ADAPTER),
  },
  'settings.json': DEFAULT_SETTINGS,
  'mcp.json': {
    tools: MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    profiles: PROFILES,
  },
};
for (const [name, data] of Object.entries(generated)) {
  const file = path.join(directory, name);
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if (await fs.readFile(file, 'utf8') !== text) throw new Error(`Native metadata is stale: ${name}`);
  } else {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, text);
  }
}
console.log(`Native metadata ${process.argv.includes('--check') ? 'verified' : 'exported'} (${adapters.length} adapters).`);
