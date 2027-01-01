// 卡片向量（#14，2026-12-04 使用者同意）：VaultDO 用 Workers AI 的 bge-m3 把「標題＋摘要＋重點」轉成向量，
// 存在自己的資料庫（不用 Vectorize：/audit 要讀全部向量，卡片數量少，自己算就好；見 ADR 0007）。
// 這裡只放純函式：要轉成向量的文字、向量的儲存格式、用量估算與 /audit 的候選。

/** 嵌入模型。輸出維度官方頁面沒寫，以實際回傳的長度為準。 */
export const EMBED_MODEL = "@cf/baai/bge-m3";
/** 一次呼叫最多幾段文字（模型的 text 陣列上限是 100，2026-12-04 查證）。 */
export const EMBED_BATCH = 20;
/** 每張卡片送去轉向量的文字上限（字元）：摘要與重點通常不到 1,000 字。 */
export const EMBED_TEXT_MAX = 4000;
/** bge-m3 每百萬輸入 token 的 Neurons（Workers AI 定價頁，2026-12-04 查證）。 */
const NEURONS_PER_MILLION_TOKENS = 1075;

/**
 * 要轉成向量的文字：標題、摘要與「重點」的每一點（含「細節」底下的子項目）。
 * 不含來源、逐字稿與圖片：逐字稿太長、雜訊多（2026-12-04 使用者同意）。
 * 例外：來源底下「文中提到的資源」的名稱加在最後一行（#200，2026-12-16 使用者同意 /find 能用資源名稱找到卡片）。
 */
