<#
.SYNOPSIS
  （已廢止，下一個版本移除）舊的部署命令；現在只把參數轉給跨平台的 scripts/deploy.ts（#2）。

.DESCRIPTION
  新的用法：node scripts/deploy.ts --dry-run --budget-reset-day 20（Windows、macOS、Linux 都一樣）。
  參數對照：-DryRun → --dry-run、-BudgetResetDay → --budget-reset-day、-Rollback -Version <ID> → --rollback --version <ID>，
  其他參數同樣改成小寫、用連字號分隔。說明見 scripts/deploy.ts 開頭與 docs/runbooks/install.md。
  其餘參數（例如 -Rollback 的 --message "原因"、-Login 的 --browser=false）原樣交給 wrangler。
#>
param(
  [string]$Config,
  [switch]$Login,
  [switch]$Versions,
  [switch]$Rollback,
  [string]$Version,
  [string]$NotionDataSource,
  [switch]$DryRun,
  [switch]$Classify,
  [switch]$AutoOrganize,
  [ValidateRange(0, 3)][int]$Lanes,
  [ValidateRange(1, 28)][int]$BudgetResetDay,
  [string]$CardsDataSource,
  [string]$VaultBase,
  [string]$SecretsFile,
  [string]$WorkerUrl
)
$ErrorActionPreference = 'Stop'
$map = [ordered]@{
  Config = '--config'; Login = '--login'; Versions = '--versions'; Rollback = '--rollback'; Version = '--version'
  NotionDataSource = '--notion-data-source'; DryRun = '--dry-run'; Classify = '--classify'; AutoOrganize = '--auto-organize'
  Lanes = '--lanes'; BudgetResetDay = '--budget-reset-day'; CardsDataSource = '--cards-data-source'; VaultBase = '--vault-base'
  SecretsFile = '--secrets-file'; WorkerUrl = '--worker-url'
}
$forward = @()
foreach ($name in $map.Keys) {
  if (-not $PSBoundParameters.ContainsKey($name)) { continue }
  $value = $PSBoundParameters[$name]
  if ($value -is [switch]) { if ($value) { $forward += $map[$name] } } else { $forward += @($map[$name], "$value") }
}
if ($args.Count) { $forward += @('--') + @($args) }
& node (Join-Path $PSScriptRoot 'deploy.ts') @forward
exit $LASTEXITCODE
