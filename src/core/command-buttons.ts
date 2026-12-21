// 指令回覆下方的按鈕（#117）：Telegram 的指令選單沒有子指令，點選單裡的指令會直接送出、帶不了參數
// （平台查證 A5，2026-12-03），所以需要參數的動作做成按鈕；打字的寫法照常可用。
// callback_data 是「<指令>:<動作>:<使用者那則指令訊息的 message_id>」：按下時把那則指令改成按鈕對應的打字寫法，
// 重算回覆並編輯同一則訊息（Telegram 限 64 bytes，所以只放短代號與數字）。

/** 有按鈕的指令（/block 的「移除」用自己的 unblock: 格式，#115）。 */
export type ButtonCommand = "usage" | "export" | "backfill" | "audit" | "taxonomy" | "suggest" | "mcp" | "proposal" | "find";
/**
 * 回覆下方的一個按鈕；sameRow 接在前一個按鈕的同一列（與 telegram.ts 的 ReplyButton 相同）。
 * url：打開管理畫面（Telegram Mini App）的按鈕，這時 data 不用。
 */
export interface CommandButton { text: string; data: string; sameRow?: boolean; url?: string }
/** 按下的指令按鈕。messageNumber 是使用者那則指令訊息的 Telegram message_id。 */
export interface CommandPress { kind: ButtonCommand; action: string; messageNumber: number }

const DATA = /^(usage|export|backfill|audit|taxonomy|suggest|mcp|proposal|find):([a-z0-9-]{1,20}):([1-9]\d{0,15})$/u;

export const commandData = (kind: ButtonCommand, action: string, messageNumber: number): string =>
  `${kind}:${action}:${messageNumber}`;

/** 解析指令按鈕的 callback_data；不是指令按鈕時回 null。 */
export function parseCommandPress(data: string): CommandPress | null {
  const m = DATA.exec(data);
  if (!m) return null;
  const messageNumber = Number(m[3]);
  return Number.isSafeInteger(messageNumber) ? { kind: m[1] as ButtonCommand, action: m[2], messageNumber } : null;
}

/** 指令的參數（去掉指令本身），英文轉小寫（參數大小寫不拘，使用者 2026-12-03 決定）。 */
export function commandArgs(text: string): string[] {
  return text.trim().split(/\s+/u).slice(1).map((a) => a.toLowerCase());
}

/** 參數是不是某個寫法（英文為主、中文別名）。 */
export const argIs = (text: string, ...words: string[]): boolean => words.includes(commandArgs(text)[0] ?? "");

/** 「/export confirm-delete」（別名「確認刪除」）：確認被大量刪除保護擋下的刪除。 */
export const isConfirmDelete = (text: string): boolean => argIs(text, "confirm-delete", "確認刪除");
/** 「/backfill confirm」（別名「確認」）：不經按鈕直接開始補讀。 */
export const isConfirmBackfill = (text: string): boolean => argIs(text, "confirm", "確認");

/** /export 回覆裡刪除保護的提示（有這句才附「確認刪除」按鈕）。 */
export const EXPORT_CONFIRM_HINT = "按下面的「確認刪除」";
export const BACKFILL_CONFIRM_TEXT = [
  "補讀會把收件匣所有「待整理」的頁面重新讀一次（網址影片轉逐字稿），重新判斷分類、建議、摘要與標籤。",
  "頁面多時會花不少模型費用，確定要開始就按下面的「確認補讀」。",
].join("\n");

/** 「確認刪除」與「確認補讀」按鈕。 */
export const exportConfirmButton = (messageNumber: number): CommandButton =>
  ({ text: "確認刪除", data: commandData("export", "confirm-delete", messageNumber) });
export const backfillConfirmButton = (messageNumber: number): CommandButton =>
  ({ text: "確認補讀", data: commandData("backfill", "confirm", messageNumber) });
/**
 * /audit 一批稽核建議的按鈕（#14、#30；2026-12-04 改成每批各自的按鈕）。最後一段是那一批的編號（不是訊息編號）。
 * 「全部套用」按下後變成「正在套用…」（再按沒有作用），套用狀態顯示在按鈕上。
 * #30 之前送出的按鈕（apply-all、cancel、next，最後一段是訊息編號）回覆請重新傳 /audit。
 */
export const AUDIT_LEGACY_ACTIONS: readonly string[] = ["apply-all", "cancel", "next"];
export const auditApplyButtons = (batch: number): CommandButton[] => [
  { text: "全部套用", data: commandData("audit", "b-apply", batch) },
  { text: "不套用", data: commandData("audit", "b-cancel", batch), sameRow: true },
];
export const auditBusyButton = (batch: number): CommandButton =>
  ({ text: "正在套用…", data: commandData("audit", "b-busy", batch) });
/** 自動稽核通知的「全部復原」（ADR 0007 補充）：最後一段是那次自動稽核的編號（audit_runs.id）。 */
export const autoAuditUndoButton = (run: number): CommandButton =>
  ({ text: "全部復原", data: commandData("audit", "auto-undo", run) });
/** 分類樹改名、合併、刪除完成通知的「全部復原」（#133 第 2c 步）：最後一段是那次修改的編號（taxonomy_jobs.id）。 */
export const taxonomyUndoButton = (job: number): CommandButton =>
  ({ text: "全部復原", data: commandData("taxonomy", "undo", job) });
/** /audit 的「下一批」（#30）：另發一則新訊息顯示下一批（2026-12-04 使用者同意）。 */
export const auditNextButton = (batch: number): CommandButton =>
  ({ text: "下一批", data: commandData("audit", "b-next", batch) });

/**
 * 自動建議新增分類或標籤的通知按鈕（#133 第 5 步 Q42）：最後一段是建議的編號（taxonomy_suggestions.id）。
 * 第一列永遠是「建議新增、建議合併、取消」，建議按的那個前面加「👉」；用量到上限時「建議新增（已滿）」只說明原因；
 * 沒有合併候選時「建議合併（沒有候選）」只說明原因。第二列是打開管理畫面的「分類」分頁（不知道網址時不放）。
 * 合併確認畫面（confirm）是「確認合併」「返回」。
 */
export function suggestButtons(id: number, view: "main" | "confirm",
  { focus, full, merge, appUrl }: { focus: "add" | "merge"; full: boolean; merge: boolean; appUrl: string | null }): CommandButton[] {
  if (view === "confirm") {
    return [{ text: "確認合併", data: commandData("suggest", "merge-ok", id) },
      { text: "返回", data: commandData("suggest", "back", id), sameRow: true }];
  }
  const mark = (on: boolean, text: string): string => (on ? `👉 ${text}` : text);
  const buttons: CommandButton[] = [
    { text: full ? "建議新增（已滿）" : mark(focus === "add", "建議新增"), data: commandData("suggest", "add", id) },
    { text: merge ? mark(focus === "merge", "建議合併") : "建議合併（沒有候選）", data: commandData("suggest", "merge", id), sameRow: true },
    { text: "取消", data: commandData("suggest", "cancel", id), sameRow: true },
  ];
  if (appUrl) buttons.push({ text: "打開分類分頁", data: "", url: appUrl });
  return buttons;
}
