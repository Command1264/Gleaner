// Bot 回覆：批次回覆、指令的立刻回覆、/status、/usage、/export 與進度條（架構第 1 節 #6；issue #53 從 InboxDO 拆出）。
import { type FindOutcome, findButtons, findPageCount, findQuery, findText } from "../core/find.ts";
import type { SimilarCard } from "../core/vectors.ts";
import { batchReplyText, withOrganize } from "../core/reply-text.ts";
import { type ClassifyStatus, exportExtra, exportProgressText, exportText, statusText, workerLine } from "../core/status-text.ts";
import { type AiKind, type UsageInput, type UsageRow, resetText, usageButtons, usageDetailText, usageHistoryText, usageQuery, usageRows, usageSummaryLine,
  usageClaudeText, usageCloudflareText, usageSummaryText } from "../core/usage.ts";
import { BACKFILL_CONFIRM_TEXT, type CommandButton, type CommandPress, EXPORT_CONFIRM_HINT, backfillConfirmButton,
  exportConfirmButton, isConfirmDelete } from "../core/command-buttons.ts";
import { formatLocal, type TimeContext } from "../core/time.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import type { InboxHost, VaultStats } from "./host.ts";
import { UNDO_PREFIX } from "./organize.ts";
import { BATCH_MAX_MESSAGES } from "./ingest.ts";
import { QueueOrder } from "./queue-order.ts";
import { EVENT_DONE, type AtRow, BATCH_EVENTS_SQL, BATCH_KINDS, type CountRow, MAX_ATTEMPTS, MISCONFIGURED_RETRY_SECONDS,
  REPLIES_NEEDING_CHECK_SQL, retryDelay, statusOf } from "./store.ts";
import type { NotionHealth } from "./writer.ts";
import { released } from "../rpc.ts";
import { ORIGIN_KEY } from "./taxonomy-suggest.ts";

export const REPLIES_PER_RUN = 5;
// 首次發送結果不明（review）之後至少等這麼久才自動補發：Telegram 逾時常連續發生，馬上重送多半也會逾時。
export const REPLY_RECOVER_SECONDS = 60;
// 進度回覆（/backfill、/export）最多每 20 秒編輯一次；完成時立刻編輯。Telegram 同一聊天約每秒 1 則。
export const PROGRESS_EDIT_SECONDS = 20;
// /export 的進度回覆最多追蹤 30 分鐘，之後留在背景處理（/status 可查）。
export const EXPORT_PROGRESS_SECONDS = 30 * 60;

// 隊伍很長時，每做完一則就重算全部回覆，讀取量是隊伍長度的平方。超過 QUEUE_CALM 則時改成輪流：每次 refreshReplies 只重算
// 剛做完的與還沒有文字的回覆；有來源往前一步（寫入、開始、做完）才多輪 ROUND_MESSAGES 則分享，重算的量和進度成正比，
// 和醒來幾次無關。通道都空著時沒有下一步可等，改成每 ROUND_SECONDS 秒醒來接著輪。
const QUEUE_CALM = 10;
const ROUND_MESSAGES = 5;
const ROUND_SECONDS = 3;
/** 一輪下來什麼都沒變（例如整隊在等預算重置）就停；之後因為別的工作醒來時，隔這麼久才再檢查一輪。 */
const ROUND_IDLE_SECONDS = 600;
/** 等著送的最多補到這麼多則：越積越多的話，每次送出都要掃過它們。 */
const ROUND_BACKLOG = 10;

/** BATCH_EVENTS_SQL 的一列：批次裡每個事件的狀態。 */
type BatchEventRow = { state: string; reason: string | null; original_url: string | null; dependency_blocked: number;
  attachment_kind: string | null; attachment_state: string | null };

/** replies 表的一列。 */
type ReplyRow = {
  message_id: string;
  chat_id: number;
  text: string;
  sent_text: string | null;
  telegram_id: number | null;
  state: string;
  attempts: number;
  next_at: number;
  reason: string | null;
  grace_at: number;
  started_at: number;
  last_at: number;
};

// 送出順序：新回覆先送（使用者等著看），再改既有的訊息；/audit「下一批」的新訊息（:b<批次編號>）排在修改之後，
// 先收起舊訊息的按鈕再顯示下一批（2026-12-05 使用者要求）。
const SEND_ORDER = "CASE WHEN r.telegram_id IS NOT NULL THEN 1 WHEN r.message_id GLOB '*:b[0-9]*' THEN 2 ELSE 0 END";

// 回覆一律接在原訊息下：訊息 ID 是「chat:message_id」（編輯提醒多一個「:edit」；/audit 的下一批是「:b<批次編號>」，
// 接在 /audit 那則指令下），與聊天不符時拒絕，不改發成一般訊息。
function replyTarget(row: Pick<ReplyRow, "message_id" | "chat_id">): number {
  const match = /^([1-9]\d*):([1-9]\d*)(?::edit|:b[1-9]\d*)?$/u.exec(row.message_id);
  if (!match || Number(match[1]) !== row.chat_id) throw new ApiError("invalid_reply_target", 400);
  return Number(match[2]);
}

type ActiveReply = Pick<ReplyRow, "message_id" | "text" | "sent_text" | "state" | "telegram_id" | "grace_at" | "started_at">;

export class Replies {
  private readonly host: InboxHost;
  /** 正在進行的準備工作（prepareStatus／prepareExport／進度回覆），同一個實例的記憶體狀態。 */
  private readonly running = new Map<string, Promise<void>>();
  /** 正在跑時又有人要求：跑完後再用最新的這個做一次（2026-12-02 審查 ⑥）。 */
  private readonly again = new Map<string, () => Promise<void>>();

  // 以下只在記憶體：Durable Object 重新啟動後的第一次會全部重算。
  /** 隊伍長時這一輪的進度：還沒輪到的回覆、這一輪用的順序、開始之後有沒有變過、開始的時間。null 是隊伍不長，每次全部重算。 */
  private round: { left: string[]; queue: QueueOrder; changed: boolean; at: number } | null = null;
  /** 存著還沒用的則數：很大的一批每次重算都要讀整批，存夠了才輪得到。 */
  private credit = 0;
  /** 有來源剛做完的批次：不用等輪到。 */
  private readonly touched = new Set<string>();
  /** 每一批的訊息數。 */
  private readonly sizes = new Map<string, number>();

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 這個來源的狀態剛變了：下一次 refreshReplies 就重算它的回覆。 */
  touch(sourceKey: string): void {
    this.touchBatches(this.host.sql.exec<{ id: string | null }>(`SELECT DISTINCT m.batch_id AS id FROM events e
      JOIN messages m ON m.id = e.message_id WHERE e.source_key = ?`, sourceKey).toArray());
  }

