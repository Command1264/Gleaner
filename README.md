# Gleaner（拾穗者）

**Gleaner** is a self-hosted Telegram bot that saves the links and files you forward to it into a Notion inbox,
reads the content (articles, YouTube, X, Threads, Instagram Reels, Bluesky, videos and images),
classifies it, and can turn it into Notion cards that sync to Obsidian. It runs on Cloudflare Workers
(the free plan is enough) and does not need your computer to stay on.

- **Status**: 1.0.0, used daily by its author. Licensed under [Apache-2.0](LICENSE).
- **Language**: the bot replies, the docs and the code comments are in Traditional Chinese.
- **Platform**: deploys to Cloudflare only; the deploy scripts need PowerShell 7 on Windows for now
  (local deployment: issue #1; macOS/Linux scripts: issue #2).
- **Issue numbers**: `#N` references written before 1.0.0 point to the private development repository, not to this one.
- **Quick start**: follow [docs/runbooks/install.md](docs/runbooks/install.md) (Chinese). Upgrading: [docs/runbooks/release.md](docs/runbooks/release.md).

---

把在 Telegram 轉傳給 Bot 的連結與檔案收進 Notion 收件匣，讀取內容、分類，再整理成卡片，同時維護在 Notion 與 Obsidian。
託管在 Cloudflare Workers（免費方案即可），不依賴桌機。

## 功能（1.0.0）

- **收件**：轉傳連結、文字、圖片或影片給 Bot，寫入 Notion 收件匣並讀回確認後才回覆「已存入」；同一個來源重複分享會併進同一頁。
- **讀內容**：文章正文、YouTube（標題、說明、章節、留言）、X、Threads、Instagram（含 Reels 影片）、Bluesky、Reddit、Vimeo，
  以及轉傳的影片與圖片（逐字稿與畫面描述）。網站擋掉讀取時可以改向 Exa 拿內容。
- **自動分類**（選用）：Claude 或 Workers AI 依[分類樹](docs/TAXONOMY.md)寫分類、建議、摘要與標籤。
- **自動整理**（選用）：分類後用 Claude 寫成 Notion 卡片，同主題的分享併進同一張卡片，回覆附「復原」按鈕。
- **Obsidian 同步**（選用）：卡片加密匯出到 Cloudflare R2，再由 Remotely Save 同步到電腦與手機。
- **用量與預算**：`/usage` 看 Cloudflare 免費額度與 Claude 花費，接近上限時自動降級；額度用完時分享先暫存，恢復後補存。
- **部署通知**：每次部署後 Bot 靜音通知新功能與修正；跳過幾版直接升級時，列出中間每一版的內容。

開發歷程與各階段的完成條件見 [ROADMAP](docs/ROADMAP.md)，變更見 [CHANGELOG](CHANGELOG.md)。
1.0.0 以前的文件與變更紀錄裡的 #編號（例如 #124、PR #167）指的是開發期間私人 repo 的 issue 與 PR，和這個 repo 的編號對不上。

## 安裝與升級

- 第一次部署：[安裝與第一次部署](docs/runbooks/install.md)。
- 升級到新版本、回退：[發版與升級](docs/runbooks/release.md)、[回退](docs/runbooks/rollback.md)。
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
| [scripts/](scripts/) | 本機 `wrangler dev`（`dev.ps1`）、部署與回退（`deploy.ps1`）、webhook 與金鑰設定，都讀 repo 外的憑證檔 |
| [tools/organize/](tools/organize/) | 整理收件匣用的本機工具（連結檢查、提案文字、Notion 卡片內容） |
| [tools/deploy/](tools/deploy/) | 部署設定檔的檢查與產生 wrangler 設定（`deploy.ps1` 呼叫） |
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

本機啟動（讀 repo 外的 `secrets\gleaner.env`，只印變數名稱）：

```powershell
pwsh -NoProfile -File scripts/dev.ps1 -CheckOnly
pwsh -NoProfile -File scripts/dev.ps1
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
