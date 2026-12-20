// 分類樹的改名、合併、刪除（#133 第 2c 步，2026-12-10 使用者同意 Q17～Q23）。InboxDO 這一側：
// 1. 送出修改時（同步）：同時只能有一個在跑（Q21）；先在 Notion 加新名稱的選項，成功才把分類樹存成新版本（Q20 第 1、2 步），
//    再記一筆工作。之後新進來的分享就用新名稱分類。
// 2. 背景（每次 alarm 一小步，維持在 Workers Free 每次 50 個 subrequest 以內）：
//    找出用到舊名稱的頁面 → 逐頁讀、改、讀回確認（記下原本的值）→ 再找一次，有漏的就再改（最多 MAX_ROUNDS 輪）
//    → 確認沒有頁面還用舊名稱，才移除舊選項（Q20：移除選項只會把值藏起來，所以一定要先改值）。
//    卡片資料庫改「分類」「標籤」，收件匣只改「分類」（收件匣的標籤不是分類樹的標籤，Q19）。
// 3. 做完發一則靜音通知，附「全部復原」（7 天內，Q22）：加回舊選項、分類樹改回去，Notion 上還是這次改的值的頁面改回原本的值，
//    之後又改過的不動；改名新增的選項沒有頁面在用時移除。之後又有修改動到同一個名稱時不能復原。
import { type CommandButton, type CommandPress, taxonomyUndoButton } from "../core/command-buttons.ts";
import { type Relabel, type TaxonomyEdit, type TaxonomyUndo, adoptValues, applyTaxonomyEdit, applyTaxonomyUndo, relabelValues }
  from "../core/taxonomy.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";
import { retryDelay, statusOf } from "./store.ts";
import type { TaxonomyStore } from "./taxonomy.ts";

/** 一頁的分類與標籤。 */
export interface PageLabels { category: string; tags: string[] }

/** 改名、合併、刪除會用到的 Notion 資料庫操作（src/notion.ts 的 Notion，收件匣與卡片資料庫都有）。 */
export interface TaxonomyDb {
  addOptions(property: string, names: readonly string[]): Promise<string[]>;
  removeOption(property: string, name: string): Promise<boolean>;
  pagesWithOption(property: string, type: "select" | "multi_select", name: string, cursor: string | null):
    Promise<{ ids: string[]; next: string | null }>;
  pageLabels(page: string): Promise<PageLabels | null>;
  setPageLabels(page: string, labels: PageLabels, options: { withTags: boolean }): Promise<void>;
  /** 欄位目前的選項（ID 與名稱）：跟上使用者在 Notion 畫面裡改的名稱（第 2d 步，taxonomy-sync.ts）。 */
  optionList(properties: readonly string[]): Promise<Record<string, Array<{ id: string; name: string }>>>;
}

type DbName = "inbox" | "cards";

/**
 * 每次 alarm 最多改幾頁：每頁讀、寫、讀回 3 個請求，加上找頁面的查詢與通知約 17 個，和同一次 alarm 的其他工作
 * 合起來維持在 Workers Free 每次 50 個 subrequest 以內。
 */
export const PAGES_PER_STEP = 5;
/** 改完再找一次還有漏的，最多重來幾輪；還有就停下來，舊選項留著（Q20）。 */
export const MAX_ROUNDS = 3;
/** 「全部復原」的期限（Q22，和稽核一樣）。 */
export const UNDO_DAYS = 7;
/** 一步失敗（Notion 暫時失敗）後等幾秒再試，不每秒重試。 */
export const RETRY_SECONDS = 60;
const RETRY_KEY = "taxonomy_job_retry";

/** 工作的階段。前四個是正在跑（Q21：這時不接受新的改名、合併或刪除）。 */
type Phase = "collect" | "apply" | "remove" | "undo" | "undo-apply" | "undo-remove"
  | "done" | "incomplete" | "undone" | "undo-incomplete";
const ACTIVE: readonly Phase[] = ["collect", "apply", "remove", "undo", "undo-apply", "undo-remove"];

type JobRow = {
  id: number; edit: string; relabel: string; undo: string; added: string; phase: Phase; cursor: string | null; rounds: number;
  source: string; at: number; finished_at: number | null; notice: string | null; notice_id: number | null; undo_saved: number;
  message: string | null; scope: DbName | null;
};
type PageRow = { db: DbName; page_id: string; before: string | null; after: string | null; state: string; undo_state: string | null;
  expect: string | null };

/** 採用自動建議（#133 第 5 步）新增的分類或標籤：要改的頁面已經知道（累積到的頁面），不用找、做完也沒有舊選項要移除。 */
const isAdopt = (edit: TaxonomyEdit): edit is Extract<TaxonomyEdit, { kind: "addCategory" | "addTag" }> =>
  edit.kind === "addCategory" || edit.kind === "addTag";
