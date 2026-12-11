# 回退到舊版本

[English](rollback.md) | **繁體中文**

> 這是中文翻譯；英文版是主要維護版本，兩版內容不同時以英文版為準。

新版本部署後有問題（Bot 不回、`/health` 失敗、log 一直出錯）時，把 Worker 換回上一個能用的版本。
回退只換程式碼，Durable Object 的資料（收件、回覆、用量、匯出狀態）、R2 與 secret 都不變。

來源與查證日期：Cloudflare
[Rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/)、
[Wrangler Workers 指令](https://developers.cloudflare.com/workers/wrangler/commands/workers/)、
[SQLite Storage API 的 PITR](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)（2026-11-30）。

## 什麼時候可以回退

- 只能回到最近 100 個發布的版本；超過 30 天的版本可能被刪除，刪除後就不能回退。
- 兩個版本之間如果改過 Durable Object 類別（`wrangler.jsonc` 的 `migrations`），或目標版本綁定的 R2 bucket 已不存在，
  Cloudflare 會擋下回退。
- 資料庫 schema：InboxDO 從 7266e3f4 之後的下一次部署（2026-11-30 夜間重構）起，程式碼遇到比自己新的 schema 只記警告 `schema_newer_than_code`，照常運作
  （`src/inbox-schema.ts` 的 `migrate`）。所以每個 migration 都要「只增不改」：新表、索引、可為 NULL 或有預設值的欄位；
  不改名、不刪欄位、不改既有欄位的意思。VaultDO 的 schema 一律用 `IF NOT EXISTS`，本來就相容。
- **不要回到 `7266e3f4-eba4-4ad8-a5a7-95c689580a0f`（2026-11-30 13:40 UTC）之前的版本**：那些版本遇到較新的 schema 會丟
  `unsupported_schema_version`，InboxDO 無法啟動。7266e3f4 本身的 schema 是 v11，和之後只增不改的版本相容到 v11 為止；
  之後的版本若加了 v12 以上的 migration，就只能回到同樣會容忍新 schema 的版本。

- 「只增不改」只保證 schema 相容，不保證資料的意思相容：新版寫的 meta 鍵、狀態字串或新表，舊版看不懂也不會更新，
  回退期間會停在當時的值。再部署新版時要能容忍這些過時的值。每個 PR 的說明寫一行「回退注意」。
  例：2026-11-30 夜間重構把 R2 暫停通知改由 InboxDO 送（meta `vault_pause`）；回退到 7266e3f4 時若有還沒送出的暫停通知，當月那則通知會遺失。
- Notion 欄位也一樣：舊版用到的欄位被刪掉後，就不能回退到那些版本。
  **收件匣的「人工審查」欄位（#114）已在 2026-12-07 從正式與測試收件匣刪除（#4），不要回到 `23f854dd` 或更早的版本**：
  那些版本把「待人工補充」與按「復原」後的「不自動整理」寫進「人工審查」，欄位不存在時 Notion 會拒絕寫入，
  標「待人工補充」與「復原」都會失敗。`51f2dc07` 只讀不寫這一欄，欄位不存在時當成空白，可以回去；`16b77e4a` 起完全不用這一欄。
  刪除欄位時在這裡補上刪除日期（#139）。

## 正式版本紀錄

這張表只維護在中文版（英文版連到這裡）。新的在上面。回退前先看「回退注意」；版本 ID 用 `-Versions` 核對。部署與回退在任一個已 `npm ci` 的 worktree 執行
（建議保留一個專門用來部署與回退的 worktree）。

每次部署後開 PR 在這張表最上面加一列。1.0.0 起 `CHANGELOG.md` 只在發版時改（見 [發版與升級](release.zh-TW.md)）；
部署時「未發布」照樣打包，Bot 只通知還沒通知過的項目。
回退不必改 `CHANGELOG.md`；Bot 會自己通知「已回退」。

| 版本 ID | 部署日（UTC） | 內容 | 回退到更早版本時注意 |
|---|---|---|---|
| `9653c445-35c8-468a-ab37-9b743aa0ab77` | 2026-12-12 | 開發版（develop `24c6881`，版本號仍是 1.2.3）。PR #151：Telegram 登入與提案按鈕按下後原地顯示處理中；PR #153：遠端 MCP 新增 `reread_card`（重抓卡片原文，用到 Exa 記進 `/usage`）。沒有 schema 變更 | 回到 `7d6404dc`：按鈕按下後又會先跳提示、可以重複按；`reread_card` 消失，其他不受影響 |
| `7d6404dc-34a5-44e9-bdbd-0a904b25b31c` | 2026-12-11 | 開發版（develop `7ee3168`，版本號仍是 1.2.3）。只有 PR #148：管理畫面按鈕等待中的轉圈圈改成正中央；「已連線的 Agent」可以替每個連線取名（存在 `OAUTH_KV` 的 `gleaner-agent-name:<grant id>`），登入時間顯示到分鐘。沒有 schema 變更 | 回到 `a1dc436a`：轉圈圈又偏右下，「已連線的 Agent」只顯示程式自己的名稱；取過的名稱留在 `OAUTH_KV`，舊版不讀也不影響，再升級回來時會再出現 |
| `a1dc436a-6380-4e35-9b39-2e2ad5fee67c` | 2026-12-12 | 開發版（develop `5504908`，版本號仍是 1.2.3）。只有 PR #146：遠端 MCP 的 `list_cards` 讀得到卡片清單（之前一直回「匯出沒開」）。沒有 schema 變更 | 回到 `a51aa1f1`：`list_cards` 又會一直回錯誤，其他不受影響 |
| `a51aa1f1-70d8-40b2-b952-37e383f250ba` | 2026-12-11 | 開發版（develop `93e359f`，版本號仍是 1.2.3）。#133 第 2～5 步一起上線：PR #138～#144（分類樹存在 InboxDO、新增與改說明、改名合併刪除與全部復原、跟上 Notion 畫面裡的改名、管理畫面「分類」分頁、自動建議新增、遠端 MCP 與 OAuth 登入）。schema v21～v25；新增 Workers KV `OAUTH_KV`（部署時自動建立） | 回到 `4953a008`：舊版看到較新的 schema 只記警告。分類樹回到寫死的清單，管理畫面改過的分類與標籤會被分類與稽核當成不認得；正在跑的改名合併刪除會停住（Notion 一部分頁面已是新名稱）；累積的自動建議、Agent 的提案與遠端 MCP 都不能用。`OAUTH_KV` 留著不影響舊版 |
| `4953a008-ab34-4b2c-95c9-bf049fabd688` | 2026-12-10 | 開發版（develop `70c94ab`，版本號仍是 1.2.3）。Bot 行為只有 PR #135：新增身心與人際、科技產業動態、職涯與理財、實用軟體、娛樂與休閒、VTuber 六個分類與卡片標籤「瑪格麗特·諾爾絲」。部署前已在 Notion 收件匣與卡片資料庫加好選項，167 張卡片已改到新分類。沒有 schema 變更 | 回到 `02851dc2`：舊版的分類與標籤清單沒有這些新值；自動分類不會再選它們，自動稽核會把新分類的卡片當成不在清單裡（建議回退時先關自動稽核）。Notion 卡片不會自動改回 |
| `02851dc2-454a-4a38-a077-b99089e560b0` | 2026-12-09 | 開發版（develop `1182b11`，版本號仍是 1.2.3）。Bot 行為只有 PR #130：管理畫面拿掉多餘小標與預留訊息列（沒做成與測試結果改用對話框）、模型改用自製下拉選單、等待時按鈕裡轉圈與直線進度條；`/app/api/progress` 的每項進度多一個 `ratio`。沒有 schema 變更 | 回到 `3bd1a367`：只是畫面恢復舊樣式；資料不受影響 |
| `3bd1a367-5b20-4d68-8891-e05d01de44ea` | 2026-12-09 | 開發版（develop `fcca73e`，版本號仍是 1.2.3）。Bot 行為只有 PR #128：管理畫面也能改自動分類（同步給 VaultDO）、分類模型（一行一個）與整理模型，模型可以「測試」（實際呼叫一次、花費記進本月預算）。這次部署設定也開了自動稽核（每 7 天）。沒有 schema 變更；VaultDO `vault_meta` 多一個 `app_settings` | 回到 `7c95f663`：這三項回到部署設定，舊版忽略 `settings` 表裡這三項的紀錄，VaultDO 不讀 `app_settings`；資料不受影響 |
| `7c95f663-94f0-4f12-9ae8-aa1622ef0b4e` | 2026-12-09 | 開發版（develop `64811ab`，版本號仍是 1.2.3）。Bot 行為只有 PR #125：管理畫面第六版，「設定」分頁可以直接改自動整理、自動稽核與間隔、每月預算、換月日、同時處理數、檢查新版本，立刻生效（`POST /app/api/settings`）。schema v20：新增 `settings` 表（只增不改） | 回到 `ddf67f57`：舊版不讀 `settings` 表，管理畫面改過的值不再生效，全部回到部署設定；表留著不影響，再升級回來時沒被部署設定蓋過的值又會生效 |
| `ddf67f57-416b-4593-bdb6-2705acd55fa1` | 2026-12-09 | 開發版（develop `be50a76`，版本號仍是 1.2.3）。Bot 行為只有 PR #121：管理畫面稽核紀錄加上整體統計（同聊天室 `/audit` 訊息）與每批的標題列；沒有 schema 變更 | 回到 `17f6795c`：稽核紀錄沒有統計與批次標題，批次之間只有虛線；資料不受影響 |
| `17f6795c-77fb-4c21-9c23-f292f9d21807` | 2026-12-09 | 開發版（develop `0fb0b89`，版本號仍是 1.2.3）。Bot 行為只有 PR #120：自動稽核開關（預設關閉，這次部署也是關閉）；每月 Claude 預算從 US$100 改成 US$50（使用者要求，另一個專案也用同一份 API 額度）。schema v19：`audit_runs` 加 `auto`、`notice`、`notice_id`、`undo`、`undo_results` 欄位（只增不改） | 回到 `d5c8844a`：沒有自動稽核設定；舊程式碼照常讀寫 v19 的資料庫。預算是部署設定，回退後的值取決於回退時用的設定 |
| `d5c8844a-6804-4cf5-b8f8-10ce707ebfc4` | 2026-12-09 | 開發版（develop `e56bb58`，版本號仍是 1.2.3）。Bot 行為只有 PR #119：管理畫面稽核紀錄加上「下一批」、改成窄螢幕好讀的排版，只列已顯示過的批次；沒有 schema 變更 | 回到 `dfc46e65`：畫面上沒有「下一批」，要回聊天室按；已套用的卡片不受影響 |
| `dfc46e65-5029-42fe-9cfd-916d4d0f2014` | 2026-12-09 | 開發版（develop `0b2c8c5`，版本號仍是 1.2.3）。Bot 行為只有 PR #117：管理畫面第五版，在稽核紀錄套用或不套用 `/audit` 的建議（`POST /app/api/audit`，只限擁有者，和聊天室按鈕共用認領）；沒有 schema 變更 | 回到 `870a060d`：稽核紀錄變回只能看，照舊在聊天室按「全部套用」「不套用」；已套用的卡片不受影響 |
| `870a060d-a00e-4c1e-820d-1af7f6fbe4b0` | 2026-12-09 | 開發版（develop `72db536`，版本號仍是 1.2.3）。Bot 行為只有 PR #116：管理畫面的匯出與補讀進度在卡片裡自動更新（`GET /app/api/progress`，只限擁有者）；沒有 schema 變更 | 回到 `118bc7a7`：進度不再自動更新，要按「重新整理」；匯出與補讀本身不受影響 |
| `118bc7a7-909a-4f65-a0ff-453ac74f84a0` | 2026-12-09 | 開發版（develop `2dc96b3`，版本號仍是 1.2.3）。Bot 行為只有 PR #114：管理畫面第三版，「狀態」分頁的重試、匯出、補讀按鈕（`POST /app/api/commands`，只限擁有者；補讀與匯出刪除前先確認）；沒有 schema 變更 | 回到 `c974e819`：管理畫面沒有動作按鈕，照舊傳 `/retry`、`/export`、`/backfill`；已開始的補讀或匯出在背景照常進行 |
| `c974e819-35cd-4ece-9afb-693f6f914772` | 2026-12-08 | 開發版（develop `e7c26ef`，版本號仍是 1.2.3）。Bot 行為只有 PR #112：管理畫面第二版，可在「名單與稽核」增刪網域名單（`POST /app/api/domains`，只限擁有者，移除前先確認）；沒有 schema 變更 | 回到 `732519df`：管理畫面變回唯讀，名單照舊用 `/block` 管理；已改的名單資料留著不影響 |
| `732519df-74a6-42e6-bd8b-e9160c64122c` | 2026-12-08 | 開發版（develop `3a88063`，版本號仍是 1.2.3）。Bot 行為只有 PR #111：長條圖的浮動卡片底緣最低到 0% 線上方 8px，不再遮住日期；沒有 schema 變更 | 回到 `4a4b497a`：卡片在矮長條時會蓋住日期，其他不變 |
| `4a4b497a-a2bb-4aef-b77a-ce77c2c6a4a0` | 2026-12-08 | 開發版（develop `d513ece`，版本號仍是 1.2.3）。Bot 行為只有 PR #110：管理畫面長條圖改成欄位底色加浮動卡片、加上縱軸刻度；讀不到的網站標題縮短成「讀不到的網站（改用 Exa）」，細節放清單最後的＊註解；沒有 schema 變更 | 回到 `ab3b5b08`：長條圖改回上方提示，清單標題改回長版說明，其他不變 |
| `ab3b5b08-5c8f-4715-aad9-37db037edf57` | 2026-12-08 | 開發版（develop `542a39b`，版本號仍是 1.2.3）。Bot 行為只有 PR #109：管理畫面的長條圖指到就立刻顯示數字；讀不到的網站清單的說明改成「改用 Exa 讀」；沒有 schema 變更 | 回到 `dc17c027`：長條圖改回停一下才出現的提示，清單說明改回舊文字，其他不變 |
| `dc17c027-aa13-486c-8617-e6e6be85e3b5` | 2026-12-08 | 開發版（develop `dfa8d97`，版本號仍是 1.2.3）。Bot 行為只有 PR #107：新增唯讀的管理畫面 `/app`（Telegram Mini App），只讓擁有者看狀態、用量、設定與名單；沒有 schema 變更 | 回到 `66163149`（1.2.3）：`/app` 會變成 404，BotFather 的選單按鈕要改回預設（`/empty`），其他行為不變 |
| `66163149-225c-44d1-8303-1fc39e0edeeb` | 2026-12-08 | **1.2.3 正式版**（tag `v1.2.3`，`c91ef32`）。程式和開發版 `d0ece407` 相同（PR #101），只多了發版的 CHANGELOG 與版本號 | 回到 `ac754117`（1.2.2）：schema v18 的 `replies.recovered` 欄位留著不影響；舊版不會自動補發，`review` 的回覆照舊算進「需要人工檢查」 |
| `d0ece407-63d9-40ef-b605-dafe70fc6817` | 2026-12-08 | 開發版（develop `0892771`，版本號仍是 1.2.2）。Bot 行為只有 PR #101：回覆送出結果不明時，整批完成後自動補發一次最終結果；`/retry` 也重送沒確認送達的回覆。schema v18 新增 `replies.recovered` | 回到 `ac754117`：舊版看不到 `recovered` 欄位，只會照舊把 `review` 的回覆算進「需要人工檢查」，不會自動補發；欄位留著不影響 |
| `ac754117-0713-491a-bf88-b20b934477fc` | 2026-12-08 | **1.2.2 正式版**（tag `v1.2.2`，`be883fd`）。Bot 行為只有 PR #97：`/usage 某天`／`/usage 某月` 列出讀取資料庫最多的 5 種查詢 | 回到 `8b712f41`：沒有 schema 變更；新版寫入的 `sql_read:` 用量列會留在用量表，舊版不讀它們，不影響其他數字 |
| `8b712f41-cd9b-4986-9837-de7cfc99cab3` | 2026-12-07 | **1.2.1 正式版**（tag `v1.2.1`，`1de2cc2`）。Bot 行為只有 PR #93：`/find` 結果標出「含關鍵字」的卡片。其他是文件（更換 key、回退紀錄）與發版 | 回到 `53f02499`：沒有 schema 變更，回退後 `/find` 不再標「含關鍵字」。不要回到 `78fb0d4a` 或更早，那些版本可能帶著舊的 Anthropic key |
| `53f02499-9a3f-4b97-85c6-8fab155a2f1b` | 2026-12-07 | 1.2.0 同一份程式（`1f3a366`）重新部署，只更換 `ANTHROPIC_API_KEY`（2026-12-08 使用者換 key） | 回到 `78fb0d4a` 或更早的版本時，Worker 可能帶回舊的 Anthropic key；舊 key 停用後分類會改用 Workers AI。回退後再用目前的憑證檔部署一次 |
| `78fb0d4a-3e80-4752-9794-6e9be235018b` | 2026-12-07 | **1.2.0 正式版**（tag `v1.2.0`，`1f3a366`）。Bot 行為只有 PR #87：`/find` 混入標題與摘要的關鍵字比對，單字查詢也找得到（ADR 0008 修訂）。1.1.1 只改文件，沒有部署；PR #86（CI）、#88（`/gleaner-find` Skill）、#89（README 預填連結）、#90（發版）不改 Bot 行為 | 回到 `b4076ebd`：沒有 schema 變更；VaultDO `similarCards` 多的選填參數舊版會忽略，回退後 `/find` 恢復只用向量 |
| `b4076ebd-9cda-477f-94b2-0904a14b47ef` | 2026-12-07 | **1.1.0 正式版**（tag `v1.1.0`，`d663a31`）。Bot 行為只有 PR #81：部署通知只列 CHANGELOG 的「重點」，其他附 GitHub 連結（#80）。PR #76、#77（按鈕複本的「更新 Gleaner」workflow）、#78（發版、按鈕欄位說明）不改 Bot 行為 | 回到 `5e32fee4`：沒有 schema 變更；meta `deploy_notes` 可能多了 `highlights` 欄位，舊版會忽略。回退後部署通知恢復列出全部項目 |
| `5e32fee4-bef0-4a9e-bd80-127f3e4f2466` | 2026-12-07 | 公開 repo PR #74：每天查一次 GitHub 最新 Release，有新的正式版本時 Bot 靜音提醒（`GLEANER_UPDATE_CHECK`，設定檔 `updateCheck`）。PR #67（設定精靈建立 Notion 資料庫）、#73（README 按鈕）不改 Bot 行為 | 回到 `641c3c4a`：沒有 schema 變更；舊版不查新版本，meta 的 `update_check_at`、`update_notified` 留著不影響 |
| `641c3c4a-4cd0-40b3-bd23-0e806a4895f9` | 2026-12-07 | 公開 repo PR #69：讀取成功後，YouTube 影片向 Exa 補讀字幕、Threads 貼文向 Exa 補讀全文（需要 `EXA_API_KEY`）。PR #65、#66、#68 只有文件、CI 與測試設定 | 回到 `0eda060c`：沒有 schema 變更；YouTube 與 Threads 回到只讀 Data API、og 標籤，`/usage` 的 Exa 一行改回「讀不到的網站」；已寫進收件匣頁面與卡片的字幕和全文不受影響 |
| `0eda060c-0cef-4b99-ab0d-df9eab765e18` | 2026-12-07 | 公開 repo PR #63：X 長文與文章只讀到開頭時，收件匣頁面保留並標「待人工補充」，Bot 提醒在「人工補充」貼上原文、再傳一次連結就併進卡片；README 說明各平台能拿到多少內容。PR #64 只有文件 | 回到 `1625ead3`：沒有 schema 變更；舊版不認得「只讀到開頭」的跳過原因，這些收件匣頁面會留在「待人工補充」，貼好原文後改用 `/gleaner-organize` 整理 |
| `1625ead3-36d5-4410-958c-5a1165f3c8e9` | 2026-12-06 | 公開 repo PR #61：Worker 首頁（`GET /`）顯示設定有沒有填；部署按鈕裝的 Worker 打開首頁時自動設定 webhook（正式部署 `GLEANER_AUTO_WEBHOOK=0`）；沒設定 `TELEGRAM_WEBHOOK_SECRET` 時由 Bot token 推導 | 回到 `808297d6`：沒有 schema 變更；舊版 `GET /` 回 404，`TELEGRAM_WEBHOOK_SECRET` 一定要有（正式環境有設定，不受影響） |
| `808297d6-a1cf-400b-8375-26ae7199be64` | 2026-12-06 | 公開 repo PR #58、#59：部署按鈕用的預設設定（R2 與匯出金鑰改成同步時才加）；新手模式，Anthropic 與 YouTube 的 key 改成選用，`/status` 列出缺少的 key | 回到 `a5dd15de`：沒有 schema 變更；舊版要求 ANTHROPIC_API_KEY、YOUTUBE_API_KEY 一定要有，`/status` 不列出缺少的 key |
| `a5dd15de-e7b0-4690-a986-81c27bc0d64b` | 2026-12-05 | 公開 repo PR #55：新指令 `/find`，用一句模糊的話以卡片向量找回最像的 8 張卡片 | 回到 `4ae8ee02`：沒有 schema 變更；舊版不認得 `/find`，`/help` 與指令選單也不再列出它 |
| `4ae8ee02-12f2-496e-99d7-e787c354b645` | 2026-12-05 | 公開 repo PR #49：分類的既有標籤用快照，快取還有效時新增標籤接在快取點之後，不再讓整段快取重新寫入 | 回到 `913347d3`：沒有 schema 變更；InboxDO 新增的 meta `classify_tag_snapshot` 舊版忽略；分類的既有標籤又會在每次新增標籤時整段重新寫入快取 |
| `913347d3-c8c7-4353-81b9-7dd702236aaa` | 2026-12-05 | 公開 repo PR #47：讀一般網頁改用瀏覽器常見的 Accept（techapple.com 對 `text/html,application/json` 回 502）；暫時性錯誤重試用完改問 Exa；回覆的網域前後留空白 | 回到 `60eb3320`：沒有 schema 變更；techapple.com 之類的網站又會回 502，重試用完直接標「待人工補充」，回覆的網域又會連到前後的中文 |
| `60eb3320-7ff7-4222-9281-6bb3e029f220` | 2026-12-05 | 公開 repo PR #45：`/audit` 按「下一批」先收起舊訊息按鈕，再發新訊息 | 回到 `49b02b87`：沒有 schema 變更；舊版先發新訊息再收起舊訊息的按鈕 |
| `49b02b87-458b-4429-986f-9eb605ea5e95` | 2026-12-05 | 公開 repo PR #43：`/audit` 判斷與套用改在背景跑，回覆重試不再等套用完 | 回到 `f0521689`：沒有 schema 變更；舊版 alarm 又會等套用完，套用中修改訊息失敗時要等套用完才重試 |
| `f0521689-90b0-4067-97c7-59f98bb6bce5` | 2026-12-05 | 公開 repo PR #41：`/audit` 套用中按「下一批」不等套用完；看過與套用後的紀錄失敗會重試；進度改寫成「已檢查 N 張」 | 回到 `3da0f11e`：InboxDO schema v17 只新增 `audit_batches.applied_marked`，舊版忽略；舊版按鈕又會等套用完才回應，記錄失敗不重試 |
| `3da0f11e-9092-41b8-9bdc-d0080d44a992` | 2026-12-05 | 公開 repo PR #38：`/audit` 批次佇列（背景預先判斷、「全部套用」變成「正在套用…」、「下一批」開新訊息），修正套用過的卡片又出現 | 回到 `2b2e5bf1`：InboxDO schema v16（`audit_runs`、`audit_batches`、`audit_judged`）與 VaultDO 新增的表（`vault_audit_groups`、`vault_audit_rank`）、欄位（`vault_cards.text_hash`、`vault_audit.text_hash`／`labels`／`applied`）只增不改，舊版忽略；新版記的判斷紀錄 `hash` 是空字串，舊版看不懂，判斷過的卡片可能再出現一次；新版送出的 /audit 按鈕在舊版回「已經套用、取消或過期」，重傳 `/audit` 即可 |
| `2b2e5bf1-2955-4089-a476-8c7dd7a01092` | 2026-12-04 | 公開 repo PR #36：`/audit` 先回「正在檢查」「正在套用」，完成後改同一則訊息 | 回到 `c08fa4e3`：沒有 schema 變更；回退時若有 `/audit` 正停在「正在…」，那則不會再更新，重傳 `/audit` 即可 |
| `c08fa4e3-9bc8-4238-8a72-e7337379e26f` | 2026-12-04 | 公開 repo PR #34：`/audit` 分批，記下判斷過的卡片，用「下一批」繼續（#30） | 回到 `4b4dfcc7`：VaultDO 新增的 `vault_audit` 表與 InboxDO 的 meta（`audit_remaining`、`audit_next`）只增不改，舊版忽略；`/audit` 回到每次重看最可疑的 20 張 |
| `4b4dfcc7-d478-44f6-89b0-29c032ffe2e5` | 2026-12-04 | 公開 repo PR #32：自動整理改用卡片向量找相似卡片（可能同主題與標籤參考，#26、#29） | 回到 `ef17c7f2`：沒有 schema 變更；InboxDO 新增的 meta（`organize_columns_at`、`organize_related_column`）舊版忽略，舊版會重新讀全部卡片清單 |
| `ef17c7f2-0ce8-43c3-875f-b9e8ab625d29` | 2026-12-04 | 公開 repo PR #27：卡片向量（bge-m3，存在 VaultDO）與 `/audit` 標籤分類稽核；`/usage` 列稽核費用與向量 Neurons | 回到 `658a1fd6`：VaultDO 新增的 `vault_vectors` 表與 InboxDO 的稽核 meta 只增不改，舊版忽略；`/audit` 變成未知指令，BotFather 選單要改回七行 |
| `658a1fd6-e9f1-40de-a71c-f7b8a91b5ba5` | 2026-12-04 | 公開 repo PR #24：Obsidian 的「建立」改用 Notion 頁面的建立時間（created_time），保留秒數 | 回到 `726a4e55`：沒有 schema 變更；之後重新匯出的卡片「建立」秒數變回 00 |
| `726a4e55-5543-4efa-8096-6ab09b91064b` | 2026-12-04 | 公開 repo PR #22：卡片的建立、更新與分享時間精確到秒，用設定的時區（Notion 存本地時間加時差，Obsidian frontmatter 寫 `YYYY-MM-DDTHH:mm:ss`） | 回到 `92e40237`：沒有 schema 變更；舊版讀到含時間的卡片日期只取日期部分，新卡片又只寫日期，已寫入的時間不受影響 |
| `92e40237-8a37-4771-afc9-ef6a4d187b2f` | 2026-12-04 | 公開 repo PR #19（#2）：部署與工具腳本改用 Node.js（`npm run deploy`），macOS／Linux 也能部署；Worker 程式沒有變更（只有測試與 CHANGELOG） | 回到 `0f0e9727`：沒有 schema 或 Worker 行為變更；回退用 `npm run deploy -- --rollback --version <ID>`，舊的 `deploy.ps1 -Rollback` 這一版也還能用 |
| `0f0e9727-56f1-4a92-9d9e-e326ff929367` | 2026-12-04 | 公開 repo PR #17：/export 完成時列出上次回報之後的新增、修改、刪除張數（VaultDO 加 `vault_cards.first_at` 欄位與 `vault_deleted` 表，只增不改） | 回到 `109dd822`：/export 又只顯示這次匯出的進度條；新欄位與新表舊版不讀也不更新，之後再升級時，回退期間的變動不會算進摘要 |
| `109dd822-1616-4b8d-be6e-71ff717db83a` | 2026-12-04 | 公開 repo PR #15：自動整理的標籤與分類說明加入稽核的判斷原則（依主題、不看字面；創作軟體歸內容創作） | 回到 `24984120`：沒有 schema 變更，只是提示詞文字；這段期間整理的卡片不受影響 |
| `24984120-40cc-4390-bdb0-963094c58875` | 2026-12-04 | 公開 repo PR #12：Obsidian 卡片的 tags 只放卡片標籤，分類不再寫成標籤；全部卡片重新匯出一次 | 回到 `8459d16b`：沒有 schema 變更；舊版的 RENDER_VERSION 是 2，看到 3 會把卡片重新匯出成含 `分類/…` 標籤的格式 |
| `8459d16b-61d0-4138-bd04-908055f5847e` | 2026-12-03 | 公開 repo PR #10：Obsidian 卡片改用 tags 分群（分類寫成 `分類/…`）、可能同主題寫成連結、不再匯出分類筆記；全部卡片重新匯出一次 | 回到 `c5ab3be1`：沒有 schema 變更；新增的 meta `render_version` 舊版不讀。已重寫的卡片維持新格式，直到 Notion 上再被編輯；已刪除的分類筆記舊版不會重建（`notes_done` 已是 1） |
| `c5ab3be1-02a8-40ea-b921-95699c6805fd` | 2026-12-03 | 公開 repo PR #8：分享連結的追蹤參數在寫入 Notion 前去掉；Threads、X 貼文只看帳號與代碼 | 回到 `9f71bfd3`：沒有 schema 變更；這段期間建立的頁面與卡片 Key 是去掉追蹤參數的網址，舊版重新分享同一則貼文時對不上（會另開一頁） |
| `9f71bfd3-e248-42ef-a734-d79c9e2c7b98` | 2026-12-03 | PR #167：1.0.0 準備（跨版本部署通知、部署設定檔與 Obsidian 同步開關、授權與文件） | 回到 `f6680e51`：沒有 schema 變更；新增的 meta `deploy_release` 舊版不讀。舊版只讀 CHANGELOG「未發布」，下一次部署的通知會寫成「只更新設定」。舊版的 deploy.ps1 沒有設定檔，回退後照舊用命令列參數部署 |
| `f6680e51-679d-4bd3-a129-23f7762a09f5` | 2026-12-03 | PR #163：Instagram 的 Reel 與貼文只看代碼（/reel/、/reels/、/tv/ 統一，去掉查詢參數） | 回到 `e82fc8d1`：沒有 schema 變更；Instagram 的 Key 回到含查詢參數的網址，這段期間建立的 Instagram 頁面與卡片在舊版重新分享時對不上（會另開一頁） |
| `e82fc8d1-6180-4be9-8e81-0c17c57e6271` | 2026-12-03 | PR #161（#140）：讀不到的網站改向 Exa 拿內容（選用 secret `EXA_API_KEY`）；Exa、YouTube、Claude 的 key 失效或額度用完時降級並通知 | 回到 `25af52f0`：沒有 schema 變更；新增的 meta `service:*`、`alert_service:*` 舊版不讀。讀不到的網站回到標「待人工補充」；Claude key 失效時自動整理回到逐則失敗 5 次。`EXA_API_KEY` 留在 Cloudflare 也無妨 |
| `25af52f0-e638-4a82-90ed-f9d970661ed4` | 2026-12-03 | PR #158（#148）：`/usage` 摘要永遠列出最高 3 項並加進度條、明細也有進度條；進度條統一成「█░」；取不到匯出服務時說明 | 回到 `d65ccbea`：沒有 schema 或資料變更；`/usage` 回到舊排版 |
| `d65ccbea-d4c2-4d19-924e-659d925914ae` | 2026-12-03 | PR #156（#143）：網域白名單（schema v15 `allowed_domains`），`/block allow`／`unallow`，封鎖白名單網域要按「確定封鎖」 | 回到 `21333abb`：schema v15 比舊版新，舊版只記警告照常運作；`allowed_domains` 舊版不讀，白名單沒有作用，平台網域又可能被列入；`unallow:`／`forceblock:` 按鈕在舊版沒有反應 |
| `21333abb-ae50-4120-9ee8-78aa4299c4bc` | 2026-12-03 | PR #154（#151 後續）：本期 Claude 花費在換期或換月日改變時從每天的紀錄重算；補上 12/02 起的花費 | 回到 `9ee8e9b6`：沒有 schema 變更；舊版看不懂「週期@換月日」標記，本期花費從 0 重新累計 |
| `9ee8e9b6-615b-430f-87de-49be3bc4dfeb` | 2026-12-03 | PR #152（#151）：Claude API 額度用完時暫停付費模型並通知；預算換月日（`-BudgetResetDay 20`） | 回到 `cdb7d789`：沒有 schema 變更。舊版看到 `claude_auth = 402` 會用金鑰失效的通知文字，也不暫停付費模型；預算回到日曆月（12 月的花費從 meta 重新算起） |
| `cdb7d789-bf87-408e-9275-23bfdedb4354` | 2026-12-03 | PR #149（#138）：建立卡片前記下「建立中」、預算到上限的回覆、通道一次只做一步 | 回到 `f924f233`：沒有 schema 變更；舊版看到 `create:pending@…` 會依 `create:` 規則把卡片移到垃圾桶再重寫；通道回到一次做完分類與整理 |
| `f924f233-6118-476c-b897-16bb7aadca4b` | 2026-12-03 | PR #146（#139）：`/usage 歷史` 的換日時間依時區；文件落差與測試缺口 | 回到 `ade83b5f`：沒有 schema 或資料變更；`/usage 歷史` 回到寫死台灣時間 |
| `ade83b5f-2fa5-4a03-82df-fb5f6d028f62` | 2026-12-03 | PR #144（#137）：部署腳本比對版本 ID、`/deployed` 回報結果；排程不判斷回退；只改設定寫「只更新設定」；過長的通知截斷 | 回到 `0d5f0a38`：沒有 schema 變更；新增的 meta `deploy_notes` 舊版不讀。舊版的排程會重新判斷回退（可能誤報），新版腳本照樣比對版本 ID |
| `0d5f0a38-ab72-49e8-aa93-0c732b1d3d6c` | 2026-12-03 | PR #141（#134、#135、#136）：整理途中再分享不遺失備註；額度用完時 `/block` 不回 500；網域黑名單不誤封平台、不被短網址繞過、沒讀到不算成功、「移除」按鈕附列入時間 | 回到 `c4df9e04`：沒有 schema 變更。新格式的「移除」按鈕在舊版只回「已經不在清單裡」，請重新傳 `/block` 取得舊格式按鈕 |
| `c4df9e04-2966-47ff-b886-e33a462922cc` | 2026-12-03 | PR #131（#124 後續）：`deploy.ps1` 部署或回退後呼叫 `POST /deployed`，部署通知立刻送出；排程保留為備援 | 回到 `db42c140`：沒有 schema 或資料變更；舊版沒有 `/deployed`，腳本重試後警告，部署通知改由排程在 15 分鐘內送出 |
| `db42c140-e069-46b4-886c-d119b519cc57` | 2026-12-03 | PR #129（#124）：部署新版本後 Bot 靜音通知這版的新功能與修正（`CHANGELOG.md`），回退時也通知 | 回到 `16b77e4a`：沒有 schema 變更；新增的 meta `deploy_versions`、`deploy_notice_retry_at` 舊版不讀，不用清。舊版沒有部署通知，回退後不會收到「已回退」 |
| `16b77e4a-c3dc-4f02-8cd5-bb35f558bc49` | 2026-12-03 | PR #127（#114 第二版）：收件匣只讀 `Status`，不再讀舊欄位「人工審查」（兩個收件匣的值已搬到 `Status`） | 回到 `51f2dc07`：兩欄都讀，行為相同；沒有資料要清。再往前回到 `23f854dd` 前，先看 `51f2dc07` 這一列的注意 |
| `51f2dc07-ac0c-4c61-a927-b00499362708` | 2026-12-03 | PR #125（#114 第一版）：標「待人工補充」與按「復原」標「不自動整理」改寫收件匣 `Status`；自動整理跳過與 `/gleaner-organize` 過渡期 `Status` 和「人工審查」兩欄都讀 | 回到 `23f854dd`：舊版只讀寫「人工審查」，這段期間寫進 `Status` 的「待人工補充」「不自動整理」舊版看不到（被復原的頁面可能又被自動整理）；回退前先把這些頁面的值同步回「人工審查」，沒有 DO 資料要清 |
| `23f854dd-4351-4f94-9d4a-486a93debea4` | 2026-12-03 | PR #122（#116）：`/usage` 按鈕一列最多 3 個（摘要與歷史、兩個明細、最近 3 個月各一列），避免 Telegram 截掉文字 | 回到 `0b4e5c9b`：按鈕回到兩列、文字可能被截掉；沒有資料要清 |
| `0b4e5c9b-589e-473b-9bee-3198df61c3b5` | 2026-12-03 | PR #120（#117、#116）：需要參數的指令改成「指令＋按鈕」、參數英文為主；`/backfill` 要按「確認補讀」才開始；`/usage` 第一頁改成摘要，明細放按鈕 | 回到 `4d3378c0`：沒有 schema 或資料變更，不用清。舊版不認得 `usage:`、`export:`、`backfill:` 按鈕，按了不會有作用；舊版傳 `/backfill` 會直接開始補讀；`/usage` 回到一整頁明細 |
| `4d3378c0-c964-4f1f-b218-cb10958bf983` | 2026-12-02 | PR #118（#115）：讀網頁失敗分種類處理（明確拒絕、不存在、暫時性錯誤重試），讀不到又沒有其他內容時不呼叫分類模型；網域黑名單與 `/block`；schema v14 | 回到 `a1ef8369`：schema v14 比舊版新，舊版只記警告照常運作；`domains` 表與 `sources.fetch_retries`／`fetch_problem` 舊版不讀，不用清。等重試中的來源（`classify_reason = read:site_wait`）會被舊版照常分類（只拿網址呼叫模型）；`/block` 在舊版會回「沒有網址」 |
| `a1ef8369-4b08-4522-9fed-112f37e64413` | 2026-12-02 | PR #112（#53）：VaultDO 呼叫加逾時、熔斷狀態只經 governor、metadata 依平台拆到 `src/platforms/`（行為不變） | 回到 `441d7ad7`：VaultDO 卡住時 InboxDO 的 alarm 又會一直等；沒有資料或 schema 變更，不用清 |
| `441d7ad7-cd57-44bc-851f-1865b306769d` | 2026-12-02 | PR #110（#51）：擁有者通知的重送規則收進 `notifyOwner`，R2 暫停文字合成一份（行為不變） | 回到 `aee0e5a5`：`/status` 的暫停說明少了上限數字；meta `alert_retry_at` 舊版不讀，不用清 |
| `aee0e5a5-c0aa-429a-9bba-0fbc7756ee21` | 2026-12-02 | PR #108（#107）：讀到內容但分類沒把握（信心 0.3～0.6）時保留分類照常整理；卡片寫入「分類信心」欄位，回覆說明可以到 Notion 確認 | 回到 `6222f5c0`：這類分享又會變成「待補資料」、標待人工補充；已寫入的「分類信心」值留在 Notion，舊版不讀也不寫，不用清 |
| `6222f5c0-2ba0-4e6e-b842-0287506cf245` | 2026-12-02 | PR #104（#61）：Facebook 讀取失敗的診斷 log 正確記下 blockquote 與 iframe | 回到 `8b5e2283`：診斷 log 的 bq、if 又永遠是 0；沒有資料要清 |
| `8b5e2283-a0bc-4569-954b-012f452e5a46` | 2026-12-02 | PR #102（#58）：抽畫面熔斷時，要抽畫面才讀得到的影片與 GIF 等下個月 1 日額度重置再分類，不記成讀取失敗 | 回到 `75a1d4a4`：熔斷時這類影片又會用完重試、永久缺逐字稿；已延到重置的來源（`classify_reason = read:media_paused`）舊版照常在 1 日醒來分類，不用清 |
| `75a1d4a4-b276-47c9-8bc9-ba3ee257bc28` | 2026-12-02 | PR #100（#93）：「復原」先回應按鈕、途中再按不重做；/export 熔斷或失敗時收尾、失敗時文字不矛盾；「其他」通知 429 重送；寫入的程式錯誤改成退避 | 回到 `071ce493`：上述問題回來；meta `notice_retry` 舊版不讀，還留在 `pending` 的「其他」通知不會再送 |
| `071ce493-d1f2-4087-82f3-7c79bd883edb` | 2026-12-02 | PR #97（#86 第二段）：分享立刻寫入、3 條通道（`LaneDO`，migration v3）同時分類與整理 | **可能不能用 -Rollback 回到之前的版本**（加了 Durable Object 類別）；要關掉通道用 `deploy.ps1 ... -Lanes 0` 重新部署。meta `lane:*`、`lane_done_at` 舊版不讀 |
| `d2a93cb6-85ce-4f96-97fc-b510b4bc76e7` | 2026-12-02 | PR #94：審查修正（回覆送出順序、/export 收尾、掃描途中再 /export、同時指令、復原與併入的競爭） | 回到 `fd19aa14`：上述問題回來；VaultDO 的 `scan_gen` 與 InboxDO 的 `organize_merge:*` meta 舊版不讀，不用清 |
| `fd19aa14-9bea-430b-b051-a9c17631b222` | 2026-12-02 | PR #90（#86）：`/export` 進度從 VaultDO 的開始時間算，不再停在「正在掃描」等下一次定時掃描 | 回到 `1905aaa4`：`/export` 又可能要等到下一次定時掃描（最多約 15 分鐘）才收尾；沒有資料要清 |
| `1905aaa4-26a3-4c59-9cc8-3fb530ab654e` | 2026-12-02 | PR #88（#86）：`/export` 進度由 VaultDO 主動回報立刻更新、沒東西更新時說明上次匯出、整理排隊數；自動整理開著 | 回到 `d72e83e1`：進度回覆又要等 alarm 裡的分類與整理；VaultDO 多記的 `notify_until`、`last_export` 等 meta 舊版不讀，不用清 |
| `d72e83e1-35da-405a-8a8a-6ab20590d7e4` | 2026-12-01 | 打開自動整理（`-AutoOrganize`，程式和 f90ea021 相同） | 要關掉自動整理：回退到 `f90ea021`，或重新部署不加 `-AutoOrganize` |
| `f90ea021-1baf-470d-a2d1-5e7d7685a115` | 2026-12-01 | PR #77、#79～#83：自動整理第 4 步與第 5 步（開關預設關閉）、1 小時快取、用量歷史（schema v13） | 回到前一版：分類快取回到 5 分鐘、`/usage 歷史` 消失；舊程式會刪掉 62 天以前的用量資料，v12、v13 的新欄位與表不讀 |
| `a6494828-afd4-4e5d-b648-87a8dd3b61df` | 2026-12-01 | PR #75：分類呼叫開 5 分鐘 prompt caching、/usage 顯示快取命中 | 回到前一版不再快取，費用照原本算；新加的快取統計值舊版不讀 |
| `5a27cc65-5706-40e3-9ba7-470a186f3c1a` | 2026-12-01 | PR #69：分類改用 Sonnet 5.5（同時上線 PR #67 RPC 釋放） | 回到前一版會改回 Opus 分類，費用約加倍 |
| `e57c8d7a-5da0-4104-82d3-d6661cd89f44` | 2026-11-30 | PR #65：Log 依資料量計量 | — |
| `e69662ef-e3d3-4ee6-9f95-36d72a283c96` | 2026-11-30 | PR #64：額度用完時把分享暫存到 R2 | 回到這版之前的版本，R2 `_gleaner-overflow/` 裡還沒補存的分享不會再補存；先確認那個資料夾是空的 |
| `527ed004-ec0c-495f-8b0a-d9275d863151` | 2026-11-30 | PR #63：額度用完時回覆、`GLEANER_TIMEZONE` | 回到這版之前，額度用完時 Bot 不會回覆、佇列會卡住到額度恢復 |
| `14ff5b44-a579-4456-aaba-1f66fe168097` | 2026-11-30 | PR #62：拆分 InboxDO、TypeScript | — |
| `a00eb2bc-3894-4b96-9c60-914f70c0fe9e` | 2026-11-30 | PR #60：夜間重構、資料保留、回退機制 | 第一個「容忍較新 schema」的版本 |
| `7266e3f4-eba4-4ad8-a5a7-95c689580a0f` | 2026-11-30 | PR #59：egm 第一階段修正（schema v11） | 最舊可以回到的版本（見上方） |

`a6494828` 以前的版本都是 schema v11；`f90ea021` 起是 v13，`4d3378c0` 起是 v14，#143 起是 v15（只增不改，舊版本照常運作）。

## 步驟

部署前必須取得使用者同意（AGENTS.md）；回退也是部署，同樣先取得同意。在任一個 worktree 的專案根目錄執行：

1. 列出最近的版本與部署，記下要回去的版本 ID（`Version ID` 欄；目前正在跑的是 `deployments list` 最後一筆的 100%）。

   ```sh
   npm run deploy -- --versions
   ```

2. 先加 `--dry-run` 看要執行的指令，確認版本 ID 正確；再拿掉 `--dry-run` 回退。`--message` 寫原因；有 `--message` 時 wrangler 不再互動確認，立刻生效。

   ```sh
   npm run deploy -- --rollback --version <完整版本 ID> --message "回退原因" --dry-run
   ```

   ```sh
   npm run deploy -- --rollback --version <完整版本 ID> --message "回退原因"
   ```

   一定要給完整的版本 ID（`--versions` 列出的 `Version ID`），腳本不猜「上一個版本」。

3. 確認：開 `https://<Worker 網址>/health` 應回 OK；在 Telegram 傳 `/status`，Bot 應在幾秒內回覆。
   目標版本有部署通知（#124 之後的版本）時，腳本回退後會通知 Worker，Bot 幾秒內靜音送出「已回退到 … 建立的版本」。
   回退的通知只由腳本送（排程不判斷回退，#137）；腳本顯示通知失敗時，就不會收到「已回退」，以腳本的輸出為準。
   Telegram 對失敗的 webhook 會重送 24 小時，回退期間收到的訊息不會遺失。

4. 在對應的 GitHub issue 記錄回退的版本、原因與時間，再修正問題、重新部署。

## 最後手段：Durable Object 時間點復原

只在資料本身被新版本寫壞時考慮。SQLite 型 Durable Object 可以把**整個**物件的儲存（SQL 資料與 key-value）
還原到過去 30 天內的任一時間點：`ctx.storage.getBookmarkForTime(時間)` 取得書籤，
`ctx.storage.onNextSessionRestoreBookmark(書籤)` 安排還原，再 `ctx.abort()` 讓物件重新啟動；
回傳值是還原前的書籤，可以再還原回來。

- Gleaner 目前沒有呼叫這些 API 的入口；需要時要先加一個受保護的管理入口、經使用者同意後部署，再執行。
- 還原會丟掉該時間點之後的所有收件與回覆狀態（Notion 上的頁面不會跟著還原），之後要用 `/backfill` 或手動補齊。
- 官方文件沒有寫明 Workers 免費方案是否可用；本機開發環境不支援。
