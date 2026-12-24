[CmdletBinding()]
param(
  [Parameter(Mandatory)]
  [string] $Revision,
  [string] $Bundle = (Join-Path $PSScriptRoot '../dist/service'),
  [string] $InstallRoot = (Join-Path $env:LOCALAPPDATA 'AugurCodexBackup'),
  [string] $AugurRuntime = (Join-Path $env:LOCALAPPDATA 'Augur/service'),
  [switch] $Register
)

$ErrorActionPreference = 'Stop'
if ($Revision -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$') {
  throw 'Specify a version or commit ID for the backup bundle.'
}

$source = (Resolve-Path -LiteralPath $Bundle).Path
$runtime = (Resolve-Path -LiteralPath $AugurRuntime).Path
$destination = Join-Path ([IO.Path]::GetFullPath($InstallRoot)) $Revision
$files = [ordered] @{
  'codex-provider.mjs' = (Join-Path $source 'codex-provider.mjs')
  'gateway-call.mjs' = (Join-Path $source 'gateway-call.mjs')
  'augur-node.exe' = (Join-Path $runtime 'augur-node.exe')
  'credread.exe' = (Join-Path $runtime 'credread.exe')
  'Start-AugurBackup.ps1' = (Join-Path $PSScriptRoot 'Start-AugurBackup.ps1')
}

foreach ($path in $files.Values) {
  if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "File missing from the Augur bundle or runtime: $path" }
}
New-Item -ItemType Directory -Path $destination -Force | Out-Null
foreach ($name in $files.Keys) {
  $target = Join-Path $destination $name
  if (Test-Path -LiteralPath $target) {
    if ((Get-FileHash -LiteralPath $files[$name]).Hash -ne (Get-FileHash -LiteralPath $target).Hash) {
      throw 'The installed revision already contains different files. Install with a new revision ID.'
    }
  } else {
    Copy-Item -LiteralPath $files[$name] -Destination $target
  }
}
$versionFile = Join-Path $destination 'VERSION'
if (!(Test-Path -LiteralPath $versionFile)) { Set-Content -LiteralPath $versionFile -Value $Revision -Encoding ascii }
if ($Register) {
  & (Join-Path $destination 'augur-node.exe') (Join-Path $destination 'codex-provider.mjs') register
  if ($LASTEXITCODE -ne 0) { throw 'Codex Backup registration failed.' }
}
Write-Output $destination
