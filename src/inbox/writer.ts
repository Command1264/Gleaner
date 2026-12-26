// 寫入 Notion 收件匣：查頁 → 建頁或追加 → 讀回確認（架構第 1 節 #3～#5；issue #53 從 InboxDO 拆出）。
import { noteText } from "../core/classify.ts";
import { MAX_NOTION_FILE_BYTES, MAX_TELEGRAM_DOWNLOAD_BYTES } from "../core/message.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import { isQuotaError } from "../quota-fallback.ts";
import type { InboxHost, ReadyEvent } from "./host.ts";
import { type AtRow, MAX_ATTEMPTS, MISCONFIGURED_RETRY_SECONDS, NEXT_EVENT_SQL, READY_SQL, retryDelay } from "./store.ts";

// 每次 alarm 最多處理的事件數；每個事件約 4～6 個 Notion 請求，加上回覆，合計低於 Workers Free 的 50 個 subrequest。
// 有附件的事件多出 getFile、下載與兩個上傳請求，算兩個名額。
export const EVENTS_PER_RUN = 4;
// Notion 規定上傳後 1 小時內要附加；超過 50 分鐘還沒寫成就重新上傳。
export const UPLOAD_REUSE_SECONDS = 50 * 60;
const SKIPPED_ATTACHMENTS = new Set(["too_large", "too_large_telegram", "unavailable", "rejected"]);
// Telegram 的附件下載連續失敗這麼多次，就記為無法取得、分享照常寫入（退避後約 1 小時）。
export const TELEGRAM_FILE_ATTEMPTS = 6;
// Notion 整體不能用（權杖失效 401、收件匣不見或沒權限 403／404）時，整個佇列暫停，隔這麼久自動再試。
export const NOTION_DOWN_RECHECK_SECONDS = 600;
const NOTION_DOWN = new Set([401, 403, 404]);

/** /status 用的 Notion 健康檢查結果（notionHealth）。 */
export type NotionHealth =
  | { state: "missing" | "ok" | "unauthorized" | "not_found" | "forbidden" | "unreachable" }
  | { state: "rate_limited"; seconds: number };

// Notion 拒絕這個上傳的檔案：4xx，但不是連線問題（401／403／404）或暫時性錯誤（408／409／429）。
function uploadRejected(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 403, 404, 408, 409, 429].includes(status);
}

export class Writer {
  private readonly host: InboxHost;
  /** 同一時間只有一個 work() 在寫（alarm 與收到分享時的立刻寫入共用，#86 第二段）：寫入前沒有先佔住事件。 */
  private chain: Promise<unknown> = Promise.resolve();

  /** 依序執行：前一個 work() 結束才開始下一個，同一個事件不會被兩邊同時寫。 */
  locked(): Promise<number> {
    const run = this.chain.then(() => this.work());
    this.chain = run.catch(() => undefined);
    return run;
  }

  constructor(host: InboxHost) {
    this.host = host;
  }

  notionReady(): boolean {
    return Boolean(this.host.notion.token && this.host.notion.source);
  }

