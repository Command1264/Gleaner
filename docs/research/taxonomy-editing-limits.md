# 編輯分類與標籤：Notion 與替代平台的限制（2026-12-09）

為了讓使用者和本機 AI Agent 能改分類與標籤（新增、改名、合併、刪除，再把既有卡片改成新的分類），
查了 Notion 與 [Notion 替代品候選](storage-alternatives.md) 在這件事上的限制。規劃見 GitHub Issue #133。

資料都是 2026-12-09 用網頁讀取查到的，官方頁面多半沒有更新日期，有日期的寫在後面。
標「官方」的是官方文件或價格頁；標「第三方」的是社群或報導；標「沒找到」的是查不到，不要當成沒有限制。**都還沒有實測。**

## 目前的資料（2026-12-09，正式卡片資料庫，Notion SQL 唯讀查詢）

- 卡片 522 張。分類有 12 個在用，**「生活與其他」166 張（32%）**，其次是「模型與推論」60 張；其餘每個 14～46 張。
- 「生活與其他」裡的卡片標籤：心理與健康 50、產業趨勢 41、娛樂 32、小工具 24、職涯與個人品牌 19、課程與教學 15、投資 8，其他都在 7 以下。
  可以看出至少有「產業趨勢（AI 新聞）」「心理與健康」「娛樂」「職涯」幾群量夠大、可以拆成自己的分類。
- 卡片標籤 32 個都有人用，「其他」只有 7 張；標籤的問題比較小，主要是分類。

## Notion

### 選項（分類是 select、標籤是 multi_select）

- **REST API 不能改選項名稱**：更新 data source 的屬性時，`options` 是「要保留的完整清單」，沒列到的選項會被移除、新名稱會新增；
  官方寫明 API 不改既有選項的名稱，要在 Notion 裡改。（官方：<https://developers.notion.com/reference/update-data-source-properties>）
  - 所以 Gleaner 要改名或合併時，只能「新增新選項 → 把每張卡片改成新選項 → 移除舊選項」。
  - 在 Notion 畫面裡改名時，**選項的 ID 不變**（官方：<https://developers.notion.com/reference/property-object>），
    Gleaner 如果記住選項 ID，可以偵測到使用者在 Notion 裡改了名稱。
  - 移除選項後，還掛著那個值的頁面會怎樣，文件只說「改變可選的標籤，不改單一頁面已選的標籤」，沒有寫清楚。
    **實測（2026-12-10，測試資料庫「卡片（測試）」，3 張假卡片，用 Notion MCP 的 ALTER 移除選項）**：移除後頁面上的值
    **看不到了**（被藏起來）；再加回**同名**的選項，原本的值又出現。所以值沒有真的改掉，只是選項不見時不顯示。
    Gleaner 改名、合併、刪除時一定要先把每一頁的值改掉，確認沒有頁面還用舊名稱，最後才移除舊選項（#133 第 2c 步）。
    REST API 用選項 ID 改名沒有實測（API 文件寫明不支援改名）。
  - 選項顏色與說明可以用 API 改（2026-10-09 起）。
- 選項名稱不分大小寫必須唯一，**不能有逗號**；沒找到名稱長度上限。（官方：property-object）
- 每個 select／multi_select 最多 100 個選項；整個資料庫的欄位定義（schema）不能超過 50 KB，選項多、說明長都會算進去。
  （官方：<https://developers.notion.com/reference/update-a-data-source>）Gleaner 自己的「標籤最多 100 個」規則剛好等於 Notion 的上限。
- Notion 的檢視（view）如果用舊選項篩選，舊選項移除後那個篩選會失效，要手動改（推論，未實測）。

### 速率與大小

- 每個 integration 每分鐘 180 次（約每秒 3 次，Free 與 Plus）；Business 以上每分鐘 600 次。另外有整個 workspace 共用的上限，
  數字沒公布，Retry-After 可能超過 60 秒。429／529 要照 `Retry-After` 等。（官方：<https://developers.notion.com/reference/request-limits>，
  固定 60 秒的計算窗 2026-09-09 起、workspace 上限 2026-06-16 起）
