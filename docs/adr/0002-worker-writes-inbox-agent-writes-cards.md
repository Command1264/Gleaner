---
status: accepted（卡片寫入者與逐批同意刪除被 ADR 0005 取代：收件後由 Worker 自動整理，Claude Code 做備援）
---

# 0002：Worker 只寫 Notion 收件匣，卡片由 Claude Code 同時維護在 Notion 與 Obsidian

取代 [ADR 0001](0001-notion-and-obsidian-outputs.md)。收件時還不知道分類，Worker 直接寫進 Obsidian 的筆記會讓
Graph view 混進大量未整理的點。決定把收件與整理分開：Worker 只可靠地寫進 Notion 收件匣；Claude Code 在階段 (d)
把收件整理成卡片，同時寫進 Notion 卡片資料庫與 Obsidian vault。Notion 給 Agent 讀與使用者線上查看，
Obsidian 給使用者閱讀與看圖，兩邊都保留卡片。收件匣頁面整理成卡片後，經使用者逐批同意刪除，避免堆積。

## Considered Options

- Worker 同時寫 Notion 與 Obsidian（ADR 0001）：Obsidian 會混入未整理的收件，而且 Worker 要多一條 R2 寫入路徑與「部分存入」狀態。
- 卡片只放 Obsidian：使用者希望線上登入 Notion 也能查看，Agent 也需要從 Notion 讀卡片，因此不採用。
- Obsidian 另開一個收件匣資料夾：要清兩個收件匣，還要靠篩選把它從圖上藏起來。

## Consequences

- 階段 (a) 回到只寫 Notion：「已存入」只需 Notion 讀回確認，不需要 R2，也沒有「部分存入」。
- 新分享要等整理後才出現在 Obsidian，不是即時的。
- 卡片在兩邊各有一份，都由 Claude Code 寫入；使用者的想法寫在另外的想法筆記，避免被覆寫。
- 卡片格式、Notion 卡片資料庫欄位、手機同步方式在階段 (d) 定案。