  /**
   * 處理一個到期的事件：查頁 → 建頁或追加 → 讀回確認（架構第 1 節 #3～#5）。
   * 寫入前先把狀態存成 uncertain；寫入結果不明時只查證、不重寫。回傳用掉的名額，0 代表沒有可處理的事件。
   */
  async work(): Promise<number> {
    const { host } = this;
    const { store } = host;
    const now = host.clock();
    if (store.pausedUntil("notion_pause") > now) return 0;
    if (!this.notionReady()) {
      log("ERROR", "notion_misconfigured");
      return 0;
    }
    const e = host.sql.exec<ReadyEvent>(READY_SQL, now).toArray()[0];
    if (!e) return 0;

    const attempt = e.attempts + 1;
    const cost = e.attachment_kind ? 2 : 1;
    host.sql.exec("UPDATE events SET attempts = ? WHERE id = ?", attempt, e.id);
    let page = e.notion_page_id;
    // 0：沒有舊頁；1：舊頁在垃圾桶；2：讀不到舊頁（已永久刪除，或移到沒有權限的地方，API 分不出來）。
    let priorRemoved = e.prior_page_removed;
    let writing = false;
    try {
      const pageState = page ? await host.notion.pageState(page) : "live";
      // 舊頁面已經不在、這次寫進新頁面（上一次嘗試已清掉頁面 ID 的重試也算）：新頁面上沒有分類，done 要判斷是否重新分類。
      const replaced = pageState !== "live" || (!page && priorRemoved > 0);
      if (pageState !== "live") {
        // 收件匣頁面已整理成卡片並刪除，或已不在收件匣：之後開新頁並註明（架構 3.5 刪除規則第 3 點）。
        priorRemoved = pageState === "removed" ? 1 : 2;
        host.sql.exec("UPDATE sources SET notion_page_id = NULL, prior_page_removed = ? WHERE key = ?",
          priorRemoved, e.source_key);
        page = null;
      }
      if (!page) {
        page = await host.notion.find(e.source_key);
        if (page) this.savePage(e.source_key, page);
      }
      if (page && (await host.notion.hasEvent(page, e.id))) {
        this.done(e, page, replaced);
        log("INFO", "event_confirmed", { attempt });
        return cost;
      }
      if (e.state === "uncertain") {
        const state = attempt >= MAX_ATTEMPTS ? "review" : "uncertain";
        this.change(e.id, state, now + retryDelay(attempt), "write_unconfirmed");
        log("WARN", "event_unconfirmed", { attempt });
        return cost;
      }
      // 附件先下載、上傳到 Notion（上傳不寫進收件匣，失敗可以重來），再和事件一起寫入。
      await this.prepareAttachment(e, attempt);
      // 任何非冪等的寫入之前，先把 uncertain 存下來；中途當掉也只會查證，不會重寫。
      this.change(e.id, "uncertain", now + 30, "write_in_flight");
      writing = true;
      if (page) {
        await host.notion.append(page, e);
      } else {
        page = await host.notion.create(e, { priorPageRemoved: priorRemoved });
        this.savePage(e.source_key, page);
      }
      if (await host.notion.hasEvent(page, e.id)) {
        this.done(e, page, replaced);
        log("INFO", "event_written", { attempt });
      } else {
        this.change(e.id, "uncertain", now + retryDelay(attempt), "readback_missing");
        log("WARN", "event_readback_missing", { attempt });
      }
    } catch (caught) {
      // 程式錯誤（不是 ApiError，例如資料格式出乎意料）：當成結果不明的暫時失敗，這個事件退避重試、用完次數轉人工檢查。
      // 直接丟出的話事件的 next_at 不變，每次 alarm 都卡在同一個事件，回覆、分類都做不到（#93）。資料庫額度用完照舊丟出。
      if (!(caught instanceof ApiError) && isQuotaError(caught)) throw caught;
      if (!(caught instanceof ApiError)) log("ERROR", "event_internal_error", { attempt, state: String((caught as { name?: unknown } | null)?.name ?? "error").slice(0, 60) });
      const error = caught instanceof ApiError ? caught : new ApiError("internal_error", 0);
      if (NOTION_DOWN.has(error.status)) {
        // 權杖失效、收件匣不見或沒有權限：問題在整個 Notion 連線，不是這個事件。不算失敗、不轉人工檢查，
        // 暫停整個佇列，每隔一段時間自動再試；修好之後（或 /status 檢查到恢復）就會繼續。
        // 4xx 代表 Notion 拒絕、沒有寫入，所以寫入中的事件可以回到 pending。
        const state = e.state === "uncertain" ? "uncertain" : "pending";
        host.sql.exec("UPDATE events SET state = ?, attempts = ?, next_at = ?, reason = ? WHERE id = ?",
          state, attempt - 1, now, "notion_unavailable", e.id);
        store.setMeta("notion_down", error.status);
        store.setMeta("notion_pause", now + NOTION_DOWN_RECHECK_SECONDS);
        log("WARN", "notion_unavailable", { status: error.status });
        return 0;
      }
      // 4xx（408 除外）代表 Notion 明確拒絕、沒有寫入，可以安全地之後重寫；其他錯誤在寫入途中都算結果不明。
      const knownRejected = error.status >= 400 && error.status < 500 && error.status !== 408;
      const transient = [0, 408, 409, 429, 529].includes(error.status) || error.status >= 500;
      if (writing && knownRejected && !transient && e.upload_id) {
        // 可能是附件區塊被 Notion 拒絕（4xx 代表沒有寫入）：附件標成不接受、清掉上傳，下次只寫文字。
        host.sql.exec(`UPDATE events SET attachment_state = 'rejected', upload_id = NULL, uploaded_at = 0,
            state = 'pending', next_at = ?, reason = 'attachment_rejected' WHERE id = ?`, now + retryDelay(1), e.id);
        log("WARN", "attachment_rejected", { status: error.status, attempt });
        return cost;
      }
      let state = (writing && !knownRejected) || e.state === "uncertain" ? "uncertain" : transient ? "pending" : "blocked";
      if (attempt >= MAX_ATTEMPTS) state = state === "uncertain" ? "review" : "blocked";
      const delay = error.retryAfter ?? retryDelay(attempt);
      this.change(e.id, state, now + delay, error.code);
      // 速率限制適用於整個連線，不只這個事件。
      if (error.status === 429 || error.status === 529) store.setMeta("notion_pause", now + delay);
      log("WARN", "event_failed", { status: error.status, state, attempt });
    }
    return cost;
  }

