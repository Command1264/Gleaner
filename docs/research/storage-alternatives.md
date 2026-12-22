# Notion 替代品候選（2026-12-06）

Gleaner 目前用 Notion 存兩種資料：Telegram 收件的**收件匣**（暫存）與整理好的**卡片**；卡片再由 Worker 匯出到 R2、同步到 Obsidian。
使用者想**逐步**找 Notion 的替代品，不急著搬。這份是候選清單與之後怎麼驗證；方向記在
[ADR 0011](../adr/0011-storage-direction.md)，第 1 步已完成；自建儲存 2026-12-22 決定放在 VaultDO。

## 使用卡片的方式（2026-12-19 使用者說明）

- 只在 Telegram 和 AI Agent（Gleaner 的 MCP、Skill）操作卡片。
- Obsidian 只用來看關聯圖，不會逐張閱讀（目前沒有資料夾分類）。
- Notion 是「可有可無的儲存位置加中間商」：**不需要網頁或手機的編輯介面**。
  所以候選有沒有好用的 App 不加分；Worker 能不能直接寫、資料形狀合不合、能不能完整匯出才是重點。
- 這一輪的目標是「隨時換得掉」，不搬資料（使用者同意）。

## 為什麼要找

- 2026-09-01 起，Notion 免費方案對 API 寫入也計算「區塊總數」（多人 workspace 1,000、2026-11-23 以後建立的單人 workspace 5,000，
  刪除不退回）。目前的 workspace 是單人（訪客不算成員）且較早建立，估計不受影響。
  來源：<https://developers.notion.com/reference/workspace-block-limits>、<https://www.notion.com/help/understanding-block-usage>（2026-12-06 查證）。
- Notion MCP 的 SQL 查詢有整個 workspace 共用的用量額度；2026-12-06 遷移舊收藏卡片時用完兩次，各要等約 20～30 分鐘。
- 規則一再改變，Gleaner 不想綁死在單一服務上。

## 條件（2026-12-06 使用者決定）

1. 雲端託管，**不能跑在使用者自己的電腦上**；自架可以，只要部署在雲端（Cloudflare、VPS 等）。
2. 有官方 MCP，或能自己寫 MCP，讓 AI 查看、操作、記錄。
3. 能被程式操控（API），Cloudflare Worker 要能直接寫入。
4. 存得了收件匣與卡片（結構化欄位＋長文內文）；手機能看最好；資料能匯出。

## 候選

| 候選 | 寫入方式 | MCP | 費用 | 優點 | 要注意 |
|---|---|---|---|---|---|
| 1. Cloudflare 自建：D1 或 Durable Object＋R2＋Worker 上自製 MCP，Obsidian 當檢視 | Worker 原生 binding | 已經有（Gleaner 遠端 MCP，OAuth＋Telegram「允許」） | 約 US$0（見下方 2026-12-19 查證：D1 免費單一資料庫 500 MB） | 不被廠商綁住；收件匣（DO）、卡片向量、`/find`，以及**每張卡片的欄位與內文**（VaultDO 匯出時存下）已經不依賴 Notion | 沒有網頁編輯介面（使用者不需要）；要改寫約 700 行 Notion 相關程式 |
| 2. Fibery | REST／GraphQL；長文用 Markdown 寫入（`PUT /api/documents/{secret}?format=md`，另有批次端點；是否整份覆寫官方沒寫） | 官方遠端 MCP（`https://mcp.fibery.io/mcp`，OAuth，免費方案可用） | Free：實體不限、**資料庫 10 個**、檔案 1 GB、版本歷史 14 天；Standard US$12／人／月（年繳） | 最像 Notion（資料庫＋長文）；iOS／Android App（2025-12 推出） | 每 token 3 req/s、workspace 7 req/s；匯出（Markdown＋CSV）要手動、不能匯回；App 對使用者沒有加分 |
| 3. Supabase | Postgres REST | 官方託管遠端 MCP（`https://mcp.supabase.com/mcp`，OAuth，可唯讀、可限單一專案） | Free：500 MB 資料庫、1 GB 檔案、最多 2 個啟用中的專案，閒置 7 天暫停（1 年內可還原）；Pro US$25 起 | 標準 Postgres，匯出最不綁 | 多一個供應商；免費版會閒置暫停 |
| 4. Anytype（自架無頭 CLI） | API 預設只綁本機，要用 `--listen-address` 加反向代理或 Cloudflare Tunnel 開放；Bearer key | 官方 anytype-mcp 是 stdio，遠端要自己包 | 需要一台 VPS（約 EUR 4～7／月，未查證官方價格） | 有原生手機 App、又能自架（使用者不需要 App） | 無頭 CLI 用另建的機器人帳號＋account key，不靠使用者的恢復碼；但讓機器人加入使用者的空間時要不要恢復碼，官方沒寫。API key 可限空間、可唯讀；API v2 仍是 pre-release |

