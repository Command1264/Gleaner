# 正式 Bot 測試視窗：步驟與回滾

依 [架構](../ARCHITECTURE.md) 第 7 節的第 3 層驗證。正式 Bot 暫時改走新 Worker，Notion 只寫入
「Gleaner 測試收件匣」；測完移除 webhook，恢復舊 Bot。**每一步都要使用者事先同意並在場。**

- 測試視窗期間，Bot 不收正式素材：轉傳的內容只會進測試收件匣，之後要重新轉傳給舊 Bot。
- AGENTS.md 禁止 Agent 對正式 Bot token 呼叫 `setWebhook`、`deleteWebhook`、`getUpdates`，也不能停止或重啟舊 Bot。
  所以這些步驟由使用者執行；Agent 負責部署（經同意）與讀回 Notion。
- 任何一步出問題，直接跳到「回滾」。

## A. 準備（不影響正式 Bot）

### A1. 產生 webhook secret（使用者）

Telegram 的 webhook secret 不是向 Telegram 申請的，而是**自己產生的隨機字串**。設定 webhook 時交給 Telegram，
之後 Telegram 每次推送更新都會在 `X-Telegram-Bot-Api-Secret-Token` 標頭帶上它，Worker 比對相同才接受；
別人就算知道 Worker 網址，也送不進假更新。規格：1–256 字元，只能用 `A-Z a-z 0-9 _ -`
（[官方文件 setWebhook](https://core.telegram.org/bots/api#setwebhook)，2026-11-24 查證）。

在 repo 根目錄執行；腳本產生 43 字元的隨機字串，直接寫進 `<專案資料夾>\secrets\gleaner.env`，畫面上不顯示：

```powershell
pwsh -NoProfile -File scripts/new-webhook-secret.ps1
```

確認 5 個變數都有值（只列名稱）：

```powershell
pwsh -NoProfile -File scripts/dev.ps1 -CheckOnly
```

預期最後一行是「缺少：（無）」。

### A2. 讓 Wrangler 登入 Cloudflare（使用者）

```powershell
pwsh -NoProfile -File scripts/deploy.ps1 -Login
```

瀏覽器會開 Cloudflare 授權頁，登入後按允許。如果出現「Authentication error, please login」／
「Application authorization failed」，代表那個瀏覽器還沒登入 Cloudflare：先在同一個瀏覽器打開
`https://dash.cloudflare.com` 登入，再重新執行上面的指令。也可以加 `--browser=false`，只印出授權網址，
自己貼到已登入 Cloudflare 的瀏覽器。登入資料存在 `secrets\wrangler-config\`（repo 外），Agent 不讀取。
如果帳號還沒有 `workers.dev` 子網域，第一次部署時 Wrangler 會提示到 Cloudflare Dashboard 的 Workers & Pages 設定。

### A3. 部署 Worker（Agent，經使用者同意）

```powershell
pwsh -NoProfile -File scripts/deploy.ps1 -Config <主要 checkout>\gleaner.config.test.json
```

- 只上傳 5 個變數；`NOTION_DATA_SOURCE_ID` 固定成測試收件匣，不用憑證檔裡的值。
- 部署後 Agent 檢查：`GET https://gleaner.<子網域>.workers.dev/health` 回 200；不帶 secret 的
  `POST /telegram/webhook` 回 401（代表 secret 已上傳）。這兩個檢查不碰 Telegram。
- 此時還沒有 webhook，正式 Bot 照舊由舊 Bot 輪詢，不受影響。

## B. 測試視窗（使用者在場）

1. **確認舊 Bot 沒有待處理項目（使用者）**：在 Telegram 傳 `/status` 給 Bot，舊 Bot 回覆裡沒有 pending／uncertain。
2. **停止舊 Bot（使用者）**。
3. **確認沒有待送的更新（使用者）**：

   ```powershell
   pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Info
   ```

   預期「webhook 網址：（沒有設定…）」與「待送更新數：0」。不是 0 時先不要繼續：重新啟動舊 Bot 讓它收完。
4. **設定 webhook（使用者）**：

   ```powershell
   pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Set -Url https://gleaner.<子網域>.workers.dev/telegram/webhook
   ```

   腳本設定前會再查一次待送更新數，不是 0 就停止。設定後顯示新的 webhook 網址。
5. **在 Telegram 依序傳給 Bot（使用者）**，每則等回覆再傳下一則：

   | # | 傳什麼 | 預期 Bot 回覆 |
   |---|---|---|
   | 1 | 一個新網址加一句備註 | 約 15 秒內回「已存入 Notion 收件匣。」，回在原訊息下 |
   | 2 | 同一個網址再傳一次（可加不同的 `utm_` 參數） | 「已存入 Notion 收件匣。」 |
   | 3 | 一則訊息裡兩個不同網址 | 「已存入 Notion 收件匣（2/2）。」 |
   | 4 | 只有文字、沒有網址 | 「沒有找到有效的 http/https 網址…」 |
   | 5 | `/help` | 使用說明 |
   | 6 | `/status` | 「Gleaner 狀態」與計數，需要人工檢查應為 0 |
   | 7 | 把第 1 則訊息再轉傳一次 | 「已存入 Notion 收件匣。」；轉傳是新的訊息，會多一個事件 |

6. **讀回 Notion（Agent）**：測試收件匣裡每個網址只有一頁；第 1、2、7 則在同一頁，各一個事件；
   沒有重複頁、重複事件；每則分享只有一則 Bot 回覆。Agent 也可以用 `wrangler tail` 看 Worker 的 log（只有代碼與計數）。

## C. 回滾（測完或任何一步出問題時，使用者）

1. 移除 webhook，保留還沒送出的更新：

   ```powershell
   pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Remove
   ```

2. 重新啟動舊 Bot，傳 `/status` 確認它恢復回覆。
3. 測試視窗期間轉傳的分享只在測試收件匣；要收進正式收件匣就重新轉傳給舊 Bot。
4. 部署的 Worker 可以留著：沒有 webhook 就沒有流量。要刪除再另外決定。
5. 不要把 Worker 回滾成更舊的版本：新版會升級收件匣的資料結構（schema），舊版看到較新的結構會停止，
   收件匣整個無法使用（架構 3.2）。回滾一律只動 webhook。

## D. 上線後的設定（使用者）

### D1. 讓 Worker 收到「編輯過的訊息」

`telegram-webhook.ps1 -Set` 從 2026-11-25 起也訂閱 `edited_message`。webhook 已經設定過的話，重新執行一次
（網址與 secret 不變，不會中斷收件）：

```powershell
pwsh -NoProfile -File scripts/telegram-webhook.ps1 -Set -Url https://gleaner.<子網域>.workers.dev/telegram/webhook
```

結果的「接收的更新種類」應該是 `message, edited_message`。

### D2. 在 BotFather 登記指令清單

登記後，在對話框打「/」會列出指令與說明。

1. 在 Telegram 開啟 `@BotFather`，傳 `/setcommands`。
2. 選擇 Gleaner 使用的 Bot。
3. 把下面六行整段貼上送出（格式是「指令 - 說明」，指令不加斜線）：

   ```text
   status - 查看收件匣與 Notion 的狀態
   usage - 查看 Cloudflare 免費額度的用量
   retry - 重新寫入需要人工檢查的網址
   export - 立即把卡片匯出到 Obsidian
   backfill - 重新讀一次所有待整理的頁面
   help - 使用說明與指令列表
   ```

4. BotFather 回覆 Success 就完成。回到 Bot 的對話框打「/」確認清單出現。

這份清單和程式裡的 `BOT_COMMANDS`（`src/telegram.ts`）要一致；新增或改名指令時兩邊一起改。

## 注意

- Telegram 沒送達的更新最多保留 24 小時（官方文件）。測試視窗內 Worker 出錯時，Telegram 會重送一段時間；
  `-Info` 的「最近一次送出錯誤」會顯示原因。
- 換 webhook secret（`new-webhook-secret.ps1 -Force`）後，要重新部署並重新執行 `-Set`，否則 Worker 會回 401。
- 正式切換（改寫正式收件匣、不再回滾）是另一個需要使用者授權的步驟，不在本手冊內。
