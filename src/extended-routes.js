import crypto from 'node:crypto';
import { createRouteTable } from './route-table.js';
import { resolveWorkingDirectory } from './shell.js';
import { sanitizeAuditText } from './audit.js';
import { applyUnifiedPatch } from './capabilities/apply-patch.js';
import { runVerification, suggestVerifyCommands } from './capabilities/verify.js';
import { getDiagnostics, afterWrite } from './capabilities/diagnostics.js';
import { rememberMemory, recallMemory, listMemoryEntries, deleteMemory } from './capabilities/memory-store.js';
import { recordVerificationExperience, reviewExperience } from './capabilities/experience.js';
import { emitProactiveEvent } from './proactive-events.js';
import {
  searchKnowledge, readKnowledgeDocument,
  createKnowledgeDocument, knowledgeHistory, updateKnowledgeDocument, renameKnowledgeDocument, deleteKnowledgeDocument,
} from './capabilities/knowledge-base.js';
import { buildRepoMap } from './capabilities/repo-map.js';
import { reviewDiff } from './autonomy/integration.js';
import { describeExternalAgents } from './external-agents.js';
import { LLM_PLANNER_PROVIDERS } from './autonomy/llm-planner.js';
import { createProtocolError } from './protocol.js';

function isMcpRequest(req) {
  return String(req?.headers?.['x-agentsplit-client'] || '').trim().toLowerCase() === 'mcp';
}

function assertKnowledgeUiWrite(req) {
  if (isMcpRequest(req)) {
    throw createProtocolError('KNOWLEDGE_READ_ONLY', 'MCP 工具对个人知识库保持只读；请在桌面界面中编辑或删除文档', 403);
  }
}

