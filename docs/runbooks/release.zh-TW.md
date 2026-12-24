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

### 用 Deploy to Cloudflare 按鈕部署的

不需要安裝任何工具，在 GitHub 網頁上操作。

**第一次升級前，先加入「更新 Gleaner」（只要做一次）**：按鈕建立複本時不會複製 `.github` 資料夾，
所以複本裡沒有這個 workflow（2026-12-07 實測）。

1. 打開按鈕在妳的 GitHub 建立的 Gleaner 複本，在 README 的「安裝與升級」按 **加入「更新 Gleaner」**。
   GitHub 會開啟建立檔案的頁面，檔名和內容都已經填好。要用妳的複本裡的 README：上游 repo 的同一個連結會開到妳不能改的頁面。
2. 按 **Commit changes...**，再按 **Commit changes**。Cloudflare 會因為這次推送重新部署一次，內容不變。
3. 內容欄是空的時（這個連結用的是 GitHub 沒寫進文件的功能），改成手動建立：在 **Code** 分頁按 **Add file** → **Create new file**，
   檔名輸入 `.github/workflows/update.yml`，打開 https://raw.githubusercontent.com/Command1264/Gleaner/main/.github/workflows/update.yml
   全選複製，貼到內容欄，再照第 2 步 commit。
4. 點 **Actions** 分頁，左邊出現「更新 Gleaner」就完成了。之後每次升級都會留著，不用再加。

**每次升級**：

