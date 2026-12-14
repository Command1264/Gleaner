// 線上分類與整理時自動建議新分類或標籤（#133 第 5 步，2026-12-11 使用者同意 Q38～Q44）。純邏輯：
// - 模型回傳的「建議新增」（name、hint、reason）怎麼寫進提示與 schema、怎麼檢查（Q38）。
// - 相近名稱算同一個：給模型看正在累積的名稱請它照抄，再把只差空白、全半形、大小寫的名稱合併（suggestKey，Q39）。
// - 門檻（預設 10，2～100，分類與標籤共用，Q40）與按鈕要建議按哪一個（用量 80%、100%，Q42）。
// - 門檻到時請分類模型挑一對合併候選（卡片少、名稱與適用內容相近，Q41）。
import { MAX_HINT, MAX_NAME, MAX_NOTION_OPTIONS, OTHER_TAG, type Taxonomy, UNKNOWN_CATEGORY, cardTagNames } from "./taxonomy.ts";

export type SuggestField = "category" | "tag";

/** 模型建議新增的分類或標籤：名稱、適用內容（分類）或什麼時候加（標籤）、為什麼現有的都不合適。 */
export interface Suggestion { name: string; hint: string; reason: string }

/** 理由最多幾個字（通知與管理畫面顯示用）。 */
export const MAX_REASON = 120;

/** 「建議新增」的 JSON 結構：沒有建議時三個都是空字串（結構化輸出要每個欄位都有）。 */
export const SUGGEST_SCHEMA = {
  type: "object",
  properties: { name: { type: "string" }, hint: { type: "string" }, reason: { type: "string" } },
  required: ["name", "hint", "reason"],
  additionalProperties: false,
} as const;

/** 門檻（Q40）：同一個建議累積到幾筆分享（分類）或幾張卡片（標籤）才通知。 */
export const DEFAULT_SUGGEST_THRESHOLD = 10;
export const MIN_SUGGEST_THRESHOLD = 2;
export const MAX_SUGGEST_THRESHOLD = 100;

/** 設定值 → 門檻：不是整數時用預設值，超出範圍時取最接近的值。 */
export function suggestThreshold(value: string | undefined | null): number {
  const n = Number(String(value ?? "").trim());
  if (!String(value ?? "").trim() || !Number.isFinite(n)) return DEFAULT_SUGGEST_THRESHOLD;
  return Math.min(Math.max(Math.round(n), MIN_SUGGEST_THRESHOLD), MAX_SUGGEST_THRESHOLD);
}

/** 比對用的名稱：去掉空白、全形轉半形（NFKC）、英文轉小寫。只差這些的名稱算同一個建議（Q39）。 */
export const suggestKey = (name: string): string => name.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();

/** 某個欄位目前有的名稱（分類含固定的「待補資料」，標籤含「其他」）。 */
const existingNames = (field: SuggestField, t: Taxonomy): string[] =>
  field === "category" ? [...t.categories.map((c) => c.name), UNKNOWN_CATEGORY] : [...cardTagNames(t), OTHER_TAG];

/**
 * 檢查模型的「建議新增」：名稱空白（沒有建議）、太長、有逗號（Notion 的選項名稱不能有逗號）、
 * 和現有的分類或標籤只差格式時當成沒有建議。適用內容與理由太長時截斷。
 */
export function parseSuggestion(raw: unknown, field: SuggestField, t: Taxonomy): Suggestion | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.replace(/\s+/gu, " ").trim() : "";
  if (!name || name.length > MAX_NAME || /[,，]/u.test(name)) return null;
  const key = suggestKey(name);
  if (existingNames(field, t).some((n) => suggestKey(n) === key)) return null;
  const text = (v: unknown, max: number): string => {
    const s = typeof v === "string" ? v.replace(/\s+/gu, " ").trim() : "";
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  return { name, hint: text(r.hint, MAX_HINT), reason: text(r.reason, MAX_REASON) };
}

/**
 * 提示裡的規則（system，不常改變）：只有清單裡真的沒有合適的才建議，概念要寬（#133 的寬度原則）。
 */
export function suggestRule(field: SuggestField): string {
  const what = field === "category" ? "分類" : "標籤";
  const hint = field === "category" ? "適用內容（一句話，分類模型照這段判斷）" : "什麼時候加這個標籤（一句話）";
  return [
    `- suggest：只有上面的${what}清單裡真的沒有合適的，才建議新增一個${what}：name 是名稱，hint 是${hint}，reason 是為什麼現有的都不合適。`,
    `  ${what}要是涵蓋範圍廣的概念（不是名稱要長）；單一產品名、人名或服務名不要單獨成為${what}，改用範圍更廣的概念。`,
    `  有「正在累積的建議${what}」而且合適時，name 照抄那個名稱。現有的${what}合適時，name、hint、reason 都給空字串。`,
  ].join("\n");
}

/** 提示裡這筆素材之後的一行：正在累積的建議名稱（每次可能不同，不放進快取的部分）；沒有時不放。 */
export function pendingLine(field: SuggestField, names: readonly string[]): string | null {
  return names.length ? `正在累積的建議${field === "category" ? "分類" : "標籤"}：${names.join("、")}` : null;
}

/**
 * 按鈕要建議按哪一個（Q42、#133 第 5 步）：平時「建議新增」；用到平台上限的 80% 改建議合併；
 * 到 100% 時「建議新增」不能按（full）。順序永遠是「建議新增、建議合併、取消」。
 */
export function suggestFocus(used: number, limit: number = MAX_NOTION_OPTIONS): { focus: "add" | "merge"; full: boolean } {
  return { focus: used >= limit * 0.8 ? "merge" : "add", full: used >= limit };
}

/** 合併候選：把 name 併入 into。 */
export interface MergePick { name: string; into: string }

