import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findExecutable } from './catalog.js';
import { writeFileAtomicSync } from './file-store.js';

const POWERSHELL_SCRIPT = `# AgentSplit OSC 133 shell integration for PowerShell.
if ($global:__AgentSplitOsc133Installed) { return }
$global:__AgentSplitOsc133Installed = $true
$global:__AgentSplitOsc133Esc = [string][char]27
$global:__AgentSplitOsc133Bel = [string][char]7
$global:__AgentSplitOsc133Active = $false
$global:__AgentSplitOsc133Started = $null
if (-not (Test-Path Function:\\__AgentSplitOsc133OriginalPrompt)) { $function:__AgentSplitOsc133OriginalPrompt = $function:prompt }
function global:__AgentSplitOsc133Precmd {
  $code = 0
  if (-not $?) { if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { $code = $LASTEXITCODE } else { $code = 1 } }
  if ($global:__AgentSplitOsc133Active) {
    [Console]::Write($global:__AgentSplitOsc133Esc + ']133;D;' + $code + $global:__AgentSplitOsc133Bel)
    $global:__AgentSplitOsc133Active = $false
    $global:__AgentSplitOsc133Started = $null
  }
}
function global:__AgentSplitOsc7 {
  try {
    $loc = Get-Location
    $path = if ($loc.ProviderPath) { [string]$loc.ProviderPath } else { [string]$loc.Path }
    if (-not $path) { return }
    $path = $path -replace '\\\\', '/'
    if ($path -match '^[A-Za-z]:/') {
      $uri = 'file:///' + $path
    } elseif ($path.StartsWith('//')) {
      $uri = 'file:' + $path
    } else {
      $uri = 'file:///' + $path.TrimStart('/')
    }
    [Console]::Write($global:__AgentSplitOsc133Esc + ']7;' + $uri + $global:__AgentSplitOsc133Bel)
  } catch {}
}
function global:prompt {
  __AgentSplitOsc133Precmd
  __AgentSplitOsc7
  $basePrompt = [string](& $global:__AgentSplitOsc133OriginalPrompt)
  return $global:__AgentSplitOsc133Esc + ']133;A' + $global:__AgentSplitOsc133Bel + $basePrompt + $global:__AgentSplitOsc133Esc + ']133;B' + $global:__AgentSplitOsc133Bel
}
try { Import-Module PSReadLine -ErrorAction SilentlyContinue | Out-Null } catch {}
$__agentSplitHistoryHook = $false
try {
  $__agentSplitSetOption = Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue
  if ($__agentSplitSetOption -and $__agentSplitSetOption.Parameters.ContainsKey('AddToHistoryHandler')) {
    $global:__AgentSplitPrevHistoryHandler = $null
    try { $global:__AgentSplitPrevHistoryHandler = (Get-PSReadLineOption).AddToHistoryHandler } catch {}
    Set-PSReadLineOption -AddToHistoryHandler {
      param($line)
      if ($line -and $line.Trim().Length -gt 0) {
        [Console]::Write($global:__AgentSplitOsc133Esc + ']133;C' + $global:__AgentSplitOsc133Bel)
        $global:__AgentSplitOsc133Active = $true
        $global:__AgentSplitOsc133Started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      }
      if ($global:__AgentSplitPrevHistoryHandler) {
        try {
          if ($global:__AgentSplitPrevHistoryHandler -is [scriptblock]) {
            return & $global:__AgentSplitPrevHistoryHandler $line
          }
          return $global:__AgentSplitPrevHistoryHandler.Invoke($line)
        } catch {}
      }
      return $true
    }
    $__agentSplitHistoryHook = $true
  }
} catch { $__agentSplitHistoryHook = $false }
if (-not $__agentSplitHistoryHook) {
  if (Get-Command Set-PSReadLineKeyHandler -ErrorAction SilentlyContinue) {
    $__agentSplitEnter = $null
    try { $__agentSplitEnter = Get-PSReadLineKeyHandler -Key Enter -ErrorAction SilentlyContinue } catch {}
    if (-not $__agentSplitEnter -or $__agentSplitEnter.Function -eq 'AcceptLine') {
      Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
        $line = $null; $cursor = $null
        [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
        if ($line -and $line.Trim().Length -gt 0) {
          [Console]::Write($global:__AgentSplitOsc133Esc + ']133;C' + $global:__AgentSplitOsc133Bel)
          $global:__AgentSplitOsc133Active = $true
          $global:__AgentSplitOsc133Started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        }
        [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      }
    }
  } elseif ($Host.UI -and $Host.UI.RawUI -and [Environment]::UserInteractive) {
    function global:PSConsoleHostReadLine {
      $line = $Host.UI.ReadLine()
      if ($line -and $line.Trim().Length -gt 0) {
        [Console]::Write($global:__AgentSplitOsc133Esc + ']133;C' + $global:__AgentSplitOsc133Bel)
        $global:__AgentSplitOsc133Active = $true
        $global:__AgentSplitOsc133Started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      }
      return $line
    }
  }
}
`;