/** 採用建議的標籤放在哪個分組（沒有時建在「其他」之前）。 */
export const SUGGESTED_TAG_GROUP = "自動建議";

const parse = <T>(json: string | null, fallback: T): T => {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
};
const same = (a: PageLabels, b: PageLabels): boolean =>
  a.category === b.category && a.tags.length === b.tags.length && a.tags.every((t, i) => t === b.tags[i]);

/** 給人看的修改：「把分類「A」改名為「B」」等。 */
export function describeEdit(edit: TaxonomyEdit): string {
  switch (edit.kind) {
    case "renameCategory": return `把分類「${edit.name.trim()}」改名為「${edit.to.trim()}」`;
    case "renameTag": return `把標籤「${edit.name.trim()}」改名為「${edit.to.trim()}」`;
    case "mergeCategory": return `把分類「${edit.name.trim()}」併入「${edit.into.trim()}」`;
    case "mergeTag": return `把標籤「${edit.name.trim()}」併入「${edit.into.trim()}」`;
    case "deleteTag": return `刪除標籤「${edit.name.trim()}」`;
    case "addCategory": return `新增分類「${edit.name.trim()}」`;
    case "addTag": return `新增標籤「${edit.name.trim()}」`;
    default: return `修改「${edit.name.trim()}」`;
  }
}

/** 某個欄位在哪些資料庫：分類在收件匣與卡片資料庫，標籤只在卡片資料庫。 */
const fieldOf = (r: Relabel, scope: DbName | null = null) => {
  const f = r.field === "category"
    ? { property: "分類", type: "select" as const, dbs: ["inbox", "cards"] as DbName[] }
    : { property: "標籤", type: "multi_select" as const, dbs: ["cards"] as DbName[] };
  // 跟上 Notion 改名（第 2d 步）的工作只改另一個資料庫（scope）。
  return scope ? { ...f, dbs: f.dbs.filter((d) => d === scope) } : f;
};
/** 跟上 Notion 畫面裡的改名而排的工作（第 2d 步）：分類樹已經改了，不能從這裡復原（Q28：在 Notion 再改一次名稱就好）。 */
export const NOTION_SOURCE = "notion";

export type StartResult = { done: true; message: string; job: number } | { done: false; message: string };

export class TaxonomyJobs {
  private readonly host: InboxHost;
  private readonly store: TaxonomyStore;
  private readonly dbs: () => { inbox: TaxonomyDb; cards: TaxonomyDb | null };

  constructor(host: InboxHost, store: TaxonomyStore, dbs: () => { inbox: TaxonomyDb; cards: TaxonomyDb | null }) {
    this.host = host;
    this.store = store;
    this.dbs = dbs;
  }

  private db(name: DbName): TaxonomyDb | null {
    const dbs = this.dbs();
    return name === "inbox" ? dbs.inbox : dbs.cards;
  }

  private job(id: number): JobRow | null {
    return this.host.sql.exec<JobRow>("SELECT * FROM taxonomy_jobs WHERE id = ?", id).toArray()[0] ?? null;
  }

  /** 正在跑的工作（同時最多一個）。 */
  active(): JobRow | null {
    return this.host.sql.exec<JobRow>(`SELECT * FROM taxonomy_jobs WHERE phase IN (${ACTIVE.map(() => "?").join(", ")})
      ORDER BY id LIMIT 1`, ...ACTIVE).toArray()[0] ?? null;
  }

  /** 正在跑的工作的進度（給人看）；沒有時是 null。 */
  progressText(): string | null {
    return this.progress()?.text ?? null;
  }

  /**
   * 正在跑的工作的進度：text 給人看；ratio 是完成的比例（0～1），還在找要改的頁面時是 null（管理畫面畫無限進度條）。
   * 沒有正在跑的工作時是 null。
   */
  progress(): { text: string; ratio: number | null } | null {
    const job = this.active();
    if (!job) return null;
    const what = describeEdit(parse<TaxonomyEdit>(job.edit, { kind: "deleteTag", name: "" }));
    if (job.phase === "collect" && job.rounds === 0) return { text: `正在${what}：正在找要改的頁面`, ratio: null };
    const { total, finished } = this.counts(job.id, job.phase.startsWith("undo"));
    return { text: `正在${job.phase.startsWith("undo") ? "復原" : ""}${what}：進度 ${finished}／${total}`,
      ratio: total ? finished / total : null };
  }

  private counts(id: number, undo: boolean): { total: number; finished: number } {
    const rows = this.host.sql.exec<{ state: string; undo_state: string | null }>(
      "SELECT state, undo_state FROM taxonomy_job_pages WHERE job = ?", id).toArray();
    if (undo) {
      const touched = rows.filter((r) => r.state === "done");
      return { total: touched.length, finished: touched.filter((r) => r.undo_state !== null).length };
    }
    return { total: rows.length, finished: rows.filter((r) => r.state !== "todo").length };
  }

