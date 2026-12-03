# Telegram → Notion 素材收件匣 v0.1

本版已可本地驗證。**專用測試環境已驗證單次 Notion 入庫及 Telegram 引用回覆。已依授權建立 Windows 登入後背景排程，實際啟動、安全停止及新檔還原檢查通過；尚未實測整機重新開機／登入觸發，也未切換正式資料庫。遠端標題查詢預設關閉。**

背景操作、安全停止及恢復方式見 [Windows 登入後常駐](docs/windows-background.zh-TW.md)。電腦仍須保持開機、清醒、登入及連線。

新增功能與現況：[安全命名與降級](docs/title-naming.zh-TW.md)、[引用回覆與隱藏追蹤編號](docs/reply-notifications.zh-TW.md)、[離線復原驗證](docs/reliability-verification.zh-TW.md)、[常駐與復原準備](docs/operations-readiness.zh-TW.md)。再次分享相同網址不會覆蓋已存在的 Notion Name。下方完整實機驗收清單尚未全部完成。

主要閱讀入口：[離線導覽與驗收說明](docs/guide.html)。程式使用已安裝的 Node.js 24、SQLite 和內建測試工具，不需要 `npm install`，沒有模型呼叫。

## 現在就能試的部分

在此專案資料夾開啟 PowerShell，執行：

```powershell
npm run demo
npm test
```

`demo` 以 fake Telegram 與 fake Notion 執行相同的 API adapter／收件邏輯：重送更新、多網址、重複網址的新備註、陌生人和無網址訊息。它不讀 `.env`，不使用網路；只產生 `docs/demo-result.json`。暫存 SQLite 在程序結束時移除。

自動測試另外涵蓋 Notion 限流、建立或追加成功後回應丟失、持久化重啟、故障重試、權限、輸出遮蔽、分頁、設定與檔案鎖。`npm test` 設定原始程式行與函式覆蓋率最低 80%；API 回應採模擬，不代表服務端已驗收。

## 功能與資料去向

- 僅接受指定 Telegram user ID 的私人聊天；群組、其他帳號與非 message 更新不保留內容、不回覆。
- 每則授權訊息與 URL 先在 SQLite 同一筆 transaction 寫入，之後才推進 Telegram offset。Notion 和 Telegram 回覆各有持久佇列。
- 同一 URL 一個 Notion 頁面，初始狀態「待整理」。每次分享在正文建立一個折疊區，內含完整分享原文（備註也在裡面）、原始 URL、分享時間和本機收件時間（UTC）。首次收件時間保留在資料庫欄位；後續收件時間在各次分享正文內。
- 重送同一 message ID 不再建事件；相同網址的新訊息會在原頁追加原文，不會丟掉新備註。單則訊息內同網址只處理一次，完整原文仍保留。
- 無有效 http/https URL：原文只留本機，Bot 提示重新分享。圖片、檔案、語音和影片本體不下載；有文字說明的網址可以收。
- `/start` 或 `/help` 顯示用途；`/status` 顯示同步數量。
- 不讀貼文／影片內容、不登入 IG、不產生 AI 摘要，也不會將訊息送進既有 ChatGPT 對話。內容由 Telegram、此程式及你指定的 Notion 接收。

## URL 去重規則

使用 SHA-256 識別正規化後的網址。只移除 `utm_*`、`fbclid`、`gclid`、`dclid`、`msclkid`；含簽章或 token 的 query 不移除參數。保留其他 query 值、順序與編碼，也保留 fragment、路徑大小寫、結尾斜線及 http/https 差異。URL parser 會處理網域大小寫與標準 URL 表示。

本版**不展開短網址、不追重新導向、不把 x.com／twitter.com 自動合併**；IG `igsh`、X `t` 等平台參數先保留，避免不確定的刪除造成誤合併。因此有些相同內容仍可能被視為不同網址。完整原始文字及 URL 不受正規化影響。

## 接上真實服務前：需要你確認與操作

先確認是否選擇「Windows 桌機手動執行＋全新 Notion 測試收件匣」。目前程式沒有自動啟動、Cloudflare、DNS、公開連線埠或付費資源。**請勿把 bot token、Notion token、API key 或密碼貼到聊天。**

獲得這些持續存取與測試寫入的授權後，才進行：

