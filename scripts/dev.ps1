<#
.SYNOPSIS
  （已廢止，下一個版本移除）舊的本機開發命令；現在只把參數轉給跨平台的 scripts/dev.ts（#2）。

.DESCRIPTION
  新的用法：node scripts/dev.ts --check-only、node scripts/dev.ts --acceptance --acceptance-data-source <ID> --port 8799。
  參數對照：-CheckOnly → --check-only、-AcceptanceDataSource → --acceptance-data-source，其他同樣改成小寫、用連字號分隔。
  其餘參數（例如 --port 8788）原樣交給 wrangler dev。說明見 scripts/dev.ts 開頭。
#>
param(
  [string]$SecretsFile,
  [switch]$CheckOnly,
  [switch]$Acceptance,
  [string]$AcceptanceDataSource,
  [switch]$Classify,
  [switch]$UseClaude,
  [switch]$AutoOrganize,
  [string]$AcceptanceCardsDataSource
)
$ErrorActionPreference = 'Stop'
$map = [ordered]@{
  SecretsFile = '--secrets-file'; CheckOnly = '--check-only'; Acceptance = '--acceptance'
  AcceptanceDataSource = '--acceptance-data-source'; Classify = '--classify'; UseClaude = '--use-claude'
  AutoOrganize = '--auto-organize'; AcceptanceCardsDataSource = '--acceptance-cards-data-source'
}
$forward = @()
foreach ($name in $map.Keys) {
  if (-not $PSBoundParameters.ContainsKey($name)) { continue }
  $value = $PSBoundParameters[$name]
  if ($value -is [switch]) { if ($value) { $forward += $map[$name] } } else { $forward += @($map[$name], "$value") }
}
$rest = @($args | Where-Object { $_ -ne '--' })
if ($rest.Count) { $forward += @('--') + $rest }
& node (Join-Path $PSScriptRoot 'dev.ts') @forward
exit $LASTEXITCODE
