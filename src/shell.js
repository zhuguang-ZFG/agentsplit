import fs from 'node:fs';
import path from 'node:path';
import { findExecutable } from './catalog.js';

function basenameOf(p) {
  const parts = String(p || '').split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function stripExe(name) {
  return name.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '');
}

export function shellLabelFor(executable, kind) {
  const key = stripExe(basenameOf(executable));
  if (key === 'pwsh') return 'PowerShell 7';
  if (key === 'powershell') return 'Windows PowerShell';
  if (key === 'cmd' || kind === 'cmd') return 'CMD';
  if (key === 'zsh') return 'Zsh';
  if (key === 'bash') return 'Bash';
  if (key === 'fish') return 'Fish';
  if (key === 'sh') return 'Shell';
  return key || 'Shell';
}

/**
 * Pick the user's shell. Honours AGENTSPLIT_SHELL, otherwise prefers pwsh on
 * Windows and $SHELL / bash on POSIX.
 */
export function resolveShell({ env = process.env, platform = process.platform, cache = null } = {}) {
  const isWin = platform === 'win32';
  let executable = '';
  let kind = isWin ? 'powershell' : 'posix';

  if (env.AGENTSPLIT_SHELL) {
    const override = env.AGENTSPLIT_SHELL;
    executable = findExecutable(override, { env, platform, cache }) || override;
  } else if (isWin) {
    executable =
      findExecutable('pwsh.exe', { env, platform, cache }) ||
      findExecutable('pwsh', { env, platform, cache }) ||
      findExecutable('powershell.exe', { env, platform, cache }) ||
      findExecutable('powershell', { env, platform, cache }) ||
      env.ComSpec ||
      'cmd.exe';
  } else {
    executable = env.SHELL || '';
    if (!executable) {
      for (const candidate of ['/bin/bash', '/usr/bin/bash', '/bin/zsh', '/bin/sh']) {
        try {
          if (fs.existsSync(candidate)) {
            executable = candidate;
            break;
          }
        } catch {
          // ignore
        }
      }
    }
    if (!executable) executable = 'sh';
  }

  const key = stripExe(basenameOf(executable));
  if (isWin) {
    if (key === 'cmd') kind = 'cmd';
    else if (key === 'powershell' || key === 'pwsh') kind = 'powershell';
    else if (key === 'bash' || key === 'zsh' || key === 'fish' || key === 'sh') kind = 'posix';
    else kind = 'powershell';
  } else {
    kind = 'posix';
  }

  return {
    executable,
    kind,
    label: shellLabelFor(executable, kind),
    basename: key,
  };
}

function quotePosix(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Single-quoted PowerShell literal. PowerShell also treats U+2018-U+201B as single quotes. */
export function quotePowerShellLiteral(value) {
  return `'${String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
}

/** Single-quoted fish literal; fish honours `\\` and `\'` inside single quotes. */
export function quoteFish(value) {
  return `'${String(value).replace(/[\\']/g, '\\$&')}'`;
}

export function isFishShell(shell) {
  return shell?.kind === 'fish' || shell?.basename === 'fish';
}

function scanShellTail(command) {
  let quote = '';
  let escaped = false;
  let comment = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '\n') {
      comment = false;
      escaped = false;
      continue;
    }
    if (comment) continue;
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = '';
      continue;
    }
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
      comment = true;
    }
  }
  return { comment, lineContinuation: escaped && quote !== "'" };
}

function withExec(command, execLine) {
  const raw = String(command || '');
  const trimmed = raw.trimEnd();
  if (!trimmed) return raw;
  const { comment, lineContinuation } = scanShellTail(trimmed);
  if (lineContinuation) {
    // A trailing backslash joins the next physical line; leave a blank line so
    // the fallback shell still starts as a separate command.
    return `${trimmed}\n\n${execLine}`;
  }
  if (comment || /[;&|]$/.test(trimmed)) {
    // A trailing separator or comment would turn `; exec` into a syntax error
    // or comment out the fallback shell; use a newline boundary instead.
    return `${trimmed}\n${execLine}`;
  }
  return `${trimmed}; ${execLine}`;
}