其他看過但不推薦：Airtable、NocoDB Cloud（免費額度比 Notion 還緊）、Tana、Heptabase、Capacities（要桌機或沒有免費 API）、
AFFiNE、AppFlowy（沒有穩定的寫入 API，伺服器開源版已封存；2026-12-17 重新查證，見下一節）、Outline（沒有結構化欄位）、Baserow（長文弱）。
各方案的數字多數來自官方頁面，部分只有第三方或社群資料；**都還沒有實測**。

### AppFlowy 重新查證（2026-12-17）

使用者分享的文章把 AppFlowy 當成 Notion 的自架替代品，所以依上面 4 個條件重新查了一次。結論不變：**不適合當 Gleaner 的儲存後端**。

| 條件 | 現況 | 判斷 |
|---|---|---|
| 3. Worker 直接寫入 | 官方 REST API 文件的網址是 `https://beta.appflowy.cloud`，驗證只列使用者登入換來的 JWT（`POST /gotrue/token`），沒有 API token。資料庫列有新增、upsert、列出，文件沒有刪除；**沒有讀寫頁面內文的端點**。 | 不符：卡片的摘要與重點是內文，收件匣頁面整理後要刪除；Worker 還得保存使用者的登入憑證 |
| 2. MCP | 沒有官方 MCP；只有社群套件（例如 PyPI 的 `appflowy-mcp`，本機執行）。 | 不符 |
| 1. 雲端託管 | 官方託管：Personal 免費，儲存 100 MB、單檔 7 MB；Pro US$12／人／月（年繳）。自架是 Docker Compose，要一台 VPS，不能放在 Workers。 | 勉強：免費額度對有圖片的卡片太小 |
| 4. 能匯出、不被綁住 | 伺服器 repo `AppFlowy-Cloud`（AGPL）2026-09-11 封存，之後的自架與託管版改用閉源的商業授權分支，自架免費層只有 1 個使用者。桌面與手機 App 仍是 AGPLv3 開源。 | 開源核心已停止維護 |

社群開發者回報：用 API upsert 的資料列不會加進任何檢視，介面上看不到；只有單一來源，沒有官方確認。

重新評估的條件：官方提供可長期使用的 API token、能寫頁面內文與刪除資料列的穩定 API，以及遠端 MCP。

來源（2026-12-17 查證）：
<https://github.com/AppFlowy-IO/AppFlowy-Cloud>（封存與商業授權說明）、
<https://github.com/AppFlowy-IO/documentations/blob/main/documentation/appflowy-cloud/openapi/README.md>（REST API）、
<https://appflowy.com/pricing>（價格）、<https://github.com/AppFlowy-IO/AppFlowy>（App 授權）、
<https://github.com/weironz/appflowy_mcp/pull/4>（社群回報的檢視問題）。

### 2026-12-19 重新查證（只看官方頁面，沒有註冊、沒有實測）

