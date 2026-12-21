---
status: proposed
---

# 0011：卡片儲存的方向：以 Cloudflare 自建為主，Notion 變成可以拿掉的一環（提議中）

2026-12-19 使用者決定開始評估 Notion 替代品。候選與查證結果見 [Notion 替代品候選](../research/storage-alternatives.md)。
這份記錄方向與可逆的切換路徑；第 2 步以後要等使用者決定下面的待決定事項才開始。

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

## 待決定（下一輪問使用者）

1. **自建儲存放哪裡**：
   - VaultDO 的 SQLite：已經存著卡片，改動最小；和匯出、向量在同一個物件裡，備份與匯出要自己做。
   - D1：有 Time Travel（免費方案 7 天還原）、能用 Cloudflare 後台直接查；免費方案單一資料庫 500 MB，
     目前幾百張卡片遠低於上限；要多一個 binding 與 migration。
2. **要不要把卡片原文另存到 GitHub 私有 repo**：每張卡片一個 Markdown 檔，`git clone` 就是完整備份，
   Obsidian 可以直接把 repo 當 vault，可能取代 Remotely Save＋R2 的加密同步。代價是多一個 token 要保管，
   以及寫入要排隊（GitHub 的寫入上限每分鐘 80 次）。
3. **Notion 最後的角色**：雙寫一段時間後，完全關掉，或留著當選用的看板。

## 可逆的切換路徑

1. 抽出卡片儲存介面（建立、更新、讀取、列出、刪除），現有 Notion 實作照舊。
2. 雙寫：Notion 仍是唯一來源，自建儲存跟著寫，每天比對兩邊的差異，觀察一個月。
3. 切換來源：自建儲存為準、Notion 跟著寫；出問題時把來源改回 Notion。
4. 視第 3 題的答案，停止寫 Notion 或保留。

每一步都要改程式或建立雲端資源，開始前先問使用者；schema 只增不改（[回退](../runbooks/rollback.zh-TW.md)）。

## 考慮過的其他做法

- **Fibery**：最像 Notion，免費方案能用 API 與 MCP；但使用者不需要它的介面，而且免費方案只有 10 個資料庫。
- **Supabase、Turso、Neon、Convex**：都能從 Worker 寫，但沒有比 D1 多出 Gleaner 需要的能力，還多一個供應商。
  Neon 的 Postgres 全文＋向量搜尋，可以當 `/find` 改進（#256）的備案。
- **Anytype、Memos（自架）**：要多維運一台 VPS。
- **Karakeep、Raindrop.io 等書籤服務**：一筆一個網址、沒有自訂欄位，放不下卡片的多個來源與長內文。
- **Cloudflare Artifacts**：形狀和 GitHub repo 一樣、不多一個供應商，但 Worker 目前只能讀、寫入要自己實作 git push。
  官方出寫入 API 後再評估。
