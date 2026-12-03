---
status: accepted
---

# 0006：用通道（LaneDO）同時分類與整理多則分享

2026-12-02 使用者決定（issue #86 第二段）：一次分享好幾則時，分類與整理不要一則一則排隊。

## 背景

- InboxDO 的 alarm 不會重疊執行，原本每次 alarm 只分類一則、整理一則，讀影片或呼叫 Opus 時一則要幾十秒。
- Workers 免費方案每次執行最多 50 個 subrequest（[Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)，
  2026-12-02 查證），整理一則就要十幾個 Notion 請求，不能在同一次 alarm 裡同時做好幾則。
- 分類與整理的程式和 InboxDO 的資料表（來源狀態、整理紀錄、用量、熔斷、復原）綁得很緊。

## 決定

- 新增 Durable Object `LaneDO` 當作通道，固定 3 條（`lane-0`～`lane-2`）。通道只提供「一次獨立的執行」，不存資料：
  1. InboxDO 的 alarm 把一個到期的來源交給空著的通道（`LaneDO.start`），記下租約（meta `lane:<n>`，15 分鐘），馬上返回。
  2. 通道在自己的 alarm 裡回呼 `InboxDO.runJob(key, lane)`：先分類（還沒分類時）、再整理這一個來源。
  3. 工作仍在 InboxDO 執行、用同一份資料表，回覆與「復原」都不變；每次回呼是獨立的一次執行，有自己的 subrequest 額度。
- 最多同時 3 則。prompt 快取冷的時候（最近 50 分鐘沒有完成的工作）先只跑 1 則，等它寫好快取再放其他則，
  避免同時開始的幾則各自寫一次快取（寫入是一般輸入的 2 倍價）。
- 通道失敗不重試；租約到期後 InboxDO 收回重派，同一來源不會同時跑兩次（租約比對加上記憶體裡的執行中集合）。
- 回覆：正在通道裡跑的寫「正在整理成卡片…」，還沒輪到的寫「排隊中，前面還有 N 則」（N 只算還沒開始的）。
- 補讀（/backfill）照舊在 alarm 裡一頁一頁做。
- `GLEANER_LANES`（預設 3，`deploy.ps1 -Lanes`）設成 0 就回到 alarm 裡一則一則做。

## 考慮過的其他做法

- **整條流程搬到獨立的工作 DO**：要在兩個 DO 之間複製或傳遞來源狀態、用量與整理紀錄，改動大、容易出錯（使用者同意改用通道）。
- **同一次 alarm 裡同時做幾則**：受每次執行 50 個 subrequest 的限制，2～3 則就可能超過。
- **Cloudflare Queues**：免費方案可用，但多一個元件，重試規則也和現在不同。

## 後果

- 多則分享的總時間大約縮短到原本的三分之一；費用不變（同樣的模型呼叫次數），快取冷時的第一批會晚幾十秒開始。
- 「每次 RPC 回呼是獨立的一次執行、有自己的 subrequest 額度」是依官方「每次執行」的說法推論，
  上線後以 Workers Logs 確認沒有 `Too many subrequests`。
- 加了 `LaneDO` 的 migration（v3）後，可能不能用 `wrangler rollback` 回到加之前的版本；出問題時用 `deploy.ps1 -Lanes 0` 重新部署。
