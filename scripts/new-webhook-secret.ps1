<#
.SYNOPSIS
  （已廢止，下一個版本移除）舊的命令；現在只把參數轉給跨平台的 scripts/new-webhook-secret.ts（#2）。由使用者執行。

.DESCRIPTION
  新的用法：node scripts/new-webhook-secret.ts [--secrets-file <路徑>] [--force]。說明見 scripts/new-webhook-secret.ts 開頭。
#>
param(
  [string]$SecretsFile,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$forward = @()
if ($PSBoundParameters.ContainsKey('SecretsFile')) { $forward += @('--secrets-file', $SecretsFile) }
if ($Force) { $forward += '--force' }
& node (Join-Path $PSScriptRoot 'new-webhook-secret.ts') @forward
exit $LASTEXITCODE
