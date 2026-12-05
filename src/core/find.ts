// /find：用一句模糊的話找回卡片（ADR 0008，2026-12-06 使用者同意）。查詢轉成 bge-m3 向量，和卡片向量比餘弦相似度，
// 列出最像的幾張；只用 Workers AI 一次嵌入，不花 Claude 費用。這裡只放純函式：查詢文字與回覆文字。
import { pageUrl } from "./cards.ts";
import type { SimilarCard } from "./vectors.ts";

/** 一次列幾張卡片。 */
export const FIND_LIMIT = 8;
/** 查詢文字上限（字元）：一句話就夠，太長只是多花嵌入額度。 */
export const FIND_QUERY_MAX = 500;
/**
 * 最像的卡片低於這個相似度時，提醒可能沒有相關卡片（仍列出結果）。2026-12-06 用 345 張卡片實測：
 * 相關的查詢第一名多在 0.55～0.70，卡片庫沒有的主題（修腳踏車、晚餐）第一名約 0.45～0.51（docs/research/find-eval.md）。
 */
export const FIND_WEAK_SCORE = 0.52;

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
  if (outcome.cards[0].score < FIND_WEAK_SCORE) lines.push("（相似度都偏低，可能還沒有相關的卡片。）");
  outcome.cards.forEach((c, i) => {
    lines.push("", `${i + 1}. ${c.title}（${c.category}，相似度 ${c.score.toFixed(2)}）`, pageUrl(c.id));
  });
  return lines.join("\n");
}
