<#
.SYNOPSIS
  部署 Gleaner Worker 到 Cloudflare。部署前必須取得使用者同意（AGENTS.md）。

.DESCRIPTION
  - 部署設定放在設定檔 gleaner.config.json（範本見 gleaner.config.example.json，安裝步驟見 docs/runbooks/install.md）。
    預設讀主要 checkout 根目錄的 gleaner.config.json（所有 worktree 共用，不提交進 git）；命令列參數優先於設定檔。
    設定由 tools/deploy/config.ts 檢查，並產生這次部署用的 wrangler 設定 wrangler.deploy.json（部署完就刪除）：
    obsidianSync 關閉時不綁定 R2，使用者不必建立 bucket。
  - 從 repo 外的憑證檔只取 Worker 需要的 6 個變數，寫成暫存 JSON（放在 repo 外的 secrets 資料夾），
    以 `wrangler deploy --secrets-file` 上傳，結束後一定刪除暫存檔。其他變數（例如舊原型的 DB_PATH）不上傳。
  - NOTION_DATA_SOURCE_ID 一律用設定檔的 notionDataSource 或 -NotionDataSource 指定，不使用憑證檔裡的值，避免測試視窗誤寫正式收件匣。
  - Wrangler 的登入資料與設定放在憑證檔所在資料夾的 wrangler-config（repo 外、所有 worktree 共用），
    不寫入使用者設定資料夾。Agent 不讀取這個資料夾。
  - 只印變數名稱，不印值。

.PARAMETER Login
  只執行 `wrangler login`（會開瀏覽器，由使用者登入 Cloudflare 並同意授權），不部署。
  其餘參數原樣交給 wrangler login，例如 `--browser=false`（只印出授權網址，自己貼到已登入 Cloudflare 的瀏覽器）。

.PARAMETER Versions
  列出最近 10 個版本與部署（wrangler versions list、deployments list），不部署。回退前先用它找版本 ID。

.PARAMETER Rollback
  回退到 -Version 指定的版本（wrangler rollback），例如 `-Rollback -Version <版本 ID> --message "回退原因"`。
  一定要給 -Version（不猜「上一個版本」）。不加 --message 時 wrangler 會互動確認。加 -DryRun 只印出要執行的指令。
  流程見 docs/runbooks/rollback.md。

.PARAMETER Version
  -Rollback 要回到的版本 ID（用 -Versions 查）。

.PARAMETER Config
  設定檔路徑。預設是主要 checkout 根目錄的 gleaner.config.json；沒有這個檔案時只用命令列參數。

.PARAMETER NotionDataSource
  Worker 要寫入的 Notion data source ID（設定檔的 notionDataSource）。測試視窗用「Gleaner 測試收件匣」。

.PARAMETER DryRun
  只打包與檢查，不上傳（wrangler deploy --dry-run）。

.PARAMETER Classify
  開啟自動分類（--var GLEANER_CLASSIFY:1）。寫入目標的收件匣要先有分類欄位（架構第 3 節「自動分類」），
  否則分類會轉 blocked（收件照常）。不加就維持關閉。

.PARAMETER AutoOrganize
  開啟自動整理（--var GLEANER_AUTO_ORGANIZE:1，ADR 0005）：分類後由 Opus 寫成卡片、刪除收件匣頁面，回覆附「復原」按鈕。
  要搭配 -Classify 與 -CardsDataSource（整理寫進這個卡片資料庫）。不加就維持關閉；要關掉時重新部署、不加這個參數即可。

.PARAMETER Lanes
  同時分類與整理幾則（--var GLEANER_LANES，ADR 0006），0～3，預設 3。給 0 就回到 alarm 裡一則一則做：
  加了 LaneDO 之後可能不能用 -Rollback 回到之前的版本，出問題時改用 `-Lanes 0` 重新部署。

.PARAMETER BudgetResetDay
  每月 Claude 預算的換月日（--var GLEANER_BUDGET_RESET_DAY，1～28，預設 1，UTC 00:00 換，#151）。
  設成 API 額度的入帳日（Max 方案在方案扣款後入帳），預算週期就和實際能用的額度對齊。

.PARAMETER CardsDataSource
  Notion 卡片資料庫的 data source ID（設定檔的 cardsDataSource）：自動整理寫進這裡，Obsidian 同步從這裡匯出（ADR 0004）。

.PARAMETER VaultBase
  R2 上的 vault 資料夾（Remotely Save 的 Remote Base Directory）：正式用 Gleaner，測試用 gleaner-test。
  給了就開啟 Obsidian 同步（設定檔的 obsidianSync），要和 -CardsDataSource 一起給。加密金鑰用 scripts/vault-key.ps1 另外設定。

