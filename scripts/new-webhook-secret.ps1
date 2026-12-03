<#
.SYNOPSIS
  產生 Telegram webhook secret，寫進 repo 外的憑證檔。由使用者執行；畫面上不顯示 secret。

.DESCRIPTION
  Telegram 的 webhook secret 不是向 Telegram 申請的，而是自己產生的隨機字串：
  設定 webhook（setWebhook 的 secret_token）時交給 Telegram，之後 Telegram 每次推送更新都會在
  X-Telegram-Bot-Api-Secret-Token 標頭帶上它，Worker 比對相同才接受。
  規格：1–256 字元，只能用 A-Z a-z 0-9 _ -（https://core.telegram.org/bots/api#setwebhook，2026-11-24 查證）。

  本腳本用作業系統的密碼學亂數產生 32 bytes，轉成 43 字元的 base64url（只含 A-Z a-z 0-9 _ -），
  取代憑證檔裡的 TELEGRAM_WEBHOOK_SECRET 那一行（沒有就新增）。其他行原樣保留。

.PARAMETER SecretsFile
  憑證檔路徑。預設 <專案資料夾>\secrets\gleaner.env（與 scripts/dev.ps1 相同）。

.PARAMETER Force
  憑證檔已經有非空的 TELEGRAM_WEBHOOK_SECRET 時，仍然換成新的。webhook 已設定時，換完要重新執行
  scripts/telegram-webhook.ps1 -Set，否則 Telegram 送來的請求會被 Worker 拒絕（401）。
#>
param(
  [string]$SecretsFile,
  [switch]$Force
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $SecretsFile) {
  $projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
  $commonDir = git -C $projectRoot rev-parse --path-format=absolute --git-common-dir 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $commonDir) { throw '找不到 Git repository，請用 -SecretsFile 指定憑證檔。' }
  $SecretsFile = Join-Path (Split-Path -Parent (Split-Path -Parent $commonDir)) 'secrets\gleaner.env'
}
if (-not (Test-Path -LiteralPath $SecretsFile -PathType Leaf)) { throw "找不到憑證檔：$SecretsFile" }

$lines = [IO.File]::ReadAllLines($SecretsFile)
$pattern = '^\s*(?:export\s+)?TELEGRAM_WEBHOOK_SECRET\s*=(.*)$'
$existing = @($lines | Where-Object { $_ -match $pattern } | ForEach-Object { ([regex]::Match($_, $pattern)).Groups[1].Value.Trim() } |
  Where-Object { $_ -ne '' -and $_ -ne '""' -and $_ -ne "''" })
if ($existing.Count -and -not $Force) {
  Write-Host '憑證檔已經有 TELEGRAM_WEBHOOK_SECRET，沒有變更。要換新的請加 -Force。'
  exit 0
}

$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
$secret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')

$kept = @($lines | Where-Object { $_ -notmatch $pattern })
$kept += "TELEGRAM_WEBHOOK_SECRET=$secret"
# UTF-8 無 BOM，Windows PowerShell 5.1 與 PowerShell 7 都一樣。
[IO.File]::WriteAllLines($SecretsFile, [string[]]$kept, (New-Object Text.UTF8Encoding $false))
$secret = $null
Write-Host "已寫入 TELEGRAM_WEBHOOK_SECRET（43 字元，不顯示）到 $SecretsFile"
