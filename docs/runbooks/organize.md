# 整理收件匣（/gleaner-organize）與匯出到 Obsidian

把 Notion 收件匣整理成 Notion 卡片資料庫裡的卡片；Gleaner Worker 再把卡片加密匯出到 R2，電腦與手機的 Obsidian
經 Remotely Save 同步。設計見[架構 3.5](../ARCHITECTURE.md)、[ADR 0003](../adr/0003-obsidian-sync-via-remotely-save-r2.md)、
[ADR 0004](../adr/0004-worker-exports-cards-to-r2.md)；Agent 的逐步做法在
[`.claude/skills/gleaner-organize/SKILL.md`](../../.claude/skills/gleaner-organize/SKILL.md)。

## 整理

第一次整理正式收件匣前，先在 Telegram 傳 `/backfill` 並按「確認補讀」：所有「待整理」的頁面重新讀一次（舊 Bot 的頁面沒讀過，
舊影片沒有逐字稿），分類與建議重新判斷。一頁幾秒到一分鐘（有影片時），`/status` 的「補讀舊頁」一行顯示剩幾頁
（[架構第 3 節「補讀」](../ARCHITECTURE.md)）。
收件匣只看 `Status` 就知道誰要處理：「待整理」由自動整理或 `/gleaner-organize` 處理；「待人工補充」要妳在「人工補充」寫內容；
「不自動整理」兩者都跳過（按了「復原」或自己標的）。誤按「復原」時，在 Bot 的回覆按「重新整理」（30 天內）；
已經請 Claude Code 手動整理過的，它會經 Gleaner 的 MCP 提出清掉「已復原」紀錄，在 Telegram 按「同意」後，之後再分享會照常併進卡片（#215、#216）。在「人工補充」寫了內容的頁面可以直接整理，不必把 `Status` 改回「待整理」。
`/backfill` 只重讀「待整理」的頁面，「待人工補充」的頁面不會被重讀（#114）。

1. 在 repository 根目錄開 Claude Code（Notion 連接器要已連上），輸入 `/gleaner-organize`（每次最多 50 頁）或 `/gleaner-organize all`（每 50 頁一輪，一直做到整理完）。在哪台電腦或雲端執行都可以：
   整理只寫 Notion，不碰任何本機 vault。沒有說「正式」就只處理測試收件匣與「Gleaner 測試卡片」。
2. Agent 貼出提案：每筆新卡片或併入、要刪除的收件匣頁面，以及「需要妳補充」的頁面與原因；超過 50 筆時會寫「還有 N 頁…下次再處理」。卡片標籤只用 [分類樹](../TAXONOMY.md) 的「卡片標籤」清單。
3. 回覆「全部同意」「排除第 2、5 筆」或「不整理」。同意前什麼都不會寫入。用 `all` 時每一輪都會再問一次。
4. Worker 最多 15 分鐘內把卡片匯出到 R2；想立刻看到就在 Telegram 傳 `/export`，再打開 Obsidian 讓 Remotely Save 同步。

## 匯出到 Obsidian（Worker）

- Bot 自動整理、併入、復原與稽核改的卡片立刻匯出（#266）。每 15 分鐘 Cron 另外掃描卡片資料庫，只匯出有變更的卡片
  （Claude Code 整理的、直接在 Notion 改的）；`/export` 立即掃描一次。`/status` 最後一行是匯出狀態。
- 檔案在 R2 bucket `gleaner-vault` 的 `<vault 資料夾>/` 底下，名稱與內容都用 RClone Crypt 加密（和 Remotely Save 相同）。
  vault 資料夾正式用 `Gleaner`，測試用 `gleaner-test`；就是 Remotely Save 設定裡的 Remote Base Directory。
- vault 裡的位置：卡片 `Gleaner/卡片/`、圖片 `Gleaner/附件/`。卡片標籤寫在 `tags`，分類只在「分類」屬性，沒有分類筆記。
  卡片改標題時檔名不變；卡片在 Notion 進垃圾桶時，R2 上的卡片與圖片會刪除。
