// 跟上使用者在 Notion 畫面裡改的選項名稱（#133 第 2d 步，2026-12-10 使用者同意 Q24～Q30）。純邏輯，不呼叫 Notion。
// Notion 畫面改名時選項 ID 不變，頁面用 ID 指向選項，所以那個資料庫的頁面自動顯示新名稱；但「分類」在收件匣與卡片資料庫
// 各有一份選項（ID 不同），只改一邊時另一邊還是舊名稱。Gleaner 寫入時用名稱，分類樹沒跟上的話 Notion 會自動建一個舊名稱的新選項。
// 所以每次檢查：用記住的選項 ID 找出改過名稱的 → 分類樹跟著改名（說明不變）→ 另一個資料庫還是舊名稱的，排背景工作逐頁改（Q25）。
// 兩邊改成不同名稱時以卡片資料庫為準。Notion 上不見的選項、分類樹沒有的選項只通知，不自動處理（Q26、Q27）。
import { OTHER_TAG, type Taxonomy, UNKNOWN_CATEGORY, checkTaxonomy } from "./taxonomy.ts";

export type OptionDb = "inbox" | "cards";
/** 要追蹤的欄位：收件匣與卡片資料庫的「分類」、卡片資料庫的「標籤」（收件匣的「標籤」是模型自由填的，不屬於分類樹）。 */
export interface OptionField { db: OptionDb; property: "分類" | "標籤" }
export interface NotionOption { id: string; name: string }
/** 記住的一個選項（上次檢查時 Notion 的名稱）。 */
export interface RememberedOption extends OptionField { id: string; name: string }
/** 一個欄位目前在 Notion 的選項。 */
export interface OptionSnapshot extends OptionField { options: NotionOption[] }

/** 跟著改名之後，某個資料庫還是別的名稱、要在背景逐頁改（2c 的背景工作，只改那個資料庫）。 */
export interface SyncRelabel { db: OptionDb; field: "category" | "tag"; from: string; to: string }
/** 一筆要通知使用者、Gleaner 不自動處理的事。 */
export interface SyncNote extends OptionField { kind: "missing" | "extra" | "manual"; name: string; detail?: string }

export interface SyncPlan {
  /** 有跟著改名時的新分類樹；沒有改名時是 null。 */
  taxonomy: Taxonomy | null;
  renames: Array<{ field: "category" | "tag"; from: string; to: string }>;
  relabels: SyncRelabel[];
  notes: SyncNote[];
  /** 這次檢查後要記住的選項（取代全部舊的紀錄）。 */
  remember: RememberedOption[];
}

const fold = (s: string) => s.trim().toLowerCase();
const key = (f: OptionField) => `${f.db}:${f.property}`;
export const placeText = (f: OptionField): string => `${f.db === "inbox" ? "收件匣" : "卡片資料庫"}的「${f.property}」`;

/**
 * 比對記住的選項 ID 與 Notion 目前的選項，算出要怎麼跟上。snapshots 只放有設定的資料庫（沒有卡片資料庫時不放卡片的欄位）。
 * 第一次（沒有記住任何 ID）用名稱對上 Notion 的選項再記下 ID（Q30）。
 */
