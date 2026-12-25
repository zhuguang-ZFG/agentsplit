import path from 'node:path';
import { runCommandCapture } from './command-launch.js';
import { listWorktrees } from './worktrees.js';
import { mergePreflight } from './merge-preflight.js';

const MAX_WORKTREES = 12;
const MAX_FILES = 400;
const DIFF_OPTIONS = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];

function defaultRun(command, args, { env, cwd, timeout }) {
  return runCommandCapture(command, args, { env, cwd, timeoutMs: timeout, maxBuffer: 2 * 1024 * 1024 });
}

function inside(parent, child) {
  if (!child) return false;
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Compare the original line numbers in the common ancestor. Coordinates in
// two independently edited files are not comparable after an insertion.
function rangesByFile(diff) {
  const ranges = new Map();
  let file = '';
  let inHeader = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = '';
      inHeader = true;
    } else if (inHeader && line.startsWith('--- a/')) {
      file = line.slice(6).replace(/\t$/, '');
    } else if (line.startsWith('@@ ')) {
      inHeader = false;
      const match = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
      if (!match || !file) continue;
      const start = Number(match[1]);
      const count = Number(match[2] ?? 1);
      const list = ranges.get(file) || [];
      // Half-steps represent insertion gaps, including the gap before line 1.
      list.push(count ? [start, start + count - 1] : [start + 0.5, start + 0.5]);
      ranges.set(file, list);
    }
  }
  return ranges;
}

function intersections(a = [], b = []) {
  const result = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length && result.length < 20) {
    const start = Math.max(a[i][0], b[j][0]);
    const end = Math.min(a[i][1], b[j][1]);
    if (start <= end) result.push({ start: Math.floor(start), end: Math.floor(end), insertion: !Number.isInteger(start) });
    if (a[i][1] <= b[j][1]) i++;
    else j++;
  }
  return result;
}

async function inspect(target, active, manager, env, run) {
  const panes = manager.listPanes().filter((p) => p.running && p.agent && !p.remote && p.cwd);
  const result = { root: null, risks: [], worktrees: [], checked: false, warnings: [], activeAgents: 0 };
  if (active && panes.length < 2) return result;
  const options = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' };
  const listing = await listWorktrees(target, { env: options, run });
  if (!listing.isGit) return result;
  result.root = listing.gitRoot;
  const warn = (message) => { if (!result.warnings.includes(message)) result.warnings.push(message); };
  const candidates = listing.worktrees.filter((tree) => !tree.bare && tree.exists);
  const owners = new Map();
  for (const pane of panes) {
    const tree = candidates.filter((t) => inside(t.path, pane.cwd)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!tree) continue;
    if (!owners.has(tree)) owners.set(tree, []);
    owners.get(tree).push(pane.id);
    result.activeAgents++;
  }
  if (active && owners.size < 2) return result;
  const trees = active ? [...owners.keys()] : candidates;
  if (trees.length > MAX_WORKTREES) warn(`仅检查前 ${MAX_WORKTREES} 个工作区`);
  const git = async (cwd, ...args) => {
    const response = await run(env.AGENTSPLIT_GIT || 'git', ['-c', 'core.quotePath=false', ...args], { cwd, env: options, timeout: 7000 });
    return response.stdout;
  };
  const cache = new Map();
  async function cached(key, fn) {
    if (!cache.has(key)) cache.set(key, fn());
    return cache.get(key);
  }
  for (const tree of trees.slice(0, MAX_WORKTREES)) {
    try {
      const status = await git(tree.path, 'status', '--porcelain=v1', '--no-renames', '-z', '-uall');
      const dirty = status.split('\0').filter(Boolean).map((s) => ({ path: s.slice(3), status: s.slice(0, 2).trim() }));
      if (dirty.length > MAX_FILES) warn(`每个工作区最多检查 ${MAX_FILES} 个本地变更`);
      result.worktrees.push({ path: tree.path, head: tree.head, branch: tree.branch || tree.headShort || '未提交',
        panes: owners.get(tree) || [], dirty: dirty.slice(0, MAX_FILES), committed: new Map() });
    } catch {
      warn(`无法读取工作区：${tree.path}`);
    }
  }

  async function files(tree, base) {
    if (tree.head === base) return new Map(tree.dirty.map((f) => [f.path, f.status]));
    const committed = await cached(`${base}:${tree.head}`, async () => {
      const fields = (await git(tree.path, ...DIFF_OPTIONS, '--name-status', '-z', base, tree.head, '--')).split('\0');
      const changes = new Map();
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (changes.size === MAX_FILES) { warn('分支变更过多，结果不完整'); break; }
        changes.set(fields[i + 1], fields[i]);
      }
      return changes;
    });
    for (const [name, status] of committed) tree.committed.set(name, status);
    const combined = new Map(committed);
    for (const f of tree.dirty) combined.set(f.path, f.status);
    return combined;
  }
  const ranges = (tree, base) => cached(`${tree.path}\0${base}`, async () => {
    try {
      return rangesByFile(await git(tree.path, ...DIFF_OPTIONS, '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', base, '--'));
    } catch {
      warn('部分差异过大或不可读取，已退回文件级对比');
      return new Map();
    }
  });
  const { worktrees, risks } = result;
  for (let i = 0; i < worktrees.length && risks.length < MAX_FILES; i++) {
    const left = worktrees[i];
    for (const right of worktrees.slice(i + 1)) {
      if (risks.length >= MAX_FILES) break;
      try {
        const base = left.head === right.head ? left.head : await cached([left.head, right.head].sort().join(' '), async () =>
          (await git(left.path, 'merge-base', left.head, right.head)).trim());
        const [a, b] = await Promise.all([files(left, base), files(right, base)]);
        const common = [...a.keys()].filter((file) => b.has(file));
        if (!common.length) continue;
        const [ar, br] = await Promise.all([ranges(left, base), ranges(right, base)]);
        for (const file of common) {
          const overlap = intersections(ar.get(file), br.get(file));
          risks.push({ path: file, kind: overlap.length ? 'line-overlap' : 'same-file', ranges: overlap,
            worktrees: [left.path, right.path], branches: [left.branch, right.branch], statuses: [a.get(file), b.get(file)] });
          if (risks.length >= MAX_FILES) { warn(`仅列出前 ${MAX_FILES} 项重叠`); break; }
        }
      } catch {
        warn(`无法对比 ${left.branch} 与 ${right.branch}，请检查共同基线与分支状态`);
      }
    }
  }
  for (const tree of worktrees) tree.committed = [...tree.committed].map(([file, status]) => ({ path: file, status }));
  result.checked = true;
  return result;
}

export async function handleWorktreeRisks({ pathname, method, url, res, env = process.env, defaultCwd, run = defaultRun, sendJson, manager }) {
  const preflight = pathname === '/api/worktree-risks/preflight';
  if (!preflight && pathname !== '/api/worktree-risks') return false;
  if (method !== 'GET') {
    sendJson(res, 405, { error: '不支持的请求方法' });
    return true;
  }
  try {
    const target = url.searchParams.get('path') || defaultCwd;
    const data = preflight
      ? await mergePreflight(target, url.searchParams.get('source'), url.searchParams.get('destination'), { env, run })
      : await inspect(target, url.searchParams.get('active') === '1', manager, env, run);
    sendJson(res, 200, data);
  } catch (error) {
    sendJson(res, Number(error?.status) || 400, { error: error.message });
  }
  return true;
}
