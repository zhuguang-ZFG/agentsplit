/** Pure helpers for terminal input: path quoting, file:line detection and link resolution. */

const SAFE_POSIX = /^[A-Za-z0-9_@%+=:,./-]+$/;
const SAFE_WIN_BODY = /^[A-Za-z0-9_./\\-]+$/;

function isSafeWindowsPath(raw) {
  const body = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return body.length > 0 && SAFE_WIN_BODY.test(body);
}

/** True when pasted text contains a line break (multi-line or trailing newline). */
export function isMultilinePasteText(text) {
  return /[\r\n]/.test(String(text ?? ''));
}

/** Summarize pasted text for the multi-line paste confirmation dialog. */
export function summarizePasteText(text, { maxLines = 8, maxChars = 120, maxPreviewChars = 900 } = {}) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (trailingNewline) lines.pop();
  const lineLimit = Math.max(1, Math.trunc(Number(maxLines) || 8));
  const charLimit = Math.max(16, Math.trunc(Number(maxChars) || 120));
  const previewLimit = Math.max(100, Math.trunc(Number(maxPreviewChars) || 900));
  const shown = lines
    .slice(0, lineLimit)
    .map((line) => (line.length > charLimit ? `${line.slice(0, charLimit - 1)}…` : line));
  const omitted = Math.max(0, lines.length - shown.length);
  let preview = shown.map((line, index) => `${String(index + 1).padStart(2, ' ')} | ${line}`).join('\n');
  if (omitted) preview += `\n… 其余 ${omitted} 行`;
  if (preview.length > previewLimit) preview = `${preview.slice(0, previewLimit - 1)}…`;
  return { lineCount: lines.length, trailingNewline, preview, omitted };
}

/** Quote a local file path for insertion into the shell running in a pane. */
export function quoteShellPath(filePath, { platform = 'linux', shellKind = 'posix' } = {}) {
  const raw = String(filePath ?? '');
  if (!raw) return '';
  if (platform === 'win32') {
    if (shellKind === 'cmd') return isSafeWindowsPath(raw) ? raw : `"${raw.replace(/"/g, '""')}"`;
    if (isSafeWindowsPath(raw)) return raw;
    // PowerShell doubles single quotes; POSIX shells (e.g. Git Bash on Windows)
    // need the '\'' idiom to embed a literal quote.
    if (shellKind === 'powershell') return `'${raw.replace(/'/g, "''")}'`;
    return `'${raw.replace(/'/g, "'\\''")}'`;
  }
  if (SAFE_POSIX.test(raw)) return raw;
  return `'${raw.replace(/'/g, "'\\''")}'`;
}

/** Join dropped file paths into one insertion string (with a trailing space). */
export function joinDroppedPaths(filePaths, options = {}) {
  const list = (Array.isArray(filePaths) ? filePaths : []).map((item) => String(item || '')).filter(Boolean);
  if (!list.length) return '';
  return `${list.map((item) => quoteShellPath(item, options)).join(' ')} `;
}

function splitTarget(raw) {
  let match = /^(.*):(\d+):(\d+)$/.exec(raw);
  if (match) return { path: match[1], line: Number(match[2]), column: Number(match[3]) };
  match = /^(.*):(\d+)$/.exec(raw);
  if (match) return { path: match[1], line: Number(match[2]), column: null };
  return { path: raw, line: null, column: null };
}

function hasExtension(pathText) {
  const last = pathText.split(/[\\/]/).pop() || '';
  return /^[^\\/]*\.[A-Za-z0-9_-]{1,12}$/.test(last) && !/[\\/]$/.test(pathText);
}

function isUrlContext(lineText, start) {
  const before = lineText.slice(Math.max(0, start - 12), start);
  if (/:\/\/$/.test(before)) return true;
  if (start > 0 && lineText[start - 1] === '/') return true;
  return false;
}

/**
 * Find clickable file references in a terminal line:
 * absolute/relative paths with separators (optional :line[:column]) and bare
 * `file.ext:line[:column]` references. URLs are ignored.
 */
