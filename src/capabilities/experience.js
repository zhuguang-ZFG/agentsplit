import path from 'node:path';
import { createProtocolError } from '../protocol.js';
import { sanitizeAuditText } from '../audit.js';
import { rememberMemory } from './memory-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 1800;

function cleanProjectPath(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || !path.isAbsolute(text)) return '';
  return path.resolve(text);
}

function diagnosticHint(check) {
  const list = Array.isArray(check?.diagnostics) ? check.diagnostics : [];
  const first = list.find(Boolean);
  if (!first) return '';
  if (typeof first === 'string') return sanitizeAuditText(first, 160);
  return sanitizeAuditText(`${first.file || first.path || ''}:${first.line || ''}${first.message ? ` ${first.message}` : ''}`, 160);
}

/** Persist a concise, secret-filtered verification outcome into project memory. */
export async function recordVerificationExperience({ configDir, projectPath, result, commands = [], source = 'verify' } = {}) {
  const project = cleanProjectPath(projectPath);
  if (!configDir || !project || !result) return { recorded: false };
  const checks = Array.isArray(result.checks) ? result.checks : [];
  const commandList = (Array.isArray(commands) && commands.length ? commands : checks.map((item) => item.command))
    .map((item) => sanitizeAuditText(item, 180)).filter(Boolean).slice(0, 4);
  let text;
  let kind = 'command';
  let confidence = 0.8;
  if (result.ok) {
    text = `验证通过：${commandList.join(' && ') || '(默认检查)'}`;
  } else {
    const failed = checks.find((item) => !item.ok) || checks[0] || {};
    const hint = diagnosticHint(failed);
    const exit = Number.isInteger(failed.exitCode) ? `exit ${failed.exitCode}` : '未返回退出码';
    text = `验证失败：${sanitizeAuditText(failed.command || commandList[0] || '(未知命令)', 160)}（${exit}${hint ? `，${hint}` : ''}）`;
    kind = 'failed-attempt';
    confidence = 0.6;
  }
  try {
    const saved = await rememberMemory({
      configDir,
      projectPath: project,
      scope: 'project',
      kind,
      text: sanitizeAuditText(text, MAX_TEXT),
      source: { agentId: source },
      confidence,
      ttlMs: kind === 'failed-attempt' ? 30 * DAY_MS : 90 * DAY_MS,
    });
    return { recorded: true, entry: saved.entry };
  } catch {
    return { recorded: false };
  }
}

/** Explicit/automatic task outcome reflection for cross-session learning. */
export async function recordOutcomeExperience({
  configDir, projectPath, text, kind = 'fact', confidence = 0.7, ttlMs = 0, source = 'experience',
} = {}) {
  const project = cleanProjectPath(projectPath);
  if (!configDir || !project) throw createProtocolError('INVALID_ARGUMENTS', '记录经验需要 configDir 与绝对 projectPath');
  const clean = sanitizeAuditText(text, MAX_TEXT);
  if (!clean) throw createProtocolError('INVALID_ARGUMENTS', '经验内容不能为空');
  let recorded = true;
  try {
    const saved = await rememberMemory({
      configDir, projectPath: project, scope: 'project', kind,
      text: clean, source: { agentId: source }, confidence, ttlMs: Math.max(0, Math.min(365 * DAY_MS, Number(ttlMs) || 0)),
    });
    return { recorded, entry: saved.entry, count: saved.count };
  } catch (error) {
    recorded = false;
    return { recorded, reason: error?.code || error?.message || 'memory-rejected' };
  }
}
