// Instagram：公開頁 og 標籤與嵌入頁（影片網址）（#53 從 metadata.ts 拆出）。
import { MAX_HTML_BYTES, MAX_TITLE, MAX_X_TEXT, type FetchOptions, type Fetcher, type PostText, clean, decode, htmlMetas, readText } from "./text.ts";
import { type VideoRef, isVideoHost } from "./video.ts";

export const INSTAGRAM_HOST = /(^|\.)instagram\.com$/u;

// IG 讀不到內容時寫進「閱讀範圍」的提示。
export const INSTAGRAM_UNREAD = "IG 讀不到內容；想讓 Gleaner 理解影片，可改轉傳影片檔";

/**
 * Instagram 貼文頁的 og 標籤：og:description 是「N likes, M comments - 帳號 on 日期: "caption"」，
 * og:title 是「名字 on Instagram: "caption"」。取出 caption 與作者；格式不符時用整段 description。
 */
/** IG 貼文、Reels、IGTV 網址的 shortcode 與種類；不是貼文時回 null。 */
export function instagramShortcode(url: string): { type: "p" | "tv" | "reel"; code: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!INSTAGRAM_HOST.test(parsed.hostname.toLowerCase())) return null;
  const m = parsed.pathname.match(/^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reels?|tv)\/([A-Za-z0-9_-]{5,40})(?:\/|$)/u);
  return m ? { type: m[1] === "p" ? "p" : m[1] === "tv" ? "tv" : "reel", code: m[2] } : null;
}

/**
 * 解析 IG 嵌入頁（/embed/captioned/，2026-11-29 使用者同意讀 video_url，查證文件 G8）：
 * 影片網址與長度在頁面的 JSON 字串裡（引號與斜線有跳脫）；caption 與帳號在 <div class="Caption">。
 * 影片網址只接受 Meta 的影片主機。什麼都沒有時回 null。
 */
export function parseInstagramEmbed(html: unknown): { author: string; text: string; video: VideoRef | null } | null {
  let text = String(html ?? "");
  // 每一輪解開一層跳脫（\\ → \、\/ → /、\" → "、\uXXXX → 字元，例如 & → &、% → %），最多 3 層。
  for (let i = 0; i < 3; i++) {
    text = text.replace(/\\\\/gu, "\\").replace(/\\\//gu, "/").replace(/\\"/gu, '"')
      .replace(/\\u([0-9a-fA-F]{4})/gu, (_: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  const raw = text.match(/"video_url":"(https:[^"]+)"/u)?.[1];
  const url = raw && URL.canParse(raw) && isVideoHost(new URL(raw).hostname) ? raw : null;
  const duration = Number(text.match(/"video_duration":([\d.]+)/u)?.[1]);
  const block = String(html ?? "").match(/<div class="Caption">([\s\S]*?)(?:<div class="CaptionComments"|<\/div>)/u)?.[1] ?? "";
  const handle = clean(block.match(/class="CaptionUsername"[^>]*>([\s\S]*?)<\/a>/u)?.[1] ?? "", MAX_TITLE);
  const caption = clean(block.replace(/<a[^>]*class="CaptionUsername"[^>]*>[\s\S]*?<\/a>/u, " "), MAX_X_TEXT);
  if (!url && !caption) return null;
  return {
    author: handle ? `@${handle}` : "",
    text: caption,
    video: url ? { url, seconds: Number.isFinite(duration) && duration > 0 ? duration : null, gif: false } : null,
  };
}

/**
 * 讀一則 IG 貼文：公開頁 og 標籤（caption、作者）＋嵌入頁（影片網址；og 讀不到時也用它的 caption）。
 * 兩個都不跟跳轉（被導到登入頁就當作讀不到）。什麼都沒讀到時回 null。
 */
export async function fetchInstagram({ type, code }: { type: string; code: string }, fetcher: Fetcher, options: FetchOptions):
  Promise<{ author: string; text: string; video: VideoRef | null } | null> {
  const readHtml = async (url: string): Promise<string> => {
    const response = await fetcher(url, options);
    if (!response.ok || !/html/iu.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return "";
    }
    return readText(response, MAX_HTML_BYTES);
  };
  const base = `https://www.instagram.com/${type}/${code}/`;
  const og = parseInstagramOg(await readHtml(base).catch(() => ""));
  const embed = parseInstagramEmbed(await readHtml(`${base}embed/captioned/`).catch(() => ""));
  const text = og?.text || embed?.text || "";
  if (!text && !embed?.video) return null;
  return { author: og?.author || embed?.author || "", text, video: embed?.video ?? null };
}

export function parseInstagramOg(html: string): PostText | null {
  const metas = htmlMetas(html);
  const raw = decode(metas["og:description"] ?? metas.description ?? "");
  const title = decode(metas["og:title"] ?? "");
  if (!raw.trim() && !title.trim()) return null;
  const caption = raw.match(/:\s*["“]([\s\S]*)["”]\s*\.?\s*$/u)?.[1] ?? title.match(/:\s*["“]([\s\S]*)["”]\s*$/u)?.[1] ?? raw;
  const handle = raw.match(/\s-\s*([A-Za-z0-9._]{1,30})\s+on\s/u)?.[1];
  const name = title.match(/^([\s\S]*?)\s+on Instagram/iu)?.[1]?.trim();
  const author = [name, handle ? `@${handle}` : ""].filter(Boolean).join(" ");
  const text = clean(caption, MAX_X_TEXT);
  return text ? { author: clean(author, MAX_TITLE), text } : null;
}
