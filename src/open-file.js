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

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';
const WINDOWS_LAUNCHABLE_EXTENSIONS = [
  '.lnk', '.url', '.pif', '.scf', '.scr', '.cpl', '.hta', '.msi', '.msp', '.mst', '.msix', '.msixbundle',
  '.appx', '.appxbundle', '.appinstaller', '.application', '.appref-ms', '.ps1', '.psm1', '.psd1', '.vb',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.wsc', '.reg', '.jar', '.chm', '.inf', '.gadget',
  '.settingcontent-ms', '.library-ms', '.search-ms', '.searchconnector-ms', '.diagcab', '.xll', '.website',
];
const DARWIN_LAUNCHABLE_EXTENSIONS = [
  '.app', '.command', '.tool', '.terminal', '.workflow', '.action', '.pkg', '.mpkg', '.scpt', '.scptd',
  '.applescript', '.jar', '.webloc', '.inetloc', '.fileloc', '.prefpane', '.qlgenerator', '.saver',
];
const LINUX_LAUNCHABLE_EXTENSIONS = ['.desktop', '.appimage', '.run', '.jar'];

/** Windows UNC / device paths reach the network or raw devices before any check can run. */
export function isWindowsNetworkPath(value) {
  return /^[\\/]{2}/.test(String(value || ''));
}

/** True when handing the file to the OS default opener would run it rather than open it. */
export function isLaunchableFile(filePath, { platform = process.platform, env = process.env, mode = 0 } = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (platform === 'win32') {
    const pathext = String(env.PATHEXT || env.Pathext || DEFAULT_PATHEXT)
      .split(';')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.startsWith('.'));
    return Boolean(ext) && (pathext.includes(ext) || WINDOWS_LAUNCHABLE_EXTENSIONS.includes(ext));
  }
  if ((Number(mode) & 0o111) !== 0) return true;
  const list = platform === 'darwin' ? DARWIN_LAUNCHABLE_EXTENSIONS : LINUX_LAUNCHABLE_EXTENSIONS;
  return Boolean(ext) && list.includes(ext);
}

function assertLocalPath(rawPath, resolved, platform) {
  if (platform === 'win32' && (isWindowsNetworkPath(rawPath) || isWindowsNetworkPath(resolved))) {
    throw httpError(403, '不允许打开网络（UNC）或设备路径', 'NETWORK_PATH_REFUSED');
  }
}

function waitForLaunch(child, timeoutMs = 2000) {
  if (!child || typeof child.once !== 'function') return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    // Node always emits 'spawn' or 'error'; the timer only covers injected stubs.
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    child.once('spawn', () => finish(true));
    child.once('error', () => finish(false));
  });
}

/**
 * Detect an installed editor CLI. VS Code–compatible CLIs accept
 * `--goto file:line:col`; CLion accepts `--line N --column N <file>`.
 * `AGENTSPLIT_EDITOR` overrides auto-detection with an explicit executable path
 * or command; CLion launchers are recognized by executable name.
 */
export function resolveFileEditor({ env = process.env, platform = process.platform } = {}) {
  const override = String(env.AGENTSPLIT_EDITOR || '').trim().replace(/^["']|["']$/g, '');
  if (override) {
    const resolved = path.isAbsolute(override)
      ? override
      : findExecutable(override, { env, platform }) || '';
    if (resolved) {
      try {
        if (fs.statSync(resolved).isFile()) {
          return { command: resolved, kind: 'editor', family: editorFamilyFor(resolved) };
        }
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
  addClionCandidates({ env, platform, addCandidate });
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return { command: candidate, kind: 'editor', family: editorFamilyFor(candidate) };
      }
    } catch {
      // keep looking
    }
  }
  return null;
}

function editorFamilyFor(command) {
  const base = path.basename(String(command || ''));
  return /^clion(?:64)?(?:\.(?:exe|cmd|bat|sh))?$/i.test(base) ? 'jetbrains' : 'vscode';
}

function subdirectories(dir, pattern = null) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && (!pattern || pattern.test(entry.name)))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch {
    return [];
  }
}

