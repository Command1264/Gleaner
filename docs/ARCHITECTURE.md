# Gleaner 架構

狀態：階段 (a)～(c) 已部署，階段 (d) 進行中（2026-11-30）。標示「待決定」的項目需要使用者確認後才實作。
平台數字與能力的來源見 [平台能力查證](research/platform-capabilities.md)；這裡只寫設計與理由。

## 1. 目標與不可妥協的行為

目標：使用者把連結、截圖或影片轉傳給 Telegram Bot，Gleaner 可靠地把它們存進 Notion 收件匣，再整理成卡片，同時維護在 Notion 與 Obsidian，
全程託管在 Cloudflare，不需要桌機開著。

下列行為沿用舊原型已驗證的要求，任何階段都不得放寬；要改就先取得使用者同意並更新本節：

| # | 行為 | 為什麼 |
|---|---|---|
| 1 | 收到 webhook 後，先把更新寫進持久儲存，才回 HTTP 200 | Telegram 的重試次數沒有文件保證；回 200 之後 Telegram 就不再重送 |
| 2 | 以 `update_id` 去重；同一則 Telegram 訊息（chat＋message_id）只產生一組事件 | Telegram 可能重送同一個更新；`update_id` 閒置一週後會跳號，只能用來去重與排序，不能當連續游標 |
| 3 | 同一個來源（正規化網址）在 Notion 收件匣只有一個頁面；每次分享追加一個事件，保留當次原文與備註。頁面整理成卡片並刪除後再被分享，就開新頁並註明既有卡片（見 3.5） | 舊原型的資料契約，也是既有 Notion 收件匣的結構；刪除後的規則經使用者同意（2026-11-24，ADR 0002） |
| 4 | 只在 Notion 收件匣寫入讀回確認後，才回覆 Telegram「已存入」。寫入確認前可以說「還沒存入」（例如額度用完時，見第 3 節「額度用完時的回覆」），但不能說已存入 | 使用者看到「已存入」就必須真的存好（2026-11-24 起 Worker 不再寫 Obsidian，ADR 0002；「還沒存入」的說明 2026-12-01 使用者同意） |
| 5 | Notion 寫入結果不明（逾時、連線中斷）時先查證，不盲目重寫；查不到也不立刻重建 | Notion API 沒有文件化的冪等機制或唯一約束，盲目重試會產生重複頁 |
| 6 | 每一批分享只有一則 Bot 回覆（連續傳的訊息合併成一批），後續狀態以編輯同一則訊息更新；首次發送結果不明時不補中間狀態，等整批完成後另發一則最終結果，最多補發一次 | 舊原型的單一回覆行為；避免重複通知。批次合併經使用者同意（2026-11-25）。結果不明時 Telegram 查不到那則訊息、也無法編輯，畫面會一直停在中間狀態，所以改為完成後補發一次（2026-12-08 使用者同意） |
| 7 | 只接受指定使用者的私人聊天；其他來源不保留內容、不回覆 | 個人工具，避免收進陌生內容 |
| 8 | 不登入、不爬取需要登入的內容；IG 以使用者轉傳的截圖／影片為主 | 平台條款與帳號安全 |
| 9 | Log 只記事件代碼、狀態碼、公開的模型名稱與計數，不記 token、訊息原文、網址或 chat ID；時間格式 `[YYYY-MM-DD HH:MM:SS] [INFO] ...` | 舊原型的隱私要求 |

這是「持久接收、去重與保守處理不明結果」，**不是跨 Telegram、Cloudflare、Notion 的 exactly-once 保證**。

## 2. 原型來源

第一階段比對了三個沒有 Git 的舊資料夾（唯讀，未修改）。結論：匯入 `telegram-notion-inbox` 根目錄應用程式，
放在 [prototype/node-inbox/](../prototype/node-inbox/IMPORT.md)。

| 資料夾 | 內容 | 最新修改 | 測試 | 判斷 |
|---|---|---|---|---|
| `2026-11-05/task/telegram-notion-inbox` | 本機 polling Bot（Node.js 24＋內建 SQLite），另含 `workers/` 雲端實驗 | 程式 11-10；`data/` 到 11-24 仍在更新 | 108/108 通過 | **選用**：最新、可執行，而且是目前正式 Bot 實際執行的程式 |
| `…-maintenance-20261109-single-reply` | 同一程式的較早快照 | 11-08 | 85/85 通過 | 被上一列完整涵蓋：缺 `polling.mjs`、閒置游標修正與 3 份文件 |
| `2026-11-05/task/telegram-notion-cloud-stage-a-v9.3` | 只有可攜式 Python 執行環境（41 個檔案），沒有收件程式碼 | 11-12 | 無 | 不是原型；v9.3 的 Worker 程式碼其實在上一個資料夾的 `workers/` |

`2026-11-13/task/` 有更晚的雲端候選，只作為參考，沒有匯入：

- v94～v101（Workers＋D1）：D1 路線已暫停。
- `worker-only-20261117`（無狀態 Worker＋Notion）：19 個合成測試中有 3 個重現了重複寫入：
  (1) 兩個 Worker 同時查無 Key 各建一頁；(2) create 已提交但回應逾時，重啟後查詢暫時看不到舊頁又建一頁；
  (3) append 已提交但回應遺失，重送時標記暫時看不到又追加一次。該資料夾自己的結論是：沒有持久狀態，
  就不能在不降低可靠性的前提下取代現行 Bot。

匯入的是「行為規格與測試」的來源：網址正規化、來源 Key、事件標記、標題命名、單一回覆、Notion 讀回驗證。
雲端版會移植這些邏輯，不會直接部署舊程式。

## 3. 目標架構（階段 a）

```text
Telegram ──webhook──▶ Worker（fetch）
                        │ 1. 驗證 X-Telegram-Bot-Api-Secret-Token（常數時間比較）
                        │ 2. 大小／格式／擁有者檢查
                        ▼
                    InboxDO（Durable Object，SQLite，單一實例）
                        │ 3. 單一 transaction：記錄 update_id、訊息、事件 → commit
                        │ 4. 回 200 給 Telegram
                        │ 5. setAlarm()
                        ▼
                    alarm()：依序處理待辦事件
                        ├─▶ Notion 收件匣：查 Key → 建頁或追加事件 → 讀回確認
                        └─▶ Telegram：sendMessage／editMessageText（單一回覆）

整理（階段 d，不在 Worker 裡）：Claude Code 讀 Notion 收件匣 → 寫卡片到 Notion 卡片資料庫
                                 → 讀回確認 → 刪除收件匣頁面（每份提案經使用者同意一次，見 3.5）
自動整理（階段 e，Worker 裡）：alarm 分類 → 整理（LaneDO 通道同時最多 3 則，ADR 0005、0006）→ Claude 寫卡片
                                 → 讀回確認 → 刪除收件匣頁面 → 回覆附「復原」按鈕；Claude Code 整理（階段 d）保留為備援
匯出（VaultDO，卡片存好就做；每 15 分鐘掃描或 /export 補上其他變更）：Notion 卡片資料庫 → 加密寫進 R2 → Remotely Save 同步到電腦與手機的 Obsidian（ADR 0004）
```

Webhook 細節（步驟 3，2026-11-24 實作）：

- 路徑 `POST /telegram/webhook`。secret 不符回 401、超過 1 MiB 回 413、不是合法 update 回 400、
  設定缺漏回 503、DO 寫入失敗回 500（Telegram 會重送）；只有 DO 交易完成才回 200。
- 陌生人、群組、編輯與頻道訊息回 200，只記 `update_id`，不保留內容。
- `updates` 表只保留 30 天的 `update_id`（見 3.2 資料模型的保留規則）。

寫入 Notion 收件匣（步驟 4，2026-11-24 實作）：

- 收件後立刻排 alarm；每次 alarm 最多處理 4 個事件（每個約 4～5 個 Notion 請求，低於 50 個 subrequest），
  結束時依資料庫重算下一次時間，沒有待辦就刪除 alarm。Notion 請求之間間隔 400 ms。
- 每個事件：已知頁面先檢查是否已刪除 → 沒有頁面就用 Key 查 → 頁內已有本事件的標記就直接完成 →
  寫入前先存 `uncertain` → 建頁或追加 → 讀回標記確認才標 `done`；讀不到先記 `uncertain`，之後只查證、不重寫。
- 4xx（408 除外）代表 Notion 明確拒絕，轉 `blocked`；429／529 依 `Retry-After` 暫停整個連線；
  其他錯誤指數退避，最多 12 次，之後轉 `review`（結果不明）或 `blocked`。
  程式錯誤（不是 API 錯誤）也一樣當成暫時失敗退避，記 `internal_error`，不讓之後每次 alarm 都卡在同一個事件（#93）；資料庫額度用完照舊中止 alarm。
- 同一來源的事件依序處理，前一個沒完成就不處理後一個。
- 收件匣頁面已刪除（`in_trash` 或 404）：清掉記住的頁面 ID、記下「曾被刪除」，開新頁並在最上方加一段提示。
  卡片連結要等階段 (d) 定好卡片資料庫後再補上。
- 測試一律擋下對外連線（`test/setup.ts`），Notion 用注入的假 client。

單一 Bot 回覆（步驟 5，2026-11-24 實作）：

- 收件時在同一個交易裡建立回覆紀錄：網址分享的文字等寫入結果出來才決定；沒有網址與 `/help` 用固定說明；
  `/status` 用收件當下的計數。每則訊息最多一筆回覆。
- 每次 alarm 處理完事件後更新回覆文字，再發送或編輯（最多 5 則，Telegram 請求之間間隔 1.1 秒）。
  文字依序判斷：全部讀回確認 →「已存入」；有事件 `blocked`／`review`（含同來源前一個被擋住）→ 需要人工檢查；
  有 `uncertain` → 待確認；有失敗後等重試的事件 → 稍後重試；其他 →「正在寫入」。
- 收件後 15 秒內只會是「正在寫入」時先不發，多數分享就能直接收到「已存入」，少一次編輯。
- 一律回覆在原訊息下（`allow_sending_without_reply: false`）；之後的狀態變化都編輯同一則訊息。
- 首次發送前先存 `sending`。結果不明（網路錯誤、5xx、逾時，或 DO 在發送途中重啟）轉 `review`，不補發中間狀態。
  至少等 60 秒（`REPLY_RECOVER_SECONDS`）、而且整批完成（全部存入或只剩需要人工檢查）後，自動另發一則最終結果，
  接在原訊息下，`replies.recovered` 記為 1；指令的回覆等 60 秒後直接補發。補發也結果不明就留給人工檢查（`/retry`），
  不再自動送（2026-12-08 使用者同意）。代價是聊天裡可能同時看到停在中間狀態的舊回覆與補發的最終結果。
  Telegram 明確拒絕轉 `blocked`；429 依 `retry_after` 暫停所有回覆。編輯可安全重試，
  Telegram 回「內容沒變」視為成功。
- Telegram client 只提供 `sendMessage` 與 `editMessageText`，不會呼叫 `getUpdates` 或任何 webhook 方法。
- 例外：首頁（`GET /`，`src/home.ts`，#54）顯示設定有沒有填（不顯示值）；`GLEANER_AUTO_WEBHOOK` 是 `1` 且必填設定齊全、
  網址是 https 時呼叫 `getWebhookInfo`，Bot 沒有任何 webhook 才 `setWebhook` 到自己的 `/telegram/webhook`，
  指向其他網址時不覆蓋。repo 的 `wrangler.jsonc` 預設 `1`（給部署按鈕）；`npm run deploy` 與本機開發一律 `0`，
  所以正式 Bot 的 webhook 只由 `scripts/telegram-webhook.ts` 管理。限制：預覽網址（Preview URLs）也是 https，
  Bot 還沒有 webhook 時先打開預覽網址，webhook 會設成預覽網址。
- 排下一次 alarm 時，只算現在輪得到的事件；Notion 或 Telegram 設定缺漏時一小時後再檢查，不讓 alarm 空轉。

狀態查詢與失敗通知（步驟 6，2026-11-24 實作）：

- `/status` 回覆在 `/status` 訊息下，只列計數：收件匣的已存入／處理中／需要人工檢查、
  需要人工檢查的 Bot 回覆數，以及 Notion 設定缺漏或限流暫停。不列網址或原文。
- 失敗通知是另發給擁有者的一則新訊息，只用在分享的回覆沒辦法告訴使用者的問題：
  Bot 回覆本身沒有確認送達或被拒絕（`blocked`，或補發過仍不明的 `review`），以及 Notion 設定缺漏。
  還在等自動補發的 `review` 不算，`/status` 也不列，補發成功就不會出現警告。
  事件被擋住時不另發通知，因為那則分享的回覆已經寫著需要人工檢查。
- 同一批問題只通知一次；問題變多才再通知，而且兩次通知至少相隔 1 小時，時間到才補發。
  問題解決後會被忘掉，之後再發生還會通知。
- 通知發送前先記下；結果不明時不補發。被 Telegram 明確拒絕（含 429）才之後重送。
- Telegram token 缺漏時無法通知，只記 log。
- Log 只允許固定欄位（`attempt`、`status`、`state`、`events`、`count`），其他欄位一律丟掉。

批次回覆、寫入失敗通知與 `/status` 的 Notion 檢查（2026-11-25 經使用者同意實作，取代上面兩段中不同的部分）：

- **批次**：網址分享與沒有網址的訊息，若在同一聊天上一則訊息的 10 秒內傳來，就併入同一批
  （滑動窗口）；一批最長 2 分鐘或 50 則，超過就另起一批。一批只有一則回覆，回在第一則訊息下。
  只有一則訊息時，回覆文字和以前一樣；兩則以上改成計數：
  標題（處理中／已處理完成）、「已存入 Notion：n/總數」加 10 格進度條（只算已存入）、處理中、
  需要人工檢查（列出最多 5 個網址，過長截斷，其餘寫「另有 n 個」）、沒有網址的則數。
- 已回覆「已存入」的批次在窗口內又併入新訊息時，重新打開並編輯同一則回覆，不另發。
  回覆轉成 `review`／`blocked` 的批次不再併入新訊息。
- 進度以編輯更新；每次 alarm 最多編輯一次，加上 Telegram 請求間隔 1.1 秒，實際約每數秒更新一次。
  編輯不會跳通知。
- `/help` 立刻回覆；`/status` 不併入批次，文字在 alarm 裡實際檢查 Notion 之後才決定。
- **寫入失敗通知**：事件轉成 `review`／`blocked`（網址沒有寫進 Notion）時，也另發通知
  「n 個網址沒有寫進 Notion」，因為回覆只會被編輯、不會跳通知。沿用上面的規則：同一批問題只通知一次、
  兩次通知至少相隔 1 小時。暫時性錯誤會先重試 12 次（間隔 2、4、8…秒倍增，合計約 68 分鐘）才轉人工檢查；
  Notion 明確拒絕（4xx，429 與 408 除外）立刻轉。
- **`/status` 的 Notion 檢查**：收到 `/status` 時讀一次收件匣 data source 的設定（`GET /v1/data_sources/{id}`，不寫入），
  顯示正常、權杖失效（401）、沒有權限（403）、找不到收件匣（404，附連上 integration 的步驟）、限流中（429，並暫停 Notion 寫入）、
  沒有回應（其他）；Notion 已在限流暫停時不再呼叫。另顯示最後一次成功寫入距今多久、最早一則等待中的分享已等多久。
  有卡片資料庫時另讀一次卡片資料庫，多一行「卡片資料庫：…」：讀不到時說明修法，欄位缺少或型別不對時列出欄位（#224）。
  Worker 首頁（`GET /`）與管理畫面也顯示同樣的檢查；首頁經 InboxDO 取得，最多每分鐘實際呼叫 Notion 一次。
  寫入權限只在實際寫入時知道：Notion 沒有不寫入就能檢查的方法（[平台查證](research/platform-capabilities.md) Notion 權限），
  所以不建立測試頁，寫入被拒（403）時才判斷是權限問題。

Notion 不能用時自動恢復、`/retry`、編輯訊息與讀不到舊頁（2026-11-25 經使用者同意，來自無背景子代理審查）：

- **Notion 整體不能用**：寫入時收到 401（權杖失效）、403／404（收件匣不見或沒有權限）時，問題在整個連線，
  不是這個事件。事件留在 `pending`（寫入中的 `uncertain` 照舊查證），不消耗重試次數、不轉人工檢查；
  整個佇列暫停 10 分鐘後自動再試，直到修好。只有一個事件會去碰 Notion，其他事件不會被拖累。
  另發通知一次（權杖失效或找不到收件匣，各自說明要修什麼）；`/status` 檢查到 Notion 已恢復時立刻解除暫停。
  以前這些錯誤會讓每個事件直接轉 `blocked`，修好後也不會自動繼續。
- **`/retry`**：把 `review`／`blocked` 的事件重設為 `pending`（重試次數歸零），並解除 Notion 暫停。
  處理時一律先以 Key 與事件標記查證，已寫入就直接完成，不會重複寫入；原本那批的回覆跟著編輯。
  `review`／`blocked` 的 Bot 回覆也重新排入，另發一則新訊息（拿不到原訊息可以編輯），文字依目前狀態。
  回覆「已把 n 個…重新排入佇列」「已把 n 則沒有確認送達的 Bot 回覆重新送出」或「目前沒有需要人工檢查的網址」。
  開啟自動分類後，分類失敗（`blocked`）的來源也一併重新排入，回覆多一行「已把 n 個分類失敗的網址重新排入分類」。
- **編輯過的訊息**：webhook 也接收 `edited_message`（要重新執行 `telegram-webhook.ts --set`）。
- **按鈕**：webhook 也接收 `callback_query`（自動整理的「復原」按鈕，2026-12-02 起；同樣要重新執行 `telegram-webhook.ts --set`）。
  只處理擁有者在私人聊天按的按鈕；處理完一律回 200，失敗時使用者再按一次（復原的每一步都可以重做）。
  InboxDO 處理按鈕時出錯（例如額度用完），webhook 自己回應「現在無法處理，請稍後再按一次。」，按鈕不會一直轉圈（#93）。
  編輯不會重新收件，只在原訊息下回一次「編輯不會更新收件匣，請重新傳一次」；同一則訊息再編輯不重複提醒。
  不保存編輯後的內容。
- **讀不到舊頁**：收件匣頁面讀取回 404 時，API 分不出「已永久刪除」與「移到 Integration 沒有權限的地方」。
  照舊開新頁，但提示改成「已讀不到：可能已永久刪除，或移到沒有權限的地方」；放進垃圾桶（`in_trash`）的提示不變。
  `sources.prior_page_removed`：0 沒有舊頁、1 在垃圾桶、2 讀不到。
- **指令**：`/status`、`/usage`、`/pause`、`/resume`、`/block`、`/export`、`/audit`、`/find`、`/retry`、`/backfill`、`/help`（`/start` 同 `/help`；完整清單以程式的
  `BOT_COMMANDS` 為準，各指令的行為見本節後面各段）；從指令選單點選帶 Bot 名稱（`/status@Bot`）也接受。
  `/help` 列出所有指令；BotFather 的指令清單見 runbook D 段，與程式的 `BOT_COMMANDS` 一起維護。

自動分類（階段 (b)，2026-11-25 經使用者同意的規格）：

- **開關**：`GLEANER_CLASSIFY=1` 且有 Workers AI binding（`AI`）才開啟；預設關閉，部署時以 `node scripts/deploy.ts --classify` 開啟。
  寫入目標的收件匣要先有分類欄位，缺少時分類轉 `blocked`（`notion_fields_missing`），收件照常。
- **何時分類**：事件寫入並讀回確認後，若來源從沒分類過，或這次分享帶了新備註（網址以外的文字），
  就把來源排入分類（`sources.classify_state = pending`）；單純再轉傳不重新分類。Bot 回覆不等分類。
  例外：舊收件匣頁面已經不在、這次寫進新頁面，而且來源沒排進併入（從沒變成卡片，例如自動整理打開前分享過）時也重新分類，
  否則新頁面一直是空白的「待整理」、也不會整理成卡片（2026-12-21 驗收）。按過「復原」的來源也一樣當成新的分享（2026-12-21 使用者決定）：
  「不自動整理」標在收件匣頁面上，頁面不在了標記也就不在，所以先照「重新整理」遇到頁面不在時的做法清掉已復原紀錄（`Organize.forgetUndone`），
  舊回覆拿掉「已復原」那行與「重新整理」按鈕；收件匣頁面還在、標著「不自動整理」時，再分享只追加、不整理。
  升級前就存在的來源不補分類，除非之後又被分享，或使用者傳 `/backfill`（見下面「補讀」）。
- **補讀**（2026-11-30 使用者決定，整理正式收件匣前先做）：舊 Bot 建立的頁面 Gleaner 從沒讀過，影片讀取上線前分類的頁面
  也沒有逐字稿。使用者決定所有「待整理」的頁面都重新讀一次、重新判斷分類與建議（舊值覆蓋），影片跟新分享一樣轉逐字稿。
  使用者傳 `/backfill` 先收到說明與「確認補讀」按鈕（會花模型費用，#117），按下（或打字 `/backfill confirm`，別名「確認」）後，alarm 分批列出所有「待整理」的頁面（一次 50 頁，存進 `backfill` 表），再一次 alarm 處理一頁：
  - DO 有來源的頁面（新版 Bot 建立，或舊頁後來又被分享）：重新排入一般分類，`classify_force = 1` 讓人工分類過的頁面也重新判斷。
    附件與網址影片沒讀過的（`understand_state` 空白）在分類時補讀，讀過的不重讀。
  - 舊 Bot 建立、DO 沒有來源的頁面：重讀頁面欄位（列出後才被整理或刪除的頁面略過），用「OriginalURL」（沒有就用「URL」）
    抓標題與簡介；X 貼文與 IG Reels 的影片跟網址分享一樣下載、轉逐字稿（沒有旁白時看畫面），讀取結果存在 `backfill` 表、
    寫進頁面的收合區塊，重試時不重讀；交給同一個模型分類後寫回。舊頁轉傳的檔案不讀（DO 裡沒有它們的 Telegram 檔案）。
    沒有網址也沒有人工補充的頁面不呼叫模型。
  一般分類與補讀都把「人工補充（工具／Skill）」原樣交給模型（保留網址，那常是工具的連結），閱讀範圍寫「人工補充」。
  補讀排在收件與分類之後：這次 alarm 寫過事件或有新分享等著分類時先不做（subrequest 上限）。
  失敗與一般分類一樣退避，5 次後轉 `blocked`，`/retry` 重新排入；列出頁面連續失敗 5 次就停止。進度在 `/status`；
  完成後再傳一次會重讀所有「待整理」的頁面（2026-11-30：原本只處理新出現的頁面，改了讀取方式後舊頁補不到），
  讀過的影片逐字稿與畫面描述沿用，不重新下載、不重複寫進頁面。
  只看 `Status = 待整理`：`Status` 是「待人工補充」或「不自動整理」的頁面不重讀（#114 合併欄位後的預期行為；
  要重讀待人工補充的頁面，先在「人工補充」寫內容交給 `/gleaner-organize`，或把 `Status` 改回「待整理」）。
- **/status 排版**（2026-11-30 使用者要求）：分成「收件匣」「自動分類」（含這次補讀的進度條）「匯出到 Obsidian」「連線」幾段，
  段落之間空一行。
- **指令立刻回覆**（2026-11-30 使用者要求）：`/status`、`/help`、`/retry`、`/export`、`/backfill` 與編輯提醒收到就在背景
  （`ctx.waitUntil`）準備並送出回覆，不等 alarm 那一輪的分類或補讀做完；Durable Object 在 alarm 等模型、下載影片時照樣處理這裡。
  回覆一樣先從 `pending` 改成 `sending` 才送，只有改成功的那一邊會送，立刻回覆與 alarm 不會各送一次；
  `/status` 與 `/export` 的準備同時只跑一個；正在跑時又進來的要求不略過，等它跑完再跑一次（2026-12-02 審查）。
  alarm 開始前先等正在進行的立刻回覆送完（幾秒），順序才固定。失敗時交給下一次 alarm。網址分享的批次回覆照舊在 alarm 裡送。
- **指令＋按鈕**（#117，2026-12-03 使用者決定）：Telegram 的指令選單沒有子指令，點選單裡的指令會直接送出、帶不了參數
  （查證文件 A5），所以需要參數的動作做成回覆下方的按鈕，打字的寫法照常可用。參數以英文為主、大小寫不拘，中文保留為別名
  （`/usage history`／「歷史」、`/export confirm-delete`／「確認刪除」、`/backfill confirm`／「確認」；分享時的標題行
  `title:`／「標題：」）；Bot 的回覆與按鈕文字維持中文。選單順序：`/status`、`/usage`、`/pause`、`/resume`、`/block`、`/export`、`/audit`、`/find`、`/retry`、`/backfill`、`/help`
  （`BOT_COMMANDS`，BotFather 由使用者設定）。
  - 按鈕的 callback_data 是「指令:動作:使用者那則指令訊息的 message_id」（`src/core/command-buttons.ts`，64 bytes 以內）。
    按下時 `Replies.pressCommand` 把那則指令的 `messages.raw_text` 改成按鈕對應的打字寫法、回覆清空，再立刻重算並編輯同一則訊息
    （和打字的寫法走同一條路，結果一致）。回覆正在送出時請使用者再按一次；找不到那則指令（超過 30 天保留期）時說明重新傳指令。
  - `/usage`：切換摘要、Cloudflare 明細、Claude 明細、歷史與最近 3 個月（不列目前的畫面）。`/export`：照常立即匯出，只有大量刪除保護擋下時附「確認刪除」，
    按下等於 `/export confirm-delete`（回覆文字還有提示時才有效，不重複確認）。`/backfill`：先回覆說明並附「確認補讀」，
    按下才開始，同一則訊息改成進度條；已在進行中或沒開自動分類時照實說明、不附按鈕。`/retry` 不加確認。
- **回覆的送出順序**（2026-12-02 審查）：每次最多送 5 則，第一次發送優先於編輯，排隊數更新等編輯不會擠掉新分享的「已存入」。
  `/export` 讀不到進度時 30 分鐘照樣收尾；連傳兩次 `/export` 時，前一則改成「改由後面那則顯示」並收尾。
  VaultDO 掃描途中（列卡片時）又收到 `/export`，那次掃描結束時保留要求（`scan_gen`），下一步再掃一次。
- **/export 的變動摘要**（2026-12-04 使用者要求）：進度回覆固定列「新增／修改／刪除」三行（沒有的寫「無」），
  從上次 `/export` 追蹤的那一輪做完時（meta `summary_end`）算起，包含之間定時匯出做掉的變動；
  進度條仍只算這次 `/export` 之後匯出的卡片。新增與修改用 `vault_cards.first_at`（第一次寫進 R2 的時間；
  加這欄之前就匯出過的卡片是 0，一律算修改）分辨，刪除記在 `vault_deleted`（下次 `/export` 時清掉已回報的）。
  部署後第一次掃描才開始記，之前的變動不算。
