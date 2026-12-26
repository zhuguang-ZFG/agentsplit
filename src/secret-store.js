import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { serializeFileMutation, writeFileAtomic } from './file-store.js';

const VAULT_VERSION = 1;
const VAULT_FILE = 'secrets.vault.json';
const KEY_FILE = '.secret-store.key';
const DPAPI_ENTROPY = 'AgentSplit.SecretStore.v1';
const MAX_VAULT_BYTES = 4 * 1024 * 1024;
const REF_PREFIX = 'vault:';
const decryptCache = new Map();

function secretError(message, code = 'SECRET_STORE_ERROR', status = 500) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

export function secretStoreFile(configDir) {
  return path.join(path.resolve(String(configDir)), VAULT_FILE);
}

function keyFile(configDir) {
  return path.join(path.resolve(String(configDir)), KEY_FILE);
}

export function secretRefFor(name) {
  return `${REF_PREFIX}${crypto.createHash('sha256').update(String(name)).digest('hex')}`;
}

function isRef(value) {
  return typeof value === 'string' && value.startsWith(REF_PREFIX);
}

function runPowerShell(args, { input, timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    let child;
    try {
      child = execFile(powershell, args, { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 256 * 1024 }, (error, stdout) => {
        resolve({ error, stdout: String(stdout || '') });
      });
    } catch (error) {
      resolve({ error, stdout: '' });
      return;
    }
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

async function dpapi(inputBase64, action) {
  if (process.platform !== 'win32') throw secretError('Windows DPAPI unavailable', 'SECRET_STORE_UNAVAILABLE', 503);
  const script = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}'); $result = [Security.Cryptography.ProtectedData]::${action}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const result = await runPowerShell(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { input: inputBase64 });
  const out = result.stdout.trim();
  if (result.error || !/^[A-Za-z0-9+/]+={0,2}$/.test(out)) {
    throw secretError('Windows DPAPI 操作失败', 'SECRET_STORE_DPAPI_FAILED', 500);
  }
  return out;
}

async function readOrCreateKey(configDir) {
  const file = keyFile(configDir);
  try {
    const raw = await fs.readFile(file);
    if (raw.length === 32) return raw;
    throw secretError('本地密钥文件损坏', 'SECRET_STORE_CORRUPT', 500);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const key = crypto.randomBytes(32);
  try {
    await fs.writeFile(file, key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    if (error?.code === 'EEXIST') return readOrCreateKey(configDir);
    throw secretError(`无法创建本地密钥文件：${error?.message || error}`, 'SECRET_STORE_KEY_FAILED', 500);
  }
}

async function encryptValue(configDir, value) {
  const plain = String(value);
  if (process.platform === 'win32') {
    try {
      const ciphertext = await dpapi(Buffer.from(plain, 'utf8').toString('base64'), 'Protect');
      return { protection: 'windows-dpapi', ciphertext };
    } catch {
      // Protected AES fallback below; never store plaintext.
    }
  }
  const key = await readOrCreateKey(configDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    protection: 'aes-256-gcm-file-key',
    ciphertext: Buffer.concat([iv, tag, data]).toString('base64'),
  };
}

async function decryptEntry(configDir, entry) {
  const cacheKey = `${entry.protection}:${entry.ciphertext}`;
  if (decryptCache.has(cacheKey)) return decryptCache.get(cacheKey);
  let plain;
  if (entry.protection === 'windows-dpapi') {
    const out = await dpapi(entry.ciphertext, 'Unprotect');
    plain = Buffer.from(out, 'base64').toString('utf8');
  } else if (entry.protection === 'aes-256-gcm-file-key') {
    const key = await readOrCreateKey(configDir);
    const raw = Buffer.from(entry.ciphertext, 'base64');
    if (raw.length < 29) throw secretError('密钥条目损坏', 'SECRET_STORE_CORRUPT', 500);
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } else {
    throw secretError('不支持的密钥保护类型', 'SECRET_STORE_CORRUPT', 500);
  }
  if (decryptCache.size >= 16) decryptCache.delete(decryptCache.keys().next().value);
  decryptCache.set(cacheKey, plain);
  return plain;
}

async function readVault(configDir) {
  const file = secretStoreFile(configDir);
  let text;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_VAULT_BYTES) throw secretError('密钥库文件过大或类型异常', 'SECRET_STORE_CORRUPT', 500);
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: VAULT_VERSION, entries: {} };
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw secretError('密钥库 JSON 已损坏', 'SECRET_STORE_CORRUPT', 500); }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== VAULT_VERSION || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
    throw secretError('密钥库格式无效', 'SECRET_STORE_CORRUPT', 500);
  }
  const entries = {};
  for (const [id, entry] of Object.entries(parsed.entries)) {
    if (!/^[0-9a-f]{64}$/.test(id)) continue;
    if (!entry || !['windows-dpapi', 'aes-256-gcm-file-key'].includes(entry.protection) || typeof entry.ciphertext !== 'string') continue;
    entries[id] = {
      protection: entry.protection,
      ciphertext: entry.ciphertext,
      name: typeof entry.name === 'string' ? entry.name.slice(0, 120) : '',
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
    };
  }
  return { version: VAULT_VERSION, entries };
}

