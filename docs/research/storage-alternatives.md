# Notion 替代品候選（2026-12-06）

Gleaner 目前用 Notion 存兩種資料：Telegram 收件的**收件匣**（暫存）與整理好的**卡片**；卡片再由 Worker 匯出到 R2、同步到 Obsidian。
使用者想**逐步**找 Notion 的替代品，不急著搬。這份是候選清單與之後怎麼驗證，還沒有開始實作。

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
| 1. Cloudflare 自建：D1 或 Durable Object＋R2＋Worker 上自製 MCP，Obsidian 當檢視 | Worker 原生 binding | 自己寫（遠端 MCP 可先用 API key 標頭驗證） | 約 US$0（D1 免費：每日寫 10 萬列、讀 500 萬列，總量 5 GB） | 不被廠商綁住；收件匣（DO）、卡片向量與 `/find` 已經不依賴 Notion | 沒有網頁編輯介面；要改寫約 700 行 Notion 相關程式 |
| 2. Fibery | REST／GraphQL；長文用 Markdown 寫入（`PUT /api/documents/{secret}?format=md`，整份覆寫） | 官方遠端 MCP（`https://mcp.fibery.io/mcp`，OAuth，免費方案標「Unlimited」） | Free：實體不限、檔案 1 GB；Standard US$12／人／月（年繳） | 最像 Notion（資料庫＋長文）；iOS／Android App（2025-12 推出） | 每 token 3 req/s、workspace 7 req/s；免費方案能否用 API 文件沒明寫；匯出（Markdown＋CSV）要手動、不能匯回 |
| 3. Supabase | Postgres REST | 官方 MCP，可設唯讀 | Free：500 MB 資料庫、1 GB 檔案，閒置 1 週暫停；Pro US$25 起 | 標準 Postgres，匯出最不綁 | 沒有編輯介面；多一個供應商；免費版會閒置暫停 |
| 4. Anytype（自架無頭 CLI） | API 預設只綁本機，要用 `--listen-address` 加反向代理或 Cloudflare Tunnel 開放；Bearer key | 官方 anytype-mcp 是 stdio，遠端要自己包 | 需要一台 VPS（約 EUR 4～7／月，未查證官方價格） | 唯一有原生手機 App、又能自架的選項 | 沒有傳統帳號密碼，登入只靠**恢復碼（recovery phrase）**：使用者之前試用時覺得麻煩、現在不確定還記不記得；工具新、整條鏈路單點，API key 外洩等於開放全部空間 |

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

## 建議的驗證順序（每一步都可以退回 Notion）

1. 在 Worker 加一個**唯讀**的遠端 MCP（`find`、讀卡片、看收件匣狀態），讓 Claude 不經過 Notion 也能查資料。不改 Notion 流程。
2. 抽出卡片儲存介面，同時寫 Notion 與 D1，觀察一個月。
3. 改成以 D1 為準，Notion 變成選用的手機看板。
4. 要網頁或手機編輯介面時，再用測試帳號實測 Fibery（免費方案的 API、手機編輯、匯出）。
   Anytype 只在使用者找回或重設恢復碼、並接受自架 VPS 之後才做小範圍試用。

每一步都要改程式或建立雲端資源，開始前先問使用者。

各平台在編輯分類與標籤上的限制見 [編輯分類與標籤的限制](taxonomy-editing-limits.md)（2026-12-09）。
