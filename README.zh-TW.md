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
- **用量與預算**：`/usage` 看 Cloudflare 免費額度與 Claude 花費，接近上限時自動降級，也可以用 `/pause`、`/resume` 手動暫停與恢復背景工作；額度用完時分享先暫存，恢復後補存。
- **部署通知**：每次部署後 Bot 靜音通知新功能與修正；跳過幾版直接升級時，列出中間每一版的內容。

開發歷程與各階段的完成條件見 [ROADMAP](docs/ROADMAP.md)，變更見 [CHANGELOG](CHANGELOG.md)。
1.0.0 以前的文件與變更紀錄裡的 #編號（例如 #124、PR #167）指的是開發期間私人 repo 的 issue 與 PR，和這個 repo 的編號對不上。

## 各平台能讀到的內容

Gleaner 只讀公開內容、不登入，只用官方端點或作者同意過的少數其他端點。沒有另外寫日期的都是 2026-12-06 查證。
細節、來源與實測結果見[平台能力查證](docs/research/platform-capabilities.md)。

| 平台 | 能讀到 | 讀不到 | 怎麼解除上限 |
|---|---|---|---|
| X | 作者、貼文文字（最多 2,000 字）、引用的貼文、第一支影片（逐字稿） | 長文只讀到前約 275 字；X 文章（Article）只有標題與約 38 字開頭，沒有正文；圖片；串文與回覆 | 官方 X API v2：每則 US$0.005，需要開發者帳號與儲值。Gleaner 還沒支援 |
| Threads | 作者與貼文開頭（實測約 200 字）；有 Exa key 時是全文（最多 3,000 字，分享短網址也可以）；同一位作者接續的貼文（最多 25 則） | 圖片、影片、別人的留言 | 官方 Threads API：讀別人的貼文需要 `threads_basic` 的 advanced access（Meta App Review 審核）。還沒支援；個人開發者能不能通過審核未確認 |
| Instagram | 貼文說明、作者、Reels 影片（逐字稿，沒有旁白時看 3 張畫面；最長 10 分鐘、20 MB） | 輪播圖片、留言 | 官方沒有能讀更多的方式。改轉傳圖片或影片檔給 Bot |
| Facebook | 從 Cloudflare 讀不到：官方 oEmbed 只回空的嵌入框（2026-11-30 實測），連結先當書籤 | 貼文與影片文字 | 官方沒有其他方式。轉傳截圖，或在「人工補充」寫內容 |
| YouTube | 標題、頻道、說明、章節、頻道主自己的留言最多 3 則、熱門留言 5 則、長度（有 YouTube API key 時；沒有時只有標題與作者）；有 Exa key 時，Exa 有字幕就加上（最多 3,000 字；實測 8 支中 2 支有） | 沒有字幕的影片的語音與畫面 | 官方 API 下載字幕需要該影片的編輯權限，別人的影片做不到 |
| Bluesky | 作者、全文、連結卡片、同一位作者接續的貼文（最多 25 則） | 圖片、引用的貼文、別人的留言 | — |
| 一般網頁 | 標題、簡介、正文（最多 3,000 字） | 要 JavaScript 才顯示的內容、付費牆、要登入的頁面 | 網站擋掉 Gleaner 時可以改向 Exa 拿：每頁 US$0.001，免費方案每月 US$10 額度（2026-12-03 查證） |

**原文不完整**（X 長文與 X 文章只讀到開頭，或社群貼文看起來沒講完，例如結尾是 👇、寫「連結在留言」）：Gleaner 保留讀得到的部分，照常寫卡片，但不刪收件匣頁面，把 `Status` 標「待人工補充」，
Bot 回覆提醒妳在「人工補充」貼上原文或後續內容（沒講完的貼文不想補時，刪掉收件匣那一頁就好）。貼好之後，在 Claude Code 執行 `/gleaner-organize`，或再分享一次同一個網址，
原文就會併進同一張卡片（同一個來源 Key），收件匣頁面才刪除。自動整理關閉時不寫卡片，一樣標「待人工補充」並在回覆提醒。

