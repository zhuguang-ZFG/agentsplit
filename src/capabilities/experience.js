import path from 'node:path';
import crypto from 'node:crypto';
import { createProtocolError } from '../protocol.js';
import { sanitizeAuditText } from '../audit.js';
import { rememberMemory, resolveMemoryCandidate, safeField } from './memory-store.js';
import { createKnowledgeDocument, readKnowledgeDocument, learningFolder } from './knowledge-base.js';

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

export async function reviewExperience({ configDir, env, projectPath, id, revision, action }) {
  const project = cleanProjectPath(projectPath);
  if (!project || !['publish', 'dismiss'].includes(action) || !revision) {
    throw createProtocolError('INVALID_ARGUMENTS', '需要工程目录、候选版本与审核操作');
  }
  const publish = async ({ relPath, content }) => {
    const options = { configDir, env, relPath, content };
    try {
      await createKnowledgeDocument(options);
    } catch (error) {
      if (error.code !== 'KNOWLEDGE_EXISTS') throw error;
      // Recover a completed file write if the memory update was interrupted.
      const existing = await readKnowledgeDocument(options);
      if (existing.markdown !== content) throw error;
    }
  };
  return resolveMemoryCandidate({ configDir, projectPath: project, id, revision, publish: action === 'publish' ? publish : null });
}

/** Persist only observed checks. Never promote output logs or unverified reports. */
export async function recordVerificationExperience({ configDir, env = process.env, projectPath, result, commands = [], source = 'verify', title, summary, startedAt = performance.timeOrigin + performance.now() } = {}) {
  const project = cleanProjectPath(projectPath);
  if (!configDir || !project || !result) return { recorded: false };
  const checks = Array.isArray(result.checks) ? result.checks : [];
  // Whitespace inside quoted arguments is significant. Never rewrite a checked command.
  const commandList = checks.map((item) => item?.command);
  const requested = commands?.length ? commands : commandList;
  if (!Array.isArray(requested) || requested.some((cmd) => typeof cmd !== 'string' ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cmd) || !safeField(cmd))) return { recorded: false };
  // Match assertSafeVerifyCommand's trimming before comparing and grouping checks.
  const planned = requested.map((cmd) => cmd.trim());
  if (!checks.length || commandList.some((cmd) => !cmd) || commandList.join(' && ').length > MAX_TEXT - 160) return { recorded: false };
  if (commandList.some((cmd, i) => cmd !== planned[i])) return { recorded: false };
  const mode = result.mode === 'remote' ? 'remote' : 'local';
  const task = safeField(title).slice(0, 120);
  const key = crypto.createHash('sha256').update(JSON.stringify([mode, planned, task])).digest('hex').slice(0, 24);
  const verification = { key, startedAt };
  const policy = env?.AGENTSPLIT_KNOWLEDGE_LEARNING;
  const auto = policy === 'auto' && commandList.every((cmd) => /^(?:(?:npm|pnpm|yarn) (?:run )?(?:test|lint|check|typecheck|build)|node scripts\/check\.mjs)$/.test(cmd));
  let text;
  let kind = 'command';
  let confidence = 0.8;
  if (result.ok === true) {
    if (checks.length !== planned.length || checks.some((c) => c.ok !== true || c.timedOut || c.exitCode !== 0)) return { recorded: false };
    text = `${task ? '「' + task + '」' : ''}${mode === 'remote' ? '远程' : ''}验证通过：${commandList.join(' && ')}`;
    if (policy !== 'off' && commandList.some((cmd) => cmd !== 'node --version')) {
      const note = auto ? '' : safeField(summary).slice(0, 500);
      const content = [
        '---', 'tags: [verification, agentsplit]', 'scope: project', '---',
        '# ' + ((!auto && task) || '工程验收记录') + ' · ' + (mode === 'remote' ? '远程' : '本地'), '',
        '以下命令在本次验收中均返回退出码 0。使用前请重新核对工程环境。', '',
        ...commandList.map((cmd) => '    ' + cmd),
        ...(note ? ['', 'Agent 汇报（需人工核实）', '', '    ' + note] : []), '',
      ].join('\n');
      verification.candidate = {
        revision: crypto.randomUUID(), relPath: learningFolder(project) + '/' + key + '.md', content,
        hasReport: Boolean(note), auto,
      };
    }
  } else {
    const failed = checks.find((item) => !item.ok) || checks[0] || {};
    const hint = safeField(diagnosticHint(failed));
    const exit = Number.isInteger(failed.exitCode) ? `exit ${failed.exitCode}` : '未返回退出码';
    text = `${task ? '「' + task + '」' : ''}验证失败：${safeField(failed.command, 160)}（${exit}${hint ? `，${hint}` : ''}）`;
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
      verification,
      ttlMs: kind === 'failed-attempt' ? 30 * DAY_MS : 90 * DAY_MS,
    });
    const candidate = saved.entry?.verification?.candidate;
    // Only fixed, conventional checks qualify for unattended publishing.
    if (candidate && auto) {
      try {
        await reviewExperience({ configDir, env, projectPath: project, id: saved.entry.id, revision: candidate.revision, action: 'publish' });
        delete saved.entry.verification.candidate;
        saved.entry.verification.resolved = 'published';
      } catch {
        // Leave the draft for manual review on conflicts or unavailable storage.
      }
    }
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