.PARAMETER SecretsFile
  憑證檔路徑。預設是設定檔的 secretsFile；都沒有時用 repo 所在資料夾旁的 secrets\gleaner.env。

.PARAMETER WorkerUrl
  Worker 的網址（設定檔的 workerUrl）。部署或回退成功後呼叫 <WorkerUrl>/deployed，讓 Bot 立刻發部署通知（#124）；
  呼叫失敗不影響部署，Worker 的排程 15 分鐘內會補送。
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
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$commonDir = git -C $projectRoot rev-parse --path-format=absolute --git-common-dir 2>$null
if ($LASTEXITCODE -ne 0 -or -not $commonDir) { throw '找不到 Git repository。' }
$mainRoot = Split-Path -Parent $commonDir
$gleanerDir = Split-Path -Parent $mainRoot

# 設定檔：預設在主要 checkout 根目錄（所有 worktree 共用）。這裡先讀憑證檔與 Worker 網址，完整檢查交給 tools/deploy/config.ts。
if ($Config) {
  if (-not (Test-Path -LiteralPath $Config -PathType Leaf)) { throw "找不到設定檔：$Config" }
  $Config = (Resolve-Path -LiteralPath $Config).Path
} else {
  $candidate = Join-Path $mainRoot 'gleaner.config.json'
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { $Config = $candidate }
}
$fileConfig = if ($Config) { Get-Content -LiteralPath $Config -Raw -Encoding utf8 | ConvertFrom-Json } else { $null }
function Get-ConfigText([string]$Name) {
  if ($fileConfig -and $fileConfig.PSObject.Properties[$Name] -and $fileConfig.$Name -is [string]) { return $fileConfig.$Name }
  return ''
}
if (-not $SecretsFile) {
  $SecretsFile = Get-ConfigText 'secretsFile'
  if ($SecretsFile -and -not [IO.Path]::IsPathRooted($SecretsFile)) { $SecretsFile = Join-Path (Split-Path -Parent $Config) $SecretsFile }
  if (-not $SecretsFile) { $SecretsFile = Join-Path (Join-Path $gleanerDir 'secrets') 'gleaner.env' }
}
$secretsDir = Split-Path -Parent ([IO.Path]::GetFullPath($SecretsFile))
if (-not $WorkerUrl) { $WorkerUrl = (Get-ConfigText 'workerUrl').TrimEnd('/') }

# 先取得真正的 node.exe：mise 等版本管理工具的 shim 也讀 XDG_CONFIG_HOME，改了之後 shim 會失效。
$nodeExe = (& node -p 'process.execPath').Trim()
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) { throw '找不到 Node.js。' }
$wranglerJs = Join-Path $projectRoot 'node_modules\wrangler\bin\wrangler.js'
if (-not (Test-Path -LiteralPath $wranglerJs -PathType Leaf)) { throw '找不到 Wrangler。請先在專案根目錄執行 npm ci。' }

# 只設定在這個程序；不改使用者或系統環境變數。
$env:XDG_CONFIG_HOME = Join-Path $secretsDir 'wrangler-config'
$env:WRANGLER_SEND_METRICS = 'false'
# Node 與 Wrangler 輸出 UTF-8；照 UTF-8 解讀，中文訊息與 tools/deploy/config.ts 的 JSON 才不會變成亂碼（只影響這個程序）。
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$env:WRANGLER_LOG_PATH = Join-Path $projectRoot '.wrangler\logs'
$env:WRANGLER_REGISTRY_PATH = Join-Path $projectRoot '.wrangler\registry'

# 憑證檔裡指定名稱的值（去掉成對引號）。不印值。
function Read-EnvValues([string]$Path, [string[]]$Names) {
  $found = @{}
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    if ($line -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$' -and $Names -contains $Matches[1]) {
      $v = $Matches[2].Trim()
      if ($v.Length -ge 2 -and (($v[0] -eq '"' -and $v[-1] -eq '"') -or ($v[0] -eq "'" -and $v[-1] -eq "'"))) { $v = $v.Substring(1, $v.Length - 2) }
      $found[$Matches[1]] = $v
    }
  }
  return $found
}

