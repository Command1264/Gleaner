// 收件：在單一交易內記錄 update_id、訊息、事件與回覆，以及批次、/retry 與資料保留（架構第 1 節 #1、#2、#6；
// issue #53 從 InboxDO 拆出）。
import { FIND_USAGE_TEXT, findQuery } from "../core/find.ts";
import type { ParsedShare } from "../core/message.ts";
import { log } from "../log.ts";
import { EDITED_TEXT, HELP_TEXT } from "../telegram.ts";
import type { InboxHost } from "./host.ts";
import { type CountRow, OPEN_BATCH_SQL } from "./store.ts";

// 收件後先等這麼久才發「正在寫入」；多數分享在這段時間內就寫完，直接回「已存入」，少一次編輯。
export const REPLY_GRACE_SECONDS = 15;
// 批次回覆：上一則傳完這麼久內又傳下一則，就併成同一批、共用一則回覆；一批另有時間與則數上限。
export const BATCH_WINDOW_SECONDS = 10;
export const BATCH_MAX_SECONDS = 120;
export const BATCH_MAX_MESSAGES = 50;
// updates 只用來擋 Telegram 重送；Telegram 最多保留未送達的更新 24 小時，留 30 天已足夠。一天最多清一次。
export const UPDATE_RETENTION_SECONDS = 30 * 86400;
// 資料保留（2026-11-30 使用者決定，issue #56）：已完成的回覆保留 30 天；逐字稿與畫面描述寫進 Notion 頁面後保留 30 天，
// 之後以 Notion 頁面上的收合區塊為準。與 updates 一起清，一天最多一次。
export const DATA_RETENTION_SECONDS = 30 * 86400;
const PRUNE_INTERVAL_SECONDS = 86400;
// 指令與編輯提醒：收到就立刻回覆，不等背景工作（分類、補讀）那一輪做完。
export const COMMAND_KINDS = new Set(["help", "edited", "retry", "status", "usage", "pause", "resume", "export", "backfill", "block", "audit", "find"]);
// 網址分享、媒體分享與沒有網址的訊息併入批次，一批只有一則回覆。
const BATCHED_KINDS = ["links", "no_url", "media"];

/** ingest 的結果（webhook 依此回應 Telegram）。 */
export interface IngestResult {
  status: "duplicate_update" | "ignored" | "duplicate_message" | "accepted";
  events: number;
  replied: boolean;
}

