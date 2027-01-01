# Gleaner 平台能力查證

查證日期：2026-11-24；來源皆為官方文件，數字可能變動，實作前重新核對

標記說明：「未確認」＝官方頁面讀不到或頁面未載明。每項事實後附讀取的 URL（皆於 2026-11-24 讀取）。
注意：頁面內容由 WebFetch 的摘要模型擷取，引用數字實作前請回原頁核對。

## A. Telegram Bot API

### A1. setWebhook / getUpdates
- secret_token：1–256 字元，僅允許 `A-Z a-z 0-9 _ -`；每個 webhook 請求帶標頭 `X-Telegram-Bot-Api-Secret-Token`。
  來源：https://core.telegram.org/bots/api
- max_connections：範圍 1–100，預設 40。來源：同上
- 回非 2xx：官方寫「任何非 2XY 的 HTTP 狀態碼都會重試」，並「在合理次數後放棄」。
  具體次數與間隔文件未載明（未確認：次數、退避時間）。來源：同上
- 未確認 update 的保留：getUpdates 說明 updates「不會保留超過 24 小時」。
  這是 getUpdates 段落的敘述；webhook 模式重試的實際保留時間文件未明示。來源：同上
- webhook 啟用時不能用 getUpdates（"will not work if an outgoing webhook is set up"）。來源：同上
- 設計含意：Worker 必須快速回 2xx；處理需冪等（Telegram 可能重送）。

### A2. update_id
- 正整數，依序遞增，用途是忽略重複的 webhook 更新、或在亂序時還原順序。
- 若超過一週沒有新 update，下一個 update_id 會「隨機」選取，不再連續。→ 不可假設連號，只能用於去重與排序。
- 來源：https://core.telegram.org/bots/api

### A3. 檔案
| 項目 | 官方說法 | 來源 |
|---|---|---|
| getFile 下載上限 | 「目前 bot 可下載最大 20MB 的檔案」 | https://core.telegram.org/bots/api#getfile |
| 下載連結有效期 | 「保證至少 1 小時有效」 | 同上 |
| file_id | 僅註明為檔案識別碼；有效期限文件未載明（未確認）。官方提醒 getFile 不一定保留原檔名與 MIME，應在收到時自行保存 | 同上 |
| bot 上傳上限 | 「任何類型最大 50 MB」 | https://core.telegram.org/bots/faq |
| 本地 Bot API server | 可上傳至 2000 MB、下載不限大小（需自架 server，Workers 場景不適用） | https://core.telegram.org/bots/api |
- sendDocument 段落自身的大小描述本次未讀到（未確認，以 FAQ 的 50 MB 為準）。
- 設計含意：超過 20 MB 的轉傳影片無法經 getFile 下載，只能存 file_id／訊息連結並標記「未下載」。

### A4. Message 欄位
- `forward_origin`：轉傳訊息的原始來源資訊。
- `caption`（適用 photo、video、document、animation、audio、voice 等）與 `caption_entities`；純文字用 `text` 與 `entities`（URL、mention、bot_command 等）。
- `photo`：PhotoSize 陣列（多種尺寸）；`video`：Video 物件；`document`：Document 物件。
- 來源：https://core.telegram.org/bots/api
- 速率提醒：同一聊天約 1 則／秒；群組 20 則／分；批量約 30 則／秒。來源：https://core.telegram.org/bots/faq

### A5. 指令選單與按鈕（2026-12-03 查證）
- 來源：<https://core.telegram.org/bots/api>（BotCommand、InlineKeyboardButton）、<https://core.telegram.org/bots/features>（Commands）。
- 指令名稱 1～32 字元，只能用小寫英文、數字與底線；選單沒有子指令或參數的機制，官方建議指令要具體，不要靠參數。
- 從「/」清單選一個指令會直接送出，不會放進輸入框，所以選單裡的指令帶不了參數。
- 回覆下方的按鈕（inline keyboard）的 callback_data 是 1～64 bytes；編輯訊息時可以一併換按鈕。
- 文件沒有寫一則訊息最多幾個按鈕（本次讀到的範圍內）。

### A6. 靜音送出（2026-12-03 查證）
- 來源：<https://core.telegram.org/bots/api#sendmessage>。
- `sendMessage` 的 `disable_notification`（Boolean，選填）：訊息照常送達，使用者收到沒有聲音的通知。部署通知用（#124）。

### A7. Bot 的帳號名稱不能改（2026-12-14 查證）
- Bot 的帳號名稱（`@xxx_bot`）建立後不能改；顯示名稱、簡介、說明與頭像可以在 @BotFather 的 `/mybots` → Edit Bot 隨時改，
  不影響 token 與 webhook。要換帳號名稱只能 `/newbot` 建新 Bot（`/deletebot` 會釋出舊名稱）。
  來源：https://core.telegram.org/bots/features
- 有第三方文章說可以向 @BotSupport 申請，官方文件沒寫，未確認。
- 設計含意：換 Bot 等於換 token 與 webhook，步驟見安裝文件的「更換 Telegram Bot」。私人聊天的 chat ID 就是使用者 ID，
  換 Bot 後 `TELEGRAM_ALLOWED_USER_ID` 不必改。

## B. Cloudflare Workers Free

### B1. Workers Free 限制
| 項目 | Free 值 |
|---|---|
| 請求 | 100,000／日（UTC 午夜重置；超過回 Error 1027） |
| CPU time | 10 ms／HTTP 請求；10 ms／Cron Trigger |
| Subrequests | 50／invocation（內部服務呼叫上限 1,000） |
| Wall-clock | HTTP 請求只要 client 保持連線則無限制；Cron、DO alarm、Queue consumer 為 15 分鐘 |
| Cron Triggers | 5／帳號 |
| waitUntil() | response 送出（或 client 斷線）後最多再延長 30 秒 |
| 記憶體 | 128 MB／isolate |
| Workers 數量 | 100／帳號 |
- 來源：https://developers.cloudflare.com/workers/platform/limits/ （2026-12-23 再查：對外 50 次、內部服務 1,000 次分開列；
  Durable Object 每次請求的 CPU 是 30 秒，見 https://developers.cloudflare.com/durable-objects/platform/limits/ ）
- 設計含意：10 ms CPU 很緊；呼叫 LLM／Notion 為 I/O 等待不計 CPU，但 JSON 解析、圖片處理要注意。

### B2. Durable Objects
- Free 方案可用，且「只有 SQLite 儲存後端可用」；KV 後端需 Workers Paid。
- Free 額度（SQLite）：請求 100,000／日；duration 13,000 GB-s／日；rows read 500 萬／日；rows written 10 萬／日；儲存 5 GB（總計）。
- Alarms：每次 `setAlarm()` 算 1 row written；alarm 觸發計入請求數。超額後該類操作失敗，UTC 00:00 重置。
- 來源：https://developers.cloudflare.com/durable-objects/platform/pricing/ （2026-11-24 另由主 Agent 抽查，與上列一致）
- Alarm 重試：`alarm()` 丟出例外時自動重試，指數退避，從 2 秒開始，最多 6 次；只適用最近一次 `setAlarm()`。
  6 次用盡後，要再呼叫 `setAlarm()` 才會再執行；官方建議在 `alarm()` 內自行 catch 並重新排程。
  `alarmInfo` 提供 `retryCount` 與 `isRetry`。來源：https://developers.cloudflare.com/durable-objects/api/alarms/
- 官方用量可以從 GraphQL Analytics（`https://api.cloudflare.com/client/v4/graphql`，權杖需要 Account Analytics Read）查（2026-12-23 用後台登入狀態實測）：
  - `durableObjectsPeriodicGroups` 有每個物件每分鐘的 `rowsRead`、`rowsWritten`、`duration`、`activeTime`，沒有抽樣，延遲不到 15 分鐘；
    `duration` 等於 `activeTime` × 0.128。
  - 請求數（`durableObjectsInvocationsAdaptiveGroups`、`workersInvocationsAdaptive`）與 Workers AI（`aiInferenceAdaptiveGroups`）是抽樣資料集，
    沒辦法保證千分之一的準確度。沒找到 Workers Logs 的資料集。官方說明這些資料集不是計費依據。
  - 免費方案的限制（`settings` 節點，2026-12-24 用後台登入狀態查）：四種資料都是 `enabled`，一次最多查 32 天；
    前三種可查 90 天內，`aiInferenceAdaptiveGroups` 32 天內。只有 Account Analytics Read 的權杖讀得到四種資料
    （2026-12-24 使用者用 `scripts/check-usage-token.ts` 實測，#332）；同一個權杖讀不到 REST 的 Durable Object 清單（403）。
  - 速度（2026-12-24 同一次實測）：四種合併查詢 11.9 秒；`aiInferenceAdaptiveGroups` 單獨查超過 20 秒逾時，用後台登入狀態查同一天
    只要 1.5 秒。所以正式功能把它和其他三種分開查，逾時設 60 秒。最新資料晚 3 分鐘，另一次看到約 11 分鐘。
  - 不加分組就是整個帳號的合計，四種資料可以一次查完（約 360 字元）。2026-12-23 整天的合計和下表官方數字相同，
    只有 Worker 請求是 622 次：同一個帳號的其他 Worker 也算在內。
  - `durableObjectsInvocationsAdaptiveGroups` 有 `scriptName` 與 `namespaceId`，可以由 Worker 名稱找出它的 Durable Object 代號；
    兩種資料都有 `objectId`（64 個十六進位字元）與 `name`（例如 `inbox`），`durableObjectsPeriodicGroups` 沒有 `scriptName`。
    Worker 用 `idFromName("inbox").toString()` 對 `objectId` 認出自己；這個對應要部署後才能確認（對不上時只記 log，不核對）。
  - 排程（Cron Trigger）每次最多跑 15 分鐘、CPU 10 ms；`ctx.waitUntil` 的 30 秒限制官方只寫 HTTP 請求，排程沒有寫
    （https://developers.cloudflare.com/workers/platform/limits/ 、https://developers.cloudflare.com/workers/runtime-apis/context/ ，2026-12-24），
    所以官方用量在 `scheduled()` 裡直接等它做完。
  - 未確認：`setAlarm` 有沒有算進 `rowsWritten`。2026-12-22 的 LaneDO 跑 64 個工作（每個寫入、刪除一筆並 `setAlarm` 一次）只有 128 列，
    看起來沒有算，和定價頁不同。2026-12-24 起 Gleaner 不把 `setAlarm` 算進寫入，另外記次數（`usage` 表的 `do_alarms_set`，使用者同意），部署後用次數核對。
  - 2026-12-23 UTC 整日核對（2026-12-24 查）。13:04 後是正式版本 `63608e67`；整天混了前面的版本。Gleaner 對官方：

    | 項目 | 13:04 後 | 誤差 | 整天 | 誤差 |
    |---|---|---|---|---|
    | 讀取（列） | 464,950 對 465,003 | −0.011% | 1,366,778 對 1,368,907 | −0.16% |
    | 寫入（列，含 `setAlarm`） | 7,061 對 6,584 | +7.2% | 16,809 對 15,792 | +6.4% |
    | 執行時間（GB-s） | 620.3 對 625.0 | −0.75% | 816.1 對 1,047.2 | −22% |
    | DO 請求 | 895 對 899 | −0.45% | 1,808 對 1,834 | −1.4% |
    | Worker 請求 | 211 對 210 | +0.48% | 303 對 329 | −7.9% |
    | Neurons | 164.4 對 168.7 | −2.6% | 320.5 對 313.1 | +2.4% |

    寫入多的部分和「官方不含 `setAlarm`」相符：13:04 後 VaultDO 多 195 列，同時段 alarm 觸發 190 次；LaneDO 整天 86 個工作只有 172 列。
    InboxDO 多 235 列、alarm 只觸發 85 次，推測是重排 alarm，當時沒有記次數，不能證實。
  - 2026-12-23 UTC 00:06～01:04 實測對照（正式版本 `75ce1981`，Gleaner 自己的 `usage` 表對官方）：讀取 472,400 對 472,400 列，完全相同
    （官方另有 00:05 換版那一分鐘的 613 列）。寫入 4,368 對 4,109 列，多 259 列，和「官方不含 `setAlarm`」相符，但沒有另外的次數可以證實。
    還不準的：執行時間 93.2 對 155.9 GB-s（少 40%，對外請求的計時器沒取消，物件不能休眠，每次多約 20 秒，修正前的數字）；Workers AI 112.6 對 100.2 Neurons
    （Gemma 4 相同，bge-m3 9.9 對 6.0，Whisper 46.6 對 38.2）；Worker 請求 17 對 34 次。這幾項都不到每日額度的 1.3%。
  - 已知問題：Gleaner 自己算的執行時間每天比官方少約 4.5～4.7 GB-s（2026-12-27 查）。UTC 整日，Gleaner 對官方：

    | 日期 | 執行時間（GB-s） | 少算 | 誤差 | DO 請求 |
    |---|---|---|---|---|
    | 12/25 | 416.0 對 420.7 | 4.7 | −1.1% | 1,384 對 1,389 |
    | 12/26 | 172.2 對 176.8 | 4.5 | −2.56% | 1,210 對 1,217 |

    用量差 2.4 倍，少算的量幾乎相同，所以用量低的日子百分比會超過 2%。最可能是每次醒來都漏記一小段：`UsageMeter` 從進入點開始才計時，
    建構程式（初始化）不算；Workers 的時鐘只在 I/O 之後前進，純運算的時間也量不到
    （https://developers.cloudflare.com/workers/runtime-apis/performance/ ，2026-12-27；文件沒有另外說明 Durable Object）。平均每次請求約 0.03 秒。這是由兩天的比較與程式推論，各部分占多少沒有量。
    後台圖表分類別看，InboxDO 加 LaneDO、VaultDO 兩邊各少約 2～3 GB-s。用 Data Studio 查詢不是主因：12/26 查詢前後 16 分鐘，
    InboxDO 與 VaultDO 連同平常的工作合計只有 1.1 GB-s。12/24 少 10.6 GB-s，當天部署過多次，不列入比較。
    處理：不改程式（約每日額度的 0.04%，不影響熔斷）；#332 的核對照「差距小於 13 GB-s（每日額度 0.1%）不計」判定，
    12/26 算一致（2026-12-27 使用者同意）。差距明顯變大時要重新查原因。
  - 這些資料集包含同一個帳號的所有 Worker，對照時要用 `scriptName` 或 namespace 篩選；每日免費額度也是整個帳號共用，Gleaner 只算自己的。
- 執行時間（2026-12-23 查證與實測）：能休眠的閒置物件不計費；有沒到期的 `setTimeout`、沒做完的 I/O 或沒關的連線時不能休眠，閒置時間照樣計費
  （定價頁與 https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/ ）。`AbortSignal.timeout()` 的計時器不能取消，
  實測每次醒來都多計 20 秒（等於請求的期限），所以對外請求一律用 `src/http.ts` 的 `withDeadline`。
- 沒釋放的 RPC stub 也會擋住休眠（2026-12-29 實測，#332）。`env.MEDIA` 是遠端 RPC，`input()`、`transform()`、`output()`、`response()` 各回傳一個 stub；
  沒釋放時，同一個執行個體之後每次閒置都照樣計費，直到被移出記憶體（生命週期文件：不能休眠的物件閒置 70～140 秒後移除）。
  - 本機 workerd 對照（介面相同的假服務，閒置 20～25 秒後看物件還在不在記憶體）：沒釋放都還在，並出現「An RPC stub was not disposed properly」；
    成功、抽音訊、失敗後全部釋放，都已休眠。只回傳一般資料的 RPC 結果沒釋放不影響休眠。逾時的呼叫釋放後仍要等對方回應，這段時間還是不能休眠。
  - 正式環境 12/27 UTC：執行時間 239.2 對 331.1 GB-s（少算 92.0，−27.8%），其中超過 60 秒的閒置約 62 GB-s，其餘沒有逐筆對上。
    三天內這個警告只有兩次（12/27 18:50、12/28 00:41），都在閒置不休眠的那兩段開頭；18:50 的分享抽過 3 張畫面。
    12/25 14:42 也抽過畫面，當天只少算 4.7，表示不是每次都會發生；推測和垃圾回收的時機有關，沒有證實。
  - 處理：`src/reader.ts` 的 `extract` 用完全部釋放。部署後要重新核對用量才能確認正式環境的效果。
- Workers AI 計費單位（同日實測）：Whisper 照實際秒數（49.0893125 秒 38.151 Neurons，沒有最低一分鐘）；bge-m3 照輸入 token，
  當天卡片文字平均每個字元約 0.6 token，文件沒寫回應會附 token 數，Gleaner 只能估。
