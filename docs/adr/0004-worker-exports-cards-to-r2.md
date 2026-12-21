---
status: accepted
---

# 0004：Notion 卡片資料庫是唯一來源，Worker 定時把卡片匯出到 R2

取代 [ADR 0003](0003-obsidian-sync-via-remotely-save-r2.md) 裡「Claude Code 寫本機 vault、由電腦上的 Remotely Save 上傳」的部分。
手機與電腦都用 Remotely Save 經 R2 同步、收件匣頁面讀回後直接刪除，這兩項照 ADR 0003。

2026-11-30 使用者決定：整理不一定在桌機上執行（例如雲端的 Claude Code），那裡沒有使用者的 vault。
所以 `/gleaner-organize` 只寫 Notion 卡片資料庫；Gleaner Worker 每 15 分鐘把有變更的卡片轉成 Markdown 與圖片寫進
R2 bucket `gleaner-vault`，電腦與 Android 的 Obsidian 都只用 Remotely Save 從 R2 下載。
使用者也可以用 Telegram 指令立即匯出一次，不必等 15 分鐘。
2026-12-19 補充（#266，使用者決定）：Gleaner 自己寫的卡片存好就立刻匯出，15 分鐘的掃描只當備援與處理直接在 Notion 改的內容。

## Considered Options

- 整理工具同時寫 Notion 與 R2：每個執行整理的環境都要有 R2 token 與加密密碼，憑證分散；電腦與雲端各要一份工具。
- 維持只在桌機整理（ADR 0003）：整理就綁在桌機上，違反「不依賴桌機」的目標。
- Worker 從 Notion 匯出（採用）：Worker 已經有 Notion token，經 R2 binding 寫 R2 不需要新 token；
  整理工具只需要 Notion 連接器，在哪裡執行都可以。

## Consequences

- Notion 卡片資料庫是唯一來源，R2 與兩台裝置上的 Obsidian 是它的副本。卡片在 Obsidian 上被改過時，
  下次匯出會和裝置上的版本衝突（Remotely Save 依衝突設定處理），所以卡片維持「想法請寫在想法筆記」。
- Worker 記錄「卡片頁 → R2 路徑」：卡片改標題時檔名不變（不讓 Obsidian 的連結斷掉）；卡片放進 Notion 垃圾桶時刪除
  R2 上的卡片與圖片。Remotely Save 只在裝置上的檔案自上次同步後沒改過時，才把刪除套用到裝置（平台能力 F6a）。
- 分類筆記原本也由 Worker 第一次匯出時建立；2026-12-04 起改用卡片標籤（`tags`）在 Graph view 分群、`[分類:…]` 上色，Worker 不再建立、
  並刪除舊的分類筆記（架構「Graph view 的分群」）。測試卡片資料庫匯出到 `gleaner-test/`，正式的匯出到 `Gleaner/`；
  兩台裝置只同步 `Gleaner/`。
- 加密（RClone Crypt，base64 檔名）要 Worker 產生同樣的格式。scrypt 推導金鑰約 125 ms CPU，超過 Workers 免費方案每次
  10 ms，所以 Worker 只存推導好的金鑰（Worker secret），不存密碼。本機量測（Node，2026-11-30）：檔名約 0.5 ms、3 KB 卡片約 0.1 ms、
  200 KB 圖片約 1.6 ms、1 MB 約 9.4 ms、5 MB 約 47 ms。卡片與一般截圖在限制內；大圖會超過。
  決定規則：先在 Cloudflare 上用拋棄式 Worker 實測；卡片與 1 MB 以下圖片在限制內就加密，大圖另外處理或不複製到 Obsidian；
  實測不通過就先不加密，bucket 維持私有，並在這裡記錄結果。
- **Cloudflare 實測結果（2026-11-30，拋棄式 Worker `gleaner-crypt-bench`，測完已刪除）**：Workers Logs 的 `cpuTimeMs`
  （每次都含檔名加密與 Worker 啟動）：200 KB 6 ms、1 MB 10 ms、2 MB 49 ms、5 MB 71 ms、scrypt 推導金鑰 58 ms。
  20 次請求全部 `outcome: ok`，連超過 10 ms 的也沒有被擋；但這不代表官方保證，所以不依賴這個寬限。
  **決定：加密**。卡片與 1 MB 以下的圖片在限制內。每個檔案在各自一次執行裡匯出（不把多張大圖放在同一次）；
  超過 1 MB 的圖片照樣嘗試，若 Cloudflare 因 CPU 限制中止，就不複製那張圖到 Obsidian，卡片寫「大圖只在 Notion 卡片頁」。
  Worker 只存推導好的金鑰，不在 Worker 上跑 scrypt。
