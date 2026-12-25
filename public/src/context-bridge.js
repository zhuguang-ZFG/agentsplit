export const CONTEXT_BRIDGE_MAX_CHARS = 24000;
export const CONTEXT_BRIDGE_ITEM_MAX_CHARS = 12000;
export const CONTEXT_BRIDGE_INSTRUCTION_MAX_CHARS = 4000;

const KIND_LABELS = {
  file: '文件',
  search: '搜索结果',
  diff: '代码差异',
  pr: 'Pull Request',
  issue: 'Issue',
  comment: 'PR 评论',
  ci: 'CI / Actions',
  command: '终端命令',
  terminal: '终端输出',
  text: '摘录',
};

const ANSI_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g;

export function sanitizeContextText(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(ANSI_PATTERN, '').replace(CONTROL_PATTERN, '').replace(/\r\n?/g, '\n');
}

export function singleLine(value) {
  return sanitizeContextText(value).replace(/[\s\x1b\x80-\x9f]+/g, ' ').trim();
}

export function contextKindLabel(kind) {
  return KIND_LABELS[kind] || KIND_LABELS.text;
}

export function contextItemTitle(item) {
  if (!item || typeof item !== 'object') return '上下文';
  if (item.title) return sanitizeContextText(item.title).replace(/\n+/g, ' ').slice(0, 160);
  if (item.path) {
    const lineSuffix = item.line ? `:${item.line}${item.endLine ? `-${item.endLine}` : ''}` : '';
    return `${sanitizeContextText(item.path)}${lineSuffix}`;
  }
  if (item.command) return sanitizeContextText(item.command).replace(/\n+/g, ' ').slice(0, 120);
  if (item.number) return `#${item.number}`;
  const content = sanitizeContextText(item.content).trim().split('\n')[0] || '';
  return content.slice(0, 80) || contextKindLabel(item.kind);
}

