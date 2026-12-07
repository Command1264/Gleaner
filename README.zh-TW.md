# Gleaner（拾穗者）

[English](README.md) | **繁體中文**

> 這是中文翻譯；英文版是主要維護版本，兩版內容不同時以英文版為準。

把在 Telegram 轉傳給 Bot 的連結與檔案收進 Notion 收件匣，讀取內容、分類，再整理成卡片，同時維護在 Notion 與 Obsidian。
託管在 Cloudflare Workers（免費方案即可），不依賴桌機。

- **狀態**：1.0.0，作者每天使用。授權為 [Apache-2.0](LICENSE)。
- **語言**：Bot 的回覆與程式註解是繁體中文；README 與安裝、升級、回退文件有英文與繁體中文兩版，其他文件只有繁體中文。
- **平台**：只能部署到 Cloudflare（本地部署見 issue #1）；部署與設定腳本只需要 Node.js，Windows、macOS、Linux 都能執行。

## 功能（1.0.0）

- **收件**：轉傳連結、文字、圖片或影片給 Bot，寫入 Notion 收件匣並讀回確認後才回覆「已存入」；同一個來源重複分享會併進同一頁。
- **讀內容**：文章正文、YouTube（標題、說明、章節、留言）、X、Threads、Instagram（含 Reels 影片）、Bluesky、Reddit、Vimeo，
  以及轉傳的影片與圖片（逐字稿與畫面描述）。網站擋掉讀取時可以改向 Exa 拿內容；有 Exa key 時也向 Exa 補讀 YouTube 字幕與 Threads 全文。
- **自動分類**（選用）：Claude 或 Workers AI 依[分類樹](docs/TAXONOMY.md)寫分類、建議、摘要與標籤。
- **自動整理**（選用）：分類後用 Claude 寫成 Notion 卡片，同主題的分享併進同一張卡片，回覆附「復原」按鈕。
- **Obsidian 同步**（選用）：卡片加密匯出到 Cloudflare R2，再由 Remotely Save 同步到電腦與手機。
- **用量與預算**：`/usage` 看 Cloudflare 免費額度與 Claude 花費，接近上限時自動降級；額度用完時分享先暫存，恢復後補存。
- **部署通知**：每次部署後 Bot 靜音通知新功能與修正；跳過幾版直接升級時，列出中間每一版的內容。

開發歷程與各階段的完成條件見 [ROADMAP](docs/ROADMAP.md)，變更見 [CHANGELOG](CHANGELOG.md)。
1.0.0 以前的文件與變更紀錄裡的 #編號（例如 #124、PR #167）指的是開發期間私人 repo 的 issue 與 PR，和這個 repo 的編號對不上。

## 各平台能讀到的內容

Gleaner 只讀公開內容、不登入，只用官方端點或作者同意過的少數其他端點。沒有另外寫日期的都是 2026-12-06 查證。
細節、來源與實測結果見[平台能力查證](docs/research/platform-capabilities.md)。

| 平台 | 能讀到 | 讀不到 | 怎麼解除上限 |
|---|---|---|---|
| X | 作者、貼文文字（最多 2,000 字）、引用的貼文、第一支影片（逐字稿） | 長文只讀到前約 275 字；X 文章（Article）只有標題與約 38 字開頭，沒有正文；圖片；串文與回覆 | 官方 X API v2：每則 US$0.005，需要開發者帳號與儲值。Gleaner 還沒支援 |
| Threads | 作者與貼文開頭（實測約 200 字）；有 Exa key 時是全文（最多 3,000 字，分享短網址也可以） | 串文、圖片、影片、留言 | 官方 Threads API：讀別人的貼文需要 `threads_basic` 的 advanced access（Meta App Review 審核）。還沒支援；個人開發者能不能通過審核未確認 |
| Instagram | 貼文說明、作者、Reels 影片（逐字稿，沒有旁白時看 3 張畫面；最長 10 分鐘、20 MB） | 輪播圖片、留言 | 官方沒有能讀更多的方式。改轉傳圖片或影片檔給 Bot |
| Facebook | 從 Cloudflare 讀不到：官方 oEmbed 只回空的嵌入框（2026-11-30 實測），連結先當書籤 | 貼文與影片文字 | 官方沒有其他方式。轉傳截圖，或在「人工補充」寫內容 |
| YouTube | 標題、頻道、說明、章節、熱門留言 5 則、長度（有 YouTube API key 時；沒有時只有標題與作者）；有 Exa key 時，Exa 有字幕就加上（最多 3,000 字；實測 8 支中 2 支有） | 沒有字幕的影片的語音與畫面 | 官方 API 下載字幕需要該影片的編輯權限，別人的影片做不到 |
| Bluesky | 作者、全文、連結卡片 | 串文、圖片、引用的貼文 | — |
| 一般網頁 | 標題、簡介、正文（最多 3,000 字） | 要 JavaScript 才顯示的內容、付費牆、要登入的頁面 | 網站擋掉 Gleaner 時可以改向 Exa 拿：每頁 US$0.001，免費方案每月 US$10 額度（2026-12-03 查證） |

