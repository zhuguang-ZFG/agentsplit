import { createRouteTable } from '../route-table.js';
import * as adapters from './adapters.js';
import * as schedules from './schedules.js';
import * as inbox from './inbox-rules.js';
import * as rootGroups from './root-groups.js';
import * as mergeDesk from './merge-desk.js';
import * as remoteFiles from './remote-files.js';
import * as remoteExec from './remote-exec.js';
import * as codeIntelligence from './code-intelligence.js';
import * as agentCapabilities from './agent-capabilities.js';
import * as teamSync from './team-sync.js';
import { start as startSessionIndexRefresh } from './session-index-refresh.js';
import { routes as coreRoutes } from './core-routes.js';
import { routes as githubRoutes } from './github-routes.js';
import { routes as opsRoutes } from './ops-routes.js';
import { routes as projectRoutes } from './project-routes.js';
import { routes as settingsRoutes } from './settings-routes.js';
import { routes as magpieRoutes } from './magpie-routes.js';
import { routes as panesRoutes } from './panes-routes.js';
import { routes as legacyRoutes } from './legacy-routes.js';

/** All feature-owned routes mounted together (route table preserves 405/errors). */
export function createFeatureRouteTable() {
  const routes = [
    ...coreRoutes,
    ...githubRoutes,
    ...opsRoutes,
    ...projectRoutes,
    ...settingsRoutes,
    ...magpieRoutes,
    ...panesRoutes,
    ...legacyRoutes,
    ...adapters.routes(),
    ...schedules.routes,
    ...inbox.routes,
    ...rootGroups.routes,
    ...mergeDesk.routes,
    ...remoteFiles.routes,
    ...remoteExec.routes,
    ...codeIntelligence.routes,
    ...agentCapabilities.routes,
    ...teamSync.routes,
  ];
  return createRouteTable(routes);
}

/** Start automatic features once the server's broadcast channel exists. */
export async function startFeatureRuntime({
  configDir, manager, env, defaultCwd, logger = console,
  run, githubRun, webhookNotifier, broadcast,
} = {}) {
  const cleanups = [];
  const pushCleanup = (cleanup) => {
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  };
  const fail = (name, error) => logger.warn?.(`[agentsplit] ${name} feature startup failed: ${error?.message || error}`);
  try { pushCleanup(adapters.start({ configDir, logger, manager, env, defaultCwd })); } catch (error) { fail('adapter', error); }
  try {
    pushCleanup(await schedules.start({
      manager, configDir, env, defaultCwd, logger, run, githubRun, webhookNotifier,
      broadcast: (message) => broadcast?.(message),
    }));
  } catch (error) { fail('automation', error); }
  try { pushCleanup(await inbox.start({ configDir, broadcast, webhookNotifier, logger })); } catch (error) { fail('inbox', error); }
  try {
    pushCleanup(startSessionIndexRefresh({ manager, defaultCwd, env, configDir, logger }));
  } catch (error) { fail('session-index', error); }
  return async () => {
    const pending = [];
    for (const cleanup of cleanups.splice(0)) {
      try {
        const result = cleanup();
        if (result && typeof result.then === 'function') {
          pending.push(Promise.resolve(result).catch((error) => {
            logger.warn?.(`[agentsplit] feature cleanup failed: ${error?.message || error}`);
          }));
        }
      } catch (error) {
        logger.warn?.(`[agentsplit] feature cleanup failed: ${error?.message || error}`);
      }
    }
    await Promise.all(pending);
  };
}
