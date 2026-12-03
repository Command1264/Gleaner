# Telegram → Notion：Workers + D1 資料搬移與切換設計

規劃日期：2026-11-09。狀態：**設計稿，尚未建立雲端資源、匯出真實資料、上傳、部署、設定 webhook 或搬移憑證。**

本文件依據 `src/store.mjs`、`inbox.mjs`、`runtime.mjs`、`api.mjs`、`backup.mjs`、`lifecycle.mjs`、`urls.mjs` 與離線測試撰寫。未讀取 `.env`、現用 SQLite 或私人訊息。真實資料筆數、既有待處理狀態與雲端帳號均未核對。Cloudflare 配額及平台功能以另份平台評估及實作時官方文件為準；本設計不假設需要付費服務。

## 1. 目標與不可改變的行為

將 Windows 常駐 Node.js 程式改為 Workers 接收 Telegram webhook，D1 保存工作與回覆狀態，獨立排程服務處理到期工作。仍限定同一個 bot、同一位 owner 的私人聊天、同一個已綁定的 Notion **TEST data source**，不是切換到正式 Notion 資料庫。

| 不變條件 | 驗收方式 |
|---|---|
| 一則 Telegram 原訊息只對應一筆 messages、一筆聚合 replies | 重送、並行送達、重新啟動後列數不變 |
| 回覆必須串回原 message_id，不可用 update_id，也不可退回非串接發送 | mock 請求與 DB 關聯核對 |
| 初次 sendMessage 結果不明時，不自動補發 | 狀態為 review；排程不能再 send |
| 已知 telegram_id 的狀態更新只 edit 同一則 | ID 永久保留；刪除／拒絕編輯不能改為新發送 |
| 相同 canonical URL 共用來源頁，每次新訊息仍保留各自備註與分享時間 | source key、page_id、events 全量對帳 |
| Notion 寫入不明時只查證，不盲目重播 | uncertain → 查 marker → done 或 review |
| 同來源後續事件不得越過任何未完成前序 | 保留 seq 與來源依賴檢查 |
| 不呼叫 AI、不啟用遠端標題查詢、不重命名既有 Notion 頁 | 無相關外部流量；本地標題測試通過 |
| 未授權使用者、群組、edited_message 等未知類型不留原文、不產生業務事件 | 安全過濾測試；只有最小接收分類 |

這是「持久接收、去重與保守處理不確定結果」，**不是跨 D1、Telegram、Notion 的 exactly-once 保證**。外部 API 沒有與 D1 共用交易；低流量也不會消除當機或回應遺失窗口。

## 2. 現行資料逐表契約

目前 SQLite `PRAGMA user_version=2`。原有欄位按原值搬移；不能以 D1 遷移版號覆蓋來源版號。雲端另有自己的 schema migration 記錄。

| 表 | 現有欄位與型別 | 鍵、關聯、搬移規則 |
|---|---|---|
| meta | key TEXT；value TEXT NOT NULL | key PK。所有 key/value 原字串保留，包括未知但合法的應用 key；不把 meta 當作放 token 的地方 |
| messages | id TEXT；raw_text TEXT；received_at TEXT；shared_at TEXT；chat_id INTEGER；kind TEXT，均必填 | id PK，格式 `chat_id:message_id`。kind 為 links/status/help/no_url。保留原文、ISO UTC 時間、聊天 ID；不重新擷取時間、不從 joined event 重建原文 |
| sources | key TEXT；canonical TEXT NOT NULL UNIQUE；page_id TEXT nullable | key PK，為 canonical UTF-8 的 SHA-256 小寫 hex。page_id 指向既有 Notion 頁，null 有意義，不能轉空字串或重新建立頁 |
| events | seq INTEGER；id TEXT NOT NULL UNIQUE；message_id TEXT；source_key TEXT；original_url TEXT；state TEXT default pending；attempts INTEGER default 0；next_at REAL default 0；reason TEXT nullable | seq PK AUTOINCREMENT；message_id → messages；source_key → sources；其餘非 nullable 欄位必填。id 為 `chat:message:訊息內來源序號`。seq、id、來源序號不能重新編號 |
| replies | message_id TEXT；chat_id INTEGER；text TEXT default 空字串；sent_text TEXT nullable；telegram_id INTEGER nullable；state TEXT default pending；attempts INTEGER default 0；next_at REAL default 0；grace_at REAL default 0；reason TEXT nullable | message_id PK/FK → messages。一則原訊息唯一聚合回覆。telegram_id 是 bot 已發出回覆 ID，不是原訊息 ID。text 是期望內容，sent_text 是已確認內容，兩者不可混為一欄 |
| outbox | id TEXT；chat_id INTEGER；text TEXT；state TEXT default pending；attempts INTEGER default 0；next_at REAL default 0 | id PK。舊版歷史資料，v2 不再用此表發送。保留 done/superseded 等原狀態；匯入不能重新啟用 legacy 發送器 |
| sqlite_sequence | name、seq | 保存 events 自增上限，即使大於目前 MAX(events.seq) 也保留。不能只以最大現存列替代；D1 實際還原方法需以合成資料驗證 |