1. 看 [CHANGELOG](../../CHANGELOG.md) 或 [Releases](https://github.com/Command1264/Gleaner/releases) 中，目前版本之後每一版的內容。
2. 打開按鈕在妳的 GitHub 建立的 Gleaner 複本，點上方的 **Actions** 分頁，左邊選「更新 Gleaner」，
   按右邊的 **Run workflow**，再按綠色的 **Run workflow**。
3. 頁面上方出現「Workflow run was successfully requested.」，但執行紀錄要過幾秒才會出現，重新整理頁面就看得到。
   約半分鐘後，這次執行出現綠色勾勾（completed successfully）就是成功；紅色叉叉是失敗，點進去看哪一步出錯。
   點進成功的那次執行，摘要會寫「已更新到 Gleaner X.Y.Z」或「已經是最新的」；**Code** 分頁的 commit 紀錄也會多一筆
   「chore: 更新到 Gleaner X.Y.Z」。
   Cloudflare 收到推送後自動重新部署，15 分鐘內 Bot 會在 Telegram 通知新版本的內容。

更新會把複本的檔案換成最新的正式版本，只保留 Worker 名稱與 `wrangler.jsonc` 的設定值（`GLEANER_*`，Obsidian 版另外保留 R2 bucket 名稱）；
妳自己改過的其他檔案會被換掉（舊內容還在 git 歷史裡），`.github` 資料夾不會更新（「更新 Gleaner」本身有新版時，照上面的步驟
打開 `update.yml` 按編輯，換成新的內容）。在 Cloudflare 後台設定的 secret（API key）不受影響。

複本記得自己是哪個版本（基本版、完整版或 Obsidian 版，記在 `package.json` 的 `gleaner.variant`），升級後還是同一個版本。
1.4.0 以前建立的複本沒有這個記號，會照基本版升級，原本的設定值都保留。

**改功能開關**：打開複本裡的 `wrangler.jsonc`，按鉛筆圖示編輯 `vars` 裡的值（例如 `"GLEANER_AUTO_ORGANIZE": "1"`），
再按 **Commit changes**。Cloudflare 收到推送後會自動重新部署。不要在 Cloudflare 後台改「變數」：下次部署時會被
`wrangler.jsonc` 的值蓋掉（Cloudflare 的 Wrangler 設定文件，2026-12-11 版）。秘密（API key）仍在後台改。

**換版本**（例如基本版換成完整版）：

1. 先在 Cloudflare 後台打開這個 Worker，到 **設定** → **變數和秘密** → **新增**，類型選 **秘密**，加好新版本要的秘密。
   完整版要 `NOTION_CARDS_DATA_SOURCE_ID`（卡片資料庫的網址）、`ANTHROPIC_API_KEY`、`YOUTUBE_API_KEY`、`EXA_API_KEY`、`GEMINI_API_KEY`，
   用不到的 key 填 `-`。沒有先加，下一步的部署會失敗。
   換成 Obsidian 版時，另外先在 R2 建立名為 `gleaner-vault` 的 bucket：設定檔寫了 bucket 名稱，部署時 Wrangler 不會自動建立，沒有這個 bucket 部署可能失敗（尚未實測）。
2. 照「每次升級」執行「更新 Gleaner」，按 **Run workflow** 後在「換成哪個版本」選 `obsidian`（Obsidian 版）、`full`（完整版）或 `basic`（基本版），再按綠色的 **Run workflow**。
   這個選項是 1.4.0 才加的：之前加入的 `update.yml` 沒有這一欄，先照上面的步驟換成新的內容。
3. 換成 Obsidian 版後，照[安裝文件](install.zh-TW.md#另一種方式deploy-to-cloudflare-按鈕)「Obsidian 版部署完成後」的步驟設定密碼與 Remotely Save。
   換版本時自動分類與自動整理的開關會改成新版本的預設值，其他設定值保留。

### 用 npm run deploy 部署的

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
升級後有問題，用 `node scripts/deploy.ts --versions` 找到之前的版本 ID，再用 `--rollback` 回去（見 [回退](rollback.zh-TW.md)）；
用按鈕部署的，在 Cloudflare 後台這個 Worker 的 **Deployments** 頁回到之前的版本。

## 發版（維護者）

平常在 `develop` 開發，每個會改變 Bot 行為的 PR 在 CHANGELOG 的「未發布」寫一兩行。要發版時：

1. 開一個 PR 到 `develop`：
   - CHANGELOG 的「## 未發布」改成「## X.Y.Z（YYYY-MM-DD）」，上面再加一段空的「## 未發布」（含「### 重點」「### 新功能」「### 修正」）。
     把這一版的「重點」整理成最多 5 行、由重到輕排：部署通知與升級提醒只列重點，其他附 GitHub 連結（#80）。
   - `package.json` 與 `package-lock.json` 的版本改成 X.Y.Z（`npm version X.Y.Z --no-git-tag-version`）。
   - 上次發版後改過部署設定（`wrangler.jsonc`、`.env.example`、`package.json` 的 `cloudflare`）或
     `tools/variants/` 時，先在測試帳戶跑一次 Obsidian 版的按鈕（#194：只測涵蓋最多欄位的版本，其他版本由測試檢查）：
     1. 從 `develop` 開暫時分支 `agent/release-test-obsidian`，執行 `node scripts/variant.ts --variant obsidian --to .`，commit 後推送。
     2. 用 `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/agent/release-test-obsidian`
        在測試帳戶部署：每個欄位都看得到說明、部署成功、Worker 首頁設好 webhook、`/status` 有回應。測試用現有的測試 Bot。
        再在管理畫面輸入加密密碼、按「匯出」，確認 R2 的 vault 資料夾有加密的檔案。
     3. 測完刪掉測試 Worker、按鈕建立的複本 repo 與暫時分支。
   - 只想在測試帳戶試新版本時，用本機憑證檔部署（不經過按鈕，不能代替上面的按鈕測試）：
     `npm run deploy:test -- --account <測試帳戶 ID>`，第一次先執行 `npm run deploy:test -- --login`，授權頁只選測試帳戶。
     憑證放在 `<專案資料夾>/secrets/gleaner.test.env`；Bot、資料庫或帳戶和正式環境相同時會停止。測完加 `--delete` 刪除測試 Worker。
2. 合併後，開 PR 把 `develop` 合併到 `main`。
3. 在 `main` 的合併 commit 上打 tag 並建立 GitHub Release，內容是 CHANGELOG 的那一段：

   ```powershell
   git tag -a vX.Y.Z -m "Gleaner X.Y.Z"
   git push origin vX.Y.Z
   gh release create vX.Y.Z --title "Gleaner X.Y.Z" --notes-file <CHANGELOG 那一段存成的檔案>
   ```

4. 到 **Actions** 分頁確認「更新部署按鈕分支」成功：`deploy/basic`、`deploy/full`、`deploy/obsidian` 各多一個「Gleaner vX.Y.Z（版本）」commit。
   失敗時修好後在這個 workflow 按 **Run workflow**，填同一個 tag 補跑。
5. 部署到自己的環境，確認 Bot 的通知標題是「已更新到 X.Y.Z」。
6. 有第 1 步的按鈕測試複本時，照「升級（使用者）」加入「更新 Gleaner」並執行：推送成功、Workers Builds 重新部署、
   Worker 名稱與設定值沒變（1.1.0 起實測，#54）。

更新 `main`、打 tag、建立 Release 都屬於 L4，Agent 每一步都要先取得擁有者的同意（全域規則「自主等級與授權」）。
