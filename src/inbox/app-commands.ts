// 管理畫面第三版（Telegram Mini App，#52）的動作按鈕：/retry、/export、/backfill。
// 和打字的指令做同一件事，但結果直接回給管理畫面，不在聊天室回覆（聊天室的回覆一定要回覆某則使用者的訊息，
// 從管理畫面觸發時沒有那則訊息；2026-12-09 使用者決定結果顯示在管理畫面）。補讀與匯出的進度看「狀態」分頁。
import { deleteConfirmQuestion, exportExtra, exportText } from "../core/status-text.ts";
import { resetText } from "../core/usage.ts";
import { log } from "../log.ts";
import type { CommandAction, CommandActionResult } from "../miniapp/types.ts";
import { released } from "../rpc.ts";
import { statusOf } from "./store.ts";
import type { InboxHost } from "./host.ts";

const EXPORT_UNAVAILABLE = "卡片匯出目前無法啟動，稍後再試，或到「狀態」分頁查看。";

/** 執行一個動作。retry 與 backfill 改的是 InboxDO 的資料，排 alarm 讓背景接著處理。 */
export async function appCommand(host: InboxHost, action: CommandAction): Promise<CommandActionResult> {
  if (action === "export" || action === "export-delete") return appExport(host, action === "export-delete");
  const now = host.clock();
  // 和打字的指令一樣在單一交易內改資料（ingest 也是在交易內呼叫這兩個方法）。
  // 補讀的進度沒有聊天室訊息可以編輯：backfill_reply 留空，進度只在 /status 與「狀態」分頁顯示。
  const message = host.storage.transactionSync(() => (action === "retry" ? host.intake.retryAll() : host.backfill.startBackfill("")));
  await host.schedule.scheduleAt(now);
  log("INFO", "miniapp_command", { action });
  return { message, confirm: null };
}

/** 立即匯出。被大量刪除保護擋下時回傳確認問題，使用者確認後前端用 export-delete 再送一次。 */
async function appExport(host: InboxHost, confirmDelete: boolean): Promise<CommandActionResult> {
  if (!host.vault) return { message: EXPORT_UNAVAILABLE, confirm: null };
  const result = await host.vault.exportNow({ confirmDelete }).then(released, (error: unknown) => {
    log("WARN", "vault_export_failed", { status: statusOf(error) });
    return null;
  });
  log("INFO", "miniapp_command", { action: confirmDelete ? "export-delete" : "export" });
  if (!result) return { message: EXPORT_UNAVAILABLE, confirm: null };
  const lines = [exportText({ ...result, deleteBlocked: 0 })];
  if (result.ready && result.usageBreak) {
    lines.push(exportExtra({ usageBreak: true, resumeAt: resetText("day", { now: host.clock(), timeZone: host.timeZone }) }));
  }
  return { message: lines.join("\n"), confirm: result.deleteBlocked ? deleteConfirmQuestion(result.deleteBlocked) : null };
}