export function buildExtendedRoutes() {
  return [
    { method: 'GET', path: '/api/planner/status', handler: ({ env, configDir }) => {
      const all = describeExternalAgents({ env, configDir });
      return {
        defaultProvider: env?.AGENTSPLIT_LLM_PLANNER || 'workbuddy',
        providers: Object.fromEntries(LLM_PLANNER_PROVIDERS.map((name) => [name, all[name] || { available: false }])),
      };
    } },
    { method: 'POST', path: '/api/verify', handler: async ({ body, defaultCwd, configDir, env }) => {
      const cwd = resolveWorkingDirectory(body.path || body.cwd, defaultCwd);
      const explicitCommands = Array.isArray(body.commands) && body.commands.length > 0;
      const commands = explicitCommands ? body.commands : await suggestVerifyCommands(cwd);
      const startedAt = performance.timeOrigin + performance.now();
      const result = await runVerification({ cwd, commands, timeoutMs: body.timeoutMs });
      const hasProjectChecks = explicitCommands || commands.some((command) => command !== 'node --version');
      if (configDir && body?.experience !== false && hasProjectChecks) {
        await recordVerificationExperience({ configDir, env, projectPath: cwd, result, commands, startedAt }).catch(() => {});
      }
      if (!result.ok) {
        const failed = (result.checks || []).find((item) => !item.ok);
        void emitProactiveEvent({
          type: 'verify.failed', id: `verify:${crypto.randomUUID()}`,
          projectPath: cwd, command: sanitizeAuditText(failed?.command || '', 500), status: 'failed',
          payload: {
            exitCode: failed?.exitCode ?? null,
            durationMs: result.durationMs,
            outputTail: sanitizeAuditText(String(failed?.outputTail || '').slice(-1200), 1200),
          },
        });
      }
      return result;
    } },
    { method: 'POST', path: '/api/apply-patch', handler: async ({ body, defaultCwd, env }) => {
      const root = resolveWorkingDirectory(body.path, defaultCwd);
      if (typeof body.diff !== 'string' || !body.diff.trim()) throw createProtocolError('INVALID_ARGUMENTS', 'diff 不能为空');
      const result = await applyUnifiedPatch({ root, diff: body.diff, dryRun: body.dryRun === true });
      if (!result.dryRun) {
        const changed = (result.files || []).filter((item) => item.changed).map((item) => item.file);
        result.diagnostics = await afterWrite({ cwd: root, paths: changed, env, timeoutMs: Number(body.diagnosticsTimeoutMs) || 12000 });
      }
      return result;
    } },
    { method: 'POST', path: '/api/review-diff', handler: async ({ body, defaultCwd, env, configDir, manager }) => {
      const cwd = resolveWorkingDirectory(body.path || body.cwd, defaultCwd);
      let executor = typeof body.executor === 'string' ? body.executor : '';
      if (typeof body.paneId === 'string' && body.paneId.trim()) {
        const meta = manager?.getMeta?.(body.paneId.trim());
        if (!meta) throw createProtocolError('PANE_NOT_FOUND', `窗格不存在：${body.paneId}`, 404);
        const agentId = meta.agent?.id || '';
        const model = meta.modelHint?.model || meta.agent?.model || '';
        // A supplied paneId is authoritative: never fall back to a caller-claimed executor.
        executor = agentId ? `${agentId}${model ? `:${model}` : ''}` : '';
      }
      return reviewDiff({
        cwd, projectPath: cwd,
        diff: typeof body.diff === 'string' ? body.diff : undefined,
        base: typeof body.base === 'string' ? body.base : '',
        head: typeof body.head === 'string' && body.head.trim() ? body.head.trim() : 'HEAD',
        executor,
        provider: typeof body.provider === 'string' ? body.provider : '',
        timeoutMs: Number(body.timeoutMs) || 180000,
        env, configDir,
      });
    } },
    { method: 'POST', path: '/api/diagnostics', handler: async ({ body, defaultCwd, env }) => {
      const cwd = resolveWorkingDirectory(body.path || body.cwd, defaultCwd);
      const paths = Array.isArray(body.paths) ? body.paths : (typeof body.file === 'string' ? [body.file] : []);
      return getDiagnostics({
        cwd, paths,
        commands: Array.isArray(body.commands) ? body.commands : undefined,
        includeTests: body.includeTests === true,
        timeoutMs: body.timeoutMs, env,
      });
    } },
    { method: 'GET', path: '/api/memory', handler: ({ query, configDir }) => recallMemory({
      configDir, projectPath: query.get('projectPath') || '', query: query.get('q') || '',
      kind: query.get('kind') || undefined, limit: Number(query.get('limit') || 20),
    }) },
    { method: 'POST', path: '/api/memory', handler: ({ body, configDir }) => rememberMemory({
      configDir, projectPath: body.projectPath || '', scope: body.scope || 'project', kind: body.kind || 'fact',
      text: body.text, confidence: body.confidence, ttlMs: body.ttlMs,
    }) },
    { method: 'GET', path: '/api/memory/entries', handler: ({ query, configDir }) => listMemoryEntries({
      configDir, projectPath: query.get('projectPath') || '',
    }) },
    { method: 'POST', path: '/api/memory/entries/:id/review', handler: ({ params, body, configDir, env, req }) => {
      assertKnowledgeUiWrite(req);
      return reviewExperience({ configDir, env, id: params.id, projectPath: body.projectPath, revision: body.revision, action: body.action });
    } },
    { method: 'DELETE', path: '/api/memory/entries/:id', handler: ({ params, query, configDir }) => deleteMemory({
      configDir, projectPath: query.get('projectPath') || '', scope: query.get('scope') || 'project', id: params.id,
    }) },
    { method: 'GET', path: '/api/knowledge', handler: ({ query, configDir, env }) => searchKnowledge({
      configDir, env, query: query.get('q') || '', tag: query.get('tag') || '',
      scope: query.get('scope') || '', folder: query.get('folder') || '',
      sort: query.get('sort') || 'auto', offset: query.get('offset') || 0,
      limit: query.get('limit') || 20,
    }) },
    { method: 'GET', path: '/api/knowledge/doc', handler: ({ query, configDir, env }) => readKnowledgeDocument({
      configDir, env, relPath: query.get('path') || '', maxChars: query.get('maxChars') || undefined,
    }) },
    { method: 'POST', path: '/api/knowledge/doc', handler: ({ body, configDir, env, req }) => {
      assertKnowledgeUiWrite(req);
      return createKnowledgeDocument({ configDir, env, relPath: body.path, content: body.content });
    } },
    { method: 'POST', path: '/api/knowledge/doc/move', handler: ({ body, configDir, env, req }) => {
      assertKnowledgeUiWrite(req);
      return renameKnowledgeDocument({
        configDir, env, relPath: body.path, newPath: body.newPath, expectedHash: body.expectedHash,
      });
    } },
    { method: 'POST', path: '/api/knowledge/history', handler: ({ body, configDir, env, req }) => {
      assertKnowledgeUiWrite(req);
      return knowledgeHistory({ configDir, env, relPath: body.path, clear: body.clear === true });
    } },
    { method: 'PUT', path: '/api/knowledge/doc', handler: ({ body, configDir, env, req }) => {
      assertKnowledgeUiWrite(req);
      return updateKnowledgeDocument({ configDir, env, keepHistory: body.keepHistory === true, relPath: body.path, content: body.content, expectedHash: body.expectedHash });
    } },
    { method: 'DELETE', path: '/api/knowledge/doc', handler: ({ query, configDir, env, req }) => {
      assertKnowledgeUiWrite(req);
      return deleteKnowledgeDocument({
        configDir, env, relPath: query.get('path') || '',
        expectedHash: query.get('expectedHash') || query.get('hash') || '',
      });
    } },
    { method: 'GET', path: '/api/repo-map', handler: ({ query, defaultCwd }) => {
      const root = resolveWorkingDirectory(query.get('path'), defaultCwd);
      return buildRepoMap(root, {
        maxChars: Number(query.get('maxChars') || 6000),
        maxFiles: Number(query.get('maxFiles') || 500),
        maxDepth: Number(query.get('maxDepth') || 3),
      });
    } },

    { method: 'GET', path: '/api/goals', handler: async ({ getOrchestrator }) => ({ goals: await getOrchestrator().listGoals() }) },
    { method: 'POST', path: '/api/goals', handler: ({ body, getOrchestrator }) => getOrchestrator().createGoal(body) },
    { method: 'GET', path: '/api/goals/:id', handler: ({ params, getOrchestrator }) => getOrchestrator().getGoal(params.id) },
    { method: 'POST', path: '/api/goals/:id/plan', handler: ({ params, body, getOrchestrator }) => getOrchestrator().planGoal(params.id, body) },
    { method: 'POST', path: '/api/goals/:id/plan-stream', handler: async ({ params, body, req, res, getOrchestrator }) => {
      if (!res || typeof res.writeHead !== 'function') throw createProtocolError('INVALID_ARGUMENTS', '当前传输不支持流式响应');
      const controller = new AbortController();
      const onAbort = () => { if (!res.writableEnded && !res.destroyed) controller.abort(); };
      req?.once?.('aborted', onAbort);
      res.once?.('close', onAbort);
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      const write = (event) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`${JSON.stringify(event)}\n`);
      };
      try {
        const result = await getOrchestrator().planGoal(params.id, {
          ...body,
          signal: controller.signal,
          onProgress: (text) => write({ type: 'progress', text: String(text ?? '') }),
        });
        write({ type: 'result', data: result });
      } catch (error) {
        write({ type: 'error', error: error?.message || '规划失败', code: error?.code || 'PLAN_FAILED' });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return undefined;
    } },
    { method: 'POST', path: '/api/goals/:id/plan/approve', handler: ({ params, body, getOrchestrator }) => getOrchestrator().approvePlan(params.id, body) },
    { method: 'GET', path: '/api/goals/:id/runs', handler: ({ params, getOrchestrator }) => getOrchestrator().listRuns(params.id).then((runs) => ({ runs })) },
    { method: 'POST', path: '/api/goals/:id/runs', handler: ({ params, body, getOrchestrator }) => getOrchestrator().startRun(params.id, body) },

    { method: 'GET', path: '/api/runs', handler: async ({ query, getOrchestrator }) => ({ runs: await getOrchestrator().listRuns(query.get('goalId') || undefined) }) },
    { method: 'GET', path: '/api/runs/:id', handler: ({ params, getOrchestrator }) => getOrchestrator().getRun(params.id) },
    { method: 'GET', path: '/api/runs/:id/events', handler: async ({ params, getOrchestrator }) => ({ events: (await getOrchestrator().getRun(params.id)).events || [] }) },
    { method: 'GET', path: '/api/runs/:id/context', handler: ({ params, getOrchestrator }) => getOrchestrator().getRunContext(params.id) },
    { method: 'POST', path: '/api/runs/:id/context', handler: ({ params, body, getOrchestrator }) => getOrchestrator().appendRunContext(params.id, body.text) },
    { method: 'POST', path: '/api/runs/:id/report', handler: ({ params, body, getOrchestrator }) => getOrchestrator().reportStepResult(params.id, body) },
    { method: 'POST', path: '/api/runs/:id/escalate', handler: ({ params, body, getOrchestrator }) => getOrchestrator().escalateRun(params.id, body) },
    { method: 'POST', path: '/api/runs/:id/:action', handler: ({ params, body, req, getOrchestrator }) => {
      if (params.action === 'replan' && isMcpRequest(req) && body?.mode === 'auto') {
        throw createProtocolError('INSUFFICIENT_SCOPE', 'MCP 客户端不能直接应用自动重规划，请使用 propose 模式等待人工批准', 403);
      }
      return getOrchestrator().runAction(params.id, params.action, body);
    } },

    { method: 'GET', path: '/api/decisions', handler: async ({ query, getOrchestrator }) => ({ decisions: await getOrchestrator().listDecisions({ status: query.get('status') || '' }) }) },
    { method: 'POST', path: '/api/decisions/:id/answer', handler: ({ params, body, req, getOrchestrator }) => {
      // Agents must not approve their own escalations.
      if (isMcpRequest(req)) {
        throw createProtocolError('INSUFFICIENT_SCOPE', 'MCP 客户端不能替人工处理升级决策', 403);
      }
      return getOrchestrator().answerDecision(params.id, { ...body, actor: body.actor || 'user' });
    } },
  ];
}

export function createExtendedRouteTable() {
  return createRouteTable(buildExtendedRoutes());
}
