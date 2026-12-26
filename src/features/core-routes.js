import fs from 'node:fs/promises';
import { readAuditLog } from '../audit.js';
import { buildDiagnosticsBundle } from '../diagnostics.js';
import { readSettings } from '../settings.js';
import { readSnippets, upsertSnippet, deleteSnippet } from '../snippets.js';
import { buildConfigExport } from '../config-backup.js';
import { listTemplates, saveTemplate, deleteTemplate } from '../templates.js';
import { openFileLocation, revealFileLocation } from '../open-file.js';
import { saveClipboardImage } from '../clipboard-image.js';
import { secretStoreStatus } from '../secret-store.js';

function routeError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

export const routes = [
  {
    method: 'GET', path: '/api/audit',
    handler: async ({ query, configDir }) => {
      const since = query.get('since') || undefined;
      const project = query.get('project') || undefined;
      const actor = query.get('actor') || undefined;
      const limitRaw = Number.parseInt(query.get('limit') || '', 10);
      const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;
      return { entries: await readAuditLog(configDir, { since, project, actor, limit }) };
    },
  },
  {
    method: 'GET', path: '/api/diagnostics/bundle',
    handler: async ({ configDir, env, manager, runtime, settingsFile, logRing, version }) => {
      let currentSettings = {};
      try {
        currentSettings = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
      } catch {
        currentSettings = {};
      }
      const adapters = (runtime?.catalog?.adapters || []).map((adapter) => ({
        id: adapter.id,
        name: adapter.name,
        installed: Boolean(adapter.executablePath),
        manifest: Boolean(adapter.manifestDef),
      }));
      return buildDiagnosticsBundle({
        version, configDir, env, manager,
        settings: currentSettings, logs: logRing, adapters,
      });
    },
  },
  {
    method: 'GET', path: '/api/templates',
    handler: async ({ templateFile, manager }) => ({ templates: await listTemplates(templateFile, { maxPanes: manager.maxPanes }) }),
  },
  {
    method: 'POST', path: '/api/templates',
    handler: async ({ templateFile, manager, runtime, body }) => {
      const allowedAdapters = new Set(['shell', ...runtime.catalog.byId.keys()]);
      const allowedShellProfiles = new Set((manager.listShellProfiles ? manager.listShellProfiles() : []).map((profile) => profile.id));
      return {
        status: 201,
        data: {
          template: await saveTemplate(templateFile, { name: body?.name, layout: body?.layout }, {
            allowedAdapters, allowedShellProfiles, maxPanes: manager.maxPanes,
          }),
        },
      };
    },
  },
  {
    method: 'DELETE', path: '/api/templates/:id',
    handler: async ({ templateFile, manager, params }) => {
      const ok = await deleteTemplate(templateFile, params.id, { maxPanes: manager.maxPanes });
      if (!ok) throw routeError(404, '模板不存在');
      return { ok: true };
    },
  },
  {
    method: 'POST', path: '/api/files/open',
    handler: async ({ body, env, options, opener }) => (opener || openFileLocation)(
      { path: body?.path, line: body?.line, column: body?.column },
      { env, spawn: options?.fileSpawn },
    ),
  },
  {
    method: 'POST', path: '/api/clipboard/image', bodyLimit: 12 * 1024 * 1024,
    handler: async ({ body, env, options }) => ({
      status: 201,
      data: await saveClipboardImage(body?.dataUrl || body?.base64 || body?.pngBase64 || '', {
        env, dir: options?.clipboardDir,
      }),
    }),
  },
  {
    method: 'POST', path: '/api/files/reveal',
    handler: async ({ body, options }) => revealFileLocation(
      { path: body?.path, mode: body?.mode },
      { platform: options?.platform || process.platform, spawn: options?.revealSpawn },
    ),
  },
  {
    method: 'GET', path: '/api/secrets/status',
    handler: async ({ configDir }) => secretStoreStatus(configDir),
  },
  {
    method: 'GET', path: '/api/snippets',
    handler: async ({ snippetsFile }) => ({ snippets: await readSnippets(snippetsFile) }),
  },
  {
    method: 'POST', path: '/api/snippets',
    handler: async ({ snippetsFile, body }) => {
      const wantsUpdate = typeof body?.id === 'string' && body.id.trim().length > 0;
      return { status: wantsUpdate ? 200 : 201, data: await upsertSnippet(snippetsFile, body) };
    },
  },
  {
    method: 'PUT', path: '/api/snippets',
    handler: async ({ snippetsFile, body }) => {
      const wantsUpdate = typeof body?.id === 'string' && body.id.trim().length > 0;
      return { status: wantsUpdate ? 200 : 201, data: await upsertSnippet(snippetsFile, body) };
    },
  },
  {
    method: 'DELETE', path: '/api/snippets',
    handler: async ({ snippetsFile, query, req, readJsonBody }) => {
      const body = req?.headers?.['content-length'] && Number(req.headers['content-length']) > 0 ? await readJsonBody(req) : {};
      const id = query.get('id') || body?.id || '';
      return deleteSnippet(snippetsFile, id);
    },
  },
  {
    method: 'GET', path: '/api/config/export',
    handler: async ({ settingsFile, snippetsFile, templateFile, manager }) => {
      const [settings, snippets, templates] = await Promise.all([
        readSettings(settingsFile),
        readSnippets(snippetsFile),
        listTemplates(templateFile, { maxPanes: manager.maxPanes }),
      ]);
      return buildConfigExport({ settings, snippets, templates });
    },
  },
];
