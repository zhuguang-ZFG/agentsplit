import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commandFailure } from './git-changes.js';
import { listWorktrees } from './worktrees.js';

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DISPLAY_LIMIT = 200;

function failure(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function selectTree(listing, directory) {
  const tree = listing.worktrees.find((entry) => path.relative(entry.path, directory) === '');
  if (!tree?.exists || tree.bare || tree.prunable || !tree.branch || !OID.test(tree.head) || /^0+$/.test(tree.head)) {
    throw failure('请选择同一仓库中已有提交、已检出分支的两个工作区。请刷新工作区列表。', 409);
  }
  return tree;
}

function filesFromStatus(text) {
  const files = text.split('\0').filter(Boolean);
  return { count: files.length, files: files.slice(0, DISPLAY_LIMIT).map((row) => ({ status: row.slice(0, 2).trim(), path: row.slice(3) })) };
}

// Run merge-ort against the original objects but write its temporary trees and
// conflict blobs only into a disposable repository, without local merge drivers.
async function simulate(git, env, destination, source) {
  const objects = (await git(destination.path, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trimEnd();
  if (!path.isAbsolute(objects)) throw failure('无法定位 Git 对象目录，预检已停止。');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentsplit-merge-'));
  try {
    const isolated = {
      ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'),
      GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    };
    delete isolated.GIT_CONFIG_PARAMETERS;
    const format = source.head.length === 64 ? 'sha256' : 'sha1';
    await git(dir, ['init', '--quiet', '--bare', '--template=', `--object-format=${format}`], isolated);
    isolated.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects);
    let output;
    let conflict = false;
    try {
      output = await git(dir, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', destination.head, source.head], isolated);
    } catch (error) {
      if (error.code !== 1 || error.killed) {
        throw failure(`Git 无法预演合并，请检查 merge-tree --write-tree 支持和仓库完整性：${commandFailure(error)}`);
      }
      conflict = true;
      output = error.stdout || '';
    }
    const [tree, ...names] = output.split('\0');
    if (!OID.test(tree)) throw failure('Git 未返回有效合并结果，无法判断冲突。');
    const paths = names.filter(Boolean);
    return { kind: conflict ? 'conflict' : 'clean', conflicts: paths.slice(0, DISPLAY_LIMIT), conflictCount: paths.length };
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function mergePreflight(target, sourcePath, destinationPath, { env, run }) {
  if (![target, sourcePath, destinationPath].every((value) => value && path.isAbsolute(value) && !value.includes('\0'))) {
    throw failure('工程、来源和目标都需要绝对路径。');
  }
  const options = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete options[key];
  }
  const git = async (cwd, args, childEnv = options) => {
    const { stdout } = await run(env.AGENTSPLIT_GIT || 'git', args, { cwd, env: childEnv, timeout: 12000 });
    return stdout;
  };
  const list = () => listWorktrees(target, { env: options, run });
  const listing = await list();
  const source = selectTree(listing, sourcePath);
  const destination = selectTree(listing, destinationPath);
  if (source === destination) throw failure('来源与目标不能是同一个工作区。');
  const cwd = destination.path;
  const range = `${destination.head}...${source.head}`;
  let bases;
  try {
    bases = (await git(cwd, ['merge-base', '--all', destination.head, source.head])).trim().split(/\r?\n/);
  } catch (error) {
    if (error.code === 1) throw failure('两个分支没有可见的共同祖先，请检查分支来源或浅克隆历史。', 409);
    throw error;
  }
  if (!bases.every((base) => OID.test(base))) throw failure('无法确定共同祖先。');
  const status = async (tree) => filesFromStatus(await git(tree.path, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--no-renames', '-z', '-uall']));
  const [counts, changes, sourceDirty, destinationDirty] = await Promise.all([
    git(cwd, ['rev-list', '--left-right', '--count', range]),
    git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', bases[0], source.head, '--']),
    status(source), status(destination),
  ]);
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
  if (![ahead, behind].every(Number.isSafeInteger)) throw failure('无法确定分支提交差异。');
  const fields = changes.split('\0');
  const files = [];
  for (let i = 0; i + 1 < fields.length && files.length < DISPLAY_LIMIT; i += 2) {
    files.push({ status: fields[i], path: fields[i + 1] });
  }
  const result = ahead && behind ? await simulate(git, options, destination, source)
    : { kind: ahead ? 'fast-forward' : 'up-to-date', conflicts: [], conflictCount: 0 };
  const latest = await list();
  for (const tree of [source, destination]) {
    const current = selectTree(latest, tree.path);
    if (current.head !== tree.head || current.branch !== tree.branch) throw failure('预检时分支发生变化，请刷新后重试。', 409);
  }
  return {
    ...result, ahead, behind, bases, changes: { files, count: Math.floor(fields.length / 2) },
    source: { ...source, dirty: sourceDirty }, destination: { ...destination, dirty: destinationDirty },
  };
}
