// 跟上使用者在 Notion 畫面裡改的選項名稱（#133 第 2d 步，2026-12-10 使用者同意 Q24～Q30）。InboxDO 這一側：
// Worker 的排程每 15 分鐘呼叫 check() 一次（Q24）：讀收件匣的「分類」、卡片資料庫的「分類」「標籤」目前的選項（每個資料庫 1 個請求），
// 用上次記住的選項 ID 算出改過名稱的（core/taxonomy-sync.ts）→ 分類樹跟著改名（存成新版本，source notion）→ 另一個資料庫
// 還是舊名稱的排背景工作逐頁改（taxonomy-jobs.ts 的 queueSync）→ 記住這次的選項 → 有改名或有新的待處理事項時發一則靜音通知（Q28）。
// 有改名、合併、刪除的工作在跑時不檢查（Q29：工作會新增、移除選項，跑完再看）。
import { type OptionDb, type OptionSnapshot, type RememberedOption, type SyncNote, planOptionSync, placeText }
  from "../core/taxonomy-sync.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";
import type { TaxonomyStore } from "./taxonomy.ts";
import { NOTION_SOURCE, type TaxonomyDb, type TaxonomyJobs } from "./taxonomy-jobs.ts";

/** 上次通知過的待處理事項（避免每 15 分鐘重複通知同一件事）。 */
const NOTES_KEY = "taxonomy_sync_notes";
/** 上次檢查時還沒解決的待處理事項（JSON 陣列，管理畫面的「分類」分頁顯示，#133 第 3 步 Q37）；不論通知有沒有送出都更新。 */
const OPEN_KEY = "taxonomy_sync_open";

export interface SyncResult {
  checked: boolean;
  renames: number;
  jobs: number[];
  notes: SyncNote[];
  notified: boolean;
}

const noteText = (n: SyncNote): string => {
  if (n.kind === "missing") return `・${placeText(n)}沒有「${n.name}」了（在 Notion 刪掉了？）；請到管理畫面決定要併到哪裡`;
  if (n.kind === "extra") return `・${placeText(n)}有「${n.name}」，分類樹沒有；要用的話請到管理畫面新增並寫說明`;
  return `・${n.detail ?? n.name}`;
};

export class TaxonomySync {
  private readonly host: InboxHost;
  private readonly store: TaxonomyStore;
  private readonly jobs: TaxonomyJobs;
  private readonly dbs: () => { inbox: TaxonomyDb; cards: TaxonomyDb | null };

  constructor(host: InboxHost, store: TaxonomyStore, jobs: TaxonomyJobs, dbs: () => { inbox: TaxonomyDb; cards: TaxonomyDb | null }) {
    this.host = host;
    this.store = store;
    this.jobs = jobs;
    this.dbs = dbs;
  }

  /** 上次檢查時還沒解決的待處理事項（給人看的句子）；沒有或還沒檢查過時是空陣列。 */
  openNotes(): string[] {
    try {
      const notes: unknown = JSON.parse(this.host.store.metaText(OPEN_KEY) || "[]");
      return Array.isArray(notes) ? notes.filter((n): n is string => typeof n === "string") : [];
    } catch {
      log("WARN", "taxonomy_sync_open_unreadable");
      return [];
    }
  }

  private remembered(): RememberedOption[] {
    return this.host.sql.exec<{ db: OptionDb; property: "分類" | "標籤"; option_id: string; name: string }>(
      "SELECT db, property, option_id, name FROM taxonomy_options").toArray()
      .map((r) => ({ db: r.db, property: r.property, id: r.option_id, name: r.name }));
  }

  /** 記住這次的選項。排程每 15 分鐘檢查一次，和上次一樣時不寫（整張表重寫一次約 200 列）。 */
  private remember(options: readonly RememberedOption[], before: readonly RememberedOption[]): void {
    const same = (list: readonly RememberedOption[]): string => JSON.stringify(list.map((o) => [o.db, o.property, o.id, o.name]).sort());
    if (same(options) === same(before)) return;
    this.host.sql.exec("DELETE FROM taxonomy_options");
    for (const o of options) {
      this.host.sql.exec(`INSERT INTO taxonomy_options (db, property, option_id, name) VALUES (?, ?, ?, ?)
        ON CONFLICT(db, property, option_id) DO UPDATE SET name = excluded.name`, o.db, o.property, o.id, o.name);
    }
  }