export function findFileLinks(lineText) {
  const text = String(lineText ?? '');
  if (!text) return [];
  const found = [];
  const occupied = [];

  const overlaps = (start, end) => occupied.some((range) => start < range.end && end > range.start);
  const pushMatch = (raw, start, pathText, line, column) => {
    if (isUrlContext(text, start) || pathText.includes('://')) return;
    const end = start + raw.length;
    if (overlaps(start, end)) return;
    occupied.push({ start, end });
    found.push({
      text: raw,
      path: pathText,
      line,
      column,
      start,
      length: raw.length,
    });
  };

  const pathRe = /(?:[A-Za-z]:[\\/]|\/|~[\\/]|\.{1,2}[\\/])?(?:[A-Za-z0-9_.@+-]+[\\/])+[A-Za-z0-9_.@+-]+(?::\d+){0,2}/g;
  let match;
  while ((match = pathRe.exec(text))) {
    const raw = match[0];
    const start = match.index;
    if (start > 0 && /[A-Za-z0-9_.@+-]/.test(text[start - 1])) continue;
    const { path: pathText, line, column } = splitTarget(raw);
    if (!hasExtension(pathText) && line === null) continue;
    pushMatch(raw, start, pathText, line, column);
  }

  const bareRe = /[A-Za-z0-9_.@+-]+\.[A-Za-z0-9_-]{1,12}:\d+(?::\d+)?/g;
  while ((match = bareRe.exec(text))) {
    const raw = match[0];
    const start = match.index;
    if (start > 0 && /[A-Za-z0-9_.@+\\/-]/.test(text[start - 1])) continue;
    if (isUrlContext(text, start)) continue;
    const { path: pathText, line, column } = splitTarget(raw);
    if (!hasExtension(pathText) || line === null) continue;
    pushMatch(raw, start, pathText, line, column);
  }

  found.sort((a, b) => a.start - b.start);
  return found;
}

function charWidth(cp) {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(text) {
  let width = 0;
  for (const ch of String(text ?? '')) width += charWidth(ch.codePointAt(0));
  return width;
}

export function displayColumn(text, index) {
  const target = String(text ?? '');
  return displayWidth(target.slice(0, Math.max(0, Math.min(target.length, index))));
}

function normalizePosix(input, base) {
  const absolute = input.startsWith('/');
  const parts = (absolute ? input : `${base}/${input}`).split('/');
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return `${absolute || String(base).startsWith('/') ? '/' : ''}${out.join('/')}` || (absolute ? '/' : '.');
}

function normalizeWindows(input, base) {
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(input);
  let prefix = '';
  let rest;
  if (drive) {
    prefix = `${drive[1].toUpperCase()}:`;
    rest = drive[2];
  } else if (/^[\\/]{2}/.test(input)) {
    prefix = '\\\\';
    rest = input.replace(/^[\\/]+/, '');
  } else if (/^[\\/]/.test(input)) {
    rest = input.replace(/^[\\/]+/, '');
    const baseDrive = /^([A-Za-z]):/.exec(String(base || ''));
    prefix = baseDrive ? `${baseDrive[1].toUpperCase()}:\\` : '\\';
  } else {
    const baseMatch = /^([A-Za-z]):[\\/]?(.*)$/.exec(String(base || '').replace(/\//g, '\\'));
    if (baseMatch) {
      prefix = `${baseMatch[1].toUpperCase()}:`;
      rest = `${baseMatch[2]}\\${input}`;
    } else {
      prefix = '';
      rest = input;
    }
  }
  const out = [];
  for (const seg of rest.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  if (prefix === '\\\\') return `\\\\${out.join('\\')}`;
  if (prefix.endsWith(':\\') || prefix === '\\') return `${prefix}${out.join('\\')}`;
  return prefix ? `${prefix}\\${out.join('\\')}` : out.join('\\');
}

/** Resolve a detected file reference to an absolute path against the pane cwd. */
export function resolveFileLink(targetPath, baseDir, { home = '', platform = 'linux' } = {}) {
  const rawInput = String(targetPath || '').trim();
  if (!rawInput) return '';
  let raw = rawInput;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    raw = home ? `${home}${raw.slice(1)}` : raw;
  }
  if (platform === 'win32') return normalizeWindows(raw, String(baseDir || ''));
  if (raw.startsWith('/')) return normalizePosix(raw, '/');
  return normalizePosix(raw, String(baseDir || '/').replace(/\\/g, '/'));
}
