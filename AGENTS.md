# Gleaner（拾穗者）Agent 規則

把使用者從 Telegram 轉傳的連結與檔案收進 Notion 收件匣，再整理成卡片，同時維護在 Notion 與 Obsidian。目標託管在 Cloudflare，不依賴桌機。
跨專案的工作契約以全域規則為準，本檔只放本專案的差異。

Agent 自主等級：L3

本行由使用者於 2026-12-12 決定，Agent 不得自行修改。等級與 L3 關卡定義見全域規則；
關卡不符時改走 L2。

## 每次必做

- 開始前讀 [README](README.md) 了解目前階段；動到收件、分類或內容理解流程前讀
  [架構](docs/ARCHITECTURE.md) 的「不可妥協的行為」。
- 選擇下一個工作項目時，依 [ROADMAP](docs/ROADMAP.md) 的階段順序與完成條件。

## 硬性 guardrail

- **正式 Bot 不能動**：舊 Node.js Bot 仍在使用者桌機上輪詢正式 Bot。不得對正式 Bot token 呼叫
  `setWebhook`、`deleteWebhook`、`getUpdates`，不得停止或重啟舊服務。`prototype/node-inbox/` 的
  `npm start` 會搶同一個更新來源，未經使用者明確同意不得執行。
- **Notion 資料**：建立、修改、移動、封存或刪除 Notion 頁面與資料庫前，先取得使用者同意。
  開發與測試只寫入使用者指定的測試 data source。
- **憑證與付費**：不建立、輸入、輸出或提交任何 token、secret 或 `.dev.vars`／`.env` 內容；
  只提交 `.env.example`（只列變數名稱）。本機憑證在 repo 外的 `secrets\gleaner.env`，Agent 不讀取、不複製。建立 Cloudflare 資源、部署、設定 webhook、啟用付費方案或
  呼叫付費 API 前，先取得使用者同意。
- **不爬取登入後內容**：不用登入、cookie，也不冒用其他服務的身分（例如偽造 Meta 爬蟲的 User-Agent）取得內容。
  優先用官方 API、oEmbed 或使用者自己轉傳的檔案。官方以外的公開端點只限
  [平台查證 G8](docs/research/platform-capabilities.md) 列為「使用者已同意」的項目（2026-11-28），
  一律用 Gleaner 自己的 User-Agent、低頻、失敗就退回官方端點；其他端點先問使用者。
- **只在 Notion 寫入確認後回覆 Telegram「已存入」**；寫入前只能說「還沒存入」（額度用完時的回覆，2026-12-01 使用者同意）。
  不明的寫入結果先查證，不盲目重試。
- **不依賴 repository 外的檔案**：交接快照、舊 Codex 任務資料夾只是歷史參考，程式、測試與文件不得
  引用或載入它們。需要的事實先核對，再寫進本 repository。
- 平台能讀到什麼、限額與價格，以官方文件或實測為準，並在文件中附來源與查證日期。

## 按需文件

- 修改收件、儲存、重試或 Notion 寫入：[架構](docs/ARCHITECTURE.md)。
- 新增或修改資料庫查詢、迴圈、重試或重算流程：讀取量最多和資料量成正比（O(N)），由 `test/read-growth.test.ts` 擋下；
  做法見[架構](docs/ARCHITECTURE.md)的「讀取量最多和資料量成正比」。
- 判斷某平台能取得哪些內容、Cloudflare／Notion 限額：[平台能力查證](docs/research/platform-capabilities.md)。
- 查 Cloudflare 後台（Workers Logs 的 `cpuTimeMs`、錯誤、用量）：用使用者電腦上的 Chrome（Claude in Chrome），
  內建瀏覽器沒有登入；只讀，不改設定（2026-12-04 使用者指示）。
- 分類、標籤或整理流程：[分類樹](docs/TAXONOMY.md)。
- 參考或移植舊原型行為：[原型匯入紀錄](prototype/node-inbox/IMPORT.md)。
- 準備合併會改變 Bot 行為的 PR：在 [CHANGELOG](CHANGELOG.md) 的「未發布」寫給使用者看的一兩行；明顯改變使用方式的另在「重點」寫一行（部署後 Bot 只通知重點，格式見該檔開頭，#80）。
- 部署後要回退到舊版本，或新增 schema migration：[回退](docs/runbooks/rollback.zh-TW.md)（migration 必須只增不改）。
- 修改 `README.md` 或 `docs/runbooks/` 的安裝、發版與升級、回退文件：英文版（`*.md`）是主要維護版本，
  同一次變更要同步更新繁體中文版（`*.zh-TW.md`）。例外：回退的「正式版本紀錄」表只維護在 `rollback.zh-TW.md`。
- 執行或修改整理流程（`/gleaner-organize`、`tools/organize/`）：[整理收件匣](docs/runbooks/organize.md)。

## Agent skills

### Issue tracker

GitHub Issues，儲存庫 `Command1264/Gleaner`。見 `docs/agents/issue-tracker.md`。

### Triage labels

沿用預設五個標籤：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。見 `docs/agents/triage-labels.md`。
另外每個 open Issue 都掛一個「狀態：…」進度標籤（待評估、等妳決定、可以開始、進行中、等驗收、暫緩），狀態改變時 Agent 同步換標籤，關閉時拿掉。

### Domain docs

Single-context：repo 根目錄的 `GLOSSARY.md` 與 `docs/adr/`（需要時才建立）。見 `docs/agents/domain.md`。
