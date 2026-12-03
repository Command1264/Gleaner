// 額度用完時的回覆（2026-12-01 使用者決定，架構第 1 節 #4 的補充）。
// Durable Object 的免費額度（例如每天 500 萬列讀取）用完時，InboxDO 的每個查詢都會丟錯，收件與回覆全部停擺；
// Worker 本身還能執行，所以由 webhook 直接回覆 Telegram，告訴使用者發生什麼事、何時恢復。
// - 指令：說明暫時無法執行與恢復時間，不保留（回 200）；/help 與編輯提醒是固定文字，照常完整回覆。
// - 分享：說明「還沒存入」、恢復後會自動存入。webhook 先把分享加密暫存到 R2 再回 200（overflow.ts）；暫存不了才回 500
//   讓 Telegram 重送（Telegram 保留未送達的更新 24 小時，但重送期間後面的訊息會卡住）。
//   絕不說「已存入」：只有 Notion 寫入確認後才能這樣說（架構第 1 節 #4）。
// Worker 每天 10 萬次請求的上限用完時 Cloudflare 直接回錯誤 1027，程式不會執行，無法回覆。
import { EDITED_TEXT, HELP_TEXT } from "./telegram.ts";
import { resetLabel, type TimeContext } from "./core/time.ts";
import { resetAt } from "./core/usage.ts";
import { COMMAND_KINDS } from "./inbox/ingest.ts";

/** 分享只在訊息送出後這麼久內通知：Telegram 之後的重送都晚於這個時限，不會一直重複通知（不需要資料庫）。 */
export const FALLBACK_WINDOW_SECONDS = 180;

/**
 * Durable Object 免費額度用完的錯誤。2026-11-30 正式環境看到的訊息是
 * 「Exceeded allowed rows read in Durable Objects free tier.」；官方文件沒有寫明訊息格式，
 * 所以只比對「exceed」與「free tier」兩個關鍵字，其他項目（寫入、請求、執行時間）的措辭稍有不同也認得。
 */
export function isQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /exceed/iu.test(message) && /free tier/iu.test(message);
}

/**
 * InboxDO.ingest 在資料已經存進資料庫之後才出錯時，錯誤訊息加上這個前綴。webhook 看到它就不回「請再傳一次」，
 * 照舊回 500 讓 Telegram 重送：恢復後重送會被認出是重複的更新，只補排工作，指令不會執行兩次。
 */
export const INGEST_COMMITTED = "ingest_committed";

/** 額度用完時要回的文字與要不要讓 Telegram 重送（retry = 回 500）。不認得的種類回 null。 */
export function fallbackPlan(kind: string, at: TimeContext): { text: string; retry: boolean } | null {
  const resume = resetLabel(resetAt("day", at.now), at.timeZone);
  const reason = "Cloudflare 免費額度（資料庫）今天已用完";
  if (kind === "help") return { text: HELP_TEXT, retry: false };
  if (kind === "edited") return { text: EDITED_TEXT, retry: false };
  // 其他指令一律用同一段說明。直接看 COMMAND_KINDS，新增指令時不會漏掉（#135：漏掉 /block 會回 500，Telegram 佇列卡住）。
  if (COMMAND_KINDS.has(kind)) {
    return { text: `暫時無法執行 /${kind}：${reason}，預計 ${resume}恢復。恢復後請再傳一次。`, retry: false };
  }
  if (kind === "links" || kind === "media") {
    return { text: `已收到，但 ${reason}，暫時無法存入 Notion。預計 ${resume}恢復後會自動存入，不用重傳。`, retry: true };
  }
  if (kind === "no_url") {
    return { text: `已收到，但 ${reason}，暫時無法處理。預計 ${resume}恢復後會自動處理，不用重傳。`, retry: true };
  }
  return null;
}
