import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_ASYNC_DELAYS = [25, 50, 100, 200, 400];
const DEFAULT_SYNC_DELAYS = [10, 25, 50, 100];
const writeQueues = new Map();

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

/** Serialize read-modify-write mutations for one file path. */
export function serializeFileMutation(filePath, task) {
  const key = queueKey(filePath);
  const previous = writeQueues.get(key) || Promise.resolve();
  const next = previous.then(task, task);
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const options = mode !== undefined ? { encoding, mode } : encoding;
    fs.writeFileSync(tmp, content, options);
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
export async function writeFileAtomic(filePath, content, { encoding = 'utf8' } = {}) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, content, encoding);
    await renameWithRetry(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