## 安裝與升級

| 版本 | 功能 | 要準備 | 部署 |
|---|---|---|---|
| 基本版 | 收件存進 Notion、自動分類（免費的 Workers AI） | Telegram Bot、Notion integration、收件匣 | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/basic) |
| 完整版 | 基本版加上自動整理成卡片；有 Claude API key 時用 Claude 分類 | 再加卡片資料庫；Claude、YouTube、Exa、Gemini 的 key 都是選用（填 `-`） | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/full) |
| 完整版＋Obsidian | 完整版加上加密同步到 Obsidian；可以開自動稽核 | 再加 Cloudflare 帳戶開通 R2（可能要填付款方式）；部署後在管理畫面輸入加密密碼 | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/obsidian) |

- 不用終端機：按上表的按鈕，在瀏覽器裡部署 Gleaner；之後可以在「更新 Gleaner」換版本。按之前先建立 Notion 收件匣，並讀
  [按鈕一節](docs/runbooks/install.zh-TW.md#另一種方式deploy-to-cloudflare-按鈕)。升級在複本的 Actions 分頁按一下。
- 按鈕部署的人，第一次升級前做一次：**在 GitHub 上打開妳的複本的這份 README**，按
  [加入「更新 Gleaner」](../../new/main?filename=.github/workflows/update.yml&value=%23%20%E6%9B%B4%E6%96%B0%20Gleaner%EF%BC%88%2354%EF%BC%89%EF%BC%9A%E7%B5%A6%E7%94%A8%20Deploy%20to%20Cloudflare%20%E6%8C%89%E9%88%95%E9%83%A8%E7%BD%B2%E7%9A%84%E4%BA%BA%E3%80%82%E5%88%B0%E8%87%AA%E5%B7%B1%20repo%20%E7%9A%84%20Actions%20%E5%88%86%E9%A0%81%E6%8C%89%E3%80%8CRun%20workflow%E3%80%8D%EF%BC%8C%0A%23%20%E5%B0%B1%E6%8A%8A%E6%AA%94%E6%A1%88%E6%8F%9B%E6%88%90%20Command1264%2FGleaner%20%E6%9C%80%E6%96%B0%E7%9A%84%E6%AD%A3%E5%BC%8F%E7%89%88%E6%9C%AC%E4%B8%A6%E6%8E%A8%E9%80%81%EF%BC%9BCloudflare%20Workers%20Builds%20%E6%94%B6%E5%88%B0%E6%8E%A8%E9%80%81%E5%BE%8C%E8%87%AA%E5%8B%95%E9%87%8D%E6%96%B0%E9%83%A8%E7%BD%B2%E3%80%82%0A%23%20Worker%20%E5%90%8D%E7%A8%B1%E8%88%87%20wrangler.jsonc%20%E7%9A%84%E8%A8%AD%E5%AE%9A%E5%80%BC%E6%9C%83%E4%BF%9D%E7%95%99%EF%BC%88scripts%2Fupgrade.ts%EF%BC%89%EF%BC%9B.github%20%E8%B3%87%E6%96%99%E5%A4%BE%E4%B8%8D%E6%9C%83%E6%9B%B4%E6%96%B0%EF%BC%88GITHUB_TOKEN%20%E4%B8%8D%E8%83%BD%E6%94%B9%20workflow%20%E6%AA%94%EF%BC%89%E3%80%82%0A%23%20%E6%8C%89%E9%88%95%E5%BB%BA%E7%AB%8B%E8%A4%87%E6%9C%AC%E6%99%82%E4%B8%8D%E6%9C%83%E8%A4%87%E8%A3%BD%20.github%EF%BC%8C%E4%BD%BF%E7%94%A8%E8%80%85%E7%AC%AC%E4%B8%80%E6%AC%A1%E5%8D%87%E7%B4%9A%E5%89%8D%E8%A6%81%E8%87%AA%E5%B7%B1%E6%8A%8A%E9%80%99%E5%80%8B%E6%AA%94%E6%A1%88%E5%8A%A0%E9%80%B2%E8%A4%87%E6%9C%AC%EF%BC%9AREADME%20%E7%9A%84%E9%80%A3%E7%B5%90%E5%B7%B2%E9%A0%90%E5%A1%AB%E5%85%A7%E5%AE%B9%EF%BC%88docs%2Frunbooks%2Frelease.zh-TW.md%E3%80%8C%E5%8D%87%E7%B4%9A%E3%80%8D%EF%BC%89%E3%80%82%0A%23%20%E6%94%B9%E4%BA%86%E9%80%99%E5%80%8B%E6%AA%94%E6%A1%88%E4%B9%8B%E5%BE%8C%E5%9F%B7%E8%A1%8C%20node%20scripts%2Freadme-link.ts%20%E6%9B%B4%E6%96%B0%20README%20%E7%9A%84%E9%80%A3%E7%B5%90%E3%80%82%0Aname%3A%20%E6%9B%B4%E6%96%B0%20Gleaner%0A%0Aon%3A%0A%20%20workflow_dispatch%3A%0A%20%20%20%20inputs%3A%0A%20%20%20%20%20%20variant%3A%0A%20%20%20%20%20%20%20%20%23%20%E9%83%A8%E7%BD%B2%E6%8C%89%E9%88%95%E7%9A%84%E7%89%88%E6%9C%AC%EF%BC%88%23194%EF%BC%89%E3%80%82%E7%95%99%E7%A9%BA%EF%BC%9D%E4%BF%9D%E7%95%99%E7%9B%AE%E5%89%8D%E7%9A%84%E7%89%88%E6%9C%AC%E3%80%82%E6%8F%9B%E7%89%88%E6%9C%AC%E5%89%8D%E5%85%88%E5%9C%A8%20Cloudflare%20%E5%BE%8C%E5%8F%B0%E5%8A%A0%E5%A5%BD%E6%96%B0%E7%89%88%E6%9C%AC%E8%A6%81%E7%9A%84%E7%A7%98%E5%AF%86%E3%80%82%0A%20%20%20%20%20%20%20%20description%3A%20%22%E6%8F%9B%E6%88%90%E5%93%AA%E5%80%8B%E7%89%88%E6%9C%AC%EF%BC%88%E4%B8%8D%E6%8F%9B%E5%B0%B1%E7%95%99%E7%A9%BA%EF%BC%89%EF%BC%9Abasic%EF%BC%9D%E5%9F%BA%E6%9C%AC%E7%89%88%E3%80%81full%EF%BC%9D%E5%AE%8C%E6%95%B4%E7%89%88%E3%80%81obsidian%EF%BC%9D%E5%AE%8C%E6%95%B4%E7%89%88%EF%BC%8BObsidian%22%0A%20%20%20%20%20%20%20%20type%3A%20choice%0A%20%20%20%20%20%20%20%20options%3A%20%5B%22%22%2C%20%22basic%22%2C%20%22full%22%2C%20%22obsidian%22%5D%0A%20%20%20%20%20%20%20%20default%3A%20%22%22%0A%0Apermissions%3A%0A%20%20contents%3A%20write%0A%0Aconcurrency%3A%0A%20%20group%3A%20update-gleaner%0A%0Ajobs%3A%0A%20%20update%3A%0A%20%20%20%20%23%20%E4%B8%8A%E6%B8%B8%20repo%20%E8%87%AA%E5%B7%B1%E4%B8%8D%E9%9C%80%E8%A6%81%E6%9B%B4%E6%96%B0%E3%80%82%0A%20%20%20%20if%3A%20github.repository%20%21%3D%20%27Command1264%2FGleaner%27%0A%20%20%20%20runs-on%3A%20ubuntu-latest%0A%20%20%20%20steps%3A%0A%20%20%20%20%20%20%23%20%E7%89%88%E6%9C%AC%E7%94%A8%20commit%20SHA%20%E9%8E%96%E5%AE%9A%EF%BC%88%E8%88%87%20ci.yml%20%E7%9B%B8%E5%90%8C%EF%BC%89%E3%80%82%0A%20%20%20%20%20%20-%20uses%3A%20actions%2Fcheckout%403d3c42e5aac5ba805825da76410c181273ba90b1%20%23%20v7.0.1%0A%20%20%20%20%20%20-%20uses%3A%20actions%2Fsetup-node%408fccf151e3ba8038c300f83b40c8fd1e94f9c5ce%20%23%20v7.2.0%0A%20%20%20%20%20%20%20%20with%3A%0A%20%20%20%20%20%20%20%20%20%20node-version%3A%2024%0A%20%20%20%20%20%20-%20name%3A%20%E4%B8%8B%E8%BC%89%E6%9C%80%E6%96%B0%E7%9A%84%E6%AD%A3%E5%BC%8F%E7%89%88%E6%9C%AC%0A%20%20%20%20%20%20%20%20env%3A%0A%20%20%20%20%20%20%20%20%20%20GH_TOKEN%3A%20%24%7B%7B%20github.token%20%7D%7D%0A%20%20%20%20%20%20%20%20run%3A%20%7C%0A%20%20%20%20%20%20%20%20%20%20tag%3D%24%28gh%20api%20repos%2FCommand1264%2FGleaner%2Freleases%2Flatest%20--jq%20.tag_name%29%0A%20%20%20%20%20%20%20%20%20%20if%20%21%20%5B%5B%20%22%24tag%22%20%3D%7E%20%5Ev%3F%5B0-9%5D%2B%5C.%5B0-9%5D%2B%5C.%5B0-9%5D%2B%24%20%5D%5D%3B%20then%20echo%20%22%3A%3Aerror%3A%3A%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC%E7%9A%84%E5%90%8D%E7%A8%B1%E7%9C%8B%E4%B8%8D%E6%87%82%EF%BC%9A%24tag%22%3B%20exit%201%3B%20fi%0A%20%20%20%20%20%20%20%20%20%20mkdir%20-p%20%22%24RUNNER_TEMP%2Fgleaner%22%0A%20%20%20%20%20%20%20%20%20%20gh%20api%20%22repos%2FCommand1264%2FGleaner%2Ftarball%2F%24tag%22%20%3E%20%22%24RUNNER_TEMP%2Fgleaner.tar.gz%22%0A%20%20%20%20%20%20%20%20%20%20tar%20-xzf%20%22%24RUNNER_TEMP%2Fgleaner.tar.gz%22%20--strip-components%3D1%20-C%20%22%24RUNNER_TEMP%2Fgleaner%22%0A%20%20%20%20%20%20%20%20%20%20if%20%5B%20%21%20-f%20%22%24RUNNER_TEMP%2Fgleaner%2Fscripts%2Fupgrade.ts%22%20%5D%3B%20then%20echo%20%22%3A%3Aerror%3A%3A%24tag%20%E9%82%84%E4%B8%8D%E6%94%AF%E6%8F%B4%E8%87%AA%E5%8B%95%E6%9B%B4%E6%96%B0%E3%80%82%22%3B%20exit%201%3B%20fi%0A%20%20%20%20%20%20%20%20%20%20echo%20%22GLEANER_TAG%3D%24tag%22%20%3E%3E%20%22%24GITHUB_ENV%22%0A%20%20%20%20%20%20-%20name%3A%20%E6%8F%9B%E6%88%90%E6%96%B0%E7%89%88%E7%9A%84%E6%AA%94%E6%A1%88%0A%20%20%20%20%20%20%20%20env%3A%0A%20%20%20%20%20%20%20%20%20%20VARIANT%3A%20%24%7B%7B%20inputs.variant%20%7D%7D%0A%20%20%20%20%20%20%20%20run%3A%20node%20%22%24RUNNER_TEMP%2Fgleaner%2Fscripts%2Fupgrade.ts%22%20--to%20%22%24GITHUB_WORKSPACE%22%20%24%7BVARIANT%3A%2B--variant%20%22%24VARIANT%22%7D%0A%20%20%20%20%20%20-%20name%3A%20%E6%8E%A8%E9%80%81%EF%BC%88Cloudflare%20%E6%9C%83%E8%87%AA%E5%8B%95%E9%87%8D%E6%96%B0%E9%83%A8%E7%BD%B2%EF%BC%89%0A%20%20%20%20%20%20%20%20run%3A%20%7C%0A%20%20%20%20%20%20%20%20%20%20git%20add%20-A%0A%20%20%20%20%20%20%20%20%20%20if%20git%20diff%20--cached%20--quiet%3B%20then%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%E5%B7%B2%E7%B6%93%E6%98%AF%E6%9C%80%E6%96%B0%E7%9A%84%20%24GLEANER_TAG%EF%BC%8C%E4%B8%8D%E9%9C%80%E8%A6%81%E6%9B%B4%E6%96%B0%E3%80%82%22%20%7C%20tee%20-a%20%22%24GITHUB_STEP_SUMMARY%22%0A%20%20%20%20%20%20%20%20%20%20%20%20exit%200%0A%20%20%20%20%20%20%20%20%20%20fi%0A%20%20%20%20%20%20%20%20%20%20git%20config%20user.name%20%22github-actions%5Bbot%5D%22%0A%20%20%20%20%20%20%20%20%20%20git%20config%20user.email%20%2241898282%2Bgithub-actions%5Bbot%5D%40users.noreply.github.com%22%0A%20%20%20%20%20%20%20%20%20%20git%20commit%20-q%20-m%20%22chore%3A%20%E6%9B%B4%E6%96%B0%E5%88%B0%20Gleaner%20%24GLEANER_TAG%22%0A%20%20%20%20%20%20%20%20%20%20git%20push%0A%20%20%20%20%20%20%20%20%20%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%E5%B7%B2%E6%9B%B4%E6%96%B0%E5%88%B0%20Gleaner%20%24GLEANER_TAG%E3%80%82Cloudflare%20%E6%9C%83%E5%9C%A8%E5%B9%BE%E5%88%86%E9%90%98%E5%85%A7%E9%87%8D%E6%96%B0%E9%83%A8%E7%BD%B2%EF%BC%8C%E4%B9%8B%E5%BE%8C%2015%20%E5%88%86%E9%90%98%E5%85%A7%20Bot%20%E6%9C%83%E5%9C%A8%20Telegram%20%E9%80%9A%E7%9F%A5%E6%96%B0%E7%89%88%E6%9C%AC%E7%9A%84%E5%85%A7%E5%AE%B9%E3%80%82%22%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%22%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%E6%9B%B4%E6%96%B0%E5%85%A7%E5%AE%B9%EF%BC%9Ahttps%3A%2F%2Fgithub.com%2FCommand1264%2FGleaner%2Freleases%2Ftag%2F%24GLEANER_TAG%22%0A%20%20%20%20%20%20%20%20%20%20%7D%20%3E%3E%20%22%24GITHUB_STEP_SUMMARY%22%0A)，檔名和內容已經填好，按 **Commit changes...** 再按 **Commit changes** 就完成。
  按鈕建立複本時不會複製 `.github` 資料夾，所以複本一開始沒有這個 workflow。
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
| [src/](src/) | Cloudflare Worker 與 Durable Object：`InboxDO`（收件、分類、整理、回覆）、`VaultDO`（匯出到 R2）、`LaneDO`（同時處理的通道）；`src/mcp/` 是給 Claude 連的遠端 MCP（Claude App 的自訂連接器或 Claude Code；[安裝第 10 步](docs/runbooks/install.zh-TW.md#10-連接-claude-code選用)） |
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
node scripts/dev.ts --check-only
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
