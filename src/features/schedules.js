import os from 'node:os';
import path from 'node:path';
import { createAutomationService } from '../automation.js';
import { createProtocolError } from '../protocol.js';
import { createTaskBoardBridge } from '../autonomy/task-board-bridge.js';
import { checkProjectBudget } from '../project-budgets.js';
import { appendAudit } from '../audit.js';
import { listProjectGithubItems } from '../github.js';
import { setProactiveEventSink } from '../proactive-events.js';
import { remoteWorkerRun } from '../remote-worker.js';

const services = new Map();

function isMcpRequest(req) {
  return String(req?.headers?.['x-agentsplit-client'] || '').trim().toLowerCase() === 'mcp';
}

function requireUiAutomation(req, action) {
  if (isMcpRequest(req)) {
    throw createProtocolError('INSUFFICIENT_SCOPE', `MCP 客户端不能${action}自动化规则`, 403);
  }
}

function serviceFor(configDir) {
  const service = services.get(configDir);
  if (!service) throw createProtocolError('AUTOMATION_NOT_READY', '自动化服务尚未启动', 503);
  return service;
}

export const routes = [
  {
    method: 'GET', path: '/api/automation/rules',
    handler: async ({ configDir }) => {
      const service = serviceFor(configDir);
      const [rules, status] = await Promise.all([service.listRules(), service.status()]);
      return { rules, status, eventSources: service.listEventSources() };
    },
  },
  {
    method: 'POST', path: '/api/automation/rules',
    handler: async ({ configDir, body, req }) => {
      requireUiAutomation(req, '创建');
      return { status: 201, data: { rule: await serviceFor(configDir).createRule(body) } };
    },
  },
  {
    method: 'PATCH', path: '/api/automation/rules/:id',
    handler: async ({ configDir, params, body, req }) => {
      requireUiAutomation(req, '修改');
      return { rule: await serviceFor(configDir).updateRule(params.id, body) };
    },
  },
  {
    method: 'DELETE', path: '/api/automation/rules/:id',
    handler: async ({ configDir, params, req }) => {
      requireUiAutomation(req, '删除');
      return { ok: true, rule: await serviceFor(configDir).deleteRule(params.id) };
    },
  },
  {
    method: 'POST', path: '/api/automation/rules/:id/run',
    handler: async ({ configDir, params, body, req }) => {
      requireUiAutomation(req, '立即执行');
      return serviceFor(configDir).runRule(params.id, { now: body?.now });
    },
  },
  {
    method: 'GET', path: '/api/automation/runs',
    handler: async ({ configDir, query }) => ({
      runs: await serviceFor(configDir).listRuns({
        ruleId: query.get('ruleId') || undefined,
        limit: Number(query.get('limit')) || undefined,
      }),
    }),
  },
  {
    method: 'GET', path: '/api/automation/status',
    handler: async ({ configDir }) => {
      const service = serviceFor(configDir);
      return { ...(await service.status()), eventSources: service.listEventSources() };
    },
  },
  {
    method: 'POST', path: '/api/automation/events',
    handler: async ({ configDir, body, req }) => {
      requireUiAutomation(req, '注入事件到');
      return serviceFor(configDir).ingestEvent(body);
    },
  },
  {
    method: 'POST', path: '/api/automation/tick',
    handler: async ({ configDir, body, req }) => {
      requireUiAutomation(req, '触发');
      return serviceFor(configDir).tick(body?.now);
    },
  },
];

async function listPullRequests({ manager, defaultCwd, env, run }) {
  const paths = new Set();
  if (defaultCwd) paths.add(defaultCwd);
  for (const pane of manager?.listPanes?.() || []) {
    if (typeof pane.projectPath === 'string' && path.isAbsolute(pane.projectPath)) paths.add(pane.projectPath);
    if (typeof pane.cwd === 'string' && path.isAbsolute(pane.cwd)) paths.add(pane.cwd);
  }
  const projects = [...paths].slice(0, 12);
  // Each project needs its own `gh` call; run a few at a time so polling does
  // not wait for 12 CLI round-trips in sequence.
  const perProject = new Array(projects.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(4, projects.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= projects.length) return;
      const projectPath = projects[index];
      const items = [];
      try {
        const result = await listProjectGithubItems('prs', projectPath, { env, run, limit: 20, state: 'open' });
        for (const item of result?.items || []) {
          const number = Number(item?.number);
          if (!Number.isInteger(number) || number <= 0) continue;
          const repo = item?.repository?.nameWithOwner || item?.repository?.fullName || item?.repository || item?.repo || '';
          items.push({
            number,
            projectPath,
            repo: typeof repo === 'string' ? repo : '',
            headSha: item?.headRefOid || item?.headSha || '',
            updatedAt: item?.updatedAt || '',
            state: item?.state || '',
          });
        }
      } catch {
        // A non-GitHub project is a valid project; PR polling simply skips it.
      }
      perProject[index] = items;
    }
  });
  await Promise.all(workers);
  return perProject.flat();
}

