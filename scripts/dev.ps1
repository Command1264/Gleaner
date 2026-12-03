<#
.SYNOPSIS
  用 repo 外的憑證檔啟動本機 `wrangler dev`。

.DESCRIPTION
  Wrangler 預設只讀設定檔同資料夾的 .dev.vars／.env。本腳本改用 `wrangler dev --env-file <路徑>`
  讀 repo 外的憑證檔；wrangler.jsonc 的 secrets.required 限定 Worker 只拿到列出的變數。
  腳本本身只讀變數名稱，不印出、不保存值。Wrangler 的設定、log 與 dev registry 都導到
  專案內被 Git 忽略的 .wrangler\，不寫入使用者設定資料夾。詳見 docs/ARCHITECTURE.md 第 6 節。

.PARAMETER SecretsFile
  憑證檔路徑。未指定時依序使用 $env:GLEANER_SECRETS_FILE、
  <專案資料夾>\secrets\gleaner.env（專案資料夾 = 主要 checkout repo\ 的上一層）。

.PARAMETER Acceptance
  本機驗收模式：關掉 Telegram（不發回覆與通知），Notion 只寫進 -AcceptanceDataSource 指定的測試 data source，
  不使用憑證檔裡的 NOTION_DATA_SOURCE_ID。合成更新用 src/config.ts 的本機假擁有者與假 webhook secret。
  憑證檔裡只會用到 NOTION_TOKEN。

.PARAMETER AcceptanceDataSource
  驗收模式寫入的測試 data source ID（必填）。

.PARAMETER CheckOnly
  只檢查憑證檔格式並列出已填寫與缺少的變數名稱，不啟動 Wrangler。

.PARAMETER Classify
  開啟自動分類（--var GLEANER_CLASSIFY:1）。Workers AI 在本機也一律連 Cloudflare，在每日免費額度內使用。
  搭配 -Acceptance 時，分類結果寫進測試收件匣。
  測試預設只用免費的 Workers AI（--var GLEANER_CLASSIFY_MODELS 改成只有 Llama 3.3），不花 Claude API 額度
  （2026-11-29 使用者決定）；要測 Claude 時加 -UseClaude，照 wrangler.jsonc 的正式順序。

.PARAMETER UseClaude
  搭配 -Classify：照 wrangler.jsonc 的 GLEANER_CLASSIFY_MODELS 呼叫 Claude（會花 Claude API 額度）。只在必要時使用。

.PARAMETER AutoOrganize
  驗收模式專用：分類後自動整理成卡片（--var GLEANER_AUTO_ORGANIZE:1，階段 (e) 第 4 步）。
  寫卡片一律用 Claude（Opus 5.5），會花 Claude API 額度；卡片只寫進 -AcceptanceCardsDataSource 指定的測試卡片資料庫。
  要搭配 -Acceptance 與 -Classify。

.PARAMETER AcceptanceCardsDataSource
  -AutoOrganize 寫入的測試卡片資料庫 data source ID（必填）。Notion 上要先把這個資料庫連到 Gleaner 用的 integration。

  Workers AI 需要 Cloudflare 登入：本腳本與 deploy.ps1 共用 <專案資料夾>\secrets\wrangler-config
  （deploy.ps1 -Login 登入過的資料）；沒有登入資料時退回專案內的 .wrangler\xdg-config。

.EXAMPLE
  pwsh -NoProfile -File scripts/dev.ps1 -CheckOnly
.EXAMPLE
  pwsh -NoProfile -File scripts/dev.ps1 --port 8788
#>
# 不用 [CmdletBinding()]：其餘參數（例如 --port 8788）原樣放在 $args，轉交給 wrangler dev。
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
$WranglerArgs = @($args | Where-Object { $_ -ne '--' })

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
# 與 wrangler.jsonc 的 secrets.required、.env.example 一致。
$expected = @(
  'TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_USER_ID', 'TELEGRAM_WEBHOOK_SECRET',
  'NOTION_TOKEN', 'NOTION_DATA_SOURCE_ID', 'ANTHROPIC_API_KEY', 'YOUTUBE_API_KEY'
)

function Resolve-DefaultSecretsFile {
  if ($env:GLEANER_SECRETS_FILE) { return $env:GLEANER_SECRETS_FILE }
  $commonDir = git -C $projectRoot rev-parse --path-format=absolute --git-common-dir 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $commonDir) {
    throw '找不到 Git repository，無法推算憑證檔位置。請用 -SecretsFile 指定。'
  }
  # <專案>\repo\.git → <專案>\secrets\gleaner.env；所有 worktree 共用同一份。
  $gleanerDir = Split-Path -Parent (Split-Path -Parent $commonDir)
  return Join-Path $gleanerDir 'secrets\gleaner.env'
}

function Test-IsInside([string]$Path, [string]$Root) {
  $p = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/') + '\'
  $r = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/') + '\'
  return $p.StartsWith($r, [StringComparison]::OrdinalIgnoreCase)
}

if (-not $SecretsFile) { $SecretsFile = Resolve-DefaultSecretsFile }
if (-not (Test-Path -LiteralPath $SecretsFile -PathType Leaf)) {
  throw "找不到憑證檔：$SecretsFile。請依 .env.example 的變數名稱建立。"
}
$SecretsFile = (Resolve-Path -LiteralPath $SecretsFile).Path
if (Test-IsInside $SecretsFile $projectRoot) {
  throw "憑證檔在 repository 內（$SecretsFile）。請移到 repo 外，見 docs/ARCHITECTURE.md 第 6 節。"
}

