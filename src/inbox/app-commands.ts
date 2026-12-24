// 管理畫面（Telegram Mini App，#52）的動作按鈕（第三版）與進度（第四版）：/retry、/export、/backfill、/pause、/resume。
// 和打字的指令做同一件事，但結果直接回給管理畫面，不在聊天室回覆（聊天室的回覆一定要回覆某則使用者的訊息，
// 從管理畫面觸發時沒有那則訊息；2026-12-09 使用者決定結果顯示在管理畫面）。
// 匯出與補讀的進度顯示在「狀態」分頁對應的卡片裡，畫面定時讀 appProgress 自動更新（2026-12-09 使用者要求）。
import { backfillProgressText, deleteConfirmQuestion, exportExtra, exportText, progressRatio } from "../core/status-text.ts";
import { pauseView, resetText, usageRows } from "../core/usage.ts";
import { log } from "../log.ts";
import type { CommandAction, CommandActionResult, DashboardProgress, ProgressItem } from "../miniapp/types.ts";
import { released } from "../rpc.ts";
import { EXPORT_PROGRESS_SECONDS } from "./replies.ts";
import { statusOf } from "./store.ts";
import type { InboxHost } from "./host.ts";

const EXPORT_UNAVAILABLE = "卡片匯出目前無法啟動，稍後再試，或到「狀態」分頁查看。";
/** 從管理畫面按「匯出」的時間（秒）與開始時的附加說明；進度從這個時間算（和 /export 的回覆分開記）。 */
const APP_EXPORT_STARTED = "app_export_started_at";
const APP_EXPORT_EXTRA = "app_export_extra";
/** 補讀進度文字裡寫給聊天室訊息的那一行，畫面上不顯示。 */
const BACKFILL_CHAT_LINE = "完成前會持續更新這則訊息。";

/** 執行一個動作。retry 與 backfill 改的是 InboxDO 的資料，排 alarm 讓背景接著處理。 */
export async function appCommand(host: InboxHost, action: CommandAction): Promise<CommandActionResult> {
  if (action === "export" || action === "export-delete") return appExport(host, action === "export-delete");
  if (action === "pause" || action === "resume") return appPause(host, action);
  const now = host.clock();
  // 和打字的指令一樣在單一交易內改資料（ingest 也是在交易內呼叫這兩個方法）。
  // 補讀的進度沒有聊天室訊息可以編輯：backfill_reply 留空，進度在畫面的「自動分類」與 /status 顯示。
  const { message, started } = host.storage.transactionSync(() => {
    if (action === "retry") return { message: host.intake.retryAll(), started: false };
    const before = Boolean(host.store.meta("backfill_listing"));
    const text = host.backfill.startBackfill("");
    return { message: text, started: !before && Boolean(host.store.meta("backfill_listing")) };
  });
  await host.schedule.scheduleAt(now);
  log("INFO", "miniapp_command", { action });
  if (action === "retry") return { message, confirm: null, progress: null };
  const running = appProgressBackfill(host) !== null;
  return { message: started ? "已開始補讀舊頁。" : message, confirm: null, progress: running ? "backfill" : null };
}

/** 手動暫停與恢復：排 alarm 讓 VaultDO 也暫停或恢復匯出，回傳新的狀態給按鈕用。 */
async function appPause(host: InboxHost, action: "pause" | "resume"): Promise<CommandActionResult> {
  const now = host.clock();
  const message = host.storage.transactionSync(() => host.governor[action]());
  await host.schedule.scheduleAt(now);
  log("INFO", "miniapp_command", { action });
  const rows = usageRows(await host.governor.usageTotals());
  return { message, confirm: null, progress: null,
    pause: pauseView(rows, { now, timeZone: host.timeZone }, host.governor.manualUntil() > 0) };
}

/** 立即匯出。被大量刪除保護擋下時回傳確認問題，使用者確認後前端用 export-delete 再送一次。 */
async function appExport(host: InboxHost, confirmDelete: boolean): Promise<CommandActionResult> {
  if (!host.vault) return { message: EXPORT_UNAVAILABLE, confirm: null, progress: null };
  const result = await host.vault.exportNow({ confirmDelete }).then(released, (error: unknown) => {
    log("WARN", "vault_export_failed", { status: statusOf(error) });
    return null;
  });
  log("INFO", "miniapp_command", { action: confirmDelete ? "export-delete" : "export" });
  if (!result) return { message: EXPORT_UNAVAILABLE, confirm: null, progress: null };
  const lines = [exportText({ ...result, deleteBlocked: 0 })];
  const extra = result.usageBreak
    ? exportExtra({ usageBreak: true, resumeAt: resetText("day", { now: host.clock(), timeZone: host.timeZone }) }) : "";
  if (result.ready && extra) lines.push(extra);
  if (result.ready) {
    host.store.setMeta(APP_EXPORT_STARTED, result.startedAt ?? host.clock());
    host.store.setMeta(APP_EXPORT_EXTRA, extra);
  }
  return { message: lines.join("\n"), confirm: result.deleteBlocked ? deleteConfirmQuestion(result.deleteBlocked) : null,
    progress: result.ready ? "export" : null };
}

/** 管理畫面的進度：從畫面按「匯出」後 30 分鐘內的匯出、正在進行的補讀，以及正在套用的稽核建議。 */
export async function appProgress(host: InboxHost): Promise<DashboardProgress> {
  const audit = host.audit.progressText();
  return { export: withRatio(await appProgressExport(host)), backfill: withRatio(appProgressBackfill(host)),
    audit: withRatio(audit === null ? null : { text: audit, final: false }) };
}

/** 文字裡的進度條改由畫面畫成圖形進度條（使用者 2026-12-09 要求：等待時顯示有限或無限的進度條）。 */
function withRatio(item: Omit<ProgressItem, "ratio"> | null): ProgressItem | null {
  return item === null ? null : { ...progressRatio(item.text), final: item.final };
}

async function appProgressExport(host: InboxHost): Promise<Omit<ProgressItem, "ratio"> | null> {
  const started = host.store.meta(APP_EXPORT_STARTED);
  const now = host.clock();
  // 超過 30 分鐘（exportProgressFor 也在這時收尾）就不再顯示。
  if (!started || now - started > EXPORT_PROGRESS_SECONDS) return null;
  const p = await host.replies.exportProgressFor(started, host.store.metaText(APP_EXPORT_EXTRA), now);
  // 這次讀不到進度（VaultDO 暫時沒回應）：畫面照樣繼續等。
  return p ?? { text: "正在讀取匯出進度…", final: false };
}

function appProgressBackfill(host: InboxHost): Omit<ProgressItem, "ratio"> | null {
  const p = host.backfill.backfillStatus();
  if (!p || (!p.listing && p.remaining === 0)) return null;
  return { text: backfillProgressText(p).split("\n").filter((line) => line !== BACKFILL_CHAT_LINE).join("\n"), final: false };
}