現有 SQLite DDL 未用 CHECK 限定所有狀態。新 D1 schema 可加入防禦性約束，但若發現既有未知狀態、非法數字或不一致列，**中止啟用並報告，不默默捨棄或修正**。未知 meta key 不等同非法列。

### 2.1 重要 meta 與時間單位

| key / 資料 | 意義 | 搬移／啟用要求 |
|---|---|---|
| binding | JSON `{bot, owner, source}` | 原字串保留，亦解析驗證三者；source 是無連字號、小寫 ID。現行 bind 比對 JSON 字串，不可因重排屬性造成誤判或直接清除綁定 |
| offset | 最近完整提交之 polling batch 的最後 update_id + 1；空成功回應後為 0，跨世代可下降 | 原值保留作診斷，**不是 startup authority，也不可用於過濾 webhook**。本次修正維持 schema v2，沒有新增 meta key |
| notion_pause | Notion 全連線暫停至某時間 | epoch 秒字串，保留尚未到期的值；不可因部署將 429/529 暫停歸零 |
| telegram_pause | Telegram 全連線暫停至某時間 | epoch 秒字串；與個別 reply next_at 都必須滿足 |
| notion_preflight | 空字串／temporary／blocked | 保存供狀態說明；新 runtime 在未通過新一輪綁定、schema 檢查前不可寫 Notion |
| received_at / shared_at | ISO UTC 字串 | 原值保留，不本地時區化、不以匯入時間覆蓋 |
| next_at / grace_at | REAL，Unix epoch 秒，可能有小數 | 不轉成毫秒、不四捨五入。grace_at 原設計為接收後 15 秒；不因搬移重新開始 15 秒 |
| attempts | 非負整數 | 不在匯入、刷新內容、claim 或解鎖時偷偷重設 |

Telegram ID、message ID、update ID、seq 等必須在目前 JavaScript 安全整數範圍；以十進位字串作匯出封裝可避免工具轉型損失，匯入前再嚴格驗證為資料庫 INTEGER。禁止經試算表浮點或科學記號中轉。

已定案的本機長期閒置修正：PollCursor 是記憶體內的短效確認能力，啟動、空批次及錯誤恢復均從 offset 0 探測。只有前次 request 開始後一小時內，且 wall clock 與 monotonic clock 都有效，才沿用該批游標；時鐘回退也回 0。`ingestBatch` 把整批 messages/events/replies 與 offset 原子提交，接受目前回應中嚴格遞增但低於 requested offset 的序列，最後採該批最後 ID + 1；失效／重用 token、非遞增或 malformed batch 全部拒絕。舊單筆 `Inbox.ingest` 的 monotonic 行為只供相容／測試，runtime 不以它推進游標。這些本機游標時效資料不需要遷入 D1；messages.id 仍是業務去重權威。

### 2.2 URL 身分契約：不得趁搬家更改

保留目前 `canonicalize` 的 WHATWG URL 結果與每一筆已存 canonical。此函式只允許 http/https，拒絕 userinfo、空白／控制字元、長度超限；一般 URL 只移除 utm_*、fbclid、gclid、dclid、msclkid。遇 signature、sig、token、x-amz-*、x-goog-*、expires 等簽署參數就不移除 query。

不得額外排序 query、換掉百分比編碼、合併 www／行動版／短網址、移除 fragment、改 scheme、跟隨 redirect 或做影片 ID 正規化。現有 URL parser 可能本就有標準正規化；要求是保存現有輸出，不是宣稱輸入 URL 的所有位元組都不變。original_url 和 raw_text 分別保留原擷取字串與原訊息。

Workers 以 Web Crypto 實作同樣的 UTF-8 SHA-256；先用 fixtures 與 Windows 版本做逐字、逐 hash 差異測試。匯入時核對已存 key 與 canonical，但**不重新 canonicalize 舊資料覆寫**。若新版 parser 不同，應修正相容層，而不是建立第二個來源頁。

### 2.3 狀態機與重試預算