  /**
   * 開始一次改名、合併或刪除（同步的部分）：檢查 → Notion 加新選項（讀回確認）→ 存新版本 → 記工作。
   * Notion 失敗時分類樹不變（已經加上的選項留著，下次再加同名的不會重複）。
   */
  async start(edit: TaxonomyEdit, source: string): Promise<StartResult> {
    const busy = this.progressText();
    if (busy) return { done: false, message: `還在處理上一個修改（${busy}），完成後再改` };
    if (edit.kind === "mergeTag" || edit.kind === "deleteTag" || edit.kind === "renameTag") {
      if (!this.dbs().cards) return { done: false, message: "沒有設定卡片資料庫，不能改標籤" };
    }
    const first = applyTaxonomyEdit(this.store.current(), edit);
    if (!first.ok) return { done: false, message: first.errors.join("；") };
    if (!first.relabel || !first.undo) return { done: false, message: "這個修改不用改頁面" };
    const added: Array<{ db: DbName; property: string; name: string }> = [];
    try {
      if (first.addedCategory) {
        for (const name of ["inbox", "cards"] as const) {
          const names = await this.db(name)?.addOptions("分類", [first.addedCategory]) ?? [];
          added.push(...names.map((n) => ({ db: name, property: "分類", name: n })));
        }
      }
      if (first.addedTag) {
        const names = await this.db("cards")!.addOptions("標籤", [first.addedTag]);
        added.push(...names.map((n) => ({ db: "cards" as const, property: "標籤", name: n })));
      }
    } catch (error) {
      log("WARN", "taxonomy_notion_failed", { state: statusOf(error) });
      return { done: false, message: "Notion 的選項沒有改成功，分類樹沒有改；請稍後再試" };
    }
    // 等 Notion 的期間可能又有別的修改：用最新的分類樹再套用一次，也再確認沒有別的工作開始。
    if (this.active()) return { done: false, message: "還在處理上一個修改，完成後再改" };
    const again = applyTaxonomyEdit(this.store.current(), edit);
    if (!again.ok || !again.relabel || !again.undo) return { done: false, message: again.ok ? "這個修改不用改頁面" : again.errors.join("；") };
    const saved = this.store.save(again.taxonomy, source);
    if (!saved.ok) return { done: false, message: saved.errors.join("；") };
    const id = this.host.sql.exec<{ id: number }>(`INSERT INTO taxonomy_jobs (edit, relabel, undo, added, phase, source, at)
      VALUES (?, ?, ?, ?, 'collect', ?, ?) RETURNING id`, JSON.stringify(edit), JSON.stringify(again.relabel),
      JSON.stringify(again.undo), JSON.stringify(added), source, this.host.clock()).one().id;
    log("INFO", "taxonomy_job_started", { job: id, kind: edit.kind, version: saved.id });
    return { done: true, job: id,
      message: `已經${describeEdit(edit)}；正在背景逐頁修改 Notion，完成時會在 Telegram 通知妳。` };
  }

