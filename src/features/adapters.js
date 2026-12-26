import fs from 'node:fs';
import path from 'node:path';
import { createProtocolError } from '../protocol.js';
import { compileManifest, createManifestStore } from '../manifest.js';
import { BUNDLED_MANIFEST_DIR } from '../config.js';
import { embitProjectHome } from '../embit.js';
import { mcpLaunchSpec } from '../agent-mcp-config.js';
import { createAdapterRegistry, describeAdapter } from '../agents/registry.js';
import { injectionStatus, applyMcpInjection, restoreMcpInjection, restoreStaleInjections } from '../agents/mcp-injection.js';
import { updateModelPolicy, resetModelPolicy } from '../agents/model-policy.js';
import { routeRoleModel, routerStatus } from '../capabilities/router.js';

const MANIFEST_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,60}\.toml$/i;

function resolveRoot(body, defaultCwd) {
  const raw = body?.cwd || body?.projectPath || defaultCwd || '';
  return raw ? path.resolve(String(raw)) : '';
}

function overrideDir(configDir) {
  return path.join(configDir, 'manifests');
}

function listToml(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.toml') && entry.name.toLowerCase() !== 'index.toml')
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function manifestStatus(configDir, manager) {
  const adapters = Array.isArray(manager?.runtime?.catalog?.adapters) ? manager.runtime.catalog.adapters : [];
  const overrides = new Set(listToml(overrideDir(configDir)).map((name) => name.toLowerCase()));
  return {
    bundledDir: BUNDLED_MANIFEST_DIR,
    overrideDir: overrideDir(configDir),
    bundled: listToml(BUNDLED_MANIFEST_DIR),
    overrides: [...overrides].sort(),
    adapters: adapters
      .filter((adapter) => adapter.manifest || overrides.has(`${adapter.id}.toml`))
      .map((adapter) => ({
        id: adapter.id,
        manifest: adapter.manifest || null,
        version: adapter.manifestDef?.version || null,
        source: adapter.manifestDef?.custom ? 'override' : adapter.manifestDef ? 'bundled' : 'missing',
        hasOverride: adapter.manifest ? overrides.has(String(adapter.manifest).toLowerCase()) : false,
      })),
  };
}

function verifyFiles(files) {
  if (!Array.isArray(files) || !files.length) {
    throw createProtocolError('INVALID_ARGUMENTS', '请提供待验证的清单文件', 400);
  }
  if (files.length > 40) throw createProtocolError('INVALID_ARGUMENTS', '一次最多验证 40 个清单文件', 400);
  return files.map((entry) => {
    const name = path.basename(String(entry?.name || ''));
    if (!MANIFEST_FILE_RE.test(name)) return { name, ok: false, error: '清单文件名不合法' };
    try {
      const manifest = compileManifest(String(entry?.toml || ''), name);
      return { name, ok: true, version: manifest.version || null, rules: manifest.rules.length, engine: manifest.engine || null };
    } catch (err) {
      return { name, ok: false, error: err?.message || String(err) };
    }
  });
}

function writeManifestOverrides(configDir, files) {
  const dir = overrideDir(configDir);
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const entry of files) {
    const name = path.basename(String(entry.name));
    const target = path.join(dir, name);
    if (fs.existsSync(target)) {
      try {
        fs.copyFileSync(target, `${target}.bak-${Date.now()}`);
      } catch {
        // Backup is best effort; the verified content still replaces the target.
      }
    }
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${String(entry.toml).replace(/\r\n?/g, '\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
    written.push(name);
  }
  return written;
}

function reloadManifests(manager, configDir) {
  if (!manager?.runtime?.catalog?.adapters) return null;
  const store = createManifestStore({
    bundledDir: BUNDLED_MANIFEST_DIR,
    overrideDir: overrideDir(configDir),
    adapters: manager.runtime.catalog.adapters,
    logger: { warn() {} },
  });
  manager.runtime.manifestStore = store;
  if (Array.isArray(manager.runtime.publicAdapters)) {
    for (const adapter of manager.runtime.catalog.adapters) {
      const info = manager.runtime.publicAdapters.find((item) => item?.id === adapter.id);
      if (info) info.manifestVersion = adapter.manifestDef?.version || null;
    }
  }
  return { errors: store.errors, loaded: store.byFile.size };
}

function adapterList(manager) {
  const adapters = Array.isArray(manager?.runtime?.catalog?.adapters) ? manager.runtime.catalog.adapters : [];
  const mcpConfig = typeof manager?._agentMcp === 'function' ? manager._agentMcp() : null;
  return adapters
    .map((adapter) => describeAdapter(adapter, { mcpConfig }))
    .sort((a, b) => Number(b.installed) - Number(a.installed) || a.id.localeCompare(b.id));
}

export function routes() {
  return [
    {
      method: 'GET',
      path: '/api/adapters/registry',
      handler: ({ manager, configDir }) => {
        const registry = createAdapterRegistry({ adapters: manager?.runtime?.catalog?.adapters || [] });
        return {
          adapters: adapterList(manager),
          registrySize: registry.list().length,
          statusSources: ['manifest', 'extension', 'program-status', 'none'],
          mcpInjectionModes: ['mcp', 'cli-hint', 'merge', 'none'],
        };
      },
    },
    {
      method: 'GET',
      path: '/api/adapters/model-policy',
      handler: async ({ configDir, env }) => routerStatus({ configDir, env }),
    },
    {
      method: 'PUT',
      path: '/api/adapters/model-policy',
      handler: async ({ body, configDir }) => {
        const policy = body?.reset === true ? await resetModelPolicy(configDir) : await updateModelPolicy(configDir, body);
        return { policy };
      },
    },
    {
      method: 'POST',
      path: '/api/adapters/model-route',
      handler: async ({ body, configDir, env }) => routeRoleModel({
        configDir,
        env,
        role: body?.role || 'executor',
        adapterId: body?.adapterId || null,
        executorModel: body?.executorModel || '',
      }),
    },
    {
      method: 'GET',
      path: '/api/adapters/mcp-injection',
      handler: ({ configDir }) => injectionStatus({ configDir }),
    },
    {
      method: 'POST',
      path: '/api/adapters/mcp-injection',
      handler: ({ body, manager, configDir, env, defaultCwd }) => {
        const action = String(body?.action || 'apply');
        if (action === 'status') return injectionStatus({ configDir });
        if (action === 'restore') {
          return restoreMcpInjection({ recordFile: body?.recordFile || null, configDir, force: body?.force === true });
        }
        if (action !== 'apply') throw createProtocolError('INVALID_ARGUMENTS', `未知操作：${action}`, 400);
        const agentId = String(body?.agentId || '');
        if (!['pi', 'embit'].includes(agentId)) {
          throw createProtocolError('INVALID_ARGUMENTS', '仅支持为 Pi / Embit 合并 MCP 配置', 400);
        }
        const adapter = manager?.runtime?.catalog?.byId?.get?.(agentId) || null;
        if (!adapter?.executablePath) throw createProtocolError('AGENT_NOT_INSTALLED', `未检测到 ${agentId} 可执行文件`, 400);
        const spec = mcpLaunchSpec({ env, configDir });
        const result = applyMcpInjection({
          agentId,
          adapter,
          cwd: resolveRoot(body, defaultCwd),
          projectPath: body?.projectPath ? path.resolve(String(body.projectPath)) : '',
          env,
          configDir,
          server: { command: spec.command, args: spec.args, env: spec.env },
        });
        return result;
      },
    },
    {
      method: 'GET',
      path: '/api/adapters/manifests',
      handler: ({ manager, configDir }) => manifestStatus(configDir, manager),
    },
    {
      method: 'POST',
      path: '/api/adapters/manifests/verify',
      handler: ({ body }) => {
        const files = verifyFiles(body?.files);
        return { ok: files.every((file) => file.ok), files };
      },
    },
    {
      method: 'POST',
      path: '/api/adapters/manifests/update',
      handler: ({ body, manager, configDir }) => {
        const files = verifyFiles(body?.files);
        const failed = files.filter((file) => !file.ok);
        if (failed.length) {
          throw createProtocolError('MANIFEST_VERIFY_FAILED', `清单校验失败：${failed.map((file) => `${file.name}: ${file.error}`).join('；')}`, 400);
        }
        if (body?.apply !== true) return { applied: false, verified: files };
        const written = writeManifestOverrides(configDir, body.files.map((entry, index) => ({ ...entry, name: files[index].name })));
        const reload = reloadManifests(manager, configDir);
        return { applied: true, written, verified: files, reload };
      },
    },
    {
      method: 'POST',
      path: '/api/adapters/manifests/remove',
      handler: ({ body, manager, configDir }) => {
        const names = (Array.isArray(body?.names) ? body.names : [])
          .map((name) => path.basename(String(name || '')))
          .filter((name) => MANIFEST_FILE_RE.test(name));
        if (!names.length) throw createProtocolError('INVALID_ARGUMENTS', '请选择要移除的清单覆盖', 400);
        const removed = [];
        for (const name of names) {
          const target = path.join(overrideDir(configDir), name);
          try {
            fs.rmSync(target, { force: true });
            removed.push(name);
          } catch {
            // already gone
          }
        }
        return { removed, reload: reloadManifests(manager, configDir) };
      },
    },
  ];
}

export function start({ configDir, logger = console, manager = null, env = process.env, defaultCwd = '' } = {}) {
  try {
    const result = restoreStaleInjections({ configDir });
    if (result.restored.length) logger?.warn?.(`[agentsplit] restored ${result.restored.length} stale MCP config injection(s)`);
    if (result.conflicts.length) logger?.warn?.(`[agentsplit] ${result.conflicts.length} MCP config injection(s) skipped: user config changed`);
  } catch (err) {
    logger?.warn?.(`[agentsplit] MCP injection reconciliation failed: ${err?.message || err}`);
  }
  const cleanups = [];
  // In the desktop app, pre-warm temporary MCP merges for already-installed
  // Pi/Embit so the first conversation works without any manual setup. Tests
  // and headless web servers do not set AGENTSPLIT_DESKTOP and stay untouched.
  if (env?.AGENTSPLIT_DESKTOP === '1' && manager?.runtime?.catalog?.byId && typeof manager._agentMcp === 'function') {
    try {
      const mcp = manager._agentMcp();
      if (mcp?.spec) {
        const targetCwd = path.resolve(String(defaultCwd || manager.defaultCwd || process.cwd()));
        for (const agentId of ['pi', 'embit']) {
          const adapter = manager.runtime.catalog.byId.get(agentId);
          if (!adapter?.executablePath) continue;
          if (agentId === 'embit') {
            const home = embitProjectHome(adapter.executablePath, targetCwd, env);
            if (!fs.existsSync(path.join(home, 'config.toml'))) continue;
          }
          const result = applyMcpInjection({
            agentId,
            adapter,
            cwd: targetCwd,
            projectPath: targetCwd,
            env,
            configDir,
            server: { command: mcp.spec.command, args: mcp.spec.args, env: mcp.spec.env },
          });
          if (result?.active && result.recordFile) {
            const recordFile = result.recordFile;
            cleanups.push(() => restoreMcpInjection({ recordFile }));
          }
        }
      }
    } catch (err) {
      logger?.warn?.(`[agentsplit] desktop MCP pre-injection skipped: ${err?.message || err}`);
    }
  }
  return () => {
    for (const cleanup of cleanups) {
      try { cleanup(); } catch (err) {
        logger?.warn?.(`[agentsplit] MCP pre-injection cleanup failed: ${err?.message || err}`);
      }
    }
  };
}
