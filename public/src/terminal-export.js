/** Pure helpers for exporting terminal scrollback and pane search matches. */

function normalizeLines(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const normalized = list.map((item, index) => {
    if (typeof item === 'string') return { number: index + 1, text: item };
    const text = String(item?.text ?? '');
    return { number: Number(item?.number) || index + 1, text };
  });
  while (normalized.length && !normalized[normalized.length - 1].text.trim()) normalized.pop();
  return normalized;
}

export function sanitizeExportFilename(name, ext = '.log') {
  const suffix = String(ext || '');
  let base = String(name || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 100);
  if (!base) base = 'agentsplit-export';
  if (suffix && !base.toLowerCase().endsWith(suffix.toLowerCase())) base += suffix;
  return base;
}

export function findPaneSearchMatches(lines, query) {
  const needle = String(query ?? '').trim();
  if (!needle) return [];
  const lower = needle.toLowerCase();
  return normalizeLines(lines).filter((line) => line.text.toLowerCase().includes(lower));
}

function exportHeader({ title, projectPath, exportedAt }) {
  const when = exportedAt instanceof Date ? exportedAt.toISOString() : String(exportedAt || new Date().toISOString());
  return [
    '# AgentSplit 终端导出',
    `# 窗格: ${String(title || '终端')}`,
    projectPath ? `# 工程: ${String(projectPath)}` : null,
    `# 导出时间: ${when}`,
  ].filter(Boolean);
}

export function formatPaneLog({ lines = [], title = '', projectPath = '', exportedAt = new Date() } = {}) {
  const normalized = normalizeLines(lines);
  const header = exportHeader({ title, projectPath, exportedAt });
  const body = normalized.map((line) => line.text);
  return `${header.join('\n')}\n\n${body.join('\n')}${body.length ? '\n' : ''}`;
}

export function formatPaneSearchResults({
  lines = [],
  query = '',
  title = '',
  projectPath = '',
  exportedAt = new Date(),
} = {}) {
  const cleanQuery = String(query ?? '').trim();
  const matches = findPaneSearchMatches(lines, cleanQuery);
  const header = [
    ...exportHeader({ title, projectPath, exportedAt }),
    `# 搜索词: ${cleanQuery}`,
    `# 匹配行: ${matches.length}`,
  ];
  const body = matches.map((line) => `${line.number}: ${line.text}`);
  return `${header.join('\n')}\n\n${body.join('\n')}${body.length ? '\n' : ''}`;
}