function addClionCandidates({ env, platform, addCandidate }) {
  for (const name of platform === 'win32' ? ['clion64', 'clion'] : ['clion', 'clion.sh']) {
    const found = findExecutable(name, { env, platform });
    if (found) addCandidate(found);
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || '';
    if (local) {
      const scriptsDir = path.join(local, 'JetBrains', 'Toolbox', 'scripts');
      for (const name of ['clion.cmd', 'clion.bat', 'clion']) addCandidate(path.join(scriptsDir, name));
      const toolboxRoot = path.join(local, 'JetBrains', 'Toolbox', 'apps', 'CLion');
      for (const channel of subdirectories(toolboxRoot)) {
        const channelDir = path.join(toolboxRoot, channel);
        addCandidate(path.join(channelDir, 'bin', 'clion64.exe'));
        addCandidate(path.join(channelDir, 'bin', 'clion.exe'));
        for (const version of subdirectories(channelDir)) {
          const binDir = path.join(channelDir, version, 'bin');
          addCandidate(path.join(binDir, 'clion64.exe'));
          addCandidate(path.join(binDir, 'clion.exe'));
        }
      }
    }
    const programRoots = [
      env.ProgramFiles ? path.join(env.ProgramFiles, 'JetBrains') : '',
      env['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'JetBrains') : '',
      local ? path.join(local, 'Programs', 'JetBrains') : '',
    ].filter(Boolean);
    for (const root of programRoots) {
      for (const dirName of subdirectories(root, /^clion\b/i)) {
        const binDir = path.join(root, dirName, 'bin');
        addCandidate(path.join(binDir, 'clion64.exe'));
        addCandidate(path.join(binDir, 'clion.exe'));
        addCandidate(path.join(binDir, 'clion.bat'));
      }
    }
  } else if (platform === 'darwin') {
    addCandidate('/Applications/CLion.app/Contents/MacOS/clion');
    if (env.HOME) addCandidate(path.join(env.HOME, 'Applications', 'CLion.app', 'Contents', 'MacOS', 'clion'));
  } else if (env.HOME) {
    addCandidate(path.join(env.HOME, '.local', 'share', 'JetBrains', 'Toolbox', 'scripts', 'clion'));
    addCandidate(path.join(env.HOME, '.local', 'bin', 'clion'));
  }
}

/**
 * Open an existing file at a line/column. Uses the detected editor's CLI
 * (`--goto` for VS Code–compatible editors, `--line/--column` for CLion),
 * otherwise falls back to the platform's default opener.
 */
export async function openFileLocation(
  input = {},
  { env = process.env, platform = process.platform, spawn = nodeSpawn } = {},
) {
  const rawPath = String(input.path || '');
  if (!rawPath) throw httpError(400, '缺少文件路径', 'INVALID_PATH');
  const filePath = path.resolve(rawPath);
  assertLocalPath(rawPath, filePath, platform);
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

  const launch = async (command, args, extraEnv) => {
    let child;
    try {
      const childEnv = extraEnv ? { ...process.env, ...env, ...extraEnv } : { ...process.env, ...env };
      const invocation = resolveCommandInvocation(command, args, { platform, env: childEnv });
      child = spawn(invocation.command, invocation.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env: childEnv,
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      child?.on?.('error', () => {});
    } catch {
      return false;
    }
    const ok = await waitForLaunch(child);
    if (ok) child?.unref?.();
    return ok;
  };

  const editor = resolveFileEditor({ env, platform });
  const editorArgs = editor?.family === 'jetbrains'
    ? ['--line', String(line), '--column', String(column), filePath]
    : ['--goto', target];
  if (editor && (await launch(editor.command, editorArgs))) {
    return { ok: true, opener: 'editor', command: editor.command, file: filePath, line, column };
  }

  if (isLaunchableFile(filePath, { platform, env, mode: stat.mode })) {
    throw httpError(
      403,
      `未检测到编辑器，且该文件类型交给系统默认程序会被直接执行，已拒绝打开：${filePath}`,
      'EXECUTABLE_REFUSED',
    );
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
  if (!(await launch(command, args, extraEnv))) throw httpError(500, '无法启动编辑器或系统默认打开方式', 'OPEN_FAILED');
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
  const rawPath = String(input.path || '');
  if (!rawPath) throw httpError(400, '缺少文件路径', 'INVALID_PATH');
  const targetPath = path.resolve(rawPath);
  assertLocalPath(rawPath, targetPath, platform);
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
  let child;
  try {
    child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child?.on?.('error', () => {});
    const launched = await waitForLaunch(child);
    if (!launched) throw new Error('launch failed');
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