| 項目 | 結果 | 來源 |
|---|---|---|
| D1 免費額度 | 每日讀 500 萬列、寫 10 萬列（00:00 UTC 重設，超過時到重設前所有查詢都失敗）；帳號總量 5 GB，但**單一資料庫上限 500 MB**（Paid 10 GB）；每次 Worker 呼叫最多 50 個查詢；單列 2 MB；Time Travel 還原 7 天 | <https://developers.cloudflare.com/d1/platform/limits/>、<https://developers.cloudflare.com/d1/platform/pricing/> |
| Durable Objects（SQLite） | 免費方案可用（只有 SQLite 後端），帳號總共 5 GB，每日讀寫列數和 D1 相同；單一物件在免費方案的上限，官方頁面寫了 10 GB 和 1 GB 兩種，**未確認**；D1 與 DO 的免費額度是否共用，**未確認** | <https://developers.cloudflare.com/durable-objects/platform/limits/>、<https://developers.cloudflare.com/durable-objects/platform/pricing/> |
| R2 | 免費 10 GB-月不變；Paid Standard 漲到 US$0.0185／GB-月 | <https://developers.cloudflare.com/r2/pricing/> |
| Cloudflare 遠端 MCP 官方做法 | 改用無狀態的 `createMcpHandler`，`McpAgent` 已標為淘汰；OAuth 用 `@cloudflare/workers-oauth-provider`（Gleaner 已經在用） | <https://developers.cloudflare.com/agents/guides/remote-mcp-server/> |
| Fibery | 官方 FAQ 確認免費方案能用 API 與 MCP；免費方案資料庫 10 個、版本歷史 14 天 | <https://fibery.com/101-questions-about-fibery>、<https://fibery.com/pricing> |
| Supabase | 官方 MCP 是託管的遠端服務；免費方案最多 2 個啟用中的專案 | <https://supabase.com/docs/guides/getting-started/mcp>、<https://supabase.com/pricing> |
| Anytype | 無頭 CLI 用機器人帳號與 account key；API key 可限空間、唯讀；官方 MCP 仍是本機 stdio | <https://github.com/anyproto/anytype-cli>、<https://github.com/anyproto/anytype-mcp> |

### 新候選（2026-12-19，只看官方頁面，部分只有第三方資料，都沒有實測）

| 候選 | Worker 寫入 | MCP | 費用 | 判定 |
|---|---|---|---|---|
| GitHub 私有 repo（每張卡片一個 Markdown＋frontmatter） | REST `fetch`＋token；多張卡片用 Git Data API 合成一個 commit；建立／更新與刪除不能同時送，要排隊 | 官方遠端 MCP（`https://api.githubcopilot.com/mcp/`） | 免費；寫入每分鐘 80、每小時 500 次 | **符合**：唯一四個條件全符合又免費。`git clone` 就是完整匯出，Obsidian 可以直接把 repo 當 vault。分類與標籤的篩選要另建索引，圖片留在 R2；token 的有效期與更新方式未查證 |
| Cloudflare Artifacts（Git 相容儲存，2026-12-10 正式推出） | binding 與 REST **只能讀**；寫入要走 git push，Worker 內要用 isomorphic-git 之類（可行性未查證） | 沒有，自己包 | Workers Free：每日 1,000 次操作、總量 100 MB | **也許**：不多一個供應商，但寫入路徑要自己做 |
| Karakeep Cloud（原 Hoarder） | REST＋API key | 官方，本機 stdio | Free 只有 50 筆；Pro US$4／月 | **也許**：有 AI 標籤與全文搜尋，但一筆一個網址、沒有自訂欄位，較適合收件匣、不適合卡片庫 |
| Memos（自架） | REST＋token | 內建遠端 MCP，含語意搜尋 | 軟體免費，要一台 VPS | **也許**：MCP 最完整，但沒有結構化欄位，要維運 VPS |
| Turso、Neon、Convex | 都能從 Worker 寫 | 前兩者有官方遠端 MCP | 免費額度都夠 | **不如 D1**：沒有多出 Gleaner 需要的能力。Turso 2026-10 被 Supabase 收購；Neon 的 Postgres 全文＋向量搜尋，可以當 `/find` 改進（#256）的備案 |
| Raindrop.io、Linkwarden、Coda（已改名 Superhuman Docs） | 都有 REST | Raindrop 官方遠端 MCP（完整版要 Pro）；Linkwarden 只有社群版；Coda 要付費 | — | **不推薦**：長內文與多來源放不下，或 MCP 要付費 |

