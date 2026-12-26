[CmdletBinding(SupportsShouldProcess, DefaultParameterSetName = 'Fresh')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Last')]
  [switch] $ForkLast,
  [Parameter(Mandatory, ParameterSetName = 'Thread')]
  [guid] $ForkThread
)

$ErrorActionPreference = 'Stop'
$codexCommand = Get-Command codex -ErrorAction Stop
$codexArgs = @('--profile', 'augur-backup')
if ($ForkLast) {
  $codexArgs += @('fork', '--last')
} elseif ($PSCmdlet.ParameterSetName -eq 'Thread') {
  $codexArgs += @('fork', $ForkThread.ToString())
}
$action = if ($PSCmdlet.ParameterSetName -eq 'Fresh') { 'Start a fresh Codex thread' } else { 'Fork a Codex thread with its existing context' }
if ($PSCmdlet.ShouldProcess('Augur Backup', $action)) {
  & $codexCommand @codexArgs
  exit $LASTEXITCODE
}
