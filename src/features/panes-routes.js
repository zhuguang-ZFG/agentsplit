import os from 'node:os';
import { isAvailableAgent, comparisonTarget, matchesTarget } from '../../public/src/comparison-target.js';
import { enrichDispatch } from '../capabilities/task-context.js';
import { resolveWorkingDirectory } from '../shell.js';
import { readSettings } from '../settings.js';
import { resolveMagpieUrl, resolveMagpieApiKey } from '../magpie.js';
import { configureEmbitProject, readEmbitConfig, initializeAndConfigureEmbitProject } from '../embit.js';
import { buildAsciicastV2, asciicastFilename } from '../asciinema.js';
import { aggregatePaneResources, createProcessChildrenIndex, paneTreePids } from '../pane-resources.js';

const MAX_PANE_INPUT_CHARS = 100000;
const RESOURCE_CACHE_TTL_MS = 2000;
const resourceStates = new WeakMap();

function routeError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function resourceState(manager) {
  let state = resourceStates.get(manager);
  if (!state) {
    state = { previous: new Map(), request: null, cache: null };
    resourceStates.set(manager, state);
  }
  return state;
}

function paneScreen(manager, paneId, lines) {
  const parsed = Number.parseInt(lines || '', 10);
  return manager.getScreenText(paneId, { lines: Number.isFinite(parsed) ? parsed : 120 });
}

