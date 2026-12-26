// 卡片的完整副本（ADR 0011 第 2 步之 1，#308）：存在 VaultDO 的 SQLite，內容來自 Notion。
// 和匯出用的 vault_cards 分開：匯出的副本不含逐字稿、太長會截斷，Notion 刪掉卡片時也跟著刪。
// Gleaner 自己的修改另外直接寫進 card_direct（第 2 步之 2），不經過 Notion，也不會動到從 Notion 讀來的 card_copies。
// 匯出都做完才輪到這裡，一步存幾張短的卡片，或讀一張長卡片的一段；這裡失敗只影響完整副本，不影響匯出與搜尋。
import { ApiError, backoff } from "./http.ts";
import { log } from "./log.ts";
import { type CardCopy, type CopyWork, addChildren, copyProps } from "./core/card-copy.ts";
import { type CardOp, applyOp } from "./core/card-write.ts";
import { CARD_CHECK_SCHEMA, CardCheck, type CheckStats } from "./card-check.ts";
import type { NotionCards } from "./notion-cards.ts";

/** 一步最多呼叫 Notion 幾次（每次間隔 0.4 秒）：剛存好的卡片在等更新時，最多等這一步做完。 */
export const COPY_CALLS = 8;
/** 剩不到這麼多次呼叫就不開始下一張，免得常常存讀到一半的內容（一般卡片要 4～6 次：頁面、內文，來源、細節、逐字稿的子區塊各一次）。 */
const COPY_CARD_CALLS = 3;
/** 同一張卡片失敗幾次就停下來，等卡片下次更新再試。 */
export const COPY_MAX_ATTEMPTS = 5;
/** Notion 刪掉的卡片，副本再留多久才清除（秒；2026-12-22 使用者決定）。 */
export const COPY_KEEP_SECONDS = 30 * 86400;
const CHECK_EVERY_SECONDS = 86400;
const MAX_BACKOFF_SECONDS = 3600;
/** SQLite 一列最多 2 MB（官方上限），留一點給其他欄位。 */
const MAX_COPY_BYTES = 1_900_000;

/**
 * card_copies：完整副本（data 是 CardCopy 的 JSON，放最後一欄：SQLite 讀前面的欄位才不用走過整份內容）；
 * edited 是存的時候 Notion 的最後編輯時間；deleted_at 是 Notion 刪掉的時間，還在時是 NULL。
 * card_copy_queue：等著存的卡片；next_at 是 NULL 表示失敗太多次停下來了，work 是讀到一半的內容（CopyWork 的 JSON）。
 * card_direct：Gleaner 直接寫入的內容（CardCopy 的 JSON），只有 Gleaner 改過的卡片才有；seq 是套用到第幾筆修改，
 * stale 是 1 表示有修改套不上去，內容停在那之前，等更新的完整副本存好、下次再改時從那一份重新開始。
 */