- **進度回覆**（2026-11-30 使用者要求）：`/backfill` 與 `/export` 的回覆是一則持續編輯的進度條（「██████░░░░ 6/10（60%）」），
  不必一直傳 `/status`。補讀算這次補讀的頁數（交給一般分類的頁面等分類完成才算完成）；匯出先顯示「正在掃描」，
  掃描後算這次匯出完成的卡片數與還在等的卡片，圖片另列。最多每 20 秒編輯一次、完成時立刻編輯，追蹤期間 alarm 每 20 秒跑一次；
  匯出 30 分鐘還沒完成就收尾、留在背景處理；VaultDO 用量熔斷或連續失敗 3 次時立刻回報並收尾，說明暫停或在背景重試（#93）。
  有失敗的卡片時不說「卡片都已經是最新的」。完成的那一版送出後回覆轉 `done`；回覆被拒絕或結果不明時不再追蹤。
  同時傳的多則 `/export` 只有最後一則變成進度條；補讀進行中再傳 `/backfill` 只回一次「補讀已在進行中」。
- **不讓進度回覆排在模型呼叫後面**（#86，2026-12-02）：InboxDO 的 alarm 依序做分類、整理（讀影片、Opus 可能各要幾十秒），
  `/export` 的進度原本要等這些做完才更新。改成 `/export` 之後 30 分鐘內，VaultDO 每 20 秒、以及做完時呼叫
  InboxDO `reportExportProgress`，InboxDO 立刻重算並送出（完成的那一版不受 20 秒限制）；回報失敗時 alarm 照舊每 20 秒更新。
  平常每 15 分鐘的定時匯出不回報。
  進度的起點用 VaultDO `exportNow` 回傳的 `startedAt`（VaultDO 的時鐘）：掃描在 `exportNow` 回傳前就會開始，
  用 InboxDO 收到回應的時間當起點時，這次掃描會被當成「還沒掃」，回覆停在「正在掃描」直到下一次定時掃描
  （2026-12-02 正式環境 log 查到，6:54 與 8:26 那兩次 `/export` 慢 5～7 分鐘都是這個原因）。這次沒有要更新的卡片時，不顯示「0/0」，改說「上次匯出是 MM/DD HH:mm，匯出了 N 張卡片、M 張圖片」
  （VaultDO 在每一輪有匯出東西時記下 `last_export`）。
- **收到分享立刻寫入**（#86 第二段，2026-12-02）：分享（不是指令）收進 SQLite 後，同一次請求在背景（`ctx.waitUntil`）
  寫進收件匣並送出回覆，不等 alarm；alarm 正在等分類或整理的模型時，「已存入」也不會被拖延。寫入與 alarm 共用
  `Writer.locked()`，同一時間只有一個寫入在跑，事件不會被寫兩次；背景寫入有自己的 subrequest 額度（每次請求 50 個）。
- **多則分享同時處理**（#86 第二段，[ADR 0006](adr/0006-lanes-for-parallel-processing.md)）：分類與整理交給 3 條通道（`LaneDO`），
  alarm 只負責分派；通道回呼 `InboxDO.runJob` 在 InboxDO 裡處理一個來源。快取冷的時候先只跑 1 則。
  一次回呼只做一步（#138，2026-12-03）：還沒分類就只分類，分類完的整理由下一次分派另外交給通道，
  避免相簿（多個附件）加上分類與整理在同一次執行裡超過 50 個 subrequest（每次 RPC 的額度見 ADR 0006，未查證）。
  通道已關掉（回退到 `GLEANER_LANES=0`）或同一個來源正在別的通道跑時，遲到的回呼不做事並收回租約。
  正在跑的回覆寫「正在整理成卡片…」，還沒輪到的寫「排隊中，前面還有 N 則」。`GLEANER_LANES=0` 時沿用下一段的排隊說明。
  回呼做完時立刻重算並送出回覆（最多 2 則，#227）：同時在跑的 alarm 可能在這一步之前就重算過回覆，結束時 `scheduleNext`
  找不到要醒來的事、把回呼排的 alarm 刪掉，回覆就會一直停在「正在整理成卡片…」（2026-12-17 測試 Worker 實際發生）。
  通道數：`wrangler.jsonc` 預設 3、`node scripts/deploy.ts --lanes` 每次部署都會設定；變數完全沒設定時（例如測試）程式當成 0（`src/inbox-do.ts`）。
- **排隊說明**（#86）：自動整理還在等的分享回覆寫「正在整理成卡片…（前面還有 N 則）」，N 是第一次分享比它早、還在等分類或整理的來源數；
  不估計時間（讀影片與模型時間差很多）。
- **讀什麼**：網址、所有分享的備註（去重、最多 1,500 字），以及公開的標題與簡介：一般網頁讀 `og:title`／
  `og:description`／`<title>`（最多讀 512 KB、8 秒逾時），YouTube 與 X 讀 oEmbed。各平台另外讀的內容見下面
  「平台內容」。抓不到不算失敗，只寫進「閱讀範圍」。
- **平台內容**（2026-11-29，階段 (c) 第 1、4、5、6 步與其他平台；實測見查證文件 G10）：一律用 Gleaner 的 User-Agent、
  不登入、不帶 cookie。
  - 文章正文：一般網頁從同一份 HTML 擷取正文。優先取最長的 `<article>`，其次 `<main>`、`<body>`；去掉 script、style、
    nav、header、footer、aside、form 等，只留標題、段落、清單、引言與表格文字，最多 12,000 字（`MAX_READ_TEXT`，2026-12-13 使用者決定從 3,000 調大）；少於 200 字（多半是只有
    JS 的空殼頁）就不用。提示詞標成「網頁正文（節錄，自動擷取）」，閱讀範圍寫「網頁標題、簡介與正文」。
    正文、X 全文或 Exa 補讀被截在上限時，閱讀範圍加「（正文超過 12,000 字，只讀前段）」。
    改回 Llama 3.3 70B 當備援時（一次最多 24,000 tokens），它只拿前 10,000 字的分享內容（`WORKERS_AI_MAX_USER`）；
    預設的 Gemma 4 與 Qwen3.8 放得下，不截。
    不用 Browser Rendering。
  - Threads：讀貼文公開頁的 `og:title`（作者）與 `og:description`（貼文開頭，可能被截斷）。讀不到時退回網址裡的貼文文字。
  - Instagram：讀貼文公開頁的 og 標籤，取出 caption 與作者；貼文、Reels、IGTV 網址另外讀嵌入頁 `/embed/captioned/`，
    取影片網址與長度（og 讀不到時也用嵌入頁的 caption；兩頁都不跟跳轉）。影片見下面「網址分享的影片」。
    什麼都讀不到時，閱讀範圍寫「IG 讀不到內容；想讓 Gleaner 理解影片，可改轉傳影片檔」（ROADMAP 原本寫在 Bot 回覆裡提示，
    改寫在閱讀範圍，因為分類在回覆之後才做）。
  - YouTube：有 `YOUTUBE_API_KEY` 時讀 Data API `videos.list`（標題、頻道、說明最多 5,000 字，即 YouTube 的上限、長度）與
    `commentThreads.list`，各呼叫一次；留言一次問 100 則，取作者自己的留言（最多 3 則、每則 1,500 字，#336）與其他熱門留言 5 則；說明裡以時間戳開頭的行（至少 2 行）當章節。
    影片不存在、API 失敗或沒有 key 時退回 oEmbed；留言關閉時照樣用影片資料。API key 只放在請求網址，不寫進 log 或頁面。
  - Vimeo、Reddit 貼文：官方 oEmbed（免 token）。Vimeo 另外有說明與長度。
  - Bluesky：官方公開 API `public.api.bsky.app`（免 token），帳號名稱先換成 DID，再讀貼文全文與連結卡片。
    讀到後再問一次 `app.bsky.feed.getPostThread`（#336），前後都只接同一位作者的連續貼文；作者自己岔開時取最早的那則回覆。
    上限和 X 相同（25 則、12,000 字、4 秒，`src/platforms/thread.ts`），回應超過 4 MB 也不接；失敗記 `bluesky_thread_failed`，照原本只用單則。
  - Threads 同一位作者的整串（#336，2026-12-29 使用者同意，查證文件 G8）：從同一次讀到的公開頁內嵌 JSON 取，不另外發請求。前面的在 `containing_thread`、
    後面的在 `self_thread`；別人的留言（`direct_replies`）與推薦貼文不讀。貼文頁因此最多讀 3 MB（其他網頁 512 KB），則數與字數上限和 X 相同。
    來不及讀完時用已經讀到的部分（og 標籤在前段），記 `response_read_partial`。格式沒有文件：整頁找不到這兩個欄位時記 `threads_thread_missing`，照原本只用單則。
  - Facebook（2026-11-29 使用者決定用，查證文件 G11）：官方 Graph API oEmbed（`v27.0`，免 token，每端點每小時 1,000 次）。
    影片、Reels、watch 網址用 `oembed_video`，從嵌入 HTML 取標題、說明與發佈者；其他用 `oembed_post`，實測只回空的嵌入框，
    沒有文字時當書籤，閱讀範圍寫「Facebook 沒有提供文字」。`fb.watch` 與 `/share/` 分享連結先展開：只讀跳轉的 `Location`，
    不讀 Facebook 網頁；被導到登入頁就不跟，直接用分享網址問 oEmbed。
    **已知限制（2026-11-30 實測）**：從 Cloudflare 呼叫時，影片的 `oembed_video` 也只回空的 `fb-video` 框（沒有 `<blockquote>`），
    本機同一個請求才有文字，所以正式環境的 Facebook 連結目前都當書籤。這是暫時解法，之後再找其他取得內文的方式（ROADMAP 階段 (c) 第 7 步）。讀不到時 log 記
    `facebook_oembed_failed`（狀態碼、Meta 錯誤代碼或嵌入碼的結構與長度，不記網址與內容）。
  - TikTok、LinkedIn、Pinterest、Bilibili、Dcard、PTT 等其他平台：見查證文件 G11，不支援，只當書籤。
- **X 貼文**（2026-11-29，階段 (c) 第 3 步）：`x.com`／`twitter.com` 的 `/<帳號>/status/<ID>` 先讀 syndication
  `cdn.syndication.twimg.com/tweet-result?id=<ID>&token=<由 ID 計算>`（使用者已同意的端點，查證文件 G8），取作者、全文
  （去掉結尾的媒體短網址，t.co 換回原網址；有 `note_tweet` 時用長文全文，最多 2,000 字）、引用的貼文與第一支影片。
  閱讀範圍寫「X 貼文全文與作者」。讀不到（非 200、連不上、回空物件、沒有文字、標題也沒有影片）時
  整則改問 `api.fxtwitter.com/status/<ID>`（2026-12-27，syndication 當時全部回 403；同一個已同意的端點，影片、引用、長文與文章都讀得到），再不行才退回 oEmbed，
  並記 `x_syndication_failed`（狀態碼與改用哪個管道）。問 oEmbed 一律送 `https://x.com/i/status/<ID>`：帶 `/video/1`、`/photo/1` 或 `/i/web/status` 的網址會回 404，
  之前因此把正常的貼文標成讀不到。
  影片見下面「讀取附件內容」。
  - **原文不完整**（2026-12-06 實測與使用者決定，查證文件 G9a）：syndication 的長貼文 `note_tweet` 只有 `id`、沒有全文，
    X 文章只有 `article` 的標題與約 38 字的開頭。長貼文保留 `text` 給的那段（套用 `display_text_range`、t.co 還原），
    文章把 `article.title` 寫成標題、`preview_text` 寫成內容；`LinkMeta.incomplete` 記原因，閱讀範圍寫
    「X 貼文與作者（X 長文只讀到開頭）」或「（X 文章只讀到標題與開頭）」，提示詞加一行「原文不完整」。
    已經有人工補充時不算不完整（模型與卡片已讀到補充）。後續處理見第 4 節 (e) 的「原文不完整」。
  - **貼文看起來沒講完**（#336，2026-12-27 使用者決定，只在有明顯跡象時才算；`src/core/unfinished.ts`）：X、Threads、IG、Facebook、Bluesky 的貼文，
    分類前用固定規則判斷，不呼叫模型。算的跡象：結尾是 👇、↓（問句、請人留言的不算；X、IG 附影片時不算）；開頭或結尾的編號 `1/5`、`(2/n)`
    （前面比後面小、總數最多 20，避開日期）；結尾是 🧵；寫明連結、提示詞等放在留言或下一則（「留言『關鍵字』我私訊你」是領取活動，不算）；
    開頭說有 N 點、內文編號停在前面（至少列了 3 點）。已接到整串的後續（X、Bluesky、Threads）、已有人工補充時不算。
    Facebook 沒有說明時看標題。YouTube 不走這套提醒：說明整段讀，作者留言另外讀。
    符合時 `LinkMeta.incomplete` 記「貼文看起來沒講完，後續可能在下一則或留言」（`UNFINISHED_POST`），之後和 X 長文只讀到開頭走同一套流程。
    2026-12-29 用 59 則實際分享過的原文試：命中 7 則，逐則看都有後續沒讀到（其中 1 則 X 會先接上整串，不提醒），沒有誤報；沒有命中的可能漏掉。
  - **向 fxtwitter 補讀全文**（2026-12-13 使用者同意，#169，查證文件 G8、G9a）：syndication 讀到長文或文章時，
    再問一次 `api.fxtwitter.com/status/<ID>`（Gleaner 的 User-Agent，失敗不重試）。長文用回應的 `text` 當貼文內容；
    文章把 `article.content.blocks`（Draft.js 段落）轉成文字放進 `body`（清單加「・」或序號，圖片、分隔線等 `atomic` 段落略過），
    兩者都和網頁正文一樣最多 12,000 字（`MAX_READ_TEXT`）。補讀到就不算不完整，閱讀範圍寫「X 貼文全文與作者」或「X 文章全文與作者」，
    提示詞的正文標成「X 文章正文（節錄，經 fxtwitter 取得）」；補讀失敗照上面的「原文不完整」處理。`reread_card` 走同一條讀取流程。
  - **同一串的其他貼文**（#336，2026-12-27 使用者同意，查證文件 G8）：讀到貼文後再問一次 `api.fxtwitter.com/2/thread/<ID>`，只取緊接在前後、
    作者 ID 相同的貼文（遇到別人的貼文或已刪除的佔位就停），存在 `LinkMeta.thread`，一起交給分類與整理、寫進收件匣頁面，閱讀範圍寫「同一串的其他 N 則」。
    最多 25 則、合計 12,000 字，超過時先留離分享那則近的，並寫明少了幾則。這一步最多等 4 秒、不重試；失敗時記 `x_thread_failed`，照原本只用單則。
    其他則的圖片與影片不讀；退回 oEmbed 時不接。
- **跳轉**：Gleaner 自己一站一站跟 HTTP 跳轉（最多 5 次，只跟 http／https），每一站都重新套用「不抓」與 oEmbed
  規則，所以 share.google 這類短網址跳到 Threads、Instagram 時不會讀那些網頁。Threads 貼文網址的最後一段是
  貼文開頭的文字，Gleaner 只取這段（不讀 Threads 網頁），閱讀範圍標成「網址內的貼文文字」。
  跳轉後的網址寫進「實際網址」（超過 2,000 字不寫）；原本的網址與去重複用的 Key 不變。
- **讀網頁失敗與網域黑名單**（#115，2026-12-03 使用者同意的規則，`src/core/fetch-problem.ts`、`src/inbox/domains.ts`）：
  `fetchMeta` 讀不到內容時回報失敗種類（`problem`）。
  - 明確拒絕（401、403、451，或 Cloudflare 驗證頁：回應帶 `cf-mitigated: challenge`，不論狀態碼，查證文件 D7）：轉人工，計入網域黑名單。
  - 頁面不存在（404、410）：轉人工，卡片的連結狀態寫「失效」，不計入黑名單。其他 4xx：轉人工，不計入黑名單。
  - 暫時性錯誤（429、5xx、逾時、連不上）：這次不分類、不算一次分類嘗試，約 10 分鐘、1 小時、6 小時後重讀（`sources.fetch_retries`），
    回覆說明發生什麼事、什麼時候再讀、第幾次重試；3 次都失敗才轉人工。不計入黑名單。
  - 「轉人工」：沒有分享備註、人工補充、也沒讀到附件內容時不呼叫分類模型，直接寫「待補資料」（分類模型寫 `gleaner:網站讀不到`，
    摘要寫原因），整理時標「待人工補充」，回覆說明原因並請使用者在「人工補充」寫標題或重點。有備註或人工補充時照常交給模型。
  - 網域黑名單（`domains` 表，網域去掉開頭的 `www.` 與結尾的點）：同一個網域連續 3 次明確拒絕（中間讀成功一次就歸零）就列入，
    30 天內這個網域的分享不讀網頁、直接轉人工；30 天後下一次分享試讀一次，成功就移出，再被拒絕就續期。
    只有真的讀到內容才算「讀成功」：不是 HTML、轉到登入頁、只剩網址文字（Threads）不算，也不清掉計數；還在 30 天內的網域
    （例如讀取途中剛用 `/block` 加入）讀成功也不移出。平台官方端點（oEmbed）拒絕單則內容（私人、不開放嵌入）只算這一則讀不到，
    不計入網域（`problem.item`）。分享的網址轉址到黑名單裡的網域（例如短網址）時當成黑名單處理，不再計一次、不續期；
    但轉址前那一次讀取已經發生（`fetchMeta` 逐次跟隨轉址，目前不在每一次轉址前檢查）。以上 #136，2026-12-03。
    `/status` 列出黑名單；`/block` 列出清單，每個網站一個「移除」按鈕（callback_data `unblock:<domains.rowid>:<列入時間整數秒>`，
    附列入時間是因為 SQLite 會重用刪掉的 rowid，舊按鈕不會刪到別的網域；按下後清單訊息改成新的清單），
    「/block 網域」手動加入、「/block remove 網域」手動移除（指令參數以英文為主、大小寫不拘，中文「移除」是別名，
    使用者 2026-12-03 決定：打字時不必切輸入法）。Telegram 的指令選單沒有子指令，點選單裡的指令會直接送出
    （查證文件 A5），所以常用的動作做成按鈕。舊頁面不回頭套用；`/backfill` 補讀不經過這些規則。
  - 網域白名單（#143，2026-12-03 使用者決定，schema v15 `allowed_domains`）：白名單上的網域（含子網域，例如 `m.facebook.com`）
    被拒絕幾次都不計入黑名單，也不看舊的黑名單紀錄；回覆照常說明讀不到並標「待人工補充」（沒有備註時不呼叫模型，所以不花 token）。
    預設是有專門讀法的平台（`DEFAULT_ALLOWED`：YouTube、X、Threads、Instagram、Facebook、Bluesky 的網域），寫在程式裡；
    表裡只記使用者的增減：`/block allow 網域`（別名「允許」）加入並移出黑名單，`/block unallow 網域`（別名「取消允許」）移出，
    預設的平台被移出時記成 `removed = 1`，之後部署不會加回來。`/block` 清單同時列出白名單，每個網域一個「移出白名單」按鈕
    （`unallow:<網域>`）。`/block 網域` 遇到白名單上的網域時先不封鎖，回覆說明並附「確定封鎖」按鈕（`forceblock:<網域>`），
    按下才移出白名單並加入黑名單，提示訊息註明「已確定封鎖」並拿掉按鈕。超過 64 bytes 的網域不附按鈕，改用指令。
  - 讀不到的網站改向 Exa 拿內容（#140，2026-12-03 使用者同意，查證文件 G8）：網站明確拒絕（401、403、451、Cloudflare 驗證頁）
    或網域在黑名單上時，分類前先呼叫 Exa 的 `/contents`（`src/platforms/exa.ts`，內文最多 8,000 字）。讀到就照常分類與整理，
    不標「待人工補充」；網域照樣記一次拒絕（黑名單仍可避免之後直接讀）。每次呼叫記進用量歷史 `exa_pages`，`/usage` 的 Claude 明細列出本月篇數。
    暫時性錯誤（5xx、429、逾時）先照常重試 3 次，重試都用完才問 Exa（2026-12-06，Exa 有自己的快取，網站一直壞也可能讀得到）；
    還有重試次數時不問 Exa。
  - 讀得到但不完整的平台向 Exa 補讀（2026-12-07 使用者同意，查證文件 G8、G13）：讀取成功（沒有 problem）後，
    YouTube 影片（Data API 或 oEmbed）用標準的 watch 網址問 Exa，回來的字幕放進 `transcript`；Threads 貼文（og 標籤、網址文字或沒讀到）
    用去掉查詢字串的貼文網址問 Exa，比原本長才換成全文並標 `fullText`（`exaExtraTarget`、`withExaText`）。字幕與全文最多 12,000 字，
    交給分類模型、寫進收件匣頁面的「網址讀到的內容」，閱讀範圍寫「字幕」或「Threads 貼文全文」。影片沒有字幕時 Exa 回的是完整說明欄，
    含 Data API 說明開頭 60 字就不當成字幕。Threads 依 Exa 的格式（開頭、`# Thread`、帳號、日期、內文）取比較長的一段，
    帳號當作者（`parseExaThreads`）。補讀失敗照原本讀到的內容分類，不轉人工；key 失效或額度用完時同樣暫停 6 小時。
    `/backfill` 重讀不補讀。X、Facebook、Instagram 的網址 Exa 一律回 403，不問。
  - 沒有字幕的 YouTube 影片請 Gemini 看影片（ADR 0009 Q53，2026-12-12 使用者同意，查證文件 G14，`src/platforms/gemini.ts`、`src/inbox/video.ts`）：
    Exa 補讀之後還是沒有字幕時，分類先不呼叫 Claude，把影片排進獨立的「看影片」佇列（`sources.video_state = 'pending'`，
    這次不算一次分類嘗試），由專用的通道（`LaneDO` 的 `lane-video`，meta `lane:-1`）一次看一支；Claude 的 3 條通道照常處理其他分享。
    `GLEANER_LANES=0` 時改在 alarm 裡看。看完把重點存進 `video_notes`、讓分類接著做；排隊期間回覆寫「正在請 Gemini 看影片」。
    呼叫 Gemini API 時 `file_data` 帶 watch 網址、低解析度，只送影片網址與固定提示詞，不送分享備註。
    換模型（2026-12-12 隨機 5 支影片比較 4 個模型，使用者選品質優先）：先用 `gemini-3.8-flash`（約 1 分鐘，免費層每天 20 次）；
    每分鐘額度用完時 1 分鐘後再試；當天額度用完或出錯時改用 `gemini-4-hydrogen`（每天 20 次，常回 503）。
    兩個都沒拿到時：3.8 Flash 是當天額度用完就每 30 分鐘再試、不算重試次數，等額度恢復（不改用 Lite，使用者決定）；
    3.8 Flash 是出錯就隔 10、30 分鐘重試，第 3 次再加上 `gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`，都沒拿到就照說明與章節分類。
    Log 的 `video_retry`、`video_gave_up` 記兩個模型的狀態碼（`primary`、`backup`；0 是逾時或連不上），`video_read` 記用到的模型。
    重點最多 8,000 字，交給分類模型、寫進收件匣頁面的「網址讀到的內容」，標題寫明是 Gemini 的筆記、不是逐字稿；閱讀範圍寫「Gemini 看影片整理的重點」。
    看過的來源再分類（例如再分享帶新備註）時沿用存下的重點，不再看、也不再向 Exa 補讀字幕。
    成功時記用量歷史 `gemini_videos`，`/usage` 的 Claude 明細列出本月支數。沒設定 `GEMINI_API_KEY` 時不排；
    排隊中拿掉 key 時直接照說明與章節分類。401／403 暫停 6 小時並通知一次；400（影片不能讀）不重試。`/backfill` 與 `reread_card` 不呼叫 Gemini。
  - 讀一般網頁的 `Accept` 用瀏覽器常見的值（`PAGE_ACCEPT`），平台 API 與 oEmbed 才用含 `application/json` 的 Accept：
    techapple.com（SiteGround CDN）對 `text/html,application/json` 固定回 502，換成瀏覽器的值就是 200（2026-12-06 用 Gleaner 的 User-Agent 實測，
    與連線來源無關，本機也一樣）。Threads 公開頁兩種 Accept 都讀得到 og 標籤。
  - Telegram 回覆是純文字，Telegram 會自動把網域變成連結；網域緊貼中文或全形括號時，前後的字會被算進連結。
    回覆裡的網域前後一律留半形空白（`src/core/fetch-problem.ts`、`src/inbox/domains.ts`）。
  - 外部服務降級（#140，`src/inbox/services.ts`，meta `service:<名稱>`）：API key 沒設定、失效或額度用完時不卡住。
    Exa：沒設定 `EXA_API_KEY`（選用 secret，部署腳本有寫才上傳）時不呼叫；401／403／402 時暫停 6 小時並通知一次，
    期間照原本標「待人工補充」，到期再試；其他錯誤（限流、伺服器錯誤、這一頁讀不到）只這一則改標待人工補充。
    YouTube Data API：失敗時本來就改用 oEmbed（只有標題與作者），現在記下狀態碼並通知一次。
    Claude：key 失效（401／403）和額度用完（402，#151）一樣暫停付費模型 6 小時，分類改用免費模型、自動整理暫停且不算失敗次數。
    Notion 不能用時本來就暫停佇列並通知（第 3 節）；Workers AI 與 Media Transformations 是 binding，不用 key，失敗照退避重試與熔斷。
  - 網域的處理方式（`src/platforms/domains.ts`）：一般讀取、黑名單、指定處理器。`DOMAIN_HANDLERS` 是擴充點，目前沒有任何網域；
    新增前先查證官方管道，經使用者同意寫進查證文件 G8（不登入、不偽造 User-Agent）。
