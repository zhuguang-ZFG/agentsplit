import os from 'node:os';
import { listDirectories } from '../workspace.js';
import { listProjectTree, readProjectFile, searchProjectFiles, writeProjectFile } from '../project-files.js';
import { afterWrite } from '../capabilities/diagnostics.js';
import { readProjectScripts, resolveProjectScript } from '../project-scripts.js';
import { listListeningPorts } from '../ports.js';
import { resolveWorkingDirectory } from '../shell.js';

function projectError(status, message, code, details) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

export const routes = [
  {
    method: 'GET', path: '/api/fs/list',
    handler: async ({ query, manager }) => listDirectories(query.get('path') || manager.defaultCwd, {
      home: os.homedir(), defaultCwd: manager.defaultCwd, platform: process.platform,
    }),
  },
  {
    method: 'GET', path: '/api/projects',
    handler: ({ query, getProjects }) => getProjects(query.get('refresh') === '1'),
  },
  {
    method: 'GET', path: '/api/projects/sessions',
    handler: ({ query, manager }) => manager.discoverProjectSessions(query.get('path') || manager.defaultCwd, {
      refresh: query.get('refresh') === '1',
    }),
  },
  {
    method: 'GET', path: '/api/projects/sessions/external-resume',
    handler: ({ query, manager }) => manager.resolveExternalSessionResumeAsync({
      agentId: query.get('agent'),
      cwd: query.get('cwd'),
      startedAt: query.get('startedAt'),
      projectPath: query.get('path') || '',
    }),
  },
  {
    method: 'GET', path: '/api/project/tree',
    handler: async ({ query, manager }) => {
      const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
      return listProjectTree(target, { dir: query.get('dir') || '', limit: query.get('limit') || undefined });
    },
  },
  {
    method: 'GET', path: '/api/project/file',
    handler: async ({ query, manager }) => {
      const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
      return readProjectFile(target, query.get('file') || '', { maxBytes: query.get('maxBytes') || undefined });
    },
  },
  {
    method: 'PUT', path: '/api/project/file', bodyLimit: 8 * 1024 * 1024,
    handler: async ({ body, manager, env }) => {
      const target = resolveWorkingDirectory(body?.path || manager.defaultCwd, manager.defaultCwd);
      const data = await writeProjectFile(target, body?.file, body?.content, {
        expectedHash: body?.expectedHash,
        force: body?.force === true,
      });
      if (body?.autoCheck === true) {
        data.diagnostics = await afterWrite({ cwd: target, paths: [body.file], env, timeoutMs: 12000 });
      }
      return data;
    },
  },
  {
    method: 'POST', path: '/api/project/file', bodyLimit: 8 * 1024 * 1024,
    handler: async ({ body, manager, env }) => {
      const target = resolveWorkingDirectory(body?.path || manager.defaultCwd, manager.defaultCwd);
      const data = await writeProjectFile(target, body?.file, body?.content, {
        expectedHash: body?.expectedHash,
        force: body?.force === true,
      });
      if (body?.autoCheck === true) {
        data.diagnostics = await afterWrite({ cwd: target, paths: [body.file], env, timeoutMs: 12000 });
      }
      return data;
    },
  },
  {
    method: 'GET', path: '/api/project/ports',
    handler: async ({ query, manager, options, httpServer }) => {
      const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
      if (manager.sampler?.enabled) {
        try { await manager.sampler.refreshNow(); } catch { /* fall back to last snapshot */ }
      }
      let excludePorts = [];
      try {
        const address = httpServer?.address?.();
        if (address && typeof address === 'object' && address.port) excludePorts = [address.port];
      } catch {
        excludePorts = [];
      }
      return listListeningPorts({
        manager,
        paneId: query.get('paneId') || '',
        projectPath: target,
        platform: options?.platform || process.platform,
        run: options?.portsRun,
        excludePorts,
      });
    },
  },
  {
    method: 'GET', path: '/api/project/scripts',
    handler: async ({ query, manager }) => {
      const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
      return readProjectScripts(target);
    },
  },
  {
    method: 'POST', path: '/api/project/run-script',
    handler: async ({ body, manager }) => {
      const target = resolveWorkingDirectory(body?.path || manager.defaultCwd, manager.defaultCwd);
      const resolved = await resolveProjectScript(target, body?.name);
      const pane = manager.spawn({
        adapterId: 'shell',
        cwd: target,
        projectPath: body?.projectPath || target,
        cols: body?.cols,
        rows: body?.rows,
        title: `脚本: ${resolved.script.name}`.slice(0, 80),
        initialCommand: resolved.command,
      });
      return {
        status: 201,
        data: {
          pane,
          packageManager: resolved.packageManager,
          runner: resolved.script?.runner || resolved.packageManager || null,
          script: resolved.script,
        },
      };
    },
  },
  {
    method: 'GET', path: '/api/project/search',
    handler: async ({ query, manager }) => {
      const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
      const flag = (name) => ['1', 'true'].includes(String(query.get(name) || '').toLowerCase());
      return searchProjectFiles(target, query.get('q') || '', {
        limit: query.get('limit') || undefined,
        offset: query.get('offset') || 0,
        caseSensitive: flag('case'),
        regex: flag('regex'),
        include: query.get('include') || '',
        exclude: query.get('exclude') || '',
        type: query.get('type') || '',
      });
    },
  },
];

export function projectErrorIfNeeded(error) {
  return error instanceof Error ? error : projectError(500, String(error));
}
