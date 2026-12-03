# Windows 登入後背景執行（專用測試環境）

此方案只執行現有測試 Bot 與測試 Notion 收件匣，不建立新憑證、不切換正式資料庫。電腦必須開機、使用者已登入且能上網；休眠、關機或登出時不保證收件。解鎖畫面不是新的登入觸發。

## 檔案與安全邊界

- 程式固定使用本專案 `data/inbox.sqlite`。子程序的 `DB_PATH` 覆蓋 `.env` 同名值。
- Node 固定為 `C:\Program Files\nodejs\node.exe`。工作目錄由腳本位置推導，不依賴當前終端機位置。
- `.env` 只由執行中的 Node 載入。排程動作不包含 token；腳本不輸出環境、命令列或原始例外。
- 全域具名 Mutex 按資料庫絕對路徑產生，防止同一資料庫的多個啟動器。無法取得 Mutex 時不放寬安全設定。Node 的獨占鎖仍是最後防線。
- 背景 PowerShell 會等待隱藏 Node 子程序結束。排程的執行中狀態因此涵蓋 Node 生命週期。
- 每次啟動前先用 SQLite 備份工具建立 `data/backups/<UTC時間-隨機ID>/inbox.sqlite`。備份失敗就停止啟動。備份含私人資料，只留在本機，不自動刪除，也不應上傳或同步到公開位置。
- 遺留鎖檔只接受不超過 4 KiB 的有效 PID 與時間。PID 仍存在或查詢不確定就停止，絕不終止該 PID。確認不存在、備份成功且鎖內容未變後才將鎖移至同一備份目錄，保留 `.stale` 存檔。
- 不要同時以其他方式直接執行 CLI。Mutex 僅協調此啟動器；人工作業請先停機，避免備份與鎖檔復原競爭。
- `data/runtime.log` 僅記錄固定事件碼、時間和退出碼，約 256 KiB 後從空檔重新開始。它不含訊息正文、網址、token 或 API 原始錯誤。備份不受日誌限制影響。

## 註冊排程（明確執行才會變更 Windows）

在本專案目錄以一般使用者 PowerShell 執行：

```powershell
powershell.exe -NoProfile -NonInteractive -File .\scripts\install-background-task.ps1
```

此命令只註冊，不立即啟動。若名稱已存在會拒絕覆蓋；請先檢查現有排程，勿盲目重複註冊。沒有管理員提升、Windows 密碼儲存或 ExecutionPolicy 繞過。若公司原則不允許執行腳本，請停止並尋求管理員協助，不要修改安全設定。

排程名稱：`TelegramNotionInbox-Test`。設定為目前使用者登入後延遲 30 秒，以 Interactive / Limited 執行；重複啟動 IgnoreNew；執行時限 0；失敗每分鐘重試、最多 3 次；錯過觸發可稍後啟動；電池供電可啟動且不因切換電池而中止；不喚醒電腦。動作為 Windows PowerShell 的絕對路徑，加上 `-NoProfile -NonInteractive -WindowStyle Hidden -File` 與腳本絕對路徑。

如已明確同意立即開始，可執行：

```powershell
Start-ScheduledTask -TaskName 'TelegramNotionInbox-Test'
Get-ScheduledTask -TaskName 'TelegramNotionInbox-Test' | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName 'TelegramNotionInbox-Test' | Select-Object LastRunTime, LastTaskResult, NextRunTime
```

## 正常停止與暫停自動啟動

```powershell
powershell.exe -NoProfile -NonInteractive -File .\scripts\stop-background.ps1
```

停止腳本不讀 `.env`，以本機、綁定本次 runId 的停止要求通知程式，等候進行中的請求結束與 SQLite 關閉。最多等候 120 秒；啟動器仍在備份時會等待新 run 出現後才要求停止，不能用舊終止狀態誤判。送出要求後，只有同一 runId 的終止狀態、鎖消失且啟動器 Mutex 已釋放才確認停止。如果回報無法確認，請保留資料與鎖檔，檢查狀態；不要使用 `Stop-Process` 或排程器「結束」當成正常停機。不要以 PID 號碼猜測後強制終止程序。

停止腳本會先核對排程名稱、根目錄、動作的完整程式與參數、工作目錄及目前使用者 Interactive / Limited 身分；只有完全符合本專案的排程才會停用，避免已排定的失敗重試或下次登入重新啟動。同名但設定不同的排程會拒絕操作，不會擅自停用。正常結束回報 `stopped_task_disabled`；若原本沒有排程則回報 `stopped_task_absent`。若停機逾時，已停用的排程仍保持停用，請檢查目前程序而非盲目重新啟用。

也可以只停用後續自動啟動（不代表目前程式已停止）：

```powershell
Disable-ScheduledTask -TaskName 'TelegramNotionInbox-Test'
```

恢復自動啟動並立即執行：

```powershell
Enable-ScheduledTask -TaskName 'TelegramNotionInbox-Test'
Start-ScheduledTask -TaskName 'TelegramNotionInbox-Test'
```

停用排程本身不代表目前 Node 已停止，仍應執行正常停止腳本。不要在未確認停止前還原、取代或刪除資料庫。

## 離線驗證

```powershell
powershell.exe -NoProfile -NonInteractive -File .\scripts\test-background.ps1
```

只建立獨立暫存測試資料夾，使用假的備份與程序狀態；不讀 `.env`，不動真實資料庫，不註冊排程、不啟動 Bot。覆蓋鎖內容驗證、PID 存在或不明時拒絕、備份失敗保留鎖、鎖變更拒絕、舊鎖存檔、每次備份、日誌上限與 PowerShell 語法。實際登入觸發、排程重試及線上 Bot 收件仍需在授權後另行驗收。
