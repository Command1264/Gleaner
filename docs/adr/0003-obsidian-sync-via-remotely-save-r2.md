---
status: accepted（寫入方式被 ADR 0004 取代：卡片改由 Worker 從 Notion 匯出到 R2）
---

# 0003：卡片 vault 用 Remotely Save 經 R2 同步到手機，收件匣頁面整理後直接刪除

階段 (d) 由使用者電腦上的 Claude Code 把卡片寫進本機 vault（ADR 0002）。使用者的手機是 Android，
要求免費，並且不再使用 Google Drive 同步（過去踩過問題）。2026-11-30 決定：電腦與手機的 Obsidian 都裝社群外掛
Remotely Save，透過 Cloudflare R2 bucket `gleaner-vault` 同步，並開啟端對端加密（RClone Crypt 格式）。
寫 R2 的是兩台裝置上的外掛，不是 Worker；Worker 仍然只寫 Notion 收件匣。

同一天也決定：收件匣頁面整理成卡片、兩邊都讀回確認後，就直接放進 Notion 垃圾桶，不留「已收錄」狀態，也不搬到封存資料庫。
使用者要讓收件匣只剩需要自己處理的頁面；卡片已經保存頁面的全部內容，再留一份只會和卡片不一致，而垃圾桶保留 30 天可復原。

## Considered Options

- Obsidian Sync：官方、最穩，但每月 US$4 起，使用者要免費。
- Syncthing：免費、不經過雲端，但兩台裝置要同時開著才會同步；電腦端寫完卡片後，手機不一定能立刻拿到。
- Google Drive 等雲端硬碟：使用者明確不要。
- Worker 直接寫 R2（ADR 0001 的做法）：卡片在電腦上產生，不需要 Worker；而且 Worker 要能產生相同的加密格式（平台能力 F3 未確認）。
- 收件匣頁面改狀態「已收錄」或搬到封存資料庫：頁面仍然堆積在 Notion，和使用者要處理的頁面混在一起。

## Consequences

- R2 要由使用者在 Cloudflare 開通；bucket 與只限這個 bucket 的 API token 由使用者在畫面上操作建立，token 只輸入到外掛。
- Remotely Save 是沒有沙盒的社群外掛，可讀整個 vault；所以 Gleaner 用專用 vault，不放進使用者其他 vault。
- 兩台裝置的 vault 名稱都要是 `Gleaner`，加密密碼要相同；忘記密碼就解不開 R2 上的檔案，但本機檔案不受影響。
  換密碼或換加密格式要先清空 R2 上的檔案再重新上傳。
- 只有 Obsidian 開著時才同步；Claude Code 寫完卡片後，要等電腦上的 Obsidian 同步一次，手機才看得到。
- 每批整理只要使用者同意一次（寫卡片與刪頁面一起同意）；任何一步讀回失敗，頁面就留在收件匣，該批停止。
- 查證來源見[平台能力 F6](../research/platform-capabilities.md)，2026-11-30。
