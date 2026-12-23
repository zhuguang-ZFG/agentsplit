import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './file-store.js';

function error(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

async function readOptional(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw error(409, 'Stash 引用文件异常，已停止操作', 'STASH_STORAGE_INVALID');
    return await fs.readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function records(buffer) {
  const result = [];
  let offset = 0;
  while (buffer && offset < buffer.length) {
    const end = buffer.indexOf(10, offset);
    if (end < 0) throw error(409, 'Stash 日志不完整，已停止操作', 'STASH_STORAGE_INVALID');
    result.push(buffer.subarray(offset, end + 1));
    offset = end + 1;
  }
  return result;
}

/**
 * Hold the same mandatory ref lock used by Git's files backend. Revalidate
 * the selected reflog record under that lock and keep it until apply/delete
 * completes. Never run `stash pop/drop <index>` after releasing the lock.
 */
export async function removeStashEntry(gitRoot, index, expectedHash, { command, env, run, apply } = {}) {
  let format;
  try {
    format = (await run(command, ['rev-parse', '--show-ref-format'], { env, cwd: gitRoot, timeout: 10000 })).stdout.trim();
  } catch {
    format = '';
  }
  // Older rev-parse versions echo unknown flags instead of failing.
  if (!format || format === '--show-ref-format') {
    try {
      format = (await run(command, ['config', '--get', 'extensions.refStorage'], { env, cwd: gitRoot, timeout: 10000 })).stdout.trim() || 'files';
    } catch (err) {
      if (err.code !== 1) throw err;
      format = 'files';
    }
  }
  if (format !== 'files') {
    throw error(409, '当前 Git 引用存储不支持安全删除 Stash；请使用应用操作保留原条目', 'STASH_STORAGE_UNSUPPORTED');
  }
  const common = await run(command, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { env, cwd: gitRoot, timeout: 10000 });
  const commonDir = path.resolve(gitRoot, common.stdout.trim());
  const ref = path.join(commonDir, 'refs', 'stash');
  const log = path.join(commonDir, 'logs', 'refs', 'stash');
  const packed = path.join(commonDir, 'packed-refs');
  const heldLocks = [];
  const acquire = async (file) => {
    const lockPath = file + '.lock';
    let handle;
    try {
      handle = await fs.open(lockPath, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') throw error(409, 'Git 正在修改 Stash，请稍后重试', 'STASH_BUSY');
      throw err;
    }
    heldLocks.push({ path: lockPath, handle });
  };
  try {
    await fs.mkdir(path.dirname(ref), { recursive: true });
    await acquire(ref);
    const originalLog = await readOptional(log);
    const entries = records(originalLog);
    const hashLength = expectedHash.length;
    const hashOf = (entry) => entry.subarray(hashLength + 1, hashLength * 2 + 1).toString('ascii');
    if (entries.some((entry) => !new RegExp(`^[a-f0-9]{${hashLength}} [a-f0-9]{${hashLength}} `).test(entry.toString('ascii', 0, hashLength * 2 + 2)))) {
      throw error(409, 'Stash 日志格式异常，已停止操作', 'STASH_STORAGE_INVALID');
    }
    const selected = entries.length - 1 - index;
    if (selected < 0 || !entries[selected] || hashOf(entries[selected]) !== expectedHash) {
      throw error(409, 'Stash 列表已更新，请刷新后重新选择', 'STASH_CHANGED');
    }
    // packed-refs has its own global lock. Acquire it before changing anything
    // when deleting the final entry so an older packed tip cannot reappear.
    if (entries.length === 1) await acquire(packed);
    await acquire(log);
    const originalRef = await readOptional(ref);
    const originalPacked = entries.length === 1 ? await readOptional(packed) : null;
    const tip = await run(command, ['rev-parse', '--verify', 'refs/stash'], { env, cwd: gitRoot, timeout: 10000 });
    if (tip.stdout.trim() !== hashOf(entries.at(-1)) || (originalRef && originalRef.toString('ascii').trim() !== tip.stdout.trim())) {
      throw error(409, 'Stash 引用与日志不一致，已停止操作', 'STASH_STORAGE_INVALID');
    }
    // Apply by immutable object ID, while the reflog and reference stay locked.
    // A conflicting apply throws before any stash entry is removed.
    const output = apply ? await apply(expectedHash) : '';
    const kept = entries.filter((_entry, position) => position !== selected);
    const rewritten = [];
    let previous = '0'.repeat(hashLength);
    for (const entry of kept) {
      rewritten.push(Buffer.from(previous + ' ', 'ascii'), entry.subarray(hashLength + 1));
      previous = hashOf(entry);
    }
    let packedChanged = false;
    let logChanged = false;
    let refChanged = false;
    const restore = async (file, content) => content === null ? fs.rm(file, { force: true }) : writeFileAtomic(file, content);
    try {
      if (!kept.length && originalPacked) {
        const lines = records(originalPacked);
        let skipPeeled = false;
        const retained = lines.filter((line) => {
          if (skipPeeled && line[0] === 94) { skipPeeled = false; return false; }
          skipPeeled = new RegExp(`^[a-f0-9]{${hashLength}} refs/stash$`).test(line.toString('ascii').trimEnd());
          return !skipPeeled;
        });
        if (retained.length !== lines.length) {
          packedChanged = true;
          await writeFileAtomic(packed, Buffer.concat(retained));
        }
      }
      logChanged = true;
      if (kept.length) await writeFileAtomic(log, Buffer.concat(rewritten));
      else await fs.rm(log, { force: true });
      refChanged = true;
      if (kept.length) await writeFileAtomic(ref, previous + '\n');
      else await fs.rm(ref, { force: true });
    } catch (err) {
      // All Git locks are still held during rollback, including packed-refs.
      const failures = [];
      for (const [changed, file, content] of [[refChanged, ref, originalRef], [logChanged, log, originalLog], [packedChanged, packed, originalPacked]]) {
        if (changed) { try { await restore(file, content); } catch (rollbackError) { failures.push(rollbackError); } }
      }
      if (failures.length) throw new AggregateError([err, ...failures], 'Stash 写入失败且回滚未完成，请检查 Git 引用文件');
      throw err;
    }
    return output;
  } finally {
    const cleanupErrors = [];
    for (const lock of heldLocks.reverse()) {
      try { await lock.handle.close(); } catch (err) { cleanupErrors.push(err); }
      try { await fs.rm(lock.path, { force: true }); } catch (err) { cleanupErrors.push(err); }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, '无法释放 Git Stash 锁，请检查引用文件权限');
  }
}
