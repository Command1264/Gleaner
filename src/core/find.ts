// /find：用一句模糊的話找回卡片（ADR 0008，2026-12-06 使用者同意）。查詢轉成 bge-m3 向量，和卡片向量比餘弦相似度，
// 再混入標題與內文的關鍵字比對（2026-12-08 使用者同意：只查「Discord」找不到 RustCord 的卡片），列出最像的幾張；
// 只用 Workers AI 一次嵌入，不花 Claude 費用。這裡只放純函式：查詢文字、混合排名與回覆文字。
import { pageUrl } from "./cards.ts";
import { type CommandButton, commandData } from "./command-buttons.ts";
import type { SimilarCard } from "./vectors.ts";

/** 一頁列幾張卡片（MCP 的 find_cards 預設也是這個數）。 */
export const FIND_LIMIT = 8;
/**
 * 一次搜尋保留幾張（預設），用「上一頁」「下一頁」翻（#260，2026-12-19 使用者要求）；翻頁只讀保留的結果，不再搜尋。
 * 管理畫面的設定「/find 最多找幾張」（GLEANER_FIND_KEEP）可以改成 FIND_LIMIT～FIND_KEEP_MAX 張。
 */
export const FIND_KEEP = 24;
/** 「/find 最多找幾張」的上限（10 頁）。張數多不多花 Workers AI：每次搜尋都只嵌入一次查詢、比對全部卡片。 */
export const FIND_KEEP_MAX = 80;

/** 設定值換成實際找幾張：沒設定或看不懂時 FIND_KEEP，超出範圍取最接近的值。 */
export function findKeep(value: string | undefined | null): number {
  const text = String(value ?? "").trim();
  const n = Math.floor(Number(text));
  if (!text || !Number.isFinite(n)) return FIND_KEEP;
  return Math.min(Math.max(n, FIND_LIMIT), FIND_KEEP_MAX);
}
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

const CN_DIGITS: Readonly<Record<string, number>> = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000 };

/** 一段中文數字（至少含一個數字字）轉成整數：「三千」3000、「兩萬三千」23000、「二零二六」2026（沒有單位時逐字讀）。 */
function chineseNumber(s: string): number {
  const chars = [...s];
  if (!chars.some((c) => c in CN_UNITS || c === "萬")) return Number(chars.map((c) => CN_DIGITS[c]).join(""));
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const c of chars) {
    if (c in CN_DIGITS) digit = CN_DIGITS[c];
    else if (c === "萬") { total += (section + digit || 1) * 10_000; section = 0; digit = 0; }
    else { section += (digit || 1) * CN_UNITS[c]; digit = 0; }
  }
  return total + section + digit;
}

/**
 * 數字寫法互通（#256，「3000 PR」找不到寫「三千 PR」的卡片）：中文數字、千分位、「3k」、「3千」「1.5萬」都轉成阿拉伯數字。
 * 查詢和卡片兩邊都轉，所以一般詞裡的數字字（「統一」→「統1」）兩邊一致，比對結果不變。只用在關鍵字比對，不改送去嵌入的文字。
 */
export function normalizeNumbers(text: string): string {
  return text
    .replace(/(\d)[,，](?=\d{3}(?!\d))/gu, "$1")
    .replace(/(\d+(?:\.\d+)?)\s*([kK千萬])(?![a-zA-Z])/gu, (_, n: string, unit: string) =>
      String(Math.round(Number(n) * (unit === "萬" ? 10_000 : 1000))))
    .replace(/[零〇一二兩三四五六七八九十百千萬]+/gu, (m) => /[零〇一二兩三四五六七八九]/u.test(m) ? String(chineseNumber(m)) : m);
}

/** 關鍵字比對用的寫法：轉小寫、數字寫法互通。查詢與卡片文字都用這個。 */
export function searchForm(text: string): string {
  return normalizeNumbers(text.toLowerCase());
}

/**
 * 查詢拆成關鍵字：轉成 searchForm（小寫、數字寫法互通），以空白與標點分開，去掉重複與只有一個字元的詞。中文沒有空白，一整段算一個詞，
 * 所以模糊的一句話通常不會命中，排名和只用向量相同。
 */
export function keywordTerms(query: string): string[] {
  const terms = searchForm(query).split(/[\s\p{P}\p{S}]+/u).filter((t) => [...t].length >= 2);
  return [...new Set(terms)];
}

/** 中文查詢詞和聯想詞「部分相同」的門檻：查詢詞至少幾個字、兩字組至少幾成出現在同一個聯想詞（「抓封包」對「網路封包分析」）。 */
const PARTIAL_MIN_CHARS = 3;
const PARTIAL_RATIO = 0.5;
const bigrams = (s: string): string[] => { const a = [...s]; return a.slice(0, -1).map((x, i) => x + a[i + 1]); };

/** 查詢詞在一張卡片得幾分：標題 2、和聯想詞完全相同 1.8、在聯想詞裡 1.5、在內文 1、和聯想詞部分相同 0.5。 */
function termPoint(c: { title: string; text: string; terms: readonly string[] }, term: string): number {
  if (c.title.includes(term)) return 2;
  if (c.terms.some((t) => t === term)) return 1.8;
  if (c.terms.some((t) => t.includes(term))) return 1.5;
  if (c.text.includes(term)) return 1;
  if ([...term].length >= PARTIAL_MIN_CHARS) {
    const want = bigrams(term);
    if (c.terms.some((t) => { const have = new Set(bigrams(t)); return want.filter((b) => have.has(b)).length / want.length >= PARTIAL_RATIO; })) {
      return 0.5;
    }
  }
  return 0;
}