- **大圖的降級與補齊（2026-11-30 使用者定案）**：每張圖都先試加密。CPU 超限時 Cloudflare 直接中止那次執行，
  所以 Worker 先記下「處理中」，下一次執行看到還在處理中就算失敗一次；同一張圖失敗 3 次就降級成只留在 Notion 卡片頁，
  Obsidian 卡片寫「這張圖只在 Notion 卡片頁」。**不改用明文寫進 R2**：Remotely Save 開了加密會把每個檔案都當加密檔解，
  明文檔會解不開，也會讓不公開的內容以明文留在 R2。降級的圖片每天自動重試一次，`/export` 立即重試；
  升級 Workers Paid（CPU 預設 30 秒）後會自動補齊。Notion 卡片頁上的原圖被刪掉時標成「原圖已刪除」，不再重試。
- **補充：管理畫面設定密碼（2026-12-15 使用者決定，#194 Q1～Q5）**：部署按鈕的使用者大多沒有 Node.js，不能執行
  `scripts/vault-key.ts`，所以改成也能在管理畫面「設定」分頁輸入 Remotely Save 的密碼：管理畫面的請求（一般 Worker，和 2026-11-30
  實測的情況相同）推導金鑰，VaultDO 核對 R2 後只存金鑰（不存密碼，密碼也不傳給 VaultDO）。
  上面「不在 Worker 上跑 scrypt」只剩部署設定這一條路適用。
  - scrypt 只在設定時跑一次（約 58 ms CPU）。Workers Free 官方上限 10 ms，文件說偶爾超過有寬限，不保證；被中止時畫面請使用者再試，
    一直失敗就改用電腦上的腳本。管理畫面這條路徑還沒在 Cloudflare 上實測，列進發版前的按鈕實測。
  - 部署設定有 `GLEANER_VAULT_KEY` 時優先用它，畫面只顯示「使用部署設定的金鑰」。
  - R2 的 vault 資料夾已經有檔案時，新金鑰至少要解得開一半的檔名才存（錯的金鑰解不開，2026-12-15 用 300 個檔名實驗），
    避免打錯一個字就用另一把金鑰重新加密整個 vault。
  - 換密碼：只有 R2 的 vault 資料夾是空的時才能在畫面上重新設定（第一次匯出前打錯密碼，或照步驟清空 R2 之後；
    2026-12-15 使用者決定，取代 Q3 原本的「設定後不能換」——按鈕使用者沒有 Node.js，不能改用腳本）。換了金鑰會全部重新匯出。
    資料夾外的暫存分享若還是舊金鑰加密的，補存時解不開，會移到 `_gleaner-overflow-failed/`。
  - 限制：Worker 暫存分享（Durable Objects 額度用完時）要向 VaultDO 拿金鑰，那時 VaultDO 也叫不到，所以只用管理畫面設定金鑰的部署，
    額度用完期間的分享照舊請 Telegram 稍後重送。
- **不搬到 Vercel（2026-11-30 查證）**：Vercel Hobby 的 Cron「只能一天一次」（每分鐘一次要 Pro），而且 Telegram webhook、
  Durable Object、R2 binding 都在 Cloudflare，拆兩個平台會讓憑證分散。真的常降級時，改升級 Workers Paid
  （每月 US$5 起；CPU 預設 30 秒、最多 5 分鐘），不需要改程式。來源：https://vercel.com/docs/cron-jobs/usage-and-pricing 、
  https://vercel.com/docs/functions/limitations 、https://developers.cloudflare.com/workers/platform/limits/ 、
  https://developers.cloudflare.com/workers/platform/pricing/
- Remotely Save 從 2024-11 起沒有更新（平台能力 F6a）。R2 上是普通的 Markdown 與圖片，換同步外掛（例如社群提到的 fork）
  不需要搬資料；這個風險先接受。
- 一次大量匯出可能觸發 Remotely Save 的「變更超過 50% 就停止同步」保護；第一次匯出正式卡片時要分批或先調整這個設定。
- 查證來源見[平台能力 F6、F6a](../research/platform-capabilities.md)，2026-11-30。
