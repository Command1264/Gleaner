# 卡片來源網址的查詢參數盤點（2026-12-18，#225）

唯讀查詢正式卡片資料庫的「來源網址」欄位，沒有修改。622 張卡片中有 203 張的來源網址帶查詢參數。
下表只列參數名稱，不記參數的值（X 的 `a` 等參數可能追得到分享的人）。
一張卡片有多個來源時，查詢只看第一個 `?` 後面的參數，所以這份表是抽樣，不是完整清單。

| 網站 | 參數 | 用途 | 能不能去掉 | 依據 |
|---|---|---|---|---|
| X（x.com） | `a`、`s`（`s=35`、`s=20`）、`t` | 分享來源與分享者 | 可以，貼文只看帳號與 ID | 已在 `xIdentity`（2026-12-03） |
| Threads | `xmt`、`slof`、`shem` | 分享與 Google Discover 追蹤 | 可以 | 已在 `threadsIdentity`（2026-12-03） |
| Instagram | 每次分享換名字的 4 個字母參數（`avpt`、`hvrq`、`lqvp`、`gwpx`、`jplx`、`bqrl`、`cnvx`、`evlk`、`fqnt`、`knvt`、`dmpr` 等，值是 base64） | 分享追蹤 | 可以 | 已在 `instagramIdentity`（2026-12-03） |
| Instagram | `img_index` | 多圖貼文打開時停在第幾張 | 會改變打開的畫面；Key 本來就不看它。卡片改用清理後網址時一起去掉（2026-12-18 使用者決定） | `instagramIdentity` |
| YouTube | `v` | 影片 ID | **不能去掉** | 一般規則保留 |
| 新聞與一般網站（hkepc、ithome、techapple、theinitium 等） | `fbclid`、`shem`、`utm_*` | 廣告與分享追蹤 | 可以 | 已在 `TRACKING` |
| 縣市政府網站（chcg.gov.tw） | `bull_id` | 公告編號 | **不能去掉** | 一般規則保留不認得的參數 |

## 結論

- 盤點到的追蹤參數都已經在 `src/core/urls.ts` 的清理規則裡，判斷「是不是同一個來源」的 Key 規則這次不用改，
  所以也沒有新舊 Key 的相容問題。
- 問題只在卡片上顯示的網址：Key 有清理，卡片的「來源網址」與來源行還是分享的原始網址。2026-12-18 使用者決定新卡片改用清理後的網址
  （`cardSourceUrl`，和 Key 用同一套規則）。既有的 203 張卡片這次不改。
- 以後規則改了，舊卡片仍找得到：再分享時，Worker 同時用分享的原始網址和清理後的網址找卡片上的來源行。

## 2026-12-21 補充：從 Obsidian 卡片完整盤點

為了不用 Notion 的額度，改讀使用者電腦上 Obsidian 同步下來的卡片檔案（685 張，Markdown 裡所有網址，不只第一個來源）。
同樣只記參數名稱與數量。Markdown 會把網址裡的 `_` 寫成 `\_`，比對前先還原。

- 176 張卡片的網址還帶現有規則會去掉的參數：X 的 `s`、`a`，Threads 的 `xmt`、`slof`、`shem`，`fbclid`（12 張），
  Instagram 的 4 個字母參數與 `img_index`，`utm_*`。沒有發現現有規則以外的新追蹤參數。
- 現有規則保留的參數：YouTube `v`（38 張，必要）、chcg.gov.tw `bull_id`（必要），以及各只出現在 1 張卡片的
  YouTube `drli`、GitHub `ref`、ai.ettoday.net 的 `ref`、`from`（`news_id` 是文章編號，必要）。
  這幾個沒有官方說明能確認用途；2026-12-21 使用者實測去掉後打開的頁面相同，加入 `HOST_TRACKING`（只在這些網站去掉；GitHub 只限 `github.com`，API 的 `ref` 是分支）。
- 2026-12-21 起 `/find` 與 `find_cards` 列網址時先用 `cardSourceUrl` 清理，既有卡片在 Telegram 上也不再顯示這些參數；
  Notion 與 Obsidian 裡的舊卡片內容沒有改。

## 短網址（2026-12-22 查證）

用 Gleaner 自己的 User-Agent、不登入、不自動跟跳轉，讀回應的 `Location`。既有來源與卡片裡的短網址逐一試探，58 個全部讀得到。

| 短網址 | 指向 | 怎麼判斷同一個來源 |
|---|---|---|
| `threads.com/share/<代碼>` | `threads.com/@帳號/post/<代碼>`（302）；同一篇貼文的短網址可能不同 | 展開後比對 |
| `share.google/<代碼>` | 經過 `google.com` 再到原文，多半是 Threads，其他是新聞網站與 X | 展開後比對 |
| `facebook.com/share/r/`、`/share/v/` | `facebook.com/reel/<ID>`，帶 `rdid`、`share_url` | 展開並去掉追蹤參數後比對 |
| `youtu.be/<ID>`、`youtube.com/shorts/<ID>` | 同一支影片的 `watch?v=<ID>` | 影片 ID 就在網址裡，不必連線 |

判斷方式見 [架構](../ARCHITECTURE.md) 的「同一個來源的不同網址」。