| 對象／狀態 | 自動可做的事 | 禁止行為 |
|---|---|---|
| event pending | 到期、無 pause、前序全 done、獲得 claim 後查頁與 marker；確認沒有既有 marker 才準備寫 | 越過同來源 blocked/review/uncertain 前序 |
| event uncertain | 查 source key 與 `inbox-event:<原 event.id>` marker；找到即 done，找不到持續有界查證，達上限轉 review | 因查不到一次就重做 create/append |
| event done | 保留，作去重和依賴完成依據 | 因重新部署、重送或搬移再次寫 |
| event blocked / review | 人工處理；對 uncertain/review 的重試須先人工確認外部不存在 | 自動清 attempts、改 pending |
| reply pending | 期望 text 非空、到期、pause 已過後執行。telegram_id null 為初次 send，已知 ID 為 edit | 使用 update_id 作 reply target |
| reply sending | crash 後初次 send 無 ID → review；已知 ID → pending edit；先解決仍在途的請求 | 把所有 sending 一律改 pending 並重發 |
| reply sent | sent_text 與新 text 不同時標 pending，仍編輯同 ID | 重新 sendMessage |
| reply review | 保留，人工核對未知初次發送；通用 retry-replies 不涵蓋此狀態 | 以「沒查到」為由自動補一則 |
| reply blocked | 人工重試相同目標，仍遵守初次／編輯區分 | 編輯失敗 fallback 到新發送 |
| reply suppressed | 歷史已完成但 reply ID 不明的隔離資料 | 恢復自動通知 |

目前 MAX_ATTEMPTS=12。event 的查證／工作 attempt 也計次；完成 event 不必清零。reply 成功 send/edit 才把連續失敗 attempts 歸零；停止前確知尚未送出的操作不消耗預算。backoff 保留現有指數上限 3600 秒加抖動，明確 Retry-After 優先。429/529 Notion pause、429 Telegram pause 必須原子寫入共享狀態。

現有 event 在預算邊界仍可能被選中的邏輯，實作雲端版時應明確「未獲新的嘗試預算不發送」，測試 11→12、12 已耗盡與人工重試；不得因不同 runtime 不知不覺增加預算。人工處理重置預算要有可核對的操作記錄。

## 3. D1 適配與新增運作資料

`node:sqlite` DatabaseSync、BEGIN IMMEDIATE callback、檔案 lock、Windows runId 控制檔都不能當作 D1 可直接使用的 API。保留業務純函式，另寫非同步 repository，將下列原子單位放入經驗證的 D1 batch／支援的交易介面，不能把多次 await 當成同一交易。

| 原子單位 | 必須一起成功／失敗 |
|---|---|
| 接收 | receipt 去重、messages 首次插入、sources 去重、events、replies；任一失敗不得回 2xx |
| claim | runtime 啟用版本確認、條件式取得租約／fence、記錄操作意圖與扣除對應預算 |
| Notion 成功 | claim/op 身分檢查、source.page_id、event done、待刷新聚合回覆標記 |
| Telegram 成功 | claim/op 身分檢查、telegram_id、sent_text、狀態、預算清零；若 text 已更新須保留下一次 edit |
| 限流／失敗 | 本工作 next_at/state/reason 與全域 pause；pause 使用 max，不能被較短舊結果縮短 |
| 切換／停止 | runtime generation 增加、接收／寫入開關及 lease 撤銷意圖。並不代表外部請求已取消 |

D1 batch 大小有平台限制，不能假設任意量匯入或多 URL 訊息都塞得進一次。一般接收要有 body 大小、entity 數量、URL 數量、SQL bind／statement 上限的實際測試。若合法訊息超過單批能力，採最小化持久 inbox payload＋receipt 的原子接收，再由可恢復、冪等的解析 job 分批展開；在展開完成前不能把部分 events 當整則完成。這種中間 payload 包含私人內容，也必須列入同一 D1 授權、匯出與回復契約。不得回 2xx 後才把尚未保存的訊息交給 waitUntil。

### 3.1 建議新增表／欄位（實作設計，不是已部署 schema）

| 表／欄位群組 | 關鍵欄位與約束 | 用途／匯出要求 |
|---|---|---|
| runtime_control | 固定 scope PK；mode disabled/receiving/active/draining；generation INTEGER；binding fingerprint；accept_enabled、write_enabled；updated_at | 每次 claim 比對 generation，所有操作 fail closed。fingerprint 不取代原 binding |
| update_receipts | bot_id、update_id、receipt_identity 的唯一鍵；classification；message_id nullable FK；received_at；committed_at；payload_digest nullable；processing_state | 支援亂序、重送及 crash 後恢復。合法訊息 receipt_identity 使用穩定 chat/message 身分；未知類型只存最小類別與必要去重鍵，不存原文 |
| ingest_payloads（僅超出單批時需要） | receipt FK；最小必要文字／entities／時間；parse_version、next_step、state | 原子保存後再展開；完整匯出。完成後的刪除／保留政策另訂，不在搬移時偷刪 |
| operation_attempts | operation_id PK；event/reply FK；kind create/append/send/edit；generation；fence；request_started_at；deadline_at；outcome prepared/in_flight/confirmed/rejected/unknown；payload_version | 保存外部副作用窗口。不得保存完整 API URL、token 或 API response body |
| execution_lease | scope PK；holder 隨機 ID；fence 遞增；expires_at；generation | 初版以一個全域執行租約簡化單人工作，webhook 接收不持有此鎖。若將來分 source/reply lease，須重新驗證競態 |
| replies 增補 | desired_version、sent_version；穩定 queue_seq 或 created_at + message_id | 避免舊 edit 回應蓋掉較新狀態；不能靠搬移後 rowid 排序 |
| migration_runs | migration_id PK；來源 schema/version、程式版本、建立時間、階段、驗證摘要、目標 binding、generation | 可中斷復原與稽核；不放原文、URLs、個別 hash 或任何 token |
| schema_migrations | version PK；checksum；applied_at | D1 自己的 schema 升級順序；與 Windows user_version 分開 |

