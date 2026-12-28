import fs from 'node:fs';
import path from 'node:path';
import { createProtocolError } from '../protocol.js';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'release', 'build', 'coverage', '.cache', '.next',
  '.venv', 'venv', '__pycache__', 'tmp', '.pytest_cache', 'target', 'out', '.workbuddy-ai',
]);
const SOURCE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.kt', '.cs',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.php', '.rb', '.swift', '.vue', '.svelte',
]);
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_WALK_ENTRIES = 50000;
const MAX_WALK_MS = 1500;
const MAX_CACHE_ENTRIES = 8;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const CACHE_TTL_MS = 30000;
const indexCache = new Map();

function normalizeRoot(root) {
  const text = typeof root === 'string' ? root.trim() : '';
  if (!text) throw createProtocolError('INVALID_ARGUMENTS', '缺少工程目录 path');
  const resolved = path.resolve(text);
  let stat;
  try { stat = fs.statSync(resolved); } catch { stat = null; }
  if (!stat?.isDirectory()) throw createProtocolError('INVALID_ARGUMENTS', `工程目录不存在：${resolved}`);
  return resolved;
}

function comparable(file) {
  return process.platform === 'win32' ? file.replace(/\\/g, '/').toLowerCase() : file.replace(/\\/g, '/');
}

function safeRelative(root, file) {
  const raw = String(file || '').trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.split('/').includes('..')) {
    throw createProtocolError('INVALID_ARGUMENTS', '文件路径必须是工程内相对路径');
  }
  const absolute = path.resolve(root, raw);
  const rel = path.relative(root, absolute).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw createProtocolError('INVALID_ARGUMENTS', '文件路径越出工程目录');
  return rel;
}

function walkSources(root) {
  const out = [];
  const stack = [''];
  let examined = 0;
  let truncated = false;
  const deadline = Date.now() + MAX_WALK_MS;
  while (stack.length && out.length < MAX_FILES) {
    if (Date.now() > deadline) { truncated = true; break; }
    const relDir = stack.pop();
    let dir;
    try {
      dir = fs.opendirSync(path.join(root, relDir));
    } catch {
      continue;
    }
    try {
      let entry;
      while ((entry = dir.readSync())) {
        if (out.length >= MAX_FILES || examined >= MAX_WALK_ENTRIES) { truncated = true; break; }
        examined += 1;
        if ((examined & 127) === 0 && Date.now() > deadline) { truncated = true; break; }
        if (entry.name === '.git') continue;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) stack.push(rel);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!SOURCE_EXTS.has(ext) && !/^(readme|package|tsconfig|pyproject|go\.mod|cargo\.toml)/i.test(entry.name)) continue;
        out.push(rel);
      }
    } finally {
      try { dir.closeSync(); } catch { /* ignore */ }
    }
  }
  if (out.length >= MAX_FILES && stack.length) truncated = true;
  return { files: out.sort(), truncated, examined };
}

function extractSymbols(rel, text) {
  const ext = path.extname(rel).toLowerCase();
  const symbols = [];
  const seen = new Set();
  const push = (name, kind, line, extra = {}) => {
    const clean = String(name || '').trim();
    if (!clean || seen.has(`${kind}:${clean}:${line}`)) return;
    seen.add(`${kind}:${clean}:${line}`);
    symbols.push({ name: clean, kind, line, file: rel, ...extra });
  };
  const lines = text.split(/\r?\n/);
  const scan = (regex, kind, group = 1, extra = {}) => {
    for (let i = 0; i < lines.length; i += 1) {
      regex.lastIndex = 0;
      const match = regex.exec(lines[i]);
      if (match) push(match[group], kind, i + 1, extra);
    }
  };
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte'].includes(ext)) {
    scan(/^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, 'function', 1, { exported: true });
    scan(/^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, 'function');
    scan(/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class');
    scan(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/, 'variable');
    scan(/^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, 'type');
    for (let i = 0; i < lines.length; i += 1) {
      const match = /^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/.exec(lines[i]);
      if (match && !['if', 'for', 'while', 'switch', 'catch', 'function'].includes(match[1])) push(match[1], 'method', i + 1);
    }
  } else if (ext === '.py') {
    scan(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, 'function');
    scan(/^\s*class\s+([A-Za-z_]\w*)/, 'class');
  } else if (ext === '.go') {
    scan(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, 'function');
    scan(/^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, 'type');
  } else if (ext === '.rs') {
    scan(/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, 'function');
    scan(/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, 'type');
  } else {
    scan(/^\s*(?:export\s+)?(?:public\s+|private\s+|protected\s+|static\s+)*(?:class|interface|struct|enum|trait|record)\s+([A-Za-z_]\w*)/, 'type');
    scan(/^\s*(?:public\s+|private\s+|protected\s+|static\s+|virtual\s+|async\s+)*[A-Za-z_][\w:<>*&\[\]]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|$)/, 'function');
  }
  return { symbols: symbols.slice(0, 500), symbolsTruncated: symbols.length > 500 };
}

