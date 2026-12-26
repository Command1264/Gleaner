// 額度用完時的分享暫存（2026-12-01 使用者決定，架構第 3 節「額度用完時的回覆」）。
// Durable Object 的免費額度用完時，webhook 回 500 會讓 Telegram 一直重送同一則、後面的訊息全部卡住（2026-12-01 正式環境實測）。
// 所以分享先加密存到 R2（現有的 gleaner-vault bucket，放在 Obsidian 同步範圍以外的資料夾），回 200 讓佇列繼續；
// 額度恢復後由排程（每 15 分鐘，加上額度重設後的 DRAIN_CRON）請 VaultDO 補存，交給 InboxDO.ingest（用原本的 update_id，重複的會被認出來，不會寫兩次）。
import type { ParsedShare } from "./core/message.ts";
import { log } from "./log.ts";
import { INGEST_COMMITTED, isQuotaError } from "./quota-fallback.ts";
import type { VaultCipher } from "./vault-crypt.ts";
import { released } from "./rpc.ts";

/** R2 上的暫存資料夾；Remotely Save 的遠端資料夾是 GLEANER_VAULT_BASE（例如 Gleaner/），不會同步這裡（vaultConfig 也禁止設成這個名字）。 */
export const OVERFLOW_PREFIX = "_gleaner-overflow/";
/** 補存一直失敗（不是額度問題）或讀不出來的暫存移到這裡，保留給人工檢查，不擋後面的暫存。 */
export const FAILED_PREFIX = "_gleaner-overflow-failed/";
/**
 * 每次排程最多處理幾筆：每筆最多 R2 讀取、寫入（記失敗次數或移走）、刪除各一次加一次 InboxDO 呼叫，
 * 100 筆約 402 次，在 Workers Free 每次執行 1,000 次內部服務呼叫以內（對外請求另外算，這裡沒有）。
 * 在 VaultDO 執行：每筆約 3 ms CPU（2026-12-23 正式環境），排程的 Worker 只有 10 ms，Durable Object 有 30 秒。
 */
export const DRAIN_PER_RUN = 100;
/** 一次排程最多連續請 VaultDO 補幾批：做完一批還有就立刻接下一批，不等下一次排程。 */
export const DRAIN_LOOPS = 5;
/**
 * 額度重設（UTC 00:00）後只做補存的排程。00:00 那次排程常常還碰到用完的額度（2026-12-23 正式環境 00:00:52 仍然失敗），
 * 下一次例行排程是 00:15；這兩次讓使用者不必多等。要和 wrangler.jsonc 的 triggers.crons 一致（測試會核對）。
 */
export const DRAIN_CRON = "5,10 0 * * *";
/** /status 列出最近幾天沒有存入的暫存。 */
const FAILED_SHOWN_MS = 7 * 86400_000;
/** 同一筆補存失敗（不是額度問題）這麼多次就移到失敗資料夾。 */
export const MAX_REPLAY_ATTEMPTS = 5;

export interface OverflowEntry {
  updateId: number;
  share: ParsedShare;
  receivedAt: string;
}

/** 依 update_id 排序的 key（補存時照原本的順序）。 */
export function overflowKey(updateId: number): string {
  return `${OVERFLOW_PREFIX}${String(updateId).padStart(16, "0")}`;
}

/** 加密後存進 R2；R2 回應後內容已持久保存，回傳加密後的內容。失敗就丟錯（webhook 改回 500，讓 Telegram 重送）。 */
export async function stashShare(bucket: R2Bucket, cipher: VaultCipher, entry: OverflowEntry): Promise<Uint8Array> {
  const data = await cipher.data(new TextEncoder().encode(JSON.stringify(entry)));
  await bucket.put(overflowKey(entry.updateId), data);
  return data;
}

/** 記下「已收到並暫存」那則回覆的編號（用同一份加密內容重存一次，不重新加密）：補存後把同一則回覆改成這則分享的結果。 */
export async function rememberNotice(bucket: R2Bucket, updateId: number, data: Uint8Array, notice: number): Promise<void> {
  await bucket.put(overflowKey(updateId), data, { customMetadata: { notice: String(notice) } });
}

/** 還在暫存的，與最近 7 天補存失敗、沒有存入的分享各幾則（/status）。最多各數 1,000 則。 */
export async function overflowCounts(bucket: R2Bucket, nowMs: number): Promise<{ waiting: number; failed: number }> {
  const [waiting, failed] = await Promise.all([bucket.list({ prefix: OVERFLOW_PREFIX }), bucket.list({ prefix: FAILED_PREFIX })]);
  return { waiting: waiting.objects.length, failed: failed.objects.filter((o) => nowMs - o.uploaded.getTime() < FAILED_SHOWN_MS).length };
}

/** 補存用到的 InboxDO 方法。 */
export interface OverflowInbox {
  ingest(updateId: number, share: ParsedShare | null, receivedAt: string, notice?: number | null): Promise<unknown>;
}

