import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_SETTINGS = Object.freeze({
  notificationsEnabled: true,
  notifyOnlyWhenUnfocused: true,
  terminalFontSize: 13,
  magpieAutoStart: true,
});

export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fontSize = Number(input.terminalFontSize);
  return {
    notificationsEnabled:
      input.notificationsEnabled === undefined ? DEFAULT_SETTINGS.notificationsEnabled : Boolean(input.notificationsEnabled),
    notifyOnlyWhenUnfocused:
      input.notifyOnlyWhenUnfocused === undefined
        ? DEFAULT_SETTINGS.notifyOnlyWhenUnfocused
        : Boolean(input.notifyOnlyWhenUnfocused),
    terminalFontSize: Number.isFinite(fontSize)
      ? Math.max(10, Math.min(22, Math.round(fontSize)))
      : DEFAULT_SETTINGS.terminalFontSize,
    magpieAutoStart:
      input.magpieAutoStart === undefined ? DEFAULT_SETTINGS.magpieAutoStart : Boolean(input.magpieAutoStart),
  };
}

export async function readSettings(filePath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    return normalizeSettings(parsed);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function writeSettings(filePath, patch = {}) {
  const current = await readSettings(filePath);
  const next = normalizeSettings({ ...current, ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}) });
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, filePath);
  return next;
}
