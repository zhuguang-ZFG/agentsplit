import path from 'node:path';
import { isPathInsideProject } from './sessions.js';
import { isAvailableAgent, matchesTarget } from '../public/src/comparison-target.js';
import { clearComparisonProject, listComparisonRecords, saveComparisonRecords } from './comparison-archive.js';
import { budgetExceededMessage, budgetIndeterminateMessage, budgetOverrideAllowed, checkProjectBudget } from './project-budgets.js';

const ARCHIVE_FILE = 'agent-comparison.json';

function archiveFilePath(configDir) {
  const dir = typeof configDir === 'string' ? configDir.trim() : '';
  return dir ? path.join(dir, ARCHIVE_FILE) : null;
}

async function handleComparisonArchive({ method, url, req, res, configDir, readJsonBody, sendJson, log }) {
  const filePath = archiveFilePath(configDir);
  if (!filePath) {
    sendJson(res, 503, { error: '未配置数据目录，无法使用对比归档', code: 'ARCHIVE_UNAVAILABLE' });
    return true;
  }
  try {
    if (method === 'GET') {
      const projectPath = url?.searchParams?.get('projectPath') || '';
      const limit = url?.searchParams?.get('limit');
      sendJson(res, 200, await listComparisonRecords(filePath, projectPath, { limit, log }));
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      sendJson(res, 200, await saveComparisonRecords(filePath, body.projectPath, body.records, {
        log,
        expectedRevision: body.revision,
      }));
      return true;
    }
    if (method === 'DELETE') {
      const projectPath = url?.searchParams?.get('projectPath') || '';
      sendJson(res, 200, await clearComparisonProject(filePath, projectPath, { log }));
      return true;
    }
    sendJson(res, 405, { error: '仅支持 GET、PUT、POST 或 DELETE' });
  } catch (error) {
    const payload = { error: error?.message || '对比归档操作失败', code: error?.code };
    if (Number.isInteger(error?.revision)) payload.revision = error.revision;
    sendJson(res, Number(error?.status) || 500, payload);
  }
  return true;
}

export async function handleAgentComparison({ pathname, method, url, req, res, manager, configDir, env = process.env, readJsonBody, sendJson, log = console }) {
  if (pathname === '/api/agent-comparison/archive') {
    return handleComparisonArchive({ method, url, req, res, configDir, readJsonBody, sendJson, log });
  }
  if (pathname !== '/api/agent-comparison') return false;
  if (method !== 'POST') {
    sendJson(res, 405, { error: '仅支持 POST' });
    return true;
  }
  const body = (await readJsonBody(req)) || {};
  const { projectPath, prompt, targets } = body;
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath) ||
      typeof prompt !== 'string' || !prompt.trim() || prompt.length > 6000 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(prompt) ||
      !Array.isArray(targets) || targets.length < 2 || targets.length > 6 ||
      targets.some((target) => typeof target?.id !== 'string' || !target.id) ||
      new Set(targets.map((target) => target.id)).size !== targets.length) {
    sendJson(res, 400, { error: '请选择同一工程中的 2–6 个不同 Agent，并提供至多 6000 字符的单行提示' });
    return true;
  }
  const eligible = (target) => {
    const pane = manager.getMeta(target.id);
    if (!isAvailableAgent(pane) || !matchesTarget(pane, target)) return false;
    return pane.projectPath ? path.relative(projectPath, pane.projectPath) === '' : isPathInsideProject(pane.cwd, projectPath);
  };
  let budget = null;
  if (configDir) {
    budget = await checkProjectBudget({ configDir, projectPath, env });
    if (budget.exceeded && body.overrideBudget === true && !budgetOverrideAllowed(env)) {
      sendJson(res, 409, {
        error: '工程预算已达上限：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 时使用；请由用户调整或清除预算',
        code: 'BUDGET_OVERRIDE_FORBIDDEN',
        budget,
      });
      return true;
    }
    if (budget.exceeded && body.overrideBudget !== true) {
      sendJson(res, 409, {
        error: budgetExceededMessage(budget),
        code: 'BUDGET_EXCEEDED',
        budget,
      });
      return true;
    }
    if (budget.indeterminate && body.overrideBudget === true && !budgetOverrideAllowed(env)) {
      sendJson(res, 409, {
        error: '工程用量统计不完整：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 时使用；请修复/清理会话数据',
        code: 'BUDGET_OVERRIDE_FORBIDDEN',
        budget,
      });
      return true;
    }
    if (budget.indeterminate && body.overrideBudget !== true) {
      sendJson(res, 409, {
        error: budgetIndeterminateMessage(budget),
        code: 'BUDGET_INDETERMINATE',
        budget,
      });
      return true;
    }
  }
  // Validate the whole selection before the first irreversible terminal write.
  // Do not await between validation and dispatch or route via broadcast input.
  if (!targets.every(eligible)) {
    sendJson(res, 409, { error: '工程、窗格身份或空闲状态已变化，本次未发送，请重新预览' });
    return true;
  }
  const sent = [], failed = [];
  const input = `${prompt}\r`;
  for (const target of targets) {
    if (eligible(target) && manager.write(target.id, input)) sent.push(target.id);
    else failed.push(target.id);
  }
  sendJson(res, 200, { sent, failed, ...(budget?.enabled ? { budget } : {}) });
  return true;
}
