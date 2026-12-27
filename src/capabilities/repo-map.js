import fs from 'node:fs';
import path from 'node:path';

const NOISE_DIRS = new Set([
  'node_modules', '.git', 'release', 'dist', 'build', '.cache', '.next',
  'coverage', 'target', 'venv', '.venv', '__pycache__', '.workbuddy-ai', '.workbuddy',
]);

const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_READ_BUDGET = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 20000;
const MAX_SYMBOLS_PER_FILE = 12;
const PRIORITY_DIRS = ['src/', 'public/src/', 'tests/', 'scripts/', 'lib/', 'server/'];
const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then',
  'add', 'new', 'use', 'using', 'please', 'make', 'should', 'must', 'need', 'support',
]);

function clip(text, maxChars) {
  const limit = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0;
  if (limit <= 0) return '';
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return limit === 1 ? '…' : `${value.slice(0, limit - 1)}…`;
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      return ad - bd || a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readPackageInfo(root) {
  try {
    const file = path.resolve(root, 'package.json');
    if (!isInsideRoot(root, file)) return null;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const scripts = data && typeof data.scripts === 'object' && data.scripts !== null
      ? Object.entries(data.scripts).filter(([k, v]) => typeof v === 'string' && k).map(([k]) => k)
      : [];
    const scriptDetails = data && typeof data.scripts === 'object' && data.scripts !== null
      ? Object.entries(data.scripts)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => `${k}=${String(v).slice(0, 40)}`)
      : [];
    return {
      name: typeof data?.name === 'string' ? data.name : '',
      scripts,
      scriptDetails,
    };
  } catch {
    return null;
  }
}

// Walk non-noise directories up to maxDepth. Depth of root's direct children is 1.
function walkProject(root, maxDepth) {
  const entries = [];
  const files = [];
  const dirs = [];
  let dirCount = 0;
  let fileCount = 0;
  let overflow = false;
  const limitDepth = Math.max(1, Math.floor(maxDepth) || 1);
  const queue = [{ abs: root, rel: '', depth: 0 }];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current.depth >= limitDepth) continue;
    const children = safeReaddir(current.abs);
    for (const child of children) {
      const name = child.name;
      const abs = path.join(current.abs, name);
      const rel = current.rel ? `${current.rel}/${name}` : name;
      const depth = current.depth + 1;
      if (child.isDirectory()) {
        if (NOISE_DIRS.has(name)) continue;
        dirCount += 1;
        dirs.push(rel);
        entries.push({ rel, name, depth, type: 'dir' });
        queue.push({ abs, rel, depth });
      } else if (child.isFile()) {
        fileCount += 1;
        if (fileCount <= MAX_SCAN_FILES) {
          // Size is checked lazily by collectSymbols only for the few files
          // that are actually read; stat-ing every file here made large repos
          // pay thousands of synchronous syscalls per map request.
          files.push({ rel, name, depth });
          entries.push({ rel, name, depth, type: 'file' });
        } else {
          overflow = true;
        }
      }
    }
  }
  return { entries, files, dirs, dirCount, fileCount, overflow };
}

function extractSymbols(text, ext) {
  if (!text || text.includes('\0')) return [];
  const found = [];
  const push = (label) => {
    if (label && found.length < MAX_SYMBOLS_PER_FILE && !found.includes(label)) {
      found.push(label);
    }
  };
  if (ext === '.py') {
    for (const match of text.matchAll(/^def\s+([A-Za-z_]\w*)\s*\(/gm)) push(`def ${match[1]}`);
    for (const match of text.matchAll(/^class\s+([A-Za-z_]\w*)/gm)) push(`class ${match[1]}`);
  } else {
    for (const match of text.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
      push(`fn ${match[1]}`);
    }
    for (const match of text.matchAll(/export\s+class\s+([A-Za-z_$][\w$]*)/g)) push(`class ${match[1]}`);
    for (const match of text.matchAll(/export\s+const\s+([A-Za-z_$][\w$]*)/g)) push(`const ${match[1]}`);
    for (const match of text.matchAll(/export\s*\{([^}]+)\}/g)) {
      const names = match[1]
        .split(',')
        .map((part) => part.trim().split(/\s+as\s+/i).pop().trim())
        .filter(Boolean);
      if (names.length > 0) push(`export { ${names.slice(0, 8).join(', ')} }`);
    }
  }
  return found;
}

