---
status: superseded by ADR-0002
---

# 0001：同時輸出到 Notion 與 Obsidian，Obsidian 經 R2 同步

使用者要 Obsidian 的 Graph view，Notion 沒有圖譜；但 Notion 已是既有收件匣，也方便搜尋與篩選。
決定兩邊都輸出：Durable Object 裡的收件資料是唯一權威來源，Notion 頁面與 Obsidian 收件筆記都由它產生，
不從任何一邊讀回來同步。Obsidian 沒有可讓雲端寫入的官方 API，所以 Worker 寫 Markdown 到 R2，
裝置上的 Obsidian 用社群外掛 Remotely Save 同步。

## Considered Options

- 只用 Notion：沒有圖譜，不符合使用者最初的目的。
- 只用 Obsidian：寫入冪等、較簡單，但失去 Notion 收件匣與網頁／手機上的資料庫檢視。
- GitHub repo + Obsidian Git：外掛 README 不建議在手機使用，因此不採用。

## Consequences

- 「已存入」要兩邊都確認；一邊持續失敗時回「部分存入」，背景重試成功再改成「已存入」。
- Worker 只寫自己擁有的檔案，使用者的想法寫在另外的想法筆記，避免同步衝突。
- R2 從階段 (a) 就要啟用；Remotely Save 是沒有沙盒的社群外掛，可讀整個 vault。
- 查證來源見 [平台能力 F 節](../research/platform-capabilities.md)，2026-11-24。