/** 合併候選的 JSON 結構：找不到合適的一對時兩個都是空字串。 */
const MERGE_SCHEMA = {
  type: "object",
  properties: { name: { type: "string" }, into: { type: "string" } },
  required: ["name", "into"],
  additionalProperties: false,
} as const;

/**
 * 請分類模型挑一對合併候選（Q41）：給它目前的分類或標籤、說明與卡片張數，挑一個「卡片少、名稱與適用內容
 * 和另一個相近」的併入另一個。找不到時給空字串，不硬挑。
 */
export function buildMergePrompt(field: SuggestField, t: Taxonomy, counts: Record<string, number>):
  { system: string; user: string; schema: Record<string, unknown> } {
  const what = field === "category" ? "分類" : "標籤";
  const list = field === "category"
    ? t.categories.map((c) => ({ name: c.name, note: c.hint }))
    : t.tagGroups.flatMap((g) => g.tags.filter((tag) => tag.name !== OTHER_TAG).map((tag) => ({ name: tag.name, note: tag.guide })));
  const system = [
    `你幫使用者整理知識卡片的${what}清單。清單快滿了或有人建議新增${what}時，看看有沒有可以合併的一對。`,
    `- 從卡片少的${what}裡，挑一個名稱與說明和另一個${what}相近、併過去也不會混淆的，把它（name）併入另一個（into）。`,
    "- 兩個名稱都照抄清單裡的。找不到合適的一對時，name 和 into 都給空字串，不要硬挑。",
    "- 只輸出 JSON：{\"name\":…, \"into\":…}",
  ].join("\n");
  const user = [`${what}清單（名稱｜卡片張數｜說明）：`,
    ...list.map((x) => `- ${x.name}｜${counts[x.name] ?? 0} 張｜${x.note || "（沒有說明）"}`)].join("\n");
  return { system, user, schema: MERGE_SCHEMA };
}

/** 檢查模型挑的合併候選：兩個都要在清單裡、不能一樣，「其他」不能被併掉；不符合時當成沒有。 */
export function parseMergePick(raw: unknown, field: SuggestField, t: Taxonomy): MergePick | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const name = typeof v.name === "string" ? v.name.trim() : "";
  const into = typeof v.into === "string" ? v.into.trim() : "";
  if (!name || !into || name === into || name === OTHER_TAG) return null;
  const names = new Set(field === "category" ? t.categories.map((c) => c.name) : cardTagNames(t));
  return names.has(name) && names.has(into) ? { name, into } : null;
}

/** 通知與管理畫面裡列出的累積項目最多幾筆（其餘寫「還有 n 筆」）。 */
export const MAX_LISTED_ITEMS = 10;

/** 一個建議的內容（通知文字與管理畫面共用）。 */
export interface SuggestionInfo {
  field: SuggestField;
  name: string;
  hint: string;
  reason: string;
  /** 累積到的頁面標題與當時的分類（新的在前）。 */
  items: ReadonlyArray<{ title: string; from: string }>;
  /** 目前用了幾個選項，上限 limit。 */
  used: number;
  limit: number;
  /** 合併候選與卡片張數；null 是還沒挑或找不到。 */
  merge: (MergePick & { count: number; intoCount: number }) | null;
}

const unit = (field: SuggestField): string => (field === "category" ? "筆分享" : "張卡片");
const what = (field: SuggestField): string => (field === "category" ? "分類" : "標籤");

/** 合併候選的一句話：「把「A」（3 張）併入「B」（20 張）」。 */
export const mergeText = (m: { name: string; into: string; count: number; intoCount: number }): string =>
  `把「${m.name}」（${m.count} 張）併入「${m.into}」（${m.intoCount} 張）`;

/** 累積到的頁面來自哪些分類：「教學 5、工具 3」（多的在前）。 */
export function fromText(items: ReadonlyArray<{ from: string }>): string {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.from, (counts.get(item.from) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join("、");
}

/** 門檻到時的通知文字（Q42）：名稱、適用內容、理由、累積的標題、來自哪些分類、目前用量與合併候選。 */
export function suggestionText(s: SuggestionInfo): string {
  const listed = s.items.slice(0, MAX_LISTED_ITEMS).map((item) => `・${item.title}`);
  const more = s.items.length - listed.length;
  const { full, focus } = suggestFocus(s.used, s.limit);
  return [
    `💡 建議新增${what(s.field)}「${s.name}」（累積 ${s.items.length} ${unit(s.field)}）`,
    ...(s.hint ? [`${s.field === "category" ? "適用內容" : "什麼時候加"}：${s.hint}`] : []),
    ...(s.reason ? [`理由：${s.reason}`] : []),
    "",
    ...listed,
    ...(more > 0 ? [`…還有 ${more} 筆`] : []),
    `原本的分類：${fromText(s.items)}`,
    "",
    `目前${what(s.field)} ${s.used}／${s.limit} 個${full ? "（已滿，要先合併才能新增）" : focus === "merge" ? "（快滿了，建議先合併）" : ""}。`,
    s.merge ? `合併候選：${mergeText(s.merge)}。` : "沒有合適的合併候選。",
  ].join("\n");
}

/** 按「建議合併」之後的確認文字：會動到幾張卡片、可以復原。 */
export function mergeConfirmText(s: SuggestionInfo & { merge: NonNullable<SuggestionInfo["merge"]> }): string {
  return [
    `確定要${mergeText(s.merge)}嗎？`,
    `用到「${s.merge.name}」的 ${s.merge.count} 張卡片${s.field === "category" ? "與收件匣頁面" : ""}會改成「${s.merge.into}」，` +
      "在背景逐頁修改，7 天內可以按「全部復原」。",
    `建議新增的「${s.name}」會留著。`,
  ].join("\n");
}
