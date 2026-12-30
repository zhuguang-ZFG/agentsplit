import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildExtendedRoutes } from '../src/extended-routes.js';
import { createFeatureRouteTable } from '../src/features/runtime.js';
import * as protocol from '../src/protocol.js';
import * as adapters from '../src/features/adapters.js';
import * as schedules from '../src/features/schedules.js';
import * as inbox from '../src/features/inbox-rules.js';
import * as rootGroups from '../src/features/root-groups.js';
import * as mergeDesk from '../src/features/merge-desk.js';
import * as remoteFiles from '../src/features/remote-files.js';
import * as remoteExec from '../src/features/remote-exec.js';
import * as codeIntelligence from '../src/features/code-intelligence.js';
import * as agentCapabilities from '../src/features/agent-capabilities.js';
import * as teamSync from '../src/features/team-sync.js';
import * as coreRoutes from '../src/features/core-routes.js';
import * as githubRoutes from '../src/features/github-routes.js';
import * as opsRoutes from '../src/features/ops-routes.js';
import * as projectRoutes from '../src/features/project-routes.js';
import * as settingsRoutes from '../src/features/settings-routes.js';
import * as magpieRoutes from '../src/features/magpie-routes.js';
import * as panesRoutes from '../src/features/panes-routes.js';
import * as legacyRoutes from '../src/features/legacy-routes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function shapeRoute(route, source) {
  return {
    method: String(route.method || '').toUpperCase(),
    path: route.path,
    source,
    flags: Object.keys(route)
      .filter((key) => !['method', 'path', 'handler', 'match'].includes(key))
      .sort(),
  };
}

export function collectRouteInventory() {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const generatedAt = new Date().toISOString();
  const groups = [
    ['src/extended-routes.js', buildExtendedRoutes()],
    ['src/features/core-routes.js', coreRoutes.routes],
    ['src/features/github-routes.js', githubRoutes.routes],
    ['src/features/ops-routes.js', opsRoutes.routes],
    ['src/features/project-routes.js', projectRoutes.routes],
    ['src/features/settings-routes.js', settingsRoutes.routes],
    ['src/features/magpie-routes.js', magpieRoutes.routes],
    ['src/features/panes-routes.js', panesRoutes.routes],
    ['src/features/legacy-routes.js', legacyRoutes.routes],
    ['src/features/adapters.js', adapters.routes()],
    ['src/features/schedules.js', schedules.routes],
    ['src/features/inbox-rules.js', inbox.routes],
    ['src/features/root-groups.js', rootGroups.routes],
    ['src/features/merge-desk.js', mergeDesk.routes],
    ['src/features/remote-files.js', remoteFiles.routes],
    ['src/features/remote-exec.js', remoteExec.routes],
    ['src/features/code-intelligence.js', codeIntelligence.routes],
    ['src/features/agent-capabilities.js', agentCapabilities.routes],
    ['src/features/team-sync.js', teamSync.routes],
  ];
  const routes = [];
  for (const [source, list] of groups) {
    for (const route of list || []) routes.push(shapeRoute(route, source));
  }
  const featureTable = createFeatureRouteTable();
  const featureKeys = new Set(featureTable.routes.map((route) => `${route.method} ${route.path}`));
  const sourceFeatureKeys = new Set(routes
    .filter((route) => route.source.startsWith('src/features/'))
    .map((route) => `${route.method} ${route.path}`));
  const missing = [...featureKeys].filter((key) => !sourceFeatureKeys.has(key));
  if (missing.length) throw new Error(`Unaccounted feature routes: ${missing.join(', ')}`);
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  const apiRoutes = {
    generatedAt,
    baselineCommit: commit,
    total: routes.length,
    note: '/healthz is handled directly in src/server.js and bypasses API token authentication.',
    routes,
  };
  const wsProtocol = {
    generatedAt,
    baselineCommit: commit,
    protocolVersion: protocol.PROTOCOL_VERSION,
    wsProtocolVersion: protocol.WS_PROTOCOL_VERSION,
    serverEvents: protocol.SERVER_EVENTS,
    clientEvents: protocol.CLIENT_EVENTS,
    errorCodes: protocol.ERROR_CODES,
    routeConstants: protocol.ROUTES,
  };
  return { apiRoutes, wsProtocol, featureTableRoutes: featureTable.routes.length };
}

function main() {
  const inventory = collectRouteInventory();
  const outDir = path.join(root, 'docs', 'rewrite', 'r0');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'api-routes.json'), `${JSON.stringify(inventory.apiRoutes, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'ws-protocol.json'), `${JSON.stringify(inventory.wsProtocol, null, 2)}\n`);
  console.log(JSON.stringify({
    routes: inventory.apiRoutes.total,
    featureTableRoutes: inventory.featureTableRoutes,
    wsProtocolVersion: inventory.wsProtocol.wsProtocolVersion,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