export function embedText(title: string, body: string): string {
  const sections = body.split(/\n(?=## )/u);
  // 摘要是第一個標題之前的段落；ADR 0009 起來源在最上面，摘要接在「來源」清單之後（清單與連結狀態那行不算）。
  const paragraphs = (section: string): string[] => section.split("\n").filter((l) => l.trim() && !/^\s*-\s/u.test(l))
    .map((l) => l.trim()).filter((l) => !l.startsWith("!") && !l.startsWith("#") && !/^(?:連結失效|這次沒讀到連結|（)/u.test(l));
  const sourceSection = sections.find((s) => s.startsWith("## 來源"));
  // 主題卡（ADR 0009）的來源小節（### 標題）在主題摘要之後：只取小節前的主題摘要。
  const topOnly = (section: string): string => section.split(/\n(?=### )/u)[0];
  const summary = [...(sections[0].startsWith("## ") ? [] : paragraphs(topOnly(sections[0]))),
    ...(sourceSection ? paragraphs(topOnly(sourceSection)) : [])].join("\n");
  const points = (sections.find((s) => s.startsWith("## 重點")) ?? "").split("\n")
    .map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
  // 來源底下「文中提到的資源」的名稱（#200）：/find 用 repo 或工具名稱也找得到卡片。
  const resources = [...(sourceSection ?? "").matchAll(/^ {4}- \[([^\]\n]+)\]\(/gmu)].map((m) => m[1].replace(/\\(.)/gu, "$1").trim());
  return [title.trim(), summary, ...points, ...(resources.length ? [`提到的資源：${resources.join("、")}`] : [])]
    .filter(Boolean).join("\n").slice(0, EMBED_TEXT_MAX);
}

/** bge-m3 這麼多輸入 token 的 Neurons。 */
export const tokenNeurons = (tokens: number): number => tokens * NEURONS_PER_MILLION_TOKENS / 1e6;

/**
 * 依字元估 token 數：中日韓文字每個約 0.75、其他字元約 0.35，每段另加頭尾 2 個。
 * 2026-12-30、12-31 整日的官方數字比原本的 0.65／0.3 多約 16%，所以調高（#332）。
 */
export function estimateTokens(texts: readonly string[]): number {
  return texts.reduce((n, t) => {
    const wide = t.match(/[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/gu)?.length ?? 0;
    return n + wide * 0.75 + (t.length - wide) * 0.35 + 2;
  }, 0);
}

/** 估算這批文字用掉的 Neurons：模型不回傳 token 數，只能依字元估。 */
export const embedNeurons = (texts: readonly string[]): number => tokenNeurons(estimateTokens(texts));

/** 向量存成 Float32 的位元組（SQLite BLOB）。 */
export function encodeVector(values: ArrayLike<number>): Uint8Array {
  return new Uint8Array(Float32Array.from(values).buffer);
}

/** SQLite 讀回的 BLOB（ArrayBuffer 或 Uint8Array）轉回向量。 */
export function decodeVector(blob: ArrayBuffer | Uint8Array): Float32Array {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  return new Float32Array(bytes.slice().buffer);
}

/** 正規化成長度 1（之後用內積當餘弦相似度）；零向量維持零。 */
export function normalize(values: ArrayLike<number>): Float32Array {
  const v = Float32Array.from(values);
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** 稽核用的一張卡片：vector 已正規化。text 是轉向量的文字（給模型判斷用）。 */
export interface AuditCard {
  id: string;
  title: string;
  category: string;
  tags: string[];
  text: string;
  vector: Float32Array;
}

/** /audit 的候選：內容離自己的標籤或分類較遠，離別的標籤或分類較近。 */
export interface AuditCandidate {
  id: string;
  title: string;
  category: string;
  tags: string[];
  text: string;
  /** 比自己的標籤更近的其他標籤、分類（近的在前，各最多 3 個）。 */
  suggestTags: string[];
  suggestCategories: string[];
  /** 差距：最近的其他標籤或分類，比自己最遠的標籤或分類近多少（越大越可疑）。 */
  score: number;
}

/** 至少幾張卡片的標籤或分類才拿來比較（太少時中心不穩）。 */
export const AUDIT_MIN_GROUP = 3;

/** 一個標籤或分類：所屬卡片向量的總和與它的長度平方（算相似度只要內積，不必每次正規化）。 */
export interface Group { sum: Float32Array; count: number; norm2: number }
/** 標籤與分類的中心（VaultDO 分段計算時存在 SQLite，#30 之後）。 */
export interface Groups { tags: Map<string, Group>; categories: Map<string, Group> }

/** 把一張卡片的向量加進它的標籤與分類（分段計算：每次加一批卡片）。 */
export function addToGroups(groups: Groups, card: Pick<AuditCard, "category" | "tags" | "vector">): void {
  const add = (map: Map<string, Group>, key: string) => {
    const g = map.get(key) ?? { sum: new Float32Array(card.vector.length), count: 0, norm2: 0 };
    if (g.sum.length !== card.vector.length) return;
    for (let i = 0; i < g.sum.length; i++) g.sum[i] += card.vector[i];
    g.count += 1;
    map.set(key, g);
  };
  for (const tag of card.tags) add(groups.tags, tag);
  add(groups.categories, card.category);
}

/** 加完全部卡片後：太小的組（少於 AUDIT_MIN_GROUP 張）拿掉，算長度平方。 */
export function finishGroups(groups: Groups): void {
  for (const map of [groups.tags, groups.categories]) {
    for (const [key, g] of map) {
      if (g.count < AUDIT_MIN_GROUP) map.delete(key);
      else g.norm2 = dot(g.sum, g.sum);
    }
  }
}

/**
 * 卡片和一組中心的餘弦相似度；卡片屬於這組時先扣掉自己（不然自己會把中心拉近）。
 * 卡片向量已正規化：cos(v, S) = v·S ／ |S|；扣掉自己是 (v·S − 1) ／ √(|S|² − 2 v·S + 1)。
 */
function similarity(card: Pick<AuditCard, "vector">, g: Group, own: boolean): number {
  const d = dot(card.vector, g.sum);
  const self = own ? dot(card.vector, card.vector) : 0;
  const norm2 = own ? g.norm2 - 2 * d + self : g.norm2;
  return norm2 > 1e-12 ? (d - self) / Math.sqrt(norm2) : 0;
}

/** 和自己的組比，其他組近多少；回傳差距與比較近的其他組（近的在前）。 */
function compare(card: Pick<AuditCard, "vector">, own: string[], all: Map<string, Group>): { gap: number; closer: string[] } {
  const owned = own.filter((k) => all.has(k) && all.get(k)!.sum.length === card.vector.length);
  if (!owned.length) return { gap: 0, closer: [] };
  const worst = Math.min(...owned.map((k) => similarity(card, all.get(k)!, true)));
  const others = [...all].filter(([k, g]) => !own.includes(k) && g.sum.length === card.vector.length)
    .map(([k, g]) => [k, similarity(card, g, false)] as const)
    .filter(([, s]) => s > worst).sort((a, b) => b[1] - a[1]);
  return { gap: others.length ? others[0][1] - worst : 0, closer: others.slice(0, 3).map(([k]) => k) };
}

/**
 * 找出標籤或分類可能標錯的卡片：每個標籤、分類取所屬卡片向量的中心，卡片離自己的標籤（或分類）比離另一個標籤（或分類）遠，
 * 就列為候選。依差距由大到小，最多 limit 張。向量只是相似度，候選要交給模型或使用者判斷（#14）。
 */
export function auditCandidates(cards: readonly AuditCard[], { limit = 20 }: { limit?: number } = {}): AuditCandidate[] {
  const dims = cards[0]?.vector.length ?? 0;
  const usable = cards.filter((c) => c.vector.length === dims && dims > 0);
  const groups: Groups = { tags: new Map(), categories: new Map() };
  for (const c of usable) addToGroups(groups, c);
  finishGroups(groups);
  const out: AuditCandidate[] = [];
  for (const c of usable) {
    const scored = scoreCard(c, groups);
    if (scored) out.push({ id: c.id, title: c.title, category: c.category, tags: c.tags, text: c.text, ...scored });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** 一張卡片的可疑程度：離自己的標籤或分類比離別的遠時回傳差距與比較近的標籤、分類；不可疑時為 null。 */
export function scoreCard(card: Pick<AuditCard, "category" | "tags" | "vector">, groups: Groups):
  { score: number; suggestTags: string[]; suggestCategories: string[] } | null {
  const t = compare(card, card.tags, groups.tags);
  const k = compare(card, [card.category], groups.categories);
  const score = Math.max(t.gap, k.gap);
  return score > 0 ? { score, suggestTags: t.closer, suggestCategories: k.closer } : null;
}

/**
 * 找最相似的卡片（#26，「可能同主題」與建卡片時參考的標籤）：query 與卡片向量都已正規化，用內積當餘弦相似度；
 * 依相似度由高到低，最多 limit 張。維度和查詢不同的卡片（換過模型、還沒重算）略過。
 */
export function nearestCards<T extends { vector: Float32Array }>(query: Float32Array, cards: readonly T[], limit: number):
  Array<T & { score: number }> {
  return cards.filter((c) => c.vector.length === query.length && query.length > 0)
    .map((c) => ({ ...c, score: dot(query, c.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** 相似卡片（VaultDO.similarCards 的結果，#26）：score 是餘弦相似度；null 是只用關鍵字找到的（只有 /find，#266）。 */
export interface SimilarCard { id: string; title: string; category: string; tags: string[]; score: number | null;
  /** /find 才有：標題或內文命中查詢的關鍵字（core/find.ts 的 hybridRank）。 */
  keyword?: boolean;
  /** /find 才有（#267）：原文網址（卡片的第一個來源；媒體分享沒有），以及併入的小節裡符合查詢的幾個。 */
  url?: string; sections?: FoundSection[] }
/** 符合查詢的小節：url 是那個小節的原文網址，對不到時是 null。 */
export interface FoundSection { title: string; url: string | null }

/** 分類與標籤合成一個字串（標籤排序，順序不同視為相同）：/audit 判斷紀錄與判斷快取比對用。 */
export function labelsKey(category: string, tags: readonly string[]): string {
  return [category, ...[...tags].sort()].join("\n");
}

/** /audit 判斷紀錄比對用的文字（#30，舊格式的紀錄）：轉向量的文字雜湊加上分類與標籤（標籤排序，順序不同視為相同）。 */
export function auditMarkText(textHash: string, category: string, tags: readonly string[]): string {
  return [textHash, category, ...[...tags].sort()].join("\n");
}