export async function start({ manager, configDir, env = process.env, defaultCwd, logger = console, run, githubRun, webhookNotifier, broadcast } = {}) {
  if (!configDir) return () => {};
  if (services.has(configDir)) return () => {};
  const board = createTaskBoardBridge({ configDir, manager, env, run });
  const roots = [...new Set([defaultCwd || manager?.defaultCwd, os.homedir()].filter(Boolean).map((item) => path.resolve(item)))];
  const service = await createAutomationService({
    configDir,
    allowedProjectRoots: roots,
    env,
    log: logger,
    callbacks: {
      async createTask(input) {
        const result = await board('POST', '/api/tasks', {
          title: input.title,
          description: input.description || '',
          priority: input.priority || 'normal',
          projectPath: input.projectPath || defaultCwd || manager?.defaultCwd || '',
          source: 'automation',
          ruleId: input.ruleId || '',
          ruleName: input.ruleName || '',
        });
        return result?.task || result;
      },
      async getTask({ taskId }) {
        const result = await board('GET', '/api/tasks');
        const task = (result?.tasks || []).find((item) => item.id === taskId);
        if (!task) return null;
        return { ...task };
      },
      async dispatchTask({ taskId, prompt }) {
        const current = await board('GET', '/api/tasks');
        const task = (current?.tasks || []).find((item) => item.id === taskId);
        const text = String(prompt || task?.description || task?.title || '').trim().slice(0, 6000);
        if (!task) throw createProtocolError('TASK_NOT_FOUND', `任务不存在：${taskId}`, 404);
        if (!text) throw createProtocolError('INVALID_ARGUMENTS', '自动派发缺少提示词', 400);
        const items = [{ id: taskId, prompt: text }];
        const preview = await board('POST', '/api/tasks/dispatch', { action: 'preview', revision: current.revision, items });
        const entry = (preview?.plan || [])[0];
        if (!entry) throw createProtocolError('PANE_NOT_READY', `任务「${task.title || taskId}」没有可用的空闲 Agent`, 409);
        const sent = await board('POST', '/api/tasks/dispatch', {
          action: 'send', revision: preview.revision,
          items: [{ ...entry, prompt: text }],
        });
        if (!Array.isArray(sent?.sent) || !sent.sent.includes(taskId)) {
          throw createProtocolError('DISPATCH_FAILED', `任务「${task.title || taskId}」写入 Agent 失败，保留为待办`, 502, sent);
        }
        return sent;
      },
      async checkBudget({ projectPath }) {
        return checkProjectBudget({ configDir, projectPath, env, log: logger });
      },
      async remoteWorker({ workspaceId, role, name, command, cwd, remotePath, timeoutMs, queueTimeoutMs, sync, projectPath, causationDepth, ruleId, ruleName }) {
        if (sync === true && !projectPath) {
          throw createProtocolError('INVALID_ARGUMENTS', '远程 worker 的 sync=true 需要 projectPath', 400);
        }
        const result = await remoteWorkerRun({
          configDir, env,
          workspaceId, role, name, command, cwd, remotePath, timeoutMs, queueTimeoutMs,
          ...(Number.isInteger(causationDepth) && causationDepth > 0 ? { causationDepth } : {}),
          ...(sync && projectPath ? { localPath: projectPath, source: 'auto', incremental: true } : {}),
        });
        if (result?.ok === false) {
          throw createProtocolError(
            'REMOTE_WORKER_FAILED',
            result.error || (result.phase === 'sync' ? '远程 worker 同步失败' : '远程 worker 启动失败'),
            502,
            { result },
          );
        }
        return { ...result, ruleId, ruleName };
      },
      async runScript({ projectPath, command, ruleId, ruleName }) {
        if (!manager?.spawn) throw createProtocolError('AUTOMATION_ACTION_UNAVAILABLE', '当前服务没有可用的终端管理器', 503);
        const pane = manager.spawn({
          adapterId: 'shell',
          cwd: projectPath,
          projectPath,
          title: `自动化: ${String(ruleName || ruleId || '脚本').slice(0, 60)}`,
          initialCommand: command,
        });
        return { ok: true, paneId: pane?.id || '', command };
      },
      async notify(payload) {
        let webhook = null;
        try {
          if (webhookNotifier?.notify) {
            webhook = await webhookNotifier.notify({
              type: 'automation',
              title: payload.title,
              body: payload.body,
              silent: payload.silent,
              ruleId: payload.ruleId,
              ruleName: payload.ruleName,
            });
          }
        } catch (error) {
          logger.warn?.(`[agentsplit] automation notification failed: ${error?.message || error}`);
        }
        try { broadcast?.({ type: 'automation-notification', payload: { title: payload.title, body: payload.body, silent: payload.silent, ruleId: payload.ruleId } }); } catch { /* best effort */ }
        return { ok: true, webhook };
      },
      async listPullRequests() {
        return listPullRequests({ manager, defaultCwd: defaultCwd || manager?.defaultCwd, env, run: githubRun || run });
      },
      async audit(entry) {
        await appendAudit(configDir, entry);
      },
    },
  });
  services.set(configDir, service);
  setProactiveEventSink((event) => service.ingestEvent(event));
  return async () => {
    setProactiveEventSink(null);
    if (services.get(configDir) === service) services.delete(configDir);
    await service.stop();
  };
}
