# /find 評估（`eval.ts`）

用本機 Obsidian 匯出的卡片，比較 `/find` 只用卡片文字和加上聯想詞（#256）的名次。結果記在
[find-eval.md](../../docs/research/find-eval.md)。

- 卡片：Obsidian 的「卡片」資料夾（只讀）。檔名當標題，內文去掉 frontmatter 後用 `embedText` 轉成向量文字，和 VaultDO 相同。
- 模型：Workers AI 的 bge-m3 與 Gemma（`DEFAULT_WORKERS_AI_MODEL`），經 wrangler 的遠端 binding 呼叫，不部署、不讀 secret。
  wrangler 登入了多個帳號時，用 `CLOUDFLARE_ACCOUNT_ID` 指定測試帳號，不吃正式 Bot 的免費額度。
- 快取：向量與聯想詞存在 repo 根目錄的 `data/find-eval/`（已忽略），重跑只算新卡片。
- 查詢：`queries.json`，每筆是查詢、類型與「應該找到」的卡片標題片段（任一個出現在標題就算）。

```powershell
$env:CLOUDFLARE_ACCOUNT_ID = "<測試帳號 ID>"
node tools/find-eval/eval.ts --cards "D:\Obsidian\Gleaner\Gleaner\卡片" --limit 5
node tools/find-eval/eval.ts --cards "D:\Obsidian\Gleaner\Gleaner\卡片"
```

`--limit N` 只替前 N 張寫聯想詞（先量每張的 Neurons）；`--no-terms` 只跑基準。