// Reads source symbols safely under a byte budget; never leaves root.
function collectSymbols(root, candidates, { maxSymbolFiles = 60, budget = MAX_READ_BUDGET } = {}) {
  const results = new Map();
  let usedBytes = 0;
  let shown = 0;
  for (const candidate of candidates) {
    if (shown >= maxSymbolFiles || budget <= 0 || usedBytes >= budget) break;
    const ext = path.extname(candidate.rel).toLowerCase();
    if (!SOURCE_EXTS.has(ext)) continue;
    const abs = path.resolve(root, candidate.rel);
    if (!isInsideRoot(root, abs)) continue;
    let buf;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    usedBytes += buf.length;
    if (buf.includes(0)) continue;
    shown += 1;
    const symbols = extractSymbols(buf.toString('utf8'), ext);
    results.set(candidate.rel, symbols);
  }
  return results;
}

function formatTree(entries, maxFiles) {
  const lines = [];
  let shownFiles = 0;
  for (const entry of entries) {
    if (entry.type === 'dir') {
      lines.push(`${'  '.repeat(entry.depth - 1)}${entry.name}/`);
    } else {
      if (shownFiles >= maxFiles) continue;
      shownFiles += 1;
      lines.push(`${'  '.repeat(entry.depth - 1)}${entry.name}`);
    }
  }
  return lines;
}

function isValidRoot(projectPath) {
  try {
    if (!projectPath) return null;
    const root = path.resolve(String(projectPath));
    const stat = fs.statSync(root);
    if (!stat.isDirectory()) return null;
    fs.accessSync(root, fs.constants.R_OK);
    return root;
  } catch {
    return null;
  }
}

export function buildRepoMap(
  projectPath,
  { maxChars = 6000, maxFiles = 500, maxDepth = 3, maxSymbolFiles = 60 } = {},
) {
  const started = Date.now();
  const fileLimit = Math.max(1, Math.floor(maxFiles) || 1);
  const root = isValidRoot(projectPath);
  if (!root) {
    const fallback = clip('（无法读取工程目录…）', maxChars);
    return {
      projectPath: root || path.resolve(String(projectPath || '.')),
      summary: fallback,
      fileCount: 0,
      dirCount: 0,
      truncated: false,
      durationMs: Date.now() - started,
    };
  }

  const rootName = path.basename(root) || root;
  const pkg = readPackageInfo(root);
  const scan = walkProject(root, maxDepth);
  const truncatedByCount = scan.fileCount > fileLimit || scan.overflow;

  const headerLines = [`工程根: ${rootName}`];
  if (pkg?.name) headerLines.push(`包名: ${pkg.name}`);
  if (pkg?.scripts.length) {
    headerLines.push(`scripts (${pkg.scripts.length}): ${pkg.scripts.join(', ')}`);
  }

  const treeLines = formatTree(scan.entries, fileLimit);
  const symbolCandidates = scan.files
    .filter((f) => SOURCE_EXTS.has(path.extname(f.name).toLowerCase()))
    .sort((a, b) => {
      const pa = PRIORITY_DIRS.findIndex((dir) => a.rel.startsWith(dir));
      const pb = PRIORITY_DIRS.findIndex((dir) => b.rel.startsWith(dir));
      return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb) || a.depth - b.depth || a.rel.localeCompare(b.rel);
    });
  const symbolMap = collectSymbols(root, symbolCandidates, { maxSymbolFiles });
  const symbolLines = [];
  for (const [rel, symbols] of symbolMap) {
    if (symbols.length > 0) symbolLines.push(`- ${rel}: ${symbols.join(', ')}`);
  }

  const sections = [
    headerLines.join('\n'),
    `目录与文件结构 (深度 ${maxDepth}，共 ${scan.dirCount} 目录 / ${scan.fileCount} 文件${truncatedByCount ? '，已按 maxFiles 截断展示' : ''}):\n${treeLines.join('\n')}`,
  ];
  if (symbolLines.length > 0) {
    sections.push(`导出符号摘要 (展示 ${Math.min(symbolLines.length, maxSymbolFiles)} 个文件):\n${symbolLines.join('\n')}`);
  }
  const full = sections.join('\n\n');
  const summary = clip(full, maxChars);
  const truncatedByChars = summary.length < full.length;
  return {
    projectPath: root,
    summary,
    fileCount: scan.fileCount,
    dirCount: scan.dirCount,
    truncated: truncatedByCount || truncatedByChars,
    durationMs: Date.now() - started,
  };
}