- **模型**（2026-11-29 使用者決定）：依 `GLEANER_CLASSIFY_MODELS`（`wrangler.jsonc` 的 `vars`）的順序呼叫，
  逗號分隔的「供應者:模型」，前一個失敗（API 錯誤、逾時、拒答、輸出被截斷）就改用下一個。預設
  `anthropic:claude-sonnet-5-5,workers-ai:@cf/google/gemma-4-26b-a4b-it,workers-ai:@cf/qwen/qwen3.8-27b`（2026-12-01 使用者決定由 Opus 改為 Sonnet：
  12 頁兩階段比較中兩者差距小，Sonnet 費用約一半；收件匣摘要之後會被卡片取代。卡片用 Opus，見 ADR 0005）。
  Workers AI 原本是 Llama 3.3 70B，2026-12-13 使用者決定改成 Gemma 4 26B A4B 為主、Qwen3.8 27B 為後備：
  公開評比（Artificial Analysis，2026-12-13）照指示做事的 IFBench Llama 3.3 47.1%、Gemma 4 72.4%，讀長文的 AA-LCR
  15.7%、65.7%、Qwen3.8 82.0%；收件匣 20 則 X 長文用正式提示詞實測（讀全文後分類，和當初 Sonnet 只讀開頭的分類比）：

  | 模型 | 格式正確 | 和 Sonnet 同分類 | 中位數／最慢 | Neurons（20 次） |
  |---|---|---|---|---|
  | Llama 3.3 70B | 20／20 | 14 | 5.6 秒／11.3 秒 | 約 1,940 |
  | Gemma 4 26B A4B（關掉思考） | 20／20 | 15 | 3.8 秒／17.7 秒 | 約 467 |
  | Qwen3.8 27B（思考 low） | 19／20（1 次 2 分鐘逾時） | 16／19 | 21.7 秒／120 秒 | 約 5,918 |

  - `anthropic:`：`claude-opus-5-6`、`claude-opus-5-5`、`claude-sonnet-5-6`、`claude-sonnet-5-5`、`claude-haiku-5-5`（`src/llm.ts` 的單價表裡有的才接受）。
    5.6 系列 2026-12-22 加入選單，同日比較後兩版差不多（平台查證 E2），使用者決定整理預設改用 Opus 5.6，分類與稽核留在 Sonnet 5.5；輸出不符合格式時的停止原因 `schema_enforcement_failed` 當失敗處理。
    Opus 5.6 要求 Anthropic 保留資料 30 天，設成零資料保留的帳號不能用（平台查證 E2）。
    用官方 SDK `@anthropic-ai/sdk`，結構化輸出（`output_config.format` 的 JSON schema）、effort `low`（5.5 與 5.6 系列的思考不能關），
    不自己重試（逾時 60 秒）。憑證是 secret `ANTHROPIC_API_KEY`；沒有值時跳過 Claude。
    開 prompt caching（ADR 0005，2026-12-01 起；2026-12-02 改成 1 小時）：系統提示與「既有標籤」各標一個快取點放在前面，這筆素材的內容放最後。
    既有標籤用快照（2026-12-06）：上次 Claude 分類呼叫在 55 分鐘內、而且快照裡的標籤都還在 Notion 上時，沿用上次標成快取的清單，
    之後新增的標籤以「既有標籤（續）」接在快取點之後（不快取）；模型看到的標籤與順序和 Notion 一樣。快照存在 DO 的 `meta` 表（`classify_tag_snapshot`）；
    費用分開算快取寫入（1 小時快取是輸入單價 2 倍）與命中（Opus／Sonnet 5.5 與 5.6 是 0.05 倍，定價頁 2026-12-01、2026-12-22 查證）。`/usage` 列出本月 Claude 呼叫、命中次數與讀取的 tokens，再分開列出分類與整理（含寫入的 tokens 與省下的金額，見下方「用量歷史」）。
  - `workers-ai:`：`@cf/` 開頭的模型，JSON schema 輸出、每日免費額度內。Gemma 4 關掉思考（`chat_template_kwargs.enable_thinking: false`），
    Qwen3.8 思考不能關，用 `reasoning_effort: low`、留 4,000 tokens（`workersAiOptions`）；兩者回 OpenAI 相容格式（`choices`），
    用量照回應的 `usage.neurons` 記。
  - `openai:`：OpenAI 相容服務（#21，[ADR 0012](adr/0012-openai-compatible-providers.md)，`src/openai.ts`、`src/core/openai-config.ts`）。
    位址 `OPENAI_BASE_URL` 與價格 `OPENAI_PRICES`（每百萬 token 的美元單價）是部署設定，金鑰是 secret `OPENAI_API_KEY`；三樣都有、
    模型填了價格才能用。先要求固定輸出格式（`json_schema`），服務拒絕（400／422）時依序改用 `max_tokens`、JSON 模式，
    由程式檢查欄位，不合格當失敗；成功的格式暫時記住。不跟隨轉址，錯誤內容不記 log。
    五種用途各自選模型，預設都不變：

    | 用途 | 設定 | 預設 | OpenAI 相容服務失敗或暫停時 |
    |---|---|---|---|
    | 分類、整理分類樹的建議 | `GLEANER_CLASSIFY_MODELS` | Sonnet 5.5 → Gemma 4 → Qwen3.8 | 清單裡的下一個 |
    | 自動整理 | `GLEANER_ORGANIZE_MODEL` | Opus 5.6 | 不換模型，稍後再試 |
    | 稽核（`/audit`、自動稽核） | `GLEANER_AUDIT_MODEL` | Sonnet 5.5 | 不換模型，那一批只列候選 |
    | 看圖片與影片畫面 | `GLEANER_VISION_MODEL` | Gemma 4 | Gemma 4 |
    | 聯想詞 | `GLEANER_TERMS_MODEL` | Gemma 4 | Gemma 4 |

    Claude 與 OpenAI 相容服務的失效狀態分開（`meta` 的 `claude_auth`、`openai_auth` 與各自的重試時間）：401／403 時暫停那一家
    6 小時並通知一次；402（額度用完）只暫停那一家的付費模型，免費的照用。花費共用 `GLEANER_MONTHLY_BUDGET_USD`，用量歷史分開記（`claude_<用途>_usd`、`openai_<用途>_usd`）；
    價格是 0 的模型不受每月上限管。聯想詞在 VaultDO 寫，但帳只在 InboxDO：每批先呼叫 `termsBudget` 問能不能用，寫完回報花費；
    還沒回報的花費先存 `vault_meta`，問不到 InboxDO 時改用 Gemma 4。換聯想詞模型不重寫舊卡片。
  - 不認得的項目略過並記 log。全部失敗時照下面的「失敗」重試；「分類模型」欄寫實際回答的模型。
  - 本機測試（`node scripts/dev.ts --classify`）預設只用 Workers AI，不花 Claude API 額度；必要時加 `--use-claude`（2026-11-29 使用者決定）。
  - Claude API key 被拒（401 失效或過期、403 沒有權限）時，Bot 另發一則失敗通知，說明改用哪個模型與換 key 的步驟；
    同一個狀態只提醒一次，Claude 再次成功後清除，之後又被拒會再提醒（`meta.claude_auth`、`alert_claude`）。
    程式不查 key 的到期日：一般 API key 查不到，要另一把 Admin API key；到期前的提醒交給 Anthropic 寄給建立者的信
    （有效期 14 天以上的 key 在到期前 7 天寄，https://platform.claude.com/docs/en/manage-claude/authentication ，2026-11-29 查證）。
- **寫進 Notion**：既有欄位「分類」「建議」，新增欄位「摘要」「標籤」「信心」「閱讀範圍」「分類模型」「分類時間」
  「實際網址」（url）。
  網址讀到的內容（標題、作者、簡介或貼文內容、影片說明、章節、熱門留言、網頁正文節錄）另外追加一個收合區塊
  （標題 `inbox-reading:link:<來源 Key>`，補讀用頁面 ID），先查標記，重試與重新分類不重複寫（2026-11-30）：
  原本這些只交給模型，頁面只剩摘要，整理成卡片時讀不到內容。
  「分類模型」有值代表這頁由 Gleaner 分類；**人工分類過的頁面（分類模型空白、但分類或建議有值）不動**
  （狀態 `skipped`）。使用者幾乎不手動編輯，所以 Gleaner 直接管理這兩個既有欄位（取代舊規則「Bot 不覆寫人工欄位」）。
  `Status` 只在收件時、標待人工補充與復原時寫（見 3.4）。
- **輸出驗證**：分類與建議必須是清單裡的名稱；信心低於 0.6 時，沒讀到內容或低於 0.3 改成「待補資料」，讀到內容的保留分類並標「分類沒把握」（#107）；標籤最多 5 個、新標籤最多 1 個，
  逗號換成空白（Notion 選項不能含逗號）；摘要 2～4 句、300 字以內（2026-11-30 使用者決定由 80 字放寬）。不合格就重試。
  籠統標籤（AI、LLM、工具、開源等，清單在 `src/core/classify.ts`）一律丟掉、不佔新標籤名額，也不放進給模型看的既有標籤：
  2026-11-25 正式環境第一筆分類時收件匣還沒有標籤，新標籤只能 1 個，結果只留下「AI」。
- **失敗**：模型錯誤、輸出不合格、Notion 錯誤都退避重試（至少 60 秒），5 次用完轉 `blocked`；Notion 429 暫停整個 Notion 連線。
  失敗原因記成「步驟:錯誤碼」（例：`notion_write:remote_error`），log 的 `state` 欄位也記步驟。`/retry` 會重新排入。
- **Notion 權限**：寫回分類要改頁面欄位，Integration 需要「Update content」權限（建頁與追加事件只需要「Insert content」）。
  2026-11-25 本機驗收時寫回被拒（403），原因推定是這個權限沒開。
- **費用**：每月上限預設 US$100（2026-11-29 使用者決定，配合每月的 Claude API 額度；之前是新台幣 500 元），
  可用 `GLEANER_MONTHLY_BUDGET_USD` 改。DO 依 API 回報的 token 數與官方單價累計當期花費，拒答等失敗的呼叫也計入。
  預算週期每月 `GLEANER_BUDGET_RESET_DAY` 日（1～28，預設 1，UTC 00:00）換，設成 API 額度的入帳日就和實際能用的額度對齊（#151）。
  本期花費（與快取次數；各用途的快取也算同一段期間）在換期或換月日改了的時候，從每天的用量紀錄（`usage` 表，保留 400 天）重新加總，從本期第一天到今天；
  平常沿用 meta 的累計值，不每次讀紀錄。週期標記 `spend_month` 是「週期@換月日」。每日的 Claude 紀錄從 2026-12-02 起才有，
  更早的花費算不回來（2026-12-03 使用者決定）。
  用到 80% 提醒一次；到上限後跳過付費模型，只用免費模型分類（順序裡沒有免費模型時停止分類），換期後自動恢復；收件照常。
- **API 額度用完**（#151，2026-12-03）：Claude 回 402，或錯誤訊息含 credit balance is too low（官方沒寫狀態碼，查證文件 E2a）時，
  記成 `claude_auth = 402`，暫停付費模型 `CREDIT_RETRY_SECONDS`（6 小時，`claude_credit_retry_at`）：分類改用免費模型，
  自動整理暫停（這一則留在 pending，不算失敗次數；回覆說明何時再試），失敗通知送一次（儲值或等下次入帳）。
  到期時再試一次付費模型，成功就恢復（`claude_auth` 回 0），還是用完就再暫停 6 小時。
  Notion 的 401／403 不算在這裡：Notion 的錯誤標記了來源（`ApiError.service`），不會被當成 Claude key 的問題（#224）。
- **卡片資料庫的設定問題**（#224，2026-12-18）：自動整理碰卡片資料庫時收到 401／403／404，先讀一次卡片資料庫確認：
  讀不到、欄位不對，或讀得到卻不能寫（403）就是設定問題，記在 `cards_problem`。這一則留在 pending、不算失敗次數，
  自動整理暫停 10 分鐘（`cards_recheck_at`）後再檢查，修好就自動繼續（`/status` 會立即檢查，修好時暫停的分享立刻排回去）；
  失敗通知送一次，說明是卡片資料庫的哪個問題與修法。讀得到卡片資料庫時，單一頁面的 404（卡片被刪）照一般失敗處理。
  暫停期間通道不派整理（`CardsSetup.paused`），等著整理的來源在重新檢查的時間醒來一次；不然通道會反覆派出又馬上返回。
  回覆寫「卡片資料庫無法使用，自動整理暫停；修好後會自動繼續」，不寫「正在整理成卡片…」。
  收到分享、寫進收件匣後、送第一則回覆前，先讀一次卡片資料庫（一分鐘內檢查過就跳過，`CardsSetup.checkOnShare`），
  所以第一則回覆就說明暫停，不先寫「排隊中」；修好後的下一則分享也會馬上恢復。分類照常進行。
  Workers AI 免費額度內記為 0。
- **`/status`**：開啟時多兩行：各分類狀態的筆數，以及本月分類費用與上限。
- **試分類**：本機開發路由 `GET /__dev/classify-preview?url=…&text=…&model=…&tags=…` 只抓標題、呼叫模型，
  不寫 Notion；用來比較模型。`model` 是一個「供應者:模型」或 `@cf/…`，沒給時照 `GLEANER_CLASSIFY_MODELS`。
  回傳實際回答的模型與這次的費用。結果見查證文件 E4。

已知限制（尚未處理）：

- **超過 5 MiB 的附件沒有存進 Notion**：R2 已開（卡片匯出用），但大型附件存 R2 還沒實作（見下面「媒體保存」）。Telegram 的 `file_id` 已保存，
  但官方文件沒寫它能保留多久，太晚補存可能下載失敗。

媒體保存（2026-11-25 經使用者同意，階段 (c) 前置）：

- **收哪些**：照片、影片、檔案（document）、GIF 動圖（Telegram 的 animation）存檔。語音、音樂、貼圖、圓形影片不存檔，
  有網址時在事件內容記一行「附件：語音（未保存）」；沒有網址時只在回覆說明，不寫 Notion。
  每則 Telegram 訊息最多一個附件；照片取最大的尺寸。
- **放在哪一頁**：說明文字有網址時，附件放進**第一個網址**的事件；同一則的其他網址事件寫一行「附件在〈第一個網址〉的頁面」
  （上傳一次，不重複佔空間）。沒有網址時是「媒體分享」，自成一個來源：單張用 Telegram 的 `file_unique_id`
  （同一檔案重傳不變）算 Key，重傳時追加到原頁；相簿用 `media_group_id` 算 Key，同一組相簿的訊息都進同一頁。
  整組相簿重傳會拿到新的 `media_group_id`，因此開新頁（使用者接受）。相簿第一則有網址時，整組跟著那個網址的頁面。
- **大小分級**：5 MiB 以下下載後上傳 Notion（免費 workspace 單檔上限，查證文件 C3）；超過 5 MiB 不下載，
  頁面寫一行「未下載：檔名、大小、原因」，`file_id` 留著等 R2；超過 20 MB 是 Telegram Bot 無法下載的大小，也只記 metadata。
  R2 開好後再處理 5 MiB～20 MB 的檔案。Telegram 明確拒絕下載（400／404）、Telegram 連續失敗 6 次，
  或 Notion 拒絕這個檔案（上傳或寫入時的 4xx，連線問題與限流除外）時，也只寫一行原因，分享照常存入，
  不讓附件卡住整則分享；其他錯誤（逾時、限流、5xx）照舊退避重試。
- **頁面排版**：每個事件仍是一個收合區塊（內容加一行「附件：…」）；圖片（照片與 `image/*` 檔案）放在區塊下方直接顯示，
  影片、GIF、其他檔案放成可下載的檔案區塊。媒體分享的頁面標題是「截圖／影片／檔案／相簿 · 台北時間」，
  說明文字有「標題：…」時照舊優先；URL 欄留空。
- **流程與可靠性**：附件跟著事件走同一條佇列。寫入事件前才下載與上傳（Telegram `getFile` → 下載 → Notion
  `file_uploads` 建立與傳送），上傳結果存進事件；Notion 規定上傳後 1 小時內要附加，超過 50 分鐘沒寫成就重新上傳。
  上傳不是寫入收件匣，失敗或中斷都可以重試；之後的建頁／追加照舊先存 `uncertain`、讀回事件標記確認。
  回覆「已存入」照舊等全部事件確認，並附上「（1 張圖）」這類附件數量；有沒存的附件時另寫一行說明。
  每次 alarm 的事件數量照舊，有附件的事件算兩個名額（多出約 4 個請求，維持在 50 個 subrequest 以內）。
- **分類**：媒體分享沒有說明文字時不呼叫模型，直接寫「待補資料」、閱讀範圍依種類寫「只有截圖／相簿，尚未讀圖」或「只有影片／GIF／檔案，尚未讀取內容」、
  分類模型 `gleaner:未讀圖`；有說明文字時照常用文字分類。讀圖屬於階段 (c)。
- **驗收**：自動測試用假 Telegram 與假 Notion；本機驗收的附件由驗收模式內建的測試檔提供（不連 Telegram），
  真的上傳到測試收件匣；部署後使用者用正式 Bot 傳截圖、相簿、短影片各一驗收。

讀取附件內容（2026-11-28 經使用者同意，階段 (c) 第 2 步；查證文件 G5、G7）：

- **讀什麼**：來源裡已寫進 Notion 的影片、GIF、圖片（照片與 `image/*` 檔案；`video/*` 檔案當影片）。PDF 等其他檔案不讀。
  每個來源最多讀 4 個（相簿取前 4 張，閱讀範圍註明「另有 N 個附件未讀」）。超過 Telegram Bot 20 MB 下載上限或
  Telegram 拿不到的檔案不讀；5 MiB～20 MB（沒存進 Notion）的檔案照樣從 Telegram 下載來讀。
- **影片**：Workers AI `@cf/openai/whisper-large-v3-turbo` 直接讀 mp4（不必先抽音訊），`initial_prompt` 給「以下是台灣繁體中文的影片逐字稿。」
  讓中文輸出繁體，並開 `vad_filter`。Telegram 給的長度超過 10 分鐘就不轉寫（每分鐘約 47 Neurons，每日免費 10,000）。
  逐字稿少於 30 字視為沒有旁白，改用 Media Transformations（`MEDIA` binding）在 1/4、1/2、3/4 處抽 3 張畫面看圖。
  切成句子後至少 4 句、不重複的句子不到一半時，也視為沒有旁白（Whisper 對只有環境聲的影片會生出重複句子，2026-11-29 實測）。
  GIF 直接抽畫面。
- **網址分享的影片**（X 貼文 2026-11-29；IG Reels 同日，查證文件 G12）：X 取 syndication（或 fxtwitter）位元率最低的 mp4
  （各畫質音訊相同、檔案最小）；IG 取嵌入頁的 `video_url`。只接受平台自己的影片主機（`video.twimg.com`、`*.fbcdn.net`、
  `*.cdninstagram.com`）的 https 網址，用 Gleaner 的 User-Agent 下載，最多 20 MB、60 秒逾時；平台給的長度超過
  10 分鐘就不下載。Whisper 讀不了 mp4 的音訊（錯誤 3030，IG Reels 實測）時，先用 Media Transformations 抽 m4a 再讀；
  抽不出音訊（沒有音軌）就當作沒有旁白，改抽畫面。之後同轉傳的影片。結果存在該來源第一個網址事件上（`events` 既有欄位，schema 不變），重新分類時不重讀；
  收合區塊標記用那個事件的 ID。下載回 400／403／404／410／413 記為讀取失敗，其他錯誤交給分類重試。
- **圖片**：Workers AI `@cf/google/gemma-4-26b-a4b-it`（可看圖，不需另外同意授權；關閉推理以省 token）描述主題與畫面上的文字。
  3 張畫面約 10 Neurons（G7）。
- **寫進 Notion**：每個附件一個收合區塊（標題 `inbox-reading:<事件 ID>`），放逐字稿全文與畫面描述，追加在頁面最後。
  先寫這個區塊再寫分類；分類重試時先查標記，不重複寫入。
- **分類**：逐字稿（合計最多 3,000 字）與描述放進提示詞；提示詞提醒逐字稿可能有同音錯字。
  閱讀範圍寫成「影片逐字稿（1 分 05 秒）」「影片畫面（3 張）」「圖片內容（2 張）」，前面接「分享備註」或網址的閱讀範圍；
  沒讀到的附件接在括號裡（「1 支影片超過 10 分鐘未讀」「1 個附件讀取失敗」）。
  分類模型欄寫實際用到的模型，例如 `workers-ai:google/gemma-4-26b-a4b-it＋whisper-large-v3-turbo`。
  只有附件、沒有說明文字，也沒讀到任何內容時，照舊不呼叫模型、寫「待補資料」。
- **失敗**：讀取結果存在事件上，重試不重讀。Telegram 下載或模型錯誤交給分類重試；同一個附件連續 3 次失敗就記為讀取失敗，
  用其他資料照常分類（讀不到不擋分類）。
- **請求數**：讀附件每個約 2 個 Telegram 請求加 1～5 次模型或 Media 呼叫。這次 alarm 已經寫過事件時，需要讀附件的分類留到下一次
  alarm，維持在 Workers Free 50 個 subrequest 以內。
- **CPU**：Whisper 與看圖模型只收 base64，檔案要在 Worker 內編碼。Workers 實測 3 MB 影片可以（G7）；接近 20 MB 時
  Durable Object 的 CPU 上限是否夠用未確認，超過時那次分類失敗、照常退避，5 次後轉 `blocked`。
- **驗收**：本機驗收模式多一個測試影片（`fixtures/probe.mp4`，`send-update.mjs --video mp4`）；2026-11-28 在測試收件匣以真實
  Workers AI 驗收：影片寫出逐字稿與分類、圖片寫出描述與分類。2026-11-29 X 貼文實測見查證文件 G9。

### 3.1 儲存：Durable Object 內建的 SQLite

**已決定（2026-11-24）**：使用者希望上雲後用 SQLite／SQL 儲存，需要時也可以用 D1。
Durable Object 的儲存後端本身就是 SQLite，用 SQL 查詢與 transaction，符合這個要求，所以階段 (a) 採用它。
D1 保留為備案：例如之後需要從 Worker 以外的地方直接查詢資料時。

D1 先前停用是因為每日額度用完。依官方定價頁，D1 Free 的額度是每日計算，UTC 00:00（台灣時間 08:00）重設；
11-17 的 Dashboard 紀錄已顯示當日用量歸零。Durable Object 的 SQLite 額度與 D1 分開計算。
當時額度用完的主因是大量合成測試，因此開發測試一律在本機 workerd 執行，不消耗雲端額度。

| 選項 | 優點 | 缺點 |
|---|---|---|
| **Durable Object（SQLite）單一實例**（採用） | Workers Free 可用；強一致、有 transaction；單一實例天然串行，消除「兩個 Worker 同時建頁」的競爭；alarm 可做重試排程 | 單一實例是吞吐瓶頸（個人使用量遠低於上限）；alarm 只自動重試 6 次，需自行重新排程 |
| D1（備案） | SQL 與舊原型相近；已有大量 v9x 實驗；可從外部查詢 | 不能串行化多個 Worker 的並發寫入，仍要另做鎖 |
| Queues | 內建重試 | Free 只保留 24 小時、每日 10,000 operations；仍需另一個儲存做去重與狀態 |
| KV | 簡單 | 最終一致（可能 60 秒以上）、Free 每日只能寫 1,000 次，不能做去重或鎖 |
| 無狀態 Worker | 最簡單 | 已實測重現 3 種重複寫入；故障超過 Telegram 的保留時間就會漏件 |

單一 DO 能解決並發造成的重複（反例 1）。反例 2、3（寫入已提交但結果不明）無法完全消除，處理方式是：
把事件標成 `uncertain`，延遲一段時間後以 Key 與事件標記查證，查到就標 `done`，查不到也不重建，
而是轉 `review` 交給人工；不明的期間不回覆「已存入」。

### 3.2 資料模型

沿用舊原型 SQLite schema v2 的概念（`prototype/node-inbox/src/store.mjs`），實作時以 migration 版本管理。
migration 必須只增不改（新表、索引、可為 NULL 或有預設值的欄位），程式碼遇到較新的 schema 只記警告、照常運作，
這樣才能隨時回退到舊版本（[回退](runbooks/rollback.zh-TW.md)）：

- `updates`：`update_id` 主鍵，收件時間。只做去重，不存原文；保留 30 天（Telegram 最多重送 24 小時內的更新），
  alarm 一天最多清一次。
- 資料保留（2026-11-30 使用者決定，issue #56）：和 `updates` 一起清。狀態 `done` 的回覆在最後一則訊息 30 天後刪除
  （`review`／`blocked`、還沒送完，或整批還有事件沒完成的不動，/retry 之後才能更新原回覆）；事件的 `transcript`、`visual` 在逐字稿區塊寫進 Notion（`reading_written = 1`）
  且訊息超過 30 天後清空，之後以 Notion 頁面上的收合區塊為準。訊息與事件本身不刪。
  清空的事件 `understand_state` 記為 `pruned`；之後這個來源再被分享、`/retry` 或 `/backfill` 時不重新分類（`classify_reason = reading_pruned`），
  保留 Notion 上原本的分類，避免少了逐字稿的分類蓋掉好的結果。
  補讀表 `backfill` 的逐字稿不清，當作重新 `/backfill` 時的快取。
- `messages`：Telegram chat＋message_id、原文、分享時間、種類（網址／媒體／命令／無網址）。
- `sources`：正規化網址的 SHA-256 Key、Notion page ID。正規化只去掉確定不影響開啟的追蹤參數，不認得的參數一律保留
  （`src/core/urls.ts`）：所有網站的 `utm_*`、`fbclid`、`gclid`、Google Discover 的 `shem` 等，加上只在特定網站去掉的參數
  （YouTube 的 `si`、`pp`、`feature`；Facebook 的 `rdid`、`share_url`、`mibextid`）。簽章網址完整保留。
  例外是四個平台的貼文只看代碼（2026-12-03；YouTube 貼文 2026-12-18，#226），同一則貼文才會併進同一頁與同一張卡片：
  - Instagram：`/reel/`、`/reels/`、`/tv/`、`/帳號/reel/` 統一成 `https://www.instagram.com/reel/<代碼>/`（貼文是 `/p/<代碼>/`）。
  - Threads：`threads.net`／`threads.com` 的 `/@帳號/post/<代碼>` 統一成 `https://www.threads.com/@帳號/post/<代碼>`，
    去掉查詢參數（`xmt`、`slof`、`shem`）與網址後面的標題文字。
  - X：`twitter.com`、`mobile.twitter.com` 與 `x.com` 的 `/帳號/status/<ID>`（含 `/photo/1`）統一成 `https://x.com/帳號/status/<ID>`。
  - YouTube 貼文：`/post/<ID>`，以及頻道的 `/community?lb=<ID>`、`/posts?lb=<ID>` 統一成 `https://www.youtube.com/post/<ID>`。
    貼文目前沒有讀得到的管道（平台查證 G1a），讀取時不問 oEmbed，直接標「YouTube 貼文目前讀不到內容，可以在人工補充貼上文字」。

  規則改變之前建立的頁面與卡片，Key 用的是含追蹤參數的網址，不會自動對上新規則的 Key（以前每次分享的參數本來就不同，也對不上）。
  卡片的「來源網址」與來源行也用同一套規則清理（`cardSourceUrl`，#225，2026-12-18 使用者決定）；之前的卡片還是原始網址，
  所以再分享時同時用原始網址與清理後的網址找卡片上的來源行。盤點結果見 [網址參數盤點](research/url-params.md)。

  **同一個來源的不同網址**（2026-12-22 使用者同意）：短網址（同一篇 Threads 貼文每次分享的短網址可能不同）與 YouTube 的
  `youtu.be`、`/watch`、`/shorts` 等寫法，Key 各自不同。Key 不改：收件時還不知道短網址指向哪裡，改了也會對不上以前的頁面與卡片。
  改在整理時處理（`sameSourceCards`）：用 Key 找不到卡片時，再用分類時展開的網址查卡片的「來源網址」
  （YouTube 只看影片 ID，其他看正規化後的網址，`sameSource`），找到就當成同一個來源再分享，不呼叫寫卡片的模型。
  對到的網址記在 `organized.card.urls`，之後單純再分享（不重讀網頁）也找得到；不改卡片的「來源Key」。
  - 展開後停在首頁、登入頁或找不到的頁面，或沒讀成功時不採用（看得出是哪支影片或哪篇貼文的網址除外，`landedUrl`）。
  - 對到兩張以上的卡片時不猜，照 `duplicate_cards` 留給 `/gleaner-organize`。
  - 卡片上已經把同一個來源列成幾行時，分享紀錄記在網址相同的那一行，都不同時記在第一行。
  - 限制：每種寫法第一次分享仍會分類一次；同一篇的兩種網址幾乎同時分享時，可能來不及看到對方而各建一張。
    `landedUrl` 只認得常見的首頁、登入頁與 404；兩個不相干的短網址都停在其他固定頁面時會被當成同一個來源，回覆會寫併入哪張卡片，可以復原。
- `events`：每則訊息中每個網址一筆；狀態 `pending → uncertain → done`，或 `review`／`blocked`；
  嘗試次數、下次執行時間、原因代碼。
- `replies`：每一批一筆 Bot 回覆（`/status`、`/help` 各自一筆）；要顯示的文字、已送出的文字、已確認的 Telegram message_id；
  批次開始與最後一則的時間；
  狀態 `pending → sending → sent`（之後還可能編輯）`→ done`，或 `review`（首次發送結果不明）／`blocked`。
  schema v18（2026-12-08）：`recovered`，1 表示已經自動補發或 `/retry` 重送過，再不明就留給人工檢查。