  /** 讀 Notion 目前的選項：收件匣的「分類」；有卡片資料庫時再讀它的「分類」「標籤」。 */
  private async snapshots(): Promise<OptionSnapshot[]> {
    const { inbox, cards } = this.dbs();
    const out: OptionSnapshot[] = [];
    const inboxOptions = await inbox.optionList(["分類"]);
    if (inboxOptions["分類"]) out.push({ db: "inbox", property: "分類", options: inboxOptions["分類"] });
    if (cards) {
      const cardOptions = await cards.optionList(["分類", "標籤"]);
      for (const property of ["分類", "標籤"] as const) {
        if (cardOptions[property]) out.push({ db: "cards", property, options: cardOptions[property] });
      }
    }
    return out;
  }

  /** 檢查一次（排程呼叫）。Notion 讀不到時什麼都不改，下次再試。 */
  async check(): Promise<SyncResult> {
    const result: SyncResult = { checked: false, renames: 0, jobs: [], notes: [], notified: false };
    if (this.jobs.active()) return result;
    let snapshots: OptionSnapshot[];
    try {
      snapshots = await this.snapshots();
    } catch (error) {
      log("WARN", "taxonomy_sync_read_failed", { status: statusOf(error) });
      return result;
    }
    // 讀 Notion 的期間可能開始了別的工作：跑完再看。
    if (this.jobs.active()) return result;
    const before = this.remembered();
    const plan = planOptionSync(this.store.current(), before, snapshots);
    result.checked = true;
    result.notes = plan.notes;
    if (plan.taxonomy) {
      const saved = this.store.save(plan.taxonomy, NOTION_SOURCE);
      if (!saved.ok) {
        // 不該發生（planOptionSync 已經檢查過）：不記住這次的選項，下次再試。
        log("WARN", "taxonomy_sync_save_failed", { errors: saved.errors.length });
        return result;
      }
      result.renames = plan.renames.length;
      result.jobs = this.jobs.queueSync(plan.relabels);
      log("INFO", "taxonomy_sync_renamed", { renames: plan.renames.length, jobs: result.jobs.length, version: saved.id });
    }
    this.remember(plan.remember, before);

    // 通知：有改名時一定發；待處理事項和上次通知過的不同時才發（同一件事不每 15 分鐘重複）。
    const notes = plan.notes.map(noteText);
    const open = JSON.stringify(notes.map((n) => n.replace(/^・/u, "")));
    if (open !== this.host.store.metaText(OPEN_KEY)) this.host.store.setMeta(OPEN_KEY, open);
    const signature = JSON.stringify([...notes].sort());
    const newNotes = notes.length > 0 && signature !== this.host.store.metaText(NOTES_KEY);
    if (!notes.length && this.host.store.metaText(NOTES_KEY)) this.host.store.setMeta(NOTES_KEY, "");
    if (!plan.renames.length && !newNotes) return result;
    const lines: string[] = [];
    for (const r of plan.renames) {
      lines.push(`偵測到妳在 Notion 把${r.field === "category" ? "分類" : "標籤"}「${r.from}」改名為「${r.to}」，分類樹已經跟著改。`);
    }
    if (plan.relabels.length) lines.push("另一個資料庫還是舊名稱的頁面，正在背景改成新名稱。");
    if (notes.length) lines.push("", "下面這些需要妳處理（Gleaner 不會自動改）：", ...notes);
    const owner = this.host.owner;
    if (!owner || !this.host.telegram.token) return result;
    try {
      await this.host.telegram.notify(owner, lines.join("\n"), { silent: true });
      result.notified = true;
      if (notes.length) this.host.store.setMeta(NOTES_KEY, signature);
    } catch (error) {
      // 改名已經套用；通知沒送出時只記錄（待處理事項下次檢查會再通知）。
      log("WARN", "taxonomy_sync_notice_failed", { status: statusOf(error) });
    }
    return result;
  }
}
