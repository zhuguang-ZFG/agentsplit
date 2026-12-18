import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const POWERSHELL_SCRIPT = `# AgentSplit OSC 133 shell integration for PowerShell.
# Dot-source from $PROFILE, then restart the shell:
#   . "$env:USERPROFILE\\.agentsplit\\shell-integration\\agentsplit-powershell.ps1"
if ($global:__AgentSplitOsc133Installed) { return }
$global:__AgentSplitOsc133Installed = $true
$global:__AgentSplitOsc133Esc = [string][char]27
$global:__AgentSplitOsc133Bel = [string][char]7
$global:__AgentSplitOsc133Active = $false
$global:__AgentSplitOsc133Started = $null

if (-not (Test-Path Function:\\__AgentSplitOsc133OriginalPrompt)) {
  $function:__AgentSplitOsc133OriginalPrompt = $function:prompt
}

function global:__AgentSplitOsc133Precmd {
  $code = 0
  if (-not $?) {
    if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { $code = $LASTEXITCODE } else { $code = 1 }
  }
  if ($global:__AgentSplitOsc133Active) {
    [Console]::Write($global:__AgentSplitOsc133Esc + ']133;D;' + $code + $global:__AgentSplitOsc133Bel)
    $global:__AgentSplitOsc133Active = $false
    $global:__AgentSplitOsc133Started = $null
  }
}

function global:prompt {
  __AgentSplitOsc133Precmd
  $basePrompt = [string](& $global:__AgentSplitOsc133OriginalPrompt)
  return $global:__AgentSplitOsc133Esc + ']133;A' + $global:__AgentSplitOsc133Bel + $basePrompt + $global:__AgentSplitOsc133Esc + ']133;B' + $global:__AgentSplitOsc133Bel
}

try {
  Import-Module PSReadLine -ErrorAction SilentlyContinue | Out-Null
} catch {
  # PSReadLine is optional; prompt marks still work without command start/end hooks.
}

if (Get-Command Set-PSReadLineKeyHandler -ErrorAction SilentlyContinue) {
  Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
    $line = $null
    $cursor = $null
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
    if ($line -and $line.Trim().Length -gt 0) {
      [Console]::Write($global:__AgentSplitOsc133Esc + ']133;C' + $global:__AgentSplitOsc133Bel)
      $global:__AgentSplitOsc133Active = $true
      $global:__AgentSplitOsc133Started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
  }
}
`;

const POSIX_SCRIPT = `# AgentSplit OSC 133 shell integration for bash and zsh.
# Source from ~/.bashrc or ~/.zshrc, then restart the shell:
#   . "$HOME/.agentsplit/shell-integration/agentsplit-posix.sh"
if [ -n "\${AGENTSPLIT_OSC133_INSTALLED:-}" ]; then
  return 0 2>/dev/null || exit 0
fi
AGENTSPLIT_OSC133_INSTALLED=1

__agentsplit_osc133() {
  printf '\\033]133;%s\\007' "$1"
}

if [ -n "\${ZSH_VERSION:-}" ]; then
  __agentsplit_osc133_precmd() {
    local code=$?
    __agentsplit_osc133 "D;$code"
    __agentsplit_osc133 A
  }
  __agentsplit_osc133_preexec() {
    __agentsplit_osc133 C
  }
  autoload -Uz add-zsh-hook 2>/dev/null
  add-zsh-hook precmd __agentsplit_osc133_precmd 2>/dev/null
  add-zsh-hook preexec __agentsplit_osc133_preexec 2>/dev/null
  PROMPT="\${PROMPT}"$'\\033]133;B\\007'
elif [ -n "\${BASH_VERSION:-}" ]; then
  __agentsplit_osc133_precmd() {
    local code=$?
    __agentsplit_osc133 "D;$code"
    __agentsplit_osc133 A
  }
  case "\${PROMPT_COMMAND:-}" in
    *__agentsplit_osc133_precmd*) ;;
    *) PROMPT_COMMAND="__agentsplit_osc133_precmd\${PROMPT_COMMAND:+; \$PROMPT_COMMAND}" ;;
  esac
  case "\${PS0:-}" in
    *133\\;C*) ;;
    *) PS0="\${PS0:-}"$'\\033]133;C\\007' ;;
  esac
  PS1="\${PS1}"$'\\033]133;B\\007'
fi
`;

const SCRIPTS = [
  { name: 'agentsplit-powershell.ps1', content: POWERSHELL_SCRIPT },
  { name: 'agentsplit-posix.sh', content: POSIX_SCRIPT },
];

/**
 * Materialize optional OSC 133 shell integration snippets under
 * <configDir>/shell-integration so users can source them from shell profiles.
 * AgentSplit never edits shell profiles or auto-injects these scripts.
 */
export function ensureShellIntegrationScripts(configDir) {
  const base = configDir || path.join(os.homedir(), '.agentsplit');
  const dir = path.join(base, 'shell-integration');
  const files = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const script of SCRIPTS) {
      const target = path.join(dir, script.name);
      let current = '';
      try {
        current = fs.readFileSync(target, 'utf8');
      } catch {
        // not written yet
      }
      if (current !== script.content) fs.writeFileSync(target, script.content, 'utf8');
      files.push(target);
    }
    return { dir, files };
  } catch {
    return { dir: '', files: [] };
  }
}