# 部署或回退成功後通知 Worker 立刻比對版本、發部署通知（#124）。帶上剛部署的版本 ID（$Expected）：
# 回應的若是還沒換掉的舊版本（沒有 /deployed 的回 404，有的回 409），每 5 秒再試，最多 12 次（約 1 分鐘，#137）。
# 失敗只警告、不影響部署結果：新版本的通知會由 Worker 的排程在 15 分鐘內補送（回退的通知只由這裡送）。
function Send-DeployNotice([string]$Secret, [string]$Expected) {
  if (-not $WorkerUrl) { Write-Warning '沒有設定 workerUrl，不立刻通知；排程 15 分鐘內會送出新版本的部署通知。'; return }
  if (-not $Secret) { Write-Warning '憑證檔沒有 TELEGRAM_WEBHOOK_SECRET，不立刻通知；排程 15 分鐘內會送出新版本的部署通知。'; return }
  $headers = @{ 'X-Gleaner-Deploy-Secret' = $Secret }
  if ($Expected) { $headers['X-Gleaner-Expected-Version'] = $Expected }
  for ($i = 1; $i -le 12; $i++) {
    Start-Sleep -Seconds 5
    try {
      $reply = Invoke-RestMethod -Method Post -Uri "$WorkerUrl/deployed" -Headers $headers -TimeoutSec 30
      # 不認得期望版本標頭的舊版本（#137 之前）會照常回 200：腳本這邊也比對，不是剛部署的版本就再試。
      if ($Expected -and $reply.version -ne $Expected) { continue }
      $what = switch ($reply.result) {
        'sent' { 'Bot 已送出部署通知' }
        'same' { '版本和上次通知的相同，沒有再通知' }
        'paused' { 'Telegram 暫停中，等恢復後由排程補送' }
        'unconfigured' { 'Worker 沒有設定 Telegram 或擁有者，沒有通知' }
        'rejected' { 'Telegram 拒絕了這則通知，一小時後重送' }
        default { "結果：$($reply.result)" }
      }
      Write-Host "已通知 Worker（版本 $($reply.version)）：$what。"
      return
    } catch {
      $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
      if ($status -ne 404 -and $status -ne 409) { Write-Warning "通知 Worker 失敗（HTTP $status）：排程 15 分鐘內會送出新版本的部署通知。"; return }
    }
  }
  Write-Warning '新版本約 1 分鐘內還沒接手，或這個版本沒有部署通知（#124 之前的版本）：新版本的通知由排程 15 分鐘內補送。'
}