function probeProjectFile(root, rel, probe = null) {
  const absolute = path.resolve(root, rel);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  if (probe) {
    // Files already discovered by the directory walk are regular files by
    // construction; avoid a synchronous lstat per import candidate.
    if (probe.knownFiles?.has(rel)) return true;
    if (probe.results.has(rel)) return probe.results.get(rel);
    let ok = false;
    try { ok = fs.lstatSync(absolute).isFile(); } catch { ok = false; }
    probe.results.set(rel, ok);
    return ok;
  }
  try {
    return fs.lstatSync(absolute).isFile();
  } catch {
    return false;
  }
}

function resolveImport(root, fromRel, spec, probe = null) {
  if (!spec || !spec.startsWith('.')) return '';
  const normalizedSpec = String(spec).replace(/\\/g, '/');
  const baseDir = path.posix.dirname(fromRel);
  const raw = path.posix.normalize(path.posix.join(baseDir, normalizedSpec));
  if (!raw || raw === '.' || raw.startsWith('..') || raw.startsWith('/')) return '';
  const candidates = [];
  if (path.posix.extname(raw)) {
    candidates.push(raw);
    if (raw.endsWith('.js')) {
      candidates.push(raw.slice(0, -3) + '.ts', raw.slice(0, -3) + '.tsx');
    }
  } else {
    for (const ext of ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.json']) candidates.push(`${raw}${ext}`);
    for (const ext of ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']) candidates.push(`${raw}/index${ext}`);
  }
  for (const candidate of candidates) {
    if (probeProjectFile(root, candidate, probe)) return candidate;
  }
  return '';
}

function extractJsImportSpecs(text) {
  const specs = [];
  const seen = new Set();
  const push = (spec) => {
    if (spec && !seen.has(spec)) {
      seen.add(spec);
      specs.push(spec);
    }
  };
  const lines = text.split(/\r?\n/);
  let pending = '';
  const flush = () => {
    if (!pending) return;
    const match = /['"]([^'"]+)['"]/.exec(pending);
    if (match) push(match[1]);
    pending = '';
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!pending) {
      if (/^import\b/.test(trimmed) || /^export\s+(?:\*|\{)/.test(trimmed)) pending = trimmed;
    } else if (trimmed) {
      pending = `${pending} ${trimmed}`;
    }
    if (pending) {
      const match = /['"]([^'"]+)['"]/.exec(pending);
      const ended = /;/.test(pending) || /\bfrom\s*['"][^'"]+['"]/.test(pending)
        || /^import\s*['"][^'"]+['"]/.test(trimmed);
      if (match && (ended || pending.length > 500)) flush();
      else if (ended || pending.length > 1000) flush();
    }
  }
  flush();
  for (const match of text.matchAll(/\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) push(match[1]);
  return specs;
}

function extractImports(root, rel, text, probe = null) {
  const ext = path.extname(rel).toLowerCase();
  const specs = [];
  const seen = new Set();
  const push = (spec) => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    specs.push(spec);
  };
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte'].includes(ext)) {
    for (const spec of extractJsImportSpecs(text)) push(spec);
  } else if (ext === '.py') {
    for (const match of text.matchAll(/^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm)) push(match[1] || match[2]);
  } else if (ext === '.go') {
    for (const match of text.matchAll(/"([^"]+\.go)"/g)) push(match[1]);
  }
  const resolved = specs.map((spec) => resolveImport(root, rel, spec, probe)).filter(Boolean);
  return { raw: specs.slice(0, 100), resolved: [...new Set(resolved)] };
}

export function buildCodeIndex(rootInput, { force = false } = {}) {
  const root = normalizeRoot(rootInput);
  const key = comparable(root);
  const now = Date.now();
  for (const [cacheKey, entry] of indexCache) {
    if (now - entry.builtAt >= CACHE_TTL_MS) indexCache.delete(cacheKey);
  }
  const cached = indexCache.get(key);
  if (!force && cached && now - cached.builtAt < CACHE_TTL_MS) {
    indexCache.delete(key);
    indexCache.set(key, cached);
    return cached;
  }
  const files = new Map();
  const reverse = new Map();
  let totalBytes = 0;
  let truncated = false;
  const walked = walkSources(root);
  truncated = walked.truncated;
  const probe = { knownFiles: new Set(walked.files), results: new Map() };
  for (const rel of walked.files) {
    const filePath = path.join(root, rel);
    let fd = null;
    let stat;
    let text;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(filePath, flags);
      stat = fs.fstatSync(fd);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_FILE_BYTES) {
        truncated = true;
        continue;
      }
      if (totalBytes + stat.size > 32 * 1024 * 1024) {
        truncated = true;
        break;
      }
      const buffer = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const bytes = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
        if (!bytes) break;
        offset += bytes;
      }
      text = buffer.subarray(0, offset).toString('utf8');
    } catch {
      truncated = true;
      continue;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    // Account for every byte read, including binary files that are skipped
    // below; otherwise a tree full of binary files could blow past the budget.
    totalBytes += stat.size;
    if (text.includes('\u0000')) continue;
    const { symbols, symbolsTruncated } = extractSymbols(rel, text);
    if (symbolsTruncated) truncated = true;
    const imports = extractImports(root, rel, text, probe);
    files.set(rel, { rel, text, size: stat.size, mtimeMs: stat.mtimeMs, symbols, symbolsTruncated, imports });
    for (const dep of imports.resolved) {
      if (!reverse.has(dep)) reverse.set(dep, new Set());
      reverse.get(dep).add(rel);
    }
  }
  const index = {
    root,
    builtAt: Date.now(),
    files,
    reverse,
    totalBytes,
    truncated,
    examinedEntries: walked.examined,
  };
  if (index.totalBytes <= MAX_CACHE_BYTES) {
    indexCache.set(key, index);
    let cachedBytes = 0;
    for (const entry of indexCache.values()) cachedBytes += entry.totalBytes;
    while (indexCache.size > MAX_CACHE_ENTRIES || cachedBytes > MAX_CACHE_BYTES) {
      const oldestKey = indexCache.keys().next().value;
      if (oldestKey === key && indexCache.size === 1) break;
      const oldest = indexCache.get(oldestKey);
      indexCache.delete(oldestKey);
      cachedBytes -= oldest.totalBytes;
    }
  }
  return index;
}

