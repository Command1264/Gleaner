# 一次性實測 Worker（gleaner-probe）

從 Cloudflare 的出口 IP 測各平台公開端點、Media Transformations 與 Whisper。結果記在
[平台查證 G7](../../docs/research/platform-capabilities.md)。

- 目標全部寫死在 `src/index.js`，不接受外部輸入，不讀 secret，不碰正式 Bot 與 Notion。
- `GET /sources`：各平台端點的狀態碼與 og 標籤長度。`GET /media`：抽音訊、抽畫面、三種 Whisper 呼叫。
- 測試影片 `fixtures/probe.mp4`（repo 根目錄，本機驗收也用它）：Windows zh-TW 語音合成旁白加 ffmpeg 測試畫面，16.6 秒。

部署與刪除前要取得使用者同意（AGENTS.md）。測完一定刪除：

```powershell
pwsh -NoProfile -File tools/probe/probe.ps1 dry-run
pwsh -NoProfile -File tools/probe/probe.ps1 deploy
pwsh -NoProfile -File tools/probe/probe.ps1 delete
```
