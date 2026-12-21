// 線上分類與整理時模型建議新增的分類或標籤（#133 第 5 步，2026-12-11 使用者同意 Q38～Q44）。InboxDO 這一側：
// 1. 記錄（同步）：分類或整理寫進 Notion 之後，把模型的「建議新增」記下來。名稱只差空白、全半形、大小寫的算同一個
//    （suggestKey）；分類算分享（收件匣頁面），標籤算卡片。
// 2. 背景（每次 alarm）：累積到門檻（設定「自動建議的門檻」，預設 10）時請分類模型挑一對合併候選，送一則靜音通知
//    附「建議新增、建議合併、取消」與打開管理畫面的按鈕。
// 3. 按鈕（同步認領，背景處理）：新增 → 分類樹加上它、背景改累積到的頁面（可以全部復原）；合併 → 先確認，
//    再走既有的合併；取消 → 這個名稱從 0 重新累積。管理畫面「分類」分頁也能按（新增前可以改名稱與說明）。
import { type CommandButton, type CommandPress, suggestButtons } from "../core/command-buttons.ts";
import { type MergePick, type SuggestField, type Suggestion, type SuggestionInfo, buildMergePrompt, fromText, mergeConfirmText,
  parseMergePick, parseSuggestion, suggestFocus, suggestKey, suggestionText } from "../core/suggest.ts";
import { MAX_HINT, MAX_NAME, taxonomyView } from "../core/taxonomy.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import { MINIAPP_PATH } from "../miniapp/routes.ts";
import type { SuggestionItem } from "../miniapp/types.ts";
import type { InboxHost } from "./host.ts";
import { retryDelay, statusOf } from "./store.ts";
import type { TaxonomyStore } from "./taxonomy.ts";
import type { TaxonomyJobs } from "./taxonomy-jobs.ts";

/** 提示裡最多放幾個正在累積的名稱（太多會讓每次分類變貴）。 */
export const MAX_PENDING_NAMES = 15;
/** 這個 Worker 的網址（部署或打開管理畫面時記下）：通知的「打開分類分頁」按鈕用。 */
export const ORIGIN_KEY = "worker_origin";
/** 一次 alarm 最多挑幾個合併候選（每個是一次模型呼叫）。 */
const MERGE_PICKS_PER_STEP = 1;

/**
 * 建議的狀態：open 累積中（到門檻時挑合併候選、通知）、notified 已通知、adopting 按了新增等背景處理、
 * merging 按了確認合併等背景處理、added 已新增、cancelled 已取消。
 */
type State = SuggestionItem["state"];
const LIVE: readonly State[] = ["open", "notified", "adopting", "merging"];

type Row = {
  id: number; field: SuggestField; key: string; name: string; hint: string; reason: string; state: State; merge: string | null;
  view: "main" | "confirm"; notice: string | null; notice_id: number | null; job: number | null; message: string | null;
  at: number; notified_at: number | null; closed_at: number | null;
};
type ItemRow = { page_id: string; source_key: string | null; title: string; from_label: string; at: number };

/** 管理畫面列出的一個建議（Q44）。 */
export type SuggestionView = SuggestionItem;

const parse = <T>(json: string | null, fallback: T): T => {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
};

export class TaxonomySuggest {
  private readonly host: InboxHost;
  private readonly store: TaxonomyStore;
  private readonly jobs: TaxonomyJobs;
  private readonly threshold: () => number;

  constructor(host: InboxHost, store: TaxonomyStore, jobs: TaxonomyJobs, threshold: () => number) {
    this.host = host;
    this.store = store;
    this.jobs = jobs;
    this.threshold = threshold;
  }

  private row(id: number): Row | null {
    return this.host.sql.exec<Row>("SELECT * FROM taxonomy_suggestions WHERE id = ?", id).toArray()[0] ?? null;
  }