淘汰：Readwise Reader（超過預算、定位是閱讀器）、Mem（API 要 Pro、沒有欄位）、Reflect（API 只能附加到每日筆記）、
Craft（另一個有介面的筆記服務）、SiYuan（只有社群 MCP）、Xata（託管免費方案已取消，第三方資料）、
PocketBase／PocketHost（免費方案說法矛盾、被 D1 支配）。Logseq 同步與 Omnivore 的後繼者沒有深入查證。

### 2026-12-22 再查 Cloudflare 的儲存服務（表格只看官方頁面）

使用者要求確認 Cloudflare 上有沒有比 VaultDO 更適合存卡片的服務。結論：沒有找到，放在 VaultDO。

| 服務 | 免費方案與限制 | 判定 | 來源 |
|---|---|---|---|
| Durable Object 的 SQLite（VaultDO，現有） | 帳號共 5 GB；每日讀 500 萬列、寫 10 萬列。單一物件上限：常見問題寫免費方案 1 GB，限制表只寫 10 GB。可還原到 30 天內任一時間點；`cf durable-objects export` 匯出 `.sqlite`；Data Studio 可看與改資料。後三項能不能在免費方案用，**官方沒寫**；前兩項實測可用（見下面「免費方案實測」） | **採用** | <https://developers.cloudflare.com/durable-objects/platform/limits/>、<https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/>、<https://developers.cloudflare.com/durable-objects/observability/data-studio/> |
| D1 | 每日額度和 DO 相同；單一資料庫 500 MB；還原 7 天；`wrangler d1 export` 匯出（有 FTS5 虛擬表時要先刪掉） | 可行，沒有比較好 | <https://developers.cloudflare.com/d1/platform/limits/>、<https://developers.cloudflare.com/d1/reference/time-travel/>、<https://developers.cloudflare.com/d1/best-practices/import-export-data/> |
| AI Search（原 AutoRAG） | 每月語意與全文查詢各 1,000 次、儲存 10 GB-月；2026-12-01 起計費；內建儲存與混合搜尋，支援 bge-m3（輸入上限 512 token）。匯出方式**官方沒寫** | 不當主要儲存；之後想改進 `/find` 時可以用同一組查詢比較 | <https://developers.cloudflare.com/ai-search/platform/limits-pricing/>、<https://developers.cloudflare.com/ai-search/configuration/models/supported-models/> |
| Artifacts | 每日 1,000 次操作、帳號共 100 MB；binding、REST 與 2026-12-17 的 SDK 都沒有寫入檔案的方法 | 不適合 | <https://developers.cloudflare.com/artifacts/api/workers-binding/>、<https://developers.cloudflare.com/artifacts/platform/limits/> |
| Workers KV | 每日寫 1,000 次；改了之後其他地點可能要 60 秒以上才看得到；沒有交易 | 不適合 | <https://developers.cloudflare.com/kv/platform/limits/>、<https://developers.cloudflare.com/kv/concepts/how-kv-works/> |
| Workers KV Instant | private beta；每個 namespace 1 MB、每秒寫 1 次 | 放不下 | <https://developers.cloudflare.com/kv/platform/limits/> |
| Vectorize | 免費方案存 500 萬維度（bge-m3 約 4,800 筆） | 只存向量，不存卡片 | <https://developers.cloudflare.com/vectorize/platform/pricing/> |
| Hyperdrive | 連到別家的 Postgres 或 MySQL，本身不存資料 | 不適合 | <https://developers.cloudflare.com/hyperdrive/> |

