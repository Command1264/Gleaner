<#
.SYNOPSIS
  部署或刪除階段 (c) 的一次性實測 Worker `gleaner-probe`。部署與刪除前都要取得使用者同意（AGENTS.md）。

.DESCRIPTION
  沿用 scripts/deploy.ps1 的 Wrangler 登入資料（<專案資料夾>\secrets\wrangler-config），不上傳任何 secret。
  實測完一定執行 -Delete。

.PARAMETER Action
  dry-run：只打包檢查；deploy：部署；delete：刪除 Worker。
#>
param([Parameter(Mandatory)][ValidateSet('dry-run', 'deploy', 'delete')][string]$Action)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$commonDir = git -C $projectRoot rev-parse --path-format=absolute --git-common-dir 2>$null
if ($LASTEXITCODE -ne 0 -or -not $commonDir) { throw '找不到 Git repository。' }
$secretsDir = Join-Path (Split-Path -Parent (Split-Path -Parent $commonDir)) 'secrets'

$nodeExe = (& node -p 'process.execPath').Trim()
$wranglerJs = Join-Path $projectRoot 'node_modules\wrangler\bin\wrangler.js'
if (-not (Test-Path -LiteralPath $wranglerJs -PathType Leaf)) { throw '找不到 Wrangler。請先在專案根目錄執行 npm ci。' }

# 只設定在這個程序；不改使用者或系統環境變數。
$env:XDG_CONFIG_HOME = Join-Path $secretsDir 'wrangler-config'
$env:WRANGLER_SEND_METRICS = 'false'
$env:WRANGLER_LOG_PATH = Join-Path $projectRoot '.wrangler\logs'
$env:WRANGLER_REGISTRY_PATH = Join-Path $projectRoot '.wrangler\registry'

$config = Join-Path $PSScriptRoot 'wrangler.jsonc'
switch ($Action) {
  'dry-run' { & $nodeExe $wranglerJs deploy --config $config --dry-run }
  'deploy' { & $nodeExe $wranglerJs deploy --config $config }
  'delete' { & $nodeExe $wranglerJs delete --config $config --force }
}
exit $LASTEXITCODE