function tokenizeFocus(focusText) {
  const text = String(focusText || '').toLowerCase();
  const tokens = new Set();
  for (const match of text.matchAll(/[a-z_$][a-z0-9_$]{1,}/g)) {
    const word = match[0];
    if (!STOP_TOKENS.has(word)) tokens.add(word);
    for (const part of word.split(/[_$-]+/)) {
      if (part.length >= 2 && !STOP_TOKENS.has(part)) tokens.add(part);
    }
  }
  for (const match of text.matchAll(/[一-龥]{2,}/g)) {
    const run = match[0];
    tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

function scorePath(rel, tokens) {
  if (tokens.length === 0) return 0;
  const lower = rel.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (lower.includes(token)) score += token.length >= 3 ? 2 : 1;
  }
  return score;
}

export function buildPlannerRepoContext(projectPath, { focusText = '', maxChars = 2400 } = {}) {
  if (!(maxChars > 0)) return '';
  const root = isValidRoot(projectPath);
  if (!root) return '';

  const pkg = readPackageInfo(root);
  const scan = walkProject(root, 4);
  const tokens = tokenizeFocus(focusText);
  const sourceFiles = scan.files.filter((f) => SOURCE_EXTS.has(path.extname(f.name).toLowerCase()));

  const ranked = sourceFiles
    .map((file) => ({ ...file, score: scorePath(file.rel, tokens) }))
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));

  const matched = ranked.filter((file) => file.score > 0).slice(0, 16);
  const matchedSymbols = collectSymbols(root, matched, { maxSymbolFiles: 12 });
  const focusLines = matched.map((file) => {
    const symbols = matchedSymbols.get(file.rel) || [];
    return symbols.length > 0 ? `- ${file.rel}: ${symbols.slice(0, 8).join(', ')}` : `- ${file.rel}`;
  });

  const layoutScore = (rel) => {
    const idx = PRIORITY_DIRS.findIndex((dir) => rel.startsWith(dir));
    return idx === -1 ? PRIORITY_DIRS.length : idx;
  };
  const layoutFiles = [...sourceFiles]
    .sort((a, b) => layoutScore(a.rel) - layoutScore(b.rel) || a.depth - b.depth || a.rel.localeCompare(b.rel))
    .slice(0, 160)
    .map((f) => f.rel);

  const rootFiles = scan.files.filter((f) => f.depth === 1 && !SOURCE_EXTS.has(path.extname(f.name).toLowerCase())).map((f) => f.name);
  const head = [`工程: ${path.basename(root) || root}`];
  if (pkg?.name) head.push(`包名: ${pkg.name}`);
  if (pkg?.scripts.length) head.push(`scripts: ${pkg.scriptDetails.join(' | ')}`);

  const parts = [head.join('\n')];
  if (focusLines.length > 0) {
    parts.push(`命中 focus 的文件与符号:\n${focusLines.join('\n')}`);
  }
  if (layoutFiles.length > 0) {
    parts.push(`主要源码路径 (优先 src/public/src/tests/scripts):\n${layoutFiles.join('\n')}`);
  }
  if (rootFiles.length > 0) {
    parts.push(`根目录其他文件: ${rootFiles.slice(0, 20).join(', ')}`);
  }
  return clip(parts.join('\n\n'), maxChars);
}
