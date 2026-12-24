// Telegram Bot client：只發送與編輯回覆。移植自 prototype/node-inbox/src/api.mjs 的 Telegram 類別。
// 刻意不提供 getUpdates、setWebhook、deleteWebhook：正式 Bot 的更新來源不能被這個程式動到（AGENTS.md）。
// 部署按鈕裝的 Worker 的自動設定 webhook 在 home.ts，只在 GLEANER_AUTO_WEBHOOK=1 時執行，正式部署一律關閉。
import { ApiError, readCapped, request, withDeadline } from "./http.ts";
import { readableLinks } from "./core/urls.ts";

export const HELP_TEXT = [
  "把網址與備註轉傳或分享給我，我會存進 Notion 收件匣。",
  "・一則訊息可以有多個網址；10 秒內連續傳的訊息會合併成一則回覆，並顯示進度。",
  "・截圖、影片、檔案與 GIF 也會存進收件匣（5 MiB 以內）；相簿放同一頁。語音、音樂與貼圖目前不保存。",
  "・另加一行「title: 你的名稱」（或「標題：你的名稱」）可以指定新頁面的名稱。",
  "・相同網址只會有一頁，每次分享的原文與時間都會保留。",
  "・編輯已傳出的訊息不會更新收件匣；要修正就重新傳一次。",
  "",
  "指令（從選單點就能用，其他動作用回覆下方的按鈕；參數大小寫不拘，括號裡是中文別名）：",
  "/status　查看收件匣、Bot 回覆與 Notion 的狀態",
  "/usage　查看 Cloudflare 免費額度的用量（80% 提醒、95% 自動暫停非必要工作）；第一頁是摘要，下方按鈕看 Cloudflare 與 Claude 的明細、歷史與最近 3 個月。"
    + "打字：「/usage history」（歷史）看過去的用量，「/usage 2026-11」看某個月的明細",
  "/pause　手動暫停：只收件與回覆，其他背景工作先停，到下次每日額度重置時自動恢復；要在額度用完之前用",
  "/resume　提早解除手動暫停；用量到 95% 的自動暫停不受影響",
  "/block　查看與管理「讀不到的網站」（連續 3 次擋掉讀取的網站會列入）：清單下方的按鈕可以移除；"
    + "「/block 網域」手動加入，「/block remove 網域」（移除）手動移除；"
    + "白名單上的網站不會被列入：「/block allow 網域」（允許）加入，「/block unallow 網域」（取消允許）移出",
  "/export　立即把卡片匯出到 Obsidian（平常每 15 分鐘自動匯出）；刪除保護擋下時，按「確認刪除」或傳「/export confirm-delete」（確認刪除）",
  "/audit　標籤與分類稽核：用卡片向量找出可能標錯的卡片，請 Claude 判斷後列出建議修改；"
    + "按「全部套用」才改 Notion，只套用其中幾筆傳「/audit apply 1 3」（套用），不套用就按「不套用」；還有沒檢查的卡片時按「下一批」",
  "/find　用一句話找回卡片：例如「/find 怎麼用很少的顯卡記憶體訓練大模型」，依內容相似度列出最像的卡片與 Notion 連結",
  "/retry　把需要人工檢查的網址與分類失敗的網址重新排入佇列，並重送沒有確認送達的 Bot 回覆",
  "/backfill　補讀：把收件匣所有「待整理」的頁面重新讀一次（網址影片轉逐字稿），重新判斷分類、建議、摘要與標籤；"
    + "會花模型費用，按「確認補讀」才開始（打字：「/backfill confirm」（確認））",
  "/help　顯示這份說明",
].join("\n");
export const EDITED_TEXT = "編輯已傳出的訊息不會更新 Notion 收件匣。如果改了網址或備註，請重新傳一次。";
// BotFather／setMyCommands 用的指令清單（打「/」時顯示的提示）。與 HELP_TEXT 一起維護。
export const BOT_COMMANDS: Array<[command: string, description: string]> = [
  ["status", "查看收件匣與 Notion 的狀態"],
  ["usage", "查看免費額度與 Claude 的用量"],
  ["pause", "手動暫停背景工作，只收件與回覆"],
  ["resume", "解除手動暫停"],
  ["block", "查看與管理讀不到的網站"],
  ["export", "立即把卡片匯出到 Obsidian"],
  ["audit", "檢查卡片的標籤與分類，列出建議修改"],
  ["find", "用一句話找回相關的卡片"],
  ["retry", "重新寫入需要人工檢查的網址"],
  ["backfill", "重新讀一次所有待整理的頁面（會先確認）"],
  ["help", "使用說明與指令列表"],
];
export const NO_URL_TEXT = "沒有找到有效的 http/https 網址，這則訊息沒有寫進 Notion；請重新分享含網址的訊息。";