function entryLines(entry) {
  if (!entry.lines) entry.lines = entry.text.split(/\r?\n/);
  return entry.lines;
}

function requireFile(index, file) {
  if (!file || typeof file !== 'string') throw createProtocolError('INVALID_ARGUMENTS', '缺少工程内文件路径 file');
  const rel = index.files.has(file.replace(/\\/g, '/')) ? file.replace(/\\/g, '/') : null;
  if (!rel) throw createProtocolError('INVALID_ARGUMENTS', `文件不在代码索引中或不存在：${file}`);
  return index.files.get(rel);
}

function coverage(index, resultsTruncated = false) {
  return { indexTruncated: index.truncated, resultsTruncated, truncated: index.truncated || resultsTruncated };
}

export function codeOutline(root, file) {
  const index = buildCodeIndex(root);
  const entry = requireFile(index, file);
  return { ...coverage(index), symbolsTruncated: entry.symbolsTruncated, file: entry.rel, symbols: entry.symbols, imports: entry.imports };
}

export function searchSymbols(root, query, { kind = '', limit = 40 } = {}) {
  const index = buildCodeIndex(root);
  const term = String(query || '').trim().toLowerCase();
  if (!term) throw createProtocolError('INVALID_ARGUMENTS', '缺少符号查询词 query');
  const cap = Math.max(1, Math.min(200, Number(limit) || 40));
  const results = [];
  for (const entry of index.files.values()) {
    for (const symbol of entry.symbols) {
      if (kind && symbol.kind !== kind) continue;
      const name = symbol.name.toLowerCase();
      let score = 0;
      if (name === term) score = 100;
      else if (name.startsWith(term)) score = 70;
      else if (name.includes(term)) score = 40;
      if (!score) continue;
      results.push({ ...symbol, score });
    }
  }
  results.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
  return { query: term, kind: kind || null, results: results.slice(0, cap), ...coverage(index, results.length > cap) };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findReferences(root, symbol, { limit = 80 } = {}) {
  const index = buildCodeIndex(root);
  const term = String(symbol || '').trim();
  if (!term || !/^[A-Za-z_$][\w$.:-]*$/.test(term)) throw createProtocolError('INVALID_ARGUMENTS', 'symbol 不合法');
  const cap = Math.max(1, Math.min(500, Number(limit) || 80));
  const regex = new RegExp(`(^|[^A-Za-z0-9_$])${escapeRegex(term)}([^A-Za-z0-9_$]|$)`, 'g');
  const results = [];
  let truncated = false;
  outer: for (const entry of index.files.values()) {
    const lines = entryLines(entry);
    for (let i = 0; i < lines.length; i += 1) {
      regex.lastIndex = 0;
      if (!regex.test(lines[i])) continue;
      if (results.length >= cap) {
        truncated = true;
        break outer;
      }
      results.push({ file: entry.rel, line: i + 1, text: lines[i].trim().slice(0, 240) });
    }
  }
  return { symbol: term, results, ...coverage(index, truncated) };
}

export function computeImpact(root, { file = '', symbol = '', depth = 2 } = {}) {
  const index = buildCodeIndex(root);
  const rawDepth = depth === undefined || depth === null || depth === '' ? 2 : Number(depth);
  const maxDepth = Number.isFinite(rawDepth) ? Math.max(0, Math.min(5, Math.trunc(rawDepth))) : 2;
  const seed = new Set();
  const reasons = new Map();
  let references = [];
  let referencesTruncated = false;
  if (file) {
    const entry = requireFile(index, file);
    seed.add(entry.rel);
    reasons.set(entry.rel, 'changed');
  }
  if (symbol) {
    const defined = [];
    for (const entry of index.files.values()) {
      if (entry.symbols.some((item) => item.name === symbol)) {
        seed.add(entry.rel);
        reasons.set(entry.rel, `defines ${symbol}`);
        defined.push(entry.rel);
      }
    }
    const refs = findReferences(root, symbol, { limit: defined.length ? 80 : 200 });
    references = refs.results;
    referencesTruncated = refs.resultsTruncated || references.length > 80;
    if (!defined.length) {
      for (const ref of references) {
        seed.add(ref.file);
        reasons.set(ref.file, `references ${symbol}`);
      }
    }
  }
  if (!seed.size) throw createProtocolError('INVALID_ARGUMENTS', '请提供 file 或 symbol');
  const visited = new Set(seed);
  let frontier = [...seed];
  const affected = [];
  for (let level = 1; level <= maxDepth && frontier.length; level += 1) {
    const next = [];
    for (const file of frontier) {
      for (const dependent of index.reverse.get(file) || []) {
        if (visited.has(dependent)) continue;
        visited.add(dependent);
        next.push(dependent);
        reasons.set(dependent, `imports ${file} (depth ${level})`);
        affected.push({ file: dependent, depth: level, reason: reasons.get(dependent) });
      }
    }
    frontier = next;
  }
  return {
    root: index.root,
    ...coverage(index, referencesTruncated),
    seeds: [...seed].map((file) => ({ file, reason: reasons.get(file) || 'changed' })),
    affected,
    references: symbol ? references.slice(0, 80) : [],
    depth: maxDepth,
  };
}

export function searchCode(root, query, { limit = 20 } = {}) {
  const index = buildCodeIndex(root);
  const tokens = String(query || '').toLowerCase().split(/[^\p{L}\p{N}_$.-]+/u).filter((t) => t.length >= 2).slice(0, 12);
  if (!tokens.length) throw createProtocolError('INVALID_ARGUMENTS', '搜索关键词过短');
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const matches = [];
  for (const entry of index.files.values()) {
    const lowerPath = entry.rel.toLowerCase();
    const symbols = entry.symbols.map((s) => s.name.toLowerCase());
    const pathBoost = tokens.reduce((sum, token) => sum + (lowerPath.includes(token) ? 2 : 0), 0);
    const symbolBoost = tokens.reduce((sum, token) => sum + (symbols.some((name) => name.includes(token)) ? 2 : 0), 0);
    const lines = entryLines(entry);
    let best = null;
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].trim()) continue;
      const lower = lines[i].toLowerCase();
      let lineScore = 0;
      for (const token of tokens) {
        if (lower.includes(token)) lineScore += 3;
      }
      if (!lineScore) continue;
      const score = lineScore + pathBoost + symbolBoost;
      if (!best || score > best.score) best = { score, line: i + 1, text: lines[i].trim().slice(0, 240) };
    }
    if (best) matches.push({ file: entry.rel, line: best.line, text: best.text, score: best.score });
  }
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return { query, tokens, results: matches.slice(0, cap), ...coverage(index, matches.length > cap) };
}

export function indexSummary(root) {
  const index = buildCodeIndex(root);
  return {
    root: index.root,
    files: index.files.size,
    bytes: index.totalBytes,
    symbols: [...index.files.values()].reduce((sum, item) => sum + item.symbols.length, 0),
    builtAt: index.builtAt,
    truncated: Boolean(index.truncated),
    examinedEntries: index.examinedEntries || 0,
  };
}

export { safeRelative };
