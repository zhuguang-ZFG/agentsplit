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
  while (stack.length && out.length < MAX_FILES) {
    const relDir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= MAX_FILES) break;
      if (entry.name.startsWith('.')) {
        if (entry.name === '.git') continue;
      }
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
  }
  return out.sort();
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
  return symbols.slice(0, 500);
}

function resolveImport(root, fromRel, spec) {
  if (!spec || !spec.startsWith('.')) return '';
  const baseDir = path.posix.dirname(fromRel);
  const raw = path.posix.normalize(path.posix.join(baseDir, spec));
  if (raw.startsWith('..')) return '';
  const candidates = [raw];
  if (!path.posix.extname(raw)) {
    for (const ext of ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.json']) candidates.push(`${raw}${ext}`);
    for (const ext of ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']) candidates.push(`${raw}/index${ext}`);
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(root, candidate))) return candidate.replace(/\\/g, '/');
  }
  return '';
}

function extractImports(root, rel, text) {
  const ext = path.extname(rel).toLowerCase();
  const specs = [];
  const push = (spec) => {
    if (!spec || specs.includes(spec)) return;
    specs.push(spec);
  };
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte'].includes(ext)) {
    for (const match of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) push(match[1]);
    for (const match of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) push(match[1]);
  } else if (ext === '.py') {
    for (const match of text.matchAll(/^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm)) push(match[1] || match[2]);
  } else if (ext === '.go') {
    for (const match of text.matchAll(/"([^"]+\.go)"/g)) push(match[1]);
  }
  const resolved = specs.map((spec) => resolveImport(root, rel, spec)).filter(Boolean);
  return { raw: specs.slice(0, 100), resolved: [...new Set(resolved)] };
}

export function buildCodeIndex(rootInput, { force = false } = {}) {
  const root = normalizeRoot(rootInput);
  const key = comparable(root);
  const cached = indexCache.get(key);
  if (!force && cached && Date.now() - cached.builtAt < CACHE_TTL_MS) return cached;
  const files = new Map();
  const reverse = new Map();
  let totalBytes = 0;
  for (const rel of walkSources(root)) {
    const filePath = path.join(root, rel);
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    if (totalBytes + stat.size > 32 * 1024 * 1024) break;
    let text;
    try { text = fs.readFileSync(filePath, 'utf8'); } catch { continue; }
    if (text.includes('\u0000')) continue;
    totalBytes += stat.size;
    const symbols = extractSymbols(rel, text);
    const imports = extractImports(root, rel, text);
    files.set(rel, { rel, text, size: stat.size, mtimeMs: stat.mtimeMs, symbols, imports });
    for (const dep of imports.resolved) {
      if (!reverse.has(dep)) reverse.set(dep, new Set());
      reverse.get(dep).add(rel);
    }
  }
  const index = { root, builtAt: Date.now(), files, reverse, totalBytes };
  indexCache.set(key, index);
  return index;
}

function requireFile(index, file) {
  if (!file || typeof file !== 'string') throw createProtocolError('INVALID_ARGUMENTS', '缺少工程内文件路径 file');
  const rel = index.files.has(file.replace(/\\/g, '/')) ? file.replace(/\\/g, '/') : null;
  if (!rel) throw createProtocolError('INVALID_ARGUMENTS', `文件不在代码索引中或不存在：${file}`);
  return index.files.get(rel);
}

export function codeOutline(root, file) {
  const index = buildCodeIndex(root);
  const entry = requireFile(index, file);
  return { file: entry.rel, symbols: entry.symbols, imports: entry.imports };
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
  return { query: term, kind: kind || null, results: results.slice(0, cap), truncated: results.length > cap };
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
  for (const entry of index.files.values()) {
    const lines = entry.text.split(/\r?\n/);
    for (let i = 0; i < lines.length && results.length < cap; i += 1) {
      regex.lastIndex = 0;
      if (regex.test(lines[i])) results.push({ file: entry.rel, line: i + 1, text: lines[i].trim().slice(0, 240) });
    }
    if (results.length >= cap) break;
  }
  return { symbol: term, results, truncated: results.length >= cap };
}

export function computeImpact(root, { file = '', symbol = '', depth = 2 } = {}) {
  const index = buildCodeIndex(root);
  const maxDepth = Math.max(0, Math.min(5, Number(depth) || 2));
  const seed = new Set();
  const reasons = new Map();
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
    if (!defined.length) {
      const refs = findReferences(root, symbol, { limit: 200 }).results;
      for (const ref of refs) {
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
    seeds: [...seed].map((file) => ({ file, reason: reasons.get(file) || 'changed' })),
    affected,
    references: symbol ? findReferences(root, symbol, { limit: 80 }).results : [],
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
    const lines = entry.text.split(/\r?\n/);
    let best = null;
    for (let i = 0; i < lines.length; i += 1) {
      const lower = lines[i].toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (lower.includes(token)) score += 3;
        if (lowerPath.includes(token)) score += 2;
        if (symbols.some((name) => name.includes(token))) score += 2;
      }
      if (score > 0 && (!best || score > best.score)) best = { score, line: i + 1, text: lines[i].trim().slice(0, 240) };
    }
    if (best) matches.push({ file: entry.rel, line: best.line, text: best.text, score: best.score });
  }
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return { query, tokens, results: matches.slice(0, cap), truncated: matches.length > cap };
}

export function indexSummary(root) {
  const index = buildCodeIndex(root);
  return {
    root: index.root,
    files: index.files.size,
    bytes: index.totalBytes,
    symbols: [...index.files.values()].reduce((sum, item) => sum + item.symbols.length, 0),
    builtAt: index.builtAt,
  };
}

export { safeRelative };
