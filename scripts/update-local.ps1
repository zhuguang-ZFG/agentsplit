param([switch]$Rollback, [switch]$BuildOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $root
try {
  $links = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'AgentSplit.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'AgentSplit.lnk')
  )
  $shell = New-Object -ComObject WScript.Shell
  $backupRoot = Join-Path $root 'tmp/local-shortcuts'
  if ($Rollback) {
    $previous = Get-ChildItem -LiteralPath $backupRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
    if (!$previous) { throw 'No shortcut backup found' }
    foreach ($i in 0,1) {
      $source = Join-Path $previous.FullName "$i.lnk"
      if (!(Test-Path -LiteralPath $source)) { throw 'Incomplete shortcut backup' }
      if (!(Test-Path -LiteralPath $shell.CreateShortcut($source).TargetPath)) { throw 'Previous executable is missing' }
    }
    foreach ($i in 0,1) { Copy-Item -LiteralPath (Join-Path $previous.FullName "$i.lnk") -Destination $links[$i] -Force }
    return
  }
  $commit = git rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or $commit -notmatch '^[a-f0-9]{40}$') { throw 'Missing Git commit' }
  $changes = git status --porcelain -- bin electron src public manifests assets package.json package-lock.json
  if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Commit runtime changes before packaging' }
  $short = $commit.Substring(0,7)
  $version = (Get-Content package.json -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $dir = Join-Path $root "release/win-unpacked-$version-$short"
  if (!(Test-Path -LiteralPath $dir)) {
    $stage = 'release/build-' + [guid]::NewGuid().ToString('N')
    $when = [DateTime]::UtcNow.ToString('o')
    $stagedUpdates = @()
    $magpieRoot = Join-Path $root 'assets/magpie'
    New-Item -ItemType Directory -Path (Join-Path $root 'tmp') -Force | Out-Null
    if (Test-Path -LiteralPath $magpieRoot) {
      Get-ChildItem -LiteralPath $magpieRoot -Recurse -Directory -Filter '.magpie-update' -Force -ErrorAction SilentlyContinue | ForEach-Object {
        $source = $_.FullName
        $target = Join-Path $root ('tmp/magpie-update-' + [guid]::NewGuid().ToString('N'))
        Move-Item -LiteralPath $source -Destination $target
        $stagedUpdates += [pscustomobject]@{ Source = $source; Target = $target }
      }
    }
    try {
      npm.cmd run pack -- "--config.directories.output=$stage" "--config.extraMetadata.buildCommit=$commit" "--config.extraMetadata.builtAt=$when"
      if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }
    } finally {
      foreach ($item in $stagedUpdates) {
        if (Test-Path -LiteralPath $item.Target) {
          New-Item -ItemType Directory -Path (Split-Path -Parent $item.Source) -Force | Out-Null
          Move-Item -LiteralPath $item.Target -Destination $item.Source -Force
        }
      }
    }
    Move-Item -LiteralPath (Join-Path $stage 'win-unpacked') -Destination $dir
  }
  $exe = Join-Path $dir 'AgentSplit.exe'
  node scripts/verify-local-build.mjs $dir
  if ($LASTEXITCODE -ne 0) { throw 'Build verification failed' }
  node scripts/ui-smoke.mjs $exe
  if ($LASTEXITCODE -ne 0) { throw 'UI verification failed' }
  if ($BuildOnly) { return }
  $backup = Join-Path $backupRoot ((Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + $short)
  New-Item -ItemType Directory -Path $backup -Force | Out-Null
  foreach ($i in 0,1) { Copy-Item -LiteralPath $links[$i] -Destination (Join-Path $backup "$i.lnk") }
  try {
    foreach ($link in $links) {
      $shortcut = $shell.CreateShortcut($link)
      $shortcut.TargetPath = $exe
      $shortcut.WorkingDirectory = $dir
      $shortcut.IconLocation = "$exe,0"
      $shortcut.Save()
      $actual = $shell.CreateShortcut($link)
      if ($actual.TargetPath -ne $exe -or $actual.WorkingDirectory -ne $dir -or $actual.IconLocation -ne "$exe,0") { throw "Shortcut mismatch: $link" }
      Write-Output "$link => $exe"
    }
  } catch {
    foreach ($i in 0,1) { Copy-Item -LiteralPath (Join-Path $backup "$i.lnk") -Destination $links[$i] -Force }
    throw
  }
  Write-Output "Backup: $backup"
} finally { Pop-Location }