export const routes = [
  {
    method: 'GET', path: '/api/state',
    handler: ({ statePayload }) => statePayload(),
  },
  {
    method: 'GET', path: '/api/state/wait', manual: true,
    handler: ({ query, res, sendJson, paneVersions, getAttentionVersion, registerVersionWaiter }) => {
      const sinceRaw = query.get('since');
      const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
      const timeoutRaw = Number.parseInt(query.get('timeoutMs') || '', 10);
      const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(600000, Math.max(0, timeoutRaw)) : 0;
      const attention = query.get('attention') === '1';
      const key = attention ? 'attention' : '*';
      const currentVersion = () => (attention ? getAttentionVersion() : (paneVersions.get('*') || 0));
      const respond = (timedOut) => {
        const version = currentVersion();
        sendJson(res, 200, { version, changed: since !== null && version !== since, timedOut });
      };
      if (since === null || currentVersion() !== since || timeoutMs === 0) {
        respond(false);
        return undefined;
      }
      registerVersionWaiter(key, timeoutMs, res, respond);
      return undefined;
    },
  },
  {
    method: 'GET', path: '/api/panes/resources',
    handler: async ({ query, manager }) => {
      const state = resourceState(manager);
      const forceRefresh = query.get('fresh') === '1';
      const paneSignature = manager.listPanes()
        .map((pane) => `${pane.id}:${pane.pid || 0}:${pane.status || ''}`).join('|');
      if (!forceRefresh && state.cache && state.cache.signature === paneSignature &&
          Date.now() - state.cache.at < RESOURCE_CACHE_TTL_MS) {
        return state.cache.data;
      }
      if (!state.request) {
        state.request = (async () => {
          const panes = manager.listPanes();
          const snapshot = manager.sampler?.getSnapshot?.() || new Map();
          const children = createProcessChildrenIndex(snapshot);
          const pids = new Set();
          for (const pane of panes) {
            for (const pid of paneTreePids(snapshot, pane.pid, children)) pids.add(pid);
          }
          let usage = new Map();
          if (manager.sampler?.queryUsage) {
            try { usage = await manager.sampler.queryUsage(Array.from(pids)); } catch { usage = new Map(); }
          }
          const now = Date.now();
          if (!state.previous.__at || now - state.previous.__at > 30000) state.previous = new Map();
          const aggregated = aggregatePaneResources({
            panes, snapshot, usage, previous: state.previous, now,
            cpuCount: os.cpus().length, children,
          });
          state.previous = aggregated.next;
          const payload = { at: now, panes: aggregated.panes };
          state.cache = {
            at: now,
            signature: panes.map((pane) => `${pane.id}:${pane.pid || 0}:${pane.status || ''}`).join('|'),
            data: payload,
          };
          return payload;
        })();
      }
      try {
        return await state.request;
      } finally {
        state.request = null;
      }
    },
  },
  {
    method: 'POST', path: '/api/panes',
    handler: async ({ body, runtime, manager, env, settingsFile, runSerializedEmbitInit, logger }) => {
      let envOverrides = null;
      const embitModel = typeof body?.magpieModel === 'string' ? body.magpieModel.trim() : '';
      if (body?.adapterId === 'embit') {
        const adapter = runtime.catalog.byId.get('embit');
        const executable = adapter?.executablePath;
        if (!executable) throw routeError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
        let cwdTarget;
        try {
          cwdTarget = resolveWorkingDirectory(body.cwd, manager.defaultCwd);
        } catch (err) {
          throw routeError(400, err?.message || '工作目录不存在', 'INVALID_DIR');
        }
        if (embitModel) {
          const magpieBaseUrl = `${resolveMagpieUrl(env).replace(/\/+$/, '')}/v1`;
          const apiKey = resolveMagpieApiKey({ env });
          envOverrides = await runSerializedEmbitInit(cwdTarget, async () => {
            const config = readEmbitConfig(executable, cwdTarget, env);
            if (config.initialized) {
              configureEmbitProject({
                agentExecutable: executable, cwd: cwdTarget, env, model: embitModel,
                baseUrl: magpieBaseUrl, providerType: 'openai', apiKeyEnv: 'EMBIT_API_KEY',
              });
              return { EMBIT_API_KEY: apiKey };
            }
            return { EMBIT_MODEL: embitModel, EMBIT_BASE_URL: magpieBaseUrl, EMBIT_API_KEY: apiKey };
          });
        } else {
          await runSerializedEmbitInit(cwdTarget, async () => {
            const config = readEmbitConfig(executable, cwdTarget, env);
            if (!config.initialized) {
              const preset = (await readSettings(settingsFile)).embitDefault;
              if (preset?.model && preset?.baseUrl) {
                try {
                  await initializeAndConfigureEmbitProject({
                    agentExecutable: executable, cwd: cwdTarget, env,
                    model: preset.model, baseUrl: preset.baseUrl, providerType: preset.providerType,
                    apiKeyEnv: preset.apiKeyEnv, credentialSourceProject: preset.sourceProject,
                  });
                } catch (err) {
                  logger?.warn?.(`[agentsplit] could not apply default Embit config: ${err?.message || err}`);
                }
              }
            }
          });
        }
      }
      const pane = manager.spawn({
        adapterId: body?.adapterId,
        cwd: body?.cwd,
        projectPath: body?.projectPath || null,
        cols: body?.cols,
        rows: body?.rows,
        title: body?.title,
        shellProfileId: body?.shellProfileId,
        initialCommand: body?.initialCommand,
        resumeSession: body?.resumeSession,
        remote: body?.remote,
        envOverrides,
      });
      return { status: 201, data: { pane } };
    },
  },
  {
    method: 'POST', path: '/api/panes/:id/release-claim',
    handler: ({ params, body, manager }) => ({
      ok: true, paneId: params.id, released: manager.releaseDelegateClaim?.(params.id, body?.claimToken) === true,
    }),
  },
  {
    method: 'GET', path: '/api/panes/:id/export-cast',
    handler: ({ params, manager, res, securityHeaders, recordRequestAudit }) => {
      const paneId = params.id;
      const exported = manager.exportAsciicast?.(paneId);
      if (!exported || !exported.pane) throw routeError(404, '窗格不存在');
      const cast = buildAsciicastV2(exported.recording, {
        title: exported.pane?.title || paneId,
        command: exported.pane?.command || '',
      });
      const filename = asciicastFilename({
        title: exported.pane?.title || paneId, paneId, exportedAt: new Date(),
      });
      securityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'application/x-asciicast; charset=utf-8',
        'Content-Length': Buffer.byteLength(cast, 'utf8'),
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'X-AgentSplit-Cast-Frames': String(Array.isArray(exported.recording?.frames) ? exported.recording.frames.length : 0),
        'X-AgentSplit-Cast-Truncated': exported.recording?.truncated ? '1' : '0',
      });
      res.end(cast);
      recordRequestAudit(res, 200);
      return undefined;
    },
  },
  {
    method: 'GET', path: '/api/panes/:id/wait', manual: true,
    handler: ({ params, query, res, sendJson, manager, paneVersions, registerVersionWaiter }) => {
      const paneId = params.id;
      const sinceRaw = query.get('since');
      const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
      const timeoutRaw = Number.parseInt(query.get('timeoutMs') || '', 10);
      const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(600000, Math.max(0, timeoutRaw)) : 0;
      const snapshot = () => {
        const meta = manager.getMeta(paneId);
        return { paneId, exists: Boolean(meta), version: meta ? (paneVersions.get(paneId) || 0) : 0, pane: meta || null };
      };
      const initial = snapshot();
      if (since === null) {
        sendJson(res, 200, { ...initial, changed: false, timedOut: false });
        return undefined;
      }
      if (!initial.exists || initial.version !== since || timeoutMs === 0) {
        sendJson(res, 200, { ...initial, changed: initial.exists && initial.version !== since, timedOut: false });
        return undefined;
      }
      registerVersionWaiter(paneId, timeoutMs, res, (timedOut) => {
        const current = snapshot();
        sendJson(res, 200, { ...current, changed: !current.exists || current.version !== since, timedOut });
      });
      return undefined;
    },
  },
  {
    method: 'GET', path: '/api/panes/:id/screen',
    handler: ({ params, query, manager }) => {
      const meta = manager.getMeta(params.id);
      if (!meta) throw routeError(404, '窗格不存在');
      const screen = paneScreen(manager, params.id, query.get('lines'));
      if (!screen) throw routeError(404, '窗格不存在');
      return { paneId: params.id, ...screen, pane: meta };
    },
  },
  {
    method: 'POST', path: '/api/panes/:id/input',
    handler: async ({ params, body, manager, configDir, env }) => {
      const paneId = params.id;
      let data = typeof body?.data === 'string' ? body.data : '';
      if (!data.length || data.length > MAX_PANE_INPUT_CHARS) {
        throw routeError(400, `输入内容须为 1–${MAX_PANE_INPUT_CHARS} 字符`);
      }
      const meta = manager.getMeta(paneId);
      if (!meta) throw routeError(404, '窗格不存在');
      if (!meta.running) throw routeError(409, '窗格未在运行', 'PANE_NOT_RUNNING');
      if (meta.inputLocked) throw routeError(409, '窗格输入已锁定', 'INPUT_LOCKED');
      let claimToken = null;
      if (body?.requireIdleAgent === true) {
        if (!isAvailableAgent(meta)) throw routeError(409, '窗格当前不可委派（忙碌、已锁定或已被其他委派占用）', 'PANE_NOT_READY');
        const projectPath = meta.projectPath || meta.cwd;
        if (body.submit === true && !meta.remote && projectPath && data.length < 6000 && !/[\r\n]/.test(data)) {
          const target = comparisonTarget(meta);
          [data] = await enrichDispatch(configDir, env, [{ projectPath }], [{ prompt: data }]);
          const live = manager.getMeta(paneId);
          if (!isAvailableAgent(live) || live.remote || !matchesTarget(live, target)) {
            throw routeError(409, '检索期间委派目标已变化，请重新选择', 'PANE_NOT_READY');
          }
        }
        claimToken = manager.claimIdleAgent(paneId, { ttlMs: body?.claimTtlMs, issueToken: true });
        if (typeof claimToken !== 'string' || !claimToken) throw routeError(409, '窗格已被其他委派占用', 'PANE_BUSY');
      }
      const payload = body?.submit === true && !data.endsWith('\r') ? `${data}\r` : data;
      if (!manager.write(paneId, payload)) {
        if (claimToken) manager.releaseDelegateClaim(paneId, claimToken);
        throw routeError(409, '窗格未接受输入', 'WRITE_FAILED');
      }
      return { ok: true, paneId, bytes: Buffer.byteLength(payload), ...(claimToken ? { claimToken } : {}) };
    },
  },
  {
    method: 'POST', path: '/api/panes/:id/restart',
    handler: ({ params, manager }) => ({ pane: manager.restart(params.id) }),
  },
  {
    method: 'POST', path: '/api/panes/:id/input-lock',
    handler: ({ params, body, manager }) => setInputLock(manager, params.id, body),
  },
  {
    method: 'PUT', path: '/api/panes/:id/input-lock',
    handler: ({ params, body, manager }) => setInputLock(manager, params.id, body),
  },
  {
    method: 'PATCH', path: '/api/panes/:id/input-lock',
    handler: ({ params, body, manager }) => setInputLock(manager, params.id, body),
  },
  {
    method: 'PATCH', path: '/api/panes/:id',
    handler: ({ params, body, manager }) => {
      const paneId = params.id;
      if (Object.prototype.hasOwnProperty.call(body || {}, 'agentOverride')) manager.setAgentOverride(paneId, body.agentOverride);
      if (Object.prototype.hasOwnProperty.call(body || {}, 'title')) manager.rename(paneId, body.title);
      if (Object.prototype.hasOwnProperty.call(body || {}, 'inputLocked')) manager.setInputLock(paneId, body.inputLocked === true);
      return { pane: manager.getMeta(paneId) };
    },
  },
  {
    method: 'DELETE', path: '/api/panes/:id',
    handler: ({ params, manager }) => {
      if (!manager.kill(params.id)) throw routeError(404, '窗格不存在');
      return { ok: true };
    },
  },
];

function setInputLock(manager, paneId, body) {
  const pane = manager.setInputLock(paneId, body?.locked === true);
  if (!pane) throw routeError(404, '窗格不存在');
  return { pane };
}
