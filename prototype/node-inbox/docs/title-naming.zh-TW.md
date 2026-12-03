# 安全命名與失敗降級

## 目前狀態

命名模組預設只在本機處理，**不要求網站、模型或其他服務提供標題**，也不會讀取環境變數來啟用遠端功能。這份模組與離線測試不代表已部署或已完成真實帳號驗證。

YouTube oEmbed 的長期中繼資料保存用途仍在官方條款審查中。程式內保留的可選 adapter 預設停用，僅供之後政策已確認的用途；目前不應在正式流程啟用。Instagram 與 X 的獨立字幕、內文擷取方式也尚未確認，因此完全沒有實作這些擷取功能。

## 本機命名順序

1. 使用訊息中獨立一行、明確寫出的 `title:`、`Title:`、`標題：` 等欄位。中英文冒號皆可，取第一個非空標題。一般備註不會被推斷成標題，也不會作為指令執行；引用行與 fenced code block 內的範例欄位不採用。
2. 可識別的內容網址使用平台名稱與內容 ID。例如：
   - `YouTube 影片 · AbCde_fG-12`
   - `YouTube Shorts · AbCde_fG-12`
   - `YouTube 直播 · AbCde_fG-12`
   - `Instagram 貼文 · AbC_123-`
   - `Instagram Reels · AbC_123-`
   - `X 貼文 · 1234567890123456789`
3. 其他一般網址使用 `hostname · 短路徑`。不加入 query、fragment 或登入資訊。無法安全解析時使用 `連結`。

本機解析器把訊息當作資料，不會判斷引用文字的作者；應只由既有、已驗證寄件者的收件流程傳入事件。使用者的明確標題也只作為純文字顯示，不能變更命名策略或觸發工具。

所有輸出至多 180 個 UTF-16 code units，包含截短時的省略號。截短不切斷 surrogate pair 或 emoji 的 grapheme cluster。會移除 HTML 標籤、控制字元、雙向文字控制符，並整理空白；不執行 HTML、不載入圖片，也不解析嵌入程式碼。

## API

`src/titles.mjs` 提供以下 exports：

| API | 回傳值／用途 |
| --- | --- |
| `localTitle(event)` | 同步、非空字串。完全本機運算。 |
| `sanitizeTitle(value)` | 安全純文字字串；不是字串或清洗後為空時回傳空字串。 |
| `createTitleResolver({ youtubeOEmbed = null } = {})` | 回傳 `async resolveTitle(event, signal)`，結果為非空字串。預設不連線。 |
| `createYouTubeOEmbedAdapter({ enabled = false, fetcher = globalThis.fetch, timeoutMs = 1000, maxBytes = 32768 } = {})` | 回傳 `async (videoId, signal)`；成功回傳純文字標題，其餘情況回傳 `null`。必須明確傳入布林 `enabled: true` 才可能查詢。 |

事件使用 `canonical`、`original_url`、`raw_text`。若提供字串型別的 `canonical`，以它為準；它無效時不會改查另一個 `original_url`。模組不改寫事件、不變更 URL 或 Key、不進行資料庫寫入、不儲存快取、不記錄網址、備註或錯誤內容。

預設使用方式：

```js
import { createTitleResolver, localTitle } from './titles.mjs';

const resolveTitle = createTitleResolver(); // 本機模式，不啟用任何 adapter。
const name = await resolveTitle(event, signal);
const immediateLocalName = localTitle(event);
```

將結果用作 Notion 的 Name 純文字即可，原本的 canonical URL、OriginalURL、Key 與原文保存邏輯必須保持不變。呼叫方仍須在實際 Notion 寫入前再次檢查停止訊號。標題解析完成不表示有權在取消後寫入。

## 可選 YouTube adapter 的安全邊界

這一節說明已實作的防護，**不表示遠端命名已啟用或條款審查已通過**。

- 解析器只有在 HTTPS、精確 allowlist 主機和有效的 11 字元影片 ID 都符合時，才會把「ID 與 signal」交給 adapter。絕不傳送 `raw_text` 或原始網址。
- `canonical` 與提供的 `original_url` 都須符合條件，且解析出同一個影片 ID。userinfo、明寫的 port（包含 `:443`）、主機名稱的尾端句點、編碼主機或 Unicode 混淆主機均不接受。HTTP 連結可在本機命名，但不進行遠端查詢。
- YouTube allowlist 為 `youtube.com`、`www.youtube.com`、`m.youtube.com`、`music.youtube.com`；短連結為 `youtu.be`、`www.youtu.be`；無 cookie 嵌入網址為 `youtube-nocookie.com`、`www.youtube-nocookie.com`。後者只接受 `/embed/ID`。
- 支援 `/watch?v=ID`、`/shorts/ID`、`/live/ID`、`/embed/ID` 與短網址 `/ID`。重複 `v`、額外路徑、無效 ID 不查詢。
- adapter 只接收 ID，再重建固定的 `https://www.youtube.com/oembed` 請求，以及固定格式的 `https://www.youtube.com/watch?v=ID` 參數。不使用任意輸入 origin，不追蹤 discovery link，不帶入 query、fragment、cookie、Authorization、登入資料或備註。
- 使用 GET、`redirect: 'error'`、`credentials: 'omit'`、`referrerPolicy: 'no-referrer'`、`cache: 'no-store'`。即使注入的 fetcher 不遵守 redirect 設定，回傳轉址狀態、redirected、opaque 或不同來源 URL 也會被拒絕。
- 只接受 200、`application/json`、有效 UTF-8 JSON object 與非空字串 title。忽略 `html` 等其他欄位，不執行任何 HTML。
- 預設請求與 body 讀取合計最多 1 秒，設定值不能超過 2 秒；預設解壓後實際 body 最多 32 KiB，設定值不能超過 64 KiB。即使沒有 Content-Length 或宣告錯誤，串流累計仍受限制。
- 整個解析器另有 2 秒上限；注入的 adapter 或 fetcher 忽略停止訊號，也不能無限阻擋收件流程。停止前不開始新查詢，進行中則中止並回傳本機名稱。未完成串流會取消。
- private、deleted、permission denied、rate limit、網路錯誤、非 JSON、無效標題、過大回應與逾時一律降級，沒有重試、登入、私有內容存取或憑證需求。

此 adapter 無法事先證明一支影片確實公開。它只可用於之後已確認允許的公開 YouTube 中繼資料查詢；私有或無權存取的內容不嘗試解鎖或登入。資料保存期限與實際啟用條件須由後續官方條款確認決定。

## 離線驗證

僅使用假的 fetcher、Response、串流與測試字串，不讀取真實憑證、不進行網路請求：

```text
node --test --experimental-test-coverage --test-coverage-include=src/titles.mjs test/titles.test.mjs
```

涵蓋預設零連線、明確標題優先序、平台網址、本機 fallback、SSRF/localhost/偽造主機/port、secret query 移除、redirect 拒絕、取消、逾時、body 上限、無效回應、emoji 截短與事件不可變性。整體 Notion 整合與完整測試由主流程另外驗證。