const POSIX_SCRIPT = `# AgentSplit OSC 133 shell integration for bash and zsh.
if [ -n "\${AGENTSPLIT_OSC133_INSTALLED:-}" ]; then return 0 2>/dev/null || exit 0; fi
AGENTSPLIT_OSC133_INSTALLED=1
__agentsplit_osc133() { printf '\\033]133;%s\\007' "$1"; }
__agentsplit_osc7() {
  local p="\${PWD:-}"
  if [ -z "$p" ]; then return 0; fi
  if [ -n "\${MSYSTEM:-}" ] && command -v cygpath >/dev/null 2>&1; then
    p="$(cygpath -m "$p" 2>/dev/null || printf '%s' "$p")"
  fi
  case "$p" in
    /*) printf '\\033]7;file://localhost%s\\007' "$p" ;;
    *) printf '\\033]7;file:///%s\\007' "$p" ;;
  esac
}
if [ -n "\${ZSH_VERSION:-}" ]; then
  __agentsplit_osc133_precmd() { local code=$?; __agentsplit_osc133 "D;$code"; __agentsplit_osc133 A; __agentsplit_osc7; }
  __agentsplit_osc133_preexec() { __agentsplit_osc133 C; }
  autoload -Uz add-zsh-hook 2>/dev/null
  add-zsh-hook precmd __agentsplit_osc133_precmd 2>/dev/null
  add-zsh-hook preexec __agentsplit_osc133_preexec 2>/dev/null
  PROMPT="\${PROMPT}"$'\\033]133;B\\007'
elif [ -n "\${BASH_VERSION:-}" ]; then
  __agentsplit_osc133_precmd() { local code=$?; __agentsplit_osc133 "D;$code"; __agentsplit_osc133 A; __agentsplit_osc7; }
  case "\${PROMPT_COMMAND:-}" in *__agentsplit_osc133_precmd*) ;; *) PROMPT_COMMAND="__agentsplit_osc133_precmd\${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;; esac
  case "\${PS0:-}" in *133\\;C*) ;; *) PS0="\${PS0:-}"$'\\033]133;C\\007' ;; esac
  PS1="\${PS1}"$'\\033]133;B\\007'
fi
`;
const FISH_SCRIPT = `# AgentSplit OSC 133 integration for fish.
if functions -q fish_prompt
    functions --copy fish_prompt __agentsplit_original_fish_prompt
else
    function __agentsplit_original_fish_prompt
        printf '%s> ' (prompt_pwd)
    end
end
function __agentsplit_osc7
    set -l p "$PWD"
    if type -q cygpath
        set p (cygpath -m "$PWD" 2>/dev/null)
        if test (count $p) -eq 0
            set p "$PWD"
        end
    end
    if string match -q '/*' -- "$p"
        printf '\\033]7;file://localhost%s\\007' "$p"
    else
        printf '\\033]7;file:///%s\\007' "$p"
    end
end
function fish_prompt
    __agentsplit_osc7
    printf '\\033]133;A\\007'
    __agentsplit_original_fish_prompt
    printf '\\033]133;B\\007'
end
function __agentsplit_preexec --on-event fish_preexec
    printf '\\033]133;C\\007'
end
function __agentsplit_postexec --on-event fish_postexec
    printf '\\033]133;D;%s\\007' $status
end
`;
const BASH_BOOTSTRAP = `# Interactive non-login bash loads ~/.bashrc. Fall back to the login profile
# chain only when ~/.bashrc does not exist so profile-only setups still work.
if [ -r "$HOME/.bashrc" ]; then
  . "$HOME/.bashrc"
else
  if [ -r /etc/profile ]; then . /etc/profile; fi
  if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
  elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
  elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"
  fi
fi
if [ -r "\${AGENTSPLIT_OSC133_SCRIPT:-}" ]; then . "$AGENTSPLIT_OSC133_SCRIPT"; fi
`;
const ZSH_ZSHENV = `__agentsplit_zdot="\${AGENTSPLIT_ZDOTDIR_BASE:-$HOME}"
if [ -r "$__agentsplit_zdot/.zshenv" ]; then . "$__agentsplit_zdot/.zshenv"; fi
unset __agentsplit_zdot
`;
const ZSH_ZPROFILE = `__agentsplit_zdot="\${AGENTSPLIT_ZDOTDIR_BASE:-$HOME}"
if [ -r "$__agentsplit_zdot/.zprofile" ]; then . "$__agentsplit_zdot/.zprofile"; fi
unset __agentsplit_zdot
`;
const ZSH_ZSHRC = `__agentsplit_zdot="\${AGENTSPLIT_ZDOTDIR_BASE:-$HOME}"
if [ -r "$__agentsplit_zdot/.zshrc" ]; then . "$__agentsplit_zdot/.zshrc"; fi
unset __agentsplit_zdot
if [ -r "\${AGENTSPLIT_OSC133_SCRIPT:-}" ]; then . "$AGENTSPLIT_OSC133_SCRIPT"; fi
`;
const CLINK_SCRIPT = `-- AgentSplit OSC 133 prompt integration for Clink / cmd. [agentsplit-managed]
if not clink or not clink.promptfilter or not clink.onendedit then return end
local esc, bel, active = string.char(27), string.char(7), false
local function osc(payload) return esc .. ']133;' .. payload .. bel end
local function cwd_uri()
  local p = os.getcwd and os.getcwd() or ''
  if not p or p == '' then return nil end
  p = p:gsub('\\\\', '/')
  if p:match('^%a:/') then return 'file:///' .. p end
  if p:sub(1, 1) == '/' then return 'file://localhost' .. p end
  return 'file:///' .. p
end
local prompt = clink.promptfilter(80)
function prompt:filter(text)
  local prefix = ''
  if active then
    local code = 0
    if os.geterrorlevel then local ok, value = pcall(os.geterrorlevel); if ok then code = tonumber(value) or 0 end end
    prefix, active = osc('D;' .. tostring(code)), false
  end
  local cwd = cwd_uri()
  return prefix .. (cwd and osc('7;' .. cwd) or '') .. osc('A') .. text .. osc('B')
end
clink.onendedit(function(line) if line and line:match('%S') then clink.print(osc('C'), NONL); active = true end end)
`;
const SCRIPTS = [
  { name: 'agentsplit-powershell.ps1', content: POWERSHELL_SCRIPT },
  { name: 'agentsplit-posix.sh', content: POSIX_SCRIPT },
  { name: 'agentsplit-fish.fish', content: FISH_SCRIPT },
];
export function ensureShellIntegrationScripts(configDir) {
  const base = configDir || path.join(os.homedir(), '.agentsplit');
  const dir = path.join(base, 'shell-integration');
  const files = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    const writeIfChanged = (target, content) => {
      let current = '';
      try { current = fs.readFileSync(target, 'utf8'); } catch {}
      if (current !== content) writeFileAtomicSync(target, content, { encoding: 'utf8' });
      return target;
    };
    for (const script of SCRIPTS) files.push(writeIfChanged(path.join(dir, script.name), script.content));
    const bashBootstrap = writeIfChanged(path.join(dir, 'agentsplit-bash-bootstrap.sh'), BASH_BOOTSTRAP);
    const zshDir = path.join(dir, 'zsh'); fs.mkdirSync(zshDir, { recursive: true });
    writeIfChanged(path.join(zshDir, '.zshenv'), ZSH_ZSHENV);
    writeIfChanged(path.join(zshDir, '.zprofile'), ZSH_ZPROFILE);
    writeIfChanged(path.join(zshDir, '.zshrc'), ZSH_ZSHRC);
    const clinkScript = writeIfChanged(path.join(dir, 'agentsplit-clink.lua'), CLINK_SCRIPT);
    return { dir, files, bashBootstrap, zshDir, clinkScript, fishScript: path.join(dir, 'agentsplit-fish.fish') };
  } catch { return { dir: '', files: [], bashBootstrap: '', zshDir: '', clinkScript: '', fishScript: '' }; }
}
export function clinkScriptDirectory(env = process.env, home = os.homedir()) {
  const profile = String(env.CLINK_PROFILE || '').trim();
  if (profile) return path.resolve(profile);
  const base = env.LOCALAPPDATA ? path.resolve(env.LOCALAPPDATA) : path.join(env.USERPROFILE || home, 'AppData', 'Local');
  return path.join(base, 'clink');
}
export function detectClink({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const candidates = [
    env.AGENTSPLIT_CLINK,
    env.CLINK_PATH,
    env.USERPROFILE && path.join(env.USERPROFILE, 'scoop', 'apps', 'clink', 'current', 'clink.bat'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Clink', 'clink.bat'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'clink', 'clink.bat'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Clink', 'clink.bat'),
    path.join(home, 'scoop', 'apps', 'clink', 'current', 'clink.bat'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  if (platform === 'win32') {
    for (const name of ['clink.bat', 'clink.cmd', 'clink.exe']) {
      try {
        const found = findExecutable(name, { env, platform });
        if (found) return path.resolve(found);
      } catch {
        // keep looking
      }
    }
  }
  return '';
}
const clinkAutorunCache = new Map();

/**
 * True when Clink's cmd AutoRun entry is already configured, in which case a
 * plain `cmd.exe` pane loads Clink (and our profile Lua script) by itself.
 */
export function isClinkAutorunActive(launcher, { env = process.env, platform = process.platform, run = execFileSync } = {}) {
  if (!launcher || (platform !== 'win32' && env.AGENTSPLIT_FORCE_CLINK !== '1')) return false;
  const useCache = run === execFileSync;
  const key = `${path.resolve(launcher)}:${env.ComSpec || 'cmd.exe'}`;
  const cached = useCache ? clinkAutorunCache.get(key) : null;
  if (cached && Date.now() - cached.at < 10000) return cached.active;
  let active = false;
  try {
    const comspec = env.ComSpec || 'cmd.exe';
    const output = run(
      comspec,
      ['/D', '/C', 'call %AGENTSPLIT_CLINK_LAUNCHER% autorun show'],
      {
        encoding: 'utf8',
        timeout: 1800,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, AGENTSPLIT_CLINK_LAUNCHER: `"${String(launcher).replace(/"/g, '')}"` },
      },
    );
    active = /inject\s+--autorun/i.test(String(output || ''));
  } catch (err) {
    active = /inject\s+--autorun/i.test(String(err?.stdout || ''));
  }
  if (useCache) clinkAutorunCache.set(key, { at: Date.now(), active });
  return active;
}

export function syncClinkUserScript({ enabled = true, env = process.env, home = os.homedir() } = {}) {
  if (process.platform !== 'win32' && env.AGENTSPLIT_FORCE_CLINK !== '1') return '';
  const dir = clinkScriptDirectory(env, home), target = path.join(dir, 'agentsplit-osc133.lua');
  if (!enabled) {
    try { const current = fs.readFileSync(target, 'utf8'); if (current.includes('[agentsplit-managed]')) fs.rmSync(target, { force: true }); } catch {}
    return '';
  }
  try {
    if (!fs.existsSync(dir)) return '';
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    if (current !== CLINK_SCRIPT) writeFileAtomicSync(target, CLINK_SCRIPT, { encoding: 'utf8' });
    return target;
  } catch { return ''; }
}