- schema v4（2026-11-25）：`messages.batch_id`（該批第一則訊息的 ID）、`replies.started_at`／`last_at`，
  以及 `events(message_id)`、`events(source_key, seq)`、`messages(batch_id)` 索引，避免每次 alarm 的查詢隨歷史資料線性變慢。
  升級前的回覆 `last_at` 為 0，不會被新訊息併入。
- schema v6（媒體保存）：`events` 加上附件欄位（種類、`file_id`、`file_unique_id`、檔名、MIME、大小、
  附件狀態：NULL 沒有附件；`pending → uploaded`，或沒存的 `too_large`／`too_large_telegram`／`unavailable`／`rejected`；
  Notion 上傳 ID 與上傳時間）；
  `sources.media`（1 = 媒體分享）；`messages.attachment`（沒存檔的附件種類，例如語音）；
  `albums`：`media_group_id` → 來源 Key。媒體分享的 `sources.canonical` 是 `telegram:<Key>`（欄位必須唯一），
  `events.original_url` 是空字串。
- schema v7（讀取附件內容）：`events.attachment_seconds`（Telegram 給的影片長度）、`understand_state`
  （NULL 還沒讀；`done`／`too_long`／`unavailable`／`failed`）、`transcript`、`transcript_seconds`、`visual`、`visual_images`、
  `reading_written`（1 = 已寫進 Notion 頁面）。
- schema v8（補讀）：`backfill` 表，每頁一列：Notion page ID、狀態（`pending`／`done`（`requeued` 代表交給一般分類）／
  `skipped` 附原因／`blocked`）、嘗試次數、下次執行時間，以及網址影片的讀取結果（同 `events` 的欄位）；
  `sources.classify_force`（1 = 補讀排入，人工分類過的也重新判斷）；列出頁面的進度（是否還在列、cursor、失敗次數）記在 `meta`。
- schema v9：索引 `sources(notion_page_id)`。補讀進度依 Notion 頁面找來源；沒有索引時每次 alarm 讀「頁數 × 來源數」列
  （300 × 300 約 27 萬列），2026-11-30 正式環境補讀時用完 Workers 免費方案 SQLite Durable Object 每天 500 萬列的讀取上限
  （https://developers.cloudflare.com/durable-objects/platform/pricing/ ，2026-11-30 查證；00:00 UTC 重置），
  收件與回覆全部失敗。`test/backfill.test.ts` 的「Durable Object 讀取列數」量測一次 alarm 的讀取列數。
- schema v10：`usage` 表（見 3.3「用量與熔斷」）。
- schema v11：索引 `replies(chat_id, last_at)`（收件時找同一批）與 `events(attachment_state)`（`/status`）。
  找同一批的查詢不寫 `last_at > 0`：SQLite 會拿它當索引範圍，變成掃過所有回覆（issue #38）。
- VaultDO 的資料表用 `CREATE INDEX IF NOT EXISTS` 補上 `vault_images(page_id)`、`vault_images(state)`、`vault_cards(state, next_at)`；
  已存大小最多每 10 分鐘加總一次、中間的寫入直接累加；新卡片決定路徑時只查同一個檔名開頭的路徑（issue #37）。
- schema v32（2026-12-23）：索引 `sources_video`（排隊看影片的來源）、`organized_notice`（要送的通知）、`organized_card`（依卡片找整理紀錄）。
  每次醒來與例行檢查不再讀全部來源或整理紀錄。
- schema v21（#133 第 2 步，2026-12-10 使用者決定）：`taxonomy_versions` 表，每改一次分類樹存一份完整的 JSON（`data`）、
  誰改的（`source`）與時間（`at`）；最新一筆就是目前使用的分類樹，沒有任何一筆時用程式裡的預設值（`src/core/taxonomy.ts`）。
  自動分類、自動整理、稽核與卡片檢查都從 `src/inbox/taxonomy.ts` 讀；模型的結構化輸出 schema 也每次依分類樹產生。
  回退到沒有分類樹的版本時，程式改回寫死的清單：分類樹改過的分類與標籤，在回退期間會被分類與稽核當成不認得。
- schema v22（#133 第 2c 步，2026-12-10 使用者同意）：`taxonomy_jobs`（每次改名、合併、刪除一列：修改內容、每頁怎麼改、怎麼復原、
  階段、找頁面的 cursor、輪數、通知與復原的狀態）與 `taxonomy_job_pages`（要改的頁面與改之前、之後的值、結果、復原的結果）。
  回退到沒有這兩個表的版本時，正在跑的改名、合併、刪除會停下來（舊選項還在，Notion 上一部分頁面已經是新名稱）。
- schema v23（#133 第 2d 步，2026-12-10 使用者同意）：`taxonomy_options`（上次檢查時收件匣「分類」、卡片資料庫「分類」「標籤」
  每個選項的 ID 與名稱）與 `taxonomy_jobs.scope`（跟上 Notion 改名的工作只改哪一個資料庫）。回退到沒有它們的版本時不再跟上
  Notion 畫面裡的改名；再升級時用記住的 ID 補上這段期間的改名。
- schema v25（#133 第 4 步，2026-12-11 使用者同意）：`mcp_logins`（遠端 MCP 的登入：登入頁查狀態用的隨機字串、代碼、程式名稱、
  存取權送到哪裡、狀態與 Telegram 訊息）與 `agent_proposals`（本機 Agent 提出的分類樹修改、理由、狀態、結果與通知）。
  回退到沒有它們的版本時遠端 MCP 不能用（`/mcp` 等路徑不存在），等同意的提案留著，再升級時照常處理。
- **回滾與 schema**：2026-11-30 夜間重構之前的程式（含目前回退點 7266e3f4 之前的版本）看到比自己新的 schema 版本會停止（`unsupported_schema_version`），
  整個收件匣會無法使用，所以不能回到比資料庫 schema 舊的那些版本。之後的版本遇到較新的 schema 只記警告、照常運作（migration 必須只增不改），
  可以用 [回退](runbooks/rollback.zh-TW.md) 回到上一版。

### 3.3 限額與預算

Workers Free 的關鍵限制：每次呼叫 10 ms CPU、50 個 subrequest；DO 每日寫入 10 萬列；Notion 約每秒 3 次。
因此每次 alarm 只處理有上限的一批事件，Notion 遇到 429 依 `Retry-After` 重新排程整個佇列。
個人使用量（每日數十則）遠低於這些上限，但上限要寫進程式並有測試，不靠「應該用不完」。

**用量與熔斷（2026-11-30）**：起因是補讀時用完 Durable Object 每天 500 萬列的讀取上限，收件與回覆整晚失敗（schema v9）。
- 計量（`src/usage-meter.ts`）：兩個 Durable Object 都包住 SQL，累加每次查詢的 `rowsRead`／`rowsWritten`；`setAlarm` 另外記次數（`do_alarms_set`），不算寫入；
  每次 alarm 與 RPC 算 1 次 Durable Object 請求，執行時間以 0.128 GB × 有工作在跑的時間計算（同時跑的不重複算）；每則 Telegram 更新、按鈕與每次 Cron 算 1 次 Worker 請求，其他請求由 `src/worker-requests.ts` 累計後交給 InboxDO（沒通過驗證的累計 20 次才交，不讓外人消耗額度）；
  Workers AI 的 Neurons 依 Whisper 音訊長度與模型回應的 token 數估算；抽畫面與抽音訊各算 1 次 Media Transformations；Workers Logs 以每行 log 與每次請求各約 1.5 KB 估資料量（`LOG_EVENT_MB`）。
  累積在記憶體，每個對外進入點結束時寫進 `usage` 表（每個週期、每個項目一列；舊週期保留 400 天，見下方「用量歷史」），寫入本身的列數也算進去。
  進入點列在 `INBOX_ENTRIES`、`VAULT_ENTRIES`，由 `meterEntries` 統一包上計量（2026-12-23；之前靠每個方法自己寫，找到多個漏記的 RPC；12/19～12/22 的讀取量比官方少約 5～20%，部署後再確認差距是否消失）。
  新增 RPC 沒列進去時 `test/usage-accuracy.test.ts` 會失敗。沒寫下的讀取到 2,000 列（寫入 200 列）就先寫一次，執行到一半被平台中止時少丟一些。
  通道（LaneDO）沒有用量表，由 `InboxDO.runJob` 代記。
- 準確度（2026-12-23）：資料庫讀寫列數取自 SQLite 回報的每次查詢列數，測試要求寫下的和回報的相差不超過千分之一；這不等於和 Cloudflare 官方數字一致
  （執行到一半被中止時，每次最多丟約 2,000 列；`setAlarm` 照官方用量不算寫入，如果 Cloudflare 照定價頁每次算 1 列，寫入會少算約 7%）。其他項目是估算：
  執行時間用自己量的經過時間（每天約比官方少 4.5～4.7 GB-s，推測是每次醒來的初始化沒計到，見[查證文件](research/platform-capabilities.md) B2），Neurons 在模型沒有回報時依長度估（語音照秒數；卡片向量與失敗的 Gemma 4 呼叫依字元估 token），Log 依行數估，Worker 請求在實例被回收前沒交出去的會少算，也不含同一個帳號的其他 Worker。
  額度由整個 Cloudflare 帳戶共用，同一帳戶其他 Worker 的用量要設定官方用量的權杖才看得到（見下面「官方用量」）。
- 減少讀取（2026-12-23，12/22 單日讀到 95.9% 後）：更新一則回覆時從那一批的訊息找事件（`EVENT_DONE`），不走 `events_ready` 索引把全部已寫入的分享讀一遍；
  匯出每一步的比對文字、小節與小節向量檢查，只在卡片重新匯出後、部署新版本後與每天第一次才讀全部卡片（`VaultDO.formsDue`）；
  Notion 選項和上次一樣時不重寫 `taxonomy_options`（原本每 15 分鐘寫約 200 列）。
- **讀取量最多和資料量成正比（O(N)，2026-12-23 使用者要求）**：不能是平方或三次方。`test/read-growth.test.ts` 量整個流程（一次傳很多則、
  各自排隊、舊分享變多、全部卡片重做、看完稽核建議），總量成長明顯超過正比、或任何一個查詢接近平方就失敗，並列出是哪些查詢。做法：
  - 排隊順序（`src/inbox/queue-order.ts`）一輪只讀一次，所有回覆共用。之前每個來源各自重算整個隊伍，接近三次方。
  - 超過 10 則在排隊時，`Replies.refreshReplies` 只重算狀態剛變的（寫入、開始、做完、復原）與還沒有文字的回覆；每有一個來源往前一步，
    再多輪 5 則分享，所以重算的量和進度成正比，和醒來幾次無關。很大的一批存夠則數才輪到。通道都空著時每 3 秒醒來接著輪；
    一輪下來什麼都沒變就停，不會空轉。進度只在記憶體，重新啟動後全部重算一次。
  - 派工的順序（`Lanes.take`）讀一次，派出約四分之一後才重讀，派之前依主鍵確認還要做。
  - 卡片的向量、聯想詞與比對文字整批重做時，記住還沒做的卡片或做到哪裡，不必每一批重讀全部；稽核候選的順序只讀一次。
  - 本機實測（800 則舊分享、同樣的假服務、照真實時間順序觸發 alarm；InboxDO 的列數）：

    | 情況 | 讀取：修正前 | 讀取：修正後 | 寫入：修正前 | 寫入：修正後 |
    |---|---:|---:|---:|---:|
    | 傳 1 則 | 9,125 | 1,003 | 156 | 151 |
    | 一次傳 10 則 | 61,082 | 15,874 | 1,176 | 1,140 |
    | 一次傳 20 則 | 271,181 | 38,878 | 2,581 | 2,131 |
    | 一次傳 40 則 | 1,610,197 | 85,056 | 5,763 | 3,962 |
    | 一次傳 50 則 | 2,981,281 | 108,500 | 7,351 | 4,892 |
    | 各自一個回覆、一起排隊 40 則 | 2,307,667 | 96,427 | 13,313 | 8,616 |
    | 醒來一次 | 801 | 2 | | |
  - 正式環境（2026-12-23 部署後，Cloudflare 官方數字）：沒有分享時，InboxDO 每 15 分鐘從 717 列降到 112 列；20:00～20:45 存入 7 則，
    InboxDO 共讀 53,833 列，平均每則約 7,700 列（部署前量到的單則是 21,267 列），比本機的假服務多。還沒有一次傳很多則的正式數字。
  - 各自排隊的每則成本在 40、80、160 則時約 2,400、2,900、3,200 列：比正比多一些，逐漸持平。
  - 沒有改的：每天第一次的完整檢查、`/status`、`/find` 與找相似卡片仍會讀全部卡片（正比）；標籤與分類的稽核排名是卡片數乘上組數，組數有上限。
- 讀取列數另外依查詢分項（2026-12-08 使用者同意，為了找出每處理一則就讀 1 萬多列的來源）：項目名稱是 `sql_read:` 加上
  正規化的查詢文字（空白合一、最多 120 字元，`sqlFingerprint`）；每種查詢在記憶體累積滿 2,000 列才記一次（`SQL_READ_FLUSH`），
  寫入量不隨查詢次數增加，沒滿的部分在 Durable Object 被回收時遺失，所以數字偏少。`/usage 某天`、`/usage 某月` 列出讀取最多的 5 種查詢。
- 上限與週期（`src/core/usage.ts`，查證文件 B1、B2、B6、B9）：資料庫讀取 500 萬列／日、寫入 10 萬列／日、Durable Object 請求 10 萬次／日、
  執行時間 13,000 GB-s／日、Worker 請求 10 萬次／日、Workers Logs 0.5 GB／日（2026-12-01 起；用 500 MB 估）、Workers AI 10,000 Neurons／日、抽畫面 5,000 次／月。
  Log 用完只是暫停記錄、不收費也不影響功能，所以這一項只在 80% 提醒、不熔斷（`warnOnly`）。
  每日在 UTC 00:00（台灣 08:00）重置。R2 沿用 VaultDO 自訂的上限（寫入 10 萬次／月、儲存 8 GB），讀取次數 Gleaner 看不到。
- InboxDO 每次 alarm 開始時合計兩個 Durable Object 的用量（VaultDO 的部分最多每 10 分鐘問一次），各項目到 80% 用 Telegram 提醒一次、
  到 95% 進入緊急模式並通知一次，週期重置後通知恢復（meta `usage_note:<項目>` 記週期與已通知的等級）。
- 緊急模式只保留收件、寫 Notion 與 Bot 回覆。資料庫與請求類（core）：暫停補讀、自動分類（含讀附件）、進度條更新，並請 VaultDO 暫停匯出到重置時間；
  Workers AI（ai）：暫停補讀與自動分類；抽畫面（media）：只停抽畫面。抽畫面熔斷時，需要抽畫面才讀得到的內容
  （Whisper 讀不了音訊、要抽 m4a 的影片，例如部分 IG Reels；GIF；沒有旁白的影片）不記成讀取失敗，那個來源的分類延到下個月 1 日
  額度重置後再讀再分類，也不算一次嘗試；收件回覆說明「重置後再整理成卡片」（#58，2026-12-02 使用者決定：等重置，不先做缺內容的卡片）。熔斷中分類與補讀不排 alarm，改在重置時間醒來重新判斷。
- **手動暫停（2026-12-24 使用者決定，`/pause`、`/resume` 與管理畫面「用量」分頁的按鈕）**：自動熔斷看的是 Gleaner 自己算的用量，
  算少了就不會啟動（12/19～12/22 讀取少算約 5～20%，官方到 95.9% 時自動熔斷可能還沒到門檻），所以另外給使用者一個開關當保險。
  暫停的工作和資料庫類熔斷完全相同，收件、寫 Notion 與 Bot 回覆照常；已經交給通道的那幾筆會先做完。
  `governor` 把到期時間（下次每日重置）記在 meta `manual_pause_until`，重新部署後仍有效，過了重置時間自動失效。`updateBreaks` 送給 VaultDO 的暫停時間
  取自動與手動較晚的一個，下一次 alarm 才不會把手動暫停解開。`/resume` 只解除手動暫停：自動熔斷還在時照實說明（meta `usage_auto_break`）。
  額度用完後資料庫不能寫，這時按暫停沒有作用（指令照下一點回覆說明），所以要在用完之前按。
- **官方用量（#332，2026-12-24 使用者決定：自己算的或官方的任一邊到 95% 就暫停）**：選用，要設定 `GLEANER_USAGE_TOKEN`
  （只有 Account Analytics 的 Read 權限）與 `GLEANER_USAGE_ACCOUNT_ID`；沒設定時完全不做。
  - Worker 每 15 分鐘的排程（`src/official-usage.ts`）查當天（UTC）整個帳號的累計，交給 `InboxDO.recordOfficialUsage`。日期在查詢前決定，
    換日後才到的數字不收。Workers AI 的查詢很慢，分開查、分開交，它失敗時不影響資料庫類。
  - InboxDO 記在 meta `official_usage`，同一天每個項目只增不減，所以之後讀不到或數字變小，暫停仍維持到每日重置。
    `usageRows` 拿自己的和官方的比，等級高的算數：官方較高時那一列換成官方數字，`/status`、`/usage` 與通知都寫明來源；平常只顯示自己的。
    管理畫面的每日額度把兩邊並排在同一條（上半估算、下半官方），「官方更新」是各項目最後讀到的時間裡最舊的一個（meta 的 `at`）；
    官方查不到的項目（Log 資料量）只畫估算，沒設定權杖時維持原本的一條。
    到了更高的門檻才排 alarm，平常不多叫醒。VaultDO 在交換用量時收到官方數字，自己判斷匯出與 Workers AI。
  - 通知由 InboxDO 送（同一個 `usage_note`），兩邊先後到門檻只通知一次，隔天也會通知恢復。InboxDO 沒回應時（例如額度用完）由 Worker 直接送
    Telegram。通知到哪一級記在 KV `usage_notice:<日期>:<core 或 ai>`，分成 `sent`（Worker 送過的，會交給 InboxDO）與 `inbox`（InboxDO 會處理的，
    只給 Worker 自己看；InboxDO 被 Telegram 拒絕時要能重送，所以不交回去），換誰送都只送一次。沒有 KV（基本版）或 KV 寫不進去時不直接送。alarm 跑到一半才收到更高門檻時，結束後馬上再醒來套用；帶給 VaultDO 失敗時 10 分鐘後再帶。
  - 官方數字最慢晚約 15 分鐘，加上檢查間隔，最慢約 30 分鐘才暫停。讀不到時只看自己的；權杖被拒（401／403）通知一次。
  - 每日核對（`src/inbox/usage-check.ts`）：UTC 00:30 之後比前一天 Gleaner 自己的 Worker 與 Durable Object（Workers AI 沒有分 Worker，用整個帳號的），
    失敗時當天之後的排程會補做。差超過標準才通知：讀寫 0.1%、執行時間 2%、其他 5%，差距小於每日額度 0.1% 不算；當天部署過會註明。
    官方數字存進 `usage` 表（項目名稱加 `official:`），不算進自己的合計。
- **額度用完時的回覆（2026-12-01 使用者決定，`src/quota-fallback.ts`）**：Gleaner 的熔斷在 95% 就停掉非必要工作，但額度仍可能用完
  （例如 2026-11-30 那次）。Durable Object 的免費額度用完時，InboxDO 的查詢都會丟錯
  （正式環境的訊息是「Exceeded allowed rows read in Durable Objects free tier.」），webhook 改由 Worker 直接回覆 Telegram：
  指令說明暫時無法執行與恢復時間、回 200（不保留，恢復後請使用者再傳；`/help` 與編輯提醒照常回固定文字；
  涵蓋 `COMMAND_KINDS` 的每一個指令，新增指令不必另外登記，#135）；
  分享先加密暫存到 R2（`src/overflow.ts`，見下一點）、回覆「已收到並暫存…恢復後會自動存入」、回 200。
  2026-12-01 正式環境實測：回 500 時 Telegram 會一直重送同一則、後面的訊息全部卡住（指令也收不到），所以不能靠 Telegram 重送。
  暫存不了（沒有 R2 或 vault 金鑰、或寫入失敗）時才回 500 讓 Telegram 重送（Telegram 保留未送達的更新 24 小時），
  這時只在訊息送出後 3 分鐘內通知（之後的重送都超過時限，不需要資料庫），並記下同一個 Worker 實例通知過的更新。
  指令回 200、不會重送，所以一律回覆。
- **額度用完時的分享暫存（2026-12-01 使用者選擇 R2，`src/overflow.ts`）**：暫存在現有的 `gleaner-vault` bucket 的
  `_gleaner-overflow/` 資料夾（Remotely Save 的遠端資料夾設成 `GLEANER_VAULT_BASE`，所以不會同步這裡；vault 資料夾也不准設成這個名字），內容是 Telegram 解析後的分享
  （含原文與網址），用 vault 金鑰加密（部署設定的 `GLEANER_VAULT_KEY`，或管理畫面設定、存在 VaultDO 的金鑰；後者在 Durable Objects
  額度用完時拿不到，就不暫存、照舊回 500 讓 Telegram 重送）；key 是補零的 update_id，補存時照原本的順序。每 15 分鐘的排程
  （`index.ts` 的 `scheduled`）請 VaultDO 補存（`drainOverflow`），一批最多 100 筆，做完還有就立刻接下一批（最多 5 批），不等下一次排程；
  另有一個只做補存的排程（`DRAIN_CRON`，UTC 00:05、00:10）：額度在 UTC 00:00 重設，但 2026-12-23 正式環境 00:00:52 的排程仍然失敗。
  補存交給 `InboxDO.ingest`（用原本的 update_id，重複的只記一次），
  成功才刪暫存；額度還沒恢復或存入後才出錯就停下，下次再試；其他錯誤記下次數、繼續下一筆，失敗 5 次或讀不出來的
  移到 `_gleaner-overflow-failed/`（保留給人工檢查，記 ERROR log），不擋後面的暫存。
  每一則都看得到結果（2026-12-23 使用者要求）：webhook 把「已收到並暫存」那則回覆的編號記在暫存的 metadata（`notice`），補存時一起交給
  InboxDO；有編號的分享自己一批（`Intake.ownBatch`），照一般流程把同一則回覆改成「已存入」與整理結果，「已存入」仍然只在 Notion 確認後才寫。
  沒有編號的（回覆沒送成、舊版本暫存的）照舊併成一則批次回覆。修改訊息不會跳通知，所以開始補存時另外發一則；
  放棄的那一則改成「沒有存入，請再傳一次」。`/status` 列出暫存中與最近 7 天沒有存入的則數（`overflowCounts`，每次 2 次 R2 列出）。
  在 VaultDO 做是因為 CPU：2026-12-23 正式環境補 10 筆用了 41 ms、2 筆 17 ms、沒有暫存時約 3～15 ms，每筆約 3 ms；
  排程的 Worker 每次只有 10 ms，Durable Object 每次有 30 秒。之前在 Worker 做、一次 10 筆，第 11 筆起要多等 15 分鐘。
  沒開卡片匯出或匯出暫停時照樣補存。
  不是擁有者的訊息（陌生人、群組）在額度用完時直接回 200（本來就不保存內容）。
  補存後照一般流程寫 Notion，並以回覆原訊息的方式通知「已存入」。R2 用量：每則暫存 2 次寫入（第二次記回覆編號），每次排程 1 次列出
  （每月約 2,900 次），補存時讀取與刪除；這些不算進 VaultDO 的 R2 自訂上限（額度用完時 VaultDO 也不能用），
  和免費額度每月 100 萬次寫入相比可以忽略。
  （Cache API 在 `workers.dev` 上不一定有作用，所以不用。）已經存進資料庫之後才出錯時（排 alarm 或記用量時），
  InboxDO 在錯誤加上 `ingest_committed`，webhook 不回「請再傳一次」、照舊回 500，恢復後重送只補排工作。其他錯誤照舊回 500、不回覆。
  Worker 每天 10 萬次請求的上限用完時 Cloudflare 直接回錯誤 1027，程式不會執行，無法回覆。
- **時區（2026-12-01 使用者決定，`src/core/time.ts`）**：使用者看得到的時間（重置時間、媒體頁面的名稱、額度用完的回覆）
  依部署設定 `GLEANER_TIMEZONE`（IANA 名稱，預設 `Asia/Taipei`，不合法時用預設）顯示，重置時間寫成「12/01 08:00（UTC+8）」。
  Telegram 不提供使用者的時區、Cloudflare 看到的是 Telegram 伺服器的位置，所以不自動偵測；設定放在部署設定而不是資料庫，
  資料庫不能用時也讀得到。Notion 的日期欄位存 UTC，由 Notion 依使用者自己的設定顯示。
- `/usage` 逐項列出用量，以及 R2 與 Claude 分類費用的 Gleaner 自訂上限；`/status` 最後只有一行摘要（最高的一項，或緊急模式暫停了什麼）。R2 的數字也從 `/status` 搬到 `/usage`。
- **用量歷史（2026-12-02 使用者要求）**：`/usage` 列出的項目都留下每天的紀錄，沿用 `usage` 表（不新增 schema），保留 400 天（約 13 個月；
  以月為單位刪，`HISTORY_RETENTION_DAYS`）。熔斷項目本來就每天一列；另外加只給歷史用的項目（`core/usage.ts` 的 `HISTORY_KEYS`，不參與熔斷）：
  InboxDO 記 Claude 花費（分類、整理分開）與提示快取（每種用途的呼叫、命中次數、讀取與寫入的 tokens、省下的金額）；
  VaultDO 記每天寫進 R2 的次數，以及已存大小的快照（`UsageMeter.set`：寫最後的值、不累加）。
  快取數字是 Claude 每次回應的 `cache_read_input_tokens`／`cache_creation_input_tokens`（精確值）；省下的金額照官方單價算：
  命中省「輸入 − 命中」，1 小時快取寫入多付 1 倍輸入，所以可能是負的（多花）。拒答、截斷等已計費的失敗呼叫也記（`chargedCaches`）。
  meta 的本月合計（`spend_usd`、`cache_*`）照舊，回退到舊版也讀得懂。寫入量：只有呼叫 Claude 的那一輪多寫幾列，遠低於每天 10 萬列。
  `/usage` 第一頁是摘要（#116，2026-12-03 使用者決定）：一行整體狀態（正常、注意、緊急模式暫停了什麼與何時恢復）；
  永遠列出用量最高的 3 項（Cloudflare 各項與 R2 的自訂上限，加 10 格文字進度條「████░░░░░░ 41%」），其餘寫「其餘 N 項最高 X%」；
  一行本月 Claude（「本月 Claude █░░░░░░░░░ 12%（$12.3／$100，12/20 換月）」）。進度條 2026-12-03 改版（#148）：
  之前只列 50% 以上，平常看不到；字元統一成 `/backfill`、`/export` 與批次回覆用的「█░」。
  明細在回覆下方的按鈕：「Cloudflare 明細」（每日、每月的每一項與 R2，行首一條進度條，數字用「萬」縮短）、
  「Claude 明細」（總預算進度條、費用與提示快取）、「歷史」與最近 3 個月；打字是 `/usage cloudflare`、`/usage claude`。
  有開匯出、但這次沒取到 VaultDO 的用量時，摘要寫「這次沒取到匯出服務的用量，R2 沒有列入」，Cloudflare 明細寫
  「R2：暫時取不到匯出服務的用量」，和「R2：沒有開啟匯出」分開（#148）。
  `/usage history`（別名「歷史」）列最近 7 天與最近 12 個月的摘要；`/usage 2026-11`（某個月：合計與最高單日）、`/usage 2026-11-30`（某一天）看明細。
  日期是 UTC，和免費額度同時換日。InboxDO 用 RPC `usageHistory` 取 VaultDO 的部分再相加；取不到時只用自己的，回覆註明可能偏少。
  2026-12-02 之前只有 62 天內的熔斷項目，Claude 花費與快取的每日紀錄從部署後開始。回退到更早的版本時，舊程式仍會刪掉 62 天以前的列。