export class Intake {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /**
   * 在單一交易內記錄 update_id、訊息、事件與回覆；回傳後資料已持久化（架構第 1 節 #1、#2、#6）。
   * share 是 parseUpdate 的結果；null 代表只記 update_id、不保留內容。receivedAt 是 ISO 時間。
   * notice：額度用完時暫存的分享（overflow.ts），「已收到並暫存」那則回覆的編號；結果更新在那一則上。
   */
  record(updateId: number, share: ParsedShare | null, receivedAt: string, notice: number | null = null): IngestResult {
    const { host } = this;
    return host.storage.transactionSync((): IngestResult => {
      const seen = host.sql.exec("SELECT 1 FROM updates WHERE update_id = ?", updateId).toArray();
      if (seen.length) return { status: "duplicate_update", events: 0, replied: false };
      host.sql.exec("INSERT INTO updates (update_id, received_at) VALUES (?, ?)", updateId, receivedAt);
      if (!share) return { status: "ignored", events: 0, replied: false };

      const inserted = host.sql.exec(
        `INSERT OR IGNORE INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, attachment)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        share.id, share.chatId, share.text, share.kind, share.sharedAt, share.receivedAt, share.attachmentNote ?? null,
      );
      // 同一則訊息換了 update_id 重送：不重複產生事件或回覆。
      if (inserted.rowsWritten === 0) return { status: "duplicate_message", events: 0, replied: false };

      // 相簿：同一組的訊息都進第一則決定的來源（第一則有網址時就是那個網址的頁面）。
      let albumKey: string | null = null;
      if (share.mediaGroupId && share.events.length) {
        albumKey = host.sql.exec<{ source_key: string }>("SELECT source_key FROM albums WHERE media_group_id = ?",
          share.mediaGroupId).toArray()[0]?.source_key ?? null;
        if (!albumKey) {
          const first = share.events[0];
          host.sql.exec("INSERT OR IGNORE INTO sources (key, canonical, media) VALUES (?, ?, ?)",
            first.key, first.canonical, first.media ? 1 : 0);
          host.sql.exec("INSERT INTO albums (media_group_id, source_key) VALUES (?, ?)", share.mediaGroupId, first.key);
        }
      }
      for (const event of share.events) {
        const key = share.kind === "media" && albumKey ? albumKey : event.key;
        host.sql.exec("INSERT OR IGNORE INTO sources (key, canonical, media) VALUES (?, ?, ?)",
          key, event.canonical, event.media ? 1 : 0);
        const a = event.attachment;
        host.sql.exec(
          `INSERT INTO events (id, message_id, source_key, original_url, attachment_kind, file_id, file_unique_id,
             attachment_name, attachment_mime, attachment_size, attachment_state, media_elsewhere, attachment_seconds)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          event.id, share.id, key, event.originalUrl, a?.kind ?? null, a?.fileId ?? null, a?.uniqueId ?? null,
          a?.name ?? null, a?.mime ?? null, a?.size ?? null, a ? "pending" : null, event.mediaElsewhere ?? null,
          a?.seconds ?? null,
        );
      }
      // 網址分享、媒體分享與沒有網址的訊息併入批次，一批只有一則回覆，文字等寫入結果出來才決定。
      // /help、/retry 與編輯提醒立刻回覆；/status 的文字在 alarm 裡實際檢查 Notion 之後才決定。
      if (BATCHED_KINDS.includes(share.kind)) {
        if (notice) this.ownBatch(share, notice);
        else this.joinBatch(share);
      } else {
        const texts: Record<string, string> = { help: HELP_TEXT, edited: EDITED_TEXT,
          retry: share.kind === "retry" ? this.retryAll() : "",
          pause: share.kind === "pause" ? host.governor.pause() : "",
          resume: share.kind === "resume" ? host.governor.resume() : "",
          backfill: share.kind === "backfill" ? host.backfill.backfillCommand(share.id, share.text) : "",
          block: share.kind === "block" ? host.domains.command(share.text, host.clock()) : "",
          // /find 沒有查詢文字時立刻說明用法；有的話在 prepareFind 轉向量、找卡片後才決定文字。
          find: share.kind === "find" && !findQuery(share.text) ? FIND_USAGE_TEXT : "" };
        const text = texts[share.kind];
        // last_at：進度回覆上次排入編輯的時間（第一次送出也算），用來限制編輯頻率。
        host.sql.exec("INSERT INTO replies (message_id, chat_id, text, last_at) VALUES (?, ?, ?, ?)",
          share.id, share.chatId, text ?? "", host.clock());
      }
      return { status: "accepted", events: share.events.length, replied: true };
    });
  }

  /**
   * /retry：把需要人工檢查的事件重新排入佇列，回傳回覆文字。在 ingest 的交易內呼叫。
   * 一律回到 pending：處理時會先用 Key 與事件標記查證已寫入的內容，查到就直接完成，不會重複寫入。
   * 原本那批的回覆會隨事件狀態自動編輯。
   */
  retryAll(): string {
    const { host } = this;
    // 先數再更新：rowsWritten 也會算進索引的寫入，不等於事件數。
    const reset = host.sql.exec<CountRow>("SELECT count(*) AS n FROM events WHERE state IN ('review', 'blocked')").one().n;
    host.sql.exec(`UPDATE events SET state = 'pending', attempts = 0, next_at = 0, reason = 'manual_retry'
      WHERE state IN ('review', 'blocked')`);
    // 收尾（done）但還有沒完成事件的批次回覆重新打開，重試完成後照常編輯（#47）。包含因同一個來源被擋而等待的事件。
    host.sql.exec(`UPDATE replies SET state = 'sent' WHERE state = 'done' AND message_id IN (
      SELECT m.batch_id FROM events e JOIN messages m ON m.id = e.message_id WHERE e.state != 'done')`);
    // 分類失敗（blocked）的來源也重新排入，例如修好 Notion 權限之後。
    const classify = host.sql.exec<CountRow>("SELECT count(*) AS n FROM sources WHERE classify_state = 'blocked'").one().n;
    host.sql.exec(`UPDATE sources SET classify_state = 'pending', classify_attempts = 0, classify_next_at = 0,
      classify_reason = 'manual_retry' WHERE classify_state = 'blocked'`);
    // 補讀失敗的舊頁也重新排入。
    const backfill = host.sql.exec<CountRow>("SELECT count(*) AS n FROM backfill WHERE state = 'blocked'").one().n;
    host.sql.exec(`UPDATE backfill SET state = 'pending', attempts = 0, next_at = 0, reason = 'manual_retry'
      WHERE state = 'blocked'`);
    // 沒有確認送達（review）或被拒絕（blocked）的 Bot 回覆：另發一則新訊息（拿不到原訊息可以編輯）。
    // 批次回覆的文字由 refreshReplies 依目前狀態更新。
    const replies = host.sql.exec<CountRow>("SELECT count(*) AS n FROM replies WHERE state IN ('review', 'blocked')").one().n;
    host.sql.exec(`UPDATE replies SET state = 'pending', telegram_id = NULL, sent_text = NULL, attempts = 0, next_at = 0,
      reason = 'manual_retry', recovered = 1 WHERE state IN ('review', 'blocked')`);
    host.store.setMeta("notion_pause", 0);
    host.store.setMeta("notion_down", 0);
    log("INFO", "manual_retry", { count: reset, events: classify + backfill });
    if (replies) log("INFO", "manual_retry_replies", { count: replies });
    const lines: string[] = [];
    if (reset) lines.push(`已把 ${reset} 個需要人工檢查的網址重新排入佇列；完成後會更新原本的回覆。`);
    if (replies) lines.push(`已把 ${replies} 則沒有確認送達的 Bot 回覆重新送出。`);
    if (classify) lines.push(`已把 ${classify} 個分類失敗的網址重新排入分類。`);
    if (backfill) lines.push(`已把 ${backfill} 個補讀失敗的頁面重新排入補讀。`);
    return lines.length ? lines.join("\n") : "目前沒有需要人工檢查的網址。";
  }

  /** 把訊息併入同一聊天還開著的批次；沒有就自己開一批，並建立這批唯一的回覆。在 ingest 的交易內呼叫。 */
  joinBatch(share: Pick<ParsedShare, "id" | "chatId">): void {
    const { host } = this;
    const now = host.clock();
    const open = host.sql.exec<{ message_id: string; size: number }>(OPEN_BATCH_SQL, share.chatId,
      now - BATCH_WINDOW_SECONDS, now - BATCH_MAX_SECONDS).toArray()[0];
    if (open && open.size < BATCH_MAX_MESSAGES) {
      host.sql.exec("UPDATE messages SET batch_id = ? WHERE id = ?", open.message_id, share.id);
      // 已完成的回覆重新打開，讓新的計數編輯進同一則訊息；寬限期延到窗口結束。
      host.sql.exec(`UPDATE replies SET last_at = ?, grace_at = max(grace_at, ?),
          state = CASE WHEN state = 'done' THEN 'sent' ELSE state END WHERE message_id = ?`,
      now, now + BATCH_WINDOW_SECONDS, open.message_id);
      return;
    }
    host.sql.exec("UPDATE messages SET batch_id = id WHERE id = ?", share.id);
    host.sql.exec("INSERT INTO replies (message_id, chat_id, grace_at, started_at, last_at) VALUES (?, ?, ?, ?, ?)",
      share.id, share.chatId, now + REPLY_GRACE_SECONDS, now, now);
  }

  /**
   * 暫存後補存的分享：自己一批，並接手已經送出的「已收到並暫存」回覆，之後照一般流程原地改成這一則的結果
   * （2026-12-23 使用者要求：每一則都要看得出進了沒）。started_at 是 0，之後的分享不會併進來（OPEN_BATCH_SQL）。
   */
  ownBatch(share: Pick<ParsedShare, "id" | "chatId">, notice: number): void {
    const { host } = this;
    const now = host.clock();
    host.sql.exec("UPDATE messages SET batch_id = id WHERE id = ?", share.id);
    host.sql.exec(`INSERT INTO replies (message_id, chat_id, telegram_id, state, grace_at, started_at, last_at)
      VALUES (?, ?, ?, 'sent', ?, 0, ?)`, share.id, share.chatId, notice, now + REPLY_GRACE_SECONDS, now);
  }

  /**
   * 刪除超過保留期的 update_id 與已完成的回覆，並清掉已寫進 Notion 的舊逐字稿與畫面描述（issue #53 起由 pruneUpdates 改名）。
   * 訊息與事件本身不刪；需要人工檢查、還沒送出，或整批還有事件沒完成的回覆不動（/retry 之後要更新原回覆，#47）。
   * 清掉的事件標成 pruned：之後重新分類時跳過這個來源，保留 Notion 上原本的分類（classifyNext）。
   * 補讀表（backfill）的逐字稿保留，當作重新補讀的快取。
   */
  pruneOldData(): void {
    const { host } = this;
    const now = host.clock();
    if (now - host.store.meta("updates_pruned_at") < PRUNE_INTERVAL_SECONDS) return;
    const cutoff = new Date((now - UPDATE_RETENTION_SECONDS) * 1000).toISOString();
    host.sql.exec("DELETE FROM updates WHERE received_at < ?", cutoff);
    const keep = now - DATA_RETENTION_SECONDS;
    host.sql.exec(`DELETE FROM replies WHERE state = 'done' AND last_at < ? AND NOT EXISTS (
        SELECT 1 FROM messages m JOIN events e ON e.message_id = m.id WHERE m.batch_id = replies.message_id AND e.state != 'done')`,
    keep);
    // /find 保留的翻頁結果（#260）：過了保留期，按鈕改成請使用者重新搜尋。
    host.sql.exec("DELETE FROM find_results WHERE at < ?", keep);
    host.cardSync.prune(keep);
    host.cardWrites.prune(keep);
    host.sql.exec(`UPDATE events SET transcript = NULL, visual = NULL, understand_state = 'pruned'
      WHERE reading_written = 1 AND understand_state = 'done' AND (transcript IS NOT NULL OR visual IS NOT NULL)
        AND message_id IN (SELECT id FROM messages WHERE received_at < ?)`, new Date(keep * 1000).toISOString());
    host.store.setMeta("updates_pruned_at", now);
  }
}
