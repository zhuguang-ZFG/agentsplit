import path from 'node:path';
import { readClientPrefs, writeClientPrefs } from '../client-prefs.js';
import { workbenchPreferences, changeWorkbenchPreferences, readWorkbenchNote, saveWorkbenchNote } from '../workbench-store.js';
import {
  getProjectWorkspace,
  saveProjectWorkspace,
  deleteProjectWorkspace,
  readProjectWorkspaces,
} from '../project-workspaces.js';

function routeError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

export const routes = [
  {
    method: 'GET', path: '/api/agents/status',
    handler: ({ query, agentVersions }) => agentVersions.getStatus({ refresh: query.get('refresh') === '1' }),
  },
  {
    method: 'POST', path: '/api/agents/check-updates',
    handler: ({ body, agentVersions }) => agentVersions.checkUpdates({ refresh: body?.refresh === true }),
  },
  {
    method: 'GET', path: '/api/agents/catalog',
    handler: ({ agentManagement }) => ({ agents: agentManagement.listManagedAgents() }),
  },
  {
    method: 'GET', path: '/api/agents/probe',
    handler: async ({ query, manager, env, probeAgents }) => {
      const projectPath = (query.get('path') || '').trim();
      if (projectPath && !path.isAbsolute(projectPath)) throw routeError(400, 'path 必须是绝对路径', 'INVALID_PATH');
      const paneId = (query.get('paneId') || '').trim().slice(0, 200);
      return probeAgents({ manager, env, projectPath, paneId });
    },
  },
  {
    method: 'POST', path: '/api/agents/action',
    handler: async ({ body, agentManagement, agentVersions, runtime }) => {
      const result = await agentManagement.runAgentAction({ agentId: body?.agentId, action: body?.action });
      if (typeof agentVersions.invalidate === 'function') {
        agentVersions.invalidate(body?.agentId);
      } else if (typeof agentVersions.getStatus === 'function') {
        try { await agentVersions.getStatus({ refresh: true }); } catch { /* best-effort refresh */ }
      }
      return { ...result, agents: agentManagement.listManagedAgents(), adapters: runtime.publicAdapters };
    },
  },
  {
    method: 'GET', path: '/api/agents/resources',
    handler: ({ query, agentManagement }) => agentManagement.getAgentResources({ agentId: query.get('agentId') || '' }),
  },
  {
    method: 'POST', path: '/api/agents/resources/action',
    handler: ({ body, agentManagement }) => agentManagement.runResourceAction(body),
  },
  {
    method: 'POST', path: '/api/daemon/shutdown',
    handler: ({ query, options, logger }) => {
      if (typeof options?.onDaemonShutdown !== 'function') throw routeError(404, '后台守护未启用');
      const clearPanes = query.get('clearPanes') === '1' || query.get('clearPanes') === 'true';
      setTimeout(() => {
        Promise.resolve()
          .then(() => options.onDaemonShutdown({ clearPanes }))
          .catch((err) => logger.error?.(`[agentsplit] daemon shutdown failed: ${err?.message || err}`));
      }, 80);
      return { ok: true, clearPanes };
    },
  },
  {
    method: 'GET', path: '/api/projects/workspaces',
    handler: async ({ workspacesFile }) => {
      const workspaces = await readProjectWorkspaces(workspacesFile, { platform: process.platform });
      return { workspaces: Object.values(workspaces) };
    },
  },
  {
    method: 'GET', path: '/api/workbench',
    handler: ({ configDir }) => workbenchPreferences(configDir).read(),
  },
  {
    method: 'PUT', path: '/api/workbench',
    handler: ({ configDir, body }) => changeWorkbenchPreferences(configDir, body),
  },
  {
    method: 'GET', path: '/api/workbench/note',
    handler: ({ configDir, query }) => readWorkbenchNote(configDir, query.get('path')),
  },
  {
    method: 'PUT', path: '/api/workbench/note',
    handler: ({ configDir, body }) => saveWorkbenchNote(configDir, body),
  },
  {
    method: 'GET', path: '/api/client-prefs',
    handler: async ({ clientPrefsFile }) => ({ prefs: await readClientPrefs(clientPrefsFile) }),
  },
  {
    method: 'PUT', path: '/api/client-prefs',
    handler: async ({ clientPrefsFile, body }) => ({ prefs: await writeClientPrefs(clientPrefsFile, body) }),
  },
  {
    method: 'POST', path: '/api/client-prefs',
    handler: async ({ clientPrefsFile, body }) => ({ prefs: await writeClientPrefs(clientPrefsFile, body) }),
  },
  {
    method: 'GET', path: '/api/project/workspace',
    handler: async ({ query, workspacesFile }) => ({
      workspace: await getProjectWorkspace(workspacesFile, query.get('path') || '', { platform: process.platform }),
    }),
  },
  {
    method: 'PUT', path: '/api/project/workspace',
    handler: async ({ query, body, workspacesFile }) => ({
      workspace: await saveProjectWorkspace(workspacesFile, body?.path || query.get('path') || '', body || {}, { platform: process.platform }),
    }),
  },
  {
    method: 'POST', path: '/api/project/workspace',
    handler: async ({ query, body, workspacesFile }) => ({
      workspace: await saveProjectWorkspace(workspacesFile, body?.path || query.get('path') || '', body || {}, { platform: process.platform }),
    }),
  },
  {
    method: 'DELETE', path: '/api/project/workspace',
    handler: async ({ query, workspacesFile }) => deleteProjectWorkspace(workspacesFile, query.get('path') || '', { platform: process.platform }),
  },
];