# 防止 repo 內誤放的 .dev.vars／.env 被其他工具讀到；本專案的憑證只放 repo 外。
$shadowing = Get-ChildItem -LiteralPath $projectRoot -Force -File |
  Where-Object { $_.Name -match '^\.dev\.vars(\..+)?$' -or ($_.Name -match '^\.env(\..+)?$' -and $_.Name -ne '.env.example') }
if ($shadowing) {
  $names = ($shadowing | ForEach-Object Name) -join ', '
  throw "專案根目錄有 $names。憑證只放 repo 外，請移除後再執行。"
}

# 只檢查格式與變數名稱：KEY=VALUE、# 註解、空行。值不保存、不輸出。
$filled = [Collections.Generic.List[string]]::new()
$lineNo = 0
foreach ($line in [IO.File]::ReadAllLines($SecretsFile)) {
  $lineNo++
  $trimmed = $line.Trim()
  if ($trimmed -eq '' -or $trimmed.StartsWith('#')) { continue }
  if ($trimmed -notmatch '^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
    throw "憑證檔第 $lineNo 行格式不對（應為 KEY=VALUE）。內容不顯示。"
  }
  $value = $Matches[2].Trim()
  if ($value -ne '' -and $value -ne '""' -and $value -ne "''") { $filled.Add($Matches[1]) }
}

$missing = @($expected | Where-Object { -not $filled.Contains($_) })
Write-Host "憑證檔：$SecretsFile"
Write-Host ("已填寫：" + ($(if ($filled.Count) { $filled -join ', ' } else { '（無）' })))
Write-Host ("缺少：" + ($(if ($missing.Count) { $missing -join ', ' } else { '（無）' })))

if ($CheckOnly) { exit 0 }

$modeArgs = @()
if ($Acceptance) {
  if ($AcceptanceDataSource -notmatch '^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$') {
    throw '驗收模式需要 -AcceptanceDataSource <測試 data source ID>。'
  }
  $modeArgs = @('--var', 'GLEANER_ACCEPTANCE:1', '--var', "GLEANER_ACCEPTANCE_DATA_SOURCE_ID:$AcceptanceDataSource")
  Write-Host "驗收模式：Telegram 關閉；Notion 只寫入 $AcceptanceDataSource"
}
if ($Classify) {
  $modeArgs += @('--var', 'GLEANER_CLASSIFY:1')
  if ($UseClaude) {
    Write-Host '自動分類：開啟，照正式順序（會呼叫 Claude，花 Claude API 額度）'
  } else {
    $modeArgs += @('--var', 'GLEANER_CLASSIFY_MODELS:workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast')
    Write-Host '自動分類：開啟，只用 Workers AI（免費額度內；要測 Claude 加 -UseClaude）'
  }
}
if ($AutoOrganize) {
  if (-not $Acceptance -or -not $Classify) { throw '-AutoOrganize 只能搭配 -Acceptance 與 -Classify 使用（不寫正式卡片資料庫）。' }
  if ($AcceptanceCardsDataSource -notmatch '^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$') {
    throw '-AutoOrganize 需要 -AcceptanceCardsDataSource <測試卡片 data source ID>。'
  }
  $modeArgs += @('--var', 'GLEANER_AUTO_ORGANIZE:1', '--var', "GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID:$AcceptanceCardsDataSource")
  Write-Host "自動整理：開啟（會呼叫 Claude Opus 寫卡片，花 Claude API 額度）；卡片只寫入 $AcceptanceCardsDataSource"
}

# 先取得真正的 node.exe：mise 等版本管理工具的 shim 也讀 XDG_CONFIG_HOME，改了之後 shim 會失效。
$nodeExe = (& node -p 'process.execPath').Trim()
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
  throw '找不到 Node.js。請確認 node 可執行（需要 Node.js 24）。'
}
$wranglerJs = Join-Path $projectRoot 'node_modules\wrangler\bin\wrangler.js'
if (-not (Test-Path -LiteralPath $wranglerJs -PathType Leaf)) {
  throw '找不到 Wrangler。請先在專案根目錄執行 npm install。'
}

# 以下環境變數只設定在這個程序（Wrangler 子程序繼承），不寫入使用者或系統層級。
$stateDir = Join-Path $projectRoot '.wrangler'
# Wrangler 全域設定（含登入）：優先用 deploy.ps1 -Login 登入過的共用資料夾（repo 外），Workers AI 需要登入。
$sharedConfig = Join-Path (Split-Path -Parent $SecretsFile) 'wrangler-config'
$env:XDG_CONFIG_HOME = if (Test-Path -LiteralPath $sharedConfig -PathType Container) { $sharedConfig } else { Join-Path $stateDir 'xdg-config' }
$env:WRANGLER_REGISTRY_PATH = Join-Path $stateDir 'registry'
$env:WRANGLER_LOG_PATH = Join-Path $stateDir 'logs'
$env:WRANGLER_SEND_METRICS = 'false'

Push-Location -LiteralPath $projectRoot
try {
  # 本機用 src/dev-entry.ts：與正式進入點相同，另外注入驗收用的測試影片（正式 bundle 不含 mp4，#52）。
  & $nodeExe $wranglerJs dev src/dev-entry.ts --env-file $SecretsFile --var 'GLEANER_DEV_ROUTES:1' @modeArgs @WranglerArgs
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
