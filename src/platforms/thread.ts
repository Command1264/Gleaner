// 同一位作者的整串貼文（#336）：X 與 Bluesky 共用的上限與挑選。
import type { PostThread } from "../core/classify.ts";
import { withDeadline } from "../http.ts";
import { MAX_ARTICLE_TEXT } from "./html.ts";

/** 整串最多接幾則（不含分享的那則）；字數合計的上限是 MAX_ARTICLE_TEXT。 */
export const MAX_THREAD_POSTS = 25;
/** 整串是額外補充：最多等這麼久，不讓整個讀取逾時、連單則都沒有。 */
const THREAD_TIMEOUT_MS = 4000;

/** 在期限內讀整串；signal 是整個讀取的期限。 */
export function threadDeadline<T>(signal: AbortSignal | undefined | null, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return withDeadline(THREAD_TIMEOUT_MS, (limit) => run(signal ? AbortSignal.any([signal, limit]) : limit));
}

/**
 * 從分享那則的前後各挑幾則：兩邊都由近到遠給，超過上限時先留離分享那則近的，先後文再前文交替。
 * 沒有其他則時回 null。
 */
export function pickThread(newer: readonly string[], older: readonly string[]): PostThread | null {
  const sides = [{ from: newer, kept: 0, open: true }, { from: older, kept: 0, open: true }];
  const [after, before] = sides;
  const total = newer.length + older.length;
  if (!total) return null;
  let room = MAX_ARTICLE_TEXT;
  while (sides.some((s) => s.open)) {
    for (const side of sides) {
      const next = side.from[side.kept];
      // 這一側放不下就停，不跳過中間的貼文。
      side.open &&= next !== undefined && next.length <= room && after.kept + before.kept < MAX_THREAD_POSTS;
      if (!side.open || next === undefined) continue;
      room -= next.length;
      side.kept++;
    }
  }
  return { before: before.from.slice(0, before.kept).reverse(), after: after.from.slice(0, after.kept),
    omitted: total - after.kept - before.kept };
}