- 2026-12-29～12-31 UTC 三天核對（2027-01-01 查，版本 `51572e3f`）。Gleaner 對官方：

  | 項目 | 12/29 | 12/30 | 12/31 |
  |---|---|---|---|
  | 讀取、寫入（列） | 完全相同 | 完全相同 | 完全相同 |
  | 執行時間（GB-s） | 1,307.8 對 1,318.8（−0.83%） | 1,518.8 對 1,526.4（−0.50%） | 1,090.1 對 1,096.9（−0.61%） |
  | DO 請求 | 2,146 對 2,156 | 1,863 對 1,863 | 1,769 對 1,778 |
  | Worker 請求 | 162 對 168（−3.6%） | 164 對 171（−4.1%） | 169 對 173（−2.3%） |
  | Neurons | 521.6 對 347.0（**+50.3%**） | 406.6 對 415.6（−2.2%） | 319.4 對 325.3（−1.8%） |

  - 12/29 多的 174.6 Neurons：15:59 UTC 一次聯想詞呼叫 30 秒逾時，固定記了 150（照 Llama 3.3 70B 估的舊值）。
    其餘約 25 推測是一次看圖失敗（固定記 30），log 找不到紀錄，沒有證實。
  - 12/30、12/31 少的部分都是 bge-m3：扣掉 Gemma 4 與 Whisper 後，Gleaner 估 52.5 對 61.6、38.2 對 44.2（少約 14%）。
  - 處理：Gemma 4 失敗時依提示詞長度估，看圖失敗估 10，bge-m3 的每字元 token 數調高約 16%。部署後要重新核對三天。
  - 抽畫面後不能休眠造成的少算（見上）這三天沒有再出現。

### B3. Queues
- Free 方案可用（定價頁列出 Free 配額；頁面未用一句話明說「可用」，屬依頁面推論）。
- 配額：10,000 operations／日；10,000 個 queue／帳號；每 64 KB 資料的寫入、讀取、刪除各算 1 operation。
  來源：https://developers.cloudflare.com/queues/platform/pricing/
- 保留：Free 固定 24 小時、不可調（Paid 最長 14 天）。
- 單訊息 128 KB；batch 最多 100 則（sendBatch 100 則或 256 KB）；retry 最多 100 次；單 queue 5,000 msg/s。
  來源：https://developers.cloudflare.com/queues/platform/limits/
- Dead-letter queue：limits 頁未提及（未確認 Free 是否可用；需另讀 Queues DLQ 文件）。
- 設計含意：一則訊息約消耗 3 operations（write／read／delete）→ 約 3,300 則／日上限（推算值）。

### B4. D1（Free）
- rows read 500 萬／日；rows written 10 萬／日；儲存 5 GB（帳號總計）；最多 10 個資料庫；UTC 00:00 重置。
- 單 DB 大小上限：定價頁未載明（未確認，見 https://developers.cloudflare.com/d1/platform/limits/，本次未讀）。
- 來源：https://developers.cloudflare.com/d1/platform/pricing/

### B5. KV（Free）
- 讀 100,000／日；寫 1,000／日；刪 1,000／日；list 1,000／日；儲存 1 GB。來源：https://developers.cloudflare.com/kv/platform/pricing/
- 同一 key 寫入 1 次／秒；value 25 MiB；key 512 bytes。來源：https://developers.cloudflare.com/kv/platform/limits/
- 一致性：最終一致；其他地點可能「最多 60 秒或更久」才看到變更；負向查詢也會被快取；cacheTtl 預設 60 秒。
  來源：https://developers.cloudflare.com/kv/concepts/how-kv-works/
- 設計含意：寫入 1,000／日且最終一致，不適合做去重或鎖；去重改用 DO（SQLite）或 D1。

### B6. Workers AI 與 R2
- Workers AI：每日 10,000 Neurons 免費，Workers Free 可用；超額需 Paid（$0.011／1,000 Neurons）。
  來源：https://developers.cloudflare.com/workers-ai/platform/pricing/
- 嵌入模型 `@cf/baai/bge-m3`（卡片向量，#14，2026-12-04 查證）：輸入 `{ text: string[] }`，一次最多 100 段；
  輸出 `{ shape, data: number[][] }`。模型頁沒寫輸出維度（BAAI 的模型說明是 1024），程式以實際回傳的長度為準。
  定價 1,075 Neurons／百萬輸入 token；Gleaner 把字元數當 token 數估算（中文偏高、偏安全）。
  來源：https://developers.cloudflare.com/workers-ai/models/bge-m3/ 、https://developers.cloudflare.com/workers-ai/platform/pricing/
- `/audit` 的相似度計算（實測，2026-12-04，版本 `ef17c7f2`）：VaultDO `auditCandidates` 比對 319 張卡片，
  Workers Logs `cpuTimeMs` 112、`wallTimeMs` 160、`outcome: ok`。免費方案官方 CPU 上限是 10 ms，超過沒被擋不代表保證（同 F6 的加密實測）。
- R2 Free（Standard 儲存）：10 GB-month；Class A 100 萬／月；Class B 1,000 萬／月；egress 免費。
  來源：https://developers.cloudflare.com/r2/pricing/

- R2 啟用：get-started 頁寫「需要有 R2 subscription 的 Cloudflare 帳號」，要在 Dashboard 完成 checkout 加入訂閱；
  是否要求付款方式、超過免費額度時是否自動停止：未載明（未確認）。定價頁的範例是超量部分按單價計費。
  來源：https://developers.cloudflare.com/r2/get-started/ 、https://developers.cloudflare.com/r2/pricing/
- 設計含意：程式要自己限制 R2 儲存量，不能依賴平台在免費額度用完時停止。

### B6a. Wrangler 本機憑證
- 本機開發的 secret 放在 `.dev.vars` 或 `.env`，「兩者擇一」；有 `.dev.vars` 時不讀 `.env`。
- 檔案必須放在 Wrangler 設定檔的同一個資料夾；文件沒有提供指定其他路徑的參數（`wrangler dev` 未見 `--env-file`）。
- 依環境的檔案：`.dev.vars.<環境名>` 或 `.env.<環境名>`；`.env` 系列的優先順序為 `.env.<環境名>.local`、`.env.local`、`.env.<環境名>`、`.env`。
- `wrangler deploy` 與 `wrangler versions upload` 有 `--secrets-file`，接受 JSON 或 `.env` 格式，與 `wrangler secret bulk` 相同。
- 來源：https://developers.cloudflare.com/workers/configuration/secrets/ 、https://developers.cloudflare.com/workers/configuration/environment-variables/
- 實測補充（Wrangler 4.167.0，2026-11-24）：`wrangler dev --help` 有 `--env-file`（可指定多個），但 dev 指令文件頁沒列。
  Wrangler 原始碼：指定 `--env-file` 時不讀 `.dev.vars`；設定檔有 `secrets.required` 時只載入列出的名稱。
  沒有 `secrets.required` 時，`CLOUDFLARE_INCLUDE_PROCESS_ENV=true` 會把整個程序環境交給 Worker（實測啟動畫面列出所有環境變數名稱，值顯示為 hidden）。
  遙測橫幅每個 Wrangler 版本顯示一次並寫回全域 `metrics.json`，與 `WRANGLER_SEND_METRICS` 無關。
  來源：https://developers.cloudflare.com/workers/wrangler/commands/workers/ 、https://developers.cloudflare.com/workers/wrangler/system-environment-variables/
- D1 limits 頁本身未列每日列數上限；每日額度與 UTC 00:00 重設見 B4 引用的定價頁。來源：https://developers.cloudflare.com/d1/platform/limits/

### B7. waitUntil
- response 後最多 30 秒（見 B1）。來源：https://developers.cloudflare.com/workers/platform/limits/

### B8. Browser Rendering（官方頁面現稱 Browser Run）
- Free：每日 10 分鐘瀏覽器時間；同時 3 個瀏覽器；每 20 秒可開 1 個新實例；REST API 約每 10 秒 1 次請求（超過回 429）；預設閒置逾時 60 秒；/crawl 每日 5 個 job、每個最多 100 頁。
- 來源：https://developers.cloudflare.com/browser-rendering/platform/limits/

### B9. 用量計量需要的其他額度（2026-11-30 查證）
- Durable Objects 執行時間：物件在執行、或閒置但不能休眠時計費；等待中的 I/O 每次最多讓物件留在記憶體 15 分鐘並計時；以 128 MB 計。
  alarm 觸發算請求，每次 `setAlarm()` 算 1 列寫入。來源：https://developers.cloudflare.com/durable-objects/platform/pricing/ （頁面更新 2026-11-13）
- Workers AI（Free 每日 10,000 Neurons，UTC 00:00 重置，超過就失敗、Free 不能付費續用）：
  `@cf/openai/whisper-large-v3-turbo` 每分鐘音訊 46.63 Neurons；`@cf/meta/llama-3.3-70b-instruct-fp8-fast` 每百萬輸入 26,668、輸出 204,805；
  `@cf/google/gemma-4-26b-a4b-it` 每百萬輸入 9,091、輸出 27,273（頁面沒寫是否支援看圖，Gleaner 的實測見 G7）。
  來源：https://developers.cloudflare.com/workers-ai/platform/pricing/ （頁面更新 2026-11-18）
- Media Transformations：每月 5,000 次免費（與 Image Transformations 共用，2025-11-01 起），之後每 1,000 次 US$0.50；
  一張畫面算 1 次，影片或音訊每輸出 1 秒算 1 次，同一個轉換每月只算一次。頁面沒有明說是否已開始計費。
  來源：https://developers.cloudflare.com/stream/transform-videos/ （頁面更新 2026-09-01）
- Workers Logs（2026-12-01 起，Cloudflare Observability 依資料量計價）：Free 每天 0.5 GB、保留 7 天；
  達到每日上限時「停止收新的資料」，00:00 UTC 恢復，Free 不能加購也不會計費。計量是 Cloudflare 收到的事件未壓縮大小
  （事件內容加上自動附加的欄位），官方沒有寫每筆的典型大小。2026-11-30 之前是 Free 每天 20 萬筆、保留 3 天。
  Worker 本身在 log 用完時是否照常執行，頁面沒有明說；log 只是紀錄，Gleaner 的功能不依賴它（2026-12-01 查證）。
  來源：https://developers.cloudflare.com/observability/pricing/ 、
  https://developers.cloudflare.com/workers/observability/logs/workers-logs/ ；
  Cloudflare 2026-11-30 寄給帳號的通知信「Cloudflare Observability 定價變更（自 2026 年 12 月 1 日起）」。
- R2 Free：每月 10 GB-month、Class A 100 萬次、Class B 1,000 萬次；Free 超過時是停止還是計費，定價頁沒寫（未確認，見 B6）。
  來源：https://developers.cloudflare.com/r2/pricing/ （頁面更新 2026-10-30）
- Workers：請求 10 萬次／日（超過回 Error 1027）、CPU 每次 10 ms、subrequest 每次 50、Cron Trigger 每帳號 5 個。
  來源：https://developers.cloudflare.com/workers/platform/limits/ （頁面更新 2026-11-25）

### B10. Deploy to Cloudflare 按鈕的 R2 綁定（2026-12-16 查證，#194）
- 來源：<https://developers.cloudflare.com/workers/platform/deploy-buttons/>、
  <https://developers.cloudflare.com/workers/wrangler/configuration/>（Automatic provisioning、R2 buckets 兩節）。
- 按鈕頁：讀來源 repo 的 Wrangler 設定，「Any required resources are automatically provisioned」，R2 buckets 列在自動建立的資源裡；
  設定頁可以改「required resource names」，但沒有描述 R2 的欄位長什麼樣子。文件建議 repo 為每個綁定放好預設的資源名稱。
- Wrangler：綁定不寫 ID（R2 是不寫 `bucket_name`）時 `wrangler deploy` 自動建立資源，名稱以 Worker 名稱開頭；有寫 `bucket_name` 時沒有說會建立。
- 寫回設定檔：兩頁說法矛盾。按鈕頁說部署時會「update the Wrangler configuration where applicable」（舉例是資料庫與 namespace 的 ID）；
  設定頁說從後台（例如 GitHub）部署時，建立的資源 ID「will not be written back to your repository」。R2 bucket 名稱會不會寫回複本，文件沒有寫。
- 開通 R2 是否要先綁付款方式：兩頁都沒寫（B6 的定價頁也沒寫）。#54 用按鈕部署時，綁了 R2 會要求先開通 R2。
- **待實測**（發版前的 Obsidian 版按鈕測試）：設定頁有沒有 bucket 名稱欄位、改名後名稱會不會寫回複本的 `wrangler.jsonc`、
  之後推送與「更新 Gleaner」是否仍綁同一個 bucket、換成 Obsidian 版時沒有 `gleaner-vault` bucket 會不會部署失敗。

## C. Notion API

### C1. 速率與大小
- 速率：Business／Enterprise 每連線 600 次／分（平均 10／秒）；其他方案 180 次／分（約 3／秒）；data source query 另有約 3／秒限制。
- 超限回 HTTP 429 `rate_limited` 並帶 `Retry-After`（秒）；HTTP 529 `service_overload` 以同法重試。
- 大小：`text.content` 2000 字元；任何 block 陣列（含 rich text）100 元素；單次 payload 最多 1000 blocks 與 500KB；URL 2000 字元；超限回 400 `validation_error`。
- 來源：https://developers.notion.com/reference/request-limits.md （讀 .../request-limits 時第一次回 HTTP 500，改讀 .md 版成功）

### C2. 建立頁面的冪等性
- Create page 文件（https://developers.notion.com/reference/post-page）未載明 idempotency key 標頭或唯一性限制（未確認）。
- 僅在 409 錯誤代碼列表看到 `idempotency_key_reused`，但沒說明如何送出（未確認）。
- 設計含意：視為無冪等；自行以 Telegram chat_id＋message_id 或 update_id 去重（寫入前查 DO／D1 的已處理紀錄）。

### C3. File upload API
- 單檔：免費 workspace 5 MiB／檔；付費 workspace 5 GiB／檔；超過 20 MiB 必須 multi-part。
  來源：https://developers.notion.com/guides/data-apis/working-with-files-and-media
- 簡易上傳指南僅支援 20 MB 以內；流程 pending → uploaded；建立後 1 小時內須附加，否則 expired（再送回 400）。
  來源：https://developers.notion.com/guides/data-apis/uploading-small-files
- 可由 user API 回應的 `workspace_limits.max_file_upload_size_in_bytes` 於執行期查詢上限。
- multipart 的分段大小與數量：未確認（未讀 "Sending larger files" 頁）。
- 設計含意：免費 workspace 單檔 5 MiB，截圖可上傳，影片通常不行 → 影片改存外部（例如 R2）或僅記錄 metadata。

### C3a. 垃圾桶與已刪除頁面（2026-11-24 查證）
- Page object 以 `in_trash` 表示頁面在垃圾桶；`archived` 在 `2026-03-11` 版已移除。
  來源：https://developers.notion.com/reference/page.md
- Data source 查詢不包含垃圾桶裡的頁面。來源：https://developers.notion.com/reference/query-a-data-source.md
- 垃圾桶預設保留 30 天，之後再保留 30 天才永久刪除（Enterprise 可調整）。
  來源：https://www.notion.com/help/duplicate-delete-and-restore-content
- 實測（2026-11-24，真實 Notion 驗收，Notion-Version `2026-03-11`）：用 integration token 讀取剛放進垃圾桶的頁面，
  `GET /v1/pages/{id}` 回 **200**，`in_trash: true`，不是 404。程式仍把 404 也當成「已刪除」（例如永久刪除後）。
- 未確認：追加內容到垃圾桶裡的頁面會回什麼錯誤。程式在追加前先檢查 `in_trash`，正常流程不會走到這一步。

