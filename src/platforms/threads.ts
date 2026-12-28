// Threads：公開頁 og 標籤與同作者的後續，讀不到時用網址裡的貼文文字（#53 從 metadata.ts 拆出）。
import type { PostThread } from "../core/classify.ts";
import { log } from "../log.ts";
import { MAX_ARTICLE_TEXT } from "./html.ts";
import { pickThread } from "./thread.ts";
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

/** 頁面內嵌資料的一則貼文（只列會讀的欄位；格式沒有文件，每一層都可能不見）。 */
interface ThreadsPost {
  user?: { pk?: unknown } | null;
  caption?: { text?: unknown } | null;
  text_post_app_info?: { link_preview_attachment?: { title?: unknown; raw_url?: unknown } | null } | null;
}
interface ThreadsPosts { posts?: { edges?: Array<{ node?: ThreadsPost | null } | null>; page_info?: { has_next_page?: unknown } } }

/** 一則貼文的文字，附連結卡片的標題（網址不在內文時也附上）。 */
function threadsPostText(post: ThreadsPost): string {
  let text = String(post.caption?.text ?? "");
  const link = post.text_post_app_info?.link_preview_attachment;
  if (link?.title) {
    const url = String(link.raw_url ?? "");
    text += `\n連結卡片：${String(link.title)}${url && !text.includes(url) ? ` ${url}` : ""}`;
  }
  return clean(text, MAX_ARTICLE_TEXT);
}

/**
 * 公開頁內嵌 JSON 裡同一位作者接在前後的貼文（#336，2026-12-29 使用者同意，平台查證 G8）：前面的在 containing_thread，後面的在 self_thread，
 * 都是貼文本身的 text_post_app_info 底下；別人的留言（direct_replies）與推薦貼文不讀。遇到別人的貼文就停。
 * 沒有其他則時回 null；整頁都找不到這兩個欄位（格式改了）時記一筆 log，照原本只用單則。
 */
export function parseThreadsThread(html: string): PostThread | null {
  const found: { before?: ThreadsPosts; after?: ThreadsPosts; author?: unknown } = {};
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const { media } = value as { media?: { user?: { pk?: unknown }; text_post_app_info?: { containing_thread?: ThreadsPosts; self_thread?: ThreadsPosts } } };
    const info = media?.text_post_app_info;
    if (info?.containing_thread || info?.self_thread) {
      found.before ??= info.containing_thread;
      found.after ??= info.self_thread;
      found.author ??= media?.user?.pk;
      return;
    }
    for (const child of Object.values(value)) visit(child);
  };
  for (const [, json] of html.matchAll(/<script type="application\/json"[^>]*>([^<]*)<\/script>/gu)) {
    if (!/"(?:containing|self)_thread":/u.test(json)) continue;
    try {
      visit(JSON.parse(json));
    } catch {
      // 這一塊讀不懂就略過；都讀不到時下面會記錄。
    }
  }
  if (!found.before && !found.after) {
    log("WARN", "threads_thread_missing", {});
    return null;
  }
  const nodes = (part: ThreadsPosts | undefined): Array<ThreadsPost | null | undefined> =>
    (Array.isArray(part?.posts?.edges) ? part.posts.edges : []).map((edge) => edge?.node);
  const [older, newer] = [nodes(found.before).reverse(), nodes(found.after)];
  // 沒有寫本則的作者時，self_thread 依定義是作者自己的；往前的就不接，免得混進別人的貼文。
  const author = found.author ?? newer[0]?.user?.pk;
  const own = (posts: Array<ThreadsPost | null | undefined>): string[] => {
    const end = posts.findIndex((post) => !post || author === undefined || post.user?.pk !== author);
    return (end < 0 ? posts : posts.slice(0, end)).map((post) => threadsPostText(post!)).filter(Boolean);
  };
  return pickThread(own(newer), own(older));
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