export function planOptionSync(t: Taxonomy, remembered: readonly RememberedOption[], snapshots: readonly OptionSnapshot[]): SyncPlan {
  const plan: SyncPlan = { taxonomy: null, renames: [], relabels: [], notes: [], remember: [] };
  const snap = new Map(snapshots.map((s) => [key(s), s]));
  const memory = new Map<string, RememberedOption[]>();
  for (const r of remembered) memory.set(key(r), [...(memory.get(key(r)) ?? []), r]);
  const next: Taxonomy = { categories: t.categories.map((c) => ({ ...c })),
    tagGroups: t.tagGroups.map((g) => ({ ...g, tags: g.tags.map((tag) => ({ ...tag })) })) };
  /** 每個欄位裡已經被分類樹的某一項認領的選項 ID（剩下的就是分類樹沒有的選項）。 */
  const claimed = new Map<string, Set<string>>();

  /** 分類樹的名稱 name 在某個欄位目前的選項：先用記住的 ID，沒記過就用名稱找。不在 Notion 時是 null。 */
  const current = (f: OptionField, name: string): NotionOption | null => {
    const s = snap.get(key(f));
    if (!s) return null;
    const mem = (memory.get(key(f)) ?? []).find((r) => r.name === name);
    const byId = mem ? s.options.find((o) => o.id === mem.id) : undefined;
    if (byId) return byId;
    // 記住的 ID 不見了（在 Notion 刪掉了），或還沒記過：用名稱找（新增的選項、2c 背景工作加的選項）。
    return s.options.find((o) => o.name === name) ?? null;
  };
  const claim = (f: OptionField, o: NotionOption) => {
    if (!claimed.has(key(f))) claimed.set(key(f), new Set());
    claimed.get(key(f))!.add(o.id);
    plan.remember.push({ ...f, id: o.id, name: o.name });
  };

  /** 跟上一項（分類或標籤）：fields 是它在哪些欄位，順序是優先權（卡片資料庫在前）。回傳跟上之後的名稱。 */
  const follow = (field: "category" | "tag", name: string, fields: OptionField[], others: () => string[], fixed: boolean): string => {
    const now = fields.map((f) => ({ f, o: current(f, name) })).filter((x) => snap.has(key(x.f)));
    for (const { f, o } of now) if (o) claim(f, o);
    const renamed = now.find((x) => x.o && x.o.name !== name);
    let target = renamed?.o?.name ?? name;
    let refused = false;
    if (target !== name) {
      const kind = field === "category" ? "分類" : "標籤";
      if (fixed) {
        plan.notes.push({ ...renamed!.f, kind: "manual", name: target,
          detail: `「${name}」是固定的${kind}，Gleaner 不能跟著改名；請在 Notion 把「${target}」改回「${name}」` });
        target = name;
      } else if (others().some((n) => fold(n) === fold(target)) || /[,，]/u.test(target)) {
        plan.notes.push({ ...renamed!.f, kind: "manual", name: target,
          detail: `「${name}」在 Notion 改成「${target}」，但分類樹已經有同名的${kind}（或名稱有逗號）；請在 Notion 改成別的名稱，或到管理畫面合併` });
        target = name;
      } else {
        plan.renames.push({ field, from: name, to: target });
      }
      if (target === name) {
        // 沒有跟著改：記住的名稱維持分類樹的名稱，下次還認得這個選項（會再提醒，直到 Notion 改回來）。
        const kept = plan.remember.find((r) => key(r) === key(renamed!.f) && r.id === renamed!.o!.id);
        if (kept) kept.name = name;
        refused = true;
      }
    }
    for (const { f, o } of now) {
      // 沒有跟著改時，使用者改過名稱的那個欄位不動（已經通知請使用者在 Notion 處理）。
      if (refused && renamed && f === renamed.f) continue;
      if (!o) {
        // 只有記得它曾經在（在 Notion 刪掉了，Q26）才通知；從來沒有過的（例如收件匣還沒用過這個分類）不算。
        if ((memory.get(key(f)) ?? []).some((r) => r.name === name)) plan.notes.push({ ...f, kind: "missing", name: target });
      } else if (o.name !== target) {
        if (fold(o.name) === fold(target)) {
          // Notion 的選項名稱不分大小寫，加不了只差大小寫的新選項，只能請使用者在 Notion 改。
          plan.notes.push({ ...f, kind: "manual", name: o.name,
            detail: `請在 Notion 的${placeText(f)}把「${o.name}」改成「${target}」（只差大小寫，Gleaner 改不了）` });
        } else {
          plan.relabels.push({ db: f.db, field, from: o.name, to: target });
        }
      }
    }
    return target;
  };

  const categoryFields: OptionField[] = [{ db: "cards", property: "分類" }, { db: "inbox", property: "分類" }];
  for (const c of next.categories) {
    c.name = follow("category", c.name, categoryFields, () => next.categories.filter((x) => x !== c).map((x) => x.name), false);
  }
  // 「待補資料」只在收件匣，是固定的分類（程式寫死），不能改名。
  follow("category", UNKNOWN_CATEGORY, [{ db: "inbox", property: "分類" }], () => [], true);
  const allTags = next.tagGroups.flatMap((g) => g.tags);
  for (const tag of allTags) {
    tag.name = follow("tag", tag.name, [{ db: "cards", property: "標籤" }],
      () => allTags.filter((x) => x !== tag).map((x) => x.name), tag.name === OTHER_TAG);
  }

  // Notion 有、分類樹沒有的選項（Q27）：沒有被任何一項認領的。
  for (const s of snapshots) {
    for (const o of s.options) {
      if (claimed.get(key(s))?.has(o.id)) continue;
      // 改名之後另一邊排了背景工作的舊名稱，背景工作做完會移除，不必通知。
      if (plan.relabels.some((r) => r.db === s.db && r.from === o.name)) continue;
      plan.notes.push({ db: s.db, property: s.property, kind: "extra", name: o.name });
    }
  }

  if (plan.renames.length) {
    const errors = checkTaxonomy(next);
    if (errors.length) {
      // 不該發生（上面已經擋掉重複）：不改分類樹，只通知。
      plan.notes.push({ db: "cards", property: "分類", kind: "manual", name: "", detail: `分類樹沒有跟著改：${errors.join("；")}` });
      plan.renames = [];
      plan.relabels = [];
    } else {
      plan.taxonomy = next;
    }
  }
  return plan;
}
