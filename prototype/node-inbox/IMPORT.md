# 原型匯入紀錄

本目錄是 Gleaner 的歷史基線：舊 Telegram → Notion 收件 Bot 的 Node.js 原型，匯入日期 2026-11-24。
除本檔外，所有檔案與來源逐位元組相同（匯入時以 `cmp` 核對）。這份程式碼是參考與移植來源，
不是 Gleaner 的雲端實作；目前仍在執行的正式 Bot 走這個舊路線，本 repository 不控制它。

## 來源

Codex 任務資料夾 `2026-11-05/task/telegram-notion-inbox` 的根目錄應用程式（原本沒有 Git）。
選用理由見 repository 根目錄的 `docs/ARCHITECTURE.md`「原型來源」一節。

## 匯入範圍

- 匯入：`src/`、`test/`、`demo.mjs`、`package.json`、`README.md`、`README.zh-TW.md`、
  `Dockerfile`、`compose.yaml`、`.dockerignore`，以及 `docs/` 的 Markdown、`guide.html`、
  `notion-schema.json`、`notion-schema.sql`。
- 不匯入：
  - `.env`、`data/`（正式 Bot 的 SQLite、備份與執行紀錄）與各種 log：含憑證或私人資料。
  - `scripts/`：Windows 登入後常駐排程。其中 `run-background.ps1` 會載入另一個 Codex 資料夾的檔案，
    匯入後無法自足。`docs/windows-background.zh-TW.md` 仍保留，但其中的 `scripts\*.ps1` 不在本 repository。
  - `workers/`：Workers＋D1 實驗與上傳／建置證據（約 400 個檔案，含 `node_modules`）。D1 路線已暫停。
  - `docs/recovery-journal.zh-TW.md`：說明的程式碼位於未匯入的 `workers/src/`。
  - `docs/demo-result.json`、`verification.json`、`validation.txt`、`preparation-check.json`：
    舊執行產生的證據檔。
  - `.wrangler/`、`.library-transfer-20261109/`：工具快取與傳輸輔助檔。

## 匯入時的驗證

在暫存複本以 Node.js v24.22.3 執行 `npm test`：108 個測試全部通過，
行覆蓋率 98.57%、函式覆蓋率 95.76%（門檻 80%）。測試不連網、不需要憑證。

## 執行

```powershell
cd prototype/node-inbox
npm test
npm run demo
```

`npm start` 需要真實憑證，且會與正式 Bot 搶同一個 Telegram 更新來源。未經使用者明確同意，不要執行。