**原文不完整**（只限 X 長文與 X 文章）：Gleaner 保留讀得到的部分，照常寫卡片，但不刪收件匣頁面，把 `Status` 標「待人工補充」，
Bot 回覆提醒妳在「人工補充」貼上原文。貼好之後，在 Claude Code 執行 `/gleaner-organize`，或再分享一次同一個網址，
原文就會併進同一張卡片（同一個來源 Key），收件匣頁面才刪除。自動整理關閉時不寫卡片，一樣標「待人工補充」並在回覆提醒。

## 安裝與升級

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner)

- 不用終端機：按上面的按鈕，在瀏覽器裡部署 Gleaner。按之前先建立 Notion 收件匣，並讀
  [按鈕一節](docs/runbooks/install.zh-TW.md#另一種方式deploy-to-cloudflare-按鈕)。這條路不開 Obsidian 同步，升級在複本的 Actions 分頁按一下（第一次要先加入更新 workflow，見升級說明）。
- 第一次部署：[安裝與第一次部署](docs/runbooks/install.zh-TW.md)。
- 升級到新版本、回退：[發版與升級](docs/runbooks/release.zh-TW.md)、[回退](docs/runbooks/rollback.zh-TW.md)。
- 部署設定寫在 `gleaner.config.json`（範本 [gleaner.config.example.json](gleaner.config.example.json)），憑證寫在 repo 外的憑證檔。

## 目錄

| 路徑 | 內容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架構、不可妥協的行為、原型來源與選用理由、待決定的設計取捨 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 分階段計畫 (a)～(e) 與各階段完成條件 |
| [GLOSSARY.md](GLOSSARY.md) | 專案用語（分享、來源、事件、收件匣、卡片等） |
| [docs/adr/](docs/adr/) | 難以回頭的設計決定紀錄（ADR） |
| [docs/TAXONOMY.md](docs/TAXONOMY.md) | 分類樹（LLM 分類與整理的單一權威清單） |
| [docs/research/platform-capabilities.md](docs/research/platform-capabilities.md) | Telegram、Cloudflare、Notion 與各內容平台的官方文件查證 |
| [src/](src/) | Cloudflare Worker 與 Durable Object：`InboxDO`（收件、分類、整理、回覆）、`VaultDO`（匯出到 R2）、`LaneDO`（同時處理的通道） |
| [CHANGELOG.md](CHANGELOG.md) | 給使用者看的變更紀錄；部署後 Bot 送出還沒通知過的版本與項目 |
| [test/](test/) | Worker 測試，在本機 workerd 執行 |
| [scripts/](scripts/) | 本機 `wrangler dev`（`dev.ts`）、部署與回退（`deploy.ts`）、webhook 與金鑰設定，都讀 repo 外的憑證檔；`.ps1` 只把參數轉給 `.ts`，下一個版本移除 |
| [tools/organize/](tools/organize/) | 整理收件匣用的本機工具（連結檢查、提案文字、Notion 卡片內容） |
| [tools/deploy/](tools/deploy/) | 部署設定檔的檢查，以及 `scripts/` 各腳本共用的邏輯 |
| [.claude/skills/](.claude/skills/) | Claude Code Skill：`/gleaner-organize` 整理收件匣 |
| [docs/runbooks/](docs/runbooks/) | 操作步驟：安裝、發版與升級、整理收件匣、正式 Bot 測試視窗、回退 |
| [prototype/node-inbox/](prototype/node-inbox/IMPORT.md) | 舊 Node.js 原型（歷史基線與移植來源，不是雲端實作） |
| [AGENTS.md](AGENTS.md) | 給 AI Agent 的專案規則 |

## 執行 Worker 測試

需要 Node.js 24。測試在本機 workerd 執行，不連 Cloudflare、不需要憑證：

```powershell
npm install
npm test
```

`npm run check` 一次跑完型別檢查（`tsc`）、Worker 測試與工具測試（`tools/organize/`、`tools/deploy/`）。

本機啟動（讀 repo 外的 `secrets/gleaner.env`，只印變數名稱）：

```sh
npm run dev -- --check-only
npm run dev
```

## 執行舊原型的測試

需要 Node.js 24。測試不連網、不需要憑證：

```powershell
cd prototype/node-inbox
npm test
```

## 憑證

只提交 [.env.example](.env.example)（只列變數名稱）。`.env`、`.dev.vars` 與 `data/` 都被
`.gitignore` 排除；實際值只在本機或 Cloudflare secret 設定，不提交、不貼進聊天。

## 授權

[Apache License 2.0](LICENSE)。Copyright 2026 Command1264.