- 圖片加密超過 Workers 免費方案的 CPU 限制時，試 3 次後只留在 Notion 卡片頁，Obsidian 卡片寫「這張圖只在 Notion 卡片頁」；
  之後每天自動重試一次，`/export` 立即重試，升級 Workers Paid 後會自動補齊。
- 一次掃描要刪掉 5 張以上、而且超過兩成的卡片時（例如 Notion Integration 失去權限），Worker 先不刪，`/status` 與 `/export`
  會提示；確認是妳刪的就按 `/export` 回覆下方的「確認刪除」（或傳 `/export confirm-delete`）。
- 換 vault 資料夾、卡片資料庫或加密金鑰後，Worker 會把全部卡片重新匯出到新位置；舊位置的檔案不會自動清掉。
- 出錯時 Worker 會等一段時間再試（5 秒起每次加倍，最長 1 小時），不會一直重試。
- 用量保護：`/status` 顯示「R2 用量（Worker）」。本月寫入到 10 萬次或儲存到 8 GB 時暫停匯出並用 Telegram 通知；
  寫入次數下個月自動歸零，儲存量要刪掉一些卡片或圖片才會恢復。R2 沒有硬性的花費上限，建議另外在 Cloudflare 帳單設預算提醒（只寄信）。

## 第一次設定（使用者在畫面上操作，Agent 在旁說明）

token 與加密密碼只輸入到 Cloudflare、Remotely Save 與金鑰腳本，不貼進對話。

1. **R2**：Cloudflare 開通 R2（若要求綁付款方式，由使用者自己填）→ 建立 bucket `gleaner-vault` →
   建立只能讀寫這個 bucket 的 R2 API token（給 Remotely Save 用），記下 Access Key ID、Secret Access Key 與 S3 endpoint。
2. **加密金鑰**：決定一組加密密碼（之後兩台裝置的 Remotely Save 都用同一組），在 repository 根目錄執行
   `node scripts/vault-key.ts`，輸入兩次密碼。腳本在電腦上推導金鑰並直接設成 Worker secret `GLEANER_VAULT_KEY`，
   不顯示也不存檔（部署後也可以改在管理畫面「設定」分頁輸入密碼，見安裝文件第 7 步）。忘記密碼就解不開 R2 上的檔案；換密碼要先清空 R2 上的檔案再重新設定兩台裝置。
3. **部署**（Agent 取得同意後執行）：
   `node scripts/deploy.ts --notion-data-source <收件匣> --classify --cards-data-source <卡片資料庫> --vault-base <Gleaner 或 gleaner-test>`。
   自動整理（ADR 0005）再加 `--auto-organize`；要關掉時重新部署、不加這個參數。
4. **電腦**：Obsidian「開啟資料夾作為 vault」→ 設定 → 第三方外掛 → 安裝並啟用 Remotely Save → 服務選 S3 相容：
   - Endpoint 填 R2 的 endpoint（不要加 bucket 名稱）、區域 `us-east-1`、Access Key、Secret、儲存桶 `gleaner-vault`；S3 URL style 維持預設。
   - 「修改遠端字首路徑（實驗性質）」填 vault 資料夾（`Gleaner` 或 `gleaner-test`）並按「確認」（預設是 bucket 根目錄，不填會對不上）。
   - 「基本設定 → 密碼」填第 2 步的密碼並按「確認」；加密方式選 RClone Crypt（0.5.25 沒有 Bypass CORS 開關，電腦上不需要）。
   - 「檢查可否連線」→ 手動同步一次，確認卡片、分類與圖片都在之後，再設定自動執行（每 5 分鐘）與啟動後自動執行一次。
5. **手機（Android）**：建立 vault → 安裝 Remotely Save → **從密碼管理器手動輸入**和電腦相同的欄位（Endpoint、區域、Access Key、
   Secret、儲存桶、遠端字首路徑與密碼都要按「確認」）→ 檢查連線 → 同步一次，確認看得到卡片與圖片。
   - 不要用 QR code，尤其不要用 Google Lens／Google 搜尋掃：它會把畫面送到雲端，QR code 等於 R2 的金鑰。
     2026-11-30 曾因此外洩一次，已撤銷權杖、換新加密密碼並重新匯出（見下方「金鑰外洩時」）。
   - 一定要掃時，用 Remotely Save 官方說明在 Android 測過的開源 App Binary Eye；Obsidian 本身沒有內建掃描器。
