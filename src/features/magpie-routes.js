import os from 'node:os';
import path from 'node:path';
import {
  resolveMagpieUrl,
  magpieQuota,
  magpieUsage,
  selectMagpieModel,
  magpiePluginsList,
  setMagpiePluginState,
  updateMagpiePlugins,
  listMagpieProviders,
  addMagpieProvider,
  updateMagpieProvider,
  deleteMagpieProvider,
  testMagpieProvider,
  listMagpieProfiles,
  magpieProfileAction,
  getProjectProfileBinding,
  setProjectProfileBinding,
  applyProjectProfileBinding,
  renameProjectProfileBindings,
  testAllMagpieProviders,
  installMagpiePlugin,
  removeMagpiePlugin,
  setMagpiePluginAutoUpdate,
} from '../magpie.js';
import {
  describeEmbit,
  readEmbitConfig,
  initializeAndConfigureEmbitProject,
  saveEmbitProjectCredential,
  clearEmbitProjectCredential,
  secureEmbitProjectCredential,
  testEmbitModel,
  inspectEmbitDoctor,
} from '../embit.js';
import {
  detectCcsStatus,
  backupCcsConfig,
  listCcsProviders,
  importCcsProviders,
  rollbackCcsImport,
} from '../ccs.js';
import {
  listNewapiChannels,
  testNewapiChannel,
  setNewapiChannelStatus,
  createNewapiChannel,
  updateNewapiChannel,
  deleteNewapiChannel,
  fixNewapiChannels,
} from '../newapi.js';
import { describeOmpAsync, describePi } from '../omp-pi.js';
import { resolveWorkingDirectory } from '../shell.js';

function routeError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

/** Map a helper failure to the original `{ status, error, code }` reply. */
function helperFailure(error, status, fallback) {
  return routeError(Number(error?.status) || status, error?.message || fallback, error?.code);
}

function profileStore(ctx) {
  return ctx.projectProfilesFile || path.join(ctx.configDir, 'project-profiles.json');
}

function ccsHistoryFile(ctx) {
  return ctx.ccsImportHistoryFile || path.join(ctx.configDir, 'ccs-imports.json');
}

function credentialStore(body) {
  return body.credentialStore === 'file' || body.credentialStore === 'windows-dpapi'
    ? body.credentialStore
    : undefined;
}

