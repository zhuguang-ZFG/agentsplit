import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findExecutable } from './catalog.js';
import { resolveCommandInvocation } from './command-launch.js';

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function clampInt(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.trunc(n));
}

/**
 * Detect an installed VS Code–compatible editor CLI (`--goto file:line:col`).
 * `AGENTSPLIT_EDITOR` overrides auto-detection with an explicit executable path or command.
 */
export function resolveFileEditor({ env = process.env, platform = process.platform } = {}) {
  const override = String(env.AGENTSPLIT_EDITOR || '').trim().replace(/^["']|["']$/g, '');
  if (override) {
    const resolved = path.isAbsolute(override)
      ? override
      : findExecutable(override, { env, platform }) || '';
    if (resolved) {
      try {
        if (fs.statSync(resolved).isFile()) return { command: resolved, kind: 'editor' };
      } catch {
        // Invalid override; fall through to auto-detection.
      }
    }
  }

  const candidates = [];
  const addCandidate = (candidate) => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };
  if (platform === 'win32') {
    const roots = [
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs') : '',
      env.ProgramFiles || '',
      env['ProgramFiles(x86)'] || '',
    ].filter(Boolean);
    const appDirs = [
      ['Microsoft VS Code', 'Code.exe'],
      ['Microsoft VS Code Insiders', 'Code - Insiders.exe'],
      ['Cursor', 'Cursor.exe'],
      ['cursor', 'Cursor.exe'],
      ['Windsurf', 'Windsurf.exe'],
    ];
    for (const root of roots) {
      for (const [dir, exe] of appDirs) addCandidate(path.join(root, dir, exe));
    }
    for (const name of ['code', 'code-insiders', 'cursor', 'windsurf']) {
      const found = findExecutable(name, { env, platform });
      if (found) addCandidate(found);
    }
  } else if (platform === 'darwin') {
    addCandidate('/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code');
    addCandidate('/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code');
    addCandidate('/Applications/Cursor.app/Contents/Resources/app/bin/cursor');
    addCandidate('/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf');
  } else {
    for (const name of ['code', 'code-insiders', 'cursor', 'windsurf']) {
      const found = findExecutable(name, { env, platform });
      if (found) addCandidate(found);
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return { command: candidate, kind: 'editor' };
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Open an existing file at a line/column. Uses VS Code–compatible `--goto` when an
 * editor is available, otherwise falls back to the platform's default opener.
 */
export async function openFileLocation(
  input = {},
  { env = process.env, platform = process.platform, spawn = nodeSpawn } = {},
) {
  const rawPath = String(input.path || '').trim();
  if (!rawPath) throw httpError(400, '缺少文件路径', 'INVALID_PATH');
  const filePath = path.resolve(rawPath);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw httpError(404, `文件不存在：${filePath}`, 'FILE_NOT_FOUND');
  }
  if (!stat.isFile()) throw httpError(400, `不是文件：${filePath}`, 'INVALID_PATH');

  const line = clampInt(input.line, 1, 1000000);
  const column = clampInt(input.column, 1, 100000);
  const target = `${filePath}:${line}:${column}`;

  const launch = (command, args, extraEnv) => {
    try {
      const childEnv = extraEnv ? { ...process.env, ...env, ...extraEnv } : { ...process.env, ...env };
      const invocation = resolveCommandInvocation(command, args, { platform, env: childEnv });
      const child = spawn(invocation.command, invocation.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        ...(extraEnv ? { env: childEnv } : {}),
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return true;
    } catch {
      return false;
    }
  };

  const editor = resolveFileEditor({ env, platform });
  if (editor && launch(editor.command, ['--goto', target])) {
    return { ok: true, opener: 'editor', command: editor.command, file: filePath, line, column };
  }

  let command;
  let args;
  let extraEnv = null;
  if (platform === 'win32') {
    // Pass the path via the environment so cmd.exe metacharacters in file names
    // (&, %, quotes) can never be interpreted as shell syntax.
    command = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:AGENTSPLIT_OPEN_FILE'];
    extraEnv = { AGENTSPLIT_OPEN_FILE: filePath };
  } else if (platform === 'darwin') {
    command = 'open';
    args = [filePath];
  } else {
    command = 'xdg-open';
    args = [filePath];
  }
  if (!launch(command, args, extraEnv)) throw httpError(500, '无法启动编辑器或系统默认打开方式', 'OPEN_FAILED');
  return { ok: true, opener: 'default', command, file: filePath, line, column };
}

/**
 * Reveal a file in the system file manager or open its containing directory.
 * `mode: 'reveal'` selects the file where supported; `openDir` opens the folder.
 */
export async function revealFileLocation(
  input = {},
  { platform = process.platform, spawn = nodeSpawn } = {},
) {
  const rawPath = String(input.path || '').trim();
  if (!rawPath) throw httpError(400, '缺少文件路径', 'INVALID_PATH');
  const targetPath = path.resolve(rawPath);
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    throw httpError(404, `路径不存在：${targetPath}`, 'FILE_NOT_FOUND');
  }
  const isDirectory = stat.isDirectory();
  const mode = input.mode === 'openDir' ? 'openDir' : 'reveal';
  const targetDir = isDirectory ? targetPath : path.dirname(targetPath);
  let command;
  let args;
  if (platform === 'win32') {
    command = 'explorer.exe';
    if (mode === 'reveal' && !isDirectory) args = ['/select,', targetPath];
    else args = [targetDir];
  } else if (platform === 'darwin') {
    command = 'open';
    args = mode === 'reveal' && !isDirectory ? ['-R', targetPath] : [targetDir];
  } else {
    command = 'xdg-open';
    args = [targetDir];
  }
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child?.on?.('error', () => {});
    child?.unref?.();
  } catch {
    throw httpError(500, '无法打开系统文件管理器', 'REVEAL_FAILED');
  }
  return {
    ok: true,
    mode,
    isDirectory,
    path: targetPath,
    directory: targetDir,
    command,
  };
}