function fenceFor(text) {
  let longest = 0;
  const matches = String(text).match(/`+/g) || [];
  for (const run of matches) {
    if (run.length > longest) longest = run.length;
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function metaLinesFor(item) {
  const lines = [];
  if (item.path) {
    const lineSuffix = item.line ? `:${item.line}${item.endLine ? `-${item.endLine}` : ''}` : '';
    lines.push(`文件位置：${sanitizeContextText(item.path)}${lineSuffix}`);
  }
  if (item.url) lines.push(`链接：${sanitizeContextText(item.url).trim()}`);
  if (item.cwd) lines.push(`工作目录：${sanitizeContextText(item.cwd).trim()}`);
  if (item.command) lines.push(`命令：${sanitizeContextText(item.command).trim()}`);
  if (item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== '') {
    lines.push(`退出码：${sanitizeContextText(item.exitCode)}`);
  }
  if (Array.isArray(item.meta)) {
    for (const entry of item.meta.slice(0, 12)) {
      const clean = sanitizeContextText(entry).trim();
      if (clean) lines.push(clean);
    }
  } else if (item.meta) {
    const clean = sanitizeContextText(item.meta).trim();
    if (clean) lines.push(clean);
  }
  return lines;
}

function truncateBody(content, maxChars) {
  const limit = Math.max(200, Number(maxChars) || CONTEXT_BRIDGE_ITEM_MAX_CHARS);
  if (content.length <= limit) return { body: content, truncated: false };
  const tailNote = `\n\n… [内容过长已截断，原长度 ${content.length} 字符，仅保留前 ${limit} 字符]`;
  return { body: `${content.slice(0, Math.max(0, limit - tailNote.length))}${tailNote}`, truncated: true };
}

/**
 * Render one context item as a Markdown section with provenance metadata and a
 * code fence that cannot be broken by backticks inside the content.
 */
export function formatContextBlock(item, { maxChars = CONTEXT_BRIDGE_ITEM_MAX_CHARS } = {}) {
  const title = contextItemTitle(item);
  const kindLabel = contextKindLabel(item?.kind);
  const metaLines = metaLinesFor(item || {});
  const rawBody = sanitizeContextText(item?.content ?? '').trim();
  const { body } = truncateBody(rawBody, maxChars);
  const parts = [`### [${kindLabel}] ${title}`, ...metaLines];
  if (body) {
    const lang = item?.kind === 'diff' ? 'diff' : '';
    const fence = fenceFor(body);
    parts.push(`${fence}${lang}\n${body}\n${fence}`);
  }
  return parts.join('\n');
}

function formatInlineItem(item, maxChars) {
  const head = `[${contextKindLabel(item?.kind)} · ${contextItemTitle(item)}]`;
  const meta = metaLinesFor(item || {}).join('；');
  const raw = sanitizeContextText(item?.content ?? '').replace(/`+/g, ' ').trim();
  const { body } = truncateBody(raw, maxChars);
  return `${head}${meta ? ` ${meta}` : ''}${body ? ` ${body.replace(/\s+/g, ' ')}` : ''}`.replace(/\s+/g, ' ').trim();
}

/**
 * Combine multiple context items and a user instruction into one prompt while
 * staying within maxChars. Items are included in order; blocks that do not fit
 * are counted in omittedCount so the caller can surface truncation honestly.
 */
export function buildAgentContextPrompt({
  items = [],
  instruction = '',
  maxChars = CONTEXT_BRIDGE_MAX_CHARS,
  singleLine = false,
} = {}) {
  const budget = Math.max(500, Math.floor(Number(maxChars) || CONTEXT_BRIDGE_MAX_CHARS));
  const list = (Array.isArray(items) ? items : []).filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      (String(item.content ?? '').trim() ||
        item.path ||
        item.command ||
        item.url ||
        item.title),
  );
  const cleanInstruction = sanitizeContextText(instruction)
    .trim()
    .slice(0, CONTEXT_BRIDGE_INSTRUCTION_MAX_CHARS);
  const instructionBlock = singleLine
    ? cleanInstruction
      ? `我的请求：${cleanInstruction.replace(/\s+/g, ' ')}`
      : '请根据以上上下文给出分析和下一步建议。'
    : cleanInstruction
      ? `## 我的请求\n\n${cleanInstruction}`
      : '## 我的请求\n\n请根据以上上下文给出分析和下一步建议。';
  const header = singleLine
    ? '以下是从 AgentSplit 收集的上下文（引用文件时请保留路径与行号）：'
    : '以下是从 AgentSplit 收集的上下文资料。请结合这些信息处理最后的请求，引用文件时请保留路径与行号：';
  const separator = singleLine ? ' | ' : '\n\n---\n\n';
  const perItemCap = Math.min(
    CONTEXT_BRIDGE_ITEM_MAX_CHARS,
    Math.max(1200, Math.floor(budget / Math.max(1, Math.min(list.length || 1, 8))) * 2),
  );
  const blocks = list.map((item) => ({
    block: singleLine
      ? formatInlineItem(item, perItemCap)
      : formatContextBlock(item, { maxChars: perItemCap }),
    item,
  }));
  const tailLength = instructionBlock.length + 16;
  let used = header.length + tailLength;
  const accepted = [];
  let omittedCount = 0;
  for (const entry of blocks) {
    const cost = entry.block.length + (accepted.length ? separator.length : 0);
    if (used + cost > budget && accepted.length > 0) {
      omittedCount += 1;
      continue;
    }
    if (used + cost > budget && accepted.length === 0) {
      // Even the first block alone is oversized: hard-truncate it to fit.
      const room = Math.max(100, budget - used);
      const clipped = entry.block.slice(0, room) + '\n…[超长已截断]';
      accepted.push(clipped);
      used += clipped.length;
      continue;
    }
    accepted.push(entry.block);
    used += cost;
  }
  const omittedNote = omittedCount > 0
    ? singleLine
      ? ` [另有 ${omittedCount} 个上下文块因长度限制省略]`
      : `\n\n> 注：另有 ${omittedCount} 个上下文块因长度上限被省略，如需要可单独发送。`
    : '';
  let text = `${header}\n\n${accepted.join(separator)}${omittedNote}\n\n${instructionBlock}`.trim();
  if (singleLine) text = text.replace(/\s+/g, ' ').trim();
  return {
    text,
    includedCount: accepted.length,
    omittedCount,
    truncated: omittedCount > 0 || list.some((it) => sanitizeContextText(it.content ?? '').length > perItemCap),
    charCount: text.length,
  };
}
