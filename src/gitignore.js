import path from 'node:path';

function stripUnescapedTrailingSpaces(line) {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0;
    let idx = end - 2;
    while (idx >= 0 && line[idx] === '\\') {
      backslashes += 1;
      idx -= 1;
    }
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function escapeRegExpChar(ch) {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

function segmentToRegexSource(segment) {
  let out = '';
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '\\' && i + 1 < segment.length) {
      out += escapeRegExpChar(segment[i + 1]);
      i += 1;
      continue;
    }
    if (ch === '*') {
      out += '[^/]*';
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    if (ch === '[') {
      const close = segment.indexOf(']', i + 1);
      if (close > i + 1) {
        let inner = segment.slice(i + 1, close);
        if (inner.startsWith('!')) inner = `^${inner.slice(1)}`;
        inner = inner.replace(/\\/g, '\\\\');
        out += `[${inner}]`;
        i = close;
        continue;
      }
    }
    out += escapeRegExpChar(ch);
  }
  return out;
}

function patternToRegexSource(rawBody) {
  const segments = rawBody.split('/');
  let source = '';
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    if (segment === '**') {
      source += isLast ? '.*' : '(?:[^/]+/)*';
      continue;
    }
    source += segmentToRegexSource(segment);
    if (!isLast) source += '/';
  }
  return source;
}

/** Parse .gitignore text into ordered matcher rules (later rules win). */
export function parseGitIgnore(text) {
  const rules = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine || rawLine.startsWith('#')) continue;
    let line = stripUnescapedTrailingSpaces(rawLine);
    if (!line || line.startsWith('#')) continue;
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith('\\!') || line.startsWith('\\#')) {
      line = line.slice(1);
    }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith('/') && !line.endsWith('\\/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    let anchored = false;
    if (line.startsWith('/')) {
      anchored = true;
      line = line.replace(/^\/+/, '');
    } else if (line.slice(0, -1).includes('/')) {
      anchored = true;
    }
    if (!line) continue;
    let source = '';
    try {
      source = patternToRegexSource(line);
      rules.push({ negated, dirOnly, regex: new RegExp(`${anchored ? '^' : '(?:^|/)'}${source}$`) });
    } catch {
      // Ignore malformed patterns the same way git skips unreadable rules.
    }
  }
  return rules;
}

export function isIgnoredByRules(rules, relPath, isDir = false) {
  if (!rules || !rules.length) return false;
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  const segments = clean.split('/');
  const candidates = [];
  for (let i = 1; i <= segments.length; i += 1) {
    const candidatePath = segments.slice(0, i).join('/');
    candidates.push({ path: candidatePath, isDir: i < segments.length || Boolean(isDir) });
  }
  let ignored = false;
  for (const rule of rules) {
    for (const candidate of candidates) {
      if (rule.dirOnly && !candidate.isDir) continue;
      if (rule.regex.test(candidate.path)) {
        ignored = !rule.negated;
        break;
      }
    }
  }
  return ignored;
}

/** Load root ignore rules from .git/info/exclude and root .gitignore (exclude has lowest priority). */
export async function readRootIgnoreRules(root, fsp) {
  const rules = [];
  const gitDir = path.join(root, '.git');
  try {
    const stat = await fsp.stat(gitDir);
    if (stat.isDirectory()) {
      try {
        rules.push(...parseGitIgnore(await fsp.readFile(path.join(gitDir, 'info', 'exclude'), 'utf8')));
      } catch {
        // Optional exclude file.
      }
    }
  } catch {
    // Not a git repository; still honor .gitignore files like rg does outside git repos? rg only honors them in repos,
    // but applying .gitignore consistently in the Node fallback avoids surprises in project folders.
  }
  try {
    rules.push(...parseGitIgnore(await fsp.readFile(path.join(root, '.gitignore'), 'utf8')));
  } catch {
    // No root .gitignore.
  }
  return rules;
}

export async function readChildIgnoreRules(dirPath, fsp) {
  try {
    return parseGitIgnore(await fsp.readFile(path.join(dirPath, '.gitignore'), 'utf8'));
  } catch {
    return [];
  }
}