- 查詢 data source 另有約每秒 3 次的限制；單一查詢最多回 10,000 筆（2026-04-20 起）。（官方：<https://developers.notion.com/reference/query-a-data-source>）
- 一次請求最多 1,000 個區塊、500 KB；文字最多 2,000 字元；陣列最多 100 個。（官方：request-limits）
- **估計**：改 500 張卡片的分類要 500 次更新，照每秒 3 次至少約 3 分鐘，要在背景分批做並顯示進度，不能和本機 Agent 的 Notion 操作同時跑。

### 方案與區塊上限

- 2026-09-01 起免費方案對 API 寫入也算區塊總數：多人 workspace 1,000、2026-11-23 以後建立的單人 workspace 5,000，**較早建立的單人 workspace 不限**。
  使用者的 workspace 是 2023 年建立的單人 workspace，不受影響；而且改分類只改欄位，不新增區塊。（官方：<https://developers.notion.com/reference/workspace-block-limits>）
- 免費方案：單一檔案 5 MB、頁面歷史 7 天、垃圾桶保留 30 天。（官方：<https://www.notion.com/pricing>、<https://www.notion.com/help/duplicate-delete-and-restore-content>）

### Notion MCP（本機 Agent 目前用的）

- 每次工具呼叫都算進一般 API 的速率上限；等待 2 秒以內自動重試一次，否則直接回錯誤。（官方：<https://developers.notion.com/guides/mcp/rate-limits>）
- SQL 與 rows 查詢有**整個 workspace 共用、每小時的額度**，數字沒公布，用完回 `usage_limit_reached`；2026-12-06 遷移卡片時用完兩次就是這個。
  用已存的檢視（view mode）查詢不算這個額度。（官方：<https://developers.notion.com/guides/mcp/tools-databases-reference>）
- 用 MCP 更新選項也是「列出全部要保留的」，沒寫能改名。
- 免費方案只能用 OAuth 連 MCP；不經瀏覽器登入的 MCP token 只有 Business 以上有，所以 **Worker 在免費方案上沒辦法用官方方式當 Notion MCP 的 client**（和 #72 有關）。
  （官方：<https://developers.notion.com/guides/mcp/get-started-with-mcp>）

## 替代平台

### 1. Cloudflare 自建（D1 或 Durable Object 的 SQLite＋自己的 MCP）

- 分類、標籤用「標籤表＋卡片標籤關聯表」存，改名、合併都是一句 SQL，可以在一個交易裡完成；沒有選項數量的平台限制。
- D1 免費：每天讀 500 萬列、寫 10 萬列（UTC 0 點重設，超過就回錯誤），總量 5 GB、單一資料庫 500 MB、帳號最多 10 個資料庫。
  每次 Worker 呼叫最多 50 個查詢（`db.batch()` 算一個），每個查詢最多 100 個綁定參數、SQL 長度 100 KB、執行 30 秒。
  （官方：<https://developers.cloudflare.com/d1/platform/pricing/>、<https://developers.cloudflare.com/d1/platform/limits/>）
- Durable Object 的 SQLite：免費方案每個物件 1 GB、帳號 5 GB；Gleaner 的收件匣已經用這個。（官方：<https://developers.cloudflare.com/durable-objects/platform/limits/>）
- 改 500 張卡片的分類約寫 500～1,000 列，遠低於每天 10 萬列。
- MCP：Cloudflare 有遠端 MCP 的做法（Streamable HTTP，可以不驗證或用 Workers OAuth Provider 接 GitHub、Google、Cloudflare Access）。
  （官方：<https://developers.cloudflare.com/agents/guides/remote-mcp-server/>）免費方案能不能用沒查到。
- 缺點：沒有現成的編輯畫面（Gleaner 已經有 Telegram 管理畫面可以補）。