const dot = (a: Float32Array, b: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/**
 * /find 的混合排名：向量相似度的名次和關鍵字的名次用 reciprocal rank fusion 合併（向量 1／(60＋名次)、關鍵字 1／(10＋名次) 相加）。
 * 向量相似度：卡片有聯想詞的短向量（「標題＋聯想詞」，#256）時取兩個向量的較高者。
 * 關鍵字分數：termPoint（標題 > 聯想詞 > 內文 > 和聯想詞部分相同）乘上 IDF（越少卡片有越重要）；
 * 超過四分之一卡片（至少 2 張）都有的詞不算，避免「AI」這類常見字把整批卡片拉上來。
 * 卡片的 search（先算好的 searchForm 標題與文字）優先，沒有時這裡轉；terms 是 searchForm 過的聯想詞。
 * score 是向量相似度（回覆裡顯示的值）；keyword 表示有命中關鍵字。
 */
export function hybridRank<T extends { title: string; text: string; vector: Float32Array; search?: { title: string; text: string };
  terms?: readonly string[]; short?: Float32Array }>(
  query: Float32Array, raw: string, cards: readonly T[], limit: number): Array<T & { score: number; keyword: boolean }> {
  const ranked = cards.filter((c) => c.vector.length === query.length && query.length > 0)
    .map((c) => ({ ...c, score: Math.max(dot(query, c.vector), c.short?.length === query.length ? dot(query, c.short) : -Infinity) }))
    .sort((a, b) => b.score - a.score);
  const forms = ranked.map((c) => ({ ...(c.search ?? { title: searchForm(c.title), text: searchForm(c.text) }), terms: c.terms ?? [] }));
  const n = ranked.length;
  const points = keywordTerms(raw).map((term) => forms.map((c) => termPoint(c, term)));
  const weights = points.map((p) => {
    const df = p.filter((x) => x > 0).length;
    return df > 0 && df <= Math.max(2, n / 4) ? Math.log(1 + n / df) : 0;
  });
  const kw = forms.map((_, i) => points.reduce((s, p, j) => s + p[i] * weights[j], 0));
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

/** 幾張卡片要分幾頁（至少 1 頁）。 */
export const findPageCount = (cards: number): number => Math.max(1, Math.ceil(cards / FIND_LIMIT));

/**
 * /find 回覆的翻頁按鈕（#260）：兩個都有時「上一頁」「下一頁」同一行，只有一個時單獨一行，只有一頁時沒有按鈕。
 * 按鈕帶目標頁碼（不是「往前／往後」），連按兩次也停在同一頁。messageNumber 是使用者那則 /find 的 message_id。
 */
export function findButtons(page: number, pages: number, messageNumber: number): CommandButton[] {
  const buttons: CommandButton[] = [];
  if (page > 0) buttons.push({ text: "上一頁", data: commandData("find", `p${page - 1}`, messageNumber) });
  if (page < pages - 1) {
    buttons.push({ text: "下一頁", data: commandData("find", `p${page + 1}`, messageNumber),
      ...(buttons.length ? { sameRow: true } : {}) });
  }
  return buttons;
}

/**
 * /find 的回覆：最像的在前，每張一行標題（分類、相似度）、一行 Notion 連結。
 * page 從 0 起算，每頁 FIND_LIMIT 張、編號接續；超過一頁時標題寫「第幾／幾頁」，相似度偏低的提醒只放第一頁。
 */
export function findText(query: string, outcome: FindOutcome, page = 0): string {
  if (outcome.kind === "no_vault") return "還沒有開啟卡片匯出，沒有卡片向量可以搜尋。";
  if (outcome.kind === "unavailable") return "Workers AI 沒有開啟，或今天的額度快用完了，暫時不能搜尋；明天再試。";
  if (outcome.kind === "failed") return "搜尋暫時失敗，請稍後再傳一次。";
  if (!outcome.cards.length) return "還沒有算好向量的卡片；卡片匯出到 Obsidian 後會自動計算，稍後再試。";
  const { cards } = outcome;
  const pages = findPageCount(cards.length);
  const at = Math.min(Math.max(0, page), pages - 1);
  const title = `和「${query}」最像的 ${cards.length} 張卡片`;
  const lines = [pages > 1 ? `${title}（第 ${at + 1}／${pages} 頁）：` : `${title}：`];
  if (at === 0 && cards[0].score < FIND_WEAK_SCORE && !cards[0].keyword) lines.push("（相似度都偏低，可能還沒有相關的卡片。）");
  const first = at * FIND_LIMIT;
  cards.slice(first, first + FIND_LIMIT).forEach((c, n) => {
    const i = first + n;
    // 命中關鍵字的卡片可能排在相似度較高的卡片前面（hybridRank），標出來免得看起來排錯（2026-12-08 使用者要求）。
    const mark = c.keyword ? "含關鍵字，" : "";
    lines.push("", `${i + 1}. ${c.title}（${c.category}，${mark}相似度 ${c.score.toFixed(2)}）`, pageUrl(c.id));
  });
  return lines.join("\n");
}
