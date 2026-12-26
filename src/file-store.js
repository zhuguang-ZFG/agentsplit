import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_ASYNC_DELAYS = [25, 50, 100, 200, 400];
const DEFAULT_SYNC_DELAYS = [10, 25, 50, 100];
const writeQueues = new Map();
const heldLocks = new AsyncLocalStorage();

export function sleepSync(ms) {
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // last-resort fallback when Atomics.wait is unavailable
    }
  }
}

function queueKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function existingFileModeSync(filePath) {
  if (process.platform === 'win32') return undefined;
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink() ? stat.mode & 0o777 : undefined;
  } catch {
    return undefined;
  }
}

async function existingFileMode(filePath) {
  if (process.platform === 'win32') return undefined;
  try {
    const stat = await fsp.lstat(filePath);
    return stat.isFile() && !stat.isSymbolicLink() ? stat.mode & 0o777 : undefined;
  } catch {
    return undefined;
  }
}

/** Serialize read-modify-write mutations for one file path. */
export function serializeFileMutation(filePath, task) {
  const key = queueKey(filePath);
  // Re-entrant acquisition for the same path inside an already-held lock
  // (for example session-index wrapping a JSON store update on the same file).
  if (heldLocks.getStore()?.has(key)) return Promise.resolve().then(task);
  const previous = writeQueues.get(key) || Promise.resolve();
  const run = () => {
    const keys = new Set(heldLocks.getStore() || []);
    keys.add(key);
    return heldLocks.run(keys, task);
  };
  const next = previous.then(run, run);
  const settled = next.then(
    () => {
      if (writeQueues.get(key) === settled) writeQueues.delete(key);
    },
    () => {
      if (writeQueues.get(key) === settled) writeQueues.delete(key);
    },
  );
  writeQueues.set(key, settled);
  return next;
}

export async function renameWithRetry(from, to, { delays = DEFAULT_ASYNC_DELAYS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

export function renameSyncWithRetry(from, to, { delays = DEFAULT_SYNC_DELAYS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= delays.length) throw err;
      sleepSync(delays[attempt]);
    }
  }
}

/** Synchronously write a file through a unique temp file and a retrying atomic rename. */
export function writeFileAtomicSync(filePath, content, { encoding = 'utf8', mode } = {}) {
  const previousMode = mode === undefined ? existingFileModeSync(filePath) : undefined;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const options = { encoding, flag: 'wx', ...(mode !== undefined ? { mode } : {}) };
    fs.writeFileSync(tmp, content, options);
    if (previousMode !== undefined) fs.chmodSync(tmp, previousMode);
    renameSyncWithRetry(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

/** Write a file through a unique temp file and a retrying atomic rename. */
export async function writeFileAtomic(filePath, content, { encoding = 'utf8', mode } = {}) {
  const previousMode = mode === undefined ? await existingFileMode(filePath) : undefined;
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, content, { encoding, flag: 'wx', ...(mode !== undefined ? { mode } : {}) });
    if (previousMode !== undefined) await fsp.chmod(tmp, previousMode);
    await renameWithRetry(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
