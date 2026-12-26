---
status: accepted
---

# 0011：卡片儲存的方向：以 Cloudflare 自建為主，Notion 變成可以拿掉的一環

2026-12-19 使用者決定開始評估 Notion 替代品。候選與查證結果見 [Notion 替代品候選](../research/storage-alternatives.md)。
這份記錄方向與可逆的切換路徑。2026-12-22 使用者決定儲存位置、GitHub 備份與 Notion 的角色；第 2 步的實作計畫另外經使用者同意才開始。

## 起因

- Notion 規則一再改變：2026-09 起的區塊上限、Notion MCP 的 SQL 查詢額度（2026-12-06 遷移時用完兩次）。
- 使用者只在 Telegram 和 AI Agent 操作卡片，Obsidian 只看關聯圖，不需要網頁或手機的編輯介面（2026-12-19）。
  Notion 對使用者是「可有可無的儲存位置加中間商」。

## 決定（使用者 2026-12-19 同意）

- 目標是**隨時換得掉**：這一輪不搬資料，Notion 照常使用，出現具體問題再決定搬不搬。
- 方向以 Cloudflare 自建為主，不換到另一個 Notion 型服務（Fibery、Coda 等）：使用者不需要編輯介面，
  換過去只是換一個會改規則的廠商。
- 第 1 步：遠端 MCP 加唯讀工具 `find_cards`、`get_card`、`get_status`，讀 Worker 匯出時存下的卡片，不經過 Notion（PR #257）。

## 現況：已經不依賴 Notion 的部分

- 收件匣的處理狀態（InboxDO）、卡片向量與 `/find`（VaultDO）。
- 每張卡片的欄位與 Markdown 內文：VaultDO 匯出到 R2 時存在自己的 SQLite（`vault_cards.card`、`body`），
  但來源仍是 Notion，Notion 改了才會更新。
- 這份副本**不能當完整備份**（2026-12-22 讀程式確認）：不含收合區塊（逐字稿、畫面描述），內文太長時會截斷，
  Notion 刪掉卡片時副本也跟著刪。雙寫要另外存完整的卡片，不能直接把這份副本當成來源。

## 決定（使用者 2026-12-22 同意）

1. **自建儲存放在 VaultDO 的 SQLite**，不另開 D1。查過 Cloudflare 其他儲存服務，沒有更適合的（比較見
   [Notion 替代品候選](../research/storage-alternatives.md) 的「2026-12-22 再查 Cloudflare 的儲存服務」）：
   - 卡片副本、向量與 `/find` 的資料已經在 VaultDO，不用多一個 binding，也不用跨兩個地方保持一致。
   - 可以還原到過去 30 天內的任一時間點（D1 免費方案是 7 天）；官方有匯出成 `.sqlite` 檔的指令，後台的 Data Studio 可以看與改資料。
   - 代價：還原是整個物件一起還原，匯出佇列與向量也會回到那個時間點。
2. **先不把卡片另存到 GitHub 私有 repo**。要關掉 Notion、少了一份資料時再考慮。
3. **Notion 先留著**。雙寫並比對一個月後，再決定關掉或留著當看板。

2026-12-22 在免費方案的測試 Worker 實測：時間點還原與 `cf durable-objects export` 都能用，細節與限制見
[Notion 替代品候選](../research/storage-alternatives.md) 的「免費方案實測」。Data Studio 同日在正式帳戶（免費方案）可用，只試過查詢。

## 雙寫的做法（使用者 2026-12-22 同意，#308）

1. **完整副本**：另開 `card_copies`，存 Notion 卡片頁的欄位與整棵區塊樹（含逐字稿與區塊 ID），內容從 Notion 讀。
   存區塊樹而不是 Markdown，因為併入與復原都用區塊 ID 指定位置，第 2 步才能把同樣的修改直接套用在副本上。
   Notion 刪掉的卡片保留 30 天（使用者決定），避免誤刪時兩邊一起消失。
2. **直接寫入**：Gleaner 的每種修改（新增、併入、復原、改分類與標籤）同時直接寫進 VaultDO，不經過 Notion，證明沒有 Notion 也能存。
   結果另存一張表 `card_direct`，不改 `card_copies`：備份不受直接寫入的錯誤影響，也留得住比對用的兩份內容。
   考慮過直接改同一份副本（少一張表，但比對前就會被從 Notion 讀回的內容蓋掉）與在每個呼叫處各寫一次（十多處，容易漏）。
   圖片檔案還不算：仍要先寫進 Notion，再由匯出存到 R2。
3. **比對**：把直接寫入的結果和從 Notion 讀回的內容比對，有差異才通知。使用者在 Notion 直接改的、`/gleaner-organize`
   寫的卡片不經過 Worker，照 Notion 的內容更新，不算差異。是誰改的看 Notion 頁面的最後編輯者；分不出原因的只計數，不通知。
   比完以 Notion 的內容為準，同一個差異只算一次。

細節見 [架構](../ARCHITECTURE.md) 3.5「卡片的完整副本」。

## 可逆的切換路徑

1. 抽出卡片儲存介面（建立、更新、讀取、列出、刪除），現有 Notion 實作照舊。
2. 雙寫：Notion 仍是唯一來源，自建儲存跟著寫，每天比對兩邊的差異，觀察一個月。
3. 切換來源：自建儲存為準、Notion 跟著寫；出問題時把來源改回 Notion。
4. 比對一個月後由使用者決定：停止寫 Notion，或保留當看板。

每一步都要改程式或建立雲端資源，開始前先問使用者；schema 只增不改（[回退](../runbooks/rollback.zh-TW.md)）。

## 考慮過的其他做法

- **Fibery**：最像 Notion，免費方案能用 API 與 MCP；但使用者不需要它的介面，而且免費方案只有 10 個資料庫。
- **Supabase、Turso、Neon、Convex**：都能從 Worker 寫，但沒有比 D1 多出 Gleaner 需要的能力，還多一個供應商。
  Neon 的 Postgres 全文＋向量搜尋，可以當 `/find` 改進（#256）的備案。
- **Anytype、Memos（自架）**：要多維運一台 VPS。
- **Karakeep、Raindrop.io 等書籤服務**：一筆一個網址、沒有自訂欄位，放不下卡片的多個來源與長內文。
- **Cloudflare Artifacts**：形狀和 GitHub repo 一樣、不多一個供應商，但 Worker 目前只能讀、寫入要自己實作 git push。
  官方出寫入 API 後再評估。
