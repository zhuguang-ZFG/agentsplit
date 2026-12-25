import path from 'node:path';
import { isPathInsideProject } from './sessions.js';
import { isAvailableAgent, matchesTarget } from '../public/src/comparison-target.js';

export async function handleAgentComparison({ pathname, method, req, res, manager, readJsonBody, sendJson }) {
  if (pathname !== '/api/agent-comparison') return false;
  if (method !== 'POST') {
    sendJson(res, 405, { error: '仅支持 POST' });
    return true;
  }
  const { projectPath, prompt, targets } = (await readJsonBody(req)) || {};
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
  sendJson(res, 200, { sent, failed });
  return true;
}