  /** 重新打開這個來源的批次回覆：下一次 refreshReplies 依新的狀態編輯（文字與按鈕），隊伍再長也不用等輪到。 */
  reopen(sourceKey: string): void {
    this.host.sql.exec(`UPDATE replies SET state = 'sent' WHERE state = 'done' AND message_id IN (SELECT m.batch_id FROM events e
      JOIN messages m ON m.id = e.message_id WHERE e.source_key = ?)`, sourceKey);
    this.touch(sourceKey);
  }

  /** 這次分享剛寫進 Notion。 */
  touchEvent(eventId: string): void {
    this.touchBatches(this.host.sql.exec<{ id: string | null }>(`SELECT m.batch_id AS id FROM events e
      JOIN messages m ON m.id = e.message_id WHERE e.id = ?`, eventId).toArray());
  }

  private touchBatches(rows: Array<{ id: string | null }>): void {
    for (const { id } of rows) if (id) this.touched.add(id);
    if (!this.round) return;
    this.round.changed = true;
    this.earn();
  }

  private earn(): void {
    this.credit = Math.min(this.credit + ROUND_MESSAGES, BATCH_MAX_MESSAGES);
  }

  /**
   * 隊伍長、這一輪還沒做完時，什麼時候要醒來接著做；不需要時是 null。通道有工作在跑時不用排：
   * 每做完一步就會接著輪，通道中斷時租約到期也會醒來。
   */
  refreshAt(): number | null {
    if (!this.round || !(this.round.left.length || this.round.changed) || this.host.lanes.busy().size) return null;
    return this.host.clock() + ROUND_SECONDS;
  }

  /** 一批分享的回覆：收件結果，加上自動整理的結果與「復原」按鈕（開關沒打開時沒有）。 */
  batchReply(batchId: string, queue?: QueueOrder): ReturnType<typeof withOrganize> {
    const base = this.storeReply(batchId);
    // 收件全部確認寫入之後才看整理結果；還在寫入或需要人工檢查時照舊。
    if (!base.final || base.text === null) return { ...base, buttons: [] };
    const lines = this.host.organize.batchStatus(batchId, queue);
    // 補存的分享一則一個回覆（ownBatch）：前面還有幾則每次都變，每則都跟著改會超過 Telegram 的頻率上限，只寫「排隊中」。
    const own = this.host.sql.exec<{ own: number }>("SELECT started_at = 0 AND telegram_id IS NOT NULL AS own FROM replies WHERE message_id = ?",
      batchId).toArray()[0]?.own;
    return withOrganize(base, own ? lines.map((l) => (l.kind === "queued" || l.kind === "waiting" ? { kind: l.kind } : l)) : lines, UNDO_PREFIX);
  }

  /**
   * 立刻依目前的狀態編輯這次整理的來源的批次回覆（#213：按「確定復原」後按鈕原地變成「⏳ 正在復原…」）。
   * 只改已經送出的回覆；失敗只記 log（之後 alarm 的編輯會再送一次最新的樣子）。
   */
  async showBatchNow(organizedId: number): Promise<void> {
    const { host } = this;
    if (!host.telegram.token || host.store.pausedUntil("telegram_pause") > host.clock()) return;
    const rows = host.sql.exec<{ message_id: string; chat_id: number; telegram_id: number }>(`SELECT r.message_id, r.chat_id, r.telegram_id
      FROM replies r WHERE r.telegram_id IS NOT NULL AND r.state != 'sending' AND r.message_id IN (SELECT m.batch_id FROM events e
      JOIN messages m ON m.id = e.message_id WHERE e.source_key = (SELECT source_key FROM organized WHERE id = ?))`, organizedId).toArray();
    for (const row of rows) {
      const reply = this.batchReply(row.message_id);
      if (reply.text === null) continue;
      try {
        await host.telegram.edit(row.chat_id, reply.text, row.telegram_id, reply.buttons);
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
        log("WARN", "reply_busy_edit_failed", { status: statusOf(error) });
      }
    }
  }

  storeReply(batchId: string): ReturnType<typeof batchReplyText> {
    const { host } = this;
    const size = host.sql.exec<{ n: number; none: number; note: string | null }>(`SELECT count(*) AS n,
        coalesce(sum(kind = 'no_url'), 0) AS none,
        max(CASE WHEN kind = 'no_url' THEN attachment END) AS note FROM messages WHERE batch_id = ?`, batchId).one();
    this.sizes.set(batchId, size.n);
    const attachments = { saved: {} as Record<string, number>, skipped: 0, tooBig: 0, unavailable: 0 };
    const events = host.sql.exec<BatchEventRow>(BATCH_EVENTS_SQL, batchId).toArray();
    for (const { state, attachment_kind: kind, attachment_state: saved } of events) {
      if (state !== "done" || kind === null) continue;
      if (saved === "uploaded") attachments.saved[kind] = (attachments.saved[kind] ?? 0) + 1;
      else if (saved === "too_large") attachments.skipped++;
      else if (saved === "too_large_telegram") attachments.tooBig++;
      else if (saved === "unavailable" || saved === "rejected") attachments.unavailable++;
    }
    return batchReplyText({ messages: size.n, noUrl: size.none, noUrlNote: size.note, attachments, events });
  }

  /**
   * 首次發送結果不明（review）的回覆自動補發一次（2026-12-08 使用者同意，架構第 1 節 #6）：Telegram 查不到那則訊息
   * 有沒有送到，也拿不到 message_id 來編輯，所以另發一則新訊息。批次回覆等整批完成（final）才補發最終結果，
   * 中間狀態不補；指令的回覆直接補發。補發後 recovered = 1，再結果不明就留給人工檢查（/retry）。
   */
  recoverReplies(): void {
    const { host } = this;
    const queue = new QueueOrder(host);
    const rows = host.sql.exec<{ message_id: string; batch: number }>(`SELECT r.message_id, m.kind IN ${BATCH_KINDS} AS batch
      FROM replies r JOIN messages m ON m.id = r.message_id
      WHERE r.state = 'review' AND r.recovered = 0 AND r.telegram_id IS NULL AND r.next_at <= ?`, host.clock()).toArray();
    for (const row of rows) {
      let text: string | null = null;
      if (row.batch) {
        const reply = this.batchReply(row.message_id, queue);
        if (!reply.final || reply.text === null) continue;
        text = reply.text;
      }
      host.sql.exec(`UPDATE replies SET state = 'pending', text = coalesce(?, text), sent_text = NULL, attempts = 0, next_at = 0,
        reason = 'recovered', recovered = 1 WHERE message_id = ? AND state = 'review'`, text, row.message_id);
      log("INFO", "reply_recovering", { state: row.batch ? "batch" : "command" });
    }
  }