export const routes = [
  {
    method: 'GET', path: '/api/magpie/logs',
    handler: ({ query, magpie }) => (
      magpie.getLogs
        ? magpie.getLogs({ lines: Number(query.get('lines') || 200) })
        : { lines: [], logFile: null }
    ),
  },
  {
    method: 'GET', path: '/api/magpie/status',
    handler: ({ magpie }) => magpie.status(),
  },
  {
    method: 'POST', path: '/api/magpie/start',
    handler: ({ magpie }) => magpie.start(),
  },
  {
    method: 'POST', path: '/api/magpie/stop',
    handler: ({ magpie }) => magpie.stop(),
  },
  {
    method: 'GET', path: '/api/magpie/quota',
    handler: ({ env, options }) => magpieQuota({ env, run: options?.magpieCliRun }),
  },
  {
    method: 'GET', path: '/api/magpie/usage',
    handler: ({ env, options, query }) => magpieUsage({
      env,
      range: query.get('range') || '7d',
      run: options?.magpieCliRun,
    }),
  },
  {
    method: 'POST', path: '/api/magpie/select-model',
    handler: async ({ body, env, options }) => {
      try {
        return await selectMagpieModel({
          agent: body.agent,
          model: body.model,
          env,
          run: options?.magpieCliRun,
        });
      } catch (error) {
        throw helperFailure(error, 400, '切换模型失败');
      }
    },
  },
  {
    method: 'GET', path: '/api/magpie/providers',
    handler: ({ env }) => listMagpieProviders({ env, home: os.homedir() }),
  },
  {
    method: 'POST', path: '/api/magpie/provider',
    handler: async ({ body, env, options }) => {
      try {
        const action = String(body.action || '').trim();
        if (action === 'add') {
          return await addMagpieProvider({
            name: body.name,
            protocol: body.protocol,
            baseUrl: body.baseUrl,
            apiKey: body.apiKey,
            models: body.models,
            env,
            home: os.homedir(),
            run: options?.magpieCliRun,
          });
        }
        if (action === 'update') {
          return await updateMagpieProvider({
            id: body.id,
            name: body.name,
            baseUrl: body.baseUrl,
            apiKey: body.apiKey,
            models: body.models,
            env,
            home: os.homedir(),
            run: options?.magpieCliRun,
          });
        }
        if (action === 'remove') {
          return await deleteMagpieProvider({
            id: body.id,
            env,
            home: os.homedir(),
            run: options?.magpieCliRun,
          });
        }
        if (action === 'test') {
          return await testMagpieProvider({ id: body.id, env, run: options?.magpieCliRun });
        }
        if (action === 'test-all') {
          return await testAllMagpieProviders({ env, home: os.homedir(), run: options?.magpieCliRun });
        }
        throw routeError(400, '不支持的 Provider 操作', 'INVALID_PROVIDER_ACTION');
      } catch (error) {
        throw helperFailure(error, 400, 'Provider 操作失败');
      }
    },
  },
  {
    method: 'GET', path: '/api/magpie/profiles',
    handler: ({ query, env, ...ctx }) => {
      const projectPath = query.get('path') || '';
      const data = listMagpieProfiles({ env, home: os.homedir() });
      const bound = projectPath
        ? getProjectProfileBinding(profileStore(ctx), projectPath, { platform: process.platform })
        : null;
      return {
        ...data,
        projectPath: projectPath || null,
        boundProfile: bound?.profile || null,
        boundAt: bound?.updatedAt || null,
      };
    },
  },
  {
    method: 'POST', path: '/api/magpie/profile',
    handler: async (ctx) => {
      const { body, env, options } = ctx;
      try {
        const action = String(body.action || '').trim();
        if (action === 'bind' || action === 'unbind') {
          if (action === 'bind') {
            const profiles = listMagpieProfiles({ env, home: os.homedir() });
            const target = String(body.name || '').trim();
            if (!profiles.profiles.some((item) => item.name === target)) {
              throw routeError(404, `Profile 不存在：${target || '（空）'}`, 'PROFILE_NOT_FOUND');
            }
            const binding = setProjectProfileBinding(profileStore(ctx), body.path, target, {
              platform: process.platform,
            });
            return { ok: true, action, projectPath: body.path, boundProfile: binding.profile };
          }
          setProjectProfileBinding(profileStore(ctx), body.path, null, { platform: process.platform });
          return { ok: true, action, projectPath: body.path, boundProfile: null };
        }
        if (!['save', 'use', 'rm', 'rename'].includes(action)) {
          throw routeError(400, '不支持的 Profile 操作', 'INVALID_PROFILE_ACTION');
        }
        const data = await magpieProfileAction({
          action,
          name: body.name,
          newName: body.newName,
          env,
          run: options?.magpieCliRun,
        });
        if (action === 'rename') {
          renameProjectProfileBindings(profileStore(ctx), body.name, body.newName);
        }
        return data;
      } catch (error) {
        throw helperFailure(error, 400, 'Profile 操作失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/magpie/profile/apply',
    handler: async (ctx) => {
      const { body, env, options } = ctx;
      try {
        return await applyProjectProfileBinding({
          file: profileStore(ctx),
          projectPath: body.path,
          env,
          run: options?.magpieCliRun,
          platform: process.platform,
        });
      } catch (error) {
        throw helperFailure(error, 400, '应用 Profile 失败');
      }
    },
  },
  {
    method: 'GET', path: '/api/magpie/plugins',
    handler: ({ env, options }) => magpiePluginsList({ env, run: options?.magpieCliRun }),
  },
  {
    method: 'POST', path: '/api/magpie/plugin',
    handler: async ({ body, env, options }) => {
      try {
        const action = String(body.action || '').trim();
        if (action === 'update') {
          return await updateMagpiePlugins({ env, run: options?.magpieCliRun });
        }
        if (action === 'on' || action === 'off') {
          return await setMagpiePluginState({ action, spec: body.spec, env, run: options?.magpieCliRun });
        }
        if (action === 'add') {
          return await installMagpiePlugin({ spec: body.spec, env, run: options?.magpieCliRun });
        }
        if (action === 'rm') {
          return await removeMagpiePlugin({ spec: body.spec, env, run: options?.magpieCliRun });
        }
        if (action === 'autoupdate') {
          return await setMagpiePluginAutoUpdate({ spec: body.spec, mode: body.mode, env, run: options?.magpieCliRun });
        }
        throw routeError(400, '不支持的插件操作', 'INVALID_PLUGIN_ACTION');
      } catch (error) {
        throw helperFailure(error, 400, '插件操作失败');
      }
    },
  },
  {
    method: 'GET', path: '/api/ccs/status',
    handler: async ({ query, env, manager, runtime, options }) => {
      let projectEmbit = null;
      try {
        const target = resolveWorkingDirectory(
          query.get('path') || manager.defaultCwd,
          manager.defaultCwd,
        );
        const adapter = runtime.catalog.byId.get('embit');
        if (adapter?.executablePath) {
          const cfg = readEmbitConfig(adapter.executablePath, target, env);
          if (cfg.initialized) {
            projectEmbit = { configFile: cfg.configFile, baseUrl: cfg.baseUrl, model: cfg.model };
          }
        }
      } catch {
        projectEmbit = null;
      }
      return detectCcsStatus({
        env,
        home: os.homedir(),
        projectEmbit,
        probePort: options?.ccsProbePort,
      });
    },
  },
  {
    method: 'GET', path: '/api/ccs/providers',
    handler: async ({ env }) => {
      try {
        return await listCcsProviders({ env, home: os.homedir() });
      } catch (error) {
        throw helperFailure(error, 400, '读取 CCS Provider 失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/ccs/import',
    handler: async (ctx) => {
      const { body, env, options } = ctx;
      try {
        return await importCcsProviders({
          ids: body.ids,
          env,
          home: os.homedir(),
          run: options?.magpieCliRun,
          historyFile: ccsHistoryFile(ctx),
        });
      } catch (error) {
        throw helperFailure(error, 400, '导入 CCS Provider 失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/ccs/rollback',
    handler: async (ctx) => {
      const { body, env, options } = ctx;
      try {
        return await rollbackCcsImport({
          batchId: body.batchId,
          historyFile: ccsHistoryFile(ctx),
          env,
          run: options?.magpieCliRun,
        });
      } catch (error) {
        throw helperFailure(error, 400, '回滚 CCS 导入失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/ccs/backup',
    handler: async ({ env, runtime }) => {
      try {
        const data = await backupCcsConfig({
          env,
          home: os.homedir(),
          backupRoot: path.join(runtime.configDir, 'backups'),
        });
        return { status: 201, data };
      } catch (error) {
        throw helperFailure(error, 400, '备份 CCS 失败');
      }
    },
  },
  {
    method: 'GET', path: '/api/newapi/channels',
    handler: async ({ env, options }) => {
      try {
        return await listNewapiChannels({
          env,
          home: options?.home,
          secretsFile: options?.newapiSecretsFile,
          fetchImpl: options?.newapiFetch,
          timeoutMs: options?.newapiTimeoutMs,
        });
      } catch (error) {
        throw helperFailure(error, 502, '读取 NewAPI 渠道失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/newapi/channel',
    handler: async ({ body, env, options }) => {
      try {
        const action = String(body.action || '').trim();
        if (action === 'test') {
          return await testNewapiChannel({
            id: body.id,
            model: body.model,
            env,
            home: options?.home,
            secretsFile: options?.newapiSecretsFile,
            fetchImpl: options?.newapiFetch,
            timeoutMs: options?.newapiTestTimeoutMs,
            overallTimeoutMs: options?.newapiTestOverallTimeoutMs ?? options?.newapiTestTimeoutMs,
          });
        }
        if (action === 'set-status') {
          return await setNewapiChannelStatus({
            id: body.id,
            status: body.status,
            env,
            home: options?.home,
            secretsFile: options?.newapiSecretsFile,
            fetchImpl: options?.newapiFetch,
            timeoutMs: options?.newapiTimeoutMs,
          });
        }
        if (action === 'create') {
          return await createNewapiChannel({
            channel: body.channel,
            env,
            home: options?.home,
            secretsFile: options?.newapiSecretsFile,
            fetchImpl: options?.newapiFetch,
            timeoutMs: options?.newapiWriteTimeoutMs,
          });
        }
        if (action === 'update') {
          return await updateNewapiChannel({
            id: body.id,
            channel: body.channel,
            env,
            home: options?.home,
            secretsFile: options?.newapiSecretsFile,
            fetchImpl: options?.newapiFetch,
            timeoutMs: options?.newapiWriteTimeoutMs,
          });
        }
        if (action === 'remove') {
          return await deleteNewapiChannel({
            id: body.id,
            env,
            home: options?.home,
            secretsFile: options?.newapiSecretsFile,
            fetchImpl: options?.newapiFetch,
            timeoutMs: options?.newapiWriteTimeoutMs,
          });
        }
        if (action === 'fix') {
          return await fixNewapiChannels({
            env,
            home: options?.home,
            secretsFile: options?.newapiSecretsFile,
            fetchImpl: options?.newapiFetch,
            timeoutMs: options?.newapiFixTimeoutMs,
          });
        }
        throw routeError(400, '不支持的 NewAPI 操作', 'INVALID_NEWAPI_ACTION');
      } catch (error) {
        throw helperFailure(error, 400, '操作 NewAPI 渠道失败');
      }
    },
  },
  {
    method: 'GET', path: '/api/embit/status',
    handler: async ({ query, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('embit');
        const executable = adapter?.executablePath || null;
        const env = runtime.env || process.env;
        return await describeEmbit(executable, target, env);
      } catch (error) {
        throw helperFailure(error, 400, '无法读取工程目录');
      }
    },
  },
  {
    method: 'GET', path: '/api/omp/status',
    handler: async ({ query, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('omp');
        return await describeOmpAsync(adapter?.executablePath || null, target, runtime.env || process.env);
      } catch (error) {
        throw helperFailure(error, 400, '无法读取工程目录');
      }
    },
  },
  {
    method: 'GET', path: '/api/pi/status',
    handler: async ({ query, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(query.get('path') || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('pi');
        return describePi(adapter?.executablePath || null, target, runtime.env || process.env);
      } catch (error) {
        throw helperFailure(error, 400, '无法读取工程目录');
      }
    },
  },
  {
    method: 'POST', path: '/api/embit/configure',
    handler: async ({ body, env, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('embit');
        const executable = adapter?.executablePath;
        if (!executable) {
          throw routeError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
        }
        const baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim()
          ? body.baseUrl.trim()
          : `${resolveMagpieUrl(env).replace(/\/+$/, '')}/v1`;
        const data = await initializeAndConfigureEmbitProject({
          agentExecutable: executable,
          cwd: target,
          env,
          model: body.model,
          baseUrl,
          providerType: body.providerType || 'openai',
          apiKeyEnv: body.apiKeyEnv || 'EMBIT_API_KEY',
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
          credentialSourceProject:
            typeof body.credentialSourceProject === 'string' ? body.credentialSourceProject.trim() : '',
          credentialStore: credentialStore(body),
        });
        return { ...data, info: await describeEmbit(executable, target, env) };
      } catch (error) {
        throw helperFailure(error, 400, '配置 Embit 失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/embit/credential',
    handler: async ({ body, env, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('embit');
        const executable = adapter?.executablePath;
        if (!executable) {
          throw routeError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
        }
        const action = String(body.action || '').trim();
        let data;
        if (action === 'save') {
          data = await saveEmbitProjectCredential(executable, target, env, {
            apiKeyEnv: body.apiKeyEnv || 'EMBIT_API_KEY',
            apiKey: body.apiKey,
            credentialStore: credentialStore(body),
          });
        } else if (action === 'clear') {
          data = await clearEmbitProjectCredential(executable, target, env, {
            apiKeyEnv: body.apiKeyEnv || 'EMBIT_API_KEY',
          });
        } else if (action === 'secure') {
          data = await secureEmbitProjectCredential(executable, target, env);
        } else {
          throw routeError(400, '不支持的 Embit 凭据操作', 'INVALID_CREDENTIAL_ACTION');
        }
        return { ...data, info: await describeEmbit(executable, target, env) };
      } catch (error) {
        throw helperFailure(error, 400, '更新 Embit 凭据失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/embit/doctor',
    handler: async ({ body, env, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('embit');
        const executable = adapter?.executablePath;
        if (!executable) {
          throw routeError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
        }
        return await inspectEmbitDoctor(executable, target, env);
      } catch (error) {
        throw helperFailure(error, 400, '读取 Embit 诊断失败');
      }
    },
  },
  {
    method: 'POST', path: '/api/embit/test',
    handler: async ({ body, env, manager, runtime }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const adapter = runtime.catalog.byId.get('embit');
        const executable = adapter?.executablePath;
        if (!executable) {
          throw routeError(400, '未检测到 Embit 可执行文件', 'EMBIT_UNAVAILABLE');
        }
        return await testEmbitModel({ agentExecutable: executable, cwd: target, env });
      } catch (error) {
        throw helperFailure(error, 400, '测试 Embit 模型连接失败');
      }
    },
  },
];