update_id 不是 webhook 全域高水位。不能以 `update_id < offset` 或「小於已見最大值」捨棄新到達。Telegram 長期閒置後的 update_id 也不保證接續舊序列。訊息層最終以 messages.id 去重；同一 update_id 若對應不同合法 message identity 不可靜默丟棄，要保留並發出內部異常計數。同一 chat/message 重送但文字不同，保留第一次內容；edited_message 不在本次支援範圍。

### 3.2 Webhook：先安全核驗，先存再確認

1. 僅允許預定 POST 路徑、大小有界的 JSON；先核對 `X-Telegram-Bot-Api-Secret-Token`，不可把 secret 放網址／日誌。失敗拒絕，不能回成功假裝已接收。
2. 驗證 update_id、message_id、owner/from/chat 三者與 private chat；不得把外來 JSON 當指令執行。未知類型／未授權聊天的內容在記憶體篩除，只保存最小過濾 receipt，正常確認以免無限重送。
3. 合法訊息用條件 insert＋依賴 insert，於一個原子單位提交。並行相同 update/message 最多建立一次業務資料；不能讓來源存在但訊息／事件只寫了一半。
4. 確認 DB durable commit 後才回 2xx。commit 失敗、結果無法確認時回非 2xx；若實際已提交則後續重送走冪等路徑。2xx 網路回應遺失亦如此。
5. 回應不等待 Notion 或 Telegram 回覆操作。可用 waitUntil 加快已持久工作的處理，但它**不是可靠工作佇列或定時器**。
6. 先用 `max_connections=1` 降低同時送達，不把這當成排程／多部署互斥保證。

### 3.3 租約、fencing 與不確定結果

claim 不能先 SELECT 再無條件 UPDATE。使用附帶 mode/generation、state、next_at、lease 條件的 SQL 取得唯一 claim，檢查受影響列數並持有 operation_id/fence。批次內後續 mutation 也必須以成功 claim 為條件；零列 claim 不是整批自動 rollback，不能讓輸家也插入發送意圖。

在任何非冪等網路 call **之前**持久保存 event uncertain 或 reply sending 及 operation intent。DB 不確定是否提交時不可發 call。lease TTL 必須長於單次有界請求窗口並設安全餘量，必要時續租；排程每次最多處理小批到期工作，達執行預算就退出，下輪接手。

fence 可阻止舊執行者污染新的 DB 狀態，但 **Telegram／Notion 不認 D1 fence**。租約過期不能證明外部 request 沒送出，也不能授權第二次初始 send/create/append。失去 lease 的 event 留 uncertain，未知初次 reply 留 review；已知 ID 的 edit 需先處理前次在途狀態，避免舊內容晚到覆寫新內容。無法證明舊請求已結束時停止該項，不以 timeout 或取消訊號宣稱外部撤銷成功。

接收與聚合回覆更新可能並行。每個 edit 保存 payload_version，成功只更新該版 sent_text/sent_version；若 desired_version 已前進，仍維持 pending。舊 fence 結果可以保守記錄為需查證，不可直接把新工作標 done。

Notion `Key` 查詢若找到多頁必須 blocked，不能任選第一頁。marker 是同一 request 內的 toggle envelope，保留原 `inbox-event:<id>` 和完整 children；找到它才視為該事件已寫入。查不到可能是讀取延遲或回應不明，不能立即重寫。

## 4. 排程、效能與成本保護

採獨立、已驗證可用的 scheduled trigger／排程入口週期性執行到期工作。初版候選為每分鐘有界 sweep，具體免費支援與執行時間限制由平台核驗決定；若不支援，這是啟用阻擋，不自動訂購替代付費服務。Cron 延遲不等於遺失工作，D1 next_at 是權威。

