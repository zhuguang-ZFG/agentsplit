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

function decodeUriPath(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Parse a file:// URI (including percent-encoded spaces and optional :line:column)
 * into a local filesystem path.
 */
export function parseFileUri(uri) {
  const raw = String(uri ?? '').trim();
  const prefix = /^file:\/\//i.exec(raw);
  if (!prefix) return null;
  const rest = raw.slice(prefix[0].length);
  if (!rest) return null;
  let host = '';
  let pathPart = '';
  if (rest.startsWith('/') || rest.startsWith('\\')) {
    pathPart = rest;
  } else {
    const slash = rest.search(/[\\/]/);
    if (slash === -1) {
      host = rest;
      pathPart = '';
    } else {
      host = rest.slice(0, slash);
      pathPart = rest.slice(slash);
    }
  }
  let decoded = decodeUriPath(pathPart);
  if (/^[A-Za-z]:$/.test(host)) {
    decoded = `${host}${decoded}`;
  } else if (host && host.toLowerCase() !== 'localhost') {
    // Remote hosts would become UNC paths; touching them leaks NTLM credentials.
    return null;
  }
  if (!decoded) return null;
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
  if (/^[\\/]{2}/.test(decoded)) return null;
  const { path: pathText, line, column } = splitTarget(decoded);
  if (!pathText) return null;
  return { path: pathText, line, column };
}

function comparableLinkText(value) {
  return String(value ?? '')
    .trim()
    .replace(/^<|>$/g, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * True when an OSC 8 link's visible text does not show its real target, so
 * the user must see the actual URL before it is opened.
 */
export function osc8LinkNeedsConfirm(displayText, url) {
  const shown = comparableLinkText(displayText);
  if (!shown) return true;
  return shown !== comparableLinkText(url);
}

/** Classify an OSC 8 hyperlink URI into an allowed external or file target. */
export function parseTerminalLinkUri(uri) {
  const raw = String(uri ?? '').trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return { kind: 'url', url: raw };
  if (/^file:\/\//i.test(raw)) {
    const parsed = parseFileUri(raw);
    if (!parsed?.path) return null;
    return { kind: 'file', path: parsed.path, line: parsed.line, column: parsed.column };
  }
  return null;
}

function parseQuotedFileTarget(inner) {
  const raw = String(inner ?? '');
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.includes('://')) return null;
  const { path: pathText, line, column } = splitTarget(trimmed);
  if (!pathText) return null;
  if (!hasExtension(pathText) && line === null) return null;
  if (!/[\\/]/.test(pathText) && !(hasExtension(pathText) && line !== null)) return null;
  return { raw: trimmed, path: pathText, line, column };
}

/**
 * Find clickable file references in a terminal line:
 * absolute/relative paths with separators (optional :line[:column]),
 * quoted paths containing spaces, file:// URIs and bare
 * `file.ext:line[:column]` references. Other URLs are ignored.
 */
export function findFileLinks(lineText) {
  const text = String(lineText ?? '');
  if (!text) return [];
  const found = [];
  const occupied = [];

  const overlaps = (start, end) => occupied.some((range) => start < range.end && end > range.start);
  const pushMatch = (raw, start, pathText, line, column, { allowUri = false } = {}) => {
    if (!allowUri && (isUrlContext(text, start) || pathText.includes('://'))) return;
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

  let match;
  const fileUriRe = /file:\/\/[^\s<>"'`]+/gi;
  while ((match = fileUriRe.exec(text))) {
    let raw = match[0];
    let endIndex = raw.length;
    while (endIndex > 7 && /[)\],.;]/.test(raw[endIndex - 1])) endIndex -= 1;
    raw = raw.slice(0, endIndex);
    if (raw.length <= 7) continue;
    const parsed = parseFileUri(raw);
    if (!parsed) continue;
    pushMatch(raw, match.index, parsed.path, parsed.line, parsed.column, { allowUri: true });
  }

  const quotedRe = /["']([^"'\r\n]{1,500})["']/g;
  while ((match = quotedRe.exec(text))) {
    const inner = match[1];
    const parsed = parseQuotedFileTarget(inner);
    if (!parsed) continue;
    const leading = inner.length - inner.trimStart().length;
    pushMatch(parsed.raw, match.index + 1 + leading, parsed.path, parsed.line, parsed.column);
  }

  const pathRe = /(?:[A-Za-z]:[\\/]|\/|~[\\/]|\.{1,2}[\\/])?(?:[A-Za-z0-9_.@+-]+[\\/])+[A-Za-z0-9_.@+-]+(?::\d+){0,2}/g;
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

/**
 * Find file links in a logical terminal line assembled from soft-wrapped rows.
 * Returns one segment per buffer row so each xterm link range stays on one row,
 * while path/line/column still point at the full logical reference.
 */
export function findWrappedFileLinks(rowTexts) {
  const rows = Array.isArray(rowTexts) ? rowTexts.map((text) => String(text ?? '')) : [];
  if (!rows.length) return [];
  const logical = rows.join('');
  if (!logical) return [];
  const matches = findFileLinks(logical);
  if (!matches.length) return [];
  const rowRanges = [];
  let offset = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const text = rows[index];
    rowRanges.push({ index, start: offset, end: offset + text.length, text });
    offset += text.length;
  }
  const segments = [];
  for (const item of matches) {
    const start = item.start;
    const end = start + item.length;
    for (const row of rowRanges) {
      const segStart = Math.max(start, row.start);
      const segEnd = Math.min(end, row.end);
      if (segStart >= segEnd) continue;
      const localStart = segStart - row.start;
      const localEnd = segEnd - row.start;
      const startX = displayColumn(row.text, localStart) + 1;
      const width = displayWidth(row.text.slice(localStart, localEnd));
      segments.push({
        row: row.index,
        startX,
        endX: startX + Math.max(0, width - 1),
        text: item.text,
        path: item.path,
        line: item.line,
        column: item.column,
      });
    }
  }
  return segments;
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
