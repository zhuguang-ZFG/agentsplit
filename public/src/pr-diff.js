/**
 * Pure unified-diff parser and code-suggestion helpers for GitHub Pull Request
 * code review. Handles CRLF diffs, quoted Git paths (including UTF-8 octal
 * escapes when core.quotepath=true), paths containing spaces or " b/", and
 * deleted/renamed files.
 */

const SIMPLE_ESCAPES = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};

/**
 * Unquote a path token from `diff --git`, `--- ` or `+++ ` headers.
 * Git wraps paths containing non-ASCII bytes, spaces or special characters in
 * double quotes with C-style escapes and 3-digit octal UTF-8 byte sequences.
 */
export function unquoteGitDiffPath(raw) {
  let token = String(raw ?? '').trim();
  if (!token) return '';
  // Strip optional trailing tab + timestamp present on some unified diff headers.
  if (!token.startsWith('"')) {
    const tabIdx = token.indexOf('\t');
    if (tabIdx !== -1) token = token.slice(0, tabIdx);
    return token;
  }
  const bytes = [];
  let i = 1;
  while (i < token.length) {
    const ch = token[i];
    if (ch === '"') break;
    if (ch === '\\' && i + 1 < token.length) {
      const next = token[i + 1];
      if (next >= '0' && next <= '7') {
        let oct = next;
        let step = 2;
        if (i + 2 < token.length && token[i + 2] >= '0' && token[i + 2] <= '7') {
          oct += token[i + 2];
          step += 1;
          if (i + 3 < token.length && token[i + 3] >= '0' && token[i + 3] <= '7') {
            oct += token[i + 3];
            step += 1;
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i += step;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, next)) {
        bytes.push(SIMPLE_ESCAPES[next]);
      } else {
        const encoded = new TextEncoder().encode(next);
        for (const b of encoded) bytes.push(b);
      }
      i += 2;
      continue;
    }
    const encoded = new TextEncoder().encode(ch);
    for (const b of encoded) bytes.push(b);
    i += 1;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
}

function stripDiffPrefix(pathToken, prefix) {
  const unquoted = unquoteGitDiffPath(pathToken);
  if (unquoted === '/dev/null') return '/dev/null';
  if (prefix && unquoted.startsWith(prefix)) return unquoted.slice(prefix.length);
  return unquoted;
}

/**
 * Parse `diff --git <old> <new>` header into `{ oldPath, newPath }`.
 * Handles quoted tokens and unquoted paths containing spaces or " b/".
 */
export function parseDiffGitHeader(line) {
  const body = String(line || '').slice('diff --git '.length);
  if (!body) return { oldPath: '', newPath: '' };

  if (body.startsWith('"')) {
    // Read first quoted string, then remainder is second token.
    let i = 1;
    while (i < body.length) {
      if (body[i] === '\\') {
        i += 2;
        continue;
      }
      if (body[i] === '"') break;
      i += 1;
    }
    const firstRaw = body.slice(0, i + 1);
    const secondRaw = body.slice(i + 1).trim();
    return {
      oldPath: stripDiffPrefix(firstRaw, 'a/'),
      newPath: stripDiffPrefix(secondRaw, 'b/'),
    };
  }

  // Fast path: identical path `a/<X> b/<X>` (even when <X> itself contains spaces or ` b/`).
  if (body.startsWith('a/') && body.length >= 5 && (body.length - 5) % 2 === 0) {
    const half = (body.length - 5) / 2;
    const candidate = body.slice(2, 2 + half);
    if (candidate && body.slice(2 + half) === ` b/${candidate}`) {
      return { oldPath: candidate, newPath: candidate };
    }
  }

  // Second token quoted: `a/foo "b/bar baz"`
  const quotedSecondIdx = body.indexOf(' "b/');
  if (body.startsWith('a/') && quotedSecondIdx !== -1) {
    return {
      oldPath: stripDiffPrefix(body.slice(0, quotedSecondIdx), 'a/'),
      newPath: stripDiffPrefix(body.slice(quotedSecondIdx + 1), 'b/'),
    };
  }

  // Fallback: split on ` b/` (preferring last occurrence if first looks truncated, or first).
  if (body.startsWith('a/')) {
    const splitIdx = body.indexOf(' b/');
    if (splitIdx !== -1) {
      return {
        oldPath: body.slice(2, splitIdx),
        newPath: body.slice(splitIdx + 3),
      };
    }
  }

  return { oldPath: '', newPath: '' };
}

/**
 * Parse a unified diff into file blocks and line descriptors with accurate
 * file paths, LEFT/RIGHT line coordinates, and clean rawCode strings.
 */
export function parsePullRequestDiff(diff) {
  const raw = String(diff ?? '');
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const blocks = [];
  let block = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const { oldPath, newPath } = parseDiffGitHeader(line);
      block = {
        file: newPath || oldPath || '',
        oldFile: oldPath || '',
        newFile: newPath || '',
        deleted: false,
        added: false,
        lines: [],
      };
      blocks.push(block);
      oldLine = 0;
      newLine = 0;
      inHunk = false;
      block.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (!block) {
      block = { file: '', oldFile: '', newFile: '', deleted: false, added: false, lines: [] };
      blocks.push(block);
    }
    if (!inHunk && line.startsWith('--- ')) {
      const parsedOld = stripDiffPrefix(line.slice(4), 'a/');
      if (parsedOld === '/dev/null') {
        block.added = true;
      } else if (parsedOld) {
        block.oldFile = parsedOld;
        if (!block.newFile) block.file = parsedOld;
      }
      block.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (!inHunk && line.startsWith('+++ ')) {
      const parsedNew = stripDiffPrefix(line.slice(4), 'b/');
      if (parsedNew === '/dev/null') {
        block.deleted = true;
        if (block.oldFile) block.file = block.oldFile;
      } else if (parsedNew) {
        block.newFile = parsedNew;
        // Authoritative target path (fixes renames and paths containing ` b/`).
        block.file = parsedNew;
      }
      block.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (line.startsWith('rename from ')) {
      const fromPath = unquoteGitDiffPath(line.slice('rename from '.length));
      if (fromPath) block.oldFile = fromPath;
      block.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (line.startsWith('rename to ')) {
      const toPath = unquoteGitDiffPath(line.slice('rename to '.length));
      if (toPath) {
        block.newFile = toPath;
        block.file = toPath;
      }
      block.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (
      line.startsWith('index ') ||
      line.startsWith('new file ') ||
      line.startsWith('deleted file ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('dissimilarity index ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('Binary files ')
    ) {
      block.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (line.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
        inHunk = true;
      }
      block.lines.push({ type: 'hunk', text: line });
      continue;
    }
    if (inHunk && line.startsWith('+')) {
      block.lines.push({
        type: 'add',
        text: line,
        rawCode: line.slice(1),
        file: block.file,
        line: newLine,
        oldLine: null,
        newLine,
        side: 'RIGHT',
      });
      newLine += 1;
      continue;
    }
    if (inHunk && line.startsWith('-')) {
      block.lines.push({
        type: 'del',
        text: line,
        rawCode: line.slice(1),
        file: block.file,
        line: oldLine,
        oldLine,
        newLine: null,
        side: 'LEFT',
      });
      oldLine += 1;
      continue;
    }
    if (inHunk && line.startsWith(' ')) {
      block.lines.push({
        type: 'ctx',
        text: line,
        rawCode: line.slice(1),
        file: block.file,
        line: newLine,
        oldLine,
        newLine,
        side: 'RIGHT',
      });
      oldLine += 1;
      newLine += 1;
      continue;
    }
    block.lines.push({ type: 'meta', text: line });
  }

  // Ensure every commentable line reflects the final authoritative block.file
  // (e.g. if for any reason file was resolved after lines).
  for (const b of blocks) {
    for (const entry of b.lines) {
      if (entry.side && !entry.file && b.file) entry.file = b.file;
    }
  }
  return blocks;
}

/**
 * Format an array of code lines into a GitHub Markdown suggestion block,
 * picking a fence length longer than any backtick run inside the code.
 */
export function buildCodeSuggestionFence(codeLines = []) {
  const list = Array.isArray(codeLines) ? codeLines.map((line) => String(line ?? '')) : [String(codeLines ?? '')];
  const content = list.join('\n');
  let maxTicks = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxTicks) maxTicks = run.length;
    }
  }
  const fence = '`'.repeat(maxTicks + 1);
  return `${fence}suggestion\n${content}\n${fence}`;
}