限制：更新紀錄頁只讀得到 2026-12-17 以後的項目，9 月到 12 月中的新服務另外只看了部落格的 storage 標籤，可能有遺漏。

### 2026-12-22 免費方案實測（VaultDO 的 SQLite）

使用者同意後，在免費方案的測試帳戶部署一次性 Worker，用正式的 `VaultDO` 程式（develop `5996fe2`），測完即刪除。

| 項目 | 結果 |
|---|---|
| 時間點還原 | 可用。清空副本後，用書籤（`getCurrentBookmark`）還原，張數與大小都和清空前相同；`onNextSessionRestoreBookmark` 回傳的書籤可以再反悔。用時間找書籤（`getBookmarkForTime`）只試一次，回到指定時間約 1 分鐘前的狀態，所以改資料前要先記下書籤 |
| 匯出 | 可用（`cf` 1.2.0）。下載的 `.sqlite` 通過 `integrity_check`，張數與線上相同；也能指定書籤或時間 |
| 匯出的延遲 | 匯出的是冷儲存裡的狀態。補存剛做完時匯出，檔案裡還沒有副本的資料表，過一會兒再匯出才有；剛產生的書籤回 409「Retry in a minute」。備份前要等一下，並核對張數 |
| 補存（假資料 40 張） | 39 張約 25 秒存完，61 次 alarm 全部成功；CPU 中位數 2 ms、最大 27 ms，沒有被中止。另一張刻意做成約 1.9 MB，照設計算失敗，不影響其他張 |
| 補存（Notion 測試卡片 4 張） | 4 張都存完。抽一張和 Notion 原頁比對，24 個區塊、12 個欄位都在，包含收合區塊底下的內容 |

測試 Worker 沒有測到的逐字稿、圖片與 700 張的規模，同日在正式環境補存時確認（版本 `9db2d0d5`，用後台 Data Studio 只讀查詢，免費方案可用）：

- 715 張約 41 分鐘補完，失敗 0；之後新增的卡片自動存進副本。副本共約 3.1 MB，最大一張約 83 KB。
- 逐字稿 109 份（107 張卡片），收合區塊沒有空的；最長的一份約 3,000 字，和 Notion 原頁比對，段落數與結尾相同。
- 圖片區塊 90 個（19 張卡片），和圖片匯出的紀錄逐一對上，沒有缺漏。圖片檔本身在 R2，不在副本裡。
- 每日資料庫讀取從 11% 升到 40%（免費額度 500 萬列，約 145 萬列，含 Bot 平常的使用），比事前估計的約 100 萬列多。
- 補存期間有 6 次排程不是正常結束，部署前一天也有 3 次；看了其中一筆，是 `canceled`、CPU 0 ms。原因沒有查，資料沒有缺漏。

## 建議的驗證順序（每一步都可以退回 Notion）

1. ✅ 在 Worker 的遠端 MCP 加**唯讀**工具（2026-12-19，PR #257，2026-12-21 驗收時在正式環境使用）：`find_cards`（同 `/find`）、`get_card`（讀匯出的卡片）、
   `get_status`（同 `/status`），讓 Claude 不經過 Notion 也能查資料。不改 Notion 流程。
2. 抽出卡片儲存介面，同時寫 Notion 與自建儲存，觀察一個月。自建儲存放 VaultDO 的 SQLite（2026-12-22 決定，見 ADR 0011）。
3. 改成以自建儲存為準，Notion 變成選用的看板（使用者不需要編輯介面，可以完全關掉）。
4. 視需要：把卡片原文另存到 GitHub 私有 repo（可攜、Obsidian 直接讀），取代或補充 R2 的加密匯出；
   要網頁或手機編輯介面時再實測 Fibery。

每一步都要改程式或建立雲端資源，開始前先問使用者。

各平台在編輯分類與標籤上的限制見 [編輯分類與標籤的限制](taxonomy-editing-limits.md)（2026-12-09）。
