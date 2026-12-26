import fs from 'node:fs/promises';
import { writeFileAtomic } from '../file-store.js';

const queues = new Map();
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

function storeError(message, status = 500, code = 'STORE_ERROR', details) {
  return Object.assign(new Error(message), { status, code, details });
}

function serializeFileMutation(file, task) {
  const prev = queues.get(file) || Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => {});
  queues.set(file, settled);
  return next.finally(() => {
    if (queues.get(file) === settled) queues.delete(file);
  });
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unified versioned JSON persistence:
 * - serialised writes per file (in-process)
 * - atomic temp+rename writes
 * - schema version + migration chain with pre-migration backup (.bak-vN)
 * - validation/normalisation hook
 * - corrupt-file quarantine with fallback to defaults
 */
export function createJsonStore(spec) {
  const {
    file,
    version,
    defaults,
    migrations = {},
    validate = (value) => value,
    maxBytes = DEFAULT_MAX_BYTES,
    mode,
    quarantine = true,
  } = spec;
  if (!file || typeof file !== 'string') throw storeError('JsonStore 需要 file 路径', 500, 'STORE_CONFIG');
  const versioned = version !== undefined;
  if (versioned && (!Number.isInteger(version) || version < 1)) {
    throw storeError('JsonStore version 必须是正整数', 500, 'STORE_CONFIG');
  }
  const makeDefaults = () => (typeof defaults === 'function' ? defaults() : structuredClone(defaults ?? {}));

  function normalise(data, sourceVersion = version) {
    if (!versioned) return validate(data);
    let current = data;
    const from = Number.isInteger(sourceVersion) && sourceVersion > 0 ? sourceVersion : 1;
    if (from > version) {
      throw storeError(`数据版本 ${from} 高于当前支持的 ${version}`, 409, 'STORE_VERSION_AHEAD', { version: from, supported: version });
    }
    if (from < version) {
      for (let v = from; v < version; v += 1) {
        const migrate = migrations[v];
        if (typeof migrate !== 'function') {
          throw storeError(`缺少从版本 ${v} 到 ${v + 1} 的数据迁移`, 500, 'STORE_MIGRATION_MISSING', { from: v, to: v + 1 });
        }
        current = migrate(current);
      }
    }
    const checked = validate(current);
    if (checked && typeof checked === 'object' && !Array.isArray(checked)) return { ...checked, version };
    return checked;
  }

  async function writeUnlocked(data) {
    const stamped = versioned
      ? (data && typeof data === 'object' && !Array.isArray(data) ? { ...data, version } : { value: data, version })
      : data;
    const checked = validate(stamped);
    // Some validate hooks return a fresh object without the envelope version;
    // re-stamp it so versioned stores never write a version-less file.
    const persisted = versioned && checked && typeof checked === 'object' && !Array.isArray(checked)
      ? { ...checked, version }
      : checked;
    const text = JSON.stringify(persisted, null, 2);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw storeError(`数据大小超过上限 ${maxBytes} 字节`, 413, 'STORE_TOO_LARGE', { maxBytes });
    }
    await writeFileAtomic(file, `${text}\n`, mode === undefined ? {} : { mode });
    return persisted;
  }

  async function readUnlocked() {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return versioned
          ? normalise({ ...makeDefaults(), version }, version)
          : normalise(makeDefaults());
      }
      throw err;
    }
    if (Buffer.byteLength(raw, 'utf8') > maxBytes * 2) {
      throw storeError(`文件大小异常，拒绝读取：${file}`, 413, 'STORE_TOO_LARGE');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (!quarantine) throw storeError(`JSON 解析失败：${err.message}`, 500, 'STORE_CORRUPT');
      const quarantineFile = `${file}.corrupt-${Date.now()}`;
      try {
        await fs.rename(file, quarantineFile);
      } catch {
        // Another process may have already moved it; still fall back safely.
      }
      return normalise(makeDefaults(), version);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return readWithRepairFallback(parsed);
    }
    if (!versioned) return normalise(parsed);
    const sourceVersion = Number.isInteger(parsed.version) ? parsed.version : 1;
    if (sourceVersion < version && (await pathExists(file))) {
      const backup = `${file}.bak-v${sourceVersion}`;
      try {
        if (!(await pathExists(backup))) await fs.copyFile(file, backup);
      } catch {
        // Backup is best-effort; writeFileAtomic protects the target itself.
      }
    }
    const migrated = normalise(parsed, sourceVersion);
    if (sourceVersion < version) await writeUnlocked(migrated);
    return migrated;
  }

  async function readWithRepairFallback(parsed) {
    if (!quarantine) throw storeError('数据格式不是对象', 500, 'STORE_CORRUPT');
    const quarantineFile = `${file}.corrupt-${Date.now()}`;
    try {
      await fs.rename(file, quarantineFile);
    } catch {
      // best-effort quarantine
    }
    return normalise(makeDefaults(), version);
  }

  return {
    file,
    version,
    read() {
      return serializeFileMutation(file, readUnlocked);
    },
    write(data) {
      return serializeFileMutation(file, () => writeUnlocked(data));
    },
    async update(mutator) {
      return serializeFileMutation(file, async () => {
        const current = await readUnlocked();
        const next = await mutator(current);
        const payload = next === undefined ? current : next;
        return writeUnlocked(payload);
      });
    },
    async reset() {
      return serializeFileMutation(file, () => writeUnlocked(makeDefaults()));
    },
  };
}