  /**
   * 採用自動建議（#133 第 5 步 Q43）：新增分類或標籤 → Notion 加選項 → 存新版本 → 記工作，直接從「改頁面」開始。
   * pages 是累積到的頁面：分類是收件匣頁面與由它們整理出的卡片（expect 是建議時的分類，之後被改過的頁面不動）；
   * 標籤是卡片（加上新標籤，原本只有「其他」時拿掉「其他」）。復原時拿掉這個分類或標籤，頁面改回原本的值。
   */
  async startAdopt(field: "category" | "tag", name: string, hint: string,
    pages: ReadonlyArray<{ db: DbName; page: string; expect: string | null }>, source: string): Promise<StartResult> {
    const busy = this.progressText();
    if (busy) return { done: false, message: `還在處理上一個修改（${busy}），完成後再新增` };
    if (field === "tag" && !this.dbs().cards) return { done: false, message: "沒有設定卡片資料庫，不能新增標籤" };
    const edit: TaxonomyEdit = field === "category" ? { kind: "addCategory", name, hint }
      : { kind: "addTag", name, guide: hint, group: SUGGESTED_TAG_GROUP };
    const first = applyTaxonomyEdit(this.store.current(), edit);
    if (!first.ok) return { done: false, message: first.errors.join("；") };
    const added: Array<{ db: DbName; property: string; name: string }> = [];
    try {
      for (const db of field === "category" ? (["inbox", "cards"] as const) : (["cards"] as const)) {
        const property = field === "category" ? "分類" : "標籤";
        const names = await this.db(db)?.addOptions(property, [name]) ?? [];
        added.push(...names.map((n) => ({ db, property, name: n })));
      }
    } catch (error) {
      log("WARN", "taxonomy_notion_failed", { state: statusOf(error) });
      return { done: false, message: "Notion 的選項沒有新增成功，分類樹沒有改；請稍後再試" };
    }
    if (this.active()) return { done: false, message: "還在處理上一個修改，完成後再新增" };
    const again = applyTaxonomyEdit(this.store.current(), edit);
    if (!again.ok) return { done: false, message: again.errors.join("；") };
    const saved = this.store.save(again.taxonomy, source);
    if (!saved.ok) return { done: false, message: saved.errors.join("；") };
    const relabel: Relabel = { field, from: "", to: name };
    const undo: TaxonomyUndo = field === "category" ? { kind: "dropCategory", name } : { kind: "dropTag", name };
    const id = this.host.sql.exec<{ id: number }>(`INSERT INTO taxonomy_jobs (edit, relabel, undo, added, phase, source, at)
      VALUES (?, ?, ?, ?, 'apply', ?, ?) RETURNING id`, JSON.stringify(edit), JSON.stringify(relabel), JSON.stringify(undo),
    JSON.stringify(added), source, this.host.clock()).one().id;
    for (const p of pages) {
      if (p.db === "cards" && !this.dbs().cards) continue;
      this.host.sql.exec(`INSERT INTO taxonomy_job_pages (job, db, page_id, state, expect) VALUES (?, ?, ?, 'todo', ?)
        ON CONFLICT(job, page_id) DO NOTHING`, id, p.db, p.page, p.expect);
    }
    log("INFO", "taxonomy_adopt_started", { job: id, kind: edit.kind, version: saved.id });
    return { done: true, job: id, message: `已經${describeEdit(edit)}；正在背景修改累積到的頁面，完成時會在 Telegram 通知妳。` };
  }

  /**
   * 跟上 Notion 畫面裡的改名（第 2d 步，Q25）：分類樹已經改了，另一個資料庫還是舊名稱的頁面排背景工作逐頁改成新名稱，
   * 改完才移除舊選項。每一筆一個工作、依序做（同時只跑一個）；新名稱的選項 Notion 寫入時會自動建立，這裡不先加。
   */
  queueSync(relabels: ReadonlyArray<{ db: DbName; field: "category" | "tag"; from: string; to: string }>): number[] {
    const ids: number[] = [];
    for (const r of relabels) {
      const edit: TaxonomyEdit = r.field === "category" ? { kind: "renameCategory", name: r.from, to: r.to }
        : { kind: "renameTag", name: r.from, to: r.to };
      const relabel: Relabel = { field: r.field, from: r.from, to: r.to };
      ids.push(this.host.sql.exec<{ id: number }>(`INSERT INTO taxonomy_jobs (edit, relabel, undo, phase, source, at, scope)
        VALUES (?, ?, '{}', 'collect', ?, ?, ?) RETURNING id`, JSON.stringify(edit), JSON.stringify(relabel), NOTION_SOURCE,
        this.host.clock(), r.db).one().id);
      log("INFO", "taxonomy_sync_job_queued", { job: ids.at(-1), db: r.db });
    }
    return ids;
  }

  /** 什麼時候要醒來：有工作在跑、要送通知（Telegram 限流時等限流結束）。 */
  wakeAt(now: number): number[] {
    const out: number[] = [];
    if (this.active()) out.push(Math.max(now + 1, this.host.store.meta(RETRY_KEY)));
    if (this.host.sql.exec("SELECT 1 FROM taxonomy_jobs WHERE notice = 'pending' LIMIT 1").toArray().length) {
      out.push(Math.max(now, this.host.store.pausedUntil("telegram_pause")));
    }
    return out;
  }

  /** 背景的一小步（每次 alarm 呼叫一次）：推進正在跑的工作，再送該送的通知。 */
  async step(): Promise<void> {
    const job = this.active();
    if (job && this.host.store.meta(RETRY_KEY) <= this.host.clock()) {
      try {
        await this.advance(job);
      } catch (error) {
        // 這一步沒做完（例如 Notion 暫時失敗）：留在同一個階段，RETRY_SECONDS 後重做（每一步都可以重做）。
        this.host.store.setMeta(RETRY_KEY, this.host.clock() + RETRY_SECONDS);
        log("WARN", "taxonomy_job_step_failed", { job: job.id, phase: job.phase, status: statusOf(error) });
      }
    }
    for (const row of this.host.sql.exec<JobRow>("SELECT * FROM taxonomy_jobs WHERE notice = 'pending' ORDER BY id").toArray()) {
      await this.sendNotice(row);
    }
  }

