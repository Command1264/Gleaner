<#
.SYNOPSIS
  （已廢止，下一個版本移除）舊的命令；現在直接執行跨平台的 scripts/vault-key.ts（#2）。只由使用者在自己的電腦上執行。

.DESCRIPTION
  新的用法：node scripts/vault-key.ts（在終端機執行，密碼輸入時不顯示）。說明見 scripts/vault-key.ts 開頭。
#>
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'vault-key.ts')
exit $LASTEXITCODE
