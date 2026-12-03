// Threads：公開頁 og 標籤，讀不到時用網址裡的貼文文字（#53 從 metadata.ts 拆出）。
import { MAX_TITLE, MAX_X_TEXT, type PostText, clean, decode, htmlMetas } from "./text.ts";

export const THREADS_HOST = /(^|\.)threads\.(net|com)$/u;

/**
 * Threads 貼文頁的 og 標籤：og:title 是「名字 (@帳號) on Threads」，og:description 是貼文開頭（可能截斷）。
 * 不是貼文頁（沒有 description）時回 null。
 */
export function parseThreadsOg(html: string): PostText | null {
  const metas = htmlMetas(html);
  const description = clean(metas["og:description"] ?? metas.description ?? "", MAX_X_TEXT);
  if (!description) return null;
  const author = clean(String(decode(metas["og:title"] ?? "")).replace(/\s+on Threads\s*$/iu, ""), MAX_TITLE);
  return { author, text: description };
}

/**
 * Threads 貼文網址的最後一段是貼文開頭的文字（/@作者/post/代碼/貼文文字）。
 * 這段直接取自網址，不讀 Threads 網頁；沒有這段時回傳 null。
 */
export function threadsUrlText(url: string): { title: string; author: string } | null {
  const parts = new URL(url).pathname.split("/").filter(Boolean);
  if (parts.length < 4 || !parts[0].startsWith("@") || parts[1] !== "post") return null;
  let text: string;
  try {
    text = decodeURIComponent(parts[3]);
  } catch {
    return null;
  }
  text = clean(text.replace(/-/gu, " "), MAX_TITLE);
  return text ? { title: text, author: clean(parts[0], MAX_TITLE) } : null;
}