/**
 * Build argv for node-pty. `launchCommand` is an agent CLI invocation such as
 * "claude" or a full custom launch string; null means an interactive shell.
 * After an agent exits, the shell stays open so the pane is still usable.
 */
export function buildSpawnSpec(shell, launchCommand = null, { env = process.env, shellIntegration = null } = {}) {
  const command = launchCommand ? String(launchCommand).trim() : '';
  if (shell.kind === 'cmd') {
    if (shellIntegration?.clinkLauncher) {
      const launcher = String(shellIntegration.clinkLauncher).replace(/"/g, '');
      // cmd.exe does not understand backslash-escaped quotes from node-pty;
      // pass the quoted path through an environment variable instead.
      const inject = 'call %AGENTSPLIT_CLINK_LAUNCHER% inject';
      return {
        file: shell.executable,
        args: ['/K', command ? `${inject} & ${command}` : inject],
        env: { AGENTSPLIT_CLINK_LAUNCHER: `"${launcher}"` },
      };
    }
    return {
      file: shell.executable,
      args: command ? ['/K', command] : [],
    };
  }
  if (shell.kind === 'powershell') {
    if (!command) {
      const args = ['-NoLogo'];
      if (env.AGENTSPLIT_SHELL_NO_PROFILE === '1') args.push('-NoProfile');
      if (shellIntegration?.scriptPath) {
        const scriptPath = String(shellIntegration.scriptPath).replace(/[\r\n]/g, '');
        args.push('-NoExit', '-Command', `. ${quotePowerShellLiteral(scriptPath)}`);
      }
      return { file: shell.executable, args };
    }
    return {
      file: shell.executable,
      args: ['-NoLogo', '-NoProfile', '-NoExit', '-Command', command],
    };
  }
  if (shell.kind === 'wsl') {
    if (!command) return { file: shell.executable, args: [] };
    return {
      file: shell.executable,
      args: ['--', 'bash', '-lc', withExec(command, 'exec bash -l')],
    };
  }
  if (isFishShell(shell)) {
    const args = ['-l'];
    if (!command && shellIntegration?.scriptPath) {
      const scriptPath = String(shellIntegration.scriptPath).replace(/\\/g, '/');
      args.push('-C', `source ${quoteFish(scriptPath)}`);
    }
    if (command) args.push('-c', withExec(command, `exec ${quoteFish(shell.executable)} -l`));
    return { file: shell.executable, args };
  }

  // POSIX-like shells (also Git Bash on Windows).
  if (!command) {
    const kind = shellIntegration?.kind;
    if (kind === 'bash' && shellIntegration?.bootstrapPath) {
      return {
        file: shell.executable,
        args: ['--rcfile', shellIntegration.bootstrapPath, '-i'],
        env: { AGENTSPLIT_OSC133_SCRIPT: shellIntegration.scriptPath || '' },
      };
    }
    if (kind === 'zsh' && shellIntegration?.zdotdir) {
      return {
        file: shell.executable,
        args: ['-l'],
        env: {
          ZDOTDIR: shellIntegration.zdotdir,
          AGENTSPLIT_ZDOTDIR_BASE: env.ZDOTDIR || '',
          AGENTSPLIT_OSC133_SCRIPT: shellIntegration.scriptPath || '',
        },
      };
    }
    return { file: shell.executable, args: ['-l'] };
  }
  return {
    file: shell.executable,
    args: ['-l', '-c', withExec(command, `exec ${quotePosix(shell.executable)} -l`)],
  };
}

/** Sanitize a directory argument into an absolute existing directory or throw. */
export function resolveWorkingDirectory(input, fallback) {
  const target = path.resolve(input || fallback || process.cwd());
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`工作目录不存在：${target}`);
  }
  if (!stat.isDirectory()) throw new Error(`不是目录：${target}`);
  return target;
}
