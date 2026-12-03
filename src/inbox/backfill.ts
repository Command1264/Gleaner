// 補讀舊頁（/backfill，架構 3.2 schema v8；issue #53 從 InboxDO 拆出）：列出收件匣所有「待整理」的頁面，一頁一頁重新讀與分類。
import { readingScope } from "../core/classify.ts";
import { backfillProgressText } from "../core/status-text.ts";
import { readingParts, unreadNote } from "../core/understand.ts";
import { BACKFILL_CONFIRM_TEXT, isConfirmBackfill } from "../core/command-buttons.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import { STATUS_NEW } from "../notion.ts";
import { CLASSIFY_MAX_ATTEMPTS, NO_URL } from "./classify.ts";
import type { InboxHost, LinkMeta, PageFields, ReadingItem } from "./host.ts";
import { type AtRow, type CountRow, retryDelay } from "./store.ts";

// 補讀進度這麼久沒動就收尾回覆（#40）。
export const BACKFILL_STALL_SECONDS = 30 * 60;

/** 這次補讀（/backfill 之後新增的列）的進度。 */
export interface BackfillProgress {
  listing: boolean;
  total: number;
  remaining: number;
  written: number;
  blocked: number;
  skipped: number;
}

/** 補讀表的一頁（backfillNext 的查詢結果）：網址影片的讀取結果與事件的欄位相同。 */
type BackfillRow = {
  page_id: string;
  attempts: number;
  understand_state: string | null;
  transcript: string | null;
  transcript_seconds: number | null;
  visual: string | null;
  visual_images: number;
  reading_written: number;
};

export class Backfill {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** /status 用的補讀進度：這次補讀（還在列出頁面，或有頁面）才顯示，沒有補讀過時為 null。 */
  backfillStatus(): BackfillProgress | null {
    const p = this.backfillProgress();
    return p.listing || p.total ? p : null;
  }

  /**
   * /backfill 指令（在 ingest 的交易內呼叫，或按下「確認補讀」時）：補讀會花模型費用，沒有「confirm」參數時
   * 只回覆說明、附「確認補讀」按鈕（#117）；沒開自動分類或已在進行中時照實說明，不附按鈕。
   */
  backfillCommand(messageId: string, text: string): string {
    const { host } = this;
    if (!host.classifier || this.running()) return this.startBackfill(messageId);
    return isConfirmBackfill(text) ? this.startBackfill(messageId) : BACKFILL_CONFIRM_TEXT;
  }

  /** 補讀正在進行（還在列出頁面，或還有待補讀的頁面）。 */
  private running(): boolean {
    const { host } = this;
    return Boolean(host.store.meta("backfill_listing"))
      || host.sql.exec<CountRow>("SELECT count(*) AS n FROM backfill WHERE state = 'pending'").one().n > 0;
  }

  /**
   * 開始補讀，回傳回覆文字。在 ingest 的交易內呼叫；實際列出與讀取在 alarm 裡逐步進行。
   * 完成後再傳一次會重讀所有待整理的頁面（listBackfillPage）；進行中再傳不重複開始。
   */
  startBackfill(messageId: string): string {
    const { host } = this;
    const { store } = host;
    if (!host.classifier) return "自動分類沒有開啟，無法補讀舊頁。";
    const pending = host.sql.exec<CountRow>("SELECT count(*) AS n FROM backfill WHERE state = 'pending'").one().n;
    if (store.meta("backfill_listing") || pending) {
      return `補讀已在進行中：剩 ${pending} 頁${store.meta("backfill_listing") ? "，還在找其他頁面" : ""}。進度用 /status 查看。`;
    }
    store.setMeta("backfill_listing", 1);
    store.setMeta("backfill_cursor", "");
    store.setMeta("backfill_list_attempts", 0);
    store.setMeta("backfill_list_at", 0);
    // 這次補讀的範圍：之後新增的列（rowid 比現在大）；這則回覆持續編輯成進度條。
    store.setMeta("backfill_rowid", host.sql.exec<CountRow>("SELECT coalesce(max(rowid), 0) AS n FROM backfill").one().n);
    store.setMeta("backfill_reply", messageId);
    store.setMeta("backfill_progress_key", "");
    store.setMeta("backfill_progress_at", host.clock());
    log("INFO", "backfill_started", {});
    return backfillProgressText(this.backfillProgress());
  }

