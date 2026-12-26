// InboxDO 的 meta 表與各模組共用的 SQL、常數（issue #53）。
import { backoff } from "../http.ts";
import type { InboxHost } from "./host.ts";

// 事件與回覆最多嘗試這麼多次，之後轉人工檢查（review）或 blocked。
export const MAX_ATTEMPTS = 12;
// 設定缺漏時多久再檢查一次，避免 alarm 立刻重來而空轉。
export const MISCONFIGURED_RETRY_SECONDS = 3600;
// 會併入批次、共用一則回覆的訊息種類。
export const BATCH_KINDS = "('links', 'no_url', 'media')";
// 需要人工檢查的 Bot 回覆：被拒絕（blocked），或結果不明（review）而且已經自動補發過。
// 還沒補發的 review 等整批完成後自動補發（Replies.recoverReplies），先不算、不發警告。
export const REPLIES_NEEDING_CHECK_SQL =
  "SELECT count(*) AS n FROM replies WHERE state = 'blocked' OR (state = 'review' AND recovered = 1)";

/** 重試的等待秒數：http.ts 的指數退避，另加 0 到 1 秒的隨機值，避免同時重試。 */
export const retryDelay = (attempts: number): number => backoff(attempts, { jitter: true });

/** 記 log 用的錯誤狀態碼（ApiError 或 RPC 錯誤的 status）；沒有時為 0。 */
export function statusOf(error: unknown): unknown {
  return (error !== null && typeof error === "object" && "status" in error ? error.status : undefined) ?? 0;
}

export const READY_SQL = `
  SELECT e.id, e.seq, e.state, e.attempts, e.source_key, e.original_url,
         e.attachment_kind, e.file_id, e.attachment_name, e.attachment_mime, e.attachment_size, e.attachment_state,
         e.upload_id, e.uploaded_at, e.media_elsewhere, m.attachment AS attachment_note,
         m.raw_text, m.received_at, m.shared_at, s.canonical, s.notion_page_id, s.prior_page_removed, s.media,
         EXISTS (SELECT 1 FROM albums a WHERE a.source_key = s.key) AS album
  FROM events e JOIN messages m ON m.id = e.message_id JOIN sources s ON s.key = e.source_key
  WHERE e.state IN ('pending', 'uncertain') AND e.next_at <= ?
    AND NOT EXISTS (SELECT 1 FROM events prev
                    WHERE prev.source_key = e.source_key AND prev.seq < e.seq AND prev.state != 'done')
  ORDER BY e.next_at, e.seq LIMIT 1`;

// 排下一次 alarm 只看「輪得到」的事件：同來源前一個事件未完成時，後一個不算，否則會讓 alarm 空轉。
export const NEXT_EVENT_SQL = `
  SELECT min(e.next_at) AS at FROM events e
  WHERE e.state IN ('pending', 'uncertain')
    AND NOT EXISTS (SELECT 1 FROM events prev
                    WHERE prev.source_key = e.source_key AND prev.seq < e.seq AND prev.state != 'done')`;

/**
 * 依批次查已寫入的事件（events 的別名是 e）用這個條件。「+」讓 SQLite 不走 events_ready 索引：幾乎所有事件都是 done，
 * 走那個索引會把全部事件讀一遍；要從批次的訊息找到事件，每批只讀幾列。
 */
export const EVENT_DONE = "+e.state = 'done'";

export const BATCH_EVENTS_SQL = `
  SELECT e.state, e.reason, e.original_url, e.attachment_kind, e.attachment_state,
         EXISTS (SELECT 1 FROM events prev WHERE prev.source_key = e.source_key AND prev.seq < e.seq
                 AND prev.state IN ('blocked', 'review')) AS dependency_blocked
  FROM events e JOIN messages m ON m.id = e.message_id WHERE m.batch_id = ? ORDER BY e.seq`;

// 同一聊天裡還能併入的批次：回覆沒有轉 review／blocked，上一則在窗口內，整批也還沒超過時間上限。
// 正在送出（sending）的也可以併入：alarm 等 Telegram 回應時收件會插進來，送出後會依新的計數再編輯。
// 依 replies(chat_id, last_at) 索引找最近的一批（#38）。last_at >= ? 已隱含 > 0（舊資料的 0 不會併入），
// 不另外寫 > 0：SQLite 會拿那個條件當索引範圍，變成掃過這個聊天室所有的回覆。
export const OPEN_BATCH_SQL = `
  SELECT r.message_id, (SELECT count(*) FROM messages b WHERE b.batch_id = r.message_id) AS size
  FROM replies r JOIN messages m ON m.id = r.message_id
  WHERE r.chat_id = ? AND m.kind IN ${BATCH_KINDS} AND r.state IN ('pending', 'sending', 'sent', 'done')
    AND r.last_at >= ? AND r.started_at >= ?
  ORDER BY r.started_at DESC LIMIT 1`;

/** count(*) 之類只有一個數字的查詢結果。 */
export type CountRow = { n: number };
/** min(...) 之類可能沒有值的時間查詢結果。 */
export type AtRow = { at: number | null };

/** meta 表：鍵值設定與狀態（暫停時間、通知紀錄、補讀進度等）。 */
export class MetaStore {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 數字型的 meta；沒有時為 0。 */
  meta(key: string): number {
    const row = this.host.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? Number(row.value) : 0;
  }

  /** 文字型的 meta（例如 Notion 的分頁 cursor）；沒有時為空字串。 */
  metaText(key: string): string {
    return this.host.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? "";
  }

  setMeta(key: string, value: string | number): void {
    this.host.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key, String(value),
    );
  }

  /** notion_pause、telegram_pause：暫停到這個時間（秒）；沒有暫停時為 0。 */
  pausedUntil(key: string): number {
    return this.meta(key);
  }
}
