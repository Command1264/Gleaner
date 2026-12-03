<#
.SYNOPSIS
  查看、設定或移除正式 Bot 的 webhook。只能由使用者執行。

.DESCRIPTION
  AGENTS.md 禁止 Agent 對正式 Bot token 呼叫 setWebhook、deleteWebhook、getUpdates，所以這支腳本由使用者自己執行。
  腳本從 repo 外的憑證檔讀 TELEGRAM_BOT_TOKEN 與 TELEGRAM_WEBHOOK_SECRET，只印 webhook 狀態，不印 token 或 secret。
  官方文件：https://core.telegram.org/bots/api#setwebhook（2026-11-24 查證）。

  -Info    getWebhookInfo：目前的 webhook 網址、待送更新數、最近一次錯誤。
  -Set     setWebhook：url = -Url，secret_token = 憑證檔的 secret，allowed_updates = ["message", "edited_message", "callback_query"]（callback_query：自動整理的「復原」按鈕）
           （編輯過的訊息只用來提醒「編輯不會更新收件匣」），
           drop_pending_updates = false。設定前若還有待送的更新（舊 Bot 沒處理完）就停止，除非加 -AllowPending。
           設定 webhook 後，舊 Bot 的 getUpdates 會失效（兩者互斥）；先停止舊 Bot 再執行。
  -Remove  deleteWebhook，drop_pending_updates = false：保留還沒送出的更新，讓重新啟動的舊 Bot 收走。

.EXAMPLE
  pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Info
.EXAMPLE
  pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Set -Url https://gleaner.<子網域>.workers.dev/telegram/webhook
.EXAMPLE
  pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Remove
#>
param(
  [switch]$Info,
  [switch]$Set,
  [switch]$Remove,
  [string]$Url,
  [switch]$AllowPending,
  [string]$SecretsFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (@($Info, $Set, $Remove | Where-Object { $_ }).Count -ne 1) { throw '請指定 -Info、-Set 或 -Remove 其中一個。' }

if (-not $SecretsFile) {
  $projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
  $commonDir = git -C $projectRoot rev-parse --path-format=absolute --git-common-dir 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $commonDir) { throw '找不到 Git repository，請用 -SecretsFile 指定憑證檔。' }
  $SecretsFile = Join-Path (Split-Path -Parent (Split-Path -Parent $commonDir)) 'secrets\gleaner.env'
}
if (-not (Test-Path -LiteralPath $SecretsFile -PathType Leaf)) { throw "找不到憑證檔：$SecretsFile" }

$values = @{}
foreach ($line in [IO.File]::ReadAllLines($SecretsFile)) {
  if ($line -match '^\s*(?:export\s+)?(TELEGRAM_BOT_TOKEN|TELEGRAM_WEBHOOK_SECRET)\s*=(.*)$') {
    $v = $Matches[2].Trim()
    if ($v.Length -ge 2 -and (($v[0] -eq '"' -and $v[-1] -eq '"') -or ($v[0] -eq "'" -and $v[-1] -eq "'"))) { $v = $v.Substring(1, $v.Length - 2) }
    $values[$Matches[1]] = $v
  }
}
if (-not $values['TELEGRAM_BOT_TOKEN']) { throw '憑證檔缺少 TELEGRAM_BOT_TOKEN。' }

# 錯誤只顯示 Telegram 的說明與狀態碼；請求網址含 token，不顯示。
function Invoke-Telegram([string]$Method, [hashtable]$Body = @{}) {
  $uri = "https://api.telegram.org/bot$($values['TELEGRAM_BOT_TOKEN'])/$Method"
  try {
    $res = Invoke-RestMethod -Method Post -Uri $uri -ContentType 'application/json; charset=utf-8' `
      -Body ([Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Compress -Depth 4))) -MaximumRedirection 0 -TimeoutSec 20
  } catch {
    $detail = ''
    try { $detail = ($_.ErrorDetails.Message | ConvertFrom-Json).description } catch { }
    throw "Telegram $Method 失敗。$detail"
  }
  if (-not $res.ok) { throw "Telegram $Method 失敗。$($res.description)" }
  return $res.result
}

function Show-Info {
  $info = Invoke-Telegram 'getWebhookInfo'
  Write-Host ("webhook 網址：" + ($(if ($info.url) { $info.url } else { '（沒有設定，Bot 使用 getUpdates 輪詢）' })))
  Write-Host "待送更新數：$($info.pending_update_count)"
  if ($info.PSObject.Properties['last_error_message']) {
    $when = [DateTimeOffset]::FromUnixTimeSeconds([long]$info.last_error_date).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss')
    Write-Host "最近一次送出錯誤：$when $($info.last_error_message)"
  }
  if ($info.PSObject.Properties['allowed_updates']) { Write-Host "接收的更新種類：$($info.allowed_updates -join ', ')" }
  return $info
}

if ($Info) { [void](Show-Info); exit 0 }

if ($Set) {
  if ($Url -notmatch '^https://[A-Za-z0-9.-]+/telegram/webhook$') {
    throw '-Url 要是 https://<主機>/telegram/webhook，例如 https://gleaner.<子網域>.workers.dev/telegram/webhook。'
  }
  if ($values['TELEGRAM_WEBHOOK_SECRET'] -notmatch '^[A-Za-z0-9_-]{1,256}$') {
    throw '憑證檔的 TELEGRAM_WEBHOOK_SECRET 缺少或格式不符。先執行 scripts/new-webhook-secret.ps1。'
  }
  $before = Show-Info
  if ($before.pending_update_count -gt 0 -and -not $AllowPending) {
    throw "還有 $($before.pending_update_count) 則待送更新。請先讓舊 Bot 處理完再停止；確定要讓新 Worker 收這些更新才加 -AllowPending。"
  }
  [void](Invoke-Telegram 'setWebhook' @{ url = $Url; secret_token = $values['TELEGRAM_WEBHOOK_SECRET'];
    allowed_updates = @('message', 'edited_message', 'callback_query'); drop_pending_updates = $false })
  Write-Host '已設定 webhook。'
  [void](Show-Info)
  exit 0
}

if ($Remove) {
  [void](Invoke-Telegram 'deleteWebhook' @{ drop_pending_updates = $false })
  Write-Host '已移除 webhook（保留待送更新）。現在可以重新啟動舊 Bot。'
  [void](Show-Info)
  exit 0
}
