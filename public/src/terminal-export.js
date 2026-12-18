/** Pure helpers for exporting terminal scrollback and pane search matches. */

function normalizeLines(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const normalized = list.map((item, index) => {
    if (typeof item === 'string') return { number: index + 1, text: item };
    const runs = Array.isArray(item?.runs)
      ? item.runs.map((run) => ({ ...run, text: String(run?.text ?? '') }))
      : null;
    const text = runs ? runs.map((run) => run.text).join('') : String(item?.text ?? '');
    return {
      number: Number(item?.number) || index + 1,
      text,
      ...(runs ? { runs } : {}),
    };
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

// Mirrors @xterm/addon-search's whole-word boundary character set so exported
// results agree with the in-terminal search highlights.
const WHOLE_WORD_BOUNDARIES = " ~!@#$%^&*()+`-=[]{}|\\;:\"',./<>?";

export function normalizePaneSearchOptions(options = {}) {
  return {
    caseSensitive: Boolean(options?.caseSensitive),
    wholeWord: Boolean(options?.wholeWord),
    regex: Boolean(options?.regex),
  };
}

export function validatePaneSearchQuery(query, options = {}) {
  const raw = String(query ?? '');
  if (!raw.trim()) return { ok: true };
  const opts = normalizePaneSearchOptions(options);
  if (!opts.regex) return { ok: true };
  try {
    new RegExp(raw, opts.caseSensitive ? 'g' : 'gi');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || '正则表达式不合法') };
  }
}

function isWholeWordMatch(text, index, length) {
  const before = index > 0 ? text[index - 1] : '';
  const after = index + length < text.length ? text[index + length] : '';
  return (
    (index === 0 || WHOLE_WORD_BOUNDARIES.includes(before)) &&
    (index + length === text.length || WHOLE_WORD_BOUNDARIES.includes(after))
  );
}

function compilePaneSearch(query, options = {}) {
  const raw = String(query ?? '');
  if (!raw.trim()) return null;
  const opts = normalizePaneSearchOptions(options);
  let pattern;
  try {
    const source = opts.regex ? raw : raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(source, opts.caseSensitive ? 'g' : 'gi');
  } catch {
    return null;
  }
  return { pattern, wholeWord: opts.wholeWord };
}

function matchRangesWithCompiled(lineInput, compiled) {
  if (!compiled) return [];
  const line = String(lineInput ?? '');
  const { pattern, wholeWord } = compiled;
  pattern.lastIndex = 0;
  const ranges = [];
  let match;
  while ((match = pattern.exec(line)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      if (pattern.lastIndex > line.length) break;
      continue;
    }
    if (!wholeWord || isWholeWordMatch(line, match.index, match[0].length)) {
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
    if (pattern.lastIndex === match.index) pattern.lastIndex += 1;
  }
  return ranges;
}

function testLineWithCompiled(lineInput, compiled) {
  if (!compiled) return false;
  const line = String(lineInput ?? '');
  const { pattern, wholeWord } = compiled;
  pattern.lastIndex = 0;
  let match;
  while ((match = pattern.exec(line)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      if (pattern.lastIndex > line.length) break;
      continue;
    }
    if (!wholeWord || isWholeWordMatch(line, match.index, match[0].length)) return true;
    if (pattern.lastIndex === match.index) pattern.lastIndex += 1;
  }
  return false;
}

export function findPaneSearchMatchRanges(text, query, options = {}) {
  return matchRangesWithCompiled(text, compilePaneSearch(query, options));
}

/**
 * Compile a pane search once and reuse it across many lines (all-pane search,
 * exports). Returns null for blank or invalid regex queries.
 */
export function createPaneSearchMatcher(query, options = {}) {
  const compiled = compilePaneSearch(query, options);
  if (!compiled) return null;
  return {
    matches(text) {
      return testLineWithCompiled(text, compiled);
    },
    ranges(text) {
      return matchRangesWithCompiled(text, compiled);
    },
  };
}

export function findPaneSearchMatches(lines, query, options = {}) {
  if (!String(query ?? '').trim()) return [];
  const compiled = compilePaneSearch(query, options);
  if (!compiled) return [];
  return normalizeLines(lines).filter((line) => testLineWithCompiled(line.text, compiled));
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

const XTERM_ANSI_16 = [
  '#1e1e1e',
  '#cd3131',
  '#0dbc79',
  '#e5e510',
  '#2472c8',
  '#bc3fbc',
  '#11a8cd',
  '#e5e5e5',
  '#666666',
  '#f14c4c',
  '#23d18b',
  '#f5f543',
  '#3b8eea',
  '#d670d6',
  '#29b8db',
  '#ffffff',
];

export function xtermPaletteColor(index) {
  const n = Math.max(0, Math.min(255, Math.trunc(Number(index) || 0)));
  if (n < 16) return XTERM_ANSI_16[n];
  if (n < 232) {
    const value = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(value / 36)];
    const g = steps[Math.floor(value / 6) % 6];
    const b = steps[value % 6];
    return `#${[r, g, b].map((part) => part.toString(16).padStart(2, '0')).join('')}`;
  }
  const gray = 8 + (n - 232) * 10;
  return `#${[gray, gray, gray].map((part) => part.toString(16).padStart(2, '0')).join('')}`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function runToHtml(run) {
  const text = String(run?.text ?? '');
  if (!text) return '';
  const fg = run.inverse ? run.bg || '#0b0f16' : run.fg;
  const bg = run.inverse ? run.fg || '#d4d4d4' : run.bg;
  const styles = [];
  if (fg) styles.push(`color:${fg}`);
  if (bg) styles.push(`background:${bg}`);
  if (run.bold) styles.push('font-weight:700');
  if (run.italic) styles.push('font-style:italic');
  if (run.underline) styles.push('text-decoration:underline');
  if (run.dim) styles.push('opacity:0.68');
  const attr = styles.length ? ` style="${escapeHtml(styles.join(';'))}"` : '';
  return `<span${attr}>${escapeHtml(text)}</span>`;
}

export function formatPaneHtml({ lines = [], title = '', projectPath = '', exportedAt = new Date() } = {}) {
  const normalized = normalizeLines(lines);
  const header = exportHeader({ title, projectPath, exportedAt });
  const rows = normalized
    .map((line) => {
      const runs = Array.isArray(line.runs)
        ? line.runs
        : [{ text: line.text }];
      return `<span class="line"><span class="ln">${line.number}</span><span class="code">${runs.map(runToHtml).join('')}</span></span>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title || 'AgentSplit 终端日志')}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 18px; background: #0b0f16; color: #d4d4d4; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .meta { color: #7d8da3; font-size: 12px; line-height: 1.6; margin-bottom: 12px; white-space: pre-wrap; }
  .log { margin: 0; font-size: 13px; line-height: 1.5; white-space: pre; overflow: auto; }
  .line { display: flex; }
  .ln { flex: 0 0 auto; width: 52px; padding-right: 12px; text-align: right; color: #4b5b70; user-select: none; }
  .code { flex: 1 1 auto; }
</style>
</head>
<body>
<div class="meta">${header.map(escapeHtml).join('\n')}</div>
<pre class="log">${rows}</pre>
</body>
</html>
`;
}

export function formatReplayHtml({
  frames = [],
  title = '',
  projectPath = '',
  exportedAt = new Date(),
} = {}) {
  const normalized = (Array.isArray(frames) ? frames : [])
    .map((frame, index) => ({
      t: Math.max(0, Number(frame?.t) || 0),
      text: String(frame?.text ?? ''),
    }))
    .filter(Boolean)
    .sort((a, b) => a.t - b.t);
  if (!normalized.length) normalized.push({ t: 0, text: '' });
  const header = exportHeader({ title, projectPath, exportedAt });
  const framesJson = JSON.stringify(normalized)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title || 'AgentSplit 会话回放')}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0f16; color: #d4d4d4; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  header { padding: 12px 16px; border-bottom: 1px solid #223044; color: #8b9bb0; font-size: 12px; white-space: pre-wrap; }
  .controls { display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid #223044; }
  .controls button { padding: 5px 14px; border: 1px solid #2c3d55; border-radius: 6px; background: #162131; color: #d4d4d4; cursor: pointer; }
  .controls input { flex: 1 1 auto; }
  #time { min-width: 80px; color: #8b9bb0; font-size: 12px; }
  #screen { margin: 0; padding: 14px 16px; min-height: 60vh; font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
<header>${header.map(escapeHtml).join('\n')}</header>
<div class="controls">
  <button type="button" id="play">播放</button>
  <input type="range" id="seek" min="0" max="${normalized[normalized.length - 1].t}" value="0" step="50" />
  <span id="time"></span>
</div>
<pre id="screen"></pre>
<script>
(function () {
  const frames = ${framesJson};
  const screen = document.getElementById('screen');
  const playBtn = document.getElementById('play');
  const seek = document.getElementById('seek');
  const timeLabel = document.getElementById('time');
  let index = 0;
  let playing = false;
  let timer = null;
  function formatTime(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }
  function show(nextIndex) {
    index = Math.max(0, Math.min(frames.length - 1, nextIndex));
    const frame = frames[index];
    screen.textContent = frame.text;
    seek.value = String(frame.t);
    timeLabel.textContent = formatTime(frame.t);
  }
  function step() {
    if (!playing) return;
    if (index >= frames.length - 1) {
      playing = false;
      playBtn.textContent = '播放';
      return;
    }
    const current = frames[index];
    const next = frames[index + 1];
    const delay = Math.min(5000, Math.max(0, next.t - current.t));
    index += 1;
    show(index);
    timer = setTimeout(step, delay);
  }
  playBtn.addEventListener('click', function () {
    if (playing) {
      playing = false;
      clearTimeout(timer);
      playBtn.textContent = '播放';
      return;
    }
    if (index >= frames.length - 1) show(0);
    playing = true;
    playBtn.textContent = '暂停';
    timer = setTimeout(step, Math.min(5000, Math.max(0, (frames[index + 1]?.t ?? frames[index].t) - frames[index].t)));
  });
  seek.addEventListener('input', function () {
    playing = false;
    clearTimeout(timer);
    playBtn.textContent = '播放';
    const target = Number(seek.value) || 0;
    let found = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].t <= target) found = i;
    }
    show(found);
  });
  show(0);
})();
</script>
</body>
</html>
`;
}

export function formatPaneSearchResults({
  lines = [],
  query = '',
  title = '',
  projectPath = '',
  exportedAt = new Date(),
  options = {},
} = {}) {
  const rawQuery = String(query ?? '');
  const cleanQuery = rawQuery.trim();
  const opts = normalizePaneSearchOptions(options);
  const matches = findPaneSearchMatches(lines, rawQuery, opts);
  const optionLabels = [
    opts.caseSensitive ? '区分大小写' : null,
    opts.wholeWord ? '全词' : null,
    opts.regex ? '正则' : null,
  ].filter(Boolean);
  const header = [
    ...exportHeader({ title, projectPath, exportedAt }),
    `# 搜索词: ${cleanQuery}`,
    optionLabels.length ? `# 搜索选项: ${optionLabels.join(' / ')}` : null,
    `# 匹配行: ${matches.length}`,
  ].filter(Boolean);
  const body = matches.map((line) => `${line.number}: ${line.text}`);
  return `${header.join('\n')}\n\n${body.join('\n')}${body.length ? '\n' : ''}`;
}