### 2. Fibery

- 免費：資料筆數不限、10 個資料庫、檔案 1 GB、歷史 14 天、遠端 MCP 不限；Standard 每人每月 US$12（年繳）。
  免費方案能不能用 API，價格頁沒寫清楚。（官方：<https://fibery.com/pricing>）
- API：每個 token 每秒 3 次、整個 workspace 每秒 7 次，超過回 429。（官方：<https://developers.fibery.com/guides/getting-started/authentication.md>）
- 選項本身是一種資料（enum 資料庫的項目），新增與指定有文件；**改名、刪除選項沒有文件**。（官方：<https://developers.fibery.com/guides/http-api/collections.md>）
- 官方遠端 MCP：`https://mcp.fibery.io/mcp`，OAuth；能不能改欄位定義沒查到。

### 3. Supabase

- 免費：資料庫 500 MB、檔案 1 GB、**閒置 1 週就暫停**、免費版沒有每日備份；Pro 每月 US$25 起。（官方：<https://supabase.com/pricing>）
- 是標準 Postgres，用標籤表＋關聯表時改名、合併都是 SQL；沒有內建速率限制。
- 官方遠端 MCP：`https://mcp.supabase.com/mcp`，OAuth 或專案範圍的 token，可以設唯讀；能跑 SQL 與 migration。（官方：<https://supabase.com/docs/guides/getting-started/mcp>）

### 4. Anytype（在 VPS 上跑無頭版）

- API 只聽本機 `127.0.0.1`，Worker 要呼叫得另外架通道或反向代理，等於要一直維護一台 VPS。（官方：<https://developers.anytype.io/docs/examples/featured/cli>）
- 速率：持續每秒 1 次、瞬間 60 次（可以關掉）。（官方：<https://developers.anytype.io/docs/guides/fundamentals/rate-limits>）
- 標籤、屬性、類型都有新增、修改、刪除的 API（2025-04-22 起）；合併沒有文件。API v2 還在預覽、可能隨時改。
- 官方 MCP 只能在本機跑（`npx @anyproto/anytype-mcp`），沒有遠端版。

### 其他看過的（不推薦）

- Airtable：免費方案每月只有 1,000 次 API 呼叫。（官方：<https://support.airtable.com/docs/managing-api-call-limits-in-airtable>）
- NocoDB Cloud：免費 1,000 筆、每月 1,000 次 API，兩個月就滿。（官方：<https://nocodb.com/pricing>）
- Baserow Cloud：免費 3,000 筆（約 7 個月就滿），有 MCP；選項 API 沒查。（官方：<https://baserow.io/pricing>）
- Tana：Input API 只能寫、不能讀，Agent 讀不到卡片。（官方：<https://outliner.tana.inc/learn/features/input-api>）
- Capacities：舊的測試版 API 2026-09-01 停用，新 API 沒找到標籤相關的端點。Coda：價格頁讀不到。

## 對這個功能的含意

1. 分類與標籤的清單應該存在 Gleaner 自己（Durable Object），不存在 Notion 的選項裡：Notion 的 API 不能改名，換平台時也不用重做。
2. 在 Notion 上改名、合併要「新增 → 逐張改 → 移除」。每張要讀、寫、讀回 3 個請求，Notion 約每秒 3 個請求，所以約每秒 1 張
   （500 張約 8～10 分鐘），要背景分批、顯示進度，並能復原（沿用稽核的「全部復原」）。
3. 移除選項只會把頁面上的值藏起來（2026-12-10 實測，見上面「選項」），所以要先逐頁改值、最後才移除舊選項。
4. 本機 Agent 用 Notion MCP 改大量卡片會碰到每小時的查詢額度；大量修改交給 Worker 用 REST API 做，Agent 只提出變更。
5. 換到 Cloudflare 自建後，改名、合併變成一句 SQL，這也是 [Notion 替代品候選](storage-alternatives.md) 建議的第一步（Worker 上的 MCP）可以順便做的事。
