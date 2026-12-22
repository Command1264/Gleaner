# 查卡片比對的差異

Telegram 通知「Gleaner 自己存的卡片有 N 張和 Notion 不一樣」，或使用者說「查卡片比對的差異」時用。背景見
[架構](../ARCHITECTURE.md) 3.5「比對直接寫入與 Notion」。

只讀：不改資料庫，也不改 Notion。卡片內容不寫進 Issue、PR 或測試。

1. 用使用者電腦上的 Chrome 開 Cloudflare 後台的 Durable Objects，選 `VaultDO`，按「Data Studio」，物件名稱輸入 `vault`。
2. 列出有問題的卡片：

   ```sql
   SELECT page_id, state, parts, diffs, unsures, datetime(checked_at, 'unixepoch') AS checked FROM card_checks WHERE diffs > 0 OR unsures > 0
   ```

3. 看出錯時兩邊的內容。`wrong` 是當時直接寫入的內容，`notion` 是目前從 Notion 讀到的（可能之後又改過）：

   ```sql
   SELECT k.data AS wrong, c.data AS notion FROM card_checks k JOIN card_copies c ON c.page_id = k.page_id WHERE k.page_id = '<ID>'
   ```

4. 先排除誤報：使用者那段時間在 Notion 改過這張卡片，或改過分類、標籤的選項名稱。
5. 不是誤報時，依 `parts` 找是哪一種修改（`src/notion-cards.ts` 裡呼叫 `onWrite` 的方法），
   用假資料在 `test/card-write.test.ts` 重現，再修 `src/core/card-write.ts` 或漏記的地方。

## 部署後第一次確認

`last_edited_by` 的判斷要有實例才算數；確認以前，不開始算「觀察一個月」。

```sql
SELECT page_id, json_extract(data, '$.editor') AS editor, (SELECT value FROM vault_meta WHERE key = 'notion_bot') AS bot FROM card_copies WHERE page_id IN ('<Gleaner 剛寫的>', '<手動改過的>')
```

Gleaner 剛寫的那張，`editor` 要等於正式 integration 的 bot ID；手動改過的那張不能相等。`bot` 要比到不一樣之後才會有值。

2026-12-22 確認通過（版本 `9ed687d1`）：同一張卡片，Gleaner 寫入後 `editor` 等於 `bot`，比對一致；使用者在 Notion 加字後 `editor` 是使用者本人，
記為 `edited`、沒有通知，直接寫入的內容也換成 Notion 的版本。觀察期從這天算起，到 2027-01-22。