/** 補存用到的 Telegram 方法。 */
export interface OverflowTelegram {
  notify(chat: number, text: string): Promise<unknown>;
  edit(chat: number, text: string, messageId: number): Promise<unknown>;
}

export interface DrainResult { replayed: number; stopped: "quota" | null; /** 這一批全部處理完、後面還有。 */ more: boolean }

/**
 * 把暫存的分享依順序交給 InboxDO。成功才刪掉暫存；額度還沒恢復（或存入後才出錯）就停下來，下次排程再試
 * （再交一次是安全的：同一個 update_id 只會記一次，並會補排工作）。其他錯誤記下次數、繼續下一筆；失敗太多次或讀不出來的移到 FAILED_PREFIX，不擋後面的暫存。
 * more：後面還有、而且這一批沒有失敗的，呼叫的人立刻再叫一次；有失敗的就等下次排程，不馬上重試。
 */
export async function drainOverflow({ bucket, cipher, inbox, telegram = null, limit = DRAIN_PER_RUN }: {
  bucket: R2Bucket; cipher: VaultCipher; inbox: OverflowInbox; telegram?: OverflowTelegram | null; limit?: number;
}): Promise<DrainResult> {
  const listed = await bucket.list({ prefix: OVERFLOW_PREFIX, limit });
  const keys = listed.objects.map((o) => o.key).sort();
  let replayed = 0;
  let retained = false;
  let chat: number | null = null;
  for (const [index, key] of keys.entries()) {
    const object = await bucket.get(key);
    if (!object) continue;
    const bytes = new Uint8Array(await object.arrayBuffer());
    let entry: OverflowEntry;
    try {
      entry = JSON.parse(new TextDecoder().decode(await cipher.decryptData(bytes))) as OverflowEntry;
      if (!Number.isSafeInteger(entry?.updateId) || typeof entry.share !== "object" || entry.share === null) throw new Error("schema");
    } catch {
      // 讀不出來不會自己好：移到失敗資料夾（保留給人工檢查），不擋後面的暫存。
      await moveToFailed(bucket, key, bytes, object.customMetadata);
      log("ERROR", "overflow_unreadable");
      continue;
    }
    const notice = Number(object.customMetadata?.notice ?? 0) || null;
    try {
      released(await inbox.ingest(entry.updateId, entry.share, entry.receivedAt, notice));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (isQuotaError(error) || message.startsWith(INGEST_COMMITTED)) {
        log("WARN", "overflow_waiting", { count: keys.length - index });
        return { replayed, stopped: "quota", more: false };
      }
      // 其他錯誤（程式問題或暫時性錯誤）：記下次數，下次再試；太多次就移走，不擋後面的暫存。
      const attempts = Number(object.customMetadata?.attempts ?? 0) + 1;
      const customMetadata = { ...object.customMetadata, attempts: String(attempts) };
      if (attempts >= MAX_REPLAY_ATTEMPTS) {
        await moveToFailed(bucket, key, bytes, customMetadata);
        // 那則回覆還寫著「不用重傳」：改成沒有存入，請使用者再傳。
        const text = `這則分享沒有存入：額度恢復後試了 ${attempts} 次都失敗。請再傳一次。`;
        await tell(() => (notice ? telegram?.edit(entry.share.chatId, text, notice) : telegram?.notify(entry.share.chatId, text)));
      } else {
        await bucket.put(key, bytes, { customMetadata });
        retained = true;
      }
      log("ERROR", "overflow_replay_failed", { attempt: attempts });
      continue;
    }
    await bucket.delete(key);
    replayed++;
    chat = entry.share.chatId;
  }
  if (replayed) log("INFO", "overflow_replayed", { count: replayed });
  // 修改訊息不會跳通知，所以另外發一則；還沒寫進 Notion，不能說「已存入」（架構第 1 節 #4）。
  if (chat !== null) {
    const to = chat;
    await tell(() => telegram?.notify(to, `Cloudflare 免費額度恢復了，暫存的 ${replayed} 則分享開始存入 Notion。每一則的結果會更新在各自的回覆上。`));
  }
  return { replayed, stopped: null, more: listed.truncated && !retained };
}

/** 通知失敗只記 log：分享已經交給 InboxDO 或留在失敗資料夾，不能因此重做。 */
async function tell(send: () => Promise<unknown> | undefined): Promise<void> {
  try {
    await send();
  } catch {
    log("WARN", "overflow_notice_failed");
  }
}

/** 移到失敗資料夾（同樣加密），之後人工檢查；不刪資料。 */
async function moveToFailed(bucket: R2Bucket, key: string, bytes: Uint8Array, metadata: Record<string, string> = {}): Promise<void> {
  await bucket.put(`${FAILED_PREFIX}${key.slice(OVERFLOW_PREFIX.length)}`, bytes, { customMetadata: metadata });
  await bucket.delete(key);
  log("ERROR", "overflow_moved_to_failed");
}