  /**
   * 準備事件的附件：太大的只記原因；其餘經 Telegram 下載、上傳到 Notion，把上傳 ID 存進事件。
   * 已上傳且還在 Notion 的 1 小時期限內就沿用。Telegram 明確拒絕（400／404）記為無法取得，分享照常寫入；
   * Telegram 其他錯誤丟出暫時性錯誤，事件之後重試。Notion 上傳的錯誤照常丟給 work()。會直接更新 e。
   */
  async prepareAttachment(e: ReadyEvent, attempt = 1): Promise<void> {
    const { host } = this;
    if (!e.attachment_kind || SKIPPED_ATTACHMENTS.has(e.attachment_state ?? "")) return;
    const now = host.clock();
    if (e.attachment_state === "uploaded" && e.upload_id && now - e.uploaded_at < UPLOAD_REUSE_SECONDS) return;
    const tooLarge = (bytes: number): string | null => (bytes > MAX_TELEGRAM_DOWNLOAD_BYTES ? "too_large_telegram"
      : bytes > MAX_NOTION_FILE_BYTES ? "too_large" : null);
    let size = e.attachment_size;
    let state = tooLarge(size ?? 0);
    let upload: string | null = null;
    if (!state) {
      let bytes: Uint8Array | null = null;
      try {
        const file = await host.files.getFile(e.file_id);
        size = file.size ?? size;
        state = tooLarge(size ?? 0);
        if (!state) bytes = await host.files.download(file.path, MAX_NOTION_FILE_BYTES);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.code === "file_too_large") state = "too_large";
        else if (error.status === 400 || error.status === 404) state = "unavailable";
        // Telegram 一直失敗時不讓附件卡住整則分享：重試幾次後記為無法取得，分享照常寫入。
        else if (attempt >= TELEGRAM_FILE_ATTEMPTS) state = "unavailable";
        // Telegram 的暫時性錯誤不能當成 Notion 的錯誤（會誤停整個 Notion 佇列），改成一般的暫時性錯誤。
        else throw new ApiError("telegram_file_error", 503, error.retryAfter);
      }
      if (bytes) {
        size = bytes.byteLength;
        try {
          upload = await host.notion.upload({ name: e.attachment_name ?? "file", mime: e.attachment_mime, bytes });
          state = "uploaded";
        } catch (error) {
          // Notion 明確拒絕這個檔案（不支援的類型、太大等 4xx）：記下原因，分享照常寫入，不讓整則分享卡住。
          // 401／403／404 是整個 Notion 連線的問題，408／409／429 是暫時性錯誤，照常交給 work() 處理。
          if (!(error instanceof ApiError) || !uploadRejected(error.status)) throw error;
          state = "rejected";
        }
      }
    }
    const uploadedAt = upload ? now : 0;
    host.sql.exec("UPDATE events SET attachment_state = ?, upload_id = ?, uploaded_at = ?, attachment_size = ? WHERE id = ?",
      state, upload, uploadedAt, size ?? null, e.id);
    Object.assign(e, { attachment_state: state, upload_id: upload, uploaded_at: uploadedAt, attachment_size: size });
    log("INFO", "attachment_prepared", { state });
  }

  change(id: string, state: string, nextAt: number, reason: string | null = null): void {
    this.host.sql.exec("UPDATE events SET state = ?, next_at = ?, reason = ? WHERE id = ?", state, nextAt, reason, id);
    if (state === "done") this.host.replies.touchEvent(id);
  }

  savePage(key: string, page: string): void {
    this.host.sql.exec("UPDATE sources SET notion_page_id = ? WHERE key = ?", page, key);
  }

  /** replaced：舊收件匣頁面已經不在，這次寫進的是新頁面。 */
  done(event: Pick<ReadyEvent, "id" | "source_key" | "raw_text">, page: string, replaced = false): void {
    const { host } = this;
    host.storage.transactionSync(() => {
      this.savePage(event.source_key, page);
      // 舊頁面已經不在、這次寫進新頁面：按過「復原」的來源當成新的分享（2026-12-21 使用者決定），下面照常排入分類。
      if (replaced) host.organize.forgetUndone(event.source_key);
      // 之前自動整理過、舊頁面已刪除，這次寫進新頁面：排入併入（單純轉傳不會重新分類，ADR 0005）。
      host.organize.enqueueReshare(event.source_key);
      this.change(event.id, "done", 0);
      host.store.setMeta("last_written_at", host.clock());
      host.store.setMeta("notion_down", 0);
      // 排入分類：從沒分類過的來源，或這次分享帶了新備註（網址以外的文字）。單純轉傳不重新分類。
      // 例外：舊頁面已經不在、這個來源也沒排進併入（從沒變成卡片，例如自動整理打開前分享過）時，新頁面是空白的，
      // 不重新分類就一直停在「待整理」、也不會整理成卡片（2026-12-21 驗收）；自動整理關著時也讓新頁面有分類。按過「復原」的來源上面已清掉紀錄。
      if (host.classifier) {
        host.sql.exec(`UPDATE sources SET classify_state = 'pending', classify_attempts = 0, classify_next_at = ?,
            classify_reason = NULL WHERE key = ? AND (classify_state IS NULL OR ?
              OR (? AND classify_state != 'pending' AND organize_state IS NOT 'pending'))`,
        host.clock(), event.source_key, noteText(event.raw_text) ? 1 : 0, replaced ? 1 : 0);
      }
    });
  }

  /**
   * 讀一次收件匣設定，判斷 Notion 能不能用。不寫入；限流中就不再打擾 Notion。
   * 佇列因為 Notion 整體不能用而暫停時照樣檢查：已經恢復就解除暫停，不必等下一次自動重試。
   */
  async notionHealth(): Promise<NotionHealth> {
    const { host } = this;
    const { store } = host;
    const now = host.clock();
    if (!this.notionReady()) return { state: "missing" };
    const down = store.meta("notion_down");
    const paused = store.pausedUntil("notion_pause") - now;
    if (paused > 0 && !down) return { state: "rate_limited", seconds: paused };
    try {
      await host.notion.probe();
      if (down) {
        store.setMeta("notion_down", 0);
        store.setMeta("notion_pause", 0);
        log("INFO", "notion_recovered", { status: down });
      }
      return { state: "ok" };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      log("WARN", "notion_probe_failed", { status: error.status });
      if (error.status === 401) return { state: "unauthorized" };
      // 400：ID 的格式不對（例如貼錯欄位，#194）；和找不到一樣請使用者檢查設定。403 是沒有權限（#224）。
      if (error.status === 403) return { state: "forbidden" };
      if (error.status === 400 || error.status === 404) return { state: "not_found" };
      if (error.status === 429) {
        const seconds = error.retryAfter ?? 60;
        store.setMeta("notion_pause", now + seconds);
        return { state: "rate_limited", seconds };
      }
      return { state: "unreachable" };
    }
  }

  /** 下一個輪得到的事件何時到期；Notion 設定缺漏時隔一段時間再檢查。 */
  wakeAt(now: number): number[] {
    const { host } = this;
    const event = host.sql.exec<AtRow>(NEXT_EVENT_SQL).one().at;
    if (event === null) return [];
    return [this.notionReady() ? Math.max(event, host.store.pausedUntil("notion_pause")) : now + MISCONFIGURED_RETRY_SECONDS];
  }
}