async function writeVault(configDir, vault) {
  const file = secretStoreFile(configDir);
  const text = `${JSON.stringify({ version: VAULT_VERSION, entries: vault.entries }, null, 2)}\n`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, text, { encoding: 'utf8', mode: 0o600 });
  return { version: VAULT_VERSION, entries: vault.entries };
}

/** Store one named secret and return a stable vault:<sha256> reference. */
export async function storeSecret(configDir, name, value) {
  const id = String(secretRefFor(name)).slice(REF_PREFIX.length);
  const file = secretStoreFile(configDir);
  const encrypted = await encryptValue(configDir, value);
  await serializeFileMutation(file, async () => {
    const vault = await readVault(configDir);
    vault.entries[id] = { ...encrypted, name: String(name).slice(0, 120), updatedAt: new Date().toISOString() };
    await writeVault(configDir, vault);
  });
  return `${REF_PREFIX}${id}`;
}

export async function deleteSecret(configDir, name) {
  const id = String(secretRefFor(name)).slice(REF_PREFIX.length);
  const file = secretStoreFile(configDir);
  await serializeFileMutation(file, async () => {
    let vault;
    try { vault = await readVault(configDir); } catch { return; }
    if (!vault.entries[id]) return;
    delete vault.entries[id];
    await writeVault(configDir, vault);
  });
}

/** Read a named secret value without exposing its reference, or null when absent. */
export async function getStoredSecret(configDir, name) {
  const id = String(secretRefFor(name)).slice(REF_PREFIX.length);
  const vault = await readVault(configDir);
  const entry = vault.entries[id];
  if (!entry) return null;
  return decryptEntry(configDir, entry);
}

export function isSecretRef(value) {
  return isRef(value);
}

/** Resolve a vault reference. Missing referenced entries are an explicit error. */
export async function resolveSecret(configDir, ref) {
  if (!isRef(ref)) return ref;
  const id = String(ref).slice(REF_PREFIX.length);
  if (!/^[0-9a-f]{64}$/.test(id)) throw secretError('密钥引用格式无效', 'SECRET_STORE_INVALID_REF', 400);
  const vault = await readVault(configDir);
  const entry = vault.entries[id];
  if (!entry) throw secretError('密钥库中找不到引用对应的凭据', 'SECRET_STORE_MISSING', 404);
  return decryptEntry(configDir, entry);
}

export async function secretStoreStatus(configDir) {
  try {
    const vault = await readVault(configDir);
    return {
      file: secretStoreFile(configDir),
      protection: process.platform === 'win32' ? 'windows-dpapi' : 'aes-256-gcm-file-key',
      count: Object.keys(vault.entries).length,
    };
  } catch (error) {
    return {
      file: secretStoreFile(configDir),
      protection: process.platform === 'win32' ? 'windows-dpapi' : 'aes-256-gcm-file-key',
      count: 0,
      error: error?.message || String(error),
    };
  }
}
