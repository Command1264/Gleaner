<#
.SYNOPSIS
  設定卡片匯出的加密金鑰 GLEANER_VAULT_KEY（ADR 0004）。只由使用者在自己的電腦上執行。

.DESCRIPTION
  - 詢問 Remotely Save 的加密密碼兩次（輸入時不顯示），在這台電腦上推導 RClone Crypt 金鑰
    （與 Remotely Save 相同：檔名 base64、預設 salt），再用 `wrangler secret put` 直接設成 Worker secret。
  - 密碼與金鑰都不顯示、不寫進任何檔案，也不經過 Agent；結束時清掉變數。
  - 密碼要和電腦、手機上 Remotely Save 設定的加密密碼完全相同。忘記密碼就解不開 R2 上的檔案；
    換密碼要先清空 R2 上的檔案，再重新設定兩台裝置並重新匯出。
  - `wrangler secret put` 會讓已部署的 Worker 立刻換上新的 secret（產生一個新版本）。
  - Wrangler 的登入資料用 deploy.ps1 -Login 登入過的 <專案資料夾>\secrets\wrangler-config。
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$commonDir = git -C $projectRoot rev-parse --path-format=absolute --git-common-dir 2>$null
if ($LASTEXITCODE -ne 0 -or -not $commonDir) { throw '找不到 Git repository。' }
$secretsDir = Join-Path (Split-Path -Parent (Split-Path -Parent $commonDir)) 'secrets'

$nodeExe = (& node -p 'process.execPath').Trim()
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) { throw '找不到 Node.js。' }
$wranglerJs = Join-Path $projectRoot 'node_modules\wrangler\bin\wrangler.js'
if (-not (Test-Path -LiteralPath $wranglerJs -PathType Leaf)) { throw '找不到 Wrangler。請先在專案根目錄執行 npm ci。' }

function Read-Plain([string]$prompt) {
  $secure = Read-Host -Prompt $prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

$password = $null
$key = $null
try {
  $password = Read-Plain 'Remotely Save 的加密密碼'
  if (-not $password) { throw '密碼是空的，沒有設定。' }
  if ($password -cne (Read-Plain '再輸入一次確認')) { throw '兩次輸入的密碼不同，沒有設定。' }

  # 從標準輸入讀密碼、只把金鑰印到標準輸出（由下面接起來，不顯示在畫面上）。
  # PowerShell 傳給外部程式時會在最後加一個換行：passwordFromStdin 只去掉這一個換行，否則推導出的金鑰會和 Remotely Save 不同。
  $derive = "import { deriveVaultKey, passwordFromStdin } from './src/vault-crypt.ts';" +
    "let s=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => s += c);" +
    "process.stdin.on('end', async () => process.stdout.write(await deriveVaultKey(passwordFromStdin(s))));"
  $savedEncoding = $OutputEncoding
  $savedXdg = $env:XDG_CONFIG_HOME
  $savedMetrics = $env:WRANGLER_SEND_METRICS
  # 非 ASCII 的密碼字元要用 UTF-8 傳給 node（Windows PowerShell 5.1 預設是 ASCII，會變成「?」）。
  $OutputEncoding = New-Object Text.UTF8Encoding $false
  Push-Location -LiteralPath $projectRoot
  try {
    $key = $password | & $nodeExe --input-type=module -e $derive
    if ($LASTEXITCODE -ne 0 -or -not $key) { throw '推導金鑰失敗。' }
    $password = $null

    # 只設定在這個程序；不改使用者或系統環境變數。
    $env:XDG_CONFIG_HOME = Join-Path $secretsDir 'wrangler-config'
    $env:WRANGLER_SEND_METRICS = 'false'
    $key | & $nodeExe $wranglerJs secret put GLEANER_VAULT_KEY
    if ($LASTEXITCODE -ne 0) { throw 'wrangler secret put 失敗。' }
    Write-Host '已設定 GLEANER_VAULT_KEY（值不顯示）。'
  } finally {
    Pop-Location
    $OutputEncoding = $savedEncoding
    $env:XDG_CONFIG_HOME = $savedXdg
    $env:WRANGLER_SEND_METRICS = $savedMetrics
  }
} finally {
  $password = $null
  $key = $null
}