  /**
   * 這次補讀（/backfill 之後新增的列）的進度。交給一般分類的頁面（requeued）以來源的分類狀態為準。
   */
  backfillProgress(): BackfillProgress {
    const { host } = this;
    const c = host.sql.exec<{ total: number; remaining: number; written: number; blocked: number }>(`WITH run AS (
        SELECT b.state, b.reason,
          (SELECT s.classify_state FROM sources s WHERE s.notion_page_id = b.page_id
            ORDER BY s.classify_state = 'pending' DESC LIMIT 1) AS classify
        FROM backfill b WHERE b.rowid > ?)
      SELECT count(*) AS total,
        coalesce(sum(state = 'pending' OR (reason = 'requeued' AND classify = 'pending')), 0) AS remaining,
        coalesce(sum((state = 'done' AND reason IS NULL) OR (reason = 'requeued' AND classify = 'done')), 0) AS written,
        coalesce(sum(state = 'blocked' OR (reason = 'requeued' AND classify = 'blocked')), 0) AS blocked
      FROM run`, host.store.meta("backfill_rowid")).one();
    return { listing: Boolean(host.store.meta("backfill_listing")), total: c.total, remaining: c.remaining, written: c.written,
      blocked: c.blocked, skipped: c.total - c.remaining - c.written - c.blocked };
  }

  /**
   * 補讀的進度文字。進度 30 分鐘沒動（例如分類暫停、模型一直失敗）就收尾、不再每 20 秒追蹤，
   * 補讀本身在背景照常繼續（#40）。
   */
  backfillReplyText(now = this.host.clock()): { text: string; final: boolean } {
    const { store } = this.host;
    const p = this.backfillProgress();
    const text = backfillProgressText(p);
    const key = `${p.listing}:${p.total}:${p.remaining}`;
    if (key !== store.metaText("backfill_progress_key")) {
      store.setMeta("backfill_progress_key", key);
      store.setMeta("backfill_progress_at", now);
    }
    const final = !p.listing && p.remaining === 0;
    if (!final && now - store.meta("backfill_progress_at") >= BACKFILL_STALL_SECONDS) {
      return { text: `${text}\n超過 30 分鐘沒有進展，之後在背景繼續；可以傳 /status 查看。`, final: true };
    }
    return { text, final };
  }

  /** 補讀的一步：還在列出頁面時列一批，否則讀一頁。 */
  async backfillNext(): Promise<void> {
    const { host } = this;
    const { store } = host;
    const now = host.clock();
    if (!host.classify.classifyReady() || store.pausedUntil("notion_pause") > now) return;
    if (store.meta("backfill_listing")) {
      if (store.meta("backfill_list_at") <= now) await this.backfillList(now);
      return;
    }
    const row = host.sql.exec<BackfillRow>(`SELECT page_id, attempts, understand_state, transcript, transcript_seconds, visual, visual_images,
        reading_written FROM backfill WHERE state = 'pending' AND next_at <= ?
      ORDER BY rowid LIMIT 1`, now).toArray()[0];
    if (row) await this.backfillPage(row, now);
  }

