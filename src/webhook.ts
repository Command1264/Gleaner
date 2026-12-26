// Telegram webhook 接收（階段 (a) 步驟 3）。
// 只有在 InboxDO 交易完成後才回 200；任何儲存失敗都回 5xx，讓 Telegram 重送（架構第 1 節 #1）。
// 例外：Durable Object 的免費額度用完時（quota-fallback.ts）：指令直接回覆後回 200（不保留）；分享加密暫存到 R2、回覆
// 「已收到並暫存」後回 200（overflow.ts），暫存不了才回 500；不是擁有者的訊息本來就不保存內容，回 200。
// 回 500 會讓 Telegram 一直重送同一則、後面的訊息全部卡住（2026-12-01 實測），所以額度用完時盡量不回 500。
import { ownerCallback, parseUpdate } from "./core/message.ts";
import type { TelegramUpdate } from "./core/message.ts";
import { ownerId, runtimeEnv, webhookSecret } from "./config.ts";
import type { AcceptanceVars } from "./config.ts";
import { log } from "./log.ts";
import { FALLBACK_WINDOW_SECONDS, INGEST_COMMITTED, fallbackPlan, isQuotaError } from "./quota-fallback.ts";
import { Telegram } from "./telegram.ts";
import { timeZoneFromEnv } from "./core/time.ts";
import type { ParsedShare } from "./core/message.ts";
import { rememberNotice, stashShare } from "./overflow.ts";
import { vaultCipher } from "./vault-crypt.ts";
import { workerVaultKey } from "./vault-do.ts";
import { released } from "./rpc.ts";

export const WEBHOOK_PATH = "/telegram/webhook";
export const MAX_BODY_BYTES = 1024 * 1024; // Telegram 的單一 update 遠小於此；超過一律拒收。
const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";
const encoder = new TextEncoder();

const reply = (status: number, body: Record<string, unknown> = { ok: status === 200 }): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

// 先各自取 SHA-256 再比較，長度不同也不會從比較時間洩漏。部署通知（/deployed）也用。
export async function secretMatches(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, expected].map((s) => crypto.subtle.digest("SHA-256", encoder.encode(s))));
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit)) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

/** 額度用完時的回覆用到的外部依賴；測試注入假的。 */
export interface FallbackDeps {
  telegram?: { send(chat: number, text: string, replyTo: number): Promise<number>; answer?(callbackId: string, text: string): Promise<void> };
  /** 這個 Worker 實例已經通知過的 update_id（同一個實例內不重複通知）。 */
  notified?: Set<number>;
}
const NOTIFIED = new Set<number>();