| 項目 | 初版要求 |
|---|---|
| ready events | 索引 `(state,next_at,seq)` 與 `(source_key,seq,state)`；LIMIT 小批；同來源前序檢查不可全表掃描 |
| replies | `(state,next_at,queue_seq)`；按 message_id 讀該訊息 events；完成事件標記需刷新，不每次掃描所有歷史 replies |
| 租約／接收 | PK／唯一鍵點查與條件更新；空閒排程只查到期與控制資料 |
| marker 查證 | Notion children 分頁保留；必要時分批 checkpoint，不能因 pages 多就當作「不存在」 |
| 指標 | 接收／去重／拒絕計數、各狀態數、最老待處理年齡、429、未知結果、排程最後成功時間、D1 實際 read/write rows |
| 日誌 | 只允許代碼、耗時、匯總。禁記 raw_text、URLs、owner/chat ID 清單、response body、帶 token 的 Telegram URL、Webhook secret |
| 使用量 | 一次分享可能多 URL、多張來源頁、多次讀寫、重試、限流與編輯，不等於一次 Worker 或一列 D1 寫入 |

現有 Windows worker 約每 500ms 執行一次，`refreshReplies` 會掃描所有符合條件的歷史 links replies。不能原樣搬成雲端 loop：改為 indexed dirty-message queue 或具索引的 dirty/version 欄位，只有事件改變、grace 到期或 preflight 狀態需要更新時才排入。每次最多刷新／處理固定小批，剩餘由下輪排程繼續；同來源前序阻擋不應連帶阻擋其他來源。

按每分鐘排程，僅排程就約 1,440 次／日，並非只有使用者分享的十次；仍應以官方實際計價與量測核對，不由低使用量推論零風險。初版不引入 Queues、Durable Objects、R2、付費日誌或其他外加服務。耗盡配額／暫停服務時，接收不得先回 2xx 再丟資料；仍受 Telegram 保留期限與重試行為限制，不能承諾無限期可恢復。

## 5. 完整匯出、驗證、匯入契約

**現有 `cli export` 只是方便閱覽的 JSON，不能直接當作搬移檔。** 它只有 schemaVersion、exportedAt、messages、joined events、replies，沒有完整 sources、meta、legacy outbox、sqlite_sequence，也沒有一致快照與逆向搬移契約。

另做離線 export/import 工具，先用合成 DB 驗證。不連 production，不從 Store constructor 隱性執行 migration。正式搬移時：

1. 正常停止 Windows bot，停用該專案排程自動啟動並確認無其他同 token poller。核對 managed control、PID 狀態及 lock；僅刪 lock 不是停止。未知 PID／在途網路狀態就中止。
2. 正常停止會等待 poller／worker 完成；若強制停止，將 in-flight 列標成待查證而非擅自完成。記錄停止世代及最後游標。停止後才能取得最終搬移快照。
3. 使用 SQLite backup API 建立新檔，檢驗 integrity_check、foreign_key_check、user_version，生成獨立無 WAL 的備份。不能在寫入中只複製主 `.sqlite` 而忽略 WAL。現有 `backup.mjs` 可作基礎，不覆蓋既有備份。
4. 從唯讀一致快照輸出七張來源表、精確欄位型別、null、序號、所有 meta；以明確欄位名與穩定 PK 排序，保留來源 schema 與應用版本。記錄 rowid 排序只為產生穩定 replies queue_seq，不把 rowid 當業務 ID。
5. 匯出檔與 manifest 保存在已授權的本機專案備份目錄，不印內容到 chat／終端日誌、不加進 Git。為每張表生成筆數、狀態分布、最大 seq、逐欄完整性摘要。內容摘要採隨機本機驗證金鑰的 HMAC-SHA-256；金鑰只留本機，不入 D1 或公開報告。簡單 URL hash 可被猜測，不可當作去識別化保證。
6. 正式上傳前確認資料範圍和 Cloudflare 帳號／D1 名稱。SQL 必須參數化或由驗證過的 encoder 生成；原文不能變 SQL。先驗證容量、字串大小、FK、source hash、unique、ID 安全範圍、pause、state 與 reply 對應。
7. 匯入全新、空的 D1 namespace／資料庫，接收與外部寫入皆 disabled。使用固定 migration_id、chunk manifest 與可核對的 commit 記錄；不可遇衝突就 `INSERT OR REPLACE`。重試只續傳確認未提交的 chunk；不確定 chunk 先查驗。
8. 順序為 schema/control → messages → sources → events → replies → outbox → meta/序號 → 雲端附加 migration 資料。FK 保持有效；中途失敗整個 namespace 不可啟用，不刪來源來「重來」。大資料不要求一個巨大 transaction，但以末尾完成旗標阻止半套資料啟用。
9. 以穩定排序從 D1 讀回每欄到本機驗證程序，使用同一本機 HMAC 金鑰比較。所有列、所有欄位都一致才算成功，抽樣只補充，不取代全量。驗證程序不得將私人資料或 hash 貼入聊天。
10. 核對 `sqlite_sequence` 或等價 next-seq allocator，確保下一事件大於已用上限。若 D1 不允許可靠還原該內部表，使用獨立 sequence allocator，保留舊 seq 的嚴格單調性，逆向時還原 SQLite 上限；先通過並行分配測試。