const METHODS = new Set(["sendMessage", "editMessageText", "getFile", "answerCallbackQuery"]);
// 只有發訊息要遵守同一聊天每秒約 1 則的限制；getFile 不用等。
const PACED = new Set(["sendMessage", "editMessageText"]);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/**
 * 回覆下方的按鈕（inline keyboard）：預設每個按鈕一列；sameRow 的按鈕接在前一個按鈕的同一列。
 * callback_data 最多 64 bytes。
 */
/** 一個按鈕；url 有值時是打開 Mini App 的按鈕（web_app，只能在和 Bot 的私人對話裡用），不送 callback_data。 */
export interface ReplyButton { text: string; data: string; sameRow?: boolean; url?: string }
export const CALLBACK_DATA_MAX_BYTES = 64;
function markup(buttons: ReplyButton[]): Record<string, unknown> {
  const rows: Array<Array<{ text: string; callback_data?: string; web_app?: { url: string } }>> = [];
  for (const b of buttons) {
    const button = b.url ? { text: b.text, web_app: { url: b.url } } : { text: b.text, callback_data: b.data };
    if (b.sameRow && rows.length) rows[rows.length - 1].push(button);
    else rows.push([button]);
  }
  return { reply_markup: { inline_keyboard: rows } };
}

/** 送出訊息的回應（只列要檢查的欄位）。 */
interface SentMessage { message_id?: unknown; chat?: { id?: unknown } }

export class Telegram {
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare token: string;
  declare fetcher: typeof fetch;
  declare wait: (ms: number) => Promise<void>;

  constructor(token: string, { fetcher = (...args: Parameters<typeof fetch>) => fetch(...args), wait = sleep }:
    { fetcher?: typeof fetch; wait?: (ms: number) => Promise<void> } = {}) {
    Object.assign(this, { token, fetcher, wait });
  }

  async call(method: string, body: Record<string, unknown>): Promise<unknown> {
    if (!METHODS.has(method)) throw new Error("unsupported_telegram_method");
    // 同一聊天每秒最多約 1 則；先等再送，送出後就能立刻記下 message_id。
    if (PACED.has(method)) await this.wait(1100);
    const data = await request(`https://api.telegram.org/bot${this.token}/${method}`,
      { method: "POST", body, telegramEdit: method === "editMessageText" }, this.fetcher);
    return data.result;
  }

  /** 附件的下載路徑與大小（媒體保存）。Telegram 只讓 Bot 下載 20 MB 以內的檔案。 */
  async getFile(fileId: string): Promise<{ path: string; size: number | null }> {
    if (typeof fileId !== "string" || !fileId) throw new ApiError("invalid_file_id", 400);
    const result = await this.call("getFile", { file_id: fileId }) as { file_path?: unknown; file_size?: unknown } | null | undefined;
    if (typeof result?.file_path !== "string" || !result.file_path) throw new ApiError("invalid_response");
    return { path: result.file_path, size: typeof result.file_size === "number" && Number.isSafeInteger(result.file_size) ? result.file_size : null };
  }

  /**
   * 下載附件，超過 maxBytes 就停止（file_too_large）。下載網址含 token，錯誤一律不帶網址或原始訊息。
   */
  download(path: string, maxBytes: number): Promise<Uint8Array> {
    return withDeadline(60_000, (signal) => this.readFile(path, maxBytes, signal));
  }

