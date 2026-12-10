// 分類樹的儲存（#133 第 2 步，2026-12-10 使用者決定）：InboxDO 的 taxonomy_versions 表，每改一次存一份完整的分類樹，
// 最新的一份就是目前使用的分類樹；還沒存過時用程式裡的預設值（core/taxonomy.ts）。存過之後以存的為準，
// 之後部署改了程式裡的預設值也不會蓋掉。分類、整理、稽核與卡片檢查都從這裡讀。
import { DEFAULT_TAXONOMY, RELABEL_KINDS, type Taxonomy, type TaxonomyEdit, type TaxonomyView, applyTaxonomyEdit, checkTaxonomy, parseTaxonomy,
  taxonomyView }
  from "../core/taxonomy.ts";
import { log } from "../log.ts";
import type { SqlExec } from "./host.ts";

/** 一個版本的摘要（歷史清單用）。source：誰改的，例如 admin（管理畫面）、agent（本機 Agent）。 */
export interface TaxonomyVersionInfo { id: number; at: number; source: string }

export type SaveTaxonomyResult = { ok: true; id: number } | { ok: false; errors: string[] };

export class TaxonomyStore {
  private readonly sql: SqlExec;
  private readonly clock: () => number;
  /** 目前的分類樹與它的版本（null＝預設值）；存檔時更新，避免每次分類都讀 JSON。 */
  private cache: { id: number | null; taxonomy: Taxonomy } | null = null;

  constructor(sql: SqlExec, clock: () => number) {
    this.sql = sql;
    this.clock = clock;
  }

  /** 目前使用的分類樹。最新一份讀不懂時（不該發生）記警告、改用上一份讀得懂的，都讀不懂就用預設值。 */
  current(): Taxonomy {
    return this.load().taxonomy;
  }

  /** 目前分類樹的版本；還沒存過（用預設值）時是 null。 */
  currentVersion(): number | null {
    return this.load().id;
  }

  private load(): { id: number | null; taxonomy: Taxonomy } {
    if (this.cache) return this.cache;
    const rows = this.sql.exec<{ id: number; data: string }>("SELECT id, data FROM taxonomy_versions ORDER BY id DESC").toArray();
    for (const row of rows) {
      const taxonomy = parseTaxonomy(row.data);
      if (taxonomy) return (this.cache = { id: row.id, taxonomy });
      log("WARN", "taxonomy_version_unreadable", { version: row.id });
    }
    return (this.cache = { id: null, taxonomy: DEFAULT_TAXONOMY });
  }

  /** 存一個新版本；沒通過檢查時不存，回傳錯誤。 */
  save(taxonomy: Taxonomy, source: string): SaveTaxonomyResult {
    const errors = checkTaxonomy(taxonomy);
    if (errors.length) return { ok: false, errors };
    // 只存需要的欄位（呼叫端的物件可能帶多餘的欄位）。
    const clean: Taxonomy = {
      categories: taxonomy.categories.map(({ name, hint }) => ({ name, hint })),
      tagGroups: taxonomy.tagGroups.map(({ name, tags }) => ({ name, tags: tags.map((t) => ({ name: t.name, guide: t.guide })) })),
    };
    const id = this.sql.exec<{ id: number }>("INSERT INTO taxonomy_versions (data, source, at) VALUES (?, ?, ?) RETURNING id",
      JSON.stringify(clean), source, this.clock()).one().id;
    this.cache = { id, taxonomy: clean };
    return { ok: true, id };
  }

  /** 最近的版本（新的在前）。 */
  history(limit = 20): TaxonomyVersionInfo[] {
    return this.sql.exec<{ id: number; at: number; source: string }>(
      "SELECT id, at, source FROM taxonomy_versions ORDER BY id DESC LIMIT ?", limit).toArray().map((r) => ({ ...r }));
  }

  /** 某個版本的完整分類樹；沒有這個版本或讀不懂時回 null。 */
  version(id: number): Taxonomy | null {
    const row = this.sql.exec<{ data: string }>("SELECT data FROM taxonomy_versions WHERE id = ?", id).toArray()[0];
    return row ? parseTaxonomy(row.data) : null;
  }
}

/** 改分類樹時要同步的 Notion 欄位：收件匣（分類）與卡片資料庫（分類、標籤；沒有設定卡片資料庫時是 null）。 */
export interface TaxonomyNotion {
  inbox: { addOptions(property: string, names: readonly string[]): Promise<string[]> };
  cards: { addOptions(property: string, names: readonly string[]): Promise<string[]> } | null;
}

/** 修改的結果：done 是有沒有存成新版本；message 給人看；view 是改完（或沒改）的分類樹。 */
export interface TaxonomyActionResult { done: boolean; message: string; view: TaxonomyView }

/**
 * 套用一次修改（#133 第 2b 步）：先在 Notion 加上新選項（讀回確認），成功才存成新版本。
 * Notion 失敗時分類樹不變（已經加上的選項留著，下次再加同名的不會重複）。等 Notion 的期間分類樹可能被改過，
 * 所以存之前用最新的分類樹再套用一次。
 */
export async function editTaxonomy(store: TaxonomyStore, notion: TaxonomyNotion, edit: TaxonomyEdit, source: string): Promise<TaxonomyActionResult> {
  const view = () => taxonomyView(store.current(), store.currentVersion());
  const fail = (errors: string[]) => ({ done: false, message: errors.join("；"), view: view() });
  // 改名、合併、刪除要在背景逐頁改 Notion，由 TaxonomyJobs 處理（#133 第 2c 步）。
  if (RELABEL_KINDS.has(edit.kind)) return fail(["改名、合併、刪除要用背景工作處理"]);
  const first = applyTaxonomyEdit(store.current(), edit);
  if (!first.ok) return fail(first.errors);
  try {
    if (first.addedCategory) {
      await notion.inbox.addOptions("分類", [first.addedCategory]);
      await notion.cards?.addOptions("分類", [first.addedCategory]);
    }
    if (first.addedTag) await notion.cards?.addOptions("標籤", [first.addedTag]);
  } catch (error) {
    log("WARN", "taxonomy_notion_failed", { state: String((error as { code?: unknown; name?: unknown } | null)?.code
      ?? (error as { name?: unknown } | null)?.name ?? "error").slice(0, 60) });
    return fail(["Notion 的選項沒有改成功，分類樹沒有改；請稍後再試"]);
  }
  const again = applyTaxonomyEdit(store.current(), edit);
  if (!again.ok) return fail(again.errors);
  const saved = store.save(again.taxonomy, source);
  if (!saved.ok) return fail(saved.errors);
  log("INFO", "taxonomy_saved", { version: saved.id, kind: edit.kind });
  const what = ({ addCategory: "新增了分類", addTag: "新增了標籤", editCategory: "改了分類的說明", editTag: "改了標籤的說明" } as
    Partial<Record<TaxonomyEdit["kind"], string>>)[edit.kind] ?? "改了";
  return { done: true, message: `${what}「${edit.name.trim()}」。`, view: view() };
}