**必查 assertions：** FK 無孤兒；messages/replies 一對一符合原快照；所有 event.id/seq/page_id/telegram_id 未變；已完成未降級；所有 review/suppressed 未啟用；attempts/next_at/grace_at/pause 原值相等；binding 相同；URL key 相同；schema 完成旗標、快照摘要與程式版本相符。對合法 v2 資料，不能用「到期」為由改掉 next_at 再宣稱逐欄一致。

### 舊 v1 備份的特殊限制

若來源真實 user_version < 2，先在副本執行現有原子 migration 並完整測試，再產生 v2 快照。v1 從未保存 Telegram reply ID，連 pending/attempts=0 都可能是「已發出但尚未記錄」。已完成歷史轉 suppressed，其他未知 ID 轉 review，outbox 未完成項轉 superseded；不得補造 ID 或將其一律改 pending。這是舊資料可恢復性的既有限制，搬移不能補回不存在的收據。

## 6. 分階段執行與放行表

| 階段 | 要做的事 | 放行條件／產物 | 失敗停止點 |
|---|---|---|---|
| P0 規劃（現在） | 檢視程式與測試，訂資料、切換與回復契約 | 本文件及平台核驗，未接觸 live 資料 | 發現設計缺口先補計畫 |
| P1 離線開發 | async repository、webhook、排程、狀態機、完整雙向搬移工具 | mock 外部 API；合成 fixtures；既有測試＋新故障矩陣通過 | 不部署、不建立任何 token |
| P2 雲端空殼 | 經授權建立 Workers/D1，專屬 binding，receiver/writer disabled | 私人資料尚未上傳；僅合成資料測試；無正式 webhook | 登入／持續存取／配額不符就暫停 |
| P3 預檢 | 核對相同 bot/owner/Notion TEST source、schema、secret 配置與 scheduler | 只做允許的 check；遷移工具在合成資料雙向通過 | 不同 binding、權限或新條款需先處理 |
| P4 停本機 | 正常停止、停用該專案 Windows 自動啟動、查 lock/process/in-flight | 證明不再 polling／寫入；記錄 stop boundary | 仍運作／未知 request，禁止開始正式快照 |
| P5 快照與搬移 | 新一致備份、完整 export、空 D1 import、全量讀回驗證 | 計數、鍵、內容摘要、所有狀態及序號一致；原檔封存 | 一欄不一致或未知列狀態就不啟用 |
| P6 準備接收 | 遷移完成旗標；啟用只接收，排程 writer 保持關閉 | 最小 receipt 與業務資料原子提交路徑已驗證 | 不能 commit 就非 2xx，不假裝成功 |
| P7 切 webhook | 同 bot 設 HTTPS webhook、secret、allowed_updates message；`drop_pending_updates=false`、`max_connections=1` | getWebhookInfo 核對目標；本機仍停用；開始持久接收 | 結果不明先查 webhook 狀態，不盲重設或起 poller |
| P8 啟用處理 | 核對新到與舊 pending 去重，先 reconciliation，再正常有界處理 | 所有 uncertain 保守查證；已知 reply ID 只編輯；首筆受控訊息端到端通過 | 重複頁、未知 reply、積壓、失敗皆關閉 writer 保留接收 |
| P9 觀察驗收 | 核對一筆單 URL、一筆多 URL、同來源新備註、同訊息重送、重啟 | 不重複、正確時間、一次聚合回覆；scheduler 延後仍恢復；使用量有界 | 不刪本機備份，不取消回復路徑 |
| P10 收尾 | 回復演練、設定保留政策與操作說明 | 先在合成資料／隔離副本證明逆向可恢復；給使用者結果 | 刪舊資料、撤憑證、異地備份均非自動收尾 |

P7 後待送 Telegram 更新可能包含本機已存但尚未被確認的訊息。依 messages.id 去重，而不是以匯出 offset 截斷。順序亂到的不同訊息都要接收，events.seq 代表處理接收順序而不是聲稱絕對分享時間順序。需要顯示原分享時序時用 shared_at，不重新編號事件。

「影子」只限合成／mock，不同時用同 bot long polling，也不讓影子版寫 Notion 或送 Telegram。禁止負 offset、drop_pending_updates=true，或用取走更新的方式測試連線。短暫切換窗口仍受 Telegram 服務的待送保存期限限制，不能保證停機任意久都不漏訊息。

## 7. 回復方案：重要分界不是部署時間，而是是否已接收／寫出

