# AgentSplit OSC 133 shell integration for PowerShell.
if ($global:__AgentSplitOsc133Installed) { return }
$global:__AgentSplitOsc133Installed = $true
$global:__AgentSplitOsc133Esc = [string][char]27
$global:__AgentSplitOsc133Bel = [string][char]7
$global:__AgentSplitOsc133Active = $false
$global:__AgentSplitOsc133Started = $null
$global:__AgentSplitOsc133OriginalPrompt = $function:prompt
function global:__AgentSplitOsc133Precmd {
  param([bool]$Succeeded)
  $code = 0
  if (-not $Succeeded) {
    $code = if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 1 }
  }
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
    $path = $path -replace '\\', '/'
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
  $succeeded = $?
  __AgentSplitOsc133Precmd $succeeded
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