  /**
   * 把一頁排進這次補讀。之前補過的頁面也重讀（2026-11-30：改了讀取方式後要能全部重來）：
   * 刪掉舊列再新增，rowid 變大才算進這次的進度；讀過的逐字稿與畫面描述沿用，不重新下載、不重複寫進頁面。
   * 這次已經排進來的頁面（rowid 比這次開始時大）不動。
   */
  listBackfillPage(id: string): void {
    const { host } = this;
    const old = host.sql.exec<Omit<BackfillRow, "page_id" | "attempts"> & { rowid: number }>(`SELECT rowid, understand_state,
        transcript, transcript_seconds, visual, visual_images, reading_written FROM backfill WHERE page_id = ?`, id).toArray()[0];
    if (old && old.rowid <= host.store.meta("backfill_rowid")) {
      // rowid 要先算好：刪掉的若是最大的一列，SQLite 會把同一個 rowid 再發一次，這頁就算不進這次的進度。
      const rowid = host.sql.exec<CountRow>("SELECT max(rowid) + 1 AS n FROM backfill").one().n;
      host.sql.exec("DELETE FROM backfill WHERE page_id = ?", id);
      host.sql.exec(`INSERT INTO backfill (rowid, page_id, understand_state, transcript, transcript_seconds, visual, visual_images,
          reading_written) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, rowid, id, old.understand_state, old.transcript,
      old.transcript_seconds, old.visual, old.visual_images, old.reading_written);
      return;
    }
    host.sql.exec("INSERT OR IGNORE INTO backfill (page_id) VALUES (?)", id);
  }

  /** 列出一批待整理的頁面；失敗時退避，連續失敗 CLASSIFY_MAX_ATTEMPTS 次就停止列出。 */
  async backfillList(now: number): Promise<void> {
    const { host } = this;
    const { store } = host;
    try {
      const { ids, next } = await host.notion.inboxPages(store.metaText("backfill_cursor") || null);
      host.storage.transactionSync(() => {
        for (const id of ids) this.listBackfillPage(id);
        store.setMeta("backfill_cursor", next ?? "");
        store.setMeta("backfill_listing", next ? 1 : 0);
        store.setMeta("backfill_list_attempts", 0);
      });
      log("INFO", "backfill_listed", { count: ids.length });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const attempt = store.meta("backfill_list_attempts") + 1;
      store.setMeta("backfill_list_attempts", attempt);
      if (error.status === 429) store.setMeta("notion_pause", now + (error.retryAfter ?? retryDelay(attempt)));
      if (attempt >= CLASSIFY_MAX_ATTEMPTS) store.setMeta("backfill_listing", 0);
      else store.setMeta("backfill_list_at", now + Math.max(60, retryDelay(attempt + 4)));
      log(attempt >= CLASSIFY_MAX_ATTEMPTS ? "ERROR" : "WARN", "backfill_list_failed", { status: error.status, attempt });
    }
  }

  /**
   * 補讀一頁。DO 有來源的頁面（新版 Bot 建立，或舊頁後來又被分享）重新排入一般分類，人工分類過的也重新判斷；
   * 附件與網址影片沒讀過的會在分類時補讀，讀過的不重讀。
   * 舊 Bot 建立的頁面：重讀頁面欄位 → 抓網頁標題與簡介 → X 貼文與 IG Reels 的影片轉逐字稿 → 模型分類 → 寫回。
   * 人工補充原樣當備註（保留網址，那常是工具的連結）。舊頁轉傳的檔案不讀：DO 裡沒有它們的 Telegram 檔案。
   */
  async backfillPage(row: BackfillRow, now: number): Promise<void> {
    const { host } = this;
    const { reading } = host;
    const attempt = row.attempts + 1;
    host.sql.exec("UPDATE backfill SET attempts = ? WHERE page_id = ?", attempt, row.page_id);
    const finish = (state: string, reason: string | null = null, nextAt = 0): void => {
      host.sql.exec("UPDATE backfill SET state = ?, reason = ?, next_at = ? WHERE page_id = ?", state, reason, nextAt, row.page_id);
    };
    const known = host.sql.exec<{ key: string }>("SELECT key FROM sources WHERE notion_page_id = ? LIMIT 1", row.page_id)
      .toArray()[0];
    if (known) {
      host.storage.transactionSync(() => {
        host.sql.exec(`UPDATE sources SET classify_state = 'pending', classify_attempts = 0, classify_next_at = ?,
            classify_reason = 'backfill', classify_force = 1 WHERE key = ?`, now, known.key);
        finish("done", "requeued");
      });
      return;
    }
    let step = "notion_page";
    try {
      let page: PageFields;
      try {
        page = await host.notion.pageFields(row.page_id);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return finish("skipped", "missing");
        throw error;
      }
      if (page.gone || page.status !== STATUS_NEW) return finish("skipped", "not_needed");
      const url = page.originalUrl || page.url;
      const notes = page.supplement.trim().slice(0, 1500);
      if (!url && !notes) return finish("skipped", "nothing_to_read");
      step = "notion_schema";
      const schema = await host.notion.classificationSchema();
      if (schema.missing.length) {
        log("ERROR", "classify_fields_missing", { count: schema.missing.length });
        return finish("blocked", "notion_fields_missing");
      }
      let meta: LinkMeta | null = null;
      const items: ReadingItem[] = [];
      if (url) {
        step = "meta";
        meta = await host.fetchMeta(url);
        const video = meta?.video;
        if (video && host.reader) {
          step = "read_link";
          const item: ReadingItem = { ...row, id: `backfill:${row.page_id}`, read_kind: video.gif ? "gif" : "video",
            attachment_seconds: video.seconds };
          if (!item.understand_state) await reading.readAndStore(item, attempt, () => reading.readLinkVideo(item, video));
          items.push(item);
          step = "notion_reading";
          await reading.writeReadings(row.page_id, items);
        }
        step = "notion_reading";
        await reading.writeLinkReading(row.page_id, row.page_id, meta);
      }
      step = "model";
      const { result, model } = await host.classify.runClassifier({ url: url || NO_URL, notes, meta, schema, items });
      const read = readingParts(items);
      const unread = unreadNote(items);
      let scope = url ? readingScope({ note: "", meta }).replace(/^網址/u, notes ? "網址＋人工補充" : "網址") : "人工補充";
      if (read) scope += `＋${read}`;
      if (unread) scope += `（${unread}）`;
      step = "notion_write";
      await host.classify.writeResult(row.page_id, { result, scope, model, now, meta, url });
      finish("done");
      log("INFO", "backfilled", { attempt });
    } catch (error) {
      const { state, reason, nextAt, uncounted } = host.classify.classifyFailure(error, { attempt, step, now, event: "backfill" });
      finish(state, reason, nextAt);
      if (uncounted) host.sql.exec("UPDATE backfill SET attempts = ? WHERE page_id = ?", attempt - 1, row.page_id);
    }
  }

  /** 下一頁補讀何時到期（呼叫端已確認分類可以進行）：還在列出頁面時看下一次列出的時間。 */
  wakeAt(_now: number): number[] {
    const { host } = this;
    const backfill = host.store.meta("backfill_listing") ? host.store.meta("backfill_list_at")
      : host.sql.exec<AtRow>("SELECT min(next_at) AS at FROM backfill WHERE state = 'pending'").one().at;
    return backfill === null ? [] : [Math.max(backfill, host.store.pausedUntil("notion_pause"))];
  }
}