export async function handleWebhook(request: Request, env: Env & AcceptanceVars, now: () => number = () => Date.now(),
  deps: FallbackDeps = {}): Promise<Response> {
  if (request.method !== "POST") return reply(405, { ok: false, error: "method_not_allowed" });
  try {
    env = runtimeEnv(env);
  } catch {
    log("ERROR", "webhook_misconfigured");
    return reply(503, { ok: false, error: "misconfigured" });
  }

  const expected = await webhookSecret(env);
  const owner = ownerId(env);
  if (!expected || owner === null) {
    log("ERROR", "webhook_misconfigured");
    return reply(503, { ok: false, error: "misconfigured" });
  }
  if (!(await secretMatches(request.headers.get(SECRET_HEADER) ?? "", expected))) {
    log("WARN", "webhook_bad_secret");
    return reply(401, { ok: false, error: "unauthorized" });
  }

  const body = await readLimited(request, MAX_BODY_BYTES);
  if (body === null) {
    log("WARN", "webhook_too_large");
    return reply(413, { ok: false, error: "too_large" });
  }

  let update: TelegramUpdate;
  let parsed: Awaited<ReturnType<typeof parseUpdate>>;
  const nowSeconds = now() / 1000;
  try {
    update = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
    // 按鈕（自動整理的「復原」，ADR 0005）：只處理擁有者的；結果用按鈕提示回應。處理失敗也回 200，
    // 讓 Telegram 不再重送（使用者再按一次即可，復原的每一步都可以重做）。
    if (update?.callback_query) {
      const callback = ownerCallback(update, owner);
      if (callback) {
        try {
          released(await env.INBOX.get(env.INBOX.idFromName("inbox")).pressButton(callback.id, callback.data));
        } catch {
          log("ERROR", "webhook_button_failed");
          // InboxDO 沒有回應按鈕就出錯（例如額度用完）：自己回應，否則按鈕一直轉圈（#93）。
          const telegram = deps.telegram ?? (env.TELEGRAM_BOT_TOKEN ? new Telegram(env.TELEGRAM_BOT_TOKEN) : null);
          try {
            await telegram?.answer?.(callback.id, "現在無法處理，請稍後再按一次。");
          } catch {
            log("WARN", "webhook_button_answer_failed");
          }
        }
      }
      return reply(200);
    }
    parsed = await parseUpdate(update, owner, nowSeconds);
  } catch {
    log("WARN", "webhook_bad_update");
    return reply(400, { ok: false, error: "bad_update" });
  }

  try {
    const inbox = env.INBOX.get(env.INBOX.idFromName("inbox"));
    const result = released(await inbox.ingest(parsed.updateId, parsed.share, new Date(nowSeconds * 1000).toISOString()));
    log("INFO", `webhook_${result.status}`, { events: result.events });
    return reply(200);
  } catch (error) {
    const quota = isQuotaError(error);
    // 已經存進資料庫之後才出錯：照舊回 500 讓 Telegram 重送（恢復後補排工作），不叫使用者重傳。
    const committed = error instanceof Error && error.message.startsWith(INGEST_COMMITTED);
    log("ERROR", "webhook_store_failed", { state: committed ? "committed" : quota ? "quota" : "error" });
    // 陌生人、群組等訊息本來就只記 update_id、不保存內容：額度用完時直接回 200，不擋 Telegram 的佇列。
    if (quota && !committed && !parsed.share) return reply(200);
    if (quota && !committed && parsed.share) {
      const message = update.message ?? update.edited_message;
      const plan = fallbackPlan(parsed.share.kind, { now: nowSeconds, timeZone: timeZoneFromEnv(env) });
      if (plan && message) {
        // 分享先暫存到 R2 再回 200：回 500 會讓 Telegram 一直重送這一則、後面的訊息全部卡住（overflow.ts）。
        const data = plan.retry ? await stash(env, parsed.updateId, parsed.share, new Date(nowSeconds * 1000).toISOString()) : null;
        if (data) {
          const stashed = { text: plan.text.replace("已收到，但", "已收到並暫存，但"), retry: false };
          const notice = await notifyQuota(env, parsed.updateId, parsed.share.chatId, message, stashed, nowSeconds, deps);
          // 記不下來也沒關係：分享已經暫存，補存後改用一則新的回覆通知。
          if (notice && env.VAULT_BUCKET) await rememberNotice(env.VAULT_BUCKET, parsed.updateId, data, notice).catch(() => log("WARN", "overflow_notice_not_saved"));
          return reply(200);
        }
        await notifyQuota(env, parsed.updateId, parsed.share.chatId, message, plan, nowSeconds, deps);
        if (!plan.retry) return reply(200);
      }
    }
    return reply(500, { ok: false, error: "store_failed" });
  }
}

/** 把分享加密暫存到 R2，回傳加密後的內容；沒有 R2 或 vault 金鑰、或寫入失敗時回 null（改回 500，讓 Telegram 重送）。 */
async function stash(env: Env, updateId: number, share: ParsedShare, receivedAt: string): Promise<Uint8Array | null> {
  if (!env.VAULT_BUCKET) return null;
  const cipher = vaultCipher(await workerVaultKey(env));
  if (!cipher) return null;
  try {
    const data = await stashShare(env.VAULT_BUCKET, cipher, { updateId, share, receivedAt });
    log("INFO", "overflow_stashed");
    return data;
  } catch {
    log("WARN", "overflow_stash_failed");
    return null;
  }
}

/**
 * 額度用完時回覆。指令與暫存好的分享回 200、不會重送，所以一律回覆（否則會無聲消失）。暫存不了的分享回 500、Telegram 會重送，
 * 所以只在訊息送出後 FALLBACK_WINDOW_SECONDS 內通知（之後的重送都超過時限，不需要任何儲存），並記下這個 Worker 實例
 * 已經通知過的 update_id。送出失敗只記 log，不影響回給 Telegram 的狀態碼。
 * 回傳送出的回覆編號；沒有送出時為 null。
 */
async function notifyQuota(env: Env, updateId: number, chat: number, message: { message_id?: number; date?: number;
  edit_date?: number }, plan: { text: string; retry: boolean }, nowSeconds: number, deps: FallbackDeps): Promise<number | null> {
  const replyTo = message.message_id ?? 0;
  const telegram = deps.telegram ?? (env.TELEGRAM_BOT_TOKEN ? new Telegram(env.TELEGRAM_BOT_TOKEN) : null);
  if (!replyTo || !telegram) return null;
  const notified = deps.notified ?? NOTIFIED;
  if (plan.retry) {
    const sentAt = message.edit_date ?? message.date ?? 0;
    if (nowSeconds - sentAt > FALLBACK_WINDOW_SECONDS || notified.has(updateId)) return null;
  }
  try {
    const sent = await telegram.send(chat, plan.text, replyTo);
    if (plan.retry) notified.add(updateId);
    log("INFO", "webhook_quota_notice_sent");
    return sent;
  } catch (error) {
    log("WARN", "webhook_quota_notice_failed", { status: typeof (error as { status?: unknown })?.status === "number"
      ? (error as { status: number }).status : 0 });
    return null;
  }
}
