# 發版與升級

[English](release.md) | **繁體中文**

> 這是中文翻譯；英文版是主要維護版本，兩版內容不同時以英文版為準。

版本號採用[語意化版本](https://semver.org/lang/zh-TW/)：`主版本.次版本.修補版本`。

| 改哪一位 | 什麼時候 |
|---|---|
| 主版本 | 升級時要自己動手改東西，例如設定檔或 Notion 欄位的格式變了 |
| 次版本 | 新功能，舊設定照常能用 |
| 修補版本 | 只有修正 |

## 升級（使用者）

有新的正式版本時，Bot 會在 Telegram 靜音提醒一次（Worker 每天查一次 GitHub；設定檔 `updateCheck: false` 可以關掉）。
用 Deploy to Cloudflare 按鈕部署的，升級方式還在準備中（#54）。

1. 看 [CHANGELOG](../../CHANGELOG.md) 或 [Releases](https://github.com/Command1264/Gleaner/releases) 中，
   目前版本之後每一版的內容。主版本變了的話，照該版的說明先改設定。
2. 取得新版本並重新部署：

   ```sh
   git fetch --tags
   git checkout v1.1.0
   npm ci
   npm run deploy
   ```

   `v1.1.0` 換成要升級到的版本。設定檔與憑證檔不在 git 裡，升級不會動到它們。1.1.0 之前的部署命令是
   `pwsh -NoProfile -File scripts/deploy.ps1`；1.1.0 仍可使用（把參數轉給 `npm run deploy`），下一個版本移除。
3. 部署後 Bot 會在 Telegram 靜音送出一則通知，列出上次通知之後每一版的新功能與修正；太長時截斷並附上 Releases 的連結。

Worker 的資料庫結構（schema）在新版本第一次執行時自動升級，而且只增不改，所以可以直接跨好幾版升級。
升級後有問題，用 `npm run deploy -- --versions` 找到之前的版本 ID，再用 `--rollback` 回去（見 [回退](rollback.zh-TW.md)）。

## 發版（維護者）

平常在 `develop` 開發，每個會改變 Bot 行為的 PR 在 CHANGELOG 的「未發布」寫一兩行。要發版時：

1. 開一個 PR 到 `develop`：
   - CHANGELOG 的「## 未發布」改成「## X.Y.Z（YYYY-MM-DD）」，上面再加一段空的「## 未發布」（含「### 新功能」「### 修正」）。
   - `package.json` 與 `package-lock.json` 的版本改成 X.Y.Z（`npm version X.Y.Z --no-git-tag-version`）。
   - 上次發版後改過部署設定（`wrangler.jsonc`、`.env.example`、`package.json` 的 `cloudflare`）時，先用
     `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/develop` 在測試帳戶跑一次
     Deploy to Cloudflare 按鈕：部署成功、Worker 首頁設好 webhook、`/status` 有回應。測試要用另一個 Bot。
2. 合併後，開 PR 把 `develop` 合併到 `main`。
3. 在 `main` 的合併 commit 上打 tag 並建立 GitHub Release，內容是 CHANGELOG 的那一段：

   ```powershell
   git tag -a vX.Y.Z -m "Gleaner X.Y.Z"
   git push origin vX.Y.Z
   gh release create vX.Y.Z --title "Gleaner X.Y.Z" --notes-file <CHANGELOG 那一段存成的檔案>
   ```

4. 部署到自己的環境，確認 Bot 的通知標題是「已更新到 X.Y.Z」。

更新 `main`、打 tag、建立 Release 都屬於 L4，Agent 每一步都要先取得擁有者的同意（全域規則「自主等級與授權」）。
