import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildCodeIndex } from './code-index.js';

const TEST_RE = /(^|\/)(?:tests?|__tests__|spec)\//i;
const TEST_FILE_RE = /(?:\.test|\.spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py|rb|rs)$/i;

export function isTestFile(file) {
  const rel = String(file || '').replace(/\\/g, '/');
  return TEST_RE.test(rel) || TEST_FILE_RE.test(rel);
}

function normalizeRel(value) {
  const text = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.split('/').includes('..')) return '';
  return path.posix.normalize(text);
}

function baseTokens(file) {
  const rel = String(file || '').replace(/\\/g, '/');
  const withoutExt = rel.replace(/\.[A-Za-z0-9]+$/, '');
  const base = path.posix.basename(rel).replace(/(?:\.test|\.spec)?\.[A-Za-z0-9]+$/i, '');
  return new Set([
    base.toLowerCase(),
    ...withoutExt.toLowerCase().split(/[\/._-]+/).filter((token) => token.length >= 3 && !['src', 'lib', 'index', 'test', 'tests', 'spec', 'main', 'app'].includes(token)),
  ]);
}

function gitNames(root, args) {
  return execFileSync('git', ['-C', root, ...args, '-z'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** Detect changed files from git status when the caller does not supply a list. */
export function detectChangedFiles(root) {
  try {
    const outputs = [];
    try {
      outputs.push(gitNames(root, ['diff', '--name-only', 'HEAD']));
    } catch {
      // Unborn HEAD (fresh repository): staged and unstaged changes are separate.
      outputs.push(gitNames(root, ['diff', '--name-only']));
      outputs.push(gitNames(root, ['diff', '--cached', '--name-only']));
    }
    outputs.push(gitNames(root, ['ls-files', '--others', '--exclude-standard']));
    return [...new Set(outputs.join('\0').split('\0').map(normalizeRel).filter(Boolean))].slice(0, 500);
  } catch {
    return [];
  }
}

export function findRelatedTests(rootInput, inputFiles = [], { maxTests = 25 } = {}) {
  const index = buildCodeIndex(rootInput);
  const changed = (Array.isArray(inputFiles) && inputFiles.length ? inputFiles : detectChangedFiles(index.root))
    .map(normalizeRel).filter(Boolean);
  if (!changed.length) return { root: index.root, changedFiles: [], tests: [], reason: 'no-changed-files' };
  const changedSet = new Set(changed);
  const directDependents = new Set();
  for (const file of changed) {
    for (const dependent of index.reverse.get(file) || []) {
      if (!changedSet.has(dependent)) directDependents.add(dependent);
    }
  }
  const tokens = new Set(changed.flatMap((file) => [...baseTokens(file)]));
  const candidates = [];
  for (const entry of index.files.values()) {
    if (!isTestFile(entry.rel)) continue;
    let score = 0;
    let reason = '';
    if (changedSet.has(entry.rel)) {
      score = 100;
      reason = 'test file changed';
    } else {
      const importedChanged = entry.imports.resolved.filter((dep) => changedSet.has(dep));
      const importedDependent = entry.imports.resolved.filter((dep) => directDependents.has(dep));
      const overlap = [...baseTokens(entry.rel)].filter((token) => tokens.has(token));
      if (importedChanged.length) {
        score = 90;
        reason = `imports changed file ${importedChanged.join(', ')}`;
      } else if (importedDependent.length) {
        score = 60;
        reason = `imports direct dependent ${importedDependent.join(', ')}`;
      } else if (overlap.length) {
        score = 20 + overlap.length * 10;
        reason = `name matches ${overlap.join(', ')}`;
      }
    }
    if (score > 0) candidates.push({ file: entry.rel, score, reason });
  }
  candidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const cap = Math.max(1, Math.min(100, Number(maxTests) || 25));
  const allTests = [...index.files.values()].filter((entry) => isTestFile(entry.rel)).map((entry) => entry.rel);
  return {
    root: index.root,
    changedFiles: changed,
    tests: candidates.slice(0, cap),
    truncated: candidates.length > cap,
    testFileCount: allTests.length,
  };
}

const FILE_EXT = '(?:js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|cs|c|cc|cpp|h|hpp|rb|php|swift|vue|svelte)';
const STACK_PATTERNS = [
  new RegExp(`(?:^|[\\s(])(file://[^\\s()]+?\\.${FILE_EXT}):(\\d+)(?::(\\d+))?`, 'i'),
  new RegExp(`(?:^|[\\s(])([A-Za-z]:[\\\\/][^()\\n]+?\\.${FILE_EXT}|\\/[^()\\n]+?\\.${FILE_EXT}):(\\d+)(?::(\\d+))?`, 'i'),
  new RegExp(`(?:^|[\\s(])([^\\s():]+\\.${FILE_EXT}):(\\d+)(?::(\\d+))?`, 'i'),
  new RegExp(`File\\s+"([^"]+\\.${FILE_EXT})",\\s+line\\s+(\\d+)`, 'i'),
];

function normalizeFramePath(rawFile) {
  let file = String(rawFile || '');
  if (/^file:\/\//i.test(file)) {
    file = file.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:/.test(file)) file = file.slice(1);
    try { file = decodeURIComponent(file); } catch { /* keep raw */ }
  }
  return file.replace(/\\/g, '/');
}

export function parseFailureLocations(output, { root = '' } = {}) {
  const locations = [];
  const seen = new Set();
  const lines = String(output || '').split(/\r?\n/).slice(-2000);
  for (const line of lines) {
    let match = null;
    for (const pattern of STACK_PATTERNS) {
      match = pattern.exec(line);
      if (match) break;
    }
    if (!match) continue;
    const rawFile = normalizeFramePath(match[1]);
    const lineNo = Number(match[2]);
    const column = match[3] ? Number(match[3]) : null;
    if (!Number.isInteger(lineNo) || lineNo <= 0 || !Number.isFinite(lineNo)) continue;
    let file;
    if (/^(?:[A-Za-z]:[\\/]|\/)/.test(rawFile)) {
      if (!root) {
        file = rawFile;
      } else {
        const rel = path.relative(root, rawFile).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        file = rel.startsWith('./') ? rel.slice(2) : rel;
      }
    } else {
      file = normalizeRel(rawFile);
      if (!file) continue;
    }
    const key = `${file}:${lineNo}:${column || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ file, line: lineNo, column, raw: line.trim().slice(0, 300) });
  }
  const failedTests = [];
  for (const line of lines) {
    const match = /^(?:FAILED|FAIL)\s+([^\s]+::[^\s]+|[^\s]+\.(?:test|spec)\.[A-Za-z0-9]+)/.exec(line.trim());
    if (match && !failedTests.includes(match[1])) failedTests.push(match[1]);
  }
  return { locations: locations.slice(0, 60), failedTests: failedTests.slice(0, 40) };
}

export function diagnoseFailure({ root, output, changedFiles = [], maxAttempts = 3 }) {
  const index = buildCodeIndex(root);
  const parsed = parseFailureLocations(String(output || ''), { root: index.root });
  const files = [...new Set([...(parsed.locations.map((item) => item.file).filter((file) => index.files.has(file))), ...(changedFiles || []).map(normalizeRel).filter(Boolean)])];
  const related = findRelatedTests(index.root, files.length ? files : undefined);
  const focusFiles = [...new Set([...files, ...related.tests.map((item) => item.file)])].slice(0, 30);
  const steps = [
    parsed.locations.length ? `Fix first failing location: ${parsed.locations[0].file}:${parsed.locations[0].line}` : 'Inspect the first failing command output and reproduce locally.',
    ...(parsed.failedTests.length ? [`Cover failing tests: ${parsed.failedTests.slice(0, 8).join(', ')}`] : []),
    ...(related.tests.length ? [`Run related tests first: ${related.tests.slice(0, 8).map((item) => item.file).join(', ')}`] : []),
    'Apply the smallest targeted change, rerun verification, and stop when green or attempts are exhausted.',
  ];
  return {
    root: index.root,
    locations: parsed.locations,
    failedTests: parsed.failedTests,
    focusFiles,
    relatedTests: related.tests,
    repairPlan: { maxAttempts: Math.max(1, Math.min(5, Number(maxAttempts) || 3)), steps, focusFiles },
  };
}

export function summarizeForPrompt(diagnostics, maxChars = 1200) {
  const text = (diagnostics?.locations || []).slice(0, 6).map((item) => `${item.file}:${item.line}${item.column ? `:${item.column}` : ''}`).join(', ');
  const tests = (diagnostics?.relatedTests || []).slice(0, 6).map((item) => item.file).join(', ');
  return `失败位置：${text || '未解析到行号'}；相关测试：${tests || '未定位'}；修复计划：${(diagnostics?.repairPlan?.steps || []).slice(0, 4).join(' ')}`.slice(0, maxChars);
}