  private async readFile(path: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
    let response: Response;
    try {
      response = await this.fetcher(`https://api.telegram.org/file/bot${this.token}/${path}`,
        { redirect: "manual", signal });
    } catch {
      throw new ApiError("network");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApiError("remote_error", response.status);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new ApiError("file_too_large", 413);
    }
    // 沒有內容的回應當網路錯誤（重試），不存成空檔案。
    if (!response.body) throw new ApiError("network");
    try {
      return await readCapped(response, maxBytes, { onTooLarge: () => new ApiError("file_too_large", 413) });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError("network");
    }
  }

  /**
   * 回覆原訊息；原訊息不在時 Telegram 會拒絕，不改發成一般訊息。回傳新訊息的 message_id。
   * buttons：回覆下方的按鈕（例如自動整理的「復原」）；沒有時不送。
   */
  async send(chat: number, text: string, replyTo: number, buttons: ReplyButton[] = []): Promise<number> {
    if (!positive(chat) || !positive(replyTo)) throw new ApiError("invalid_reply_target", 400);
    const result = await this.call("sendMessage", { chat_id: chat, ...readable(text), link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: replyTo, allow_sending_without_reply: false }, ...(buttons.length ? markup(buttons) : {}) });
    return checked(result, chat);
  }

  /**
   * 通知：不接在任何訊息下的新訊息，只發給擁有者。silent 時靜音送出（部署通知，#124）；buttons 是訊息下方的按鈕
   * （自動稽核的「全部復原」）。回傳 message_id。
   */
  async notify(chat: number, text: string, { silent = false, buttons = [] }: { silent?: boolean; buttons?: ReplyButton[] } = {}):
    Promise<number> {
    if (!positive(chat)) throw new ApiError("invalid_reply_target", 400);
    const result = await this.call("sendMessage", { chat_id: chat, ...readable(text), link_preview_options: { is_disabled: true },
      ...(silent ? { disable_notification: true } : {}), ...(buttons.length ? markup(buttons) : {}) });
    return checked(result, chat);
  }

  /** 回應使用者按下的按鈕（Telegram 要求回應，否則按鈕一直轉圈）；text 顯示在畫面上方的提示。 */
  async answer(callbackId: string, text: string): Promise<void> {
    if (typeof callbackId !== "string" || !callbackId) throw new ApiError("invalid_callback", 400);
    await this.call("answerCallbackQuery", { callback_query_id: callbackId, text: text.slice(0, 200) });
  }

  /** 編輯回覆。buttons 是編輯後要留著的按鈕；不給就拿掉原本的按鈕（Telegram 的 editMessageText 行為）。 */
  async edit(chat: number, text: string, messageId: number, buttons: ReplyButton[] = []): Promise<number> {
    if (!positive(chat) || !positive(messageId)) throw new ApiError("invalid_reply_target", 400);
    try {
      const result = await this.call("editMessageText", { chat_id: chat, message_id: messageId, ...readable(text),
        link_preview_options: { is_disabled: true }, ...(buttons.length ? markup(buttons) : {}) });
      return checked(result, chat, messageId);
    } catch (error) {
      if (error instanceof ApiError && error.code === "telegram_not_modified") return messageId;
      throw error;
    }
  }
}

/** 訊息裡的網址顯示成看得懂的字（中文網域、編碼過的中文），點下去仍是原本的網址（2026-12-21）。 */
function readable(raw: string): { text: string; entities?: ReturnType<typeof readableLinks>["entities"] } {
  const { text, entities } = readableLinks(raw);
  return entities.length ? { text, entities } : { text };
}

function checked(raw: unknown, chat: number, expected?: number): number {
  const result = raw as SentMessage | null | undefined;
  if (!positive(result?.message_id) || (expected !== undefined && result.message_id !== expected) ||
      (result.chat !== undefined && result.chat?.id !== chat)) throw new ApiError("invalid_response");
  return result.message_id;
}