  /** 依事件狀態更新每一批的回覆文字；已送出的文字改變時，排入編輯同一則訊息。 */
  refreshReplies(): void {
    const { host } = this;
    this.recoverReplies();
    if (!host.lanes.enabled()) this.round = null;
    if (!this.round) return this.startRound();
    const { round } = this;
    round.queue.refreshRunning();
    // 剛做完的立刻重算；很大的一批每次都要讀整批，等輪到。
    const touched = [...this.touched].filter((id) => (this.sizes.get(id) ?? 0) <= QUEUE_CALM);
    for (const id of touched) this.touched.delete(id);
    const ids = new Set([...host.sql.exec<{ message_id: string }>(
      "SELECT message_id FROM replies WHERE state = 'pending' AND text = ''").toArray().map((r) => r.message_id), ...touched]);
    if (!host.lanes.busy().size) this.earn();
    const backlog = !this.credit ? 0 : host.sql.exec<CountRow>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM replies WHERE state = 'pending' AND text != '' LIMIT ?)", ROUND_BACKLOG).one().n;
    for (let room = ROUND_BACKLOG - backlog; room > 0 && round.left.length; room--) {
      const size = Math.min(this.sizes.get(round.left[0]) ?? 1, BATCH_MAX_MESSAGES);
      if (size > this.credit) break;
      this.credit -= size;
      ids.add(round.left.shift()!);
    }
    for (const id of ids) if (this.refresh(this.activeReplies(id)[0], round.queue)) round.changed = true;
    // 輪完了：這一輪有變過才再來一輪。
    if (!round.left.length && (round.changed || host.clock() - round.at >= ROUND_IDLE_SECONDS)) this.startRound();
  }

  /** 開始新的一輪：隊伍不長就直接全部重算，很長就記下要輪流的回覆。所有回覆共用同一份隊伍，不各自重算。 */
  private startRound(): void {
    const { host } = this;
    const queue = new QueueOrder(host);
    const rows = this.activeReplies();
    const first = !this.round;
    this.round = null;
    if (first || queue.size() <= QUEUE_CALM) {
      for (const row of rows) this.refresh(row, queue);
      this.touched.clear();
    }
    if (host.lanes.enabled() && rows.length && queue.size() > QUEUE_CALM) {
      this.round = { left: rows.map((r) => r.message_id), queue, changed: false, at: host.clock() };
    } else this.sizes.clear();
  }

  /** 還會變的批次回覆（或指定的這一則）。 */
  private activeReplies(id: string | null = null): ActiveReply[] {
    return this.host.sql.exec<ActiveReply>(`SELECT r.message_id, r.text, r.sent_text, r.state, r.telegram_id, r.grace_at, r.started_at
      FROM replies r JOIN messages m ON m.id = r.message_id
      WHERE m.kind IN ${BATCH_KINDS} AND r.state IN ('pending', 'sent')${id === null ? "" : " AND r.message_id = ?"}`,
    ...(id === null ? [] : [id])).toArray();
  }

  /** 重算一則回覆；文字有變時回 true。 */
  private refresh(row: ActiveReply | undefined, queue: QueueOrder): boolean {
    if (!row) return false;
    const { sql } = this.host;
    const { text, final, progress } = this.batchReply(row.message_id, queue);
    if (text === null) return false;
    // 寬限期內還沒送出（或還是「已暫存」）、而且只是「正在寫入」：先不發，等結果出來。
    if (progress && (row.telegram_id === null || row.started_at === 0) && this.host.clock() < row.grace_at) return false;
    if (row.state === "sent" && row.sent_text === text) {
      if (final) sql.exec("UPDATE replies SET state = 'done' WHERE message_id = ?", row.message_id);
      return false;
    }
    if (row.state === "pending" && row.text === text) return false;
    sql.exec("UPDATE replies SET text = ?, state = 'pending' WHERE message_id = ?", text, row.message_id);
    return true;
  }

  /** 立刻準備並送出指令的回覆。失敗時留給下一次 alarm 照常處理。 */
  async replyNow(): Promise<void> {
    try {
      await this.prepareStatus();
      await this.prepareExport();
      await this.prepareFind();
      // /audit 先回「正在檢查…」、按鈕先變成「正在套用…」（使用者送出的指令都要立刻有回覆），判斷或套用完再改同一則。
      this.host.audit.queue();
      await this.flushReplies({ commandsOnly: true });
    } catch (error) {
      log("WARN", "reply_now_failed", { status: statusOf(error) });
    }
  }

  /**
   * /audit 的背景工作（排名、Claude 判斷、Notion 套用，幾秒到幾十秒）：呼叫的人放在背景跑，不等它。
   * 立刻回覆與 alarm 都不能被它卡住，否則套用中按「下一批」時，舊訊息的編輯一失敗就要等套用完才重試（2026-12-05 使用者回報）。
   */
  async replyAudit(): Promise<void> {
    try {
      await this.prepareAudit();
      await this.flushReplies({ commandsOnly: true });
    } catch (error) {
      log("WARN", "reply_audit_failed", { status: statusOf(error) });
    }
  }

  /**
   * 同名的準備工作同時只跑一個。正在跑時又有人要求，就等它跑完再跑一次（用最後一次要求的工作）：
   * 正在跑的那次在開始時就決定好要處理哪些回覆，後到的指令（例如 /status 後緊接著 /usage）要靠再跑一次才會被處理，
   * 不能直接略過、等到下一次 alarm（審查 ⑥）。
   */
  /** 和 exclusive 一樣同名只跑一個，但正在跑時只要求它再跑一次、不等它（背景工作用）。 */
  async kick(name: string, work: () => Promise<void>): Promise<void> {
    if (this.running.has(name)) {
      this.again.set(name, work);
      return;
    }
    await this.exclusive(name, work);
  }

  /** 同名的工作正在跑。 */
  isRunning(name: string): boolean {
    return this.running.has(name);
  }

  /** 等所有正在跑的準備工作做完（測試用）。 */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()]);
  }

  async exclusive(name: string, work: () => Promise<void>): Promise<void> {
    const current = this.running.get(name);
    if (current) {
      this.again.set(name, work);
      return current;
    }
    const run = (async () => {
      try {
        let next: (() => Promise<void>) | undefined = work;
        while (next) {
          this.again.delete(name);
          await next();
          next = this.again.get(name);
        }
      } finally {
        this.again.delete(name);
        this.running.delete(name);
      }
    })();
    this.running.set(name, run);
    return run;
  }

  /**
   * 發送或編輯到期的回覆（架構第 1 節 #6）。發送前先存 sending；
   * 首次發送結果不明時轉 review、絕不補發，避免使用者收到兩則回覆。
   * 回傳這次處理了幾則（給 alarm 算剩下的回覆上限）。
   */
  async flushReplies({ commandsOnly = false, limit = REPLIES_PER_RUN }: { commandsOnly?: boolean; limit?: number } = {}):
    Promise<number> {
    const { host } = this;
    if (!host.telegram.token) {
      log("ERROR", "telegram_misconfigured");
      return 0;
    }
    const now = host.clock();
    if (host.store.pausedUntil("telegram_pause") > now || limit <= 0) return 0;
    const rows = host.sql.exec<ReplyRow>(`SELECT r.* FROM replies r JOIN messages m ON m.id = r.message_id
      WHERE r.state = 'pending' AND r.text != '' AND r.next_at <= ?${commandsOnly ? ` AND m.kind NOT IN ${BATCH_KINDS}` : ""}
      ORDER BY ${SEND_ORDER}, r.rowid LIMIT ${limit}`, now).toArray();
    // 這幾則共用同一份隊伍：送出期間隊伍動了，「前面還有 N 則」會晚一點更新，下一次 refreshReplies 會補上。
    const queue = this.round?.queue ?? new QueueOrder(host);
    for (const row of rows) {
      if (row.attempts >= MAX_ATTEMPTS) {
        host.sql.exec("UPDATE replies SET state = 'blocked', reason = 'reply_attempts_exhausted' WHERE message_id = ?",
          row.message_id);
        continue;
      }
      const telegramId = row.telegram_id;
      const editing = telegramId !== null;
      const attempts = row.attempts + 1;
      // 立刻回覆與 alarm 可能同時在送：只有把狀態從 pending 改成 sending 的那一邊會送出，不會發兩次。
      const claimed = host.sql.exec(
        "UPDATE replies SET state = 'sending', attempts = ?, reason = NULL WHERE message_id = ? AND state = 'pending'",
        attempts, row.message_id);
      if (!claimed.rowsWritten) continue;
      try {
        // 批次回覆附上「復原」按鈕（自動整理）；編輯時也要再給一次，否則按鈕會被拿掉。
        const { text, buttons, final } = this.outgoing(row, queue);
        const id = editing
          ? await host.telegram.edit(row.chat_id, text, telegramId, buttons)
          : await host.telegram.send(row.chat_id, text, replyTarget(row), buttons);
        if (!Number.isSafeInteger(id) || id <= 0 || (editing && id !== telegramId)) throw new ApiError("invalid_response");
        // 送出前就還沒完成的不必再讀一次：之後完成時 refreshReplies 會收尾。
        const state = final && this.replyFinal(row.message_id, text) ? "done" : "sent";
        host.sql.exec(`UPDATE replies SET state = ?, telegram_id = ?, text = ?, sent_text = ?, attempts = 0, next_at = 0, reason = NULL
          WHERE message_id = ?`, state, id, text, text, row.message_id);
        log("INFO", editing ? "reply_edited" : "reply_sent", { attempt: attempts });
      } catch (error) {
        if (!(error instanceof ApiError)) {
          // 程式錯誤：回覆不能停在 sending（refreshReplies 與 scheduleNext 都看不到）；首次發送結果不明，轉 review（之後由 recoverReplies 補發一次）。
          host.sql.exec("UPDATE replies SET state = ?, reason = 'internal', next_at = ? WHERE message_id = ?",
            editing ? "pending" : "review", now + REPLY_RECOVER_SECONDS, row.message_id);
          log("ERROR", "reply_internal_error", { attempt: attempts });
          break;
        }
        const rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
        const permanent = rejected && error.status !== 429;
        const state = !editing && !rejected ? "review" : permanent || attempts >= MAX_ATTEMPTS ? "blocked" : "pending";
        const nextAt = now + (state === "review" ? REPLY_RECOVER_SECONDS : error.retryAfter ?? retryDelay(attempts));
        const reason = state === "review" ? "send_outcome_unknown" : error.code;
        host.sql.exec("UPDATE replies SET state = ?, next_at = ?, reason = ? WHERE message_id = ?",
          state, nextAt, reason, row.message_id);
        if (error.status === 429) host.store.setMeta("telegram_pause", nextAt);
        log("WARN", "reply_failed", { status: error.status, state, attempt: attempts });
        break;
      }
    }
    return rows.length;
  }

  /** 要送出的文字與按鈕：批次回覆在送出前依目前的狀態重算（排入編輯之後可能又變了），其他照排入時的文字。 */
  private outgoing(row: Pick<ReplyRow, "message_id" | "text">, queue: QueueOrder): { text: string; buttons: CommandButton[]; final: boolean } {
    const { kind } = this.host.sql.exec<{ kind: string }>("SELECT kind FROM messages WHERE id = ?", row.message_id).one();
    if (!["links", "no_url", "media"].includes(kind)) return { text: row.text, buttons: this.buttonsFor(row.message_id, row.text), final: true };
    const reply = this.batchReply(row.message_id, queue);
    return { text: reply.text ?? row.text, buttons: reply.text === null ? [] : reply.buttons, final: reply.final };
  }

  /**
   * 回覆的按鈕：批次回覆的「復原」、/block 的「移除」，以及指令的按鈕（#117：/usage 切換畫面、
   * /export 的「確認刪除」、/backfill 的「確認補讀」）。文字過時就不附（等下一次編輯）。
   */
  buttonsFor(messageId: string, text: string): CommandButton[] {
    const { host } = this;
    const { kind, raw_text: raw } = host.sql.exec<{ kind: string; raw_text: string | null }>(
      "SELECT kind, raw_text FROM messages WHERE id = ?", messageId).one();
    // /block 的清單：每個網站一個「移除」按鈕（#115），文字還是目前的清單時才附。
    // 白名單的「移出白名單」與「確定封鎖」（#143）也在這裡。
    if (kind === "block") return host.domains.replyButtons(text);
    const number = Number(messageId.split(":")[1]);
    if (kind === "usage") return usageButtons(usageQuery(raw ?? ""), host.clock(), number, Boolean(this.openAiUsage().openai));
    if (kind === "export") return text.includes(EXPORT_CONFIRM_HINT) ? [exportConfirmButton(number)] : [];
    if (kind === "backfill") return text === BACKFILL_CONFIRM_TEXT ? [backfillConfirmButton(number)] : [];
    // /audit 一批稽核建議的按鈕（#14、#30）：依那一批目前的狀態（套用中、還能套用、有沒有下一批）。
    if (kind === "audit") return host.audit.buttons(messageId);
    // /find 的翻頁（#260）：文字還是目前那一頁時才附。
    if (kind === "find") {
      const found = this.findResult(messageId);
      if (!found || findText(found.query, found.outcome, found.page) !== text) return [];
      return findButtons(found.page, findPageCount(found.outcome.cards.length), number);
    }
    if (!["links", "no_url", "media"].includes(kind)) return [];
    const reply = this.batchReply(messageId);
    return reply.text === text ? reply.buttons : [];
  }

  /**
   * 使用者按下指令回覆下方的按鈕（#117）：把那則指令改成按鈕對應的打字寫法（例如「/usage history」），
   * 回覆清空重算，再編輯同一則訊息（之後由 replyNow 準備與送出）。/backfill 的「確認補讀」直接開始補讀。
   * 回傳按鈕上方的提示（空字串是不顯示）。
   */
  pressCommand(press: CommandPress): string {
    const { host } = this;
    // /audit 的按鈕帶的是批次編號（#30 之後），由 Audit 處理。
    if (press.kind === "audit") return host.audit.press(press);
    // 分類樹改名、合併、刪除的「全部復原」（#133 第 2c 步）帶的是那次修改的編號。
    if (press.kind === "taxonomy") return host.taxonomyJobs.press(press);
    if (press.kind === "suggest") return host.taxonomySuggest.press(press);
    // 遠端 MCP（#133 第 4 步）的登入與 Agent 提案按鈕要先改訊息再回應，由 InboxDO.pressButton 直接交給 AgentAccess。
    if (press.kind === "mcp" || press.kind === "proposal") return "";
    const id = `${host.owner ?? 0}:${press.messageNumber}`;
    const row = host.sql.exec<{ kind: string; text: string; state: string; telegram_id: number | null }>(`SELECT m.kind,
        r.text, r.state, r.telegram_id FROM messages m JOIN replies r ON r.message_id = m.id WHERE m.id = ?`, id).toArray()[0];
    if (!row || row.kind !== press.kind || row.telegram_id === null) return `這則回覆太舊了，請重新傳 /${press.kind}。`;
    // 正在送出：送完會把狀態寫回去、蓋掉這次的變更，請使用者再按一次。
    if (row.state === "sending") return "正在更新這則訊息，請稍後再按一次。";
    const reset = (raw: string): void => {
      host.sql.exec("UPDATE messages SET raw_text = ? WHERE id = ?", raw, id);
      host.sql.exec(`UPDATE replies SET text = '', state = 'pending', next_at = 0, attempts = 0, reason = NULL
        WHERE message_id = ?`, id);
    };
    if (press.kind === "find") {
      const found = this.findResult(id);
      if (!found) return "這次搜尋的結果已經過期了，請重新傳 /find。";
      const page = /^p(\d{1,2})$/u.exec(press.action);
      const target = page ? Number(page[1]) : -1;
      if (target < 0 || target >= findPageCount(found.outcome.cards.length)) return "這個按鈕已經不能用了。";
      if (target === found.page) return "";
      host.sql.exec("UPDATE find_results SET page = ? WHERE message_id = ?", target, id);
      host.sql.exec(`UPDATE replies SET text = ?, state = 'pending', next_at = 0, attempts = 0, reason = NULL, last_at = ?
        WHERE message_id = ?`, findText(found.query, found.outcome, target), host.clock(), id);
      return "";
    }
    if (press.kind === "usage") {
      const raw = press.action === "now" ? "/usage" : `/usage ${press.action}`;
      if (press.action !== "now" && usageQuery(raw).kind === "now") return "這個按鈕已經不能用了。";
      reset(raw);
      return "";
    }
    if (press.kind === "export") {
      if (press.action !== "confirm-delete" || !row.text.includes(EXPORT_CONFIRM_HINT)) {
        return "這個按鈕已經用過了，或這次沒有要確認的刪除。";
      }
      // 這則如果還在追蹤匯出進度，先停止追蹤，免得進度更新在重新匯出前就填回舊的文字；fillExport 會重新開始追蹤。
      if (host.store.metaText("export_reply") === id) host.store.setMeta("export_reply", "");
      reset("/export confirm-delete");
      log("INFO", "export_delete_confirmed_by_button", {});
      return "已確認，開始刪除。";
    }
    if (press.action !== "confirm" || row.text !== BACKFILL_CONFIRM_TEXT) {
      return "這個按鈕已經用過了；要再補讀請重新傳 /backfill。";
    }
    const text = host.backfill.backfillCommand(id, "/backfill confirm");
    host.sql.exec(`UPDATE replies SET text = ?, state = 'pending', next_at = 0, attempts = 0, reason = NULL, last_at = ?
      WHERE message_id = ?`, text, host.clock(), id);
    return "開始補讀。";
  }

  /** /find 保留的結果（#260）；沒有或過期時為 null。 */
  findResult(messageId: string): { query: string; outcome: FindOutcome & { kind: "cards" }; page: number } | null {
    const row = this.host.sql.exec<{ query: string; cards: string; page: number; keyword_only: number; hide_notion: number }>(
      "SELECT query, cards, page, keyword_only, hide_notion FROM find_results WHERE message_id = ?", messageId).toArray()[0];
    if (!row) return null;
    const cards: unknown = JSON.parse(row.cards);
    return Array.isArray(cards) && cards.length
      ? { query: row.query, page: row.page, outcome: { kind: "cards", cards: cards as SimilarCard[], keywordOnly: row.keyword_only === 1,
        hideNotion: row.hide_notion === 1 } } : null;
  }

  // 之後不會再變的回覆：固定說明，或整批的事件全部完成（窗口內再併入新訊息時會重新打開）。
  replyFinal(messageId: string, sentText: string | null = null): boolean {
    const { host } = this;
    if (["backfill", "export"].some((kind) => host.store.metaText(`${kind}_reply`) === messageId)) return false;
    const { kind } = host.sql.exec<{ kind: string }>("SELECT kind FROM messages WHERE id = ?", messageId).one();
    if (!["links", "no_url", "media"].includes(kind)) return true;
    // 送出途中同一批可能又併入訊息：文字已經和送出的不同就還不能收尾，之後再編輯（#46）。
    const reply = this.batchReply(messageId);
    return reply.final && (sentText === null || reply.text === sentText);
  }

  /** /status 的各項計數。notion 是 notionHealth 的結果。 */
  statusCounts(notion: NotionHealth) {
    const { host } = this;
    const events: Record<string, number> = {};
    for (const row of host.sql.exec<{ state: string; n: number }>("SELECT state, count(*) AS n FROM events GROUP BY state")
      .toArray()) events[row.state] = row.n;
    const replies = host.sql.exec<CountRow>(REPLIES_NEEDING_CHECK_SQL).one().n;
    const now = host.clock();
    const last = host.store.meta("last_written_at");
    const oldest = host.sql.exec<{ at: string | null }>(`SELECT min(m.received_at) AS at FROM events e
      JOIN messages m ON m.id = e.message_id WHERE e.state IN ('pending', 'uncertain')`).one().at;
    let classify: ClassifyStatus | null = null;
    if (host.classifier) {
      classify = { spendUsd: host.governor.monthSpend(), budgetUsd: host.budgetUsd };
      for (const row of host.sql.exec<{ state: string; n: number }>(`SELECT classify_state AS state, count(*) AS n FROM sources
          WHERE classify_state IS NOT NULL GROUP BY classify_state`).toArray()) classify[row.state] = row.n;
    }
    const attachmentsSkipped = host.sql.exec<CountRow>(
      "SELECT count(*) AS n FROM events WHERE attachment_state = 'too_large'").one().n;
    return { events, repliesNeedingCheck: replies, notion, attachmentsSkipped, backfill: host.backfill.backfillStatus(),
      lastWrittenSeconds: last ? now - last : null,
      oldestWaitingSeconds: oldest ? now - Date.parse(oldest) / 1000 : null, classify };
  }

  /** 還沒決定文字的 /status 回覆：實際檢查一次 Notion，再填入狀態文字。 */
  async prepareStatus(): Promise<void> {
    await this.exclusive("status", () => this.fillStatus());
  }

  async fillStatus(): Promise<void> {
    const { host } = this;
    const rows = host.sql.exec<{ message_id: string; kind: string; raw_text: string }>(`SELECT r.message_id, m.kind, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind IN ('status', 'usage') AND r.state = 'pending' AND r.text = ''`).toArray();
    if (!rows.length) return;
    const vault = host.vault ? await host.vault.stats().then(released, (error: unknown) => {
      log("WARN", "vault_stats_failed", { status: statusOf(error) });
      return null;
    }) : null;
    // 有開匯出、但這次沒取到用量（#148）：/usage 說明暫時取不到，和沒有開啟匯出分開。
    const vaultMissing = Boolean(host.vault) && vault === null;
    const usage = usageRows(await host.governor.usageTotals());
    const at = { now: host.clock(), timeZone: host.timeZone };
    const texts: Record<string, string> = {};
    if (rows.some((r) => r.kind === "status")) texts.status = await this.statusFor(usage, vault, at);
    for (const row of rows) {
      const text = row.kind === "usage" ? await this.usageReply(row.raw_text, usage, vault, at, vaultMissing) : texts[row.kind];
      host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", text, row.message_id);
    }
  }

  /** 遠端 MCP 的 get_status（2026-12-19）：現在的 /status 文字，取得方式同 fillStatus。 */
  async statusNow(): Promise<string> {
    const { host } = this;
    const vault = host.vault ? await host.vault.stats().then(released, (error: unknown) => {
      log("WARN", "vault_stats_failed", { status: statusOf(error) });
      return null;
    }) : null;
    const usage = usageRows(await host.governor.usageTotals());
    return this.statusFor(usage, vault, { now: host.clock(), timeZone: host.timeZone });
  }

  /** /status 的文字（管理畫面 #52 也用）：實際檢查一次 Notion。 */
  async statusFor(usage: UsageRow[], vault: VaultStats | null, at: TimeContext): Promise<string> {
    const { host } = this;
    const notion = await host.writer.notionHealth();
    // 卡片資料庫（#224）：有設定才檢查；收件匣的權杖已經失效時不重複說。
    const cards = host.cards && notion.state !== "unauthorized" ? await host.cardsSetup.check() : null;
    const worker = workerLine(host.store.metaText(ORIGIN_KEY), host.workerVersion?.() ?? null, host.timeZone);
    const stash = await host.vault?.overflowCounts?.().then(released, (error: unknown) => {
      log("WARN", "overflow_counts_failed", { status: statusOf(error) });
      return null;
    }) ?? null;
    return statusText({ ...this.statusCounts(notion), stash, cards, vault, now: host.clock(), worker,
      usageLine: usageSummaryLine(usage, at, host.governor.manualUntil() > 0), blockedDomains: host.domains.lines(), missingKeys: host.missingKeys });
  }

  /** /usage 摘要與明細的輸入（管理畫面 #52 也用）。 */
  usageInput(usage: UsageRow[], vault: VaultStats | null, at: TimeContext, vaultMissing = false): UsageInput {
    const { host } = this;
    return { rows: usage, vault, vaultMissing, at, manualPause: host.governor.manualUntil() > 0, classify: host.classifier
      ? { spendUsd: host.governor.monthSpend(), budgetUsd: host.budgetUsd, hasFree: Boolean(host.classifier.hasFree),
        resetLabel: formatLocal(host.governor.budgetResetAt(), host.timeZone).slice(5, 10).replace("-", "/"),
        ...(host.exa ? { exaPages: host.governor.exaPages() } : {}),
        ...(host.gemini ? { geminiVideos: host.governor.geminiVideos() } : {}),
        cache: host.governor.cacheStats(), cacheByKind: host.governor.cacheByKind(),
        ...(host.cardWriter ? { organizeUsd: host.governor.organizeSpend() } : {}),
        ...(host.governor.auditSpend() > 0 ? { auditUsd: host.governor.auditSpend() } : {}), ...this.openAiUsage() } : null };
  }

  /** OpenAI 相容服務的花費（#21）：設定好了，或這個月已經花過才列。 */
  private openAiUsage(): { openai?: Record<AiKind, number> } {
    const { governor, openai: ready } = this.host;
    // 沒設定、這期也沒花過時不必查歷史。
    if (!ready && governor.monthSpend() <= 0) return {};
    const openai = governor.openaiSpend();
    return ready || Object.values(openai).some((usd) => usd > 0) ? { openai } : {};
  }

  /** /usage 的回覆：沒有參數是摘要；cloudflare／claude 看本期明細；history 看歷史；年月或日期看那段期間的明細。 */
  private async usageReply(raw: string, usage: UsageRow[], vault: VaultStats | null, at: TimeContext,
    vaultMissing = false): Promise<string> {
    const { host } = this;
    const query = usageQuery(raw);
    if (query.kind === "history") {
      const d = new Date(at.now * 1000);
      const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1)).toISOString().slice(0, 7);
      return usageHistoryText({ ...(await host.governor.usageHistory(from, "9999")), at });
    }
    if (query.kind === "detail") {
      const { period } = query;
      const to = period.length === 10 ? period : `${period}-99`;
      return usageDetailText({ ...(await host.governor.usageHistory(period, to)), period });
    }
    const input = this.usageInput(usage, vault, at, vaultMissing);
    // 第一頁是摘要，明細放在回覆下方的按鈕（#116）。
    if (query.kind === "cloudflare") return usageCloudflareText(input);
    if (query.kind === "claude") return usageClaudeText(input);
    return usageSummaryText(input);
  }

  /** 還沒決定文字的 /find 回覆（ADR 0008）：請 VaultDO 把查詢轉成向量、找最像的卡片，再填入回覆。 */
  async prepareFind(): Promise<void> {
    await this.exclusive("find", () => this.fillFind());
  }

  async fillFind(): Promise<void> {
    const { host } = this;
    const rows = host.sql.exec<{ message_id: string; raw_text: string }>(`SELECT r.message_id, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind = 'find' AND r.state = 'pending' AND r.text = ''`).toArray();
    for (const row of rows) {
      const query = findQuery(row.raw_text);
      let outcome: FindOutcome = { kind: "no_vault" };
      if (host.vault) {
        const result = await host.vault.similarCards(query, host.findKeep, { keywords: true }).then(released, (error: unknown) => {
          log("WARN", "find_failed", { status: statusOf(error) });
          return "failed" as const;
        });
        outcome = result === "failed" ? { kind: "failed" } : result
          ? { kind: "cards", cards: result.cards, ...(result.keywordOnly ? { keywordOnly: true } : {}),
            ...(host.findNotionUrl ? {} : { hideNotion: true }) } : { kind: "failed" };
      }
      // 結果留著給「上一頁」「下一頁」用（#260），翻頁不再搜尋。
      if (outcome.kind === "cards") {
        host.sql.exec("INSERT OR REPLACE INTO find_results (message_id, query, cards, page, at, keyword_only, hide_notion) VALUES (?, ?, ?, 0, ?, ?, ?)",
          row.message_id, query, JSON.stringify(outcome.cards), host.clock(), outcome.keywordOnly ? 1 : 0, outcome.hideNotion ? 1 : 0);
      }
      host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", findText(query, outcome), row.message_id);
    }
  }

  /** /audit（#14、#30）：排名、請 Claude 判斷、套用；套用與判斷各自同時只跑一個，彼此不用等。 */
  async prepareAudit(): Promise<void> {
    await this.host.audit.fill();
  }

  /** 還沒決定文字的 /export 回覆：請 VaultDO 立即匯出一次，再填入回覆。 */
  async prepareExport(): Promise<void> {
    await this.exclusive("export", () => this.fillExport());
  }

  async fillExport(): Promise<void> {
    const { host } = this;
    const { store } = host;
    const rows = host.sql.exec<{ message_id: string; raw_text: string }>(`SELECT r.message_id, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind = 'export' AND r.state = 'pending' AND r.text = ''`).toArray();
    if (!rows.length) return;
    // 「/export confirm-delete」（別名「確認刪除」）或「確認刪除」按鈕：使用者確認被大量刪除保護擋下的刪除。
    const confirmDelete = rows.some((r) => isConfirmDelete(r.raw_text));
    const result = host.vault ? await host.vault.exportNow({ confirmDelete }).then(released, (error: unknown) => {
      log("WARN", "vault_export_failed", { status: statusOf(error) });
      return null;
    }) : null;
    const text = result ? exportText(result) : "卡片匯出目前無法啟動，稍後再試，或傳 /status 查看。";
    if (result?.ready) {
      // 最後一則 /export 的回覆改成進度條，持續編輯到匯出完成；同時傳的其他則照舊一次回完。
      const last = rows[rows.length - 1];
      // 前一則 /export 還在追蹤進度：改成說明「改由後面那則顯示」，送出後收尾，不讓它停在半途（審查 ⑤）。
      const previous = store.metaText("export_reply");
      if (previous && previous !== last.message_id) {
        host.sql.exec(`UPDATE replies SET text = ?, state = 'pending', last_at = ? WHERE message_id = ? AND state IN ('pending', 'sent')`,
          "這則的進度改由後面那則 /export 顯示。", host.clock(), previous);
      }
      const extra = exportExtra({ ...result,
        resumeAt: resetText("day", { now: host.clock(), timeZone: host.timeZone }) });
      store.setMeta("export_started_at", result.startedAt ?? host.clock());
      store.setMeta("export_extra", extra);
      store.setMeta("export_reply", last.message_id);
      const progress = exportProgressText({ scanned: false, extra });
      host.sql.exec("UPDATE replies SET text = ?, last_at = ? WHERE message_id = ?", progress, host.clock(), last.message_id);
      rows.pop();
    }
    for (const row of rows) host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", text, row.message_id);
  }

  /**
   * VaultDO 回報 /export 進度時（#86）：不等下一次 alarm（alarm 可能卡在分類或整理的模型呼叫），立刻重算並送出。
   * 完成的那一版立刻編輯；還沒完成的照樣最多每 PROGRESS_EDIT_SECONDS 秒編輯一次。
   */
  async progressNow(): Promise<void> {
    if (!this.host.store.metaText("export_reply")) return;
    try {
      await this.refreshProgressReplies({ only: "export", force: true });
      await this.flushReplies({ commandsOnly: true });
    } catch (error) {
      log("WARN", "progress_now_failed", { status: statusOf(error) });
    }
  }

  /**
   * 進度回覆（/backfill、/export）：依目前進度重算文字，有變化就排入編輯同一則訊息（最多每 PROGRESS_EDIT_SECONDS 秒一次，
   * 完成時立刻）。完成的那一版送出後回覆轉 done，不再追蹤。
   * force：還沒到編輯時間也重算（VaultDO 主動回報時，才能立刻送出完成的那一版）。
   * alarm 與 VaultDO 的回報可能同時呼叫：同時只跑一個。
   */
  async refreshProgressReplies({ only, force = false }: { only?: "backfill" | "export"; force?: boolean } = {}): Promise<void> {
    await this.exclusive("progress", () => this.refreshProgress(only, force));
  }

  private async refreshProgress(only: "backfill" | "export" | undefined, force: boolean): Promise<void> {
    const { host } = this;
    const { store } = host;
    const now = host.clock();
    for (const kind of only ? [only] : ["backfill", "export"]) {
      const id = store.metaText(`${kind}_reply`);
      if (!id) continue;
      const row = host.sql.exec<Pick<ReplyRow, "state" | "text" | "sent_text" | "last_at">>(
        "SELECT state, text, sent_text, last_at FROM replies WHERE message_id = ?", id).toArray()[0];
      // 回覆被拒絕或結果不明（review／blocked）時不再追蹤。
      if (!row || !["pending", "sending", "sent"].includes(row.state)) {
        store.setMeta(`${kind}_reply`, "");
        continue;
      }
      if (row.state === "sending") continue;
      // 分類熔斷時補讀不會前進：不算進「30 分鐘沒進展」，也不重算（#40）。
      if (kind === "backfill" && host.governor.aiPaused()) {
        store.setMeta("backfill_progress_at", now);
        continue;
      }
      // 已送出、還沒到下一次編輯時間：不重算進度（補讀進度要數整張 backfill 表，每次 alarm 都算太耗讀取列數）。
      if (!force && row.state === "sent" && now - row.last_at < PROGRESS_EDIT_SECONDS) continue;
      const progress = kind === "backfill" ? host.backfill.backfillReplyText() : await this.exportReplyText(now);
      if (!progress) continue;
      const { text, final } = progress;
      if (row.state === "pending") {
        if (row.text !== text) host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", text, id);
        continue;
      }
      if (row.sent_text === text) {
        if (final) {
          host.sql.exec("UPDATE replies SET state = 'done' WHERE message_id = ?", id);
          store.setMeta(`${kind}_reply`, "");
        }
        continue;
      }
      if (!final && now - row.last_at < PROGRESS_EDIT_SECONDS) continue;
      host.sql.exec("UPDATE replies SET text = ?, state = 'pending', last_at = ? WHERE message_id = ?", text, now, id);
      // 完成的那一版：不再追蹤，送出後回覆就轉 done（送出失敗照一般回覆重試）。
      if (final) store.setMeta(`${kind}_reply`, "");
    }
  }

  /** /export 的進度；VaultDO 讀不到時回 null（這次不更新）。 */
  async exportReplyText(now: number): Promise<{ text: string; final: boolean } | null> {
    const { store } = this.host;
    return this.exportProgressFor(store.meta("export_started_at"), store.metaText("export_extra"), now);
  }

  /** 從 started（秒）開始的這次匯出的進度文字；/export 的回覆與管理畫面（#52）共用。VaultDO 讀不到時回 null。 */
  async exportProgressFor(started: number, extra: string, now: number): Promise<{ text: string; final: boolean } | null> {
    const { host } = this;
    const timedOut = now - started >= EXPORT_PROGRESS_SECONDS;
    const p = await host.vault?.exportProgress(started).then(released, (error: unknown) => {
      log("WARN", "vault_progress_failed", { status: statusOf(error) });
      return null;
    });
    // 一直讀不到進度：30 分鐘後照樣收尾，否則回覆永遠停在半途、alarm 每 20 秒醒來（審查 ②）。
    if (!p) return timedOut ? { text: "讀不到匯出進度，匯出會在背景繼續；可以傳 /status 查看。", final: true } : null;
    const finished = p.scanned && !p.pendingCards && !p.pendingImages;
    const last = p.lastExport ? { ...p.lastExport, at: formatLocal(p.lastExport.at, host.timeZone).slice(5).replace("-", "/") } : null;
    const text = exportProgressText({ ...p, lastExport: last, timedOut: timedOut && !finished, extra });
    return { text, final: finished || Boolean(p.paused) || Boolean(p.stalled) || timedOut || !p.ready };
  }

  /**
   * 進度回覆還在追蹤時，alarm 至少每 PROGRESS_EDIT_SECONDS 秒跑一次，才能更新與收尾。
   * 分類暫停（熔斷）時補讀不會前進，不必為了補讀進度醒來（#40）。
   */
  progressPending(): boolean {
    const { host } = this;
    if (host.store.metaText("export_reply")) return true;
    return Boolean(host.store.metaText("backfill_reply")) && !host.governor.aiPaused();
  }

  /** 回覆相關的下一次醒來時間：到期的回覆、寬限期結束，以及還在追蹤的進度回覆。 */
  wakeAt(now: number): number[] {
    const { host } = this;
    const candidates: number[] = [];
    const reply = host.sql.exec<AtRow>("SELECT min(next_at) AS at FROM replies WHERE state = 'pending' AND text != ''").one().at;
    if (reply !== null) {
      candidates.push(host.telegram.token ? Math.max(reply, host.store.pausedUntil("telegram_pause"))
        : now + MISCONFIGURED_RETRY_SECONDS);
    }
    // 還在寬限期、尚未決定文字的回覆：寬限期結束時要重新判斷。
    const grace = host.sql.exec<AtRow>(
      "SELECT min(grace_at) AS at FROM replies WHERE state = 'pending' AND text = '' AND telegram_id IS NULL").one().at;
    if (grace !== null) candidates.push(grace);
    const refresh = this.refreshAt();
    if (refresh !== null) candidates.push(refresh);
    if (this.progressPending() && !host.governor.paused("core")) candidates.push(now + PROGRESS_EDIT_SECONDS);
    // 等著自動補發的 review 回覆：等待時間到了要醒來看整批完成了沒。過了時間還沒完成的不排（否則 alarm 空轉），
    // 由事件寫完時的 alarm 接手（recoverReplies 在 refreshReplies 裡）。
    const recover = host.sql.exec<AtRow>(`SELECT min(next_at) AS at FROM replies
      WHERE state = 'review' AND recovered = 0 AND telegram_id IS NULL AND next_at > ?`, now).one().at;
    if (recover !== null) candidates.push(recover);
    return candidates;
  }
}
