param (
  [Parameter(Mandatory)]
  [ValidatePattern('^[a-p]{32}$')]
  [string] $ExtensionId,
  [ValidateSet('Brave', 'Chrome', 'Edge')]
  [string] $Browser = 'Brave',
  [string] $ServiceDirectory = (Join-Path $env:LOCALAPPDATA 'Augur/service')
)

$ErrorActionPreference = 'Stop'
$name = 'com.augur.browser'
$directory = (Resolve-Path -LiteralPath $ServiceDirectory).Path
$hostPath = Join-Path $directory 'augur-browser-host.exe'
if (!(Test-Path -LiteralPath $hostPath -PathType Leaf) -or
    !(Test-Path -LiteralPath (Join-Path $directory 'browser-native.mjs') -PathType Leaf)) {
  throw 'Install an Augur build that includes the Chromium browser host.'
}

$registrationDirectory = Join-Path (Split-Path -Parent $directory) 'browser-hosts'
New-Item -Path $registrationDirectory -ItemType Directory -Force | Out-Null
$manifestPath = Join-Path $registrationDirectory "$name-$Browser.json"
$vendor = @{
  Brave = 'BraveSoftware/Brave-Browser'
  Chrome = 'Google/Chrome'
  Edge = 'Microsoft/Edge'
}[$Browser]
$regPath = "HKCU:/Software/$vendor/NativeMessagingHosts/$name"
$manifest = @{
  name = $name
  description = 'Augur Browser'
  path = $hostPath
  type = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifest | ConvertTo-Json | Set-Content -LiteralPath $manifestPath -Encoding utf8NoBOM
New-Item -Path $regPath -Force | Out-Null
Set-Item -LiteralPath $regPath -Value $manifestPath
$extensionPath = Join-Path (Split-Path -Parent $directory) 'browser-extension/manifest.json'
if (Test-Path -LiteralPath $extensionPath -PathType Leaf) {
  @{ origin = "chrome-extension://$ExtensionId/" } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $registrationDirectory 'managed-extension.json') -Encoding utf8NoBOM
}
Write-Output "Registered the Augur browser host for $Browser."
