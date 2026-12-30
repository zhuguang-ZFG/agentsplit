import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export class JsonStoreError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, status = 500, code = 'STORE_ERROR', details?: unknown) {
    super(message);
    this.name = 'JsonStoreError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface JsonStoreSpec<T> {
  file: string;
  version?: number;
  defaults: () => T;
  migrations?: Record<number, (data: unknown) => unknown>;
  validate?: (data: unknown) => T;
  quarantine?: boolean;
  maxBytes?: number;
  mode?: number;
}

export interface JsonStore<T> {
  readonly file: string;
  readonly version?: number;
  read(): Promise<T>;
  write(data: T): Promise<T>;
  update(mutator: (current: T) => T | Promise<T>): Promise<T>;
  reset(): Promise<T>;
}

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => {
      if (queues.get(key) === settled) queues.delete(key);
    },
    () => {
      if (queues.get(key) === settled) queues.delete(key);
    },
  );
  queues.set(key, settled);
  return next;
}

function stampVersion(value: unknown, version: number | undefined): unknown {
  if (version === undefined || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...(value as Record<string, unknown>), version };
}

async function quarantineFile(file: string): Promise<void> {
  const target = `${file}.corrupt-${Date.now()}`;
  try {
    await fs.rename(file, target);
  } catch {
    // Best effort: another process may have moved the file already.
  }
}

export function createJsonStore<T>(spec: JsonStoreSpec<T>): JsonStore<T> {
  const file = path.resolve(spec.file);
  const version = spec.version;
  const versioned = version !== undefined;
  const validate = spec.validate ?? ((value: unknown) => value as T);
  const quarantine = spec.quarantine !== false;
  const maxBytes = spec.maxBytes ?? DEFAULT_MAX_BYTES;
  const defaults = (): T => structuredClone(spec.defaults());

  const normalise = (raw: unknown, sourceVersion = version ?? 1): T => {
    let current = raw;
    if (versioned) {
      if (!Number.isInteger(sourceVersion) || sourceVersion < 1) {
        throw new JsonStoreError('数据版本无效', 409, 'STORE_VERSION');
      }
      if (sourceVersion > version) {
        throw new JsonStoreError(`数据版本 ${sourceVersion} 高于当前支持的 ${version}`, 409, 'STORE_VERSION_AHEAD', {
          version: sourceVersion,
          supported: version,
        });
      }
      for (let from = sourceVersion; from < version; from += 1) {
        const migrate = spec.migrations?.[from];
        if (!migrate) {
          throw new JsonStoreError(`缺少从版本 ${from} 到 ${from + 1} 的数据迁移`, 500, 'STORE_MIGRATION_MISSING');
        }
        current = migrate(current);
      }
    }
    const checked = validate(stampVersion(current, version));
    return stampVersion(checked, version) as T;
  };

  async function writeUnlocked(data: T): Promise<T> {
    const checked = normalise(data, version ?? 1);
    const text = `${JSON.stringify(checked, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new JsonStoreError(`数据大小超过上限 ${maxBytes} 字节`, 413, 'STORE_TOO_LARGE');
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temp, text, {
        encoding: 'utf8',
        ...(spec.mode === undefined ? {} : { mode: spec.mode }),
      });
      await fs.rename(temp, file);
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
    return checked;
  }

  async function readUnlocked(): Promise<T> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return normalise(defaults(), version ?? 1);
      throw error;
    }
    if (Buffer.byteLength(raw, 'utf8') > maxBytes * 2) {
      throw new JsonStoreError(`文件大小异常，拒绝读取：${file}`, 413, 'STORE_TOO_LARGE');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (!quarantine) {
        throw new JsonStoreError(`JSON 解析失败：${(error as Error).message}`, 500, 'STORE_CORRUPT');
      }
      await quarantineFile(file);
      return normalise(defaults(), version ?? 1);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (!quarantine) throw new JsonStoreError('数据格式不是对象', 500, 'STORE_CORRUPT');
      await quarantineFile(file);
      return normalise(defaults(), version ?? 1);
    }
    const sourceVersion = versioned && Number.isInteger((parsed as Record<string, unknown>).version)
      ? Number((parsed as Record<string, unknown>).version)
      : 1;
    const checked = normalise(parsed, sourceVersion);
    if (versioned && sourceVersion < version) await writeUnlocked(checked);
    return checked;
  }

  return {
    file,
    version,
    read: () => serialize(file, readUnlocked),
    write: (data) => serialize(file, () => writeUnlocked(data)),
    update: (mutator) => serialize(file, async () => {
      const current = await readUnlocked();
      const next = await mutator(current);
      return writeUnlocked(next === undefined ? current : next);
    }),
    reset: () => serialize(file, () => writeUnlocked(defaults())),
  };
}
