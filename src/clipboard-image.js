import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_AGE_MS = 24 * 60 * 60 * 1000;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function clipboardImageDir(env = process.env, { platform = process.platform, uid = currentUid() } = {}) {
  if (env.AGENTSPLIT_PASTE_DIR) return path.resolve(env.AGENTSPLIT_PASTE_DIR);
  // POSIX tmpdir is usually shared (/tmp); a per-user name avoids pre-created directories.
  const name = platform !== 'win32' && uid !== null ? `agentsplit-paste-${uid}` : 'agentsplit-paste';
  return path.join(os.tmpdir(), name);
}

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/** Create the paste directory and make sure no other user can read or swap it. */
export async function ensurePrivateDir(targetDir, { platform = process.platform, uid = currentUid() } = {}) {
  await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  if (platform === 'win32' || uid === null) return;
  const stat = await fsp.lstat(targetDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw httpError(500, `图片目录不是普通目录：${targetDir}`, 'PASTE_DIR_UNSAFE');
  }
  if (stat.uid !== uid) {
    throw httpError(500, `图片目录属于其他用户，拒绝写入：${targetDir}`, 'PASTE_DIR_UNSAFE');
  }
  if ((stat.mode & 0o077) !== 0) await fsp.chmod(targetDir, 0o700);
}

/**
 * Persist a clipboard screenshot (base64 PNG or data URL) to a temporary PNG file
 * so agent CLIs can reference it by path. Old pasted files are cleaned up best-effort.
 */
export async function saveClipboardImage(
  input,
  { env = process.env, dir, maxBytes = MAX_IMAGE_BYTES, now = Date.now() } = {},
) {
  let raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw httpError(400, '缺少图片数据', 'INVALID_IMAGE');
  const dataUrl = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(raw);
  if (dataUrl) {
    if (!dataUrl[2]) throw httpError(400, '仅支持 base64 图片数据', 'INVALID_IMAGE');
    raw = dataUrl[3];
  }
  raw = raw.replace(/\s+/g, '');
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw httpError(400, '图片数据不是有效的 base64', 'INVALID_IMAGE');
  }
  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) throw httpError(400, '图片数据为空', 'INVALID_IMAGE');
  if (buffer.length > maxBytes) {
    throw httpError(
      413,
      `图片过大（${(buffer.length / 1024 / 1024).toFixed(1)} MB），上限 ${(maxBytes / 1024 / 1024).toFixed(0)} MB`,
      'IMAGE_TOO_LARGE',
    );
  }
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw httpError(400, '仅支持 PNG 图片（截图默认格式）', 'INVALID_IMAGE');
  }

  const targetDir = dir ? path.resolve(dir) : clipboardImageDir(env);
  try {
    await ensurePrivateDir(targetDir);
  } catch (err) {
    if (err?.code === 'PASTE_DIR_UNSAFE') throw err;
    throw httpError(500, `无法创建图片目录：${err?.code || err?.message}`, 'PASTE_DIR_FAILED');
  }
  const stamp = new Date(now).toISOString().replace(/[-:TZ.]/g, '').slice(0, 17);
  const name = `paste-${stamp}-${crypto.randomBytes(3).toString('hex')}.png`;
  const target = path.join(targetDir, name);
  try {
    await fsp.writeFile(target, buffer, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    throw httpError(500, `无法保存图片：${err?.code || err?.message}`, 'PASTE_WRITE_FAILED');
  }

  try {
    const entries = await fsp.readdir(targetDir);
    for (const entry of entries.slice(0, 200)) {
      if (!/^paste-.*\.png$/.test(entry)) continue;
      const full = path.join(targetDir, entry);
      const stat = await fsp.stat(full).catch(() => null);
      if (stat && now - stat.mtimeMs > MAX_FILE_AGE_MS) {
        await fsp.rm(full, { force: true }).catch(() => {});
      }
    }
  } catch {
    // cleanup is best-effort
  }

  return { path: target, bytes: buffer.length };
}