  private items(id: number): ItemRow[] {
    return this.host.sql.exec<ItemRow>(`SELECT page_id, source_key, title, from_label, at FROM taxonomy_suggestion_items
      WHERE suggestion = ? ORDER BY at DESC, rowid DESC`, id).toArray();
  }

  private count(id: number): number {
    return this.host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM taxonomy_suggestion_items WHERE suggestion = ?", id).one().n;
  }

  private set(id: number, fields: Partial<Record<keyof Row, string | number | null>>): void {
    const keys = Object.keys(fields);
    this.host.sql.exec(`UPDATE taxonomy_suggestions SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
      ...keys.map((k) => fields[k as keyof Row] ?? null), id);
  }

  /** 正在累積的名稱（給模型看，合適時照抄，Q39）：累積多的在前。 */
  pending(field: SuggestField): string[] {
    return this.host.sql.exec<{ name: string }>(`SELECT s.name FROM taxonomy_suggestions s
      LEFT JOIN taxonomy_suggestion_items i ON i.suggestion = s.id
      WHERE s.field = ? AND s.state IN (${LIVE.map(() => "?").join(", ")})
      GROUP BY s.id ORDER BY count(i.page_id) DESC, s.id LIMIT ?`, field, ...LIVE, MAX_PENDING_NAMES).toArray().map((r) => r.name);
  }

  /**
   * 記下一筆建議（寫進 Notion 之後呼叫）。page 是收件匣頁面（分類）或卡片（標籤）；from 是當時的分類。
   * 已經在分類樹裡的名稱不記（例如剛新增，模型還在用舊清單）。
   */
  record(field: SuggestField, suggestion: Suggestion, item: { page: string; sourceKey: string | null; title: string; from: string }): void {
    const checked = parseSuggestion(suggestion, field, this.store.current());
    if (!checked) return;
    const key = suggestKey(checked.name);
    const now = this.host.clock();
    let row = this.host.sql.exec<Row>(`SELECT * FROM taxonomy_suggestions WHERE field = ? AND key = ?
      AND state IN (${LIVE.map(() => "?").join(", ")})`, field, key, ...LIVE).toArray()[0];
    if (!row) {
      row = this.host.sql.exec<Row>(`INSERT INTO taxonomy_suggestions (field, key, name, hint, reason, at) VALUES (?, ?, ?, ?, ?, ?)
        RETURNING *`, field, key, checked.name, checked.hint, checked.reason, now).one();
      log("INFO", "taxonomy_suggestion_opened", { id: row.id, field });
    } else if (!row.hint && checked.hint) {
      this.set(row.id, { hint: checked.hint, reason: row.reason || checked.reason });
    }
    this.host.sql.exec(`INSERT INTO taxonomy_suggestion_items (suggestion, page_id, source_key, title, from_label, at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(suggestion, page_id) DO NOTHING`, row.id, item.page, item.sourceKey,
    item.title.slice(0, 120) || "（沒有標題）", item.from, now);
  }

  /** 什麼時候要醒來：有建議到門檻還沒通知、有按了按鈕等處理的、有通知要送。 */
  wakeAt(now: number): number[] {
    const out: number[] = [];
    if (this.due().length || this.host.sql.exec("SELECT 1 FROM taxonomy_suggestions WHERE state IN ('adopting', 'merging') LIMIT 1")
      .toArray().length) out.push(now + 1);
    if (this.host.sql.exec("SELECT 1 FROM taxonomy_suggestions WHERE notice = 'pending' LIMIT 1").toArray().length) {
      out.push(Math.max(now, this.host.store.pausedUntil("telegram_pause")));
    }
    return out;
  }

  /** 到門檻、還沒通知的建議。 */
  private due(): Row[] {
    return this.host.sql.exec<Row>(`SELECT s.* FROM taxonomy_suggestions s WHERE s.state = 'open'
      AND (SELECT count(*) FROM taxonomy_suggestion_items i WHERE i.suggestion = s.id) >= ? ORDER BY s.id`, this.threshold()).toArray();
  }

  /** 背景的一小步（每次 alarm）：到門檻的挑合併候選並通知；處理按了新增或合併的；送該送的通知。 */
  async step(): Promise<void> {
    for (const row of this.due().slice(0, MERGE_PICKS_PER_STEP)) {
      const merge = await this.pickMerge(row.field);
      this.set(row.id, { state: "notified", merge: merge ? JSON.stringify(merge) : "none", notified_at: this.host.clock(),
        notice: "pending", view: "main" });
      log("INFO", "taxonomy_suggestion_due", { id: row.id, field: row.field });
    }
    // 合併做完之後重新挑候選（用量變了）：已通知、候選清掉的那幾個。
    for (const row of this.host.sql.exec<Row>(`SELECT * FROM taxonomy_suggestions WHERE state = 'notified' AND merge IS NULL
      ORDER BY id LIMIT ?`, MERGE_PICKS_PER_STEP).toArray()) {
      if (this.jobs.active()) break;
      const merge = await this.pickMerge(row.field);
      this.set(row.id, { merge: merge ? JSON.stringify(merge) : "none", notice: "pending" });
    }
    for (const row of this.host.sql.exec<Row>("SELECT * FROM taxonomy_suggestions WHERE state IN ('adopting', 'merging') ORDER BY id")
      .toArray()) {
      if (this.jobs.active()) break; // 同時只跑一個修改：等前一個做完
      await (row.state === "adopting" ? this.adopt(row) : this.merge(row));
    }
    for (const row of this.host.sql.exec<Row>("SELECT * FROM taxonomy_suggestions WHERE notice = 'pending' ORDER BY id").toArray()) {
      await this.sendNotice(row);
    }
  }

  /**
   * 請分類模型挑一對合併候選（Q41）。沒有模型、讀不到卡片張數或模型失敗時當成沒有（不重試：通知照送，只是「建議合併」不能按）。
   */
  private async pickMerge(field: SuggestField): Promise<MergePick | null> {
    const { host } = this;
    const classifier = host.classifier;
    if (!classifier) return null;
    try {
      const counts = await host.vault?.labelCounts?.();
      if (!counts || counts.at === null) return null;
      const taxonomy = this.store.current();
      const prompt = buildMergePrompt(field, taxonomy, field === "category" ? counts.categories : counts.tags);
      const out = await classifier.classify(prompt, host.governor.classifyOptions());
      host.governor.addSpend(out.costUsd, "classify", out.openaiUsd);
      host.governor.addCache(out.cache);
      host.governor.recordModelAuth();
      return parseMergePick(out.raw, field, taxonomy);
    } catch (error) {
      log("WARN", "taxonomy_merge_pick_failed", { status: statusOf(error) });
      return null;
    }
  }

  /** 合併候選與卡片張數（通知與管理畫面顯示用）。 */
  private mergeOf(row: Row, counts: { categories: Record<string, number>; tags: Record<string, number> } | null):
    SuggestionInfo["merge"] {
    const pick = parse<MergePick | "none" | null>(row.merge, null);
    if (!pick || pick === "none") return null;
    const taxonomy = this.store.current();
    // 挑完之後分類樹可能改了：候選已經不在就當成沒有。
    if (!parseMergePick(pick, row.field, taxonomy)) return null;
    const of = (name: string) => (row.field === "category" ? counts?.categories[name] : counts?.tags[name]) ?? 0;
    return { ...pick, count: of(pick.name), intoCount: of(pick.into) };
  }

  private async counts(): Promise<{ categories: Record<string, number>; tags: Record<string, number> } | null> {
    try {
      const got = await this.host.vault?.labelCounts?.();
      return got && got.at !== null ? got : null;
    } catch {
      return null; // 讀不到張數：通知照送，張數寫 0
    }
  }

  private info(row: Row, counts: { categories: Record<string, number>; tags: Record<string, number> } | null): SuggestionInfo {
    const usage = taxonomyView(this.store.current(), null).usage;
    return {
      field: row.field, name: row.name, hint: row.hint, reason: row.reason,
      items: this.items(row.id).map((i) => ({ title: i.title, from: i.from_label })),
      used: row.field === "category" ? usage.categoryOptions : usage.tagOptions, limit: usage.limit,
      merge: this.mergeOf(row, counts),
    };
  }

  // ── 按鈕 ─────────────────────────────────────────────

  /** Telegram 按鈕（同步）：回傳按下後顯示的短訊息。 */
  press(press: CommandPress): string {
    const id = press.messageNumber;
    switch (press.action) {
      case "add": return this.act(id, "add").message;
      case "merge": return this.askMerge(id);
      case "merge-ok": return this.act(id, "merge").message;
      case "back": return this.back(id);
      case "cancel": return this.act(id, "cancel").message;
      default: return "這個按鈕已經不能用了。";
    }
  }

  /** 還能不能按：已經新增、取消，或正在處理時說明原因。 */
  private closed(row: Row | null): string | null {
    if (!row) return "找不到這個建議";
    if (row.state === "added") return "已經新增了";
    if (row.state === "cancelled") return "這個建議已經取消了";
    if (row.state === "adopting") return "正在新增，請稍候";
    if (row.state === "merging") return "正在合併，請稍候";
    if (row.state === "open" && this.count(row.id) < this.threshold()) return "這個建議還在累積，到門檻才能處理";
    return null;
  }

  private askMerge(id: number): string {
    const row = this.row(id);
    const why = this.closed(row);
    if (why) return why;
    if (!this.mergeOf(row!, null)) return "沒有合適的合併候選。可以到管理畫面的「分類」分頁自己合併。";
    this.set(id, { view: "confirm", notice: "pending" });
    return "請確認要不要合併";
  }

  private back(id: number): string {
    const row = this.row(id);
    if (!row || row.view !== "confirm") return "";
    this.set(id, { view: "main", notice: "pending" });
    return "";
  }

  /**
   * 新增、合併或取消（Telegram 與管理畫面共用，同步認領，連按只有一次成功）。新增時管理畫面可以改名稱與說明（Q43）。
   * 新增與合併在背景做（要等 Notion），做完另外通知。
   */
  act(id: number, action: "add" | "merge" | "cancel", edits: { name?: string; hint?: string } = {}): { done: boolean; message: string } {
    const row = this.row(id);
    const why = this.closed(row);
    if (why) return { done: false, message: why };
    const live = row!;
    if (action === "cancel") {
      this.set(id, { state: "cancelled", closed_at: this.host.clock(), notice: live.notice_id ? "pending" : null, view: "main" });
      log("INFO", "taxonomy_suggestion_cancelled", { id });
        return { done: true, message: `已取消建議「${live.name}」；之後再有同樣的建議會從 0 開始累積。` };
    }
    const usage = taxonomyView(this.store.current(), null).usage;
    if (action === "add") {
      const { full } = suggestFocus(live.field === "category" ? usage.categoryOptions : usage.tagOptions, usage.limit);
      if (full) {
        return { done: false, message: `${live.field === "category" ? "分類" : "標籤"}已經有 ${usage.limit} 個（Notion 的上限），`
          + "要先合併或刪除一些才能新增。" };
      }
      const name = (edits.name ?? live.name).replace(/\s+/gu, " ").trim();
      const hint = (edits.hint ?? live.hint).replace(/\s+/gu, " ").trim();
      if (!name || name.length > MAX_NAME || /[,，]/u.test(name)) return { done: false, message: `名稱要 1～${MAX_NAME} 個字，不能有逗號` };
      if (hint.length > MAX_HINT) return { done: false, message: `說明最多 ${MAX_HINT} 個字` };
      const claimed = this.host.sql.exec(`UPDATE taxonomy_suggestions SET state = 'adopting', name = ?, hint = ?, message = NULL
        WHERE id = ? AND state IN ('open', 'notified')`, name, hint, id);
      if (!claimed.rowsWritten) return { done: false, message: "正在處理，請稍候" };
      log("INFO", "taxonomy_suggestion_adopt_claimed", { id });
        return { done: true, message: this.jobs.active() ? "上一個修改做完就新增…" : "正在新增…" };
    }
    if (!this.mergeOf(live, null)) return { done: false, message: "沒有合適的合併候選" };
    const claimed = this.host.sql.exec(`UPDATE taxonomy_suggestions SET state = 'merging', message = NULL
      WHERE id = ? AND state IN ('open', 'notified')`, id);
    if (!claimed.rowsWritten) return { done: false, message: "正在處理，請稍候" };
    log("INFO", "taxonomy_suggestion_merge_claimed", { id });
    return { done: true, message: this.jobs.active() ? "上一個修改做完就合併…" : "正在合併…" };
  }

  /**
   * 新增（背景）：分類是累積到的收件匣頁面，加上由它們整理出的卡片（還是建議時的分類才改）；標籤是累積到的卡片。
   */
  private async adopt(row: Row): Promise<void> {
    const items = this.items(row.id);
    const pages: Array<{ db: "inbox" | "cards"; page: string; expect: string | null }> = [];
    if (row.field === "category") {
      for (const item of items) {
        pages.push({ db: "inbox", page: item.page_id, expect: item.from_label });
        if (!item.source_key) continue;
        for (const card of this.host.sql.exec<{ card_page_id: string; card: string }>(`SELECT card_page_id, card FROM organized
          WHERE source_key = ? AND undone_at IS NULL ORDER BY id`, item.source_key).toArray()) {
          const category = parse<{ category?: string }>(card.card, {}).category;
          if (category) pages.push({ db: "cards", page: card.card_page_id, expect: category });
        }
      }
    } else {
      for (const item of items) pages.push({ db: "cards", page: item.page_id, expect: null });
    }
    const result = await this.jobs.startAdopt(row.field, row.name, row.hint, pages, `suggest:${row.id}`);
    if (result.done) {
      this.set(row.id, { state: "added", job: result.job, closed_at: this.host.clock(), message: result.message,
        notice: row.notice_id ? "pending" : null, view: "main" });
    } else {
      this.set(row.id, { state: "notified", message: result.message, notice: row.notice_id ? "pending" : null, view: "main" });
    }
    log("INFO", "taxonomy_suggestion_adopt", { id: row.id, done: result.done });
  }

  /** 合併（背景）：走既有的合併（第 2c 步），建議留著；合併完重新挑候選。 */
  private async merge(row: Row): Promise<void> {
    const pick = this.mergeOf(row, null);
    if (!pick) {
      this.set(row.id, { state: "notified", message: "合併候選已經不在了", merge: null, view: "main", notice: row.notice_id ? "pending" : null });
      return;
    }
    const result = await this.jobs.start(row.field === "category"
      ? { kind: "mergeCategory", name: pick.name, into: pick.into } : { kind: "mergeTag", name: pick.name, into: pick.into },
    `suggest:${row.id}`);
    this.set(row.id, { state: "notified", message: result.message, merge: result.done ? null : row.merge, view: "main",
      notice: row.notice_id ? "pending" : null });
    log("INFO", "taxonomy_suggestion_merge", { id: row.id, done: result.done });
  }

  // ── 通知 ─────────────────────────────────────────────

  private appUrl(): string | null {
    const origin = this.host.store.metaText(ORIGIN_KEY);
    return origin ? `${origin}${MINIAPP_PATH}#taxonomy` : null;
  }

  /** 通知的文字與按鈕：已新增、已取消時是結果（沒有按鈕）。 */
  private noticeOf(row: Row, info: SuggestionInfo): { text: string; buttons: CommandButton[] } {
    const what = row.field === "category" ? "分類" : "標籤";
    if (row.state === "added") return { text: `✅ ${row.message ?? `已新增${what}「${row.name}」。`}`, buttons: [] };
    if (row.state === "cancelled") return { text: `已取消建議新增${what}「${row.name}」。`, buttons: [] };
    const { focus, full } = suggestFocus(info.used, info.limit);
    if (row.view === "confirm" && info.merge) {
      return { text: mergeConfirmText({ ...info, merge: info.merge }), buttons: suggestButtons(row.id, "confirm",
        { focus, full, merge: true, appUrl: null }) };
    }
    const text = suggestionText(info) + (row.message ? `\n\n${row.message}` : "");
    return { text, buttons: suggestButtons(row.id, "main", { focus, full, merge: Boolean(info.merge), appUrl: this.appUrl() }) };
  }

  /**
   * 送通知（靜音）或改原本那則。先記 sending 再送；Telegram 限流（429，確定沒送出）時留著等限流結束再送，
   * 其他失敗記 failed、不重送（避免重複訊息；管理畫面看得到建議）。改不了原本那則時另發一則。
   */
  private async sendNotice(row: Row): Promise<void> {
    const { host } = this;
    if (host.store.pausedUntil("telegram_pause") > host.clock()) return;
    const owner = host.owner;
    if (!owner || !host.telegram.token) {
      this.set(row.id, { notice: "failed" });
      return;
    }
    const claimed = host.sql.exec("UPDATE taxonomy_suggestions SET notice = 'sending' WHERE id = ? AND notice = 'pending'", row.id);
    if (!claimed.rowsWritten) return;
    const { text, buttons } = this.noticeOf(row, this.info(row, await this.counts()));
    try {
      if (row.notice_id) {
        try {
          await host.telegram.edit(owner, text, row.notice_id, buttons);
          this.set(row.id, { notice: "sent" });
          return;
        } catch (error) {
          if (error instanceof ApiError && error.status === 429) throw error;
          log("WARN", "taxonomy_suggestion_edit_failed", { status: statusOf(error) });
        }
      }
      const id = await host.telegram.notify(owner, text, { silent: true, buttons });
      this.set(row.id, { notice: "sent", notice_id: id });
    } catch (error) {
      const limited = error instanceof ApiError && error.status === 429;
      if (limited) host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
      this.set(row.id, { notice: limited ? "pending" : "failed" });
      log("WARN", "taxonomy_suggestion_notice_failed", { status: statusOf(error) });
    }
  }

  // ── 管理畫面 ─────────────────────────────────────────────

  /** 管理畫面「分類」分頁的待處理建議（到門檻的）與累積中的（Q44）。 */
  async list(): Promise<{ ready: SuggestionView[]; accumulating: SuggestionView[] }> {
    const rows = this.host.sql.exec<Row>(`SELECT * FROM taxonomy_suggestions WHERE state IN (${LIVE.map(() => "?").join(", ")})
      ORDER BY id`, ...LIVE).toArray();
    const counts = rows.length ? await this.counts() : null;
    const threshold = this.threshold();
    const ready: SuggestionView[] = [];
    const accumulating: SuggestionView[] = [];
    for (const row of rows) {
      const info = this.info(row, counts);
      const { focus, full } = suggestFocus(info.used, info.limit);
      const view: SuggestionView = {
        id: row.id, field: row.field, name: row.name, hint: row.hint, reason: row.reason, state: row.state, count: info.items.length,
        items: info.items.slice(0, 10), from: fromText(info.items),
        merge: info.merge,
        focus, full, message: row.message,
      };
      (row.state === "open" && info.items.length < threshold ? accumulating : ready).push(view);
    }
    return { ready, accumulating };
  }
}