- 熔斷判斷是 `core/usage.ts` 的純函式 `breakState`，InboxDO 與 VaultDO 共用；兩邊用 RPC `exchangeUsage` 交換用量（issue #51）。
- 給擁有者的通知只有一條路：InboxDO 的 `notifyOwner`（`src/inbox/alerts.ts`；失敗通知 `alert` 與用量通知 `usageNotices` 共用）。先記下再送，結果不明不補發；
  被明確拒絕（4xx）才還原、之後重送：429 依 Retry-After 暫停 Telegram，其他拒絕等滿 `ALERT_INTERVAL_SECONDS` 再送（重送規則都在 `notifyOwner`，2026-12-02）。
  R2 暫停的原因與恢復方式只有一份（`core/usage.ts` 的 `R2_PAUSE`），通知與 `/status`、`/export` 共用。VaultDO 到 R2 自訂上限時不直接發 Telegram，
  改呼叫 InboxDO 的 `reportVaultPause`（「月份:原因」），由下一次 alarm 通知一次（meta `usage_note:r2`，issue #51）。
- **部署通知（#124，2026-12-03）**：`scripts/deploy.ts` 部署或回退成功後呼叫 `POST /deployed`（標頭 `X-Gleaner-Deploy-Secret`，
  值是 Telegram webhook 的 secret，由腳本從憑證檔讀），Worker 立刻把 Version metadata 的版本 ID 與建立時間交給 InboxDO 的 RPC
  `announceVersion`（平台查證 D8）。腳本帶上剛部署的版本 ID（標頭 `X-Gleaner-Expected-Version`，部署取自 wrangler 輸出的
  「Current Version ID」，回退用 `-Version`）；回應的是還沒換掉的舊版本時，沒有 `/deployed` 的舊版本回 404、有的回 409
  （不比對），腳本每 5 秒再試，最多 12 次（約 1 分鐘）。回應附 announce 的結果（sent、same、paused、unconfigured、rejected），
  腳本照實顯示（#137）。每 15 分鐘的排程也做同樣的比對當作備援，但只補送新版本：排程可能碰到還沒換掉的舊執行個體，
  看到較舊的版本不一定是回退，所以回退與換回只由部署腳本判斷（#137）。比對是冪等的，兩邊都呼叫也只通知一次。
  CHANGELOG 段落有「### 重點」時通知只列重點，其他寫數量並附 GitHub Release（開發版附 develop 的 CHANGELOG），#80。
  列出比這次版本舊、之前沒通知過的段落時（跳過幾版升級，或 1.3.0 那樣上一版的通知漏了），版本後面加註「（之前沒通知過）」，
  只剩這種段落時也標版本（#239）。
  `src/inbox/releases.ts` 和看過的版本（meta `deploy_versions`，最近 30 個）比較：新版本送出打包時 `CHANGELOG.md`
  「未發布」的新功能與修正；變更說明和上一次通知的新版本相同（只改設定的重新部署，meta `deploy_notes`）時改寫「只更新設定」；
  回到比最新版本舊的版本送「已回退」；回退後再換回最新版本送「已換回」，後兩種不列變更。超過 4000 字時截斷，
  最後一行寫「還有 N 項，完整內容見 CHANGELOG.md」（Telegram 一則最多 4096 字，#137）。
- **新版本提醒（#54，2026-12-07）**：每 15 分鐘的排程呼叫 InboxDO 的 `checkUpdate`，一天最多查一次 GitHub 的
  `releases/latest`（平台查證 H）。比打包的 `CHANGELOG.md` 裡最新的正式版本新，就靜音提醒一次（meta `update_notified`），
  附上 Release 與升級說明的連結。只送固定網址與 Gleaner 的 User-Agent，不帶使用者資料；查不到（限流、網路）一小時後再試、
  不通知。送出與失敗規則同部署通知。`GLEANER_UPDATE_CHECK=0`（設定檔 `updateCheck: false`）關掉。
  一律靜音送出（`disable_notification`，平台查證 A6），走 `notifyOwner` 的同一套重送規則（被拒絕的重送時間記在 `deploy_notice_retry_at`）。
  通常部署後幾秒內收到；腳本沒打成功時新版本最晚 15 分鐘，回退則沒有通知（腳本會顯示警告）。
  `CHANGELOG.md` 由 `wrangler.jsonc` 的 `rules` 當成文字模組打包（`src/release-notes.ts`）。
- 進度條（`/backfill`、`/export`）只在到了編輯時間（每 20 秒）才重算，不是每次 alarm 都算。
  補讀進度 30 分鐘沒動就收尾回覆（補讀在背景照常繼續）；分類熔斷時不為補讀進度醒來（issue #40）。
- VaultDO 每一步也自己判斷：這邊的用量加上 InboxDO 最近一次回報的用量（每 10 分鐘），資料庫類到 95% 就停到重置時間，
  不必等 InboxDO 的 alarm（issue #39）。用量在每次收件後也立刻寫入；通知先記下再送，結果不明不補發（issue #44、#45）。

**alarm 的順序與保護（2026-11-30，egm 審查 issue #41～#43）**：寫入確認後的回覆在分類之前就送出（分類可能等模型幾十秒）；
Workers AI 與 Media Transformations 的呼叫有逾時（轉逐字稿 2 分鐘、看圖與抽畫面 1 分鐘、分類 1 分鐘），逾時當暫時性錯誤重試；
分類與補讀遇到未知錯誤時照退避重試，用完 `CLASSIFY_MAX_ATTEMPTS` 次才轉 `blocked`（`/retry` 可重新排入）；原因記 `<步驟>:internal`（程式錯誤：TypeError、ReferenceError、RangeError，另記 ERROR log）或 `<步驟>:transient`（其他未知錯誤，#50），alarm 結束前一定記用量並排下一次。
只剩需要人工檢查的批次回覆會收尾（`done`），`/retry` 時重新打開；送出途中同一批又併入訊息時不收尾，之後再編輯（issue #46、#47）。

**程式結構（2026-11-30，issue #53）**：`src/inbox-do.ts` 的 `InboxDO` 只接上依賴（Notion、Telegram、模型、VaultDO 等欄位）、
提供 RPC（`ingest`、`writeNow`（收到分享立刻寫入，#86）、`pressButton`（按鈕）、`runJob`（通道回呼，ADR 0006）、`reportVaultPause`、
`reportExportProgress`（VaultDO 回報匯出進度）、`announceVersion`、`ping`、`devSnapshot`）並排 `alarm` 的順序；實際工作在 `src/inbox/` 的模組，
每個模組透過 `InboxHost`（`host.ts`）在呼叫時才讀這些欄位，測試可以換掉欄位或給假的 host：
`store`（meta 與共用 SQL）、`ingest`（收件交易、批次、`/retry`、資料保留 `pruneOldData`）、`writer`（寫 Notion、附件、`/status` 的 Notion 檢查）、
`reading`（讀附件與網址影片）、`classify`（自動分類；失敗原因的判斷是 `core/failure.ts` 的純函式）、`backfill`（補讀）、
`replies`（回覆、`/status`、`/usage`、`/export` 與進度條）、`governor`（用量、熔斷、分類預算）、`alerts`（失敗與用量通知）、`releases`（部署通知）、
`organize`（自動整理成卡片，ADR 0005）、`lanes`（同時分類與整理的通道，ADR 0006）、`domains`（網域黑名單與 `/block`，#115）、
`schedule`（合併各模組 `wakeAt` 的候選時間排下一次 alarm）。查詢函式不寫入：`monthSpend` 與 `alertLines` 只讀，
換月歸零由 `rolloverMonth`（alarm 開始時、加上花費前、寫入費用提醒前）做，「忘掉已解決的問題」由 `alert` 與 alarm 結尾的
`forgetResolvedAlerts` 寫入（alarm 中途出錯、沒跑到 `alert` 時也要做）。
模組只往下呼叫、不形成循環：`schedule` 在最上層（讀各模組的 `wakeAt`）；`alerts`、`replies` → `governor`、`writer`、`backfill`；
`releases` → `alerts`；`ingest` → `backfill`；`backfill` → `classify`、`reading`；全部 → `store`（最底層）。需要排 alarm 的 RPC（例如 `reportVaultPause`）放在 `InboxDO`。
2026-12-02 收尾（#53）：熔斷狀態只在 `governor` 裡，其他模組用 `governor.paused(組別)` 讀；模組的建構子只記下 host、不讀欄位（有測試保護）。
InboxDO 呼叫 VaultDO 一律經過 `src/vault-client.ts`（每個 RPC 最多等 20 秒，逾時丟 `vault_timeout`）。
讀網址內容的程式依平台放在 `src/platforms/`（`text`、`html`、`threads`、`instagram`、`facebook`、`bluesky`、`youtube`、`x`、`video`、`oembed`），
`src/metadata.ts` 只留 `fetchMeta`（依網址選平台、跟跳轉）並照舊匯出各平台的函式；InboxDO 判斷網址會不會帶影片只用 `mayHaveLinkVideo`。

### 3.4 Notion 資料契約

沿用既有收件匣欄位：`Name`（title）、`Key`、`OriginalURL`、`URL`、`ReceivedAt`、`Status`
（見 `prototype/node-inbox/docs/notion-schema.json`）。收件時 Bot 只寫這些欄位，`Status` 寫「待整理」。
`Status` 只有三個選項（#114，2026-12-03 使用者決定，把舊欄位「人工審查」併進來）：「待整理」（灰色，Agent 或自動整理會處理）、
「待人工補充」（紅色，自動整理遇到內容太少時標，或 X 長文／文章只讀到開頭、貼文看起來沒講完時標，需要使用者在「人工補充」寫內容或貼上原文）、「不自動整理」（棕色，使用者按了「復原」或自己標的）。
舊欄位「人工審查」的「已收錄」「重複」「待複核」沒有頁面在用，一起拿掉。Worker 只讀寫 `Status`，不再讀「人工審查」
（過渡期曾兩欄都讀，值搬到 `Status` 後移除）；Notion 上的舊欄位隱藏觀察後，2026-12-07 經使用者同意從正式與測試收件匣刪除（#4）。
「分類」「建議」從階段 (b) 起由自動分類填寫，但人工分類過的頁面不動（見第 3 節「自動分類」）。
2026-11-24 唯讀核對正式收件匣「Telegram 素材收件匣」：除上述欄位外，還有使用者與整理流程用的
`分類`、`建議`、`人工審查`（#114 併進 `Status`，2026-12-07 刪除）、`人工補充（工具／Skill）` 與公式欄 `原始網址（可點）`。同一個資料庫裡另有一個
舊測試 data source「TEST Cloudflare 遷移驗收 20261113（暫時）」，只有 Bot 的基本欄位。
階段 (b) 新增「摘要」「標籤」「信心」「閱讀範圍」「分類模型」「分類時間」「實際網址」：2026-11-25 已加進測試收件匣；
2026-11-25 經使用者同意也加進正式收件匣。Notion API 版本與 `data_source_id` 用法以官方文件為準。

### 3.5 卡片：同時維護在 Notion 與 Obsidian（2026-11-24 決定，ADR 0002；細節 2026-11-30 定案，ADR 0003、0004）

收件與整理分開：Worker 只負責可靠地收進 Notion 收件匣；整理由 Claude Code 在階段 (d) 進行。
這樣 Obsidian 只出現整理過、有分類與連結的內容，Graph view 不會混進未整理的收件。

- **兩邊的用途**：Notion 給 Agent 讀取，也讓使用者在線上登入後快速查看；Obsidian 給使用者閱讀與看 Graph view。
  兩邊都長期保留卡片。
- **執行方式**：repository 裡的 Claude Code Skill `/gleaner-organize`（`.claude/skills/gleaner-organize/`），由使用者手動啟動；
  流程穩定後再改成每週排程。**ADR 0004**：整理只寫 Notion 卡片資料庫，Obsidian 的檔案由 Worker 從 Notion 匯出到 R2
  （見下方「匯出到 R2」），所以整理在哪台機器上執行都可以。卡片格式的純函式在 `src/core/cards.ts`（檔名、frontmatter、
  卡片內文、Notion 欄位與內文、提案文字），整理工具與 Worker 共用；`tools/organize/cli.ts` 只剩檢查連結、印提案、
  產生 Notion 卡片欄位三個指令。
  操作步驟見 [整理收件匣](runbooks/organize.md)。
  讀寫 Notion 用使用者已連上的 Notion 連接器，不需要 token，也不讀 `secrets\gleaner.env`。
  判斷哪些收件屬於同一個主題由模型負責；卡片的檔名、frontmatter 與內文格式由有測試的程式產生。
- **卡片**：一張卡片談一個主題，可以包含好幾個來源。第一版一個來源一張卡片；Agent 看到同主題的來源或既有卡片時，
  在提案裡提議合併，使用者同意後才合併。每張卡片記錄所含來源的 Key，同一個來源在收件匣頁面刪除後又被分享時，
  用 Key 找回原卡片，提議把新的事件加進去，不另開卡片。
- **卡片內容**：
  - frontmatter：分類（純文字）、建議（採用標籤）、`tags`（只放卡片標籤，空白換成底線；分類不放，因為幾乎每個分類
    都有意思相近的卡片標籤，兩個都放會在 Graph view 出現成對的節點）、來源網址清單、來源 Key 清單、建立日期、更新日期、
    Notion 卡片頁 ID、連結狀態。只用字串與字串清單，Obsidian 的屬性面板才讀得懂。
  - 建立日期、更新日期與分享時間包含時間，用部署設定的時區（`GLEANER_TIMEZONE`；2026-12-04 起）。Worker 寫入本地時間加時差
    （例如 `2026-12-04T15:30:12+08:00`），但 Notion 日期欄位會捨去秒數、改存 UTC（2026-12-04 實測讀回 `…T09:24:00.000Z`）；
    內文的「分享時間」是文字，保留秒數。frontmatter 寫該時區的 `YYYY-MM-DDTHH:mm:ss`：`建立` 在頁面自己的建立時間
    （`created_time`，有秒數）和建立日期同一天時用它，否則照欄位；`更新` 照欄位，秒數是 00。
  - 內文的「來源」每一筆：連結（有來源標題時寫「[標題](網址) — 作者・網域」，沒有時寫「作者：網址」，#199）、轉載者（不是轉載或讀不到就不寫，不猜）、
    補充（事件的備註與分享時間；同一個來源分享多次時每次一行）、原文提到的資源（#200：只取原文裡真的出現的網址，最多 8 個；
    Worker 寫成這個來源底下的收合區塊「文中提到的資源（N）」，匯出到 Obsidian 時是子清單，資源名稱也加進 `/find` 與卡片向量的文字）。
    媒體分享（截圖、影片檔）沒有網址，寫「Telegram 分享的媒體」，不連到之後會刪除的收件匣頁面。
  - 內文：最上面一行提示「本卡片由 Gleaner 維護，想法請寫在想法筆記」；接著是一段摘要、3～5 個重點、來源連結；
    有「可能同主題」時，最後列出那些卡片的 `[[Gleaner/卡片/…]]`（還沒匯出的不連）。
  - 逐字稿與畫面描述不放進 Obsidian 卡片，只放在 Notion 卡片頁的收合區塊（最上層的收合區塊匯出時不讀；來源底下的資源區塊照讀）。
- **圖片與影片**：圖片重新上傳到 Notion 卡片頁（`notion-get-file-download-urls` 取得短期下載網址，交給
  `notion-create-attachment` 的 `source_url`；不經手 Notion token，2026-11-30 實測可用）；匯出時 Worker 再把圖片存到 vault 的
  `Gleaner/附件/`，卡片用 `![[...]]` 嵌入；
  收件匣頁面刪除後圖片仍然可以開啟。影片檔不複製（Notion 免費 workspace 單檔上限 5 MiB），只留逐字稿或畫面描述與原始連結。