6. 第一次匯出大量卡片時，Remotely Save 可能因為「變更超過 50%」停止同步；照它的提示確認，或暫時調高那個比例。

## 金鑰外洩時

1. Cloudflare「R2 物件儲存 → 管理 API 權杖」撤銷外洩的權杖，建立新的（物件讀取和寫入、只限 `gleaner-vault`）。
   Worker 走 R2 binding，不受影響。
2. 加密密碼可能也外洩時：先在 R2 刪掉 `<vault 資料夾>/` 底下的全部物件 → `node scripts/vault-key.ts` 設新密碼 →
   Telegram `/export`（Worker 偵測到金鑰改變會全部重新匯出）→ 電腦與手機的 Remotely Save 換上新的 key 與密碼，再同步。

## 失敗時

- 某一筆整理失敗時，Agent 會把剛寫的 Notion 卡片頁放進垃圾桶（併入則改回原本內容），收件匣頁面不動，並停止整份提案。
- 結果不明（例如連線中斷）時，先查卡片資料庫的 `來源Key`，不要直接重跑。
- 收件匣頁面誤刪：到 Notion 左側「垃圾桶」復原（保留 30 天）。
- 匯出卡住：傳 `/status` 看匯出狀態；「還沒設定好」會列出缺的設定名稱。Workers Logs 裡找
  `vault_step_failed`、`vault_image_degraded`、`vault_not_configured`。
- 測試：`npx vitest run test/vault-do.test.ts test/vault-markdown.test.ts test/vault-commands.test.ts test/organize.test.ts`，
  本機工具 `npm run test:tools`。

## 重整既有卡片（ADR 0009 第 5 步）

同一個主題的幾張舊卡片合成一張主題卡（[ADR 0009](../adr/0009-topic-cards.md)）。由本機 Claude Code 做，只經 Notion 連接器與
Gleaner MCP（`reread_card` 由 Worker 重抓原文，本機不經手任何 key）。2026-12-14 試跑 20 組，做法如下，全部跑完時照做。

1. **分組**：用 Notion 連接器讀卡片資料庫全部列（`Name`、`分類`、`標籤`、`來源網址`），依 ADR 0009 的主題定義分組，每組 2～20 張，
   標 high／medium／low 把握。Notion 的 SQL 查詢額度整個 workspace 共用，一次讀幾百列可能用完（約 40 分鐘重置），讀不完時改用資料庫檢視。
2. **起草**（只讀）：每組每張舊卡片 `notion-fetch`（逐字稿、圖片標記、來源作者）＋ `reread_card` 一次，用原文重寫成主題卡 JSON：
   `summary` 是主題摘要，`sections` 每張舊卡片一個小節（`title`、`sharedAt`、`summary`、`points`、`details`），`sources` 是所有來源。
   `node tools/organize/cli.ts topic-card --card <檔案> --taxonomy <分類樹>` 檢查並產生 Notion 的 `properties` 與 `content`。
   原文讀不到時用 Notion 存的逐字稿，再不行用舊卡片內容並在重點寫明「取自舊卡片」。判斷不了的（不確定是不是同一個主題、說法對不上）記下來交給使用者。
3. **報告**：給使用者看新舊比較與要判斷的地方；同意後才寫入。同一支影片的不同網址不做主題卡，改成一張卡片兩個來源（`notion-card`）。
4. **寫入**：先把每張舊卡片的 `notion-fetch` 結果存成備份檔 → `notion-create-pages` 建新卡片（`content` 從檔案逐字複製）→ 讀回比對 →
   全部通過後才把舊卡片移到 Notion 垃圾桶（30 天內可以還原），並把「哪幾張併成哪一張」記成紀錄檔，照紀錄可以整批還原。
5. **還原**：用 Notion 連接器的 `notion-restore-pages` 還原紀錄裡的舊卡片，再把新卡片移到垃圾桶。

已知狀況：`reread_card` 偶爾回 Internal error 或 502，重試 1～3 次會成功；Notion 讀出的網址會把 `_` 顯示成 `\_`，那只是輸出寫法。