  private set(id: number, fields: Partial<Record<keyof JobRow, string | number | null>>): void {
    const keys = Object.keys(fields);
    this.host.sql.exec(`UPDATE taxonomy_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
      ...keys.map((k) => fields[k as keyof JobRow] ?? null), id);
  }

  private async advance(job: JobRow): Promise<void> {
    const relabel = parse<Relabel | null>(job.relabel, null);
    if (!relabel) throw new Error("taxonomy_job_unreadable");
    switch (job.phase) {
      case "collect": return this.collect(job, relabel);
      case "apply": return this.apply(job, relabel);
      case "remove": return this.remove(job, relabel);
      case "undo": return this.undoTaxonomy(job);
      case "undo-apply": return this.undoApply(job);
      case "undo-remove": return this.undoRemove(job);
      default: return;
    }
  }

  /**
   * 找用到舊名稱的頁面（每次查一頁結果）。第一輪記下全部要改的頁面；之後每一輪是「再找一次」：
   * 找到的（新進來的、改失敗的、之後又被改回舊名稱的）都重新排進去。全部查完：沒找到就移除舊選項，
   * 找到但已經重來 MAX_ROUNDS 輪就停下來（舊選項留著），否則開始改。
   */
  private async collect(job: JobRow, relabel: Relabel): Promise<void> {
    const { property, type, dbs } = fieldOf(relabel, job.scope);
    let cursor = parse<{ db: DbName; next: string | null; found: number } | null>(job.cursor, null)
      ?? { db: dbs[0], next: null, found: 0 };
    const db = this.db(cursor.db);
    if (db) {
      const page = await db.pagesWithOption(property, type, relabel.from, cursor.next);
      for (const id of page.ids) {
        this.host.sql.exec(`INSERT INTO taxonomy_job_pages (job, db, page_id, state) VALUES (?, ?, ?, 'todo')
          ON CONFLICT(job, page_id) DO UPDATE SET state = 'todo'`, job.id, cursor.db, id);
      }
      cursor = { ...cursor, next: page.next, found: cursor.found + page.ids.length };
    } else {
      cursor = { ...cursor, next: null };
    }
    if (cursor.next) {
      this.set(job.id, { cursor: JSON.stringify(cursor) });
      return;
    }
    const nextDb = dbs[dbs.indexOf(cursor.db) + 1];
    if (nextDb) {
      this.set(job.id, { cursor: JSON.stringify({ db: nextDb, next: null, found: cursor.found }) });
      return;
    }
    if (!cursor.found) this.set(job.id, { phase: "remove", cursor: null });
    else if (job.rounds >= MAX_ROUNDS) this.finish(job.id, "incomplete");
    else this.set(job.id, { phase: "apply", cursor: null });
  }

  /**
   * 改一批頁面：讀目前的值 → 算出新的值 → 寫入 → 讀回確認；記下原本的值（復原用）。全部改完就再找一次
   * （採用建議的工作沒有要找的舊名稱，改完就結束）。
   */
  private async apply(job: JobRow, relabel: Relabel): Promise<void> {
    const adopt = isAdopt(parse<TaxonomyEdit>(job.edit, { kind: "deleteTag", name: "" }));
    const rows = this.host.sql.exec<PageRow>(`SELECT * FROM taxonomy_job_pages WHERE job = ? AND state = 'todo'
      ORDER BY rowid LIMIT ?`, job.id, PAGES_PER_STEP).toArray();
    const touched: string[] = [];
    for (const row of rows) {
      const db = this.db(row.db);
      let state = "failed";
      let before = row.before;
      let after = row.after;
      try {
        const now = db ? await db.pageLabels(row.page_id) : null;
        if (!db) state = "failed";
        else if (!now) state = "gone";
        else {
          const next = adopt && relabel.to ? adoptValues(now, relabel.field, relabel.to, row.expect) : relabelValues(now, relabel);
          if (same(now, next)) state = "same";
          else {
            await db.setPageLabels(row.page_id, next, { withTags: row.db === "cards" });
            const back = await db.pageLabels(row.page_id);
            state = back && same(back, next) ? "done" : "failed";
            if (row.db === "cards") touched.push(row.page_id);
            // 原本的值只記第一次改的那一個（之後又被改回舊名稱、再改一次時，復原仍回到最早的值）。
            before ??= JSON.stringify(now);
            after = JSON.stringify(next);
          }
        }
      } catch (error) {
        log("WARN", "taxonomy_page_failed", { status: statusOf(error) });
        state = "failed";
      }
      this.host.sql.exec("UPDATE taxonomy_job_pages SET state = ?, before = ?, after = ? WHERE job = ? AND page_id = ?",
        state, before, after, job.id, row.page_id);
    }
    // 搜尋結果與張數跟著改（#266）。
    await this.host.cardSync.touch(touched);
    const left = this.host.sql.exec("SELECT 1 FROM taxonomy_job_pages WHERE job = ? AND state = 'todo' LIMIT 1", job.id).toArray();
    if (left.length) return;
    if (adopt) this.finish(job.id, "done");
    else this.set(job.id, { phase: "collect", cursor: null, rounds: job.rounds + 1 });
  }

  /** 確認沒有頁面還用舊名稱之後，移除舊選項。 */
  private async remove(job: JobRow, relabel: Relabel): Promise<void> {
    const { property, dbs } = fieldOf(relabel, job.scope);
    for (const name of dbs) await this.db(name)?.removeOption(property, relabel.from);
    this.finish(job.id, "done");
  }

  private finish(id: number, phase: Phase): void {
    const failed = this.host.sql.exec<{ n: number }>(
      "SELECT count(*) AS n FROM taxonomy_job_pages WHERE job = ? AND state IN ('failed', 'todo')", id).one().n;
    // 跟上 Notion 改名的工作：改名時已經通知過，做完不再通知；沒改完才通知（請使用者檢查）。
    const quiet = phase === "done" && this.job(id)?.source === NOTION_SOURCE;
    this.set(id, { phase, cursor: null, finished_at: this.host.clock(), notice: quiet ? null : "pending" });
    log("INFO", "taxonomy_job_finished", { job: id, phase, failed });
  }

  // ── 通知與全部復原 ─────────────────────────────────────────────

  /** 通知的文字：做了什麼、改了幾頁、舊選項有沒有移除；復原後是復原的結果。 */
  noticeText(job: JobRow): string {
    const edit = parse<TaxonomyEdit>(job.edit, { kind: "deleteTag", name: "" });
    const relabel = parse<Relabel>(job.relabel, { field: "tag", from: "", to: null });
    const rows = this.host.sql.exec<{ db: DbName; state: string; undo_state: string | null }>(
      "SELECT db, state, undo_state FROM taxonomy_job_pages WHERE job = ?", job.id).toArray();
    const done = rows.filter((r) => r.state === "done");
    const inDb = (db: DbName) => done.filter((r) => r.db === db).length;
    const where = relabel.field === "category" ? `（收件匣 ${inDb("inbox")} 頁、卡片 ${inDb("cards")} 張）` : "";
    if (job.phase.startsWith("undo") || job.phase === "undone") {
      const reverted = done.filter((r) => r.undo_state === "reverted").length;
      const changed = done.filter((r) => r.undo_state === "changed" || r.undo_state === "gone").length;
      const failed = done.filter((r) => r.undo_state === "failed").length;
      if (job.message) return `沒有復原：${job.message}`;
      return [`已復原：${describeEdit(edit)}（分類樹改回去了）。`, `Notion 改回 ${reverted} 頁。`,
        ...(changed ? [`${changed} 頁之後又改過或已刪除，沒有動。`] : []),
        ...(failed ? [`${failed} 頁沒有改回成功，可以再按一次「全部復原」。`] : [])].join("\n");
    }
    const failed = rows.filter((r) => r.state === "failed" || r.state === "todo").length;
    if (job.source === NOTION_SOURCE) {
      const place = job.scope === "inbox" ? "收件匣" : "卡片資料庫";
      return `跟上 Notion 的改名（「${relabel.from}」→「${relabel.to}」）時，${place}還有 ${failed} 頁沒有改成功（試了 ${MAX_ROUNDS} 輪），`
        + `舊選項「${relabel.from}」先留著；請到 Notion 檢查用到它的頁面。`;
    }
    const lines = [`分類樹已經${describeEdit(edit)}。`, `Notion 改了 ${done.length} 頁${where}。`];
    if (isAdopt(edit)) {
      const skipped = rows.filter((r) => r.state === "same").length;
      if (skipped) lines.push(`${skipped} 頁之後已經改過或已經是這個值，沒有動。`);
      if (failed) lines.push(`${failed} 頁沒有改成功，請到 Notion 檢查。`);
    } else if (job.phase === "done") lines.push(`已移除舊選項「${relabel.from}」。`);
    else lines.push(`${failed} 頁沒有改成功（試了 ${MAX_ROUNDS} 輪），舊選項「${relabel.from}」先留著；請到 Notion 檢查用到它的頁面。`);
    lines.push(`${UNDO_DAYS} 天內可以按「全部復原」。`);
    return lines.join("\n");
  }

  private buttons(job: JobRow): CommandButton[] {
    return this.canUndo(job) === null ? [taxonomyUndoButton(job.id)] : [];
  }

  /**
   * 送通知（靜音，附「全部復原」）。先記 sending 再送；Telegram 限流（429，確定沒送出）時留著等限流結束再送，
   * 其他失敗記 failed、不重送（避免重複訊息；Notion 上看得到結果）。復原後改原本的通知，改不了時另發一則。
   */
  private async sendNotice(job: JobRow): Promise<void> {
    const { host } = this;
    if (host.store.pausedUntil("telegram_pause") > host.clock()) return;
    const owner = host.owner;
    if (!owner || !host.telegram.token) {
      this.set(job.id, { notice: "failed" });
      return;
    }
    const claimed = host.sql.exec("UPDATE taxonomy_jobs SET notice = 'sending' WHERE id = ? AND notice = 'pending'", job.id);
    if (!claimed.rowsWritten) return;
    const text = this.noticeText(job);
    const buttons = this.buttons(job);
    try {
      if (job.notice_id) {
        try {
          await host.telegram.edit(owner, text, job.notice_id, buttons);
          this.set(job.id, { notice: "sent" });
          return;
        } catch (error) {
          if (error instanceof ApiError && error.status === 429) throw error;
          log("WARN", "taxonomy_notice_edit_failed", { status: statusOf(error) });
        }
      }
      const id = await host.telegram.notify(owner, text, { silent: true, buttons });
      this.set(job.id, { notice: "sent", notice_id: id });
    } catch (error) {
      const limited = error instanceof ApiError && error.status === 429;
      if (limited) host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
      this.set(job.id, { notice: limited ? "pending" : "failed" });
      log("WARN", "taxonomy_notice_failed", { status: statusOf(error) });
    }
  }

  /** 不能復原的原因；可以復原時是 null。 */
  private canUndo(job: JobRow): string | null {
    if (job.source === NOTION_SOURCE) return "這是跟著 Notion 改的名稱；要改回去請直接在 Notion 再改一次名稱";
    if (job.phase !== "done" && job.phase !== "incomplete" && job.phase !== "undo-incomplete") {
      return job.phase === "undone" ? "已經復原過了" : "這個修改還沒做完，完成後再復原";
    }
    if ((job.finished_at ?? job.at) + UNDO_DAYS * 86_400 < this.host.clock()) return `已經超過 ${UNDO_DAYS} 天，不能復原`;
    const mine = parse<Relabel>(job.relabel, { field: "tag", from: "", to: null });
    const names = new Set([mine.from, mine.to].filter((n): n is string => Boolean(n)));
    for (const later of this.host.sql.exec<JobRow>("SELECT * FROM taxonomy_jobs WHERE id > ? AND phase != 'undone'", job.id).toArray()) {
      const r = parse<Relabel>(later.relabel, { field: "tag", from: "", to: null });
      if (r.field === mine.field && (names.has(r.from) || (r.to !== null && names.has(r.to)))) {
        return `之後又${describeEdit(parse<TaxonomyEdit>(later.edit, { kind: "deleteTag", name: "" }))}，不能復原`;
      }
    }
    if (!job.undo_saved) {
      const back = applyTaxonomyUndo(this.store.current(), parse<TaxonomyUndo>(job.undo, { kind: "renameTag", name: "", to: "" }));
      if (!back.ok) return back.errors.join("；");
    }
    return null;
  }

  /** 按下「全部復原」或管理 API 的復原（同步認領，連按只有一次成功）：回傳給人看的結果。 */
  claimUndo(id: number): { done: boolean; message: string } {
    const job = this.job(id);
    if (!job) return { done: false, message: "找不到這個修改" };
    const busy = this.active();
    if (busy && busy.id !== id) return { done: false, message: `還在處理別的修改（${this.progressText()}），完成後再復原` };
    if (busy) return { done: false, message: "正在復原，請稍候" };
    const why = this.canUndo(job);
    if (why) return { done: false, message: why };
    const claimed = this.host.sql.exec(`UPDATE taxonomy_jobs SET phase = 'undo', message = NULL WHERE id = ?
      AND phase IN ('done', 'incomplete', 'undo-incomplete')`, id);
    if (!claimed.rowsWritten) return { done: false, message: "正在復原，請稍候" };
    log("INFO", "taxonomy_undo_claimed", { job: id });
    return { done: true, message: "正在復原…" };
  }

  /** Telegram 按鈕。 */
  press(press: CommandPress): string {
    return press.action === "undo" ? this.claimUndo(press.messageNumber).message : "這個按鈕已經不能用了。";
  }

  /** 復原第一步：加回舊名稱的選項（讀回確認），再把分類樹改回去（存成新版本）。只做一次（undo_saved）。 */
  private async undoTaxonomy(job: JobRow): Promise<void> {
    if (!job.undo_saved) {
      const undo = parse<TaxonomyUndo>(job.undo, { kind: "renameTag", name: "", to: "" });
      const first = applyTaxonomyUndo(this.store.current(), undo);
      if (!first.ok) {
        this.set(job.id, { phase: "undo-incomplete", message: first.errors.join("；"), finished_at: this.host.clock(), notice: "pending" });
        return;
      }
      if (first.addedCategory) {
        await this.db("inbox")?.addOptions("分類", [first.addedCategory]);
        await this.db("cards")?.addOptions("分類", [first.addedCategory]);
      }
      if (first.addedTag) await this.db("cards")?.addOptions("標籤", [first.addedTag]);
      const again = applyTaxonomyUndo(this.store.current(), undo);
      const saved = again.ok ? this.store.save(again.taxonomy, "undo") : again;
      if (!saved.ok) {
        this.set(job.id, { phase: "undo-incomplete", message: saved.errors.join("；"), finished_at: this.host.clock(), notice: "pending" });
        return;
      }
      this.set(job.id, { undo_saved: 1 });
    }
    // 再按一次「全部復原」：只重做還沒改回成功的頁面。
    this.host.sql.exec("UPDATE taxonomy_job_pages SET undo_state = NULL WHERE job = ? AND undo_state = 'failed'", job.id);
    this.set(job.id, { phase: "undo-apply" });
  }

  /** 改回原本的值：Notion 上還是這次改的值才改（寫入後讀回確認）；已經是原本的值算已復原；之後又改過的不動。 */
  private async undoApply(job: JobRow): Promise<void> {
    const rows = this.host.sql.exec<PageRow>(`SELECT * FROM taxonomy_job_pages WHERE job = ? AND state = 'done' AND undo_state IS NULL
      ORDER BY rowid LIMIT ?`, job.id, PAGES_PER_STEP).toArray();
    const touched: string[] = [];
    for (const row of rows) {
      const db = this.db(row.db);
      const before = parse<PageLabels | null>(row.before, null);
      const after = parse<PageLabels | null>(row.after, null);
      let result = "failed";
      try {
        const now = db && before && after ? await db.pageLabels(row.page_id) : null;
        if (!db || !before || !after) result = "failed";
        else if (!now) result = "gone";
        else if (same(now, before)) result = "reverted";
        else if (!same(now, after)) result = "changed";
        else {
          await db.setPageLabels(row.page_id, before, { withTags: row.db === "cards" });
          const back = await db.pageLabels(row.page_id);
          result = back && same(back, before) ? "reverted" : "failed";
          if (row.db === "cards") touched.push(row.page_id);
        }
      } catch (error) {
        log("WARN", "taxonomy_undo_page_failed", { status: statusOf(error) });
      }
      this.host.sql.exec("UPDATE taxonomy_job_pages SET undo_state = ? WHERE job = ? AND page_id = ?", result, job.id, row.page_id);
    }
    await this.host.cardSync.touch(touched);
    if (rows.length < PAGES_PER_STEP) this.set(job.id, { phase: "undo-remove" });
  }

  /** 移除這次新增的選項（改名的新名稱）；還有頁面在用（之後又用了新名稱）時留著。 */
  private async undoRemove(job: JobRow): Promise<void> {
    const relabel = parse<Relabel>(job.relabel, { field: "tag", from: "", to: null });
    const { type } = fieldOf(relabel, job.scope);
    for (const { db: name, property, name: option } of parse<Array<{ db: DbName; property: string; name: string }>>(job.added, [])) {
      const db = this.db(name);
      if (!db) continue;
      const used = await db.pagesWithOption(property, type, option, null);
      if (!used.ids.length) await db.removeOption(property, option);
    }
    const failed = this.host.sql.exec("SELECT 1 FROM taxonomy_job_pages WHERE job = ? AND undo_state = 'failed' LIMIT 1", job.id)
      .toArray().length;
    this.set(job.id, { phase: failed ? "undo-incomplete" : "undone", finished_at: this.host.clock(), notice: "pending" });
    log("INFO", "taxonomy_job_undone", { job: job.id, failed: Boolean(failed) });
  }

  /**
   * 最近的工作（管理畫面用）：編號、做了什麼、階段、可不可以復原（undo 是不能復原的原因，可以時是 null）；
   * notion 是跟著 Notion 畫面裡的改名排的工作（2d，沒有復原按鈕）。
   */
  recent(limit = 10): Array<{ id: number; what: string; phase: string; at: number; undo: string | null; notion: boolean }> {
    return this.host.sql.exec<JobRow>("SELECT * FROM taxonomy_jobs ORDER BY id DESC LIMIT ?", limit).toArray().map((job) => ({
      id: job.id, what: describeEdit(parse<TaxonomyEdit>(job.edit, { kind: "deleteTag", name: "" })), phase: job.phase, at: job.at,
      undo: this.canUndo(job), notion: job.source === NOTION_SOURCE,
    }));
  }
}
