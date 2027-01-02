<#
.SYNOPSIS
  可选的 Google Antigravity CLI 独立启动入口（搭配 agent-lead-mcp 使用）。

.EXAMPLE
  # 在当前项目目录启动交互式主控终端
  .\launchers\gemini-lead.ps1

  # 指定项目目录并直接给出自然语言目标
  .\launchers\gemini-lead.ps1 -Project "<project-root>" -Goal "运行测试并修复失败用例"

  # 非交互单次执行
  .\launchers\gemini-lead.ps1 -Project "<project-root>" -Goal "修复登录校验 bug 并跑通测试" -NonInteractive

  # 检查环境健康度
  .\launchers\gemini-lead.ps1 -Check
#>
[CmdletBinding()]
param(
  [string]$Project = (Get-Location).ProviderPath,
  [string]$Goal = '',
  [string]$Model = '',
  [ValidateSet('', 'auto', 'accept-edits', 'plan')]
  [string]$Mode = '',
  [switch]$NonInteractive,
  [switch]$Continue,
  [string]$Resume = '',
  [switch]$Check,
  [string]$Proxy = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
$agy = if ($agyCmd) { $agyCmd.Source } else { Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe' }

if (-not (Test-Path -LiteralPath $agy)) {
  throw "未找到 Antigravity CLI（agy）。请先安装 agy 或确认已加入 PATH。"
}

if ($Proxy) {
  $env:HTTP_PROXY = $Proxy
  $env:HTTPS_PROXY = $Proxy
  if ($Proxy -match '^https?://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}/?$') {
    $env:AGENT_LEAD_SANDBOX_PROXY = $Proxy
  }
  $env:NO_PROXY = '127.0.0.1,localhost,::1'
}

if ($Check) {
  $checkExit = 0
  Write-Host '=== 1. Antigravity CLI 版本 ===' -ForegroundColor Cyan
  & $agy --version
  if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  Write-Host "`n=== 2. 插件与 MCP 服务状态 ===" -ForegroundColor Cyan
  & $agy plugin list
  if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  & $agy mcp list
  if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  Write-Host "`n=== 3. 环境体检（doctor） ===" -ForegroundColor Cyan
  node (Join-Path $root 'scripts\doctor.mjs')
  if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  Write-Host "`n=== 4. 编排器状态 ===" -ForegroundColor Cyan
  node (Join-Path $root 'src\ctl.mjs') --codex status
  if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  # 与 src/config.mjs 的 resolveAcpMode 保持一致：显式 ACP 模式优先于 *_ENABLE_DSH
  $acpMode = if ($env:AGENT_LEAD_ACP) { $env:AGENT_LEAD_ACP.Trim().ToLower() }
    elseif ($env:GEMINI_LEAD_ACP) { $env:GEMINI_LEAD_ACP.Trim().ToLower() }
    elseif ($env:AGENT_LEAD_ENABLE_DSH -eq '1' -or $env:GEMINI_LEAD_ENABLE_DSH -eq '1') { 'dsh' }
    else { 'none' }
  if ($acpMode -eq 'opencode') {
    node (Join-Path $root 'src\ctl.mjs') --opencode status
    if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  } elseif ($acpMode -eq 'dsh') {
    node (Join-Path $root 'src\ctl.mjs') --dsh status
    if ($LASTEXITCODE -ne 0) { $checkExit = 1 }
  }
  exit $checkExit
}

$resolvedProject = (Resolve-Path -LiteralPath $Project).ProviderPath
if (-not (Test-Path -LiteralPath $resolvedProject -PathType Container)) {
  throw "项目目录不存在：$resolvedProject"
}

$agyArgs = @()
if ($Model) {
  $agyArgs += @('--model', $Model)
}
if ($Mode) {
  $agyArgs += @('--mode', $Mode)
}
if ($Continue) {
  $agyArgs += '--continue'
} elseif ($Resume) {
  $agyArgs += @('--resume', $Resume)
}

if ($Goal) {
  if ($NonInteractive) {
    $dispatchPermissions = Join-Path $PSScriptRoot 'dispatch-permissions.json'
    $agyArgs += @('--settings', $dispatchPermissions, '-p', $Goal)
  } else {
    $agyArgs += @('-i', $Goal)
  }
}

Push-Location -LiteralPath $resolvedProject
try {
  $modeLabel = if ($Mode) { $Mode } else { 'default' }
  $modelLabel = if ($Model) { $Model } else { 'native-default' }
  Write-Host "启动 agent-lead-mcp 主控会话 | 项目: $resolvedProject | 模型: $modelLabel | 模式: $modeLabel" -ForegroundColor Green
  & $agy @agyArgs
  $code = $LASTEXITCODE
} finally {
  Pop-Location
}
exit $code