export const CARD_STORE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS card_copies (page_id TEXT PRIMARY KEY, edited TEXT NOT NULL, stored_at REAL NOT NULL, deleted_at REAL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS card_copy_queue (page_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, next_at REAL DEFAULT 0, work TEXT);
  CREATE TABLE IF NOT EXISTS card_direct (page_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL, deleted_at REAL, data TEXT NOT NULL);${CARD_CHECK_SCHEMA}`;

/** InboxDO 送來的一次修改；seq 只增加，同一筆可能送來不只一次。 */
export interface CardWrite { seq: number; card: string; op: CardOp }

/** /status 的完整副本張數；waiting 不含失敗後停下來的；checks 是和直接寫入的內容比對的結果。 */
export interface CopyStats { cards: number; waiting: number; failed: number; checks?: CheckStats }

interface Host {
  sql: Pick<SqlStorage, "exec">;
  notion: Pick<NotionCards, "page" | "childrenPage" | "botId">;
  clock: () => number;
  meta(key: string): string | null;
  setMeta(key: string, value: unknown): void;
}

/** 這張卡片自己的問題（不是 Notion 整個不能用）：只算這張失敗，其他卡片照常。權杖無效（401、403）每張都一樣，算整體。 */
function cardProblem(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 ? error.code !== "network" : error.status < 500 && ![401, 403, 408, 409, 429].includes(error.status);
}

export class CardStore {
  /** 管理畫面的「卡片完整副本」（GLEANER_CARD_STORE）。 */
  on = false;
  /** 直接寫入的內容和 Notion 的比對。 */
  readonly checks: CardCheck;
  private readonly host: Host;

  constructor(host: Host) {
    this.host = host;
    this.checks = new CardCheck(host);
  }

  /** 卡片匯出了（內容可能改過）：排入重存，讀到一半的丟掉重讀。 */
  enqueue(id: string): void {
    if (!this.on) return;
    this.host.sql.exec(`INSERT INTO card_copy_queue (page_id) VALUES (?)
      ON CONFLICT(page_id) DO UPDATE SET attempts = 0, next_at = 0, work = NULL`, id);
  }

  /** Notion 刪掉了這張卡片：副本留著，記下時間。關著時也要記，已經存的副本才會照期限清除。 */
  markDeleted(id: string): void {
    this.host.sql.exec("DELETE FROM card_copy_queue WHERE page_id = ?", id);
    this.host.sql.exec("UPDATE card_copies SET deleted_at = ? WHERE page_id = ? AND deleted_at IS NULL", this.host.clock(), id);
  }

  /** 匯出要從頭來過（換了金鑰、資料夾或卡片資料庫）：先全部當成刪除，還在的卡片重新匯出後會再存一次。 */
  markAllDeleted(): void {
    this.host.sql.exec("DELETE FROM card_copy_queue");
    this.host.sql.exec("UPDATE card_copies SET deleted_at = ? WHERE deleted_at IS NULL", this.host.clock());
  }

  /** 開關變了：清掉還沒存的，並馬上核對一次（剛打開時會把已經匯出的卡片都排入）。 */
  prepare(): void {
    const { host } = this;
    if ((host.meta("copies_on") === "1") === this.on) return;
    host.sql.exec("DELETE FROM card_copy_queue");
    // 關著的期間沒有記修改，直接寫入的內容接不起來：清掉，之後從完整副本重新開始。
    host.sql.exec("DELETE FROM card_direct");
    this.checks.clear();
    host.setMeta("copies_checked_at", 0);
    host.setMeta("copies_on", this.on ? 1 : 0);
  }

  /**
   * 每天一次和匯出的卡片核對：漏掉的刪除補記、過期的副本清掉、沒存到最新內容的卡片排入
   * （剛打開、關掉期間改過，或曾經回退到沒有這個功能的版本）。
   */
  private reconcile(now: number): void {
    const { host } = this;
    if (now - Number(host.meta("copies_checked_at") ?? 0) < CHECK_EVERY_SECONDS) return;
    host.setMeta("copies_checked_at", now);
    // 匯出剛從頭來過、還沒重新掃描時一張都沒有：不能當成全部刪掉了。
    if (!host.sql.exec("SELECT 1 FROM vault_cards LIMIT 1").toArray().length) return;
    host.sql.exec("UPDATE card_copies SET deleted_at = ? WHERE deleted_at IS NULL AND page_id NOT IN (SELECT page_id FROM vault_cards)", now);
    host.sql.exec("DELETE FROM card_copies WHERE deleted_at <= ? AND page_id NOT IN (SELECT page_id FROM vault_cards)", now - COPY_KEEP_SECONDS);
    host.sql.exec("DELETE FROM card_direct WHERE updated_at <= ? AND page_id NOT IN (SELECT page_id FROM card_copies)", now - COPY_KEEP_SECONDS);
    if (!this.on) return;
    host.sql.exec(`INSERT OR IGNORE INTO card_copy_queue (page_id) SELECT v.page_id FROM vault_cards v LEFT JOIN card_copies c ON c.page_id = v.page_id
      WHERE v.state != 'delete' AND (c.page_id IS NULL OR c.deleted_at IS NOT NULL OR v.edited != c.edited)`);
    this.checks.daily();
  }

  /** 依序套用 Gleaner 直接寫入的修改（呼叫端包成一個 transaction）。套不上去的不丟錯：完整副本照樣從 Notion 讀回來。 */
  write(writes: readonly CardWrite[]): void {
    this.prepare();
    for (const write of writes) {
      try {
        this.writeOne(write);
      } catch (error) {
        // 一筆壞的修改不能擋住後面的：當成套不上去。
        this.skipped(write, String((error as Error)?.message).slice(0, 60));
      }
    }
  }

  private writeOne({ seq, card, op }: CardWrite): void {
    const { sql } = this.host;
    const now = this.host.clock();
    const row = sql.exec<{ seq: number; stale: number; updated_at: number; data: string }>(
      "SELECT seq, stale, updated_at, data FROM card_direct WHERE page_id = ?", card).toArray()[0];
    if (row && row.seq >= seq) return;
    if (op.kind === "trash") {
      sql.exec("UPDATE card_direct SET seq = ?, updated_at = ?, deleted_at = ? WHERE page_id = ?", seq, now, now, card);
      return;
    }
    const next = applyOp(row && !row.stale ? JSON.parse(row.data) as CardCopy : this.base(card, row?.updated_at ?? 0), op);
    const data = next && JSON.stringify(next);
    if (data && new TextEncoder().encode(data).byteLength <= MAX_COPY_BYTES) {
      sql.exec(`INSERT INTO card_direct (page_id, seq, updated_at, data) VALUES (?, ?, ?, ?)
        ON CONFLICT(page_id) DO UPDATE SET seq = excluded.seq, stale = 0, updated_at = excluded.updated_at, deleted_at = NULL, data = excluded.data`,
      card, seq, now, data);
      return;
    }
    this.skipped({ seq, card, op }, data ? "too_large" : row ? "mismatch" : "no_base");
  }

  private skipped({ seq, card, op }: CardWrite, reason: string): void {
    log("WARN", "card_write_skipped", { state: op.kind, reason });
    this.host.sql.exec("UPDATE card_direct SET seq = ?, stale = 1, updated_at = ? WHERE page_id = ?", seq, this.host.clock(), card);
  }

  /** 直接寫入的起點：after 之後存的完整副本；還在等著重存的不是最新內容，不用。 */
  private base(card: string, after: number): CardCopy | null {
    const row = this.host.sql.exec<{ data: string }>(`SELECT data FROM card_copies WHERE page_id = ? AND deleted_at IS NULL AND stored_at > ?
      AND NOT EXISTS (SELECT 1 FROM card_copy_queue q WHERE q.page_id = card_copies.page_id)`, card, after).toArray()[0];
    return row ? JSON.parse(row.data) as CardCopy : null;
  }

  /** 做一小步；還有事要接著做時回傳 true。不丟錯。 */
  async step(now: number): Promise<boolean> {
    const { host } = this;
    this.prepare();
    this.reconcile(now);
    if (!this.on || Number(host.meta("copies_wait") ?? 0) > now) return false;
    // 一步存好幾張：每次喚醒都要先檢查一遍匯出工作（讀取列數隨卡片總數增加），喚醒次數要少。
    const budget = { calls: COPY_CALLS };
    let any = false;
    while (budget.calls >= COPY_CARD_CALLS) {
      const done = await this.copyNext(now, budget);
      if (done === null) return any;
      any = true;
      if (!done) break;
    }
    return any;
  }

  /** 存（或接著讀）排在最前面的一張：存好回 true，還沒讀完或失敗回 false，沒有等著的回 null。 */
  private async copyNext(now: number, budget: { calls: number }): Promise<boolean | null> {
    const { host } = this;
    const row = host.sql.exec<{ page_id: string; attempts: number; work: string | null }>(
      "SELECT page_id, attempts, work FROM card_copy_queue WHERE next_at <= ? LIMIT 1", now).toArray()[0];
    if (!row) return null;
    // 先算一次嘗試：讀到一半被平台中止（CPU 超限）時，同一張卡片不會無限重來。
    host.sql.exec("UPDATE card_copy_queue SET attempts = ?, next_at = ? WHERE page_id = ?", row.attempts + 1,
      row.attempts + 1 >= COPY_MAX_ATTEMPTS ? null : now + backoff(row.attempts, { base: 60, max: MAX_BACKOFF_SECONDS }), row.page_id);
    try {
      const work = await this.read(row.page_id, row.work, budget);
      const { todo, ...copy } = work;
      const data = JSON.stringify(todo.length ? work : copy);
      if (new TextEncoder().encode(data).byteLength > MAX_COPY_BYTES) throw new ApiError("card_too_large");
      if (todo.length) host.sql.exec("UPDATE card_copy_queue SET work = ?, attempts = ?, next_at = 0 WHERE page_id = ?", data, row.attempts, row.page_id);
      else {
        host.sql.exec(`INSERT INTO card_copies (page_id, edited, stored_at, data) VALUES (?, ?, ?, ?)
          ON CONFLICT(page_id) DO UPDATE SET edited = excluded.edited, stored_at = excluded.stored_at, deleted_at = NULL, data = excluded.data`,
        row.page_id, work.edited, now, data);
        host.sql.exec("DELETE FROM card_copy_queue WHERE page_id = ?", row.page_id);
        // 比對要解析兩份內容：這一步就到這裡，不再接著存下一張。
        if (await this.checks.compare(row.page_id, now)) budget.calls = 0;
      }
      if (Number(host.meta("copies_fails") ?? 0)) host.setMeta("copies_fails", 0);
      return todo.length === 0;
    } catch (error) {
      this.failed(row, error, now);
      return false;
    }
  }

  private failed(row: { page_id: string; attempts: number }, error: unknown, now: number): void {
    const { host } = this;
    const { status = 0, code = "error", retryAfter } = (error ?? {}) as Partial<ApiError>;
    log("WARN", "card_copy_failed", { status, state: String(code).slice(0, 60), attempt: row.attempts + 1 });
    if (cardProblem(error)) {
      // 可能是讀到一半時卡片改了（例如子區塊被刪掉）：下次從頭讀。
      host.sql.exec("UPDATE card_copy_queue SET work = NULL WHERE page_id = ?", row.page_id);
      return;
    }
    // Notion 整個不能用：這張不算失敗，全部一起等，不每秒換一張試。
    const fails = Number(host.meta("copies_fails") ?? 0) + 1;
    host.setMeta("copies_fails", fails);
    host.setMeta("copies_wait", now + Math.max(backoff(fails - 1, { base: 60, max: MAX_BACKOFF_SECONDS }), Number(retryAfter) || 0));
    host.sql.exec("UPDATE card_copy_queue SET attempts = ?, next_at = 0 WHERE page_id = ?", row.attempts, row.page_id);
  }

  /** 接著讀一張卡片，用掉 budget.calls 次為止；讀完時 todo 是空的。 */
  private async read(id: string, saved: string | null, budget: { calls: number }): Promise<CopyWork> {
    const { notion } = this.host;
    let work: CopyWork;
    if (saved) work = JSON.parse(saved) as CopyWork;
    else {
      budget.calls--;
      const page = await notion.page(id);
      if (!page) throw new ApiError("card_gone", 404);
      work = { edited: String(page.last_edited_time ?? ""), created: String(page.created_time ?? ""), editor: String(page.last_edited_by?.id ?? ""),
        props: copyProps(page.properties as Record<string, unknown>), blocks: [], todo: [{ parent: null, cursor: null }] };
    }
    while (work.todo.length && budget.calls > 0) {
      budget.calls--;
      const { parent, cursor } = work.todo[0];
      const { blocks, next } = await notion.childrenPage(parent ?? id, cursor);
      addChildren(work, blocks, next);
    }
    return work;
  }

  /** 沒有現在就能做的事時，下一次什麼時候要醒來；沒有等著的卡片時是 null。 */
  wakeAt(): number | null {
    if (!this.on) return null;
    const at = this.host.sql.exec<{ at: number | null }>("SELECT min(next_at) AS at FROM card_copy_queue").one().at;
    return at === null ? null : Math.max(at, Number(this.host.meta("copies_wait") ?? 0));
  }

  /** 關著時回 null。 */
  stats(): CopyStats | null {
    if (!this.on) return null;
    const count = (sql: string): number => this.host.sql.exec<{ n: number }>(sql).one().n;
    return { cards: count("SELECT count(*) AS n FROM card_copies WHERE deleted_at IS NULL"),
      waiting: count("SELECT count(*) AS n FROM card_copy_queue WHERE next_at IS NOT NULL"),
      failed: count("SELECT count(*) AS n FROM card_copy_queue WHERE next_at IS NULL"),
      checks: this.checks.stats() };
  }
}