| 情況 | 安全回復方法 | 絕對不可做 |
|---|---|---|
| 尚未收到任何新雲端更新、沒有任何雲端外部寫入 | 停／fence 雲端、確認所有 invocation 結束；如已設 webhook，以不丟 pending 的方式移除並驗證；核對原本機快照無落後後恢復修正版本機與排程 | 只看「沒測試成功」就假設雲端沒資料 |
| 雲端已持久接收但還沒 2xx | 仍把已 commit 資料視為要帶回的新狀態，因送達結果可能不確定；完整逆向匯出比較 | 假設 Telegram 必定會重送而丟掉 D1 |
| 雲端已回 2xx，即使還沒 Notion 寫入 | Telegram 可能不再重送。停止接收／writer、fence/drain，從完整最新 D1 逆向搬回新 SQLite，驗證後才恢復本機 | 直接從切換前 SQLite 啟動 |
| 雲端有 Notion 或 Telegram 寫入 | 同上，必須帶回 page_id、event markers 的對應、reply ID、sent_text、attempts、pauses、所有 uncertain/review 與 operation intent | 重建 sources、清空 replies、把不明狀態改 pending |
| 有未確認仍在執行的 request | 關閉新 claim，等待或證明終止；結果不明保持 uncertain/review。不能證明無晚到寫入就停止自動回復 | 認為 lease 過期或本機 timeout 等於遠端取消 |
| D1／最新快照／必要金鑰被刪除或失去存取 | 保留其他證據，人工核對 Telegram/Notion；明確揭露可能不可恢復 | 宣稱舊備份能補回已確認且未保留的更新 |

### 7.1 已切換後的完整逆向流程

1. 設 draining、停止新 claim，增加 generation，接收端切非 2xx；在已授權範圍移除 webhook 且 `drop_pending_updates=false`。新訊息留在 Telegram 待送，不啟動 getUpdates。
2. 等既有 invocation／外部請求結束，核對全部 operation intents。平台停用與 lease 撤銷都不能撤回已送 API。若無法判定某請求，將相關事件或初次回覆隔離，必要時人工查證；不能與本機同時處理該項。
3. 在無寫入的 D1 狀態完整匯出，包含原六張應用表、序號、receipt、未展開 payload、控制與遷移資料、operation intents、所有 cloud-only 待辦與 next_at。不能只匯出 messages 或 done 事件。
4. 把新雲端資料作為權威，匯入**新路徑**的 SQLite；原切換前備份只作比對。未展開 payload 先以相同 parser 展開一次，或讓具相容支援的本機程式恢復它；未處理前不能宣稱回復完成。雲端新增表保留在相容 schema／不可遺失的 companion archive，禁止舊 Store 因版號不同誤升級或拒絕後改用空 DB。
5. 規範轉換 sending：無 telegram_id → review，已知 ID → pending edit；uncertain 保留。將 cloud operation intent 對應到本機保守狀態，保留完整原始狀態及轉換報告。確認所有舊 request 已停止；否則不開本機 writer。
6. **Polling 回復不能盲設 offset=max(webhook update_id)+1。** 因 webhook 亂序可能還有更小的未送更新。採修正版的安全重新探測（不帶 offset／offset 0，不用負 offset），接收 Telegram 目前最早待送項，再由 messages.id 去重。原 offset 作稽核，不作略過未知更新的依據。新本機游標只在每批持久接收後按已測試規則前進。
7. 全量核對業務資料、cloud-only 待辦已被映射、binding、序號、reply IDs、pause、預算；啟動一個本機 process，確認無 webhook、無雲端排程 writer，先 reconciliation，再恢復自動啟動。保留 D1 不刪除至使用者另行決定。

逆向搬移與相容性工具必須在首次正式切換前完成，不可等故障才臨時設計。回復能力不是只把舊 SQLite 複製回去。

## 8. 驗收測試矩陣

