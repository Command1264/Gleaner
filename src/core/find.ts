// /find：用一句模糊的話找回卡片（ADR 0008，2026-12-06 使用者同意）。查詢轉成 bge-m3 向量，和卡片向量比餘弦相似度，
// 再混入標題與內文的關鍵字比對（2026-12-08 使用者同意：只查「Discord」找不到 RustCord 的卡片），列出最像的幾張；
// 只用 Workers AI 一次嵌入，不花 Claude 費用。這裡只放純函式：查詢文字、混合排名與回覆文字。
import { pageUrl } from "./cards.ts";
import { nearestCards, type SimilarCard } from "./vectors.ts";

/** 一次列幾張卡片。 */
export const FIND_LIMIT = 8;
/** 查詢文字上限（字元）：一句話就夠，太長只是多花嵌入額度。 */
export const FIND_QUERY_MAX = 500;
/**
 * 最像的卡片低於這個相似度時，提醒可能沒有相關卡片（仍列出結果）。2026-12-06 用 345 張卡片實測：
 * 相關的查詢第一名多在 0.55～0.70，卡片庫沒有的主題（修腳踏車、晚餐）第一名約 0.45～0.51（docs/research/find-eval.md）。
 */
export const FIND_WEAK_SCORE = 0.52;

/** 混合排名（reciprocal rank fusion）的平滑常數：常用值 60，名次差距的影響比較平緩。 */
const RRF_K = 60;
/** 關鍵字名次的平滑常數：比向量小，命中關鍵字多的卡片明顯排前面（只查「Rust Discord」時兩個都中的排第一）。 */
const RRF_K_KEYWORD = 10;

/**
 * 查詢拆成關鍵字：轉小寫，以空白與標點分開，去掉重複與只有一個字元的詞。中文沒有空白，一整段算一個詞，
 * 所以模糊的一句話通常不會命中，排名和只用向量相同。
 */
export function keywordTerms(query: string): string[] {
  const terms = query.toLowerCase().split(/[\s\p{P}\p{S}]+/u).filter((t) => [...t].length >= 2);
  return [...new Set(terms)];
}

/**
 * /find 的混合排名：向量相似度的名次和關鍵字的名次用 reciprocal rank fusion 合併（向量 1／(60＋名次)、關鍵字 1／(10＋名次) 相加）。
 * 關鍵字分數：每個詞在標題出現得 2 分、只在內文出現得 1 分，乘上 IDF（越少卡片有越重要）；
 * 超過四分之一卡片（至少 2 張）都有的詞不算，避免「AI」這類常見字把整批卡片拉上來。
 * score 仍是向量相似度（回覆裡顯示的值）；keyword 表示有命中關鍵字。
 */
export function hybridRank<T extends { title: string; text: string; vector: Float32Array }>(
  query: Float32Array, raw: string, cards: readonly T[], limit: number): Array<T & { score: number; keyword: boolean }> {
  const ranked = nearestCards(query, cards, cards.length);
  const lower = ranked.map((c) => ({ title: c.title.toLowerCase(), text: c.text.toLowerCase() }));
  const n = ranked.length;
  const weights = keywordTerms(raw).map((term) => {
    const df = lower.filter((c) => c.text.includes(term) || c.title.includes(term)).length;
    return { term, idf: df > 0 && df <= Math.max(2, n / 4) ? Math.log(1 + n / df) : 0 };
  }).filter((w) => w.idf > 0);
  const kw = lower.map((c) => weights.reduce((s, w) => s + (c.title.includes(w.term) ? 2 : c.text.includes(w.term) ? 1 : 0) * w.idf, 0));
  // 關鍵字名次：分數相同的卡片同名次（1 起算）；沒命中的不加分。
  const distinct = [...new Set(kw.filter((s) => s > 0))].sort((a, b) => b - a);
  const fused = ranked.map((c, i) => {
    const k = kw[i] > 0 ? 1 / (RRF_K_KEYWORD + distinct.indexOf(kw[i]) + 1) : 0;
    return { card: { ...c, keyword: kw[i] > 0 }, fused: 1 / (RRF_K + i + 1) + k };
  });
  return fused.sort((a, b) => b.fused - a.fused).slice(0, limit).map((f) => f.card);
}

export const FIND_USAGE_TEXT = "用一句話描述想找的內容，例如：\n/find 怎麼用很少的顯卡記憶體訓練大模型";

/** /find 的結果：找到的卡片；沒有開卡片匯出；Workers AI 沒開或額度快用完；嵌入失敗。 */
export type FindOutcome =
  | { kind: "cards"; cards: SimilarCard[] }
  | { kind: "no_vault" }
  | { kind: "unavailable" }
  | { kind: "failed" };

/** 指令後面的文字（去掉 /find 與 Bot 名稱、頭尾空白）；沒有時為空字串。 */
export function findQuery(raw: string): string {
  return raw.trim().replace(/^\/find(?:@\w+)?/u, "").trim().slice(0, FIND_QUERY_MAX);
}

/** /find 的回覆：最像的在前，每張一行標題（分類、相似度）、一行 Notion 連結。 */
export function findText(query: string, outcome: FindOutcome): string {
  if (outcome.kind === "no_vault") return "還沒有開啟卡片匯出，沒有卡片向量可以搜尋。";
  if (outcome.kind === "unavailable") return "Workers AI 沒有開啟，或今天的額度快用完了，暫時不能搜尋；明天再試。";
  if (outcome.kind === "failed") return "搜尋暫時失敗，請稍後再傳一次。";
  if (!outcome.cards.length) return "還沒有算好向量的卡片；卡片匯出到 Obsidian 後會自動計算，稍後再試。";
  const lines = [`和「${query}」最像的 ${outcome.cards.length} 張卡片：`];
  if (outcome.cards[0].score < FIND_WEAK_SCORE && !outcome.cards[0].keyword) lines.push("（相似度都偏低，可能還沒有相關的卡片。）");
  outcome.cards.forEach((c, i) => {
    // 命中關鍵字的卡片可能排在相似度較高的卡片前面（hybridRank），標出來免得看起來排錯（2026-12-08 使用者要求）。
    const mark = c.keyword ? "含關鍵字，" : "";
    lines.push("", `${i + 1}. ${c.title}（${c.category}，${mark}相似度 ${c.score.toFixed(2)}）`, pageUrl(c.id));
  });
  return lines.join("\n");
}