- **Obsidian vault**：專用 vault，與使用者其他 vault 分開；`Gleaner\` 底下的內容全部來自 R2 匯出。
  - `Gleaner\卡片\<卡片標題>.md`、`Gleaner\附件\`。
  - 卡片標題裡不能當檔名的字元由程式替換；同名時加上建立日期。
  - 使用者的想法筆記放在 `Gleaner\` 資料夾以外；Worker 只寫自己匯出的檔案，不修改想法筆記。
- **Graph view 的分群**（2026-12-04 使用者決定）：不再匯出分類筆記，改用 `tags`。Graph view 篩選打開「Tags」時，
  每個卡片標籤是一個節點，同標籤的卡片聚在一起；卡片之間的線來自「可能同主題」的 `[[...]]`。
  分類用 Groups 的 `[分類:前端與設計]`、`[建議:現在採用]` 這類搜尋上色。卡片放在同一個資料夾，不依分類分資料夾：
  重新分類會搬檔（R2 上是刪除再新增），也會讓「可能同主題」的路徑連結失效。舊版建立的 `Gleaner/分類/` 筆記由 Worker 刪除，
  使用者改過的（R2 上的大小和寫入時不同）保留。
- **Notion 卡片資料庫**：欄位與 frontmatter 一致：`Name`、`分類`、`建議`、`標籤`、`來源網址`、`來源Key`（每行一個）、
  `建立日期`、`更新日期`、`Obsidian路徑`（不含 `.md`：Notion 會把「名稱.md」自動變成網址連結；ADR 0004 起是選填，
  空白時由 Worker 依標題決定路徑）、`連結狀態`。
  「Gleaner 測試卡片」2026-11-30 經使用者同意建立在 workspace 最上層（和測試收件匣同一層），
  data source ID 寫在擁有者本機的測試設定檔 `gleaner.config.test.json`；正式資料庫等驗收通過後再建，建立前先取得同意。
  Notion 連接器不會自動新增多選選項，寫入前要先把新標籤加進 `標籤` 欄（列出全部既有選項，漏列會被刪除）。
- **手機同步**（ADR 0003）：電腦與 Android 的 Obsidian 都用社群外掛 Remotely Save，經 R2 bucket `gleaner-vault` 同步，
  每 5 分鐘與開啟時同步。bucket 與給外掛用的 token 由使用者在 Cloudflare 畫面上建立，token 與加密密碼只輸入到外掛（平台能力 F6）。
- **匯出到 R2**（2026-11-30 決定並實作，ADR 0004；`src/vault-do.ts`）：Notion 卡片資料庫是唯一來源。
  - Durable Object `VaultDO`：Cron 每 15 分鐘排一次掃描；Telegram `/export` 立即掃描（使用者要求的手動同步），`/status` 顯示匯出狀態。
  - **卡片存好就立刻更新**（#266，2026-12-19 使用者要求：看到「已整理成卡片」時所有功能都要能用）。15 分鐘的掃描改當備援，
    也負責使用者直接在 Notion 改的內容：
    - InboxDO 寫好整理紀錄後在 `card_syncs` 記一列（`src/inbox/card-sync.ts`），用 RPC `syncCards` 交給 VaultDO，馬上返回；
      回覆停在「正在整理成卡片…」。VaultDO 把這張排在掃描前面（`vault_syncs`），每次 alarm 做一小步：匯出 → 向量 → 比對文字 →
      聯想詞（不受平常 60% 的限制，只看 Workers AI 熔斷）→ 圖片，做完呼叫 InboxDO `reportCardSync`，回覆才改成「已整理成卡片」。
      分開做是因為 Workers Free 每次執行只有 50 個 subrequest、CPU 10 ms。
    - 向量在寫進 Notion **之後**才算：文字雜湊依 Notion 讀回來的內容算，先算的若差一個字就要重算。
    - 更新失敗不影響整理，也不重建卡片：VaultDO 沒回應、用量熔斷或 120 秒（`SYNC_WAIT_SECONDS`）沒做完，就照樣收尾並在回覆寫明
      「搜尋和 Obsidian 還沒更新完」；只少向量、聯想詞或 R2 時寫明少哪一項。之後補上了、又回報時會拿掉說明。
    - 讀 Notion 失敗時約 5 秒後再試，滿 60 秒（`SYNC_EXPORT_SECONDS`）就回報沒更新、交回一般匯出的退避，次數重新算。
    - 復原新卡片：RPC 一回來就搜尋不到、不算張數；復原併入：等重新匯出好才顯示「已復原」。每次要求帶編號（`card_syncs.id`），
      較早要求的回報不會讓較晚的提早收尾。
    - 稽核的套用與復原、分類與標籤的改名也會要求更新（`CardSync.touch`），不等也不追蹤。
    - 沒有開卡片匯出時 `syncCards` 回 `ready: false`，回覆照舊、不等。
  - 掃描只讀卡片 ID 與最後編輯時間（`filter_properties` 只取標題）；新的或改過的卡片排入匯出，不在列表裡的（進了垃圾桶）排入刪除。
  - 每次 alarm 只做一件事（掃描、刪一則舊分類筆記、一張卡片、一張圖片或一個刪除），讓每次執行的 CPU 與 subrequest 都很小。
  - 卡片：讀頁面欄位與區塊，區塊轉 Markdown（`src/core/notion-markdown.ts`，收合區塊不匯出），frontmatter 與整理工具共用
    `frontmatterLines`（`src/core/vault-card.ts`）。分類或建議空白的卡片先不匯出。
  - 路徑：第一次匯出時決定（`Obsidian路徑` 有值就用，否則依標題，同名加日期），記在 DO；改標題不改檔名。
    卡片上拿掉的圖片、進垃圾桶的卡片，R2 上的檔案一起刪除。
  - 正式卡片寫到 `Gleaner/`，測試卡片寫到 `gleaner-test/`（`GLEANER_VAULT_BASE`，即 Remotely Save 的 Remote Base Directory）；
    卡片的寫法改變時（`RENDER_VERSION`），已匯出的卡片重新讀 Notion 並重寫一次，路徑不變。
  - 加密：RClone Crypt（`@fyears/rclone-crypt`，檔名 base64、每層資料夾各自加密，與 Remotely Save 相同；`src/vault-crypt.ts`）。
    Worker 只存推導好的金鑰，不存密碼：部署設定 `GLEANER_VAULT_KEY`（`scripts/vault-key.ts` 在使用者電腦推導並設定）優先；
    沒有時用管理畫面「設定」分頁輸入密碼：`/app/api/vault-key` 的請求推導金鑰，VaultDO 核對 R2 上現有檔名後存在 `vault_meta`（#194，ADR 0004 補充）。
    Worker 暫存分享時用 `workerVaultKey` 取得同一把金鑰，補存由 VaultDO 用自己的金鑰。金鑰、bucket、卡片資料庫或
    vault 資料夾缺一項就不匯出，絕不寫明文（Remotely Save 會解不開，內容也會外洩）。
  - 圖片：每次重新讀圖片區塊取得 Notion 的短期網址，只收 https 的 png／jpeg／gif／webp、5 MiB 以內。開始前先記「處理中」並計一次嘗試，
    CPU 超限被中止時下一次執行看到還在處理中就算失敗；3 次後降級成只在 Notion 卡片頁，每天重試一次，`/export` 立即重試；
    Notion 上的原圖已刪除就標成「原圖已刪除」，不再重試。圖片檔名用每張卡片的流水號（不重用號碼），拿掉圖片後新加的圖不會和舊檔同名。
  - 可靠性（2026-11-30 程式審查後補上）：卡片也先計一次嘗試再做，被中止不會卡住其他卡片，5 次後轉 failed（`/export` 重新排入）；
    出錯時指數退避（5 秒起、最長 1 小時，遵守 Retry-After）；Notion 的編輯時間只到分鐘，匯出那一分鐘內又編輯的卡片下次掃描再匯出；
    一張卡片最多讀 40 次區塊（subrequest 上限 50），超過就截斷並註明完整內容在 Notion；設定（vault 資料夾、卡片資料庫、金鑰的雜湊）
    改了就清空匯出紀錄、從頭匯出目前的卡片資料庫（舊位置的檔案不自動刪除，舊資料庫的卡片也不會觸發大量刪除保護）；一次掃描要刪 5 張以上且超過兩成時先不刪，等「/export 確認刪除」。
    用量保護（2026-11-30 使用者要求不要被收費；R2 沒有可設的硬上限，平台能力 F6b）：Worker 記錄本月寫入 R2 的次數與寫進去的檔案大小，
    寫入到 10 萬次（Class A 免費額度的 10%，其餘留給 Remotely Save）或儲存到 8 GB（免費額度的 80%）就暫停匯出，請 InboxDO 用 Telegram 通知一次，
    `/usage` 顯示用量；刪除照常，下個月寫入次數歸零後自動恢復。電腦與手機的操作 Worker 看不到，只靠預留的額度。
    已知上限：掃描每 100 張卡片要一次 Notion 呼叫，約 4,000 張以上會超過一次執行的 subrequest 上限，到時再改成分段掃描。
- **卡片的完整副本**（#308，2026-12-22 使用者同意，ADR 0011；`src/card-store.ts`、`src/core/card-copy.ts`）：
  - 管理畫面「設定」的「卡片完整副本」（`GLEANER_CARD_STORE`，預設關）打開後，VaultDO 另外把每張卡片完整存進 `card_copies`：
    所有欄位、建立與編輯時間，以及整棵區塊樹（含收合的逐字稿、每一層子區塊與區塊 ID）。匯出用的 `vault_cards` 不含逐字稿、
    太長會截斷，不能當完整的卡片。要先設定好卡片匯出（R2、vault 資料夾、金鑰）才會運作。
  - 圖片只留類型、說明與外部網址；Notion 代管檔案的下載網址約一小時就過期，不存。檔案本身仍由上面的圖片匯出存到 R2。
  - 時機：卡片每次匯出後排入 `card_copy_queue`。匯出都做完才輪到完整副本，失敗也不影響匯出的退避，所以不會拖慢 `/export` 的進度；
    剛存好的卡片最多等一步（8 次 Notion 呼叫，約 4 秒）。一步讀不完的長卡片把進度存在 `work`，下一步接著讀；途中卡片又改了就從頭讀。
  - 第一次打開會補存所有已匯出的卡片。之後每天和 `vault_cards` 核對一次：編輯時間和副本不同的重新排入、漏記的刪除補記、過期的清掉，
    所以關掉一陣子再打開，或回退到沒有這個功能的版本再升級，都會自己補齊。
  - Notion 刪掉的卡片只記 `deleted_at`，保留 30 天才清除（使用者決定）；期間從垃圾桶還原就恢復。換金鑰、資料夾或卡片資料庫時
    全部先記成刪除，還在的卡片重新匯出後恢復；`vault_cards` 一張都沒有時不核對、不清除。
  - 失敗：Notion 整個不能用（連不上、429、5xx、權杖無效）時全部一起等，不算卡片失敗；單張卡片的錯誤試 5 次後停下，
    等卡片下次更新再試。一張超過 1.9 MB（SQLite 一列上限 2 MB）也算失敗，不截斷。`/status` 顯示已存、等待中與失敗的張數。
  - 用量（2026-12-22 用假資料在本機量，是估計）：一張卡片要 2 次 Notion 呼叫，每個有子項目的區塊（來源、細節、逐字稿）再加 1 次，
    一般 4～6 次；寫入約 12 列。補存 711 張約 2,800～4,300 次呼叫、30～60 分鐘，寫入約 8,500 列（免費額度每天 10 萬列）、
    讀取約 100 萬列（每天 500 萬列；每次喚醒都要先檢查匯出工作，讀取隨卡片總數增加）。正式環境的數字部署後再補。
    正式環境補存 715 張實測約 41 分鐘、資料庫讀取約 145 萬列（含平常使用），副本共約 3.1 MB。
- **直接寫入**（#308 第 2 步，ADR 0011；`src/core/card-write.ts`、`src/inbox/card-writes.ts`、`src/card-store.ts`）：
  - 跟著同一個開關「卡片完整副本」。Gleaner 每次把卡片改進 Notion 之後，把同一個修改也套用在 VaultDO 自己的一份（`card_direct`），
    不經過 Notion 讀回來。涵蓋建立、再分享、人工補充與全文、主題卡併入、復原、更新日期，以及 `/audit` 與分類樹改的分類與標籤。
    Notion 仍是唯一來源；目前沒有任何功能讀 `card_direct`，它是給第 3 步比對用的。
  - 和 `card_copies` 分開兩張表：完整副本是備份，直接寫入有錯也不能弄壞它；兩份分開才比得出差異。
  - 記錄：`NotionCards` 每次確認寫入成功後呼叫 `onWrite`，在 InboxDO 的 `card_writes` 記一筆（要改什麼與 Notion 回傳的區塊 ID）。
    Notion 失敗的不記；流程重試時已完成的步驟不會再呼叫 Notion，所以也不會重複記。插入結果不明、查證後發現已經寫進去的用 `foundInserted` 補記。
    新增會改卡片的方法時一定要呼叫 `onWrite`（`test/card-write.test.ts` 會掃描原始碼檢查）。
  - 傳送：和「卡片存好就立刻更新」同一個時機（`CardSync.flush`、`touch`），先用 RPC `writeCards` 依編號順序送修改，再請 VaultDO 重新匯出。
    收到確認才刪；失敗就留著，1 分鐘起逐次加倍（最長 1 小時）後由 alarm 再送，超過 InboxDO 的資料保留期就放棄。一筆出錯不擋住後面的。每張卡片記著套用到第幾筆，重複送到的略過。
    這裡失敗都不影響整理與回覆。
  - 起點：沒有直接寫過的舊卡片，第一次修改時拿完整副本當起點；副本不存在或還在等著重存時就不寫，等下一次修改。
  - 套不上去（找不到要改的區塊、超過 1.9 MB）時標成過期（`stale`），內容不動、不猜位置；等更新的完整副本存好，下次修改再從那一份重新開始。
  - 關掉開關就清掉 `card_writes` 與 `card_direct`（關著的期間沒有記修改，接不起來）。沒有完整副本、30 天沒再改的直接寫入內容每天清除一次。
  - Notion 存下來時會改寫兩種值（2026-12-22 用正式環境的完整副本核對）：日期去掉秒數、只有網域的連結補上結尾斜線。
    `card_direct` 保留原本送出的值，比對時要當成一樣。
  - 回退：退到沒有這個功能的版本時，期間的修改不會記到 `card_direct`，再升級後內容會落後而不會標成過期。
    升級後把「卡片完整副本」關掉再打開，就會清掉重來。
  - 已知限制：圖片只留「有一張圖片」，檔案仍由匯出從 Notion 讀到 R2；使用者在 Notion 手動改的內容不會進 `card_direct`；
    分享紀錄、補充、分類與標籤的寫入結果不明時沒有補記，會和 Notion 不同；第一層 100 個以後與新卡片下層的區塊沒有 ID。這些由第 3 步的比對處理。
- **比對直接寫入與 Notion**（#308 第 3 步，ADR 0011；`src/card-check.ts`、`src/core/card-compare.ts`）：
  - 時機：有 `card_direct` 的卡片，完整副本每次從 Notion 存好就比一次，所以 Gleaner 或使用者改過卡片後都會比。
    每天核對時，把還沒和目前版本比過的（例如修改晚到）排入重存再比；兩邊都沒變的不重讀 Notion。結果記在 `card_checks`。
  - 不算不同：日期的秒數與時差寫法（比到分鐘）、只有網域的連結結尾的斜線、相鄰的同樣式文字怎麼分段、沒填的欄位、選項的順序、
    只有一邊知道的區塊 ID、Notion 自己算的欄位，以及 Notion 上整欄刪掉的欄位。圖片只比「有一張圖片」。
  - 第一次不一樣先記成 `suspect`，5 分鐘後再讀一次 Notion；直接寫入的版本沒變、仍不一樣才算，避免讀到一半的內容造成誤報。
  - 原因看頁面的 `last_edited_by`：
    - 別人（使用者手動改、`/gleaner-organize`）：`edited`，不算差異。從垃圾桶還原的也算這類。
    - Gleaner 自己，而且上次比對後有記到修改：`different`，直接寫入出錯，通知使用者。
    - Gleaner 自己，但沒有記到修改、修改沒套上，或查不到身分：`unsure`，只計數、不通知。
    官方文件沒有寫明 integration 寫入時 `last_edited_by` 是它自己的 bot；Notion 的版本紀錄是這樣記（2026-12-22 用測試卡片查證），
    上線後要用實例確認。如果不成立，`/status` 的「在 Notion 改過」會異常地多。
  - 確認後 `card_direct` 改用 Notion 的內容，同一個差異只算一次；直接寫入出錯或原因不明時，當時的內容留在 `card_checks.data` 供查原因。
  - 通知：VaultDO 用 RPC `reportCardDifferences` 交給 InboxDO，一則列出卡片與不一樣的部分。`/status` 列出比過幾張、各類張數與上次比對時間。
  - 關掉「卡片完整副本」時清掉 `card_checks`，張數從頭算。
  - 已知限制：使用者改了 Notion、Gleaner 還沒重存那張卡片（定時掃描 15 分鐘一次，加上排隊時間）就又改同一張時，
    最後改的人是 Gleaner，會誤報成直接寫入出錯；
    使用者在 Notion 改分類或標籤的選項名稱時，頁面的編輯時間不會變，之後 Gleaner 改到這些卡片時可能誤報（通知裡會提醒）。
  - 收到通知後怎麼查：[比對卡片的差異](runbooks/card-compare.md)。
- **卡片向量與 /audit**（#14，2026-12-04 使用者同意，ADR 0007）：
  - VaultDO 匯出完卡片後用 Workers AI `@cf/baai/bge-m3` 算向量（標題＋摘要＋重點），存在 `vault_vectors`；
    文字沒變不重算，卡片刪除時一起刪；Neurons 先記進用量，Workers AI 熔斷時暫停，失敗 10 分鐘後再試。
  - `/audit`：VaultDO 算每個標籤、每個分類（至少 3 張卡片）的向量中心，找出離自己的標籤或分類比離別的遠的卡片，
    Claude Sonnet（`AUDIT_MODEL`）讀內容判斷，只列要改的。預算用完、Claude 暫停或失敗時只列向量候選，不能套用。
  - 批次（2026-12-05 使用者同意）：一次 `/audit` 是一個稽核（InboxDO `audit_runs`），候選依分數排好後每 20 張一批
    （`audit_batches`，每批最多 10 筆建議，有效 7 天）。同一時間只有一批能操作：
    - 送出後立刻回「正在檢查…」，第一批判斷完改同一則訊息。
    - 「全部套用」：按鈕立刻換成「正在套用…」（再按不會做事），「不套用」收起，「下一批」照常可按；套用完訊息換成結果，只留「下一批」。
      「不套用」把文字改成已取消，只留「下一批」。
    - 「下一批」：一律回覆 `/audit` 指令、送一則新訊息；下一批已判斷好就直接顯示，否則先顯示「正在準備下一批」，好了再改。
      舊訊息收起按鈕，沒套用的標「（這批沒有套用。）」；還在套用的照常套用完。送出時先改舊訊息（收起按鈕）再發新訊息
      （`replies.ts` 的 `SEND_ORDER`；其他回覆照舊先送新的再改舊的）。
    - 背景先判斷到目前顯示那批之後 2 批（`AUDIT_LEAD`）。按「全部套用」用條件式 UPDATE 認領（只有 `state='shown'` 的那一次成功），
      「下一批」用 `advanced` 0→1 認領，連按或同時按都只觸發一次；套用、判斷、記錄各用 `Replies.exclusive` 只跑一個。
    - 按鈕的後續工作在背景跑，webhook 回應不等套用（Telegram 等回應才送下一個按鈕事件）；套用與判斷各自做完就更新畫面並送出，
      下一批不用等上一批套用完。舊訊息在按了「下一批」後馬上收起「下一批」按鈕（套用中只留「正在套用…」）。
    - 排名、判斷、套用、記錄都在背景跑（`Replies.replyAudit`），立刻回覆與 alarm 都不等它們：正在跑的工作只被要求再跑一次（`kick`），
      不被等待，所以回覆失敗（例如 Telegram 429）的重試不會卡到套用完。工作做完用 `scheduleAt` 提早 alarm 接著做剩下的；
      正在跑時 `wakeAt` 只排 60 秒後的備用 alarm（中途被回收時由它接手），不會讓 alarm 空轉。
    - `/audit apply 1 3`（別名「套用」）、`/audit cancel` 作用在最新一批。新的 `/audit` 收起舊稽核的按鈕；改版前的舊按鈕回「請重新傳 /audit」。
  - 套用：每筆先讀 Notion 目前的分類與標籤，已經是建議值就算已更新，和稽核時不同就略過（不覆蓋使用者的修改）；
    寫入後讀回一致才算「已更新」。每筆結果寫完才換下一筆，中斷後接著做不會套兩次。Obsidian 由下一次匯出更新。
  - 排名分成很多小步（Workers Free 每次執行 CPU 10 ms）：每次 VaultDO RPC 做一步，依序算文字雜湊（每步 16 張）、
    向量中心（每步 32 張，存 `vault_audit_groups`）、每張卡片的分數（每步 4 張，存 `vault_audit_rank`）；實測每步中位數約 1.5 ms、最多約 6 ms。
    一次執行最多 60 步，沒排完由下一次 alarm 接著做；排名中途卡片設定重設時舊工作作廢（`audit_job`）。
  - 記錄：顯示過的批次記在 VaultDO `vault_audit`（`text_hash` 加上判斷時的分類與標籤 `labels`；套用成功的另記 `applied`），
    文字沒變且分類標籤等於其中一個就不再列為候選，所以套用後、Notion 匯出前也不會再出現。兩種紀錄以任一順序寫入都不互相覆蓋（套用可能比看過的紀錄先完成），文字變了才清掉。向量中心仍用全部卡片算。
    `vault_cards.text_hash` 快取文字雜湊。只列向量候選時不記。記錄寫到 VaultDO 成功才算完成（`audit_batches.marked`、
    `applied_marked`，schema v17）；失敗 1 分鐘後重試，沒有進行中的稽核時也會補記。
  - 快取：每張卡片的 Claude 判斷存在 InboxDO `audit_judged`（文字雜湊加分類標籤為鍵），重新 `/audit` 時內容沒變就不再問 Claude。
  - 費用記在每月預算的「稽核」（`claude_audit_usd`），`/usage` 的 Claude 明細分開列；Cloudflare 明細列已算向量的張數與今天的 Neurons。
  - 自動稽核（ADR 0007 補充，2026-12-09 使用者同意，預設關閉）：部署設定 `GLEANER_AUTO_AUDIT=1` 開啟，每
    `GLEANER_AUTO_AUDIT_DAYS` 天（1～90，預設 7；`config.ts` 的 `autoAuditDays`）由 alarm 開始一次 `audit_runs.auto = 1` 的稽核
    （schema v19）。不發聊天訊息（批次的 `message_id` 是 NULL），依序判斷全部候選（沒有 `AUDIT_LEAD` 的限制），判斷好直接套用
    （同一套 `applyOne`：和稽核時不同就略過、寫入後讀回）；判斷過的批次也記到 VaultDO（Claude 代替使用者看過）。
    Claude 不能用（預算用完、暫停、判斷失敗）時這次停下，判斷過的卡片有 `audit_judged` 快取，下次接著做不重複花錢。
    使用者的 `/audit` 還在進行（排名、判斷、套用中，或 7 天內還能套用或按「下一批」）時不換掉它，一小時後再看；
    到期時沒有 Claude 或卡片向量就略過這次。新的 `/audit` 可以取代進行中的自動稽核：已套用與套用中的批次留著。
    跑完有改卡片時發一則靜音通知（`notify` 的 `disable_notification`，最多列 20 張，不附理由），附「全部復原」
    （`audit:auto-undo:<run>`）；`audit_runs.notice` 記通知狀態（429 等限流後再送，其他失敗不重送）。「全部復原」認領 `undo`
    後在背景逐張讀 Notion：還是自動稽核改的值才改回原本的值並讀回，已經是原本的值算已復原，之後又改過的不動；
    結果改在同一則通知上，有失敗時按鈕留著可以再按。管理畫面的稽核紀錄列出自動稽核（「自動」「已全部復原」），只看不操作。
    開關與間隔也可以在管理畫面改、不用部署（管理畫面第六版，#52）。
  - 自動整理寫卡片前也用卡片向量找相似卡片（#26、#29，見「自動整理」的可能同主題）；查詢文字的 Neurons 一樣記在卡片向量。
  - `/find 一句話`（2026-12-06 使用者同意，ADR 0008）：InboxDO 把指令後面的文字（最多 500 字）交給 VaultDO `similarCards`，
    列出最像的 8 張卡片（標題、分類、相似度、Notion 連結），不呼叫 Claude。沒有文字時立刻回用法；最像的一張低於 0.52 時加註
    「可能還沒有相關的卡片」。沒有 VaultDO、VaultDO 失敗時各自說明，不重試；Workers AI 沒開、熔斷或嵌入失敗時只用關鍵字找並說明（`keywordOnly`，#266）。
    還沒算好向量的卡片也列入，只是沒有相似度（#266；之前只搜尋已算好向量的卡片）。
    回覆文字在 `Replies.prepareFind`（立刻回覆與 alarm 都會跑，同時只跑一個）決定。命中率評估見 `docs/research/find-eval.md`。
    2026-12-08 起混入關鍵字比對（`similarCards(text, limit, { keywords: true })`、`core/find.ts` 的 `hybridRank`，ADR 0008 修訂）：
    標題或摘要、重點有查詢字詞的卡片排到前面；自動整理找「可能同主題」不加關鍵字。
    2026-12-19 起（#256，ADR 0008 修訂之二）：關鍵字比對前兩邊都把數字寫法統一（「三千」「3,000」「3k」→ 3000，`searchForm`）；
    VaultDO 算完向量後用 Workers AI 的 Gemma 替卡片寫聯想詞（`findTermsStep`、`vault_find`，一步最多 5 張，當天 Workers AI 用到 60% 就停），
    再算「標題＋聯想詞」的短向量；`/find` 的相似度取卡片向量與短向量的較高者，關鍵字分層計分（標題 > 聯想詞 > 內文 > 和聯想詞部分相同）。
    `/audit` 與「可能同主題」仍用原本的卡片向量。
    之後（#256 後續，使用者要求支援各國寫法）`searchForm` 再加上：Unicode NFKC（全形、圈號）、各種文字的十進位數字轉 0～9、
    簡體字逐字轉台灣繁體字（OpenCC 字表，`scripts/build-s2t.ts` 產生 `core/s2t.generated.ts`；只轉字不轉詞彙，「网络」→「網絡」）、
    漢字大單位（億、兆＝10¹²，台灣與日本的用法）與大寫數字、阿拉伯數字加韓文單位（3천、3만）、M／B、lakh／crore，
    以及撇號、空白與印度的千分位。阿拉伯數字只接千以上的單位（「2026 十大」不黏成一個數字）。不轉的寫法：小數點當千分位
    （德文 3.000，和小數分不出來）、韓文字寫的數字（삼천；구조「結構」這類一般詞也是數字字）、拼出來的數字詞
    （three thousand、dreitausend），交給向量。
    `vault_find` 先存好比對文字與轉好的聯想詞（`search_terms`），和聯想詞分開：`findFormStep` 在卡片文字改了、還沒算過，
    或 `SEARCH_FORM_VERSION` 換了時一步算 20 張（`form` 是「寫法版本:文字雜湊」，不呼叫模型、不重寫聯想詞），
    沒有聯想詞的卡片也先存（`hash` 是空字串）。查詢時比對文字不是目前版本的卡片才即時轉換（每次執行 CPU 10 ms，
    即時轉 638 張在本機約 17 ms，所以要先存好）。
    #263：向量相似度比第一名低超過 0.15 的卡片，只命中內文或聯想詞時不加關鍵字分（`KEYWORD_GAP`），命中標題照常加分；
    避免查詢裡的常見詞（「送給」）把意思最接近的卡片擠下去。評估見 `docs/research/find-eval.md`。
    2026-12-19 起（#260，使用者要求）：一次保留最像的 24 張（`FIND_KEEP`），每頁 8 張，回覆下方有「上一頁」「下一頁」按鈕
    （兩個都有時同一行，只有一個時單獨一行）。結果存在 InboxDO 的 `find_results`，翻頁只讀這裡、改同一則訊息，不再搜尋；
    按鈕帶目標頁碼，連按也停在同一頁。結果和回覆一樣保留 30 天，過期後按鈕請使用者重新傳 `/find`。
    張數可以在管理畫面「設定」分頁的「/find 最多找幾張」改（`GLEANER_FIND_KEEP`，8～80 張、預設 24，`core/find.ts` 的 `findKeep`；
    和「自動建議的門檻」一樣只在管理畫面設定）。張數多不多花 Workers AI：每次搜尋都只嵌入一次查詢、比對全部卡片。
    2026-12-21 起（#267，使用者要求）：主題卡併入的小節也能搜尋。`core/sections.ts` 的 `cardSections` 從匯出的內文找出小節，
    VaultDO 存在 `vault_sections`（標題、內文、比對文字、原文網址、向量）：`sectionFormStep` 在卡片重新匯出後一步算一張，
    `sectionVectorStep` 一次最多嵌入 20 個小節，內容沒變的小節不重算。小節命中標題 1.5 分、內文 1 分，相似度取卡片、短向量與小節的最高者。
    `embedText` 與 `text_hash` 不變，`/audit`、「可能同主題」不看小節。小節裡沒有網址，只能用分享日期與時間對「來源」清單；
    同一天的數量不同，或來源清單不是由舊到新（後分享的先併入）時不猜，只列標題。
    回覆每張依序是標題、原文網址（`來源網址` 的第一個）、Notion 網址、縮排的小節（最多 3 個）；超過 Telegram 的 4096 字時每張少列小節，
    長度超過 300 字的網址不列。`GLEANER_FIND_NOTION_URL` 關掉時不列 Notion 網址，沒有原文網址的卡片例外；
    當時的開關存在 `find_results.hide_notion`，之後改設定，翻頁的寫法仍一致。
    說不出關鍵字、只有模糊概念時，在 Claude Code 用 `/gleaner-find`（`.claude/skills/gleaner-find/`，2026-12-08 使用者同意）：
    Agent 讀整份卡片清單（標題、分類、標籤）挑候選，再讀內容確認；用使用者自己的 Claude 訂閱。
    2026-12-23 起卡片讀本機的 Obsidian 檔案，不花 Notion 與 Worker 的額度：`tools/vault/cli.ts fresh` 先確認 Remotely Save 剛同步過，
    需要時觸發一次；專案 hook（`.claude/settings.json` → `tools/vault/guard.ts`）擋下用 Notion 或 Gleaner 連接器讀卡片的呼叫。
    整理流程用 `來源Key` 核對的查詢與測試伺服器放行；沒有放卡片的 vault 時不擋。
- **失效連結**：整理時用 Gleaner 的 User-Agent 對每個網址讀一次。只有 404、410 才把卡片標成「連結失效（日期）」；
  403、要求登入、逾時只記「這次沒讀到」。連結失效不刪卡片，也不刪內容。
- **提案與刪除收件匣頁面**（2026-11-30 使用者決定，取代 2026-11-24 的兩段同意）：
  1. 每份提案最多 50 筆收件匣頁面（2026-11-30 由 20 放寬），列出每張要新建或更新的卡片（更新時列出要改的段落），以及整理完要刪除的頁面；超過 50 筆時寫出還有幾頁下次再處理。
     `/gleaner-organize all` 每 50 頁一輪，每輪一份提案、各自同意，寫完自動開始下一輪。
     使用者可以整份同意，也可以逐筆排除。同一次同意涵蓋寫卡片與刪頁面。
  2. 每一筆：寫 Notion 卡片頁 → 讀回，確認欄位、內文與圖片區塊都在 → 才把收件匣頁面放進 Notion 垃圾桶
     （預設保留 30 天，平台能力 C3a）。Obsidian 的檔案由「匯出到 R2」負責（ADR 0004）。收件匣不留「已收錄」狀態，也不搬到封存資料庫。
  3. 任何一步失敗：該頁留在收件匣，維持「待整理」，已寫的部分復原，停止這一份提案並回報。
  4. 已刪除頁面的網址再被分享：Worker 照常開新頁並註明舊頁已移除；下次整理用 Key 找回原卡片（見「卡片」）。
  5. Obsidian 與 Notion 的卡片不因收件匣清理而刪除。
  6. 正式收件匣「Telegram 素材收件匣」現有的「已收錄」與「重複」頁面，等流程在「Gleaner 測試收件匣」驗證通過後，
     依同一個流程分批整理並刪除。

## 4. 後續階段的架構要點

- **(b) LLM 分類**：同一個 DO 在事件 `done` 後排入分類工作；用便宜模型讀取已取得的內容，回填摘要、
  [分類樹](TAXONOMY.md) 主分類、標籤、信心與「實際閱讀範圍」。DO 記錄每月累計費用，達到上限就停止分類、
  只照常收件。模型順序可設定：預設 Claude Opus 5.5，失敗或到每月上限時改用免費的 Workers AI，每月上限見第 5 節
  （2026-11-24 曾評估 Gemini Flash-Lite 免費層，未採用）。
- **(c) 內容理解**：依平台能力分別處理，詳見查證文件。重點限制：
  - X：官方 oEmbed 不需認證，可取得作者與貼文 HTML。
  - YouTube：Data API 可取得標題、說明、標籤；他人影片的字幕無法經官方 API 下載。
  - Threads、Instagram：oEmbed 只回嵌入用 HTML，IG 已不回作者與縮圖，且條款禁止把 oEmbed 內容用於分析。
    因此 IG 以使用者轉傳的截圖／影片為主。
  - Telegram 檔案：Bot 只能下載 20 MB 以內的檔案；使用者的 Notion 是免費 workspace，單檔上限 5 MiB。
    5 MiB～20 MB 的檔案存 R2，Notion 頁面放連結；超過 20 MB 的檔案 Bot 無法下載，只記 metadata。
    R2 官方文件沒有寫明超過免費額度時會自動停止，只寫明超量計費，所以程式要自己設儲存上限。
- **(d) 定期整理**：見 3.5。Claude Code 讀 Notion 收件匣，把內容整理成卡片寫進 Notion 卡片資料庫，
  Worker 再匯出到 R2 給 Obsidian（ADR 0004）；每份提案（寫卡片與刪除收件匣頁面）都要使用者同意。刪除只用可復原的垃圾桶，刪除前讀回確認卡片、分類連結與圖片仍可開啟。
  2026-12-01 起改為備援（ADR 0005）。
- **(e) 收件後自動整理**（ADR 0005，已上線，見 ROADMAP 階段 (e)）：分類成功後 Worker 立刻用 Claude API（開 prompt caching）把分享寫成卡片、
  讀回後刪除收件匣頁面，不逐則同意；Bot 回覆附「復原」按鈕。同一個來源 Key 由程式併入；同一個主題由模型判斷併入主題卡（ADR 0009，見下面「主題卡併入」）。
  失敗、內容太少或到每月上限時頁面留在收件匣，由 Claude Code 的 `/gleaner-organize` 備援。開關 `GLEANER_AUTO_ORGANIZE`。
  流程（2026-12-02 第 2 段，`src/inbox/organize.ts`）：
  - 分類成功後記下整理素材（網址讀到的內容、逐字稿、分類結果）到 `sources.organize_input`，下一次 alarm 整理；
    這次 alarm 有寫事件或還有分類要做時不整理（每次 alarm 最多 50 個 subrequest），整理過就不補讀舊頁。
  - 依來源 Key 查卡片資料庫：已有卡片就併入（不呼叫模型，在原卡片的來源底下加分享紀錄、更新日期）；
    沒有就寫新卡片。單純轉傳不會重新分類，所以收件寫進新的收件匣頁面時也會排入併入；沒有排入併入的來源改成重新分類，分類完照常整理（見上面「何時分類」）。
  - **主題卡併入**（ADR 0009，2026-12-13 使用者同意 Q68～Q73，`src/core/topic.ts`）：寫卡片那一次呼叫多回答 `same_topic`
    （相似卡片清單裡同一個主題的編號，沒把握給空字串）。有答、那張卡片是新版面（第一個區塊是「來源」標題，接著來源清單與摘要段落）、
    來源還不到 20 個、而且這則分享沒有圖片時，不建新卡片：在「來源」清單最後加一行、主題摘要下面插入一個小節
    （`### 分享日期｜這個來源的標題`，接著摘要、重點與細節；Notion 的 `position: after_block`），再呼叫一次模型重寫主題摘要
    （最多 10 句；第一次併入時順便把標題改成主題名稱），最後才把來源 Key 與網址加進卡片欄位，記一筆 `organized`（`action = merge`，
    `card.topic` 存併入前的標題、摘要、來源 Key 與網址）。分類與標籤不變。舊版面、來源滿了，或設定「併入舊卡片」（`GLEANER_MERGE_TOPICS`）關著（#267）：照舊建新卡片並把那張標「可能同主題」。
    每一步做完就把進度記在 meta `organize_topic:<key>`，失敗重試時接著做，不重新起草（來源 Key 可能已寫進那張卡片）。
    插入區塊前先在進度記下「送出過」；重試時先讀插入位置後面的區塊，已經是這次的區塊（類型依序相同、第一個的文字相同）就沿用，不再插一次。
    Notion 插入的回應除了新區塊，還列出插入位置後面原有的區塊，所以只取前面幾個並核對類型（2026-12-13 用測試卡片資料庫實測，
    `position: after_block` 在 API 版本 `2026-03-11` 可用）。重寫主題摘要時不給新來源的細節，摘要只寫主題是什麼、做什麼用、有什麼不同。
    復原：刪掉加的區塊、從欄位拿掉這次的來源 Key 與網址；這是那張卡片最近一次還沒復原的主題併入時，主題摘要與標題也改回去。
    Obsidian 的檔名在第一次匯出時就固定，改標題不會改檔名。
  - 分類是「待補資料」時不呼叫模型，收件匣頁面的 `Status` 標「待人工補充」。
  - **原文不完整**（X 長文或文章只讀到開頭，2026-12-06 使用者決定）：照常用讀得到的部分寫新卡片（`organized.card.incomplete`），
    但不刪收件匣頁面，改標「待人工補充」（`sources.organize_state = skipped`、`organize_reason = incomplete`），
    回覆寫「已整理成卡片〈標題〉，但 X 長文／文章只讀到開頭：收件匣先保留並標「待人工補充」，請在「人工補充」貼上原文，貼好後把連結再傳一次給我（或執行 /gleaner-organize），就會併進卡片。」並附「復原」。原文超過一次能加的區塊上限時不寫入、收件匣頁面留著。
    使用者貼了原文之後有兩條路併進同一張卡片（同一個來源 Key）：
    1. Claude Code 的 `/gleaner-organize`：`needsInfo` 看到人工補充就可以整理，`Key` 對到既有卡片的 `來源Key` 時提案「併入」，
       用原文改寫摘要與重點；同意後刪收件匣頁面。
    2. 自動整理：Worker 不定期掃描 Notion（ADR 0005），所以只在同一個網址再分享時整理這個來源（`enqueueReshare` 也接受
       `skipped／incomplete`）。先把新的分享紀錄併進卡片；有人工補充就在卡片最後加「人工補充」段落（原文，`appendSupplement`，
       區塊 ID 先記在 meta 避免重試重複加），記一筆 `organized`（`supplemented`，復原時拿掉這段），再刪收件匣頁面。
       還沒有人工補充時先重讀一次網址（#169，2026-12-13 使用者決定）：和收件時同一條路（syndication，不完整時向 fxtwitter 補讀），
       讀到全文就在卡片最後加「全文」段落（文章用正文、長文用貼文全文），之後和人工補充相同（`organized.card` 記
       `supplemented` 與 `reread`，復原時拿掉這段），再刪收件匣頁面；還是只讀到開頭時只加分享紀錄，頁面繼續保留。
       剛建好的卡片不重讀（分類時才讀過）；重讀只在卡片是這次之前建的時候做（再分享，或下面的部署後補齊）。
       部署後補齊一次（`sweepIncomplete`，InboxDO 建立時呼叫，做過記在 meta `organize_reread_sweep`）：把 `skipped／incomplete`
       的來源排回整理，每則間隔 60 秒（不在短時間內連續問 fxtwitter），整理時走上面的重讀；自動整理關閉時不做、也不記。
       同樣只做一次的還有 `sweepGoneX`（2026-12-27 使用者決定，meta `x_gone_reread_sweep`）：因 404 標「待人工補充」的 X 貼文
       （當時送給 oEmbed 的網址帶 `/video/1` 等尾巴，貼文其實還在）排回分類，重新讀取並整理成卡片，原本的回覆改成新的結果；
       還是讀不到就照樣標「待人工補充」。收件匣頁面已經不在的，分類那一步略過（`inbox_page_gone`），不讀網頁也不呼叫模型。
    **貼文看起來沒講完**（#336）走同一套流程，差別是：`organized.card.incomplete` 記 `"unfinished"`；回覆寫「這則貼文看起來還沒講完，
    後續可能在下一則或留言」，請使用者貼後續內容，並說明不用補就刪掉收件匣那一頁（之後再分享會併進原本的卡片，不再提醒）；
    再分享時只有 X、Bluesky、Threads 會重讀，接到整串的後續才加進卡片，其他平台不重讀（讀到的還是同一段）。
    和 X 長文一樣，內容併進「同主題」的另一張卡片時照一般流程刪掉收件匣頁面，不提醒。
    自動整理關閉時：不建卡片，分類寫回時同一次 PATCH 把 `Status` 標「待人工補充」，`sources` 同樣記 `skipped／incomplete`；
    社群貼文（`isPostUrl`）還在分類時回覆先不收尾，分類後內容不完整就加一行提醒補上。
  - 新卡片：Opus 5.6 起草 → `validateCard`（標題太長請模型縮短一次）→ 建立 → 讀回 → 記錄 `organized` → 刪除收件匣頁面。
    讀回不符時卡片移到垃圾桶；建立或讀回中途失敗時，下一次先把那張卡片移到垃圾桶再重寫，不當成既有卡片併入。
    建立前先在 `sources.organize_reason` 記下 `create:pending@<時間>`（#138）：建好卡片、還沒記錄就被中斷（重新部署、DO 被換掉）時，
    下一次照樣認得那張卡片是這裡建的；結果不明又查不到卡片時，先等 `CREATE_INDEX_WAIT_SECONDS`（2 分鐘，Notion 查詢可能晚幾秒才看得到）
    再查，仍查不到才重建，不算失敗次數。
  - 本月 Claude 花費到上限時（#138）：不整理，回覆寫「本月 Claude 花費到了上限，MM/DD 換月後再整理成卡片；急的話可以用
    Claude Code 的 /gleaner-organize 整理」，回覆不收尾。三條通道同時跑時，到上限前最多可能多花約 3 次寫卡片的費用（已知限制）。
  - 已知限制（#138 決定不修）：`appendShare` 的回應遺失時，重試可能在卡片上多加一行同樣的分享紀錄（區塊 ID 在回應後才記下）；
    Anthropic 額度用完時逐則失敗 5 次才轉 blocked，沒有像 `notion_pause` 的全域暫停。
  - 整理途中又分享（#134，2026-12-03）：刪收件匣頁面前檢查已整理進卡片的最後一個事件之後，這個來源有沒有新的事件。
    還在寫入就等，已寫進收件匣頁面就留在 pending，`RESHARE_WAIT_SECONDS`（30 秒）後併進卡片再刪頁面，不算失敗次數；
    否則新備註會跟著收件匣頁面進垃圾桶（回覆已經說了「已存入」，違反第 1 節 #4）。
  - 失敗退避重試 5 次，用完轉 blocked，收件匣頁面留給 Claude Code。到每月上限時不整理。
  - 圖片（第 3 段）：照片與 image/* 檔案從 Telegram 重新下載（file_id 仍可用）、上傳 Notion，放進卡片的圖片區塊，
    位置和 Claude Code 備援相同（來源與連結狀態之後）；每張卡片最多 4 張（subrequest 上限）。超過 5 MiB、收件時沒存、
    下載或上傳失敗的圖片不擋卡片，另寫一行「有 N 張圖片沒有放進卡片：原因」。讀回時檢查圖片區塊的張數。影片不複製。
  - 可能同主題（第 4 段；#26、#29 起改用卡片向量，2026-12-04 使用者同意）：卡片資料庫有「可能同主題」關聯欄位時，
    先用收件內容（分類模型的摘要、標籤與讀到的內容）請 VaultDO 找最像的 10 張卡片（`similarCards`，不設門檻），
    再加上一小時內自動整理新建、可能還沒算向量的卡片（最多 10 張），附編號、標題、分類與標籤放進提示。
    模型依從嚴規則回答編號，程式換回卡片 ID（只收清單裡有的、最多 3 張），寫進單向關聯欄位；
    模型也參考相似卡片的標籤，讓同類內容的標籤一致（#29）。沒有這個欄位、VaultDO 找不到（逾時、失敗、
    Workers AI 用量到 95%）時不放清單也不寫，卡片照常寫。欄位有沒有建立一天查一次。
  - 分類信心（#107）：卡片資料庫有「分類信心」數字欄位時，新卡片寫入分類模型的信心（併入不改既有值），Obsidian frontmatter 多一行 `分類信心`。
    分類沒把握（讀到內容、信心 0.3～0.6）的卡片照常整理，回覆加「分類沒有把握，可以到 Notion 確認」；在 Notion 用「分類信心 < 0.6」的檢視找出來。
  - 收件匣 `Status` 是「不自動整理」的頁面：自動整理跳過（`opted_out`），`/gleaner-organize` 也跳過。
  - 標「其他」的卡片：Bot 另發一則回覆原分享的訊息（只送一次）。Telegram 限流（429，確定沒送出）時留著，
    限流結束後由 alarm 再送；其他失敗或發送途中實例結束（`sending`）都記 `failed`、不補發（#93）。
  - 回覆（第 5 步）：收件全部確認後，同一則回覆加上整理結果；還在整理時回覆不收尾，整理完再編輯。
    整理成卡片或併入時附「復原」按鈕（callback_data `undo:<organized.id>`，30 天內有效，Notion 垃圾桶的保留期）。
    按「復原」先不動 Notion：同一則回覆加一行「要復原〈標題〉嗎？…」，按鈕換成同一列各占一半的「確定復原」（`undo:ok:<ID>`，左）與「取消」（`undo:no:<ID>`，右；
    肯定的在左，和「允許｜拒絕」「同意｜拒絕」一致，2026-12-17 使用者決定），
    確定了才復原，取消就回到原本的按鈕（#213，2026-12-16 使用者誤觸後要求；詢問中的狀態記在 `organized.undo_asked_at`）。
    這三個按鈕都不跳提示，回覆原地改變就是回饋；按「確定復原」後先把按鈕改成「⏳ 正在復原…」再動 Notion，處理中再按沒有作用。
    已經復原過再按（連按、畫面還沒換掉的按鈕）也不跳提示，只把回覆重新整理成目前的狀態（2026-12-17）。
    復原新卡片時，之後併入同一張卡片的分享也一起還原收件匣頁面並記為已復原；整理還沒收尾（收件匣頁面還沒移到垃圾桶）時
    不能復原，請使用者稍後再按（避免和 alarm 的重試互相覆寫）。併入時每加一筆分享紀錄就記下區塊 ID，後續步驟失敗重試不再加一次（2026-12-02 審查）。
    復原：新卡片移到垃圾桶、併入刪掉這次加的分享紀錄區塊；兩者都把收件匣頁面從垃圾桶還原並把 `Status` 標「不自動整理」，
    `organized.undone_at` 記下時間、來源的整理狀態改成 `skipped:undone`，回覆改成「已復原」，按鈕換成「重新整理」。
    「重新整理」（`undo:re:<ID>`，#215，誤觸復原時自己救回來）：復原後 30 天內有效；自動整理關閉、讀到的內容已依保留期清掉時不出現。
    按下不跳提示，按鈕原地改成「⏳ 整理中…」；收件匣頁面 `Status` 改回「待整理」，刪掉這個來源已復原的 `organized` 紀錄，
    來源重新排入分類（`classify_force = 1`、原因 `reorganize`；整理素材在整理完成時已清掉，所以多一次分類），分類完成照常排入整理。
    收件匣頁面已經不在時只清掉紀錄與分類狀態（`organize_reason` 記 `redo_gone`，再分享排入整理時清掉），原本的回覆改成
    「收件匣頁面已經不在了，…把連結再傳一次給我…」，不另發訊息（另發的話原本的回覆退回「已存入」，兩則互相矛盾，2026-12-17）；
    只有一個來源時拿掉開頭的「已存入 Notion 收件匣」，只留說明（2026-12-18 驗收）。
    重新整理做完、紀錄已經刪掉之後再按（連按）不跳提示。
    改 Notion 失敗時按鈕改回「重新整理」並另發訊息請使用者再按一次。
    按下按鈕時先回應（不用呼叫 Notion 就能回答的情況直接說明，例如已復原、過期、整理收尾中、Notion 限流；要復原時回「正在復原…」），
    再做 Notion 的步驟，結果顯示在回覆的編輯；途中再按一次回「正在復原，請稍候。」；失敗時另發一則訊息請使用者再按一次（#93）。第 5 步之前 Bot 的收件回覆仍是「已存入」。
  - 本機驗收：`node scripts/dev.ts --acceptance --classify --auto-organize --acceptance-cards-data-source <測試卡片>`；
    驗收模式沒有指定測試卡片資料庫時不自動整理，絕不寫正式卡片資料庫。
  零件（第 1 段）：
  - 分工：模型只寫標題、標籤、摘要、重點、原作者與轉載者（結構化輸出，標籤只能從清單選）；分類與建議沿用分類結果；
    來源、備註、分享時間與逐字稿由程式從收件資料填入（`src/core/organize.ts`）。
  - 提示：卡片寫法（`card-rules.ts`）在前，標 1 小時快取；這筆收件與相似卡片放後面（不快取）。
  - 卡片內文用 Notion 區塊 API 寫（`src/core/card-blocks.ts`），和 Claude Code 備援的 `notionContent` 共用防自動連結與來源行，
    測試比對兩者匯出後的 Markdown 相同。讀回檢查標題、分類、來源 Key 與「重點」「來源」段落。
  - 相似卡片（`similar`）：VaultDO `similarCards` 把查詢文字轉成 bge-m3 向量，和已算好的卡片向量比內積（ADR 0007）；
    剛建立、還沒算向量的卡片從 `organized` 表補上。2026-12-04 起取代全部卡片清單的快照（#26）。
  - InboxDO schema v12：`sources` 加整理狀態（意義同分類狀態；既有來源是 NULL，舊頁不自動整理），`organized` 表記每次整理（復原用）。

### 管理畫面（Telegram Mini App，#52，2026-12-08～09 第一到六版範圍經使用者決定）

第一版只能看：狀態（同 `/status`）、用量與費用圖表（同 `/usage` 的數字）、目前設定、網域黑白名單與 `/audit` 稽核紀錄。
第二版加上網域名單的增刪（同 `/block` 的加入、移除、`allow`、`unallow` 與「確定封鎖」）。第三版在「狀態」分頁加上動作按鈕
（`/retry`、`/export`、`/backfill`），第四版讓匯出與補讀的進度在畫面上自動更新，第五版在稽核紀錄上套用或不套用建議，第六版在「設定」分頁直接改不用部署的設定。

- 版本（#234，2026-12-18 使用者決定）：「設定」分頁的「版本」列出打開的 Worker 網址（請求的網址）、版本 ID 前 8 碼與建立時間；
  `/status` 的「連線」第一行寫同樣的資訊（網址用 InboxDO 記下的 `worker_origin`）。`GET /app` 在 `<meta name="gleaner-version">`
  記下產生畫面的 Worker 版本，前端和 dashboard 回傳的 `workerVersion` 比對，不同就是 Telegram 快取的舊畫面，頂端提示關掉重開；
  前端網址帶 `?v=<版本前 8 碼>`，換版後不會拿到舊的 JS 與 CSS。
- 路由（`src/miniapp/routes.ts`）：`GET /app` 是畫面本身，不含任何資料，誰都能打開；`/app/app.js`、`/app/app.css` 是前端；
  `GET /app/api/dashboard` 回資料，標頭 `X-Telegram-Init-Data` 帶 `Telegram.WebApp.initData`。回應一律 `no-store`。
  第二版的 `POST /app/api/domains` 收 JSON `{action, host}`（`block`、`unblock`、`allow`、`unallow`、`forceblock`），
  同樣驗證擁有者；只收 `application/json`、身分放在自訂標頭、不回 CORS 標頭，其他網站的表單或腳本送不出這種請求。
- 名單動作（InboxDO `domainAction()` → `Domains.appAction`）：和 `/block` 同一套規則，改到名單時也更新還顯示清單的 `/block` 訊息。
  移除類（移出讀不到的網站、移出白名單）由畫面先跳 Telegram 的確認視窗（使用者 2026-12-08 決定：只有刪除類要確認）；
  白名單上的網域要封鎖時，後端回 `confirm`，畫面確認後改送 `forceblock`，和 `/block` 的「確定封鎖」按鈕一樣。
- 動作按鈕（第三版，`POST /app/api/commands` 收 JSON `{action}`：`retry`、`export`、`export-delete`、`backfill`；
  InboxDO `commandAction()` → `src/inbox/app-commands.ts`）：和打字的指令呼叫同一段程式（`Intake.retryAll`、
  `Backfill.startBackfill`、VaultDO `exportNow`），但結果文字回給畫面、不在聊天室回覆：聊天室的回覆一定要回覆使用者的某則訊息，
  從畫面觸發時沒有那則訊息（使用者 2026-12-09 決定結果顯示在畫面）。所以補讀不綁進度訊息（`backfill_reply` 留空），
  匯出也不追蹤進度回覆；兩者的進度看「狀態」分頁。補讀會花模型費用，畫面先確認才送出（和聊天室的「確認補讀」一致）；
  匯出被大量刪除保護擋下時後端回 `confirm`，畫面確認後送 `export-delete`（等於 `/export confirm-delete`）。
- 手動暫停（2026-12-24）：「用量」分頁最上面的「背景工作」一列，按鈕依狀態是「暫停」或「恢復」，走同一個 `POST /app/api/commands`
  （`pause`、`resume`）。結果帶 `pause`（`core/usage.ts` 的 `pauseView`），畫面直接換上那一列，不另外顯示文字；沒做成用對話框說明。
- 進度（第四版，2026-12-09 使用者要求）：`GET /app/api/progress`（InboxDO `progress()` → `appProgress`）回
  `{export, backfill}`，dashboard 也帶著同一份。`export` 是從畫面按「匯出」後 30 分鐘內的這次匯出
  （開始時間記在 `app_export_started_at`，和 `/export` 回覆的 `export_started_at` 分開；文字由 `Replies.exportProgressFor` 產生，
  和聊天室的進度條相同），`backfill` 是正在進行的補讀（不論從哪裡開始）。畫面把進度放在「匯出到 Obsidian」「自動分類」卡片裡，
  按鈕下方的結果附「看下方…的進度」連結；有沒結束的項目時每 5 秒（只有補讀時 10 秒）只讀進度、不重抓整個畫面也不檢查 Notion，
  全部結束時重新整理一次；畫面在背景時不讀，最多自動更新 30 分鐘。
- 等待與訊息（2026-12-09 使用者要求）：按下的按鈕在等待時，按鈕裡會轉圈（文字隱藏但保留寬度）。進度區塊與等待中的對話框用直線進度條：
  進度文字裡有 `progressBar()` 那一行時，`appProgress` 用 `progressRatio()` 換成只有數字，另外回 `ratio` 讓畫面畫有限進度條；
  不知道總數時 `ratio` 是 `null`，畫無限進度條。背景自動更新與動作後的自動重新整理保持安靜（不轉圈、不寫「自動更新中」，
  失敗也不跳訊息）。卡片上方不預留訊息的位置：做成時畫面上的名單、稽核紀錄或設定值就是結果；沒做成的原因、手動重新整理讀不到資料，
  以及模型測試的結果，用疊在畫面上的對話框顯示。動作按鈕每列只有一句標題，不另外寫說明。
- 稽核套用（第五版，`POST /app/api/audit` 收 JSON `{action, batch, n?}`：`apply` 整批或其中一筆 `n`、`cancel` 整批、
  `next` 下一批（2026-12-09 使用者回報畫面上沒有「下一批」後補上，和聊天室一樣另發一則新訊息）；
  InboxDO `auditAction()` → `Audit.appAction`）：和 `/audit` 的「全部套用」「不套用」按鈕同一套認領（條件式 UPDATE，
  連按或聊天室與畫面同時按只有一次成功），成功時重排聊天室裡那批的訊息，並在背景跑 `replyAudit`（套用到 Notion、讀回確認、
  編輯訊息）。dashboard 的稽核紀錄依批次分組（`batches`，只列已經給使用者看過的批次），每批帶 `canApply`、`applying`、`canNext`、
  `remaining`、`note`（`Audit.appState`，條件和按鈕相同），以及批次編號 `seq` 與候選張數 `candidates`（畫面上每批的標題列）；
  每次稽核另帶 `vectors`、`checked`、`remaining`，展開後先顯示一次和聊天室 `/audit` 訊息相同的統計；全部標對的那批在還能按「下一批」時也列出。套用中、剛傳 `/audit` 還在檢查，
  或正在準備下一批時，進度（`progress.audit`，`Audit.progressText`）讓畫面自動更新，結束後重新整理。
  每筆建議只列有變的分類與標籤（刪掉的劃線、加上的標色），「套用」和標題同一列，窄螢幕也好按。套用與不套用都不刪資料，不先確認（使用者 2026-12-08 決定只有刪除類要確認）。
- 不用部署就能改的設定（第六版，`POST /app/api/settings` 收 JSON `{key, value, test?}`，`value` 是 `null` 時改回部署設定；
  InboxDO `settingAction()` → `src/inbox/settings.ts`）：可改的項目列在 `SETTING_DEFS`（`src/miniapp/types.ts`），2026-12-09 使用者
  決定第一批只放只有 InboxDO 用到的設定：`GLEANER_AUTO_ORGANIZE`、`GLEANER_AUTO_AUDIT`、`GLEANER_AUTO_AUDIT_DAYS`、
  `GLEANER_MONTHLY_BUDGET_USD`、`GLEANER_BUDGET_RESET_DAY`、`GLEANER_LANES`、`GLEANER_UPDATE_CHECK`、
  `GLEANER_FIND_KEEP`、`GLEANER_FIND_NOTION_URL`、`GLEANER_MERGE_TOPICS`；2026-12-22 加上 `GLEANER_CARD_STORE`（卡片完整副本，存在 VaultDO、同步過去，#308）（自動分類、時區、模型 VaultDO
  或 Worker 也會讀，要同步到其他 DO，之後再做）。改的值存在 InboxDO 的 `settings` 表（schema v20），每筆同時記下改的時候部署設定的值；
  InboxDO 以「部署設定 + 還生效的管理畫面設定」重算跟著設定的欄位（`applySettings()`，建構時與每次改設定後），立刻生效。
  最後改的生效（使用者決定）：重新部署後部署設定的值和記下的不同，那筆就不再生效，改用部署設定。檢查新版本的開關也以 InboxDO
  生效的值為準（`checkUpdate` 不再用 Worker 傳來的部署值）。值不合法、或開啟後缺少需要的部署設定（自動整理要自動分類、
  Anthropic API key 與卡片資料庫；自動稽核要 Obsidian 同步、自動分類與 API key；沒有 `LANE` binding 時同時處理數只能是 0）時不改，
  回傳原因。改完重排一次 alarm（自動稽核、通道跟著新設定）。改設定不刪資料，不先確認。
- 第二批（2026-12-09 使用者決定）：加上 `GLEANER_CLASSIFY`、`GLEANER_CLASSIFY_MODELS`、`GLEANER_ORGANIZE_MODEL`。`applySettings()`
  也重建分類模型、讀附件與 `/audit` 的模型。自動分類 VaultDO 也讀（算卡片向量）：InboxDO 改了這類設定（`VAULT_SETTING_KEYS`）
  就把紀錄送給 VaultDO `applySettings()`，存在 `vault_meta` 的 `app_settings`，VaultDO 用同一條規則（`activeOverrides`）算出生效的值；
  VaultDO 沒回應時 InboxDO 把紀錄改回原本的，兩邊不會不一致。時區維持只能在部署設定改（使用者決定：額度用完、資料庫不能用時
  Worker 也要用對的時區回覆）。開啟自動分類要有能用的模型；分類模型清單是 1～5 個 `anthropic:<價目表裡的模型>` 或
  `workers-ai:@cf/<模型>`，缺 API key 或 binding 的不收；整理模型要是價目表裡的 Claude 模型。畫面上模型是可以自己輸入、
  也可以從建議選單挑的輸入框（自製下拉選單，按箭頭列出全部建議；不用 `<datalist>`，它在 Telegram 裡是彈出視窗，又只列出和輸入框相符的項目）；分類模型清單一行一個模型（使用者要求），可以上下移動、拿掉、加一行，存的時候用逗號接起來，另有「測試」：`{key, value, test: true}` 照輸入的值實際呼叫每個模型一次
  （`src/inbox/model-test.ts`，分類用很短的提示，整理請它縮短一個標題），只回報結果、不改設定；Claude 的花費記進本月預算，
  預算用完時不測付費模型。測試前畫面先提醒會花一點額度（使用者要求）。畫面不寫來源小標，也不在卡片上方放訊息（使用者驗收回饋）：管理畫面改過的設定在標題列右邊有「↺」改回部署設定，改成功時畫面上的值就是結果，沒改成與測試結果用對話框顯示。
- 第三批（#21，2026-12-22 使用者決定）：加上 `GLEANER_AUDIT_MODEL`、`GLEANER_VISION_MODEL`、`GLEANER_TERMS_MODEL`（VaultDO 也讀，同樣同步過去）。
  模型都可以選 `openai:<模型>`，選單列出有填價格的；沒設定好或沒填價格時不改，說明缺什麼。「測試」依用途呼叫：看圖送一張純紅色的小圖，
  要答得出顏色；聯想詞用一張假的卡片。有設定或用過 OpenAI 相容服務時，「Claude 本月花費」改成「AI 本月花費」，多列看圖、聯想詞與兩家小計。
- 分類樹（#133 第 2b 步，2026-12-10）：`GET /app/api/taxonomy` 回目前的分類樹、版本與 Notion 選項用量（分類欄多算一個
  「待補資料」，上限是 Notion 每欄 100 個）；`POST /app/api/taxonomy` 收 JSON `{kind, name, hint|guide, group?, before?}`，
  `kind` 是 `addCategory`、`addTag`、`editCategory`、`editTag`（InboxDO `taxonomyAction()` → `src/inbox/taxonomy.ts` 的 `editTaxonomy`）。
  新增時先在 Notion 加選項（`Notion.addOptions`：既有選項全部用 ID 列回去，讀回確認既有的都還在、新的有加上），成功才存成
  分類樹的新版本；Notion 失敗時分類樹不變。分類加在收件匣與卡片資料庫的「分類」欄，標籤只加在卡片資料庫的「標籤」欄；
  改說明不動 Notion。畫面是「分類」分頁（第 3 步，見下）。
- 分類樹的改名、合併、刪除（#133 第 2c 步，2026-12-10 使用者同意 Q17～Q23）：同一個 `POST /app/api/taxonomy` 收
  `{kind, name, to}`（`renameCategory`、`renameTag`）、`{kind, name, into}`（`mergeCategory`、`mergeTag`；刪除分類就是合併到指定的分類）、
  `{kind: "deleteTag", name}`，以及 `{kind: "undo", job}`（全部復原）；`GET` 另外回 `jobs`（進度與最近的紀錄）。
  InboxDO `taxonomyAction()` 交給 `src/inbox/taxonomy-jobs.ts` 的 `TaxonomyJobs`：
  - 送出時（同步）：同時只能有一個在跑，正在跑時回進度、不接受新的改名、合併、刪除（新增與改說明照常）。先在 Notion 加新名稱的選項
    （讀回確認），成功才把分類樹存成新版本，之後新進來的分享就用新名稱分類；再記一筆 `taxonomy_jobs`（schema v22）。
  - 背景（alarm 沒寫事件時呼叫 `step()` 一次，每次最多改 `PAGES_PER_STEP`（5）頁，維持在 Workers Free 50 個 subrequest 以內，約每秒 1 頁）：
    `collect` 用 `Notion.pagesWithOption` 找用到舊名稱的頁面 → `apply` 逐頁讀、照 `relabelValues` 改、讀回確認，記下改之前與之後的值
    （`taxonomy_job_pages`）→ 再 `collect` 一次（改到一半新進來的、改失敗的都會再找到）→ 一個都找不到才 `remove` 用
    `Notion.removeOption` 移除舊選項（移除只會把值藏起來，見 [限制](research/taxonomy-editing-limits.md)）。重來 `MAX_ROUNDS` 輪
    還有就停在 `incomplete`，舊選項留著。一步失敗（Notion 暫時失敗）時停在同一步，`RETRY_SECONDS`（60 秒）後再做（每一步都可以重做）。卡片資料庫改「分類」「標籤」，收件匣只改「分類」（收件匣的「標籤」是模型自由填的，不屬於分類樹）。
    標籤刪除後一個都不剩的卡片改成「其他」，「其他」和別的標籤並列時拿掉「其他」。
  - 做完發一則靜音通知（改了幾頁、舊選項有沒有移除），附「全部復原」（`taxonomy:undo:<編號>`，管理 API 的 `undo` 走同一個認領）。
    復原：加回舊名稱的選項、把分類樹改回去（`applyTaxonomyUndo`：改名改回原名，合併或刪除把拿掉的分類或標籤放回原位）、
    Notion 上還是這次改的值的頁面改回原本的值（之後又改過的不動）、改名新增的選項沒有頁面在用時移除，再把通知改成復原的結果。
    7 天內才能復原；之後又有修改動到同一個名稱、或同名的分類或標籤已經存在時不能復原，回傳原因。
- 跟上使用者在 Notion 畫面裡改的選項名稱（#133 第 2d 步，2026-12-10 使用者同意 Q24～Q30）：Notion 畫面改名時選項 ID 不變，
  頁面用 ID 指向選項，所以那個資料庫的頁面自動顯示新名稱；但「分類」在收件匣與卡片資料庫各有一份選項（ID 不同），而 Gleaner 寫入時用名稱，
  分類樹沒跟上的話 Notion 會自動建一個舊名稱的新選項。Worker 的排程每 15 分鐘呼叫 InboxDO `syncTaxonomy()`
  （`src/inbox/taxonomy-sync.ts`）：用 `Notion.optionList` 讀選項（每個資料庫 1 個請求），`planOptionSync`（`src/core/taxonomy-sync.ts`）
  用記住的 ID（`taxonomy_options`）對出改過名稱的選項 → 分類樹跟著改名、說明不變（存成新版本，source `notion`）→ 另一個資料庫還是
  舊名稱的排 `TaxonomyJobs.queueSync` 工作（只改那個資料庫，步驟同上：逐頁改、再找一次、最後移除舊選項；做完不通知，沒改完才通知；
  不能從這裡復原，要改回去就在 Notion 再改一次名稱）→ 發一則靜音通知。兩邊改成不同名稱時以卡片資料庫為準。
  不跟著改、只通知的情況：改成分類樹已經有的名稱、改了固定的「其他」或「待補資料」、只差大小寫（Notion 加不了），
  記得的選項在 Notion 不見了（刪掉了，Q26）、Notion 有分類樹沒有的選項（Q27）。同樣的待處理事項只通知一次（meta `taxonomy_sync_notes`）。
  有改名、合併、刪除的工作在跑時不檢查（Q29）；第一次檢查時用名稱對上選項、記下 ID（Q30）。
  每次檢查都把還沒解決的事項存在 meta `taxonomy_sync_open`（不論通知有沒有送出），管理畫面的「分類」分頁列出來。
- 「分類」分頁（#133 第 3 步，2026-12-11 使用者同意 Q31～Q37，`src/miniapp/ui/taxonomy.tsx`）：切到這個分頁時才讀
  `GET /app/api/taxonomy`，回 `page`（InboxDO `taxonomyPage()`）：分類樹與用量、每個分類與標籤用了幾張卡片（VaultDO `labelCounts()`
  用已匯出的卡片算，不讀 Notion；Gleaner 寫的卡片立刻更新，直接在 Notion 改的最多晚 15 分鐘（#266）；還沒掃描過或讀不到時是 `null`，畫面顯示「—」，Q31）、正在跑的工作的進度
  （`TaxonomyJobs.progress()`，有完成比例）、最近 10 筆改名合併刪除（`notion` 的是跟著 Notion 改名排的，不放復原按鈕，Q35）、
  Notion 不一致的事項（Q37）。由上到下：用量（主分類數＝「主分類／子分類」的主分類去重）、不一致的事項（有才顯示）、正在修改
  （有才顯示，每 5 秒安靜重讀，最多 30 分鐘）、分類、標籤（依分組）、最近的修改。點一項展開說明與「改名、改說明、合併到…、刪除」；
  刪除分類就是合併到選的分類（Q34），合併與刪除先確認並寫出卡片張數。「其他」只能改說明，「待補資料」不列（Q36）。
  用量下面是「待處理的建議」（第 5 步，見下）。
- 自動建議新增分類或標籤（#133 第 5 步，2026-12-11 使用者同意 Q38～Q44，`src/core/suggest.ts`、`src/inbox/taxonomy-suggest.ts`）：
  分類模型與整理模型的結構化輸出多一個必填的 `suggest {name, hint, reason}`，清單裡沒有合適的才填（沒有時三個空字串）；提示寫明
  寬度原則，並列出正在累積的建議名稱請模型照抄（Q39）。資料不足（待補資料）時不採用分類的建議。分類寫進 Notion、卡片建好讀回之後才記
  （`taxonomy_suggestions`、`taxonomy_suggestion_items`，schema v24）；名稱只差空白、全半形、大小寫的算同一個（`suggestKey`），
  分類算分享（收件匣頁面），標籤算卡片。門檻是設定 `GLEANER_SUGGEST_THRESHOLD`（2～100，預設 10，分類與標籤共用，Q40）。
  到門檻時 alarm（沒寫事件的那次）請分類模型挑一對合併候選（給分類樹與每項的卡片張數，找不到可以不挑，Q41），送一則靜音通知：
  名稱、說明、理由、累積的標題、原本的分類、用量與合併候選；按鈕第一列「建議新增、建議合併、取消」，建議按的加「👉」（用量 80% 起
  改建議合併，100% 時「建議新增（已滿）」只說明原因），第二列是打開管理畫面「分類」分頁的 Mini App 按鈕（網址在部署通知或打開
  管理畫面時記下，meta `worker_origin`；還不知道時不放，Q42）。按鈕同步認領、背景處理（Q43）：新增走
  `TaxonomyJobs.startAdopt`（分類樹加上它、Notion 加選項，工作直接從「改頁面」開始：分類是累積到的收件匣頁面與 `organized`
  裡由它們建的卡片，還是建議時的分類才改；標籤是累積到的卡片，加上新標籤、只有「其他」時拿掉「其他」；新標籤放在「自動建議」分組；
  全部復原時拿掉它並把頁面改回去）；合併先顯示確認（張數），確認後走既有的合併工作，建議留著、重新挑候選；取消後同一個名稱從 0 開始。
  同時只跑一個修改，前一個沒做完時按下的新增或合併等它做完。管理畫面的「待處理的建議」列出到門檻的（可以改名稱與說明再新增）
  與收合的「累積中」（只能看，Q44）；`POST /app/api/taxonomy` 的 `{kind: "suggestion", id, action, name?, hint?}`。
- 身分（`src/miniapp/auth.ts`）：依 Telegram 官方文件驗證 initData 的 HMAC 簽章（金鑰由 Bot token 推導），`auth_date`
  在 24 小時內、`user.id` 是 `TELEGRAM_ALLOWED_USER_ID` 才回資料；其他一律 401，log 只記原因（`miniapp_denied`）。
  官方文件沒寫清楚 `signature` 欄位要不要放進簽章內容，兩種都接受（都要 Bot token 才算得出來）。
- 資料（`src/inbox/dashboard.ts`，InboxDO `dashboard()`）：狀態與用量沿用 `/status`、`/usage` 的計算（`Replies.statusFor`、
  `usageInput`），畫面和指令看到的數字一樣；每次打開會檢查一次 Notion（同 `/status`）。用量圖表是最近 30 天與 12 個月
  （`usageSeries`，算法同 `/usage history`）。唯讀的設定由 Worker 從環境變數整理（`settingGroups`），只放開關、數字與「有沒有設定」，
  不放金鑰、token 或資料庫 ID 的值；可以改的設定由 InboxDO 回傳（`editable`：目前的值、部署設定的值與來源）。
- 前端（`src/miniapp/ui`）：Preact（2026-12-08 使用者同意新增前端依賴），顏色跟著 Telegram 主題。`npm run build:miniapp`
  用 esbuild 打包成 `src/miniapp/bundle.generated.ts` 並提交：Worker 直接 import，部署與部署按鈕都不需要另外的建置步驟；
  CI 檢查產物和原始碼一致（`npm run build:miniapp -- --check`）。
- 入口：擁有者在 @BotFather 把 Bot 的選單按鈕設成 `https://<Worker 網址>/app`（安裝文件第 9 步）。Worker 不呼叫
  `setChatMenuButton`，不動正式 Bot 的設定。

### 遠端 MCP（#133 第 4 步，2026-12-11 使用者同意 Q45～Q50）

本機的 Claude Code 經 Gleaner 自己的遠端 MCP 讀分類樹、提出修改。這也是
[Notion 替代品](research/storage-alternatives.md) 驗證順序的第一步：之後換儲存平台時，Agent 的用法不用變。

- 協定（`src/core/mcp.ts`）：自己寫的精簡版，只有工具；無狀態，`POST /mcp` 回 `application/json`，GET 與 DELETE 回 405。
  同時支援 2026-07-28（每個請求帶 `_meta` 與 `MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name` 標頭，檢查不一致回 400／-32020，
  `server/discover`）與舊版的 `initialize`（2025-11-25、2025-06-18、2025-03-26），因為官方文件沒寫 Claude Code 先用哪一版。
  瀏覽器送來的 `Origin` 不是 Worker 自己時回 403。沒有加 `agents` 套件（Q47）。
- 工具（`src/core/agent-tools.ts`，Q45）：`get_taxonomy`（分類樹、說明、分組、卡片張數、Notion 選項用量、等同意的提案數）、
  `list_cards`（某個分類或標籤的卡片：標題、Notion 連結；用 VaultDO 已匯出的卡片 `labelCards()`，更新時機同上，沒有 Obsidian
  同步時回錯誤說明）、`propose_change`（一次一項，種類同管理畫面的修改，要寫理由）、`get_proposal`、
  `clear_undo`（#216：用來源 Key 或分享的網址，提出清掉來源的「已復原」紀錄；來源不存在或沒被復原過直接回錯誤）。用法錯誤回 `isError` 的結果，
  讓模型看得到原因。
- 不經過 Notion 的讀取工具（2026-12-19，[Notion 替代品](research/storage-alternatives.md) 驗證順序第 1 步）：
  `find_cards`（和 `/find` 相同的 `similarCards(…, { keywords: true })`，回 Notion 連結、原文網址、相似度、是否命中關鍵字與符合的小節，
  第一名偏低時 `weak: true`；每次一個 Workers AI 嵌入，熔斷時只用關鍵字找並回 `keywordOnly: true`，匯出沒開時回錯誤說明）、
  `get_card`（VaultDO `cardBody()`：匯出時存下的欄位與 Markdown 內文，不含逐字稿，超過 3 萬字元截斷）、
  `get_status`（和 `/status` 相同的文字，`Replies.statusNow()`，會檢查一次 Notion 連線）。
- `reread_card`（ADR 0009，Q65；`src/inbox/card-reread.ts`）：重新整理舊卡片前，讀卡片的欄位、內文與收合區塊（逐字稿、畫面描述），
  並照收件時的路重抓「來源網址」（網站或專門處理器；拒絕或在黑名單時改問 Exa；YouTube 字幕、Threads 全文向 Exa 補讀）。
  收件時給模型的內容截在 12,000 字，這裡要完整原文：向 Exa 要最多 3 萬字，網頁正文被截斷的長文章也向 Exa 要全文。
  Exa 金鑰留在 Worker，每次一樣記進 `/usage` 的 `exa_pages`，金鑰失效或額度用完時照常暫停；不改卡片、不記網域的拒絕次數。
  一次最多抓 4 個網址（Workers 的 subrequest 上限），其餘回 `nextFrom` 讓 Agent 再呼叫。
- 登入（`src/mcp/routes.ts`、`src/inbox/agent-access.ts`，Q46、Q47、Q49）：OAuth 用 `@cloudflare/workers-oauth-provider` 1.4.0
  （2026-12-11 使用者同意新增依賴），資料（client、grant、token 的雜湊，props 加密）存在 KV `OAUTH_KV`（第一次部署時 Wrangler 自動建立；
  沒有綁定時這些路徑回 503）。程式自己註冊（DCR）、PKCE S256。`/authorize` 是 Gleaner 自己的頁面：顯示程式名稱（程式自己填的）、
  存取權送到哪個主機（送到本機時加警告）與 4 位數代碼，Bot 同時傳一則附「允許」「拒絕」的訊息；頁面每 2 秒查一次狀態，
  允許後完成登入、拒絕時轉回程式並帶 `access_denied`。10 分鐘內沒按就過期；同時等按的最多 3 個、24 小時內最多 20 次，避免有人
  一直開登入頁洗訊息。使用者只有一位，grant 的 userId 固定是 `owner`。存取權 1 小時，refresh token 連續 30 天沒用就失效。
  管理畫面「設定」分頁的「已連線的 Agent」列出 grant（`GET /app/api/agents`），可以撤銷或取名（`POST /app/api/agents`
  的 `{action: "revoke", id}`、`{action: "rename", id, name}`）。程式自己報的名稱常常一樣（例如兩台電腦都是「Claude Code」），
  使用者取的名稱（最多 40 字，空的就拿掉）存在 `OAUTH_KV` 的 `gleaner-agent-name:<grant id>`，和 OAuth 套件的
  `client:`、`grant:`、`token:` 前綴分開；只能替目前存在的 grant 取名（直接讀 `grant:owner:<id>`，不靠清單），撤銷時一起刪。
  清單用 KV 的 list，剛登入的 grant 大約 1 分鐘內才列得出來，畫面上有說明。
- 授權保險與診斷（`src/core/mcp-grant.ts`，2026-12-13 使用者同意）：2026-12-11 有一次登入後 grant 從 KV 消失，
  Workers Logs 顯示期間沒有撤銷，也沒有第二次換 token。最可能的原因：OAuth 套件登入時先寫一筆 10 分鐘的暫時 grant，
  1～2 秒後換 token 再寫 30 天的版本，KV 卻留下前一筆（推論，沒有重現；同期另外 3 次登入都正常）。
  - 診斷：每次 `POST /oauth/token` 記 `oauth_token`（種類 `authorization_code`／`refresh_token`／`revocation`、狀態碼、
    grant ID 前 4 碼，不記 token）；`mcp_login_completed` 也記 grant ID 前 4 碼。OAuth 套件自己的錯誤 log（`OAuth error response`）照舊。
  - 保險：換 token 成功後，Worker 請 InboxDO 在 2 分鐘後檢查（等 KV 讀取快取過去；記在 meta `mcp_grant_checks`，最多 20 筆）。
    alarm 讀那筆 grant 與 KV 列出的到期時間：
    - 資料是正式版本、期限比應有的短 1 小時以上：用應有的期限（同 OAuth 套件：`max(expiresAt, now + 65)`）連同 metadata 重寫。
    - 還是暫時版本（留著授權碼的 `authCodeWrappedKey`；換 token 後 OAuth 套件會刪掉它，但 `authCodeId` 會留著）或已經不見：救不回來（換 token 的結果只在那次回應裡，Gleaner 不另存 refresh token），
      Bot 傳一則請使用者重新登入。
    - 這段期間撤銷的（管理畫面或程式用撤銷端點）不檢查。
- 提案（`src/inbox/agent-access.ts`，Q48）：`propose_change` 先用目前的分類樹檢查一次，套不上就直接回錯誤；可以的記成
  `agent_proposals` 的「等同意」（最多 20 個），alarm 送一則通知附「同意」「拒絕」與打開「分類」分頁的按鈕。管理畫面的
  「待處理的建議」也列出（`POST /app/api/taxonomy` 的 `{kind: "proposal", id, action}`）。按「同意」同步認領，alarm 再用
  `InboxDO.taxonomyAction(edit, "agent:<編號>")` 套用（和使用者自己在管理畫面改的流程相同，改名、合併、刪除可以全部復原；
  前一個修改還在跑時等它做完）；套用時分類樹已經改了、套不上就記「套用失敗」與原因。結果寫回同一則通知。
  `clear_undo` 的提案也記在 `agent_proposals`（`edit` 是 `{kind: "clearUndo", key, title}`），通知與同意流程相同、不附用量；
  同意後不等分類樹的修改，`Organize.clearUndo(key)` 刪掉這個來源已復原的 `organized` 紀錄、整理狀態改成 `done` 並重新打開回覆
  （「已復原」那行與「重新整理」按鈕拿掉）。之後再分享：收件匣頁面已刪就建新頁面並排入併入（`enqueueReshare`），
  依卡片的「來源Key」找到 Agent 整理好的卡片；同意前使用者已經按了「重新整理」時記「套用失敗」並說明。
  收件匣頁面還在（Agent 還沒整理，2026-12-17 驗收 E5）：同意時先把頁面的 Status 改回「待整理」，再照「重新整理」的做法
  強制重新分類、整理成卡片；不改的話頁面一直標著「不自動整理」，再分享只會略過。改 Notion 失敗時記「套用失敗」、紀錄不動。
- Telegram 的「允許」「拒絕」「同意」（2026-12-12 使用者要求）：按下時同步認領（連按只有一次成功），通知的 `notice` 先記
  `pressing`，立刻把同一則訊息的按鈕換成一顆「⏳ 允許中…」「⏳ 拒絕中…」「⏳ 套用中…」（其他按鈕收掉、文字不變），
  再回應 Telegram，不顯示提示；改完（或改不了）才把 `notice` 改成 `pending` 排 alarm 送結果，所以結果不會被「處理中」蓋回去。
  「處理中」按鈕（`<mcp|proposal>:busy:<編號>`）按下沒有作用；同意後套用期間通知也保留這顆按鈕。

## 5. 決定紀錄與待確認事項

2026-11-24 使用者的決定：

| # | 事項 | 決定 | 還要確認 |
|---|---|---|---|
| 1 | 階段 (a) 儲存 | Durable Object 內建 SQLite；D1 為備案（見 3.1） | — |
| 2 | 憑證 | 放在 repo 外的 `<專案資料夾>\secrets\gleaner.env`，由使用者自己填寫（見第 6 節） | 測試用 Notion 資料庫「Gleaner 測試收件匣」已於 2026-11-24 建立（workspace 最上層私人頁面，欄位同正式收件匣、不含公式欄）；data source ID 由使用者填進憑證檔，並在 Notion 把它連到 Gleaner 用的 integration。舊的「TEST Cloudflare 遷移驗收 20261113（暫時）」保留不動 |
| 3 | Telegram Bot | 沿用正式 Bot，不另建新 Bot | 切換計畫（見第 7 節） |
| 4 | LLM 費用 | 分類預設用 Claude Opus 5.5，失敗時用免費的 Workers AI；每月上限 US$100，到上限只用免費模型（2026-11-29） | — |
| 5 | Notion／大型媒體 | Notion 是免費 workspace；大型檔案存 R2；使用者同意啟用 R2 subscription | 實際啟用在階段 (c) 由使用者在 Dashboard 操作；儲存上限由程式控制 |
| 6 | Obsidian | 整理好的卡片由 Claude Code 寫進 Notion，Worker 匯出到 R2、Obsidian 經 Remotely Save 同步（見 3.5；ADR 0002 取代 ADR 0001，ADR 0004 改為由 Worker 匯出） | 2026-11-30 定案：卡片格式、Notion 卡片資料庫欄位、Remotely Save 經 R2 同步到手機（見 3.5，ADR 0003） |

## 6. 憑證放置位置

**已決定（2026-11-24）：本機憑證放在 repository 外。**

- 位置：`<專案資料夾>\secrets\gleaner.env`，與 `repo\`、`worktrees\` 同一層，不屬於任何 Git repository。
  由使用者自己建立與填寫；變數名稱見 [.env.example](../.env.example)。
- 理由：`.gitignore` 只能擋一般的 `git add`。放在 repo 外，`git add -f`、打包或複製 repo、掃描 repo 的工具都碰不到；
  所有 worktree 也共用同一個路徑。
- Agent 不讀取、不輸出、不複製這個檔案；只由啟動腳本在執行時載入成環境變數。
- repo 與 worktree 內都不放 `.env`／`.dev.vars`。`.gitignore` 仍保留這些規則作為第二道防線
  （`git check-ignore` 與 `git add -A --dry-run` 已確認會被忽略）。
- 不要把 Cloudflare 帳號的 API token 放進這個檔案；Wrangler 以 `wrangler login` 登入。

本機 `wrangler dev` 的做法（2026-11-24 以 Wrangler 4.167.0 確認）：

- `scripts/dev.ts` 檢查憑證檔在 repo 外、repo 根目錄沒有 `.dev.vars`／`.env`，只列出已填與缺少的**變數名稱**，
  再執行 `wrangler dev --env-file <憑證檔>`。`--env-file` 出現在 4.167.0 的 `wrangler dev --help`；
  Cloudflare 的指令文件頁 dev 段落沒有列出它（其他指令有），所以升級 Wrangler 後要重新確認。
- `wrangler.jsonc` 的 `secrets.required` 只列收件必要的 4 個變數：部署按鈕會把列出的每一項當成必填（#54），所以
  選用的 `ANTHROPIC_API_KEY`、`YOUTUBE_API_KEY`、`EXA_API_KEY`、`GEMINI_API_KEY`、`OPENAI_API_KEY`、`GLEANER_USAGE_TOKEN`、`GLEANER_USAGE_ACCOUNT_ID`、同步用的 `GLEANER_VAULT_KEY` 與
  `TELEGRAM_WEBHOOK_SECRET`（沒設定時由 Bot token 以 HMAC-SHA256 推導，`src/config.ts` 的 `webhookSecret`）不列。
  依 Wrangler 原始碼，有這個設定時只載入列出的名稱，其餘環境變數不會進入 Worker 的 `env`；所以 `scripts/dev.ts` 產生暫時的
  `wrangler.dev.json`，把憑證檔裡有填的 `TELEGRAM_WEBHOOK_SECRET` 與選用 secret 加進清單，並把 `GLEANER_AUTO_WEBHOOK`
  設成 `0`（`tools/deploy/config.ts` 的 `devWrangler`）。
- 腳本把 Wrangler 的全域設定（`XDG_CONFIG_HOME`）、dev registry（`WRANGLER_REGISTRY_PATH`）與 log
  （`WRANGLER_LOG_PATH`）導到專案內被 Git 忽略的 `.wrangler\`，並設 `WRANGLER_SEND_METRICS=false`，
  避免寫入使用者設定資料夾。這些只設定在腳本的程序，不改使用者或系統環境變數。
- 只檢查名稱：`node scripts/dev.ts --check-only`。
- 注意：有 `secrets.required` 時 Wrangler 也會讀程序環境中同名的變數（啟動畫面顯示 `Using secrets defined in process.env`）。
  不要在使用者或系統環境變數設定這些名稱，以免和憑證檔衝突（兩者誰優先未確認）。

本機驗收模式（2026-11-24）：`node scripts/dev.ts --acceptance --acceptance-data-source <測試 data source ID>`。

- 關掉 Telegram（不發回覆與通知）；Notion 只寫入參數指定的測試 data source，不使用憑證檔裡的 `NOTION_INBOX_DATA_SOURCE_ID`；
  憑證檔裡只會用到 `NOTION_TOKEN`。設定不完整時 Worker 拒絕啟動，不退回正式設定（`src/config.ts` 的 `runtimeEnv`）。
- 合成更新用 `node scripts/send-update.mjs --port <埠> --update <n> --text "<文字>"` 送進本機 Worker，
  使用本機專用的假擁有者 ID 與假 webhook secret；`--snapshot` 讀 `/__dev/config` 與 `/__dev/inbox` 的狀態。
  在 Git Bash 送 `/status` 這類以 `/` 開頭的文字時要設 `MSYS_NO_PATHCONV=1`，否則會被轉成 Windows 路徑。
- 部署的 Worker 沒有 `GLEANER_DEV_ROUTES` 與 `GLEANER_ACCEPTANCE`，所以不會進入這個模式。
- 分類樹的改名、合併、刪除（#133 第 2c 步 Q23）：加 `--acceptance-cards-data-source <測試卡片>`（不加 `--auto-organize`
  時只接測試卡片資料庫，不自動整理、不花 Claude 額度），用 `/__dev/taxonomy` 操作：`GET` 讀分類樹與工作紀錄，`POST` 收和管理 API
  相同的 JSON（`{kind, name, to|into}`、`{kind: "undo", job}`）。這個入口只在驗收模式開放（管理 API 要 Telegram 簽章，驗收模式關掉了
  Telegram）；驗收模式不發 Telegram 通知，結果看 `GET` 的 `jobs`。`POST {"kind": "sync"}` 馬上跑一次第 2d 步的檢查（平常由排程每 15 分鐘做），
  回傳改名數、排的工作與待處理事項。

部署時設定 Cloudflare secret：`wrangler deploy --secrets-file <外部檔案路徑>` 或 `wrangler secret bulk`，
兩者接受 `.env` 格式；部署需要使用者授權。

**驗證紀錄**：第一版腳本改用 `CLOUDFLARE_INCLUDE_PROCESS_ENV=true`，以假值檔實測可讓 Worker 讀到變數、
輸出與 log 沒有出現假值；但它把整個程序環境（例如 PATH、其他工具的變數）都交給 Worker，
而且 Wrangler 寫入了使用者設定資料夾（`metrics.json` 的 `bannerLastShown`、dev registry 檔），因此改成上述做法。
改版腳本已以假值檔實測（2026-11-24）：Worker 只拿到 5 個變數與 `GLEANER_DEV_ROUTES`，輸出與 log 沒有假值，
使用者設定資料夾 `%APPDATA%\xdg.config\.wrangler` 前後沒有變動。開發測試一律使用假的 Telegram／Notion，不需要真憑證。

## 7. 沿用正式 Bot 的切換方式

沿用正式 Bot 代表一個限制：Telegram 設定 webhook 後，舊 Bot 的 `getUpdates` 輪詢就會失效，兩者不能同時運作。
使用者已同意（2026-11-24）：測試與切換期間，Bot 可以暫時無法使用。所以正式 Bot 的真實測試改在
「測試視窗」裡做，不必等到最後才第一次用真的 Telegram。驗證分成三層：

1. 本機 workerd＋假的 Telegram／Notion：涵蓋第 1 節所有行為與故障情境。
2. 真實 Notion 測試 data source：Worker 以 Telegram 更新的合成資料寫入，驗證建頁、追加與讀回。
3. 測試視窗（每次都要使用者事先同意並在場）：確認舊 Bot 沒有待處理項目 → 停止舊 Bot →
   `setWebhook`（帶 secret token，Worker 只寫測試 data source）→ 使用者轉傳測試分享（含重複轉傳）→
   讀回 Notion 與回覆 → 回滾：`deleteWebhook`（`drop_pending_updates=false`，保留未處理的更新）→
   重新啟動舊 Bot。視窗期間 Bot 不收正式素材；使用者轉傳的內容會留在 Telegram，視窗結束後再轉傳一次即可。
4. 正式切換：測試視窗全部通過後，同樣步驟改指向正式收件匣，不再回滾到舊 Bot（舊 Bot 保留為回滾手段，
   直到使用者確認新系統穩定）。

測試視窗的逐步做法、誰執行哪一步與回滾方式見 [正式 Bot 測試視窗](runbooks/bot-test-window.md)。
部署用 `scripts/deploy.ts`（`npm run deploy`，從憑證檔上傳 6 個變數，收件匣 `NOTION_INBOX_DATA_SOURCE_ID` 與卡片資料庫 `NOTION_CARDS_DATA_SOURCE_ID` 由設定檔或參數指定，舊名稱 `NOTION_DATA_SOURCE_ID` 用同一個值一起上傳給回退用；`GLEANER_VAULT_KEY` 另用 `scripts/vault-key.ts` 設定；回退用 `--rollback`，見 [回退](runbooks/rollback.zh-TW.md)），webhook 用 `scripts/telegram-webhook.ts`
（只由使用者執行），webhook secret 用 `scripts/new-webhook-secret.ts` 產生。

舊 SQLite 的資料不搬移：新系統以 Notion 頁面上的 `Key` 找到既有頁面並繼續追加，舊的完成紀錄留在舊資料庫。
切換的每一步都需要使用者明確授權。
