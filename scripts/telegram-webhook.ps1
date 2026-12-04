<#
.SYNOPSIS
  （已廢止，下一個版本移除）舊的 webhook 命令；現在只把參數轉給跨平台的 scripts/telegram-webhook.ts（#2）。只能由使用者執行。

.DESCRIPTION
  新的用法：node scripts/telegram-webhook.ts --info | --set --url <網址> [--allow-pending] | --remove [--secrets-file <路徑>]。
  說明見 scripts/telegram-webhook.ts 開頭。
#>
param(
  [switch]$Info,
  [switch]$Set,
  [switch]$Remove,
  [string]$Url,
  [switch]$AllowPending,
  [string]$SecretsFile
)
$ErrorActionPreference = 'Stop'
$forward = @()
if ($Info) { $forward += '--info' }
if ($Set) { $forward += '--set' }
if ($Remove) { $forward += '--remove' }
if ($PSBoundParameters.ContainsKey('Url')) { $forward += @('--url', $Url) }
if ($AllowPending) { $forward += '--allow-pending' }
if ($PSBoundParameters.ContainsKey('SecretsFile')) { $forward += @('--secrets-file', $SecretsFile) }
& node (Join-Path $PSScriptRoot 'telegram-webhook.ts') @forward
exit $LASTEXITCODE