$generated = $null
Push-Location -LiteralPath $projectRoot
try {
  if ($Login) {
    & $nodeExe $wranglerJs login @args
    exit $LASTEXITCODE
  }
  if ($Versions) {
    & $nodeExe $wranglerJs versions list
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & $nodeExe $wranglerJs deployments list
    exit $LASTEXITCODE
  }
  if ($Rollback) {
    # 只換程式碼版本；Durable Object 資料與 secret 不變（docs/runbooks/rollback.md）。
    # 版本 ID 用具名參數 -Version：沒有 [CmdletBinding()] 時，裸的值會依宣告順序綁到其他參數（例如 -NotionDataSource）。
    if ($Version -notmatch "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$") {
      throw "-Rollback 需要 -Version <完整版本 ID>（用 -Versions 查）。"
    }
    if ($NotionDataSource) { throw "-Rollback 不接受 -NotionDataSource；版本 ID 請用 -Version。" }
    $rollbackArgs = @("rollback", $Version) + @($args)
    if ($DryRun) { Write-Host "將執行：wrangler $($rollbackArgs -join " ")"; exit 0 }
    & $nodeExe $wranglerJs @rollbackArgs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if (Test-Path -LiteralPath $SecretsFile -PathType Leaf) {
      Send-DeployNotice (Read-EnvValues $SecretsFile @('TELEGRAM_WEBHOOK_SECRET'))['TELEGRAM_WEBHOOK_SECRET'] $Version
    } else {
      Write-Warning "找不到憑證檔 $SecretsFile，不立刻通知；排程 15 分鐘內會送出部署通知。"
    }
    exit 0
  }

  # 合併設定檔與命令列參數、檢查，並產生這次部署用的 wrangler 設定（tools/deploy/config.ts）。
  $generated = Join-Path $projectRoot 'wrangler.deploy.json'
  $sets = @()
  if ($PSBoundParameters.ContainsKey('NotionDataSource')) { $sets += @('--set', "notionDataSource=$NotionDataSource") }
  if ($Classify) { $sets += @('--set', 'classify=true') }
  if ($AutoOrganize) { $sets += @('--set', 'autoOrganize=true') }
  if ($PSBoundParameters.ContainsKey('Lanes')) { $sets += @('--set', "lanes=$Lanes") }
  if ($PSBoundParameters.ContainsKey('BudgetResetDay')) { $sets += @('--set', "budgetResetDay=$BudgetResetDay") }
  if ($PSBoundParameters.ContainsKey('CardsDataSource')) { $sets += @('--set', "cardsDataSource=$CardsDataSource") }
  if ($PSBoundParameters.ContainsKey('VaultBase')) { $sets += @('--set', "vaultBase=$VaultBase") }
  if ($PSBoundParameters.ContainsKey('WorkerUrl')) { $sets += @('--set', "workerUrl=$WorkerUrl") }
  $configArgs = if ($Config) { @('--config', $Config) } else { @() }
  Write-Host "設定檔：$(if ($Config) { $Config } else { '（沒有，只用命令列參數）' })"
  $planJson = & $nodeExe (Join-Path $projectRoot 'tools\deploy\config.ts') --wrangler (Join-Path $projectRoot 'wrangler.jsonc') `
    --out $generated @configArgs @sets
  if ($LASTEXITCODE -ne 0) { throw '部署設定有誤，請依上面的說明修改設定檔或參數。' }
  $plan = $planJson | ConvertFrom-Json
  if (-not (Test-Path -LiteralPath $SecretsFile -PathType Leaf)) { throw "找不到憑證檔：$SecretsFile" }

  $wanted = @('TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_USER_ID', 'TELEGRAM_WEBHOOK_SECRET', 'NOTION_TOKEN', 'ANTHROPIC_API_KEY', 'YOUTUBE_API_KEY')
  # 選用：有寫就上傳，沒寫就不上傳（Worker 照原本的方式降級，#140）。
  $optional = @('EXA_API_KEY')
  $values = Read-EnvValues $SecretsFile ($wanted + $optional)
  $missing = @($wanted | Where-Object { -not $values[$_] })
  if ($missing.Count) { throw "憑證檔缺少：$($missing -join ', ')" }
  if ($values['TELEGRAM_WEBHOOK_SECRET'] -notmatch '^[A-Za-z0-9_-]{1,256}$') {
    throw 'TELEGRAM_WEBHOOK_SECRET 格式不符 Telegram 規格（1–256 字元，A-Z a-z 0-9 _ -）。可用 scripts/new-webhook-secret.ps1 重新產生。'
  }
  if ($values['TELEGRAM_ALLOWED_USER_ID'] -notmatch '^[1-9][0-9]{0,15}$') { throw 'TELEGRAM_ALLOWED_USER_ID 不是正整數。' }
  $values['NOTION_DATA_SOURCE_ID'] = $plan.notionDataSource
  # 選用的 secret 沒寫或是空的：不上傳（不要上傳空字串）。
  $sentOptional = @($optional | Where-Object { $values[$_] })
  foreach ($name in @($optional | Where-Object { $sentOptional -notcontains $_ })) { $values.Remove($name) }

  $temp = Join-Path $secretsDir (".deploy-" + [guid]::NewGuid().ToString('N') + '.json')
  try {
    [IO.File]::WriteAllText($temp, ($values | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
    $deploySecret = $values['TELEGRAM_WEBHOOK_SECRET']
    $values = $null
    Write-Host "上傳的 secret：$(($wanted + $sentOptional + 'NOTION_DATA_SOURCE_ID') -join ', ')（值不顯示）"
    if ($sentOptional.Count -lt $optional.Count) {
      Write-Host "沒有設定的選用 secret：$(($optional | Where-Object { $sentOptional -notcontains $_ }) -join ', ')（對應功能會降級）"
    }
    foreach ($line in $plan.lines) { Write-Host $line }
    $mode = @()
    if ($DryRun) { $mode = @('--dry-run'); Write-Host '只檢查，不上傳（--dry-run）' }
    $WorkerUrl = $plan.workerUrl
    # 輸出照常顯示，同時留一份找「Current Version ID」，通知 Worker 時用來確認回應的是新版本（#137）。
    & $nodeExe $wranglerJs deploy --config $generated --secrets-file $temp @mode 2>&1 | Tee-Object -Variable deployOutput | Out-Host
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($DryRun) { exit 0 }
    # 沒找到時是 $null（StrictMode 下不能讀 $null 的 Matches）：照樣通知，只是不比對版本。
    $found = $deployOutput | Out-String | Select-String -Pattern 'Current Version ID:\s*([0-9a-fA-F-]{36})'
    $deployedVersion = if ($found) { $found.Matches[0].Groups[1].Value } else { '' }
    Send-DeployNotice $deploySecret $deployedVersion
    exit 0
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
} finally {
  if ($generated -and (Test-Path -LiteralPath $generated)) { Remove-Item -LiteralPath $generated -Force }
  Pop-Location
}