### C5. Cloudflare Workers 的 fetch 不支援 `redirect: "error"`（2026-11-24 實測）
- workerd 對 `redirect: "error"` 直接丟 TypeError：「Invalid redirect value, must be one of "follow" or "manual"
  ("error" won't be implemented since it does not make sense at the edge; use "manual" and check the response status code)」。
- 單元測試用假 fetch 時看不出來；真實 Notion 驗收時所有請求都在送出前失敗。程式改用 `redirect: "manual"`，3xx 一律當錯誤，
  並以 workerd 的 `Request` 驗證請求設定（`test/http.test.ts`）。

### C4. 版本與 data sources
- Notion-Version：版本頁的「最新版」欄位是未填的樣板字串；範例使用 `2026-03-11`，SDK FAQ 顯示 v5.12.0 支援該版（推論為最新，未明確確認）。
  來源：https://developers.notion.com/reference/versioning
- Data sources（自 2025-09-03）：一個 database 可含多個 data source，各有 schema 與頁面。建頁 parent 改用 `{"type":"data_source_id"}`；query 改走 `/v1/data_sources/:id/query`；
  以 `GET /v1/databases/{id}`（帶 `Notion-Version: 2025-09-03` 以上）取得 `data_sources` 陣列；database ID 與 data_source ID 不可互換。
- 來源：https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03

### C6. 用 API 建立資料庫的位置（2026-12-07 查證與實測）
- Create a page 文件：建在工作區最上層（parent `{"type":"workspace","workspace":true}`）只開放給 public connection 與
  personal access token；internal connection 一定要有頁面或 data source 當父層，因為沒有使用者可以當新私人頁面的擁有者。
  來源：https://developers.notion.com/reference/post-page
- Create a database 文件的說明寫父層「must be a Notion page」或 wiki database，schema 卻列出 workspace 父層，兩者不一致。
  來源：https://developers.notion.com/reference/database-create
- 實測（#53 設定精靈驗收，`POST /v1/databases`，internal integration）：workspace 父層回 **400**；頁面父層建立成功，
  卡片資料庫自己連自己的 relation（可能同主題）也加得上。
- 設計含意：設定精靈保留「工作區最上層」選項但說明一定會被拒絕的原因；OAuth（經 Notion MCP）的可能性見 #72。

### C7. 連線方式與權限範圍（2026-12-14 查證，#72）
開發者文件頁面都沒有日期，以下日期取自 changelog（https://developers.notion.com/page/changelog）。

| 方式 | 能存取的內容 | 能建在最上層 | token 期限 | 呼叫 REST API |
|---|---|---|---|---|
| Internal connection（現在的做法） | 只有勾選的頁面；權限可細分讀取、更新、插入內容 | 不行 | 可不過期，或 7 天～1 年並自動輪替 | 可以 |
| Personal access token（PAT，2026-05-12） | 建立者看得到的全部內容；不能限定頁面 | 可以 | 7 天～1 年，不自動輪替，可手動撤銷 | 可以 |
| Public／OAuth connection | 使用者在 page picker 勾選的頁面 | 可以 | 有 refresh，期限文件沒寫 | 可以；換 code 要 client secret |
| Notion MCP 的 OAuth（mcp.notion.com） | 授權者看得到的全部內容；沒有頁面範圍或唯讀選項 | 可以（經 MCP 工具，2026-12-15 實測，見 C8） | access 約 8 小時（2026-07-14 起），refresh 最長 180 天 | 不行（「An MCP access token works only with Notion MCP」） |

- Internal connection：2026-05-12 起可在 Developer portal 的「Content access」分頁直接勾選頁面，不必到每頁加 Connections；
  新建時預設沒有任何頁面權限，父頁面的權限往下繼承。2026-12-01 起 token 可設期限並自動輪替（30 天以上到期前 7 天產生新 token
  並通知 owner）。只有 workspace owner 能建立。
  來源：https://developers.notion.com/guides/connections-and-tokens/internal-connections.md 、
  https://developers.notion.com/guides/connections-and-tokens/token-rotation.md
- 權限（capabilities）：內容的讀取、更新、插入可任意組合；留言分讀寫；使用者資訊三選一，選 No user information 時 user 物件不含
  名稱、頭像與 email。Gleaner 沒有 people 欄位，只需要讀取、更新、插入內容。來源：https://developers.notion.com/reference/capabilities
- 建在最上層：「Internal connections cannot create workspace-level content」；OAuth、public connection 與 PAT 可以，建出來是
  workspace 層的私人頁面。`POST /v1/databases` 的 workspace 父層在文件裡前後矛盾（見 C6）。
  來源：https://developers.notion.com/guides/connections-and-tokens/oauth-integrations/preparing-for-users.md 、
  https://developers.notion.com/reference/post-page
- PAT：Free 方案只有 owner 能建立，Plus 所有成員；權限等於建立者，不需要分享頁面。PAT 頁面只列「Notion API」「Workers」兩個大項，
  capabilities 頁卻說建立時可選權限，能不能只開插入內容要實測。
  來源：https://developers.notion.com/guides/connections-and-tokens/personal-access-tokens.md
- MCP OAuth：動態註冊（DCR）或 CIMD（2026-04-17）、強制 PKCE；每次 refresh 換新 refresh token，重用舊的可能撤銷整個連線，
  要用鎖讓換新一次只跑一個；`invalid_grant` 要當成終止。非 Business 方案的 `notion-query-data-sources` SQL 有每小時額度，
  整個 workspace 共用。免互動的 MCP token 只限 Business／Enterprise。
  來源：https://developers.notion.com/guides/mcp/build-mcp-client.md 、https://developers.notion.com/guides/mcp/tools-databases-reference.md
- Free 方案區塊上限（2026-09-01 起 REST API 也套用）：只套用在 internal connection 與「限定 workspace 的 OAuth」；PAT 與可安裝在任何
  workspace 的 OAuth 不受限。訪客不算成員；兩位以上成員 1,000 區塊，2026-11-23 以後建立的單人 workspace 5,000 區塊，較早的單人
  workspace 沒有上限。說明中心的 FAQ 寫法較籠統，與此不完全一致。
  來源：https://developers.notion.com/reference/workspace-block-limits.md
- 實測（2026-12-14，使用者的工作區，Notion API `2026-03-11`）：「設定時用短期 PAT 建在最上層、之後 Worker 用 internal connection」**可行**。
  - PAT 建立畫面只有「Notion API」（讀取、寫入、搜尋內容，留言與使用者）與「Workers」兩個大項，**不能只開插入內容**；
    期限可選，最短 7 天。用 PAT 呼叫搜尋回 200，有效期間的權限等於建立者本人。
  - 用 PAT 呼叫 `POST /v1/pages` 與 `POST /v1/databases`，parent 設 `{"type":"workspace","workspace":true}` 都回 200；
    建出來的頁面與資料庫出現在建立者側邊欄的「私人」區塊最上層。
  - Internal connection 的「內容存取權限」（Content access）分頁在「私人」底下列出「頂層頁面」，可以直接勾選上面建的頁面與資料庫；
    勾選後用 internal connection 的 token 讀取頁面、讀取資料庫、在資料庫新增一列都回 200（含建在那個頁面底下的資料庫）。
  - 設計含意：設定精靈可以提供「建在最上層」：請使用者建一個 7 天、只勾 Notion API 的 PAT，只在本機用來建資料庫、不存進 Worker，
    用完撤銷；再請使用者在 internal connection 的內容存取權限勾選新資料庫。Worker 執行時仍只用權限最小的 internal connection。

### C9. 巢狀區塊與連結長度（2026-12-16 查證，#200）
- 來源：<https://developers.notion.com/reference/request-limits>、<https://developers.notion.com/reference/patch-block-children>、
  <https://developers.notion.com/reference/block>。
- 一次請求最多兩層巢狀子區塊（append block children 頁面）；request-limits 頁只說有限制，沒寫數字；建立頁面的頁面沒另外寫。
  卡片來源的「來源項目 → 收合區塊 → 資源」剛好兩層。
- 一次最多附加 100 個子區塊；整個請求最多 1,000 個區塊、500 KB。rich text 的 `text.content` 與 `text.link.url` 各 2,000 字元，
  任何網址也是 2,000 字元，超過回 400 `validation_error`。
- 附加子區塊可以用 `position`（`end`、`start`、`after_block`）指定位置；舊的 `after` 參數已不建議使用。
- 文件沒寫收合區塊（toggle）能不能放在清單項目底下；兩者都列在「可以有子區塊」的類型裡，限制只列了 column 與 tab。**待實測**（PR 驗收時）。

### C10. 檢查 integration 的權限（2026-12-18 查證，#224）

- 沒有端點回傳 integration 的能力（讀取、更新、插入內容）：`GET /v1/users/me` 的 bot 物件只有 `owner`、`workspace_id`、
  `workspace_limits`、`workspace_name`（[Retrieve your token's bot user](https://developers.notion.com/reference/get-self)、
  [User object](https://developers.notion.com/reference/user)）。
- 缺少能力或權限時回 403 `restricted_resource`；同一個代碼也用在超過工作區區塊上限（[Status codes](https://developers.notion.com/reference/status-codes)）。
  建立頁面要有「插入內容」（[Create a page](https://developers.notion.com/reference/post-page)）。
- integration 沒連上資料庫和 ID 不存在一樣回 404 `object_not_found`，文件沒有分開兩者的代碼。
- 文件沒有不寫入就能檢查寫入權限的方法（沒有 dry run）。所以 Gleaner 只主動讀資料庫的欄位，寫入權限在實際寫入被拒時判斷。

### C8. Notion MCP 的 OAuth 實測（2026-12-15，#72）

Gleaner 能不能改用 Notion MCP 連線：使用者按「同意」後，Gleaner 自己建好資料庫。實測方式如下：

- 用一支只靠 `fetch` 的本機程式當 MCP client。Worker 也只能用 `fetch`，所以結果可以推論到 Worker。
- 授權在使用者的工作區進行。程式在「私人」區塊建了 1 個測試資料庫，測完移到垃圾桶，並撤銷授權。
- MCP 協定版本 `2026-07-28`，不用 initialize 與 session。token 只放在記憶體，沒有印出或寫入檔案。

**結論：可行。**下表每一項都實測過。

| 項目 | 結果 |
|---|---|
| 探索 | 未授權的 `POST /mcp` 回 401，`WWW-Authenticate` 指向 `/.well-known/oauth-protected-resource/mcp`。授權伺服器的 metadata 與文件相同（issuer `https://mcp.notion.com`、只支援 S256） |
| 動態註冊 | `POST /register` 回 201，接受本機 `http://127.0.0.1:<埠>/callback`。公開 client 不發 secret（文件沒寫 loopback，這次確認可以） |
| 授權與換 token | PKCE 授權後，callback 帶 `iss=https://mcp.notion.com`。換 token 回 200：`expires_in` 28800（8 小時）、有 refresh token，還附上 `workspace_id`、`workspace_name`、`bot_id`、`user_id` |
| 換新 token | 連續換新兩次都回 200，每次都換成新的 refresh token。換新的回應不含 workspace 等身分欄位 |
| 撤銷 | 對 revocation endpoint（和 token endpoint 同一個網址）撤銷 refresh token 回 200，之後的 `tools/list` 回 401 |
| 工具 | `tools/list` 有 65 個工具，包含 `notion-create-database`、`notion-update-data-source`、`notion-create-pages`、`notion-update-page`、`notion-query-data-sources`、`notion-fetch`、`notion-delete-databases` |
| 建在最上層 | `notion-create-database` 不給 `parent`，就建在建立者的「私人」區塊最上層（522 ms）。欄位用 SQL DDL 定義，收件匣全部 16 個欄位的型別（title、text、url、date、select 含選項與顏色、multi_select、number）一次建好 |
| 自我關聯 | `notion-update-data-source` 的 `ADD COLUMN "可能同主題" RELATION('<ds>', DUAL …)` 成功。用 `notion-update-page` 設關聯值也成功 |
| 寫入欄位 | `notion-create-pages` 的 parent 用 `{"data_source_id": …}`，一次寫入所有型別：日期分 `date:X:start`／`is_datetime`、標籤用 JSON 陣列字串、數字、名為 URL 的欄位要寫成 `userDefined:URL`。值原樣保存，摘要裡的 `*`、`[]`、反引號也沒被改 |
| 用 Key 查重複 | SQL 模式（`WHERE Key = ?`，參數化）與 rows 模式（`string_is`，值要寫成 `{"type":"exact","value":…}`）都是精確比對：Key 只有前綴相同的列不會查到 |
| 剛建立就查 | rows 模式在建立後 0.5 秒內就查得到。SQL 模式在建立後 0.3 秒查不到，0.8 秒後查得到。**查重複要用 rows 模式**，SQL 的索引有短暫延遲。但兩種模式都受工作區查詢額度限制，免費方案不能靠查詢判斷重複（見下方 Worker 原型） |
| 回傳格式 | `create-pages`、`query`、`fetch`、`update-page`、`delete-databases` 有 `structuredContent`（JSON），程式可以直接讀。`create-database` 與 `update-data-source` 只回文字，資料庫網址與 `collection://` ID 要從 `<database url=…>`、`<data-source url=…>` 標籤取出。rows 模式與 `fetch` 的 text 欄位是 Notion Markdown：Key 顯示成 `url\:https\://[網域](連結)`，要還原；SQL 模式回純文字 |
| 速度 | 每次工具呼叫約 0.3～0.5 秒 |

#### Worker 原型（2026-12-15，#72）

在「Gleaner 測試」帳戶部署一次性 Worker（Durable Object 保存 token），授權使用者的工作區（免費方案），測完刪掉 Worker、測試資料庫移到垃圾桶。

| 項目 | 結果 |
|---|---|
| https 回呼網址 | 動態註冊接受 `https://<worker>.workers.dev/callback`（201，不發 secret）。授權頁比 loopback 多一段警告：顯示要導向的網址，使用者要先勾「I recognize and trust this URL」才能按「Continue」。授權頁顯示的名稱是網域，不是 `client_name` |
| 重複開授權頁 | 使用者重新開授權頁時，新的 state 不能蓋掉舊的，否則按同意後回「state 不符」。每次授權的 state 要分開存 |
| 同時換新 | 讓 token 過期後從 Worker 同時發 8 個請求：Notion 只收到 1 次換新，8 個請求都成功（跑兩次結果相同）。做法是 Durable Object 記憶體裡共用同一個換新的 Promise |
| 換新很慢、可能卡住 | token endpoint 換新約 5 秒；第一次換新沒有設逾時，請求卡了 2 分鐘以上。fetch 要設逾時。逾時的換新結果不明，Notion 可能已經換掉 refresh token |
| 重用舊 refresh token | 用已換過的舊 refresh token 再換一次，Notion 仍回 200，但前一次換到的新 refresh token 隨即失效（再換回 400 `invalid_grant`）。已發出的 access token 在到期前還能用。所以兩個請求同時換新時，只有後一次的 refresh token 有效，存錯就要使用者重新授權 |
| 查詢額度 | **rows 模式也算額度**，和工具說明寫的「rows 沒有 SQL 限流」不同。這次連續 rows 查詢，前 10 次成功，之後全部失敗：HTTP 200、`isError`，訊息是工作區的 Query Data Source 額度（SQL 與 rows 共用、整個工作區與所有連線的 app 共用）已用完，約 60 分鐘後重設，view 模式仍可用。**10 次不是額度上限**：測試環境不乾淨，工作區還有其他連線的 app（例如 Claude 的 Notion 連接器），額度可能已經被用掉一部分。官方文件（[Database tools reference](https://developers.notion.com/guides/mcp/tools-databases-reference)，2026-12-15 查證）只說非 Business 方案有每小時額度、SQL 與 rows 共用、整個工作區與所有連線的 app 共用，額度用完時回 `usage_limit_reached` 並附 `retry_after_seconds`；文件沒有公布數字，也沒說 REST API 的查詢算不算在內。`notion-get-tool-access` 只標 `available_with_limit`，同樣沒有數字。**免費方案不能靠查詢 Notion 判斷重複**，Key 要存在 Gleaner 自己的儲存空間 |
| 大量寫入 | `notion-create-pages` 每次 1 頁、同時 6 個，連續 45 次全部成功，共 3.2 秒，中位數 379 ms，沒看到限速回應或速率標頭 |
| 檔案上傳 | `notion-create-attachment` 用公開網址成功（769 ms）。`notion-create-file-upload` 回 `upload_url` 與含 `authorization` 的 `upload_headers`，Worker 用 multipart POST 上傳成功（438 ms）。兩個 `suggested_markdown` 放進同一頁後讀回有 2 個圖片區塊。Telegram 的檔案網址含 Bot token，要走 create-file-upload |

沒有驗證到的：不加鎖同時換兩次的對照組（重用舊 token 那一步已讓授權的 refresh token 失效，無法再跑）；撤銷 access token 後是否立刻失效（結果沒有存下來）。

## D. 不登入可取得的內容來源

### D1. X / Twitter
- oEmbed：`GET https://publish.x.com/oembed?url=<tweet url>`，不需認證、文件註明不限速。
  回傳欄位：`url`、`author_name`、`author_url`、`html`（blockquote＋script，內含推文文字）、`width`、`height`（恆為 null）、`type`、`cache_age`、`provider_name`、`provider_url`、`version`。
  參數含 `maxwidth`(220–550)、`hide_media`、`hide_thread`、`omit_script`、`lang`、`theme`、`dnt`。
  來源：https://docs.x.com/x-for-websites/oembed-api.md
- 讀取貼文的官方 API：目前讀到的文件只有 pay-per-usage：每筆回傳資源 $0.005；每個計費週期最多 300 萬次 Post 讀取；同一 UTC 日內重複請求同一資源只計一次（2026-11-28 更正，見 G3）；讀取自己的資料 $0.001／筆。
  來源：https://docs.x.com/x-api/getting-started/pricing
- 是否仍有 Free／Basic 讀取額度：該頁及 about 頁未提及（未確認）。
- 另：讀 developer.x.com 舊網址的定價頁時回 HTTP 402，無法讀取。

### D2. YouTube
- oEmbed：Google 官方文件中未查到專屬頁面（未確認）。
- Data API v3 `videos.list`：每次呼叫 1 單位；`part` 可含 `snippet`（channelId、title、description、tags、categoryId 等）、`contentDetails`、`statistics`、`status`、`topicDetails` 等；`fileDetails`／`processingDetails`／`suggestions` 僅限影片擁有者。
  公開 part 是否只需 API key：頁面未明說（未確認）。來源：https://developers.google.com/youtube/v3/docs/videos/list
- 影片說明最多 5,000 字；`commentThreads.list` 的 `maxResults` 是 1～100；留言者的頻道在 `snippet.authorChannelId.value`。
  留言（comments）的文件沒有列出看得出置頂的欄位（2026-12-31 查證，#336）。
  來源：https://developers.google.com/youtube/v3/docs/videos 、https://developers.google.com/youtube/v3/docs/commentThreads/list 、
  https://developers.google.com/youtube/v3/docs/comments
- 預設每日配額 10,000 單位（search.list、videos.insert 另計）；captions.list 50 單位。
  來源：https://developers.google.com/youtube/v3/determine_quota_cost
- captions.download：需 scope `youtube.force-ssl` 或 `youtubepartner`，且「使用者必須有編輯該影片的權限」；200 單位。→ 第三方不能下載他人影片的字幕。
  來源：https://developers.google.com/youtube/v3/docs/captions/download
- 設計含意：他人影片只能拿 title／description／tags 等 metadata；字幕不可經官方 API 取得。

### D3. Threads
- oEmbed：`GET https://graph.threads.com/v1.0/oembed?url=<post or profile url>`；回傳 `html`、`provider_name`、`provider_url`、`type`、`version`、`width`（貼文與個人檔案欄位相同）。
  來源：https://developers.secure.facebook.com/docs/threads/tools-and-resources/embed-a-threads-post 、https://developers.facebook.com/documentation/threads/reference/oembed
- 是否需 token：Meta 2026-06-15 部落格宣告 Meta oEmbed APIs（含 Threads、Instagram、Facebook）「可不帶 access token 呼叫」，且不再需要 App Review；token 方式仍可用且「可能有較高 rate limit」。
  來源：https://developers.facebook.com/blog/post/2026/06/15/tokenless-access-to-meta-oembed-apis/
  該文只給 Instagram 的無 token 範例網址；Threads 參考頁亦未寫明是否需 token；2026-11-28 已由 changelog 與實測確認可不帶 token（見 G4）。
- 讀他人公開貼文：`GET /{threads-media-id}`——未取得 `threads_basic` advanced access 時只能讀 Threads testers 的貼文；核准後可讀其他人的公開貼文。
  `GET /profile_posts?username=`（需 `threads_profile_discovery`）：標準權限只能取 Meta 官方帳號；僅回傳 100 followers 以上的檔案；1,000 次／滾動 24 小時。
  關鍵字搜尋：該頁未提及（未確認）。來源：https://developers.facebook.com/docs/threads/threads-media
- 設計含意：oEmbed 沒有純文字欄位，只有 html；需要正文要自行解析 html，或請使用者轉傳截圖。

### D4. Instagram
- oEmbed（`/instagram_oembed`）：
  - 無 token 範例：`GET https://graph.facebook.com/v25.0/instagram_oembed?url={content-url}`（2026-06-15 公告，不再需要 App Review）。
    來源：https://developers.facebook.com/blog/post/2026/06/15/tokenless-access-to-meta-oembed-apis/
  - 回傳欄位：`version`(1.0)、`provider_name`、`provider_url`、`html`、`width`、`type`；`maxwidth` 範圍 320–658，不支援 `maxheight`。
    來源：https://developers.facebook.com/docs/graph-api/reference/instagram-oembed 、https://developers.facebook.com/docs/instagram-platform/oembed
  - 2025 變更：`author_name`、`thumbnail_url`、`thumbnail_width`、`thumbnail_height` 於 Instagram 端點移除（官方說 Instagram 不再透過 oEmbed 回傳縮圖）；`oembed_read` 於 2025-11-03 自動遷移為 `meta_oembed_read`。
    該文的總表與分端點段落對 Facebook／Instagram 受影響欄位說法不完全一致，以實測為準。
    來源：https://developers.facebook.com/blog/post/2025/04/08/oembed-updates/
  - caption：現行欄位列表中未出現（依欄位表視為不回傳；未另行實測）。
  - 限制：私人、非活躍、年齡限制帳號與 Stories 不支援；停用 Embeds 的帳號不支援；限速 1,000 次／小時；官方禁止將 oEmbed 的內容或 metadata 用於嵌入以外目的（含分析）。
    來源：https://developers.facebook.com/docs/instagram-platform/oembed
- Graph API 讀他人內容：Business Discovery 僅對專業帳號回傳公開 metadata 與統計；官方註明對回傳的 IG Media 做 GET 會因權限不足失敗；`media_url` 在含授權音樂、版權標記或擁有者停用下載的 reels 時不回傳。
  需以「你的 app 使用者的專業帳號」token 查詢。
  來源：https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/business-discovery
  → 無法用官方 API 讀取任意他人貼文的 caption 或媒體。
- 設計含意：IG 內容以使用者轉傳的截圖／影片為準（符合原計畫）；oEmbed 內容不得拿來做分類分析（ToS），僅限嵌入。

### D5. 一般網頁與 Browser Rendering
- Browser Rendering 於 Workers Free 的限制見 B8（每日 10 分鐘）。

### D6. share.google 短網址（2026-11-25 實測）
- Google 新聞／Discover 的分享網址 `https://share.google/<代碼>` 先回 `302`，`Location` 是
  `https://www.google.com/share.google?q=<代碼>`；再 GET 這一站（User-Agent 用 Gleaner 的 `GleanerBot/1.0`）回 `301`，
  `Location` 才是目的頁。實測 3 筆都是 Threads 貼文，例如 `https://www.threads.com/@aiposthub/post/<代碼>/<貼文開頭文字>/?shem=…`。
- 對第二站送 `HEAD`，或用瀏覽器 User-Agent，有時回 `200` 加一頁「301 Moved」的 HTML（連結在 `<A HREF>`）；
  Gleaner 用 GET 與自己的 User-Agent，不處理這種情況。
- Threads 貼文網址最後一段是貼文開頭的文字（以 `-` 連接、percent-encoded），可能被截短；不需要讀 Threads 網頁就能取得。
- 方法：`curl -sIL`、`curl -s -A "Mozilla/5.0 (compatible; GleanerBot/1.0)"` 逐站檢查狀態碼與 `Location`。非官方文件，行為可能變動。
- robots.txt／ToS 官方指引：本次未讀取任何官方來源（未確認）。

### D7. Cloudflare 驗證頁的辨認（2026-12-03 查證）
- 官方文件：<https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/>。
  不論哪一種 Challenge Page，回應都帶 `cf-mitigated` 標頭，值是 `challenge`（文件稱這是唯一有效的值），content-type 是 `text/html`。
- 文件沒有記載驗證頁的 HTTP 狀態碼，所以 Gleaner 只看這個標頭，不看狀態碼（#115）。
- 文件沒有提到 Under Attack mode 是否也帶這個標頭。

### D8. Worker 目前的版本：Version metadata binding（2026-12-03 查證）
- 來源：<https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/>、
  <https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/>。
- 設定 `"version_metadata": { "binding": "CF_VERSION_METADATA" }` 後，`env.CF_VERSION_METADATA` 有 `id`（版本 ID）、`tag` 與
  `timestamp`（版本建立的時間）。
- 回退會建立一個新的部署，100% 流量指向選定的版本；文件沒有寫回退後讀到的是不是那個版本原本的 ID。
  所以部署通知（#124）同時用「看過這個 ID」與「建立時間比看過的最新版本舊」判斷回退。
- 文件沒有寫本機開發（wrangler dev、vitest）會不會提供值；Gleaner 沒有版本 ID 時不發部署通知。

## E. LLM 成本（每 100 萬 tokens，美元）

### E1. Cloudflare Workers AI
來源：https://developers.cloudflare.com/workers-ai/platform/pricing/ （模型清單：https://developers.cloudflare.com/workers-ai/models/）
| 模型 | 類型 | Input | Output |
|---|---|---|---|
| @cf/meta/llama-3.2-1b-instruct | 小型文字 | 0.027 | 0.201 |
| @cf/meta/llama-3.2-3b-instruct | 小型文字 | 0.051 | 0.335 |
| @cf/meta/llama-3.1-8b-instruct-fp8-fast | 小型文字 | 0.045 | 0.384 |
| @cf/meta/llama-3.2-11b-vision-instruct | 圖片輸入 | 0.049 | 0.676 |
| @cf/meta/llama-4-scout-17b-16e-instruct | 圖片輸入 | 0.270 | 0.850 |
| @cf/google/gemma-3-12b-it | 圖片輸入（定價頁列出；模型清單頁未列 gemma-3） | 0.345 | 0.556 |
- 免費額度每日 10,000 Neurons。模型清單頁另列 llava-1.5-7b-hf、moondream、mistral-small-3.1-24b 為視覺相關模型。
- 「圖片輸入」欄位為模型清單頁與型號推斷，定價頁本身未標示（需再核對）。
- 影片輸入：兩頁皆未載明（未確認），需自行抽幀。

### E2. Anthropic（API）
來源：https://platform.claude.com/docs/en/about-claude/pricing （docs.anthropic.com 同路徑 301 轉址至此）
- 目前最便宜：Claude Haiku 5.5——提示 100,000 tokens 以內：input $0.10／output $0.50；超過：input $0.50／output $2.50。
  Batch API 50% 折扣（100K 以內 $0.05／$0.25）。快取讀取 $0.01。
- 對照：Haiku 4.5 $1／$5；Sonnet 5.5 $2／$10。
- 2026-11-29 再查同頁（每百萬 tokens，input／output）：Opus 5.5 $4／$20、Sonnet 5.5 $2／$10、Haiku 5.5 $0.10／$0.50
  （提示 100,000 tokens 以內）。`src/llm.ts` 的單價表照此填寫。官方 TypeScript SDK 1.x 以 `Authorization: Bearer` 送 API key（套件原始碼）。
- 2026-12-22 查 Opus 5.6 與 Sonnet 5.6（2026-12-21 推出）：單價和 5.5 相同（Opus $4／$20、快取命中 $0.20；Sonnet $2／$10、快取命中 $0.10）。
  模型 ID 是固定版本，官方沒有會自動換新版的 latest 名稱。5.5 系列最早 2027-09 停用。Opus 5.6 要求保留資料 30 天，
  零資料保留的帳號會收到 400；Sonnet 5.6 沒有這個要求。輸出一直不符合 JSON schema 時回 200，`stop_reason` 是 `schema_enforcement_failed`。
  來源：https://platform.claude.com/docs/en/models/opus-5-6/overview 、https://platform.claude.com/docs/en/models/sonnet-5-6/overview 、
  https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions 、https://platform.claude.com/docs/en/about-claude/model-deprecations 、
  https://platform.claude.com/docs/en/models/opus-5-6/migration-guide 。
- 2026-12-22 比較 5.5 與 5.6（Claude Code 訂閱額度、effort `low`、Gleaner 的提示與 schema，共 52 次呼叫；不是正式 API，沒測到
  `schema_enforcement_failed`）：整理 12 筆（Opus）、分類 12 筆（Sonnet），格式、標籤與網址檢查兩版都通過，輸出 tokens 相差 5% 以內；
  稽核 2 批共 40 張（Sonnet），兩版都沒有漏回、故意標錯的 12 張都抓到，5.6 的輸出 tokens 是 1.9 倍，換算費用約多三成。
  使用者盲選看了 4、5 題，覺得差不多；決定整理預設改用 Opus 5.6，分類與稽核留在 Sonnet 5.5。
- 4.7 以後的模型使用新 tokenizer，同樣文字約多 30% tokens。
- 圖片輸入：定價頁提及圖片 token 計費（連到 vision 頁），未逐模型列支援表（Haiku 5.5 是否支援圖片，未確認）。影片輸入：未確認。
- 免費層：新使用者有試用額度，無常駐免費 tier。

### E2a. 訂閱方案的 API 額度與額度用完的錯誤（2026-12-03 查證，#151）
- 來源：<https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers>、
  <https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans>、
  <https://platform.claude.com/docs/en/api/errors>。
- Max、Ultra、Team 方案每月附 Claude API 額度（Max US$100）；Free、Pro、Enterprise 沒有。
- 額度在方案扣款後入帳（每個帳單週期；年繳則每月），沒有固定日期；用不完在週期結束時到期，不累積。
  到期日顯示在 Console 帳單頁的「Promotional credits」。
- 要先領：在 claude.ai「Settings > Billing > API credits」連結一個 Console 組織並同意條款；新訂閱 7 天後才能領，連結後自己不能改。
  連結後每個週期自動入帳。
- 涵蓋 Claude API、Managed Agents、Agent SDK、Playground；不含 Claude Code。先扣附贈額度，再扣自己買的；自動儲值只看自己買的額度。
- 額度用完時 API 停止，直到下次額度入帳。官方只寫了訊息「Your credit balance is too low to access the Anthropic API…」，
  沒寫狀態碼；錯誤頁另列 402 `billing_error`。所以 Gleaner 把 402 或訊息含 credit balance is too low 都當成額度用完（`src/llm.ts`）。
  另外 400 也用在「到了自己設定的花費上限」，那不是額度用完。

### E3. Google Gemini
來源：https://aistudio.google.com/docs/pricing （ai.google.dev 同路徑 301 轉址）
| 模型 | Input（文字／圖／影片） | Output | Free tier |
|---|---|---|---|
| Gemini 3.5 Flash-Lite | 0.30 | 2.50 | 有 |
| Gemini 3.1 Flash-Lite | 0.25 | 1.50 | 有 |
| Gemini 2.5 Flash-Lite | 0.10 | 0.40 | 有 |
| Gemini 3.8／3.6 Flash | 0.75（至 2026-12-31；2027-01-01 起 1.50） | 3.75（之後 7.50） | 有 |
- 2.5 Flash 標示棄用；2026-12-01 起請求自動導向 3.5 Flash-Lite。
- 定價頁將文字、圖片、影片列為同一輸入單價，表示支援圖片與影片輸入計價；音訊另價。
- 免費層的速率限制與資料使用條款：未讀（未確認）。頁面僅讀前 100,000 字元（全文約 118,000）。
- 補充（2026-11-25 查證，來源 https://aistudio.google.com/docs/terms 「Unpaid Services」）：免費層的輸入與輸出會被
  Google 用來改進產品，人工審查員可能讀取；付費層不會。2.5 系列只開放給以前用過的帳號，新專案建議 3.5 Flash-Lite
  （https://aistudio.google.com/docs/models）。免費層 RPM／RPD 要登入 AI Studio 才看得到（未確認）。
- Claude Haiku 5.5 支援圖片輸入（https://platform.claude.com/docs/en/models/haiku-5-5/overview，2026-11-25）；
  預設開啟 adaptive thinking，要省費用需調低 effort。Anthropic 商業條款禁止用 API 內容訓練（只讀到摘要，未讀全文）。
- Workers AI 不用客戶內容訓練模型（https://developers.cloudflare.com/workers-ai/platform/data-usage/，2026-11-25）；
  JSON 模式以 `response_format: { type: "json_schema" }` 指定，不保證一定符合，可能回錯誤
  （https://developers.cloudflare.com/workers-ai/features/json-mode/）。

### E4. 實測：Workers AI 分類 17 筆真實樣本（2026-11-25）

本機 `wrangler dev` 連真實 Workers AI，用測試收件匣的 17 筆真實分享（網址＋分享原文），經
`/__dev/classify-preview`（只抓標題與簡介、不寫 Notion）。標籤依序累積，模擬實際使用。

- `@cf/meta/llama-3.3-70b-instruct-fp8-fast`：17 筆全部回傳合格 JSON，每筆約 1.7～7 秒。
  - 11 筆給出具體分類，抽看大致合理（例：鉅亨網 OpenAI×思科資安工具 → 安全與隱私；Codex 提示詞 → AI開發／規則與Prompt；
    可口可樂配方短片 → 生活與其他）。
  - 6 筆是「待補資料」：5 筆 Instagram（設計上不抓，且分享沒有備註）、1 筆 share.google 短網址沒抓到內容。
  - 第一版提示詞會把不相關的既有標籤硬套上去（例：AI 郵報被標「MCP server」）；改成「既有標籤只有真的相關才沿用」後消失。
  - 摘要偶爾混入簡體字（例：「辅助」「仓庫」），提示詞要求繁體後仍有少數。
- `@cf/meta/llama-3.1-8b-instruct`：17 筆全部 `model_error`（JSON schema 模式下請求失敗，原因未細查），不採用。
- Neurons 用量：未從回應取得，未確認；每日約 15 則分享，預期遠低於 10,000 的免費額度。

### E5. 其他模型服務的免費方案（2026-11-25 查證，未串接）

找「不用綁信用卡、有 OpenAI 相容 API」的服務，供第 5 步（模型比較）參考。使用者決定先不串接：
免費額度不多、模型選擇少，且使用者的其他專案也在用這些免費額度。

| 服務 | 免綁卡 | 免費額度 | JSON schema 輸出 | 資料使用 |
|---|---|---|---|---|
| Groq | 是 | 額度頁列 30 RPM、1K RPD、8K TPM、200K TPD（`openai/gpt-oss-120b` 等），但頁面說這是 Developer 方案的基本額度，Free 方案數字未確認 | 有，嚴格模式支援 `openai/gpt-oss-20b`／`120b`、`qwen/qwen3.8-27b` | 預設不保留推論內容；排查問題或濫用時最多保留 30 天；未寫是否用於訓練 |
| Google Gemini | 是 | 免費層 RPM／RPD 要登入 AI Studio 才看得到（未確認） | 有 | 免費層內容會用來改進產品，可能有人工審查（見 E3） |
| OpenRouter `:free` 模型 | 是 | 累計買過不到 10 美元 credit 時每天 50 次、每分鐘 20 次 | 依模型 | 依實際提供模型的廠商 |
| Cerebras | 否 | 官方：目前沒有自動更新的免費方案 | 有 | 未查 |
| Together AI | 否（使用者實測要求綁卡） | — | — | 未查 |
| GitHub Models | — | 2026-07-30 已完全停止服務 | — | — |

來源：https://console.groq.com/docs/rate-limits 、https://console.groq.com/docs/structured-outputs 、
https://console.groq.com/docs/your-data 、https://aistudio.google.com/docs/terms 、
https://openrouter.ai/docs/api/reference/limits 、https://inference-docs.cerebras.ai/support/rate-limits 、
https://docs.github.com/en/github-models/use-github-models/prototyping-with-ai-models 。
這些服務都提供 OpenAI 相容 API，之後要接時可寫一個通用串接，用設定切換網址、模型與金鑰名稱。

## F. Obsidian（評估是否取代或並存 Notion）

查證日期：2026-11-24。Obsidian Git 與 Remotely Save 是社群外掛，來源是外掛自己的 README，不是 Obsidian 官方文件。

### F1. 寫入途徑與價格
- 官方文件沒有讓遠端伺服器寫入 vault 的雲端 API；Obsidian Sync 的說明與安全頁也沒有公開 API 或第三方存取（未確認有）。
  所以 Worker 只能把 Markdown 檔寫到「vault 會同步的位置」，再由使用者裝置上的外掛同步。
  來源：https://obsidian.md/help/sync 、https://obsidian.md/help/sync/security
- 價格：個人使用免費；Sync 每月 US$4（年付）／US$5（月付）；Publish 每站每月 US$8（年付）／US$10（月付）。
  來源：https://obsidian.md/pricing

### F2. Graph view 的線從哪裡來
- 節點是筆記，線是筆記之間的內部連結（`[[...]]`）；被連得多的節點較大。標籤與附件預設不顯示，打開篩選才成為節點。
  有全域圖與只看目前筆記的區域圖（可調深度），可用搜尋條件上色分組、隱藏孤立筆記。
  來源：https://obsidian.md/help/plugins/graph
- frontmatter 屬性裡的連結是否畫成線：未確認（屬性頁只說可在屬性中放 `"[[Link]]"`）。來源：https://obsidian.md/help/properties
- 行動版是否有 Graph view：官方說明頁未寫（未確認）。來源：https://obsidian.md/help/mobile
- 推論（未實測）：只有欄位沒有連結的筆記在圖上是孤立點。Worker 產生的筆記必須自己寫出連到分類、標籤或相關筆記的 `[[...]]`。

### F3. Worker 把檔案送進 vault 的兩條路
| 途徑 | Worker 端 | 裝置端 | 限制 |
|---|---|---|---|
| R2 + Remotely Save | R2 binding 直接寫入，不需額外憑證 | Remotely Save 免費版支援 S3 相容服務（README 列出 Cloudflare R2），支援行動版 | 只在 Obsidian 開著時同步；自動同步出錯時不提示；免費版衝突要手動選；啟用端對端加密後 Worker 要能產生相同格式（未確認） |
| GitHub private repo + Obsidian Git | REST「Create or update file contents」，內容 Base64，更新要帶 `sha`，不可與刪除並行 | Obsidian Git 外掛 | README 標示行動版為實驗性、不建議在手機使用；內容建立類請求另有次要速率限制（約每分鐘 80 次、每小時 500 次） |

- R2 免費額度：每月 10 GB、100 萬次 Class A、1,000 萬次 Class B，無出口流量費。來源：https://developers.cloudflare.com/r2/pricing/
- 來源：https://github.com/remotely-save/remotely-save 、https://github.com/Vinzent03/obsidian-git 、
  https://docs.github.com/en/rest/repos/contents 、https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api

### F4. 外掛的權限
- 社群外掛預設被「受限模式」擋下；外掛沒有沙盒，可讀電腦上的檔案、連網。官方建議處理敏感資料前先做安全稽核。
  來源：https://obsidian.md/help/plugin-security
- Remotely Save 的 `data.json` 存有同步用金鑰，README 提醒不可分享或放進版控。來源：https://github.com/remotely-save/remotely-save

### F5. Notion 這一側
- Notion 有反向連結（@提及產生），沒有找到原生圖譜視圖（只搜尋未發現，不是確定沒有）。來源：https://www.notion.com/help/create-links-and-backlinks
- Obsidian 官方 Importer 可匯入 Notion（API 方式會把資料庫轉成 Bases；或用 HTML 匯出檔），所以先用 Notion 之後再搬不會被鎖死。
  來源：https://obsidian.md/help/import/notion

### F6. 卡片 vault 的手機同步：Remotely Save + R2（2026-11-30 查證，ADR 0003）

只讀官方 README 與說明文件，沒有實測。

| 項目 | 查證結果 |
|---|---|
| R2 支援 | README 列出 S3 相容服務（Cloudflare R2／Backblaze B2／MinIO），附 R2 設定教學；行動版（含 Android）可用 |
| 免費版與 PRO | S3 同步、基本衝突偵測、端對端加密、排程同步都在免費版；PRO 只多進階衝突處理、OneDrive 根目錄等，本專案用不到 |
| 加密 | 設定密碼才加密，不設就以明文上傳。格式有 RClone Crypt（預設、建議；scrypt 固定 salt，XSalsa20Poly1305 分塊加密，檔名也加密）與 OpenSSL enc。密碼沒有長度或字元規定，文件只寫「Always use a long password」；換格式要手動清空雲端檔案再重新上傳 |
| 設定與憑證 | 設定（含 S3 金鑰）存在外掛的 `data.json`，README 要求不分享、不放進版控。預設不同步 `.obsidian` 設定資料夾 |
| 搬到第二台裝置 | 設定頁「Import and Export Settings」→「Get QR Code」，第二台用相機或掃描 app 掃描後開啟 Obsidian 匯入；只含非 OAuth 的設定，QR code 等同憑證。加密密碼是否包含在內，文件沒寫（未確認，第一次同步時實測） |
| 多裝置 | 預設設定下各裝置的 vault 名稱要相同；外掛只在 Obsidian 開著時同步 |
| R2 免費額度 | 每月 10 GB、Class A 100 萬次、Class B 1,000 萬次，出口流量免費（只適用 Standard storage）。開通是否要先綁付款方式，定價頁沒寫（未確認，開通時看畫面） |
| 用量估計（推論） | 卡片是幾 KB 的文字；外掛每次同步列出檔案（ListObjects 屬 Class A）。兩台裝置每 5 分鐘同步一次約每月 2 萬次，遠低於免費額度 |
| Notion 垃圾桶 | 刪除的頁面預設保留 30 天，可從側邊欄的垃圾桶復原；自訂保留期只限 Enterprise（亦見 C3a） |

- 來源：https://github.com/remotely-save/remotely-save （README、`docs/encryption/comparation.md`、`docs/encryption/rclone.md`、
  `docs/import_export_some_settings.md`）、https://community.obsidian.md/plugins/remotely-save 、
  https://developers.cloudflare.com/r2/pricing/ 、https://www.notion.com/help/guides/notions-data-retention-settings

#### F6b. R2 能不能設花費上限（2026-11-30 查官方文件）

- 沒有硬上限：支出上限（spend limit）只適用 Workers 與 Durable Objects，文件寫明不含 R2，也「不保證帳單金額上限」
  （https://developers.cloudflare.com/billing/manage/spend-management/ ）。
- 預算提醒（budget alerts）只寄 email，「不會暫停或限制使用」，限隨用隨付帳戶（https://developers.cloudflare.com/billing/manage/budget-alerts/ ）。
- bucket 容量沒有上限可設：「Data storage per bucket: Unlimited」（https://developers.cloudflare.com/r2/platform/limits/ ）。
- R2 API 權杖有帳戶權杖與使用者權杖兩種；文件沒寫建議哪一種，Cloudflare 畫面標示帳戶權杖「建議使用」（https://developers.cloudflare.com/r2/api/tokens/ ）。
- 因此 Gleaner 在 Worker 自己做用量保護（架構 3.5「匯出到 R2」）。

#### F6a. 其他工具直接寫進 bucket（2026-11-30 讀原始碼查證，沒有實測）

使用者想讓整理不一定在桌機執行，需要知道「不經 Obsidian 寫進 R2 的檔案」能不能被兩台裝置的 Remotely Save 收到。
讀的是 `remotely-save/remotely-save` master（= 0.5.25）原始碼與文件。

| 項目 | 查證結果 |
|---|---|
| 外部新增檔案 | 0.4.1 起不在遠端存同步用的中繼資料；文件明寫使用者可以手動上傳檔案到 S3，下次同步會下載（`docs/minimal_intrusive_design.md`）。遠端狀態只來自 ListObjectsV2（Key、LastModified、Size、ETag），修改時間預設用 LastModified（`src/fsS3.ts`） |
| 外部覆寫 | 本機自上次同步沒改過、遠端變了 → 下載遠端版本；兩邊都改過 → 衝突，依衝突設定處理（`pro/src/sync.ts`）。所以只覆寫裝置上沒被手動改過的卡片 |
| 外部刪除 | 本機沒改過 → 本機也刪除；本機改過 → 當衝突，保留本機並重新上傳。刪除靠各裝置本機的上次同步紀錄判斷，遠端沒有刪除標記。#1196（未解決）回報行動版在「增量拉取＋刪除」模式下刪除沒套用 |
| 大量變更保護 | 一次變更超過設定比例（預設 50%）會中止同步（`protectModifyPercentage`），第一次大量寫入時可能觸發 |
| 加密互通 | RClone Crypt 模式與官方 rclone crypt 相容，但檔名要用 **base64**（rclone 預設 base32）：`filename_encoding = base64`、`password2` 不設、目錄名稱加密（預設開）、`remote` 指向 Remotely Save 的「Remote Base Directory」（`docs/encryption/rclone.md`）。外部工具要寫加密檔，必須用同一組密碼與這組設定；沒有實際來回測試 |
| 實際互通（實測） | 2026-11-30：Worker 用 `@fyears/rclone-crypt` 寫進 R2 的卡片、分類筆記與圖片，電腦上的 Remotely Save 0.5.25（Obsidian 1.15.1）全部解得開。這版外掛的 S3 設定沒有 Bypass CORS 開關；「修改遠端字首路徑」預設是 bucket 根目錄，要填 vault 資料夾（例如 `gleaner-test`）並按「確認」；加密密碼在「基本設定 → 密碼」 |
| Workers 上的加密 CPU（實測） | 2026-11-30 用拋棄式 Worker 跑 `@fyears/rclone-crypt` 0.0.7（免費方案，colo TPE），Workers Logs 的 `cpuTimeMs`：200 KB 6 ms、1 MB 10 ms、2 MB 49 ms、5 MB 71 ms、scrypt 58 ms，全部 `outcome: ok`；官方限制仍是 10 ms，超過的沒被擋不代表保證。本機 Node：3 KB 0.1 ms、檔名 0.5 ms |
| 維護狀態 | master 最後一次提交 2024-11-10，最後版本 0.5.25（2024-10-20）；#1200（2026-10-17）詢問共同維護者，有人提到 fork `nightfall-yl/obsidian-third-party-sync`；2026 年的 issue 提到 Obsidian 1.13.4 下 WebDAV、行動版狀態列的問題，沒有 S3 相關的 |

- 來源：https://github.com/remotely-save/remotely-save （`docs/minimal_intrusive_design.md`、`docs/encryption/rclone.md`、
  `src/fsS3.ts`、`src/encryptRClone.ts`、`pro/src/sync.ts`；issue #571、#980、#1196、#1200）、https://github.com/fyears/rclone-crypt

## G. 取得影片、貼文與文章內容的方式（2026-11-28 查證）

使用者主要分享影片、短影音（Reels／Shorts）、貼文和文章，圖片很少。本節列出四個平台所有已知的取得方式，
包括違反平台條款或專案規則的方式（只為比較，不代表採用）。

- 實測環境：本機 curl、台灣住宅 IP、不帶 cookie 與憑證。**Cloudflare Workers 的出口 IP 是否被擋，四個平台都未確認**，
  要在 Worker 上實測。
- 「灰色」：不需登入、不違反專案規則「不爬取登入後內容」，但平台條款禁止未經許可的自動收集。
- 測試貼文：YouTube `dQw4w9WgXcQ`；Instagram NASA Reel `CoLINANJtMV`；X `jack/status/20` 與影片貼文 `1585341984679469056`；
  Threads `@zuck/post/DOMD1yDj9M4`。

### G1. YouTube

| 方式 | 拿得到 | 需求與費用 | 條款 | 實測 |
|---|---|---|---|---|
| Data API `videos.list` | 標題、說明（章節寫在說明裡）、tags、縮圖、時長、統計 | API key；1 單位，每日 10,000 | 合規；非授權資料最多保存 30 天（III.E.4.c） | 未測（沒有 key） |
| Data API `commentThreads.list` | 留言與回覆，每頁最多 100 筆 | 1 單位；只用 API key 是否足夠未確認 | 合規 | 未測 |
| Data API `captions.download` | 字幕 | OAuth，且要有影片編輯權限 | 合規，但他人影片不能用 | — |
| oEmbed `youtube.com/oembed` | 標題、作者、縮圖網址 | 不需 key | 官方文件未查到 | 200；`/shorts/` 網址也可以 |
| watch 頁內嵌 `captionTracks`、timedtext、innertube | 字幕（含自動字幕） | 不需登入；常要 PO token | **違反**：ToS 禁止爬蟲，robots.txt 擋 `/api/`、`/youtubei/` | watch 頁有 `captionTracks`；取字幕回 404 或空白；innertube `UNPLAYABLE` |
| yt-dlp、youtube-transcript-api | 字幕、影音、留言 | 要 Python 或執行檔，Worker 不能跑 | **違反** | — |
| Supadata（第三方） | 逐字稿 | 免費 100 點／月；逐字稿 1 點，AI 生成 2 點／分鐘 | 第三方代抓 | — |
| Gemini API 直接讀 YouTube 網址 | 模型看完整影片，產生摘要 | 預覽期免費，免費層每日最多 8 小時影片；免費層內容會用來改進產品（2026-12-12 重新查證見 G14） | 官方功能 | — |

- 影片本體與音軌：開發者政策 III.E.1.a 禁止下載或儲存影音內容，III.I.7 禁止分離音訊或影像。
- Shorts 判斷：一般影片走 `/shorts/<id>` 會 303 轉到 `/watch`，真正的 Shorts 不會轉（非官方行為）。
- 社群貼文：見 G1a（2026-12-18 查證）。
- 雲端 IP：youtube-transcript-api 說明 YouTube 封鎖許多雲端供應商 IP；沒有 Cloudflare 專屬報告（未確認）。
- 待核對：配額頁讀到 `search.list` 每日 100 次的獨立額度；Gemini 影片頁範例的模型名稱。
- 來源：https://developers.google.com/youtube/v3/determine_quota_cost 、https://developers.google.com/youtube/v3/docs/commentThreads/list 、
  https://developers.google.com/youtube/terms/developer-policies 、https://www.youtube.com/t/terms 、https://www.youtube.com/robots.txt 、
  https://github.com/jdepoix/youtube-transcript-api 、https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide 、https://supadata.ai/pricing 、
  https://aistudio.google.com/docs/video-understanding

### G1a. YouTube 貼文（Posts，2026-12-18 查證，#226）

| 方式 | 結果 | 狀態 |
|---|---|---|
| oEmbed `youtube.com/oembed` | 公開貼文 `/post/Ugkx1LonSRBBUqASv-J8j9_FesxwlMAhT3_e` 回 **404**；同時間影片網址回 200。舊版 Gleaner 把貼文送進 oEmbed，404 被當成失效連結 | 已實測（Gleaner 的 User-Agent，各 1 次） |
| Data API `posts.list` | 有 `postId`、`channelId` 參數，回傳貼文文字（`snippet.textDisplay`）、發布時間、圖片預覽；公開貼文不需授權。**目前在試辦階段，只開放給核准的合作夥伴（Google Cloud 專案），預計 2027 年全面開放**，另有獨立的 Post List Queries 配額 | 已查證，不能用 |
| Exa `/contents` | 兩則公開貼文（MrBeast、MKBHD）都回 `CRAWL_EMPTY_CONTENT`，沒有內容 | 已實測（Exa 連接器，各 1 次） |
| Gemini API 讀 YouTube 網址 | 官方文件只支援公開影片（G14），貼文不是影片 | 依文件推論，未測（URL context 見下一列） |
| Gemini URL context（`url_context` 工具，由 Google 讀網頁） | 3 則公開貼文、6 次 Interactions API 呼叫（`gemini-3.8-flash`），2 次逾時（120、180 秒）：只有一行字的貼文（MrBeast）讀到文字，但和網頁標題相同；長貼文（Rangsk）抓取狀態 success，模型回報頁面靠 JavaScript 產生、只讀到前端程式，沒有本文，回應附帶的標題是貼文前約 160 字元並截斷，一次用掉約 3.6 萬 tokens；另一則（Matt Wolfe）一次抓取成功、一次逾時。成功的呼叫要 50～143 秒。同時試的 `generateContent` 4 次都失敗（503 或 180 秒逾時） | 已實測（2026-12-18，使用者執行測試腳本），不採用：最多讀到截斷的標題，又慢又不穩 |
| 公開貼文網頁（og 標籤） | 未測。YouTube 條款禁止爬蟲（G1），也不在 G8 同意清單 | 不採用 |
| 第三方代抓（SearchApi、Scraperize 等） | 讀得到文字、投票、圖片 | 不採用（G8：不用第三方爬蟲服務） |

- 網址寫法：`youtube.com/post/<ID>`、`/@帳號/community?lb=<ID>`、`/@帳號/posts?lb=<ID>`、`/channel/<頻道>/community?lb=<ID>`
  （第三方服務文件列出的寫法；YouTube 說明頁只說貼文在頻道的「貼文」分頁）。
- 設計含意：目前不讀，標「待人工補充」請使用者貼上文字（Gemini URL context 實測也讀不到全文，見上表）；`posts.list` 開放後再評估改用（要 API key 的專案通過申請）。
- 來源：https://developers.google.com/youtube/data/reference/rest/v3/posts 、
  https://developers.google.com/youtube/data/reference/rest/v3/posts/list （2026-12-02、2026-12-11 更新）、
  https://support.google.com/youtube/answer/9409631 、https://www.searchapi.io/docs/youtube-post-api 、
  https://docs.scraperize.com/api-reference/youtube/community-post 、
  https://aistudio.google.com/docs/url-context （URL context：Interactions API、`url_context` 工具、每次最多 20 個網址、不支援 YouTube 影片，2026-12-18 讀取）

### G2. Instagram

| 方式 | 拿得到 | 需求與費用 | 條款與專案規則 | 實測 |
|---|---|---|---|---|
| oEmbed 不帶 token | 只有嵌入碼 html | 免費，1,000 次／小時 | 只准嵌入，用於分析「strictly prohibited」 | 200；加 `fields=author_name` 回 403 |
| Graph API（Business Discovery、hashtag、mentions） | 自己或授權專業帳號的內容 | token；讀他人要 App Review＋Business Verification | 合規，但不能依任意網址查 | — |
| 公開頁 og 標籤，瀏覽器 UA | 沒有 | — | — | 200，只有 JS 殼 |
| 公開頁 og 標籤，冒用 `facebookexternalhit` UA | 完整 caption、讚數、作者、縮圖；沒有影片 | 免費 | **灰色**，且冒用 Meta 爬蟲身分 | 200，og:description 約 1.4K 字 |
| `/embed/captioned/`，冒用爬蟲 UA | caption、作者、`video_url`（mp4 簽名網址） | 免費 | **灰色**，風險更高 | 200 |
| `?__a=1`、GraphQL | — | 通常要登入 | **違反** | 404 |
| Apify、HikerAPI 等第三方 | caption、影片、音訊、留言 | Apify 約 $2.3～2.7／1,000 筆；HikerAPI $0.0006／次起 | 第三方代抓，Meta 不授權 | — |
| instaloader、gallery-dl、yt-dlp | caption、影片、留言 | 匿名常被擋，常要登入 cookie；Worker 不能跑 | **違反專案規則**（登入後內容） | — |
| 使用者轉傳影片檔 | 影片檔（Bot 最多下載 20 MB） | 使用者操作 | 符合 | 已上線（階段 (c) 第 0 步） |

- IG App 分享 Reels 到 Telegram：推測送出的是連結，不是影片檔（未確認，要實機看）。
- IG 官方下載：公開帳號的 Reels 可在 App 內下載，創作者關閉下載時不行（Help Center 搜尋摘要，步驟未確認）。
- 來源：https://developers.facebook.com/docs/instagram-platform/oembed 、https://developers.facebook.com/docs/instagram-platform/overview 、
  https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/business-discovery 、
  https://www.facebook.com/apps/site_scraping_tos_terms.php 、https://apify.com/apify/instagram-scraper 、https://help.instagram.com/iphone-app/520831036611383

### G3. X

| 方式 | 拿得到 | 需求與費用 | 條款 | 實測 |
|---|---|---|---|---|
| oEmbed `publish.x.com/oembed`（已在用） | 作者、貼文文字 | 免費 | 官方公開端點 | 200 |
| 官方 X API v2 `GET /2/tweets/:id` | `note_tweet` 長文全文、影片 `variants`、`conversation_id`、`article` 欄位 | 開發者帳號；每筆 $0.005，同一 UTC 日同資源只算一次；沒有免費額度 | 合規 | 未測（要付費） |
| syndication `cdn.syndication.twimg.com/tweet-result?id=` | 文字、作者、互動數、圖片、影片 mp4 與 m3u8 | 免費；要帶 `token`（不帶時回 200 但內容是空物件 `{}`，2026-11-29 實測，見 G9） | **灰色**：未公開文件；開發者政策要求經 API 以外取得的內容先取得同意 | 200，影片貼文有多個 mp4 |
| fxtwitter `api.fxtwitter.com` | 文字、長文旗標、影片 mp4、引用；文件另有 thread 與 articles 路徑 | 免費，1,000 次／分鐘／IP | **灰色**（第三方轉抓） | 200，有 mp4 |
| 公開頁 og 標籤 | og:description（文字） | 免費 | **違反**：ToS 禁止 scraping | 200 |
| SocialData、TwitterAPI.io、Apify | 貼文、回覆 | SocialData $0.20／1,000 筆；其他價格未確認 | 第三方代抓 | — |
| yt-dlp、gallery-dl | 影片、圖、文字 | 常要 cookie；Worker 不能跑 | **違反** | — |

- 2026-12-27 實測（本機，Gleaner 的 User-Agent）：
  - syndication 全部回 403 `{"error":"Forbidden."}`（20 次以上，含 `jack/status/20`）。外部也有回報，開始時間說法不一（12/18 20:00 或 12/25 21:00 UTC）：
    https://github.com/huggingface/paperswithcode/pull/1419 、https://github.com/ofri-peretz/eslint/pull/2213 。沒有找到 X 的官方說明；
    加上嵌入元件的 Origin 標頭可以繞過，但那是冒用其他服務的身分，不採用。正式環境是否相同，由 log `x_syndication_failed` 確認。
  - oEmbed 只認貼文本身的網址：`/<帳號>/status/<ID>`、`/i/status/<ID>` 回 200，加上 `?s=35` 也是 200；
    `/status/<ID>/video/1`、`/status/<ID>/photo/1`、`/i/web/status/<ID>` 都回 404。
  - fxtwitter `/status/<ID>`：同一批貼文都回 200；影片在 `media.videos[].formats`（mp4 各畫質與 m3u8），引用在 `quote`，文章與長文見 G9a。不存在的貼文回 404。
- X Articles：官方 Articles API 只有建立與發布兩個端點；資料字典寫貼文的 `article` 欄位可取得文字（官方 API 未實測）。
  syndication 的 `article` 只有標題與約 38 字的開頭，沒有正文（2026-12-06 實測，見 G9a）。
- 回覆：只有官方 API 的 `conversation_id` 可靠；Spaces 未查。
- 修正 D1：同資源去重的期間是 UTC 日（午夜重設），不是滾動 24 小時。
- 來源：https://docs.x.com/x-api/getting-started/pricing 、https://docs.x.com/x-api/articles/introduction.md 、
  https://docs.x.com/x-api/fundamentals/data-dictionary.md 、https://x.com/en/tos 、https://docs.x.com/developer-terms/agreement-and-policy 、
  https://docs.fxembed.com/api/introduction 、https://docs.socialdata.tools/getting-started/pricing

### G4. Threads

| 方式 | 拿得到 | 需求與費用 | 條款 | 實測 |
|---|---|---|---|---|
| oEmbed 不帶 token | 只有嵌入殼，沒有全文、作者、媒體 | 免費 | 官方端點 | 200（`graph.threads.com` 與 `.net` 都可以）；假 ID 回 400 |
| 公開頁 og 標籤 | og:title（含作者）、og:description（開頭文字）、og:image | 免費 | **灰色**：robots.txt 與 Meta 自動收集條款禁止未經許可的自動收集 | 4 種 UA（含 GleanerBot）都 200，沒有登入牆；Twitterbot UA 沒有 og:description |
| 公開頁內嵌 JSON（`data-sjs`） | 疑似含全文；串文與媒體未確認 | 頁面約 660 KB | **灰色**，等同解析頁面 | 文字貼文看到開頭文字 |
| Threads API `GET /{media-id}` | 全文、媒體網址、作者 | `threads_basic` advanced access（App Review，app 要公開）；個人開發者能否通過未確認 | 合規 | — |
| `threads_keyword_search`、`profile_discovery`、`read_replies` | 搜尋、公開帳號貼文、自己貼文的回覆 | App Review；不能依網址查 | 合規 | — |
| Apify 等第三方、開源工具 | 全文、影片、回覆 | Apify 約 $0.5～10／1,000 筆 | **違反**條款；開源工具要瀏覽器或 Python | — |

- 修正 D3：Threads changelog（2026-03-03）寫明 oEmbed 可不帶 access token，實測確認。
- og:description 是否截斷、串文是否只給第一則、影片貼文有沒有 og:video：未確認。
- 串文與留言（2026-12-29 查證，#336；只採用作者自己接續的貼文，2026-12-29 使用者同意，見 G8）：公開頁內嵌 JSON 帶著留言，作者自己接續的貼文另外放在
  `text_post_app_info.self_thread.posts`。用 GleanerBot 的 User-Agent、不登入查 8 則存過的貼文，5 則看得到作者回覆自己的內容（2～3 則），
  其中 2 則是「看起來沒講完」的貼文。資料在頁面的 750～1,240 KB 處，要讀完整頁（約 0.9～1.3 MB，原本只讀前 512 KB），格式沒有文件、隨時可能改。
  robots.txt 對沒列名的程式是 `Disallow: /`，並寫明未經許可禁止自動收集；讀 og 標籤也在同一個限制內。
  官方 API 沒有依網址查別人貼文的方法：要先有 media ID，讀別人的公開貼文要 `threads_basic` advanced access（App Review），
  文件也沒寫 `/replies`、`/conversation` 能不能用在別人的貼文；oEmbed 只有嵌入框，條款禁止擷取內容。
- 網址只有 shortcode，換成 API 用的 media-id 的方法未確認。
- 來源：https://developers.facebook.com/documentation/threads/changelog 、https://developers.facebook.com/docs/threads/threads-media/ 、
  https://developers.facebook.com/docs/threads/get-started 、https://www.threads.com/robots.txt 、https://www.facebook.com/legal/automated_data_collection_terms

### G5. 影片與語音的理解（Cloudflare 上）

| 步驟 | 方式 | Free 可用？ | 成本 | 限制 |
|---|---|---|---|---|
| 語音轉文字 | Workers AI `@cf/openai/whisper-large-v3-turbo` | 可，用每日 10,000 Neurons | 46.63 Neurons／分鐘（`whisper` 41.14） | 輸入格式（能否直接吃 mp4）、大小、長度、中文品質文件未寫 |
| 語音轉文字 | `@cf/deepgram/nova-3` | 可 | 472.73 Neurons／分鐘 | 中文未確認 |
| 抽音軌與畫面 | Media Transformations Worker binding（`env.MEDIA`，`mode` 為 `audio`、`frame`、`spritesheet`） | 未確認（文件寫要為 zone 啟用） | 每月 5,000 次免費，之後 $0.50／1,000 次；binding beta 期間不計費；一張畫面 1 次，音訊每秒 1 次 | 輸入最多 100 MB、10 分鐘；H.264＋AAC／MP3；不支援本機模擬 |
| 抽音軌與畫面 | Stream 自動字幕 | 否 | 儲存 $5／1,000 分鐘、播放 $1／1,000 分鐘 | 要先上傳到 Stream，不適合 |
| 抽音軌與畫面 | Worker 內 WASM ffmpeg 或純 JS 解 mp4 | 未確認 | — | 128 MB 記憶體下沒有依據 |
| 看畫面 | `llama-3.2-11b-vision-instruct` | 可；第一次要送 `"prompt": "agree"` 同意 Meta 授權 | 輸入 4,410、輸出 61,493 Neurons／百萬 token | 每張圖折算幾個 token、中文能力未確認 |
| 看畫面 | `llama-4-scout`、`gemma-3-12b-it`、`mistral-small-3.1` | 可 | 輸入 24.5K～31.9K Neurons／百萬 token | 同上 |
| 直接看影片 | Workers AI | 沒查到能吃影片的模型 | — | — |
| 直接看影片（外部） | Gemini 2.5 Flash-Lite | 有免費層，但免費層內容會用來改進產品 | 影片約 100 token／秒；付費 $0.10／$0.40 每百萬 token | 20 MB 以下可直接附上 |

- 一則 60 秒 Reels 的量級估算（每張圖 token 數是假設）：Whisper 約 47 Neurons、4 張畫面約 44、70B 彙整約 122，合計約 215。
  每日 10,000 Neurons 約可處理 45 則；只轉錄不看畫面約 58 則。Media Transformations 一則約 64 次，5,000 次免費額度每月約 78 則。
- 來源：https://developers.cloudflare.com/workers-ai/platform/pricing/ 、https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/ 、
  https://developers.cloudflare.com/stream/transform-videos/ 、https://developers.cloudflare.com/stream/transform-videos/bindings/ 、
  https://developers.cloudflare.com/stream/pricing/ 、https://developers.cloudflare.com/workers-ai/models/llama-3.2-11b-vision-instruct/ 、
  https://aistudio.google.com/docs/pricing

### G6. 文章正文

- Workers AI `toMarkdown()`：支援 HTML、PDF、Office 等；「free for most format conversions」，圖片轉換會用模型計費；
  轉整份 HTML，不會自動去掉導覽列與廣告；大小與頻率限制文件未寫。
  來源：https://developers.cloudflare.com/workers-ai/features/markdown-conversion/
- Browser Run `/markdown`、`/content`：Free 每天 10 分鐘、每 10 秒 1 次請求（B8），只適合要執行 JavaScript 才有內容的頁面。
- HTMLRewriter、Readability 的 Workers 相容版本：本次未查官方來源（未確認）。

### G7. 從 Cloudflare Workers 實測（2026-11-28）

使用者同意後，部署一次性測試 Worker `gleaner-probe`（`tools/probe/`），測完即刪除。User-Agent 一律是
`Mozilla/5.0 (compatible; GleanerBot/1.0)`，不帶 cookie 或 token，測試目標同 G 節開頭。

| 端點 | 結果 |
|---|---|
| YouTube oEmbed | 200 |
| YouTube `/shorts/<一般影片>` | 303 轉 `/watch`，與本機相同 |
| Threads oEmbed（不帶 token） | 200 |
| Threads 貼文頁 | 200，沒有登入牆；og:title 39 字、og:description 203 字、og:image |
| Instagram oEmbed（不帶 token） | 200 |
| Instagram 貼文頁 | **200，有 og:description（1,569 字）與 og:title**；本機用瀏覽器 UA 只拿到 JS 殼，用 GleanerBot UA 從 Workers 卻拿得到 caption（不必冒用 Meta 爬蟲） |
| X oEmbed | 200 |
| X syndication（影片貼文） | 200，貼文文字 63 字、4 個 mp4 |
| fxtwitter（影片貼文） | 200，1 支影片 |
| Media Transformations binding（Workers Free 帳號，沒有自有 zone） | **可用**：16.6 秒 mp4（110 KB）抽出 m4a 136 KB（1.3 秒）、抽一張畫面 6 KB（55 毫秒） |
| `whisper-large-v3-turbo`，`audio` 給原始 mp4 的 base64 | **可直接讀 mp4**，約 1.2～5.8 秒；內容正確，但輸出簡體字 |
| 同上，加 `initial_prompt: "以下是台灣繁體中文的影片逐字稿。"` | **輸出繁體**，1.4 秒；只錯一字（「收件匣」→「收件俠」） |
| `whisper`（舊版），`audio` 給 mp4 的數字陣列 | 可讀，繁體，但錯字較多（「語音辨識」→「語音變式」），約 2～18 秒 |
| turbo 讀 Media 抽出的 m4a | 與直接讀 mp4 結果相同 |

- 測試影片：Windows 內建 zh-TW 語音合成的旁白，加 ffmpeg 測試畫面（H.264＋AAC），放在 `fixtures/probe.mp4`。
  合成語音比真人錄音清楚，真人影片的品質要在第 2 步用使用者的影片再測。
- 第二輪（同日，同一個測試 Worker，測完刪除）：
  - `audio` 改給 `{ body: ReadableStream, contentType: "video/mp4" }`：回 `AiError: 8001: Invalid input`，只能用 base64。
  - X 測試貼文最高畫質的 mp4（3,139,253 bytes）用 base64 送 turbo：成功，約 5 秒，沒有超過 CPU 限制。
  - `@cf/google/gemma-3-12b-it` 已不在 Workers AI 模型清單（`wrangler ai models list`，文件頁 404）；改用
    `@cf/google/gemma-4-26b-a4b-it`：清單標示 `vision: true`，授權連到 Gemma 4 license（不需要送 `agree`），
    $0.10／$0.30 每百萬 token（輸入／輸出）。圖片用 `{type:"image_url", image_url:{url:"data:image/jpeg;base64,…"}}`，
    `chat_template_kwargs: { enable_thinking: false }` 關閉推理。
  - Gemma 4 看 3 張 480 px 畫面：3 秒，`prompt_tokens` 836、`completion_tokens` 72，回應的 `usage.neurons` 約 9.6；
    用繁體中文正確描述色條與畫面上的數字。
- 結論：轉文字不需要 Media Transformations，Whisper 直接吃 Telegram 下載的 mp4；Media 只在要抽畫面時才用。
- 單次實測，不代表長期不會被擋或限流；正式程式仍要處理失敗並退回官方端點。

### G9. X 貼文實測（2026-11-29，階段 (c) 第 3 步）

本機驗收模式（`wrangler dev`，寫入測試收件匣），User-Agent 一律 `Mozilla/5.0 (compatible; GleanerBot/1.0)`，分類用 Claude Opus 5.5。

| 案例 | 結果 |
|---|---|
| syndication 不帶 token | **200，但內容是 `{}`**；G3 與 G7 只看了狀態碼。帶 `token`（由 ID 計算，`((id / 1e15) × π)` 轉 36 進位去掉 0 與小數點）或 `token=a` 都拿得到全文 |
| 影片貼文 `elonmusk/status/1585341984679469056` | 讀到全文與作者；mp4 有 4 種畫質，取最小的 480×270（256 kbps）；長度 9.3 秒 |
| 同上，Whisper | 影片只有環境聲，加繁體提示後 Whisper 生出同一句問句重複 7 次的假逐字稿；改為偵測重複句子後丟掉逐字稿、抽 3 張畫面，Gemma 4 正確描述 Twitter 標誌與走進辦公室的畫面 |
| 純文字貼文 `jack/status/20` | 讀到全文，閱讀範圍「網址＋分享備註＋X 貼文全文與作者」 |
| 不存在的貼文 `nobody/status/1` | syndication 沒有內容，退回 oEmbed 也回 404，分類寫「待補資料」 |

- 未實測：引用貼文、GIF、超過 10 分鐘的影片、下載超過 20 MB。長文（`note_tweet`）與 X 文章 2026-12-06 實測過，見 G9a
  （更正：原本假設 syndication 的 `note_tweet` 有全文，實測只有 `id`）。
- `x.com` 與 `twitter.com` 的同一則貼文目前算兩個來源（各自一頁），是既有的網址正規化行為。

### G9a. X 長文與文章（2026-12-06 實測）

用 G8 已同意的 syndication 端點、Gleaner 的 User-Agent，只查兩則：

| 案例 | 結果 |
|---|---|
| 長貼文 `poteto/status/2116576229319233596` | 回應有 `note_tweet`，但 `note_tweet` 只有 `{ id }`，**沒有 `text`**；`text` 只有前約 275 字（截斷） |
| X 文章（Article）`Remake___/status/2114696368883429580` | `text` 只有一個 t.co 短網址；回應有 `article: { title, preview_text（約 38 字）, id, rest_id, cover_media }`，**沒有正文** |

- syndication 拿不到長文全文與文章正文。官方 X API（`note_tweet.text`、`article` 欄位，每則 US$0.005，見 G3）拿得到，但使用者不想付費，沒有串接。
- fxtwitter 拿得到（2026-12-13 實測，G8 已同意的端點，Gleaner 的 User-Agent，各 1 次；`/status/<ID>` 不帶帳號也是 200）：

  | 案例 | syndication | fxtwitter `api.fxtwitter.com/status/<ID>` |
  |---|---|---|
  | 長貼文 `lucian__03/status/2131383369913274398` | 開頭約 275 字 | `is_note_tweet: true`，`text` 是全文 4,738 字（沒有 t.co 短網址） |
  | X 文章 `0xCodez/status/2124586834072330269` | 標題＋約 38 字開頭 | `article.content` 有 `blocks`（148 段：`unstyled`、`header-one/two`、清單、`blockquote`、`atomic`）與 `entityMap`，正文約 8,092 字；`atomic` 是圖片或分隔線 |

  2026-12-13 起 Gleaner 用 fxtwitter 補讀全文（使用者同意，#169）；fxtwitter 失敗時照下面的方式處理。
- Gleaner 的處理（2026-12-06 使用者決定，`src/platforms/x.ts`）：長貼文保留 `text` 給的那段（套用 `display_text_range`、t.co 換回原網址），
  閱讀範圍寫「X 長文只讀到開頭」；文章把 `article.title` 與 `preview_text` 當成讀到的內容，寫「X 文章只讀到標題與開頭」。
  卡片照建，收件匣頁面保留並標「待人工補充」，請使用者在「人工補充」貼上原文（流程見[架構](../ARCHITECTURE.md)第 4 節 (e) 的「原文不完整」）。

### G10. 平台內容實測（2026-11-29，階段 (c) 第 1、4、5、6 步）

本機驗收模式（`wrangler dev` 的試分類路由，與寫入測試收件匣兩則），User-Agent `Mozilla/5.0 (compatible; GleanerBot/1.0)`，
分類用 Workers AI Llama 3.3（測試用免費額度）。

| 案例 | 結果 |
|---|---|
| Threads `@zuck/post/DOMD1yDj9M4` 公開頁 | 200，665 KB；og 標籤在前 3 KB。og:title「Mark Zuckerberg (@zuck) on Threads」，og:description 是貼文開頭（**跨行**，原本的 meta 解析遇到換行會漏掉，已修正） |
| Instagram `p/CoLINANJtMV` 公開頁 | 用 curl 取得的頁面沒有 og 標籤（JS 殼）；**從本機 workerd 讀到 caption 與作者「NASA @nasa」**。兩者差在請求標頭（workerd 帶了 `Accept`），沒有冒用其他服務的 User-Agent |
| YouTube Data API（watch、shorts 網址） | 讀到標題、頻道、說明、長度 214 秒、熱門留言 5 則；這部影片的說明沒有章節 |
| 文章：MDN、Cloudflare 部落格、GitHub README | 正文 2,835、3,000（截斷）、1,986 字，分類正確 |
| 文章：iThome 新聞列表頁 | 列表頁也被當成正文（1,312 字的標題清單）；分類仍合理，可接受 |
| Vimeo oEmbed | 標題、作者、說明、長度 62 秒 |
| Reddit oEmbed（貼文） | 標題與作者；沒有內文 |
| Bluesky 公開 API | 作者與貼文全文 |
| 寫入測試收件匣（YouTube、IG 各一則） | 閱讀範圍「網址＋YouTube 標題、說明與熱門留言」「網址＋IG 貼文說明與作者」，摘要依內容寫出 |

- 未實測：有章節的 YouTube 影片、留言關閉的影片、Threads 讀不到時的退回、IG 被導到登入頁；這些只由自動測試涵蓋。
- IG 從 Cloudflare 上能讀到 caption 已在 G7 實測；部署後要再用正式 Bot 轉傳一則確認。

### G11. 其他主流平台（2026-11-29 查證，子代理只呼叫官方 oEmbed／公開 API，每平台至多 2 次）

| 平台 | 官方免登入方式 | 可取得內容 | 狀態 |
|---|---|---|---|
| Facebook | Graph API `oembed_video`／`oembed_post`，2026-06-15 起免 token（[公告](https://developers.facebook.com/blog/post/2026/06/15/tokenless-access-to-meta-oembed-apis/)），每端點每小時 1,000 次 | 只有 `html`。影片的 `html` 有 `<blockquote>`：標題、說明與發佈者；一般貼文（官方文件的範例貼文）只回空的 `<div class="fb-post">`，沒有文字。不回作者欄位與縮圖。`v25.0`、`v27.0` 都可用 | ⚠️ 本機讀得到影片文字，**Cloudflare 上讀不到**（見下方 2026-11-30 實測），目前暫時當書籤。舊版 oEmbed Read 說明只允許前端呈現、分析限去識別化彙總（[說明](https://developers.facebook.com/docs/features-reference/oembed-read/)），拿來分類沒有明文允許或禁止；**2026-11-29 使用者決定視為可用** |
| TikTok | `tiktok.com/oembed` | 實測只有 iframe，沒有標題與作者；官方寫即將棄用（[文件](https://developers.tiktok.com/doc/embed-videos)） | 讀不到內容，只當書籤 |
| Vimeo | `vimeo.com/api/oembed.json` | 標題、作者、說明、長度、縮圖 | ✅ 已支援 |
| Reddit | `reddit.com/oembed` | 標題、作者 | ✅ 已支援（貼文）；資料使用條款原文未能讀取 |
| Bluesky | `public.api.bsky.app`（[API 目錄](https://bsky.network/docs/advanced-guides/api-directory)） | 作者、全文、連結卡片；整串用同一組 API 的 `app.bsky.feed.getPostThread`（免 token，2026-12-29 實測：198 則直接回覆的熱門貼文約 2.1 MB、1.9 秒，一般 15～72 KB） | ✅ 已支援 |
| Mastodon | 各實例的 `/api/oembed`、`/api/v1/statuses/:id` | 標題、作者或全文；實例開 authorized-fetch 時回 401 | 未支援：網域不固定，要先判斷哪些網址是 Mastodon |
| Twitch、Tumblr | Helix API（app access token）、API v2（`api_key`） | 標題、作者等 | 未支援：要另外註冊 app 取得憑證 |
| LinkedIn、Pinterest、小紅書、抖音 | 沒有免登入的官方讀取方式 | — | 只當書籤 |
| Bilibili、Dcard、PTT | 沒有官方 API；只有非官方端點或網頁 | — | 只當書籤；要支援需使用者同意非官方端點 |

**2026-11-30 Cloudflare 實測（Facebook）**：正式 Worker 對 `graph.facebook.com/v27.0/oembed_video`（影片 `facebook/videos/10153231379946729`）
回 HTTP 200，但 `html` 只有 260 字元：有 `class="fb-video"` 的框，沒有 `<blockquote>`（沒有標題、說明與發佈者）。
同一個請求（相同 User-Agent 與 Accept）在本機回約 800 字元、含 `<blockquote>`；本機換 `Accept-Language` en-US、de-DE 結果相同，
所以差異來自連線來源（推測是 Cloudflare 的出口 IP 或地區），不是語系。紀錄來源：Workers Logs `facebook_oembed_failed`
`status=200 state=video_no_text_bq0_if0_fv1_fp0 count=260`。使用者決定 Facebook **暫時**當書籤，之後再找其他取得內文的方式。尚未試過的候選（都要先實測，有的需使用者另外同意）：
帶 app token 呼叫 oEmbed（要註冊 Meta app，回應是否不同未知）、`useiframe`／`omitscript` 等 oEmbed 參數、讀 Facebook 網頁（非官方，需同意，常需登入）。

2026-11-29 使用者決定：TikTok、LinkedIn、Pinterest、Dcard、PTT 等平台平常不用，不支援；之後專案開源、有人提出需求再研究。
Bilibili 使用者偶爾會看，但只有非官方端點；2026-11-29 使用者決定先不支援。

### G12. IG Reels 影片實測（2026-11-29）

使用者同意後（G8），以 Gleaner 的 User-Agent 讀公開 Reel `instagram.com/reel/Cc6Rir3lIvB`（樣本取自 Discourse 官方論壇的公開討論串）。

| 案例 | 結果 |
|---|---|
| 嵌入頁 `/embed/captioned/`（curl，本機） | 200，247 KB；有 `video_url`（`*.fbcdn.net` 的簽名 mp4 網址）、`video_duration` 20.133 與 caption。不必冒用其他服務的身分 |
| 下載 `video_url`（本機 Node 與 workerd） | 200，`video/mp4`，3,697,320 bytes |
| 網址解析 | 頁面裡的網址除了 `\/`、`\u0026` 外還有 `\u0025`（`%`）；只解開 `\u0026` 時網址錯誤。改為解開所有 `\uXXXX`，並加回歸測試 |
| Whisper 直接讀這個 mp4 | **失敗**：`3030: Failed to decode audio file`。改為遇到 3030 時用 Media Transformations 抽 m4a 再讀；抽不出音訊就當作沒有旁白 |
| 寫入測試收件匣（本機驗收，Workers AI） | 閱讀範圍「網址＋IG 貼文說明與作者＋影片畫面（3 張）」；這支 Reel 以音樂為主，沒有逐字稿，Gemma 4 正確描述 3 個場景 |

- 未實測：有人聲旁白的 Reel 經 m4a 轉逐字稿、從 Cloudflare 上讀嵌入頁與下載（要部署後用正式 Bot 確認）、超過 20 MB 或 10 分鐘的 Reel。
- 影片網址有簽名與期限，Gleaner 在分類當下讀嵌入頁並立刻下載，不保存網址。
- Threads 影片：沒有找到可測的公開影片貼文，公開頁是否有 `og:video` 未確認。Facebook 影片：oEmbed 不給影片網址，要拿影片得解析 Facebook 網頁，不在同意範圍內。

### G13. Exa 讀社群平台實測（2026-12-07）

使用者用自己的 Exa key 執行 `tools/probe/exa-social.mjs`（一次請求送出全部網址，`text.maxCharacters` 8,000），快取優先與
`maxAgeHours: 0`（即時抓）各跑一次，結果相同。

| 網址 | 結果 |
|---|---|
| X 一般貼文 `jack/status/20`、長文 `poteto/status/2116576229319233596`、文章 `Remake___/status/2114696368883429580` | 403 `SOURCE_NOT_AVAILABLE`，沒有內容 |
| Facebook 影片 `facebook/videos/10153231379946729` | 403 `SOURCE_NOT_AVAILABLE` |
| Instagram `p/CoLINANJtMV` | 403 `SOURCE_NOT_AVAILABLE` |
| YouTube `watch?v=dQw4w9WgXcQ`、同一支的 `/shorts/` 網址 | 成功，2,089 字，內容是**字幕**（含 `♪` 等字幕標記），另有標題與作者（頻道）；沒有說明欄與留言 |
| Threads `@zuck/post/DOMD1yDj9M4` | 成功，1,898 字：開頭、`# Thread`、作者帳號、日期，以及附加的長文全文；作者欄位是 null |

- 費用：每次 US$0.003，只算成功的 3 頁；回 403 的頁面不收費（回應的 `costDollars`）。
- 官方文件（<https://docs.exa.ai/reference/get-contents>，2026-12-07 查證）沒有列出支援或封鎖的網域，也沒寫 YouTube 會回字幕；
  搜尋的 `category: "tweet"` 已移除（回 400）。以上都以實測為準。
- 真實樣本（`--real`，使用者 2026-12-02～12-07 轉傳的 8 支 YouTube 與 4 篇 Threads，US$0.011）：
  - YouTube 一般影片 6 支：1 支回中文字幕（8,000 字，達上限）；5 支回的是**完整說明欄**（含連結與章節），不是字幕。
    Gleaner 用 Data API 說明的開頭 60 字比對，含這段就不當成字幕。
  - YouTube Shorts 2 支：1 支回英文內容（4,332 字，疑似 YouTube 自動翻譯的字幕，原片是中文）；1 支 `status: error`，沒有內容。
  - Threads 4 篇（含 1 個 `/share/` 分享短網址）：都讀到全文與帳號。這幾篇都是短貼文，og 標籤本來就有全文；
    Exa 的格式是「開頭、`# Thread`、帳號、日期、內文」，有一篇的內文少了第一行（開頭比較完整），Gleaner 取比較長的那段。
- 結論：YouTube 只有部分影片拿得到字幕（這次 8 支中 2 支）；Threads 對短貼文沒有多讀到東西，主要幫助分享短網址與附加長文的貼文。
- 未實測：超過 10 分鐘以上的長片字幕完整度、Threads 影片貼文。
- 用量估計（Notion 卡片 2026-12-02～12-06）：每天約 8 支 YouTube（含 Shorts）、5 篇 Threads，每月約 400 頁、約 US$0.4，
  免費方案每月 US$10 的 4% 左右。

### G8. 使用者已同意的官方以外端點（2026-11-28）

AGENTS.md「不爬取登入後內容」只允許下列項目。一律用 Gleaner 自己的 User-Agent、低頻、有快取，失敗就退回官方端點：

- X：`cdn.syndication.twimg.com/tweet-result`（貼文文字、影片 mp4、引用）；失敗時可用 `api.fxtwitter.com`（2026-12-27 起程式照做：整則改問 `/status/<ID>`）。
  syndication 讀到長文或 X 文章（只有開頭）時，也向 `api.fxtwitter.com/status/<ID>` 補讀全文與文章正文（2026-12-13 使用者同意，#169，實測見 G9a）。
  標「待人工補充」的 X 頁面再分享時重讀一次；部署後補齊既有頁面時每則間隔 60 秒（2026-12-13 使用者決定，#169）。
  同一位作者接續的其他貼文用 `api.fxtwitter.com/2/thread/<ID>`（2026-12-27 使用者同意，#336）：每則貼文問一次，只接同作者。
  2026-12-27 本機用 Gleaner 的 User-Agent 抽查存過的 40 則：40 則都回 200，16 則有同作者的後續（2～6 則），重問 5 則結果相同；中位數 1.2 秒，最慢 2.9 秒，回應最大 93 KB。
  往前接的部分依官方原始碼可能包含別人的貼文，這 40 則沒有遇到；拿不到整串時 `thread` 會是 `null`（官方規格，沒有遇到）。
  2026-12-13 本機用正式程式試抓收件匣 20 則「待人工補充」的 X 貼文：20 則都讀到全文（長文與 fxtwitter 全文長度差 0.4～2.6%，文章正文最長 8,184 字）。
- Threads：貼文公開頁的 og 標籤（作者與開頭文字、縮圖）；2026-12-29 起也解析同一頁內嵌的 JSON，只取同一位作者接在前後的貼文
  （使用者知道 robots.txt 與 Meta 條款禁止未經許可的自動收集後同意，#336）。只讀使用者分享的那一頁，不增加請求，不讀別人的留言。
- Instagram：貼文公開頁的 og 標籤（caption、作者、縮圖）。
- Instagram 嵌入頁 `/embed/captioned/` 的 `video_url`、`video_duration` 與 caption（2026-11-29 使用者同意，原本列在「不同意」）：
  只用 Gleaner 自己的 User-Agent，不冒用其他服務的身分；影片只從 Meta 的影片主機（`fbcdn.net`、`cdninstagram.com`）下載。實測見 G12。
- Exa 價格（2026-12-12 查證，[官方價格](https://exa.ai/docs/reference/pricing)、[計費](https://exa.ai/docs/reference/billing)）：
  Contents 每 1,000 頁 US$1（text、highlights 各算一次；摘要另加每 1,000 頁 US$1）。免費額度官方頁面說法不一致
  （定價頁：每月 US$10 加一次 US$10 獎勵；計費文件：新帳號完成設定送 US$10），以使用者的 Exa 後台為準。
  ADR 0009 重抓約 577 張卡片的原文，估計 US$0.6～1.2。
- Exa 的 `/contents`（`https://api.exa.ai/contents`，2026-12-03 使用者同意，#140）：只在網站明確拒絕 Gleaner（401、403、451、
  Cloudflare 驗證頁）或網域在黑名單上時，改向 Exa 拿這一頁的標題與內文；2026-12-06 起，暫時性錯誤（5xx、429、逾時）重試 3 次都失敗時也問 Exa
  （2026-12-06 使用者同意）。Exa 是有自己索引的搜尋服務，先用自己的快取，沒有才由它自己的
  爬蟲抓；Gleaner 不登入、不帶 cookie、不冒用身分。官方文件 <https://docs.exa.ai/reference/get-contents>、價目 <https://exa.ai/pricing>
  （2026-12-03 查證）：每頁內文 US$0.001；免費方案每月 US$10 額度、不需要信用卡；額度用完回 402。
  2026-12-03 實測：HKEPC 5 篇、關鍵評論網 1 篇、INSIDE 1 篇被 Cloudflare 擋下的文章，7 篇都從 Exa 快取讀到（1,130～3,000 字），共 US$0.007。
  key 沒設定、失效或額度用完時照原本標「待人工補充」（`src/inbox/services.ts`）。
- Exa 的 `/contents` 補讀 YouTube 字幕與 Threads 全文（2026-12-07 使用者同意）：讀取成功後，YouTube 影片向 Exa 拿字幕、
  Threads 貼文向 Exa 拿全文（實測見 G13）。YouTube 條款禁止直接抓網頁內嵌字幕（下方「不同意」），這裡由 Exa 自己的索引提供，
  使用者知道拿到的是同一份字幕後同意採用。補讀失敗時照原本讀到的內容處理。X、Facebook、Instagram 的網址 Exa 回 403，不問。
- 評估過、沒有採用（2026-12-03，#140）：Internet Archive Wayback（同 7 篇只有 1 篇有存檔）；Brave Search API（條款禁止儲存搜尋結果）；
  Google Custom Search JSON API（不開放新用戶，2027-01-01 停用）；Bing Search API（2025-08-11 停用）；
  網站自己的 WordPress REST、oEmbed、AMP 頁面（一樣被 Cloudflare 擋下）。
- 不同意：冒用 `facebookexternalhit` 等其他服務的 User-Agent；YouTube 網頁內嵌字幕、timedtext、innertube；
  任何第三方爬蟲服務（Apify 等）。Exa 是上面明確同意的例外（被擋的網站、YouTube 字幕、Threads 全文）。

### G14. Gemini API 讀 YouTube 網址（2026-12-12 查證，ADR 0009 Q53）

起因：ADR 0009 的新舊並排比較裡，4 支 YouTube 影片的 `reread_card` 都只讀到說明與章節，Exa 沒有回字幕（G13 的情況）。
Mia 卡片缺的細節（用什麼模型、花多少 token）只在影片的語音裡。以下由子代理讀官方頁面；頁面經小模型摘要，數字實作前要再核對一次。

| 項目 | 結果 | 狀態 |
|---|---|---|
| 是否仍可用、費用 | 仍在預覽，文件寫「available at no charge」；價格與限制可能改變 | 已查證 |
| 可讀的影片 | 只限公開影片，不支援私人與不公開影片 | 已查證 |
| 免費層每日上限 | 每天最多 8 小時 YouTube 影片；付費層沒有依影片長度的上限 | 已查證 |
| 每次請求 | 2.5 起最多 10 支影片；單支長度沒有 YouTube 專屬上限，一般影片在 1M context 下約 1 小時（預設解析度）或 3 小時（低解析度） | 已查證，解析度的說法有歧義 |
| 模型 | 文件寫所有 Gemini 模型都能處理影片；YouTube 範例用 `gemini-4-hydrogen`。2026-12-12 用 `GET /v1beta/models` 確認這個模型存在，另有 `gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`、`gemini-2.5-flash-lite` 等 | 已查證 |
| token 數 | 低解析度每秒約 100 token（每格 66 token、1 FPS，加音訊每秒 32 token）；較高解析度每秒約 300 token | 已查證 |
| 15 分鐘影片的成本（付費時） | 約 9 萬輸入 token：2.5 Flash-Lite 約 US$0.009、3.1 Flash-Lite 約 US$0.023、3.5 Flash-Lite 約 US$0.027；輸出另計約 US$0.003～0.005 | 依定價頁估算 |
| 免費層 RPM／TPM／RPD | 公開頁面沒列；使用者 2026-12-12 從 AI Studio「Rate Limit」頁截圖：Gemini 3.5 Flash Lite 與 3.1 Flash Lite 都是 15 RPM、250K TPM、500 RPD；2.5 Flash Lite 10／250K／20；Gemini 4 Hydrogen、3.8／3.6／3 Flash 都是 5／250K／20 | 已查證（使用者帳號的值） |
| 免費層資料使用 | 輸入與輸出會用來改進 Google 產品，人工審查員可能讀取（先和帳號、key、專案脫鉤）；條款建議不要送敏感或個人資料。付費層（綁 Cloud 帳單）不用於改進產品，只為防濫用短期記錄 | 已查證 |
| 台灣 | Gemini API 與 AI Studio 的可用地區包含台灣；頁面沒有分開寫免費層 | 已查證（免費層可用屬推論） |
| 帶時間點的重點與原話 | 文件只示範摘要；2026-12-12 實測（見下）可以照提示詞產生帶 `MM:SS` 的詳細筆記，並照原話引用關鍵句；不是完整逐字稿，有同音錯字 | 已實測 |
| YouTube 條款 | Gemini 的影片文件與 API 條款沒有個人用途的限制；YouTube 自己的條款這次沒讀 | **未查證** |

實測（2026-12-12，本機腳本，免費層 key，`gemini-3.5-flash-lite`，`mediaResolution: MEDIA_RESOLUTION_LOW`）：

| 影片 | 片長 | 輸入 token | 花費時間 | 讀到的關鍵事實 |
|---|---|---|---|---|
| Mia 码上 AI〈我让 Claude 把学 AI 做成了一个游戏〉 | 14:50 | 81,156（影片 80,992） | 21 秒 | 程式由 Claude Fable 5.2 寫、從第一行程式到上線 20 小時、Claude 讀寫過的 token「有七八億個」、800 多張圖、20 首主題曲由 AI 寫、三個土辦法（分工、內容進表格、親自驗收） |
| Mia 码上 AI〈你的野心，才是 AI 的瓶颈〉 | 9:07 | 49,855 | 17 秒 | Excel 實驗 24 分 53 秒交卷、60 多種公式、266 道自測全過、自己出 12 題找出剪下後公式歸零與日期報錯、2／5／10／100 倍各層的瓶頸、「除以 30」三分類 |

- 每秒約 91 token（低解析度），和文件的約 100 token 相符；15 分鐘影片約 8 萬 token，在 250K TPM 內。預設解析度約每秒 300 token，
  15 分鐘會超過 250K TPM，所以要用低解析度。
- 原話引用大致正確，但有同音錯字與名稱錯誤（例如「多靈國」、「坎史萊姆」）；第二支影片的筆記寫 Addy Osmani 是 Anthropic 的工程師，
  沒有核對是影片原話還是模型聽錯。卡片要標明「由 Gemini 看影片整理」，也不能當成逐字稿照原文保存。
- 舊卡片缺的「改了好幾版都不滿意」這次沒有讀到。

建議（Agent 推論，待使用者決定）：先用免費層，只送公開影片網址與固定提示詞，不送使用者的備註；只在讀不到字幕時使用；
卡片標明「由 Gemini 看影片整理」。實作前要使用者在 AI Studio 申請 key（Agent 不建立、不經手憑證），並確認模型名稱（建議 `gemini-3.5-flash-lite`：免費層 500 RPD）。

- 來源：https://aistudio.google.com/docs/video-understanding 、https://aistudio.google.com/docs/pricing 、
  https://aistudio.google.com/docs/rate-limits 、https://aistudio.google.com/docs/terms 、https://aistudio.google.com/docs/available-regions
  （`ai.google.dev/gemini-api/docs/*` 已 301 轉址到這些網址）。

## H. GitHub REST API（新版本提醒，#54，2026-12-07 查證）

- 最新正式版本：`GET /repos/{owner}/{repo}/releases/latest` 回傳最新的非草稿、非預覽版 Release，欄位 `tag_name`、`html_url`、
  `draft`、`prerelease`；沒有 Release 時回 404。文件的範例沒有帶認證，並說已發布的 Release 所有人都看得到（未登入可讀，推論）。
  來源：https://docs.github.com/en/rest/releases/releases
- 未登入的限額：每小時 60 次，依來源 IP 計算。超過時回 403 或 429，`x-ratelimit-remaining` 是 0。
  來源：https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- 一定要帶 User-Agent，沒有會被拒絕。來源：https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api
- 設計含意：Worker 每天查一次、只送固定網址與 `Gleaner (+https://github.com/Command1264/Gleaner)` User-Agent。
  Workers 對外的 IP 可能和其他服務共用，限額可能被別人用完：查不到時一小時後再試，不通知擁有者（未實測頻率）。

## I. OpenAI 相容 API 各家的差異（#21，ADR 0012，2026-12-22 查官方文件；只有 Anthropic 實測過）

共同點：`POST <位址>/chat/completions`、`Authorization: Bearer <key>`、回應的 `choices[0].message.content` 與 `usage`。差異：

| 服務 | 位址 | 固定輸出格式（`json_schema`） | 輸出上限的欄位 | 額度用完 |
|---|---|---|---|---|
| OpenAI | `https://api.openai.com/v1` | 支援；`strict` 要每個欄位都列在 `required`、物件都設 `additionalProperties: false` | `max_completion_tokens`（`max_tokens` 已淘汰，部分推理模型拒絕） | 429，`error.code` 是 `insufficient_quota` 等 |
| OpenRouter | `https://openrouter.ai/api/v1` | 依模型；不支援時請求失敗（狀態碼未載明） | 未確認 | 402 |
| Groq | `https://api.groq.com/openai/v1` | 只有部分模型；多餘的欄位回 400 | `max_completion_tokens` | 未載明 |
| DeepSeek | `https://api.deepseek.com`（沒有 `/v1`） | 不支援，只有 `json_object`，提示裡要出現「json」 | `max_tokens` | 402 |
| Mistral | `https://api.mistral.ai/v1` | 支援 | 文件只列 `max_tokens` | 未載明 |
| Anthropic 相容層 | `https://api.anthropic.com/v1` | 只收 `json_schema` 加 `strict: true`；`json_object` 回 400 | 兩個都收 | 未載明；照 Claude API 的訊息「credit balance is too low」判斷（還沒實際遇到） |
| Gemini 相容層 | `https://generativelanguage.googleapis.com/v1beta/openai/` | 細節未確認 | 細節未確認 | 未載明 |

- OpenAI：部分模型的 `temperature` 只接受預設值，所以 Gleaner 不送。拒答在 `message.refusal`，被截斷是 `finish_reason: "length"`，
  內容審查是 `content_filter`。圖片可以用 data URL。提示快取自動套用，命中的 tokens 在 `usage.prompt_tokens_details.cached_tokens`。
- OpenRouter 可能回 HTTP 200 但內容只有 `error`，或 `finish_reason: "error"`；403 可能是 key 的花費上限或內容審查。
- Anthropic 相容層用一般的 Claude API key，不支援提示快取。官方說它主要用來測試與比較，不建議正式使用；要長期用 Claude 請選 `anthropic:`。
  可以拿來驗收這個功能：Gleaner 第一種送出格式就是它接受的。2026-12-22 用 `claude-haiku-5-5` 實測：分類、整理、稽核、看圖、聯想詞都成功，圖片可以用 data URL，`usage` 有輸入與輸出的 tokens；模型不存在回 404，key 無效回 401。
- DeepSeek 的 `prompt_tokens` 是快取命中加未命中的合計。
- 本機的 Ollama 是 `http://localhost:11434/v1/`：Worker 連不到使用者電腦的 localhost，而且不是 https，這一版不支援。
- 設計含意：先送 `json_schema` 加 `max_completion_tokens`，被 400／422 拒絕時依序改 `max_tokens`、`json_object`，並暫時記住哪個模型不接受（`src/openai.ts`）。

來源：https://developers.openai.com/api/reference/resources/chat 、https://developers.openai.com/api/docs/guides/error-codes 、
https://developers.openai.com/api/docs/guides/structured-outputs 、https://openrouter.ai/docs/api-reference/errors 、
https://openrouter.ai/docs/features/structured-outputs 、https://console.groq.com/docs/openai 、https://console.groq.com/docs/structured-outputs 、
https://api-docs.deepseek.com/api/create-chat-completion 、https://docs.mistral.ai/api/endpoint/chat 、
https://platform.claude.com/docs/en/api/openai-sdk 、https://ai.google.dev/gemini-api/docs/openai 、https://docs.ollama.com/api/openai-compatibility

## 決策重點摘要
1. Workers Free 可用 Durable Objects，但僅限 SQLite 後端；Queues 也可用（Free 保留 24 小時，每日 10,000 operations）。DO alarms 可用。
2. Telegram 對非 2xx 會重試但次數文件未明；getUpdates 的未確認 update 最多留 24 小時；update_id 閒置一週後會跳號。getFile 上限 20 MB。
3. Notion 無文件化的冪等機制，需自建去重；免費 workspace 單檔 5 MiB；速率約 3 次／秒；建頁改用 data_source_id。
4. 免登入可得：X oEmbed（含作者與推文 html）；YouTube Data API 取 metadata，字幕無法下載；Threads／Instagram oEmbed 現已可無 token，但只回 html 與基本欄位，IG 已無 author_name／thumbnail，且禁止用於分析。
5. 低成本 LLM：Claude Haiku 5.5（$0.10／$0.50）、Gemini 2.5 Flash-Lite（$0.10／$0.40，有免費層）、Workers AI 小模型（每日 10,000 Neurons 免費）。
6. Obsidian 沒有可讓 Worker 直接寫入的官方 API；要走 R2（或 GitHub）加社群同步外掛。Graph view 的線只來自 `[[...]]` 內部連結，Worker 要自己產生連結圖才有意義。
7. 影片與貼文內容（G 節，2026-11-28）：合規又免費的路徑多半只拿得到 metadata（YouTube Data API、各家 oEmbed）；影片與全文要靠灰色端點（X syndication、Threads og 標籤、冒用爬蟲 UA 讀 IG）或付費官方 API（X 每篇 $0.005）。影片理解可用 Workers AI Whisper（約 47 Neurons／分鐘）；Workers 實測（G7）：Whisper turbo 可直接讀 mp4，加繁體提示就輸出繁體；Media Transformations 在 Free 帳號可用，只在要抽畫面時才需要。