1. 你在 Telegram 官方 [BotFather](https://t.me/BotFather) 建立專用測試 Bot，將 token 只填進本機 `.env`。建議不要加入群組。不要沿用正在使用的 Bot，以免其他程式也輪詢而衝突。
2. 取得自己的數字 Telegram user ID。可由你現有可信工具取得，或在另行同意後，我們對這個新 Bot 做一次只讀 `getUpdates` 辨識，核對你剛發出的測試訊息；不需要把 token 交給聊天或第三方查 ID Bot。程式在 ID 空白時拒絕啟動，不採「第一個傳訊息的人就是擁有者」。
3. 你建立專用 Notion internal connection，僅啟用讀取與插入內容能力；本版不需要刪除資料或修改 schema。將它僅加入**新建的測試收件匣**，不要授權現有正式素材庫。官方 [建立 internal connection 說明](https://developers.notion.com/guides/connections-and-tokens/internal-connections)。目前通用 quickstart 會導向個人存取 token（PAT）；不要照該流程替本版建立帶有你個人身分權限的 token。
4. 在這個測試資料庫手動準備下列欄位（名稱、大小寫、型別完全一致），並新增 Status 選項「待整理」。資料庫可只保留預設檢視，之後再調整：

| 名稱 | Notion 型別 | 用途 |
| --- | --- | --- |
| Name | Title | 以網域及路徑命名 |
| URL | URL | 正規化後網址（超過 2000 字元則空白，完整值仍在原文中） |
| OriginalURL | Text | 首次分享的原始網址 |
| Key | Text | SHA-256，供程式查核與去重；勿修改 |
| ReceivedAt | Date | 首次收件時間，UTC |
| Status | Select | 預先建立「待整理」選項；之後可人工更改 |

5. 在 Notion 資料庫的 Manage data sources 找到「Copy data source ID」。這是 data source ID，與 database ID 不一定相同。[官方 ID 說明](https://developers.notion.com/reference/retrieve-a-data-source)。
6. 在本機複製範例並用編輯器填寫，勿將 token 放在終端機命令列或 shell history：

```powershell
Copy-Item -LiteralPath .env.example -Destination .env
# 以本機編輯器開啟 .env，填入四個必要值。不要提交此檔。
```

`TELEGRAM_ALLOWED_USER_ID` 僅接受一個正整數。`DB_PATH` 指向專案內的專用資料目錄。`.env`、SQLite、匯出檔皆不加入 Git 或交付 ZIP；不要使用 OneDrive 等公開／共用同步資料夾存放它們。

## 授權後的連線預檢與手動試用

以下命令**尚未執行**。先確認上述授權和測試庫目標，再執行：

```powershell
npm run check
npm start
```

`check` 只查 Bot 身分、既有 webhook 和 Notion schema，不讀取或確認 Telegram 待收訊息、不建立 Notion 頁面。若偵測到 webhook 會停止，不自行刪除。`run` 才會持續收件、回覆你的 Bot 私訊及寫入指定測試庫。Notion 暫時故障或 schema 未備妥時，Telegram 仍會收進本機佇列。

資料庫綁定 Bot ID、擁有者 ID 和 Notion data source ID，防止改設定後把舊佇列寫到別處。若要換 Bot／資料來源，先備份並明確規劃遷移，使用新的資料目錄；不要刪除舊 SQLite。

Android：先到 Bot 私訊按 Start，接著從瀏覽器／IG／X 按分享，選 Telegram，再選你的 Bot。App 實際分享的可能是短網址或文字，需依下列清單驗收。程式執行中視窗須保留；按 Ctrl+C 正常停止，最多等進行中的 API 請求完成。

## 人工驗收清單

你是驗收負責人。以新 Bot＋新測試庫進行，不使用重要個人內容：

1. 傳一個網址加「測試備註 A」：只收到一則「已存入 Notion」回覆；測試庫應有一頁「待整理」，正文含原文、原始 URL 與兩個時間。
2. 傳同一網址加「測試備註 B」：仍只有一頁，正文多一個分享區，A／B 都在。
3. 同一則訊息傳兩個不同 `id` 的網址：建立兩頁，不誤合併。
4. 傳無網址文字：收到提示，不新增 Notion 頁面；原文能從本機匯出找回。
5. 請另一個帳號傳連結或在群組傳訊：不收件、不回覆、不新增 Notion 頁面。
6. 暫時移除**測試庫**對專用 connection 的權限，再傳新網址：收到本機收件或同步未完成提示，資料不消失。恢復權限後，pending 自動恢復；若狀態已 blocked，按下節方式手動重試。
7. 正常停止後重開，`/status` 和頁面數不應重複；在測試中記錄實際 Bot 回覆與測試頁連結。不要回傳 token 或 `.env`。

完整清單尚未全部線上驗收。現有授權只涵蓋本機登入後測試常駐，不包含切換正式庫、雲端發佈或付費。

## 狀態、復原與備份

停止 Bot 後再使用維護指令（有檔案鎖，防止同時修改）：

```powershell
npm run status
node --env-file-if-exists=.env src/cli.mjs export ./exports-2026-11-05.json
node --env-file-if-exists=.env src/cli.mjs retry 42:123:1
node --env-file-if-exists=.env src/cli.mjs retry-replies
```

- `pending`：已保存，尚未同步，對暫時性錯誤以指數退避重試；遵守 Retry-After。
- `done`：Notion 寫入已回應成功，或已查到本次分享的 event 標記。
- `uncertain`：寫入可能成功但沒有明確回應，或程序在寫入中被中斷。只查頁面 Key／event 標記，不自動再寫。
- `review`：查核仍找不到結果，達 12 次嘗試後需人工處理。此狀態會阻擋同 URL 的後續分享，但不影響其他 URL。
- `blocked`：權限／schema 錯誤或重試已達 12 次；修好設定後用 `retry <ID>`。Bot 回覆若遭封鎖也保留在 outbox，修正後可用 `retry-replies`。

若是 uncertain／review：先到 Notion 依 Key 找頁面、展開分享區核對 `inbox-event:<項目ID>`，確認沒有該次分享，也沒有尚在進行的請求，再明確執行：

```powershell
node --env-file-if-exists=.env src/cli.mjs retry 42:123:1 --confirm-absent
```

這個參數是你已查核「確實未寫入」的聲明，不能只為消除錯誤而加上。重試前程式仍會查 Key 與 marker；遠端延遲可見或人工修改 marker 時，仍無法保證 exactly-once。若找到了完整分享但程式查不到，先保持停用並回報，不重建。

備份：先正常停止、確認程序退出，再複製整個 `data` 資料夾（包含可能存在的 WAL／SHM）到私人備份位置。備份與匯出含原始內容及 URL，未加密；不可當作普通日誌上傳。不要清空資料卷、刪 SQLite 或刪 event marker。Notion 已同步頁面與 SQLite 都保留，移除程式不應連帶刪資料。

若 crash 留下 `inbox.sqlite.lock`，先讀鎖內 PID／時間，確認沒有本機或容器程序使用同一資料目錄，備份後才移除**該單一鎖檔**；程式不自動猜測它過期。

## 限制與安全

SQLite 是持久保存，不代表硬碟損毀或刪檔後可復原。Bot 未執行／電腦休眠時，尚未收下的訊息靠 Telegram 暫存；官方最多保留 24 小時。因此桌機離線太久可能漏收尚未本機保存的分享。登入後背景排程不能讓休眠或關機的電腦繼續收件。[Telegram 官方更新佇列說明](https://core.telegram.org/bots/api#getting-updates)。

Telegram Bot 私訊不是端對端加密的 Secret Chat。不適合傳密碼、個資或私密工作資料。程式不記錄 token、完整 API 錯誤或分享原文到日誌；資料會按功能保存在 SQLite 和指定 Notion，必須保護這兩處。Telegram 首次回覆若結果不明，會保留為 review 而不自動重送；已知訊息 ID 的回覆原地編輯。這不是跨服務 exactly-once 保證。詳見 [單則狀態回覆](docs/reply-notifications.zh-TW.md)。

Dockerfile／compose.yaml 僅預備後續容器部署，**沒有建置、下載映像或啟動驗證**。需要先確認 Linux containers、授權執行和 `./data` 對容器 node 使用者可寫；不修改 Windows／防火牆／PATH／Docker 設定。compose 沒有開連接埠、預設不自動重啟。環境變數仍可能被有 Docker 管理權的人查看。

Cloudflare 目前未使用。若之後改 Workers＋D1＋webhook，須替換 SQLite／長輪詢並另外設計 webhook 驗證與佇列；目前程式不可直接放到 Workers 執行。

## 實作取捨與官方依據

保留持久佇列、授權白名單與不確定結果查核，因為單純收到訊息就呼叫 Notion 會在故障／重啟時漏收或重複寫。採單程序與內建模組，提供手動啟動及已授權的登入後背景排程。摘要、分類、影片解析、公開 webhook、雲端部署與管理網頁仍延後。

本版固定使用 Notion-Version `2026-03-11`，以 data source 建頁；文字分段，單一事件放同一個折疊區請求內。官方依據：[API 版本](https://developers.notion.com/reference/versioning)、[Query data source](https://developers.notion.com/reference/query-a-data-source)、[建立頁面](https://developers.notion.com/reference/post-page)、[追加區塊](https://developers.notion.com/reference/patch-block-children)、[請求限制與非冪等重試](https://developers.notion.com/reference/request-limits)。

## 手機準備與目前的授權邊界

使用者已同意「Windows 手動執行＋獨立 Notion 測試庫」的線上測試。本機無憑證準備可繼續；建立 token、設定持續存取、修改權限與真正啟動連線，仍需在具體動作前完成相應確認。下列是待批准後由使用者在手機進行的步驟，目前未執行。

可直接用於準備新測試資料庫的規格已存為 [Notion connector DDL](docs/notion-schema.sql) 與 [API 欄位參考 JSON](docs/notion-schema.json)。SQL 僅供 Notion connector 的 schema 參數，不能拿去 SQLite 執行；JSON 不是完整 create request。請勿把這兩份參考中的建議名稱當成已存在的測試庫。

手機建立 Telegram Bot：在 Telegram 進入官方 [@BotFather](https://t.me/BotFather)，送 `/newbot`，依序輸入顯示名稱及以 `bot` 結尾的可用 username，完成建立會產生 bot token。這是建立憑證的動作，應在批准後由你操作。把 token 存入你已使用的私人密碼管理器；不回傳 token、截圖或 BotFather 的整段訊息到聊天。可以回報 Bot username，它不是 token。[官方流程](https://core.telegram.org/bots/tutorial#obtain-your-bot-token)。不需要開啟 inline、guest mode、webhook 或加入群組。

手機準備 Notion connection：使用手機瀏覽器登入 Notion 的 [Developer portal](https://app.notion.com/developers/connections)，在 Build → Internal connections 選 Create a new connection，指定工作區與名稱。你必須是該工作區的 Workspace Owner。建立後在 Configuration 設 Read content、Insert content，User information 選 No user information；不需要 Update content、comments 或 agents。到 Content access → Edit access，只勾新測試收件匣。不要勾包含其他正式頁面的上層，授權會延伸到子頁。建立憑證及授權頁面是不同的批准點，均由你在相應確認後操作。[官方 internal connection](https://developers.notion.com/guides/connections-and-tokens/internal-connections)、[權限定義](https://developers.notion.com/reference/capabilities)。

上述 Notion 流程依官方網頁文件整理，沒有在使用者手機實機驗證。若手機網站缺少控制，可嘗試瀏覽器的「電腦版網站」；仍不完整時保留到能用電腦時再做，不改成較大權限的 token，也不安裝遠端控制工具。

Notion API token 不應貼進 Notion 頁面、Bot 訊息或本對話。目前本機 `.env` 已由使用者完成設定並通過預檢；背景程序依授權持續讀取既有設定，排程定義與日誌不保存 token。未來更換憑證仍應透過安全的本機設定方式處理。

`TELEGRAM_ALLOWED_USER_ID` 是數字 user ID，不是 @username 或 Bot ID。若尚未知道，等本機 token 配置好、另行同意後，用自己的 Bot 收一則臨時辨識訊息，再以只讀 getUpdates 核對 `message.from.id`；不把 token 拼到瀏覽器網址，不需要第三方查 ID Bot。這項查核目前尚未執行，也沒有把 Bot 設成接受任意帳號。

手機可回報的非機密資訊只有：Bot username、新測試庫連結／data source ID、是否完成安全保存。僅表示「完成」不代表我已拿到 token 或 Windows 已能運行。本輪沒有建立憑證、變更持續存取、安全設定或正式素材庫。
