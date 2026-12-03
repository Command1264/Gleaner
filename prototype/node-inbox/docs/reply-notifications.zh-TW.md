# 每次分享只回覆一則狀態訊息

正常完成時，只回覆「已存入 Notion。」。同一則分享含多個網址，必須全部確認完成才會顯示成功，例如「已存入 Notion（2/2）。」。每則回覆仍以 Telegram reply_parameters 連到原始分享，不以 update ID 或其他訊息作目標。

- 剛收到時先持久保存，不立即發送本機完成通知。一般等待約 15 秒仍未完成，才顯示「Notion 同步中；已存本機。」。這是等待，不是假稱發生錯誤。
- 暫時失敗：「Notion 暫時無法同步；已存本機，稍後自動重試。」
- 寫入結果不明：「Notion 結果待確認；已存本機，將自動查核。」不盲目重寫 Notion。
- 權限錯誤、人工查核或被先前同網址的問題擋住：「Notion 尚未完成；已存本機，需人工檢查。」不承諾自動恢復。
- 部分完成時加上數量，例如「（1/2）」，不宣稱全部成功。
- 恢復後以 editMessageText 修改同一則 Bot 回覆，不另發完成訊息。無網址、/help、/start、/status 也各只回覆一次。

## 持久化與失敗處理

SQLite schema v2 新增 replies，每則原始訊息只有一筆。保存原始訊息關聯、已確認的 Telegram message_id、目前與已送出的文字、狀態、退避時間和連續失敗次數。只有 API 確認成功才重設失敗次數；重新整理狀態不會重設。最多連續 12 次失敗後停止自動重試。429 的 Retry-After 暫停整個 Telegram 回覆佇列，發送和編輯均限速。

首次 sendMessage 前先提交 sending。若網路逾時、5xx、無效成功回應，或程序在收到結果前崩潰，沒有可靠的 Telegram ID 可供查核。此時轉成 review / send_outcome_unknown，不自動重送，可能因此少一則通知。這是避免重複的保守策略，不是 exactly-once 網路保證。

已知 message_id 的編輯可在重啟後重試。Telegram 精確的「message is not modified」回應視為成功，其他錯誤不會被忽略。原始訊息或 Bot 回覆被刪除、權限拒絕等會 blocked；不改用新訊息或無關聯訊息。retry-replies 只重試 blocked，不重送 review；已知 ID 永遠走編輯。先處理真正的錯誤再執行維護命令。

status 的 replies 列出通知狀態、原因和 ID；events 狀態仍表示 Notion 同步結果。review 通知不阻止 Notion 繼續完成，但無已知 ID 就無法自動補發成功訊息。

## 舊版升級

請先安全停止舊程序並做一致的 SQLite 備份。首次以新版開啟資料庫時，以單一交易升級到 v2，保留 messages、events、sources 與舊 outbox 所有紀錄，舊 done 不更動；其他舊 outbox 改成 superseded，改由每次分享的聚合狀態管理。升級失敗會 rollback。

- 已完成歷史分享標為 suppressed / legacy_completed，不再通知，也不列為待人工處理。
- 尚未完成而已發送或嘗試過舊通知：舊版沒有保存 Telegram ID，標為 review / legacy_reply_id_unknown，不能假裝可編輯，也不自動新增訊息。
- 尚未完成且舊通知沒有發送或嘗試紀錄：仍合併為一筆 review 狀態，不自動送出。
- 舊版在送出後、記錄成功前崩潰，可能仍留下 pending / attempts=0。新版無法辨識這段歷史，所以所有舊分享缺少 Telegram ID 時均不自動補發。未完成的分享需人工查核；已完成的分享採 suppressed，不列為待處理。
- 不刪除歷史 Telegram 訊息，不修改既有 Notion 標題。新一筆分享仍照原本來源去重，保留每次分享原文與附註。

## 離線驗證

2026-11-09：npm test 共 99/99 通過，整體行覆蓋率 98.80%、函式 95.41%。包含多網址、延遲、故障恢復原地編輯、初次送出程序崩潰、編輯回應遺失、429、403、刪除回覆、升級 rollback、歷史抑制、連續重試上限、超過 12 次成功更新、未授權來源及資料持久化。測試使用假 API，不讀取真實憑證、不操作運行中的 Bot。

API：[sendMessage](https://core.telegram.org/bots/api#sendmessage)、[editMessageText](https://core.telegram.org/bots/api#editmessagetext)、[ReplyParameters](https://core.telegram.org/bots/api#replyparameters)。一般 Bot 自己發出的訊息不套用「非 Bot 發出商業訊息」的 48 小時規則。

## 測試環境更新驗證

2026-11-09 05:30 UTC：已正常停止舊程序（退出碼 0）、建立本機一致備份，先在備份副本驗證 v1→v2 升級、完整性、歷史資料逐表一致及再次開啟的冪等性，再恢復既有測試排程。更新後實際 Node 程序存在、排程 Running、Notion 預檢通過、SQLite quick_check 為 ok。既有 3 則收件、2 個完成事件、5 則舊回覆均保留；歷史回覆沒有補送。未變更正式資料庫、權限或憑證。

此紀錄驗證部署啟動，不代表新功能已完成手機端驗收。仍需新轉傳一則公開網址確認只出現一則引用回覆；故障後原地更新、模糊送出結果及重啟恢復已以模擬 API 測試，沒有刻意中斷真實服務。
