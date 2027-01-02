<#
.SYNOPSIS
  随时查看 agent-lead-mcp 编排器进度、实时监控或紧急停止在途任务。

.EXAMPLE
  .\launchers\dsh-ctl.ps1 status -All
  .\launchers\dsh-ctl.ps1 status -Codex
  .\launchers\dsh-ctl.ps1 status -OpenCode
  .\launchers\dsh-ctl.ps1 watch -Codex
  .\launchers\dsh-ctl.ps1 cancel task-xxxxxxxxxxxx -OpenCode
  .\launchers\dsh-ctl.ps1 log task-xxxxxxxxxxxx -Codex
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('status', 'watch', 'cancel', 'log')]
  [string]$Action = 'status',

  [Parameter(Position = 1)]
  [string]$TaskId = '',

  [switch]$All,
  [switch]$Codex,
  [switch]$OpenCode,
  [switch]$Dsh
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ctl = Join-Path $root 'src\ctl.mjs'
$workerArgs = @()
if ($Codex) { $workerArgs += '--codex' }
elseif ($OpenCode) { $workerArgs += '--opencode' }
elseif ($Dsh) { $workerArgs += '--dsh' }

$extraArgs = @()
if ($All -and $Action -eq 'status') { $extraArgs += '--all' }

if ($TaskId) {
  & node $ctl @workerArgs $Action $TaskId @extraArgs
} else {
  & node $ctl @workerArgs $Action @extraArgs
}
exit $LASTEXITCODE