| 測試 | 必須觀察到的結果 |
|---|---|
| SQLite v2 → D1 → 新 SQLite round trip | 所有原表逐欄一致；雲端新增狀態可無損保存／映射；序號與 null 不變 |
| v1 migration、已完成／未完成 unknown reply | suppressed/review，不補發；migration 失敗整體 rollback |
| 相同 update 並行 2 次；同 message 不同 update ID | 只有一筆原訊息、一組 events、一筆 reply |
| update ID 亂序、長期閒置後較小 ID、重複 ID 異常 | 不用 high-water 丟訊息；新訊息仍被保存，異常有界處理 |
| commit 前 crash；commit 後 2xx 前 crash；2xx 後工作 crash | 前者重送，後兩者由 receipt/job 恢復；不丟事件 |
| D1 batch 中途失敗、claim 零列、並行租約 | 全部或零接收；零列 claim 不發外部 call；只一個操作 owner |
| Notion 已接受但 response 遺失 | uncertain；查 marker 成功後 done；create/append 次數仍一次 |
| Notion marker 暫不可見、同 key 多頁、同來源前序 review | 不盲重播；後序不越過；獨立來源仍可工作 |
| Telegram send 已接受但 response／ID 持久化遺失 | review，不自動補發 |
| Telegram edit response 遺失、not modified、訊息刪除 | 重試同 ID；精確 no-op 可成功；刪除則 blocked，不 send |
| 過期 lease、舊 fence 回應、舊 edit 晚到 | 不覆蓋新版本；未知副作用隔離；不認為 fence 可撤銷外部 call |
| 429／529、next_at、grace_at、attempt 11/12、重啟 | pause 與預算不重置；沒有空轉 retry 或免費額度失控 |
| scheduler 中斷／重疊／延遲；waitUntil 被截斷 | 新一輪從 D1 恢復；不依賴記憶體 timer |
| 切換後 2xx 接收但未寫 Notion再 rollback | 新訊息在新本機 DB 中存在，可完成而不漏不重 |
| rollback 時仍在途與亂序 pending Telegram 更新 | 不同時開新 writer；不以 max update_id 略過小 ID |
| 私密資訊／未知類型／secret 錯誤／超大 body | 原文不入日誌；不授權不保存內容；正確拒絕且無副作用 |
| 長 URL、簽署 URL、fragment、UTF-16 entity、emoji | 既有 canonical/hash/原文一致，無錯誤截斷或額外網站查詢 |

既有測試是現行 Windows 版本的證據，**不是 D1 已通過的證據**。規劃階段只列新增驗收要求，不能把未實作的雲端測試標成通過。

## 9. 後續授權與資料流清單

以下是便於使用者一次確認「一般實作與搬移範圍」的清單，不代表已取得批准。持續存取／憑證／新安全設定仍依實際操作另行確認，不能用一段概括同意免除。

| 操作 | 資料／目的地／影響 | 授權邊界 |
|---|---|---|
| 離線實作與測試 | 本機專案程式、合成 DB | 不連外、不碰真實 token；包含雙向遷移工具 |
| 建立並部署 Workers＋D1 | 指定使用者 Cloudflare 帳號、具名新 Worker/D1；程式碼與 schema | 需明確允許部署與資源建立；不啟用付費方案或額外服務 |
| 登入、建立 API token／OAuth、持續存取 | 指定 Cloudflare 帳號及最小部署權限 | 屆時逐項確認；安全流程輸入，不能索取 token 貼在聊天 |
| 配置現有 Telegram/Notion token、Webhook secret | 指定 Worker secret storage，取得持續呼叫兩服務能力 | 明確操作時確認憑證用途與接收方；不寫 D1、Git、日誌或公開檔。新 secret 建立／存入也屬此範圍 |
| 搬真實 SQLite 資料到 D1 | 原訊息／備註、URLs（可能含私人參數）、時間、聊天及訊息 ID、Notion page IDs、回覆內容、狀態 | 使用者明確同意此資料送至該 Cloudflare D1 用於此私人 bot；若包含敏感類別須具體指出再確認，不宣稱全部非敏感 |
| 調整本機執行與 Telegram webhook | 停用該專案 Windows 自動啟動、停止 poller、設定指定 HTTPS webhook；不丟 pending | 需納入具體切換授權；不修改其他排程或安全設定 |
| 恢復既有對外行為與受控驗收 | 同 owner 私人 Telegram 回覆，同 Notion TEST source 寫分享原文／URLs／時間 | 明確限定收件者、資料與用途；驗收訊息須指定／使用者提供，不向其他人傳訊 |
| 故障回復至本機 | 完整最新 D1 匯出到指定本機專案備份目錄，恢復同 bot 與 TEST source | 預先明確批准目的地及資料範圍，可納入同一搬移授權；若未涵蓋則執行前詢問 |
| 異地備份／新服務／資料刪除 | 額外接收方或不可逆變更 | 不包含在本方案；確有需要時另行說明授權，不預設上傳 R2/Drive/Git |

正式授權前需填妥：Cloudflare 帳號與新資源名稱、同 bot/owner/TEST source 的安全核對結果、備份／逆向回復本機目的地、預定切換窗口、資料範圍及可接受延遲。此文件不列任何真實識別資料或秘密。

## 10. 最終交付標準

- 程式碼與版本化 schema、完整雙向搬移工具、可重跑的合成故障測試。
- 切換／回復操作表、已核驗的成功與停止閘門、未解決人工 review 清單（私人細節只在授權的本機檔）。
- 使用量與 scheduler 健康的實際驗證，不把免費額度或端到端 exactly-once 當承諾。
- 使用者只需要決定已具體列出的實作／部署／資料搬移範圍；必要的憑證持續存取確認仍在動作當時處理。
- 未通過全量驗證或無法證明舊執行者已停止，就不啟用新 writer；保留原備份與最新雲端狀態，不以清空資料來完成搬移。
