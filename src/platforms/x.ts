// X：syndication 讀全文與影片（#53 從 metadata.ts 拆出）。
import { MAX_DESCRIPTION, MAX_HTML_BYTES, MAX_TITLE, MAX_X_TEXT, type FetchOptions, type Fetcher, clean, readText } from "./text.ts";
import { type VideoRef, X_VIDEO_HOST } from "./video.ts";

/** X syndication 的貼文 JSON（只列會讀的欄位）。 */
export interface XVariant { content_type?: string; url?: string; bitrate?: number }
export interface XPostJson {
  note_tweet?: { text?: string };
  text?: string;
  display_text_range?: number[];
  entities?: { urls?: Array<{ url?: string; expanded_url?: string } | null> };
  mediaDetails?: Array<{ type?: string; video_info?: { variants?: Array<XVariant | null>; duration_millis?: unknown } } | null>;
  user?: { name?: string; screen_name?: string };
  quoted_tweet?: { text?: string };
}

/** X 貼文網址的貼文 ID（x.com、twitter.com 的 /<帳號>/status/<ID> 與 /i/web/status/<ID>）；不是貼文時回 null。 */
export function xStatusId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^(www\.|mobile\.)?(x\.com|twitter\.com)$/u.test(parsed.hostname.toLowerCase())) return null;
  return parsed.pathname.match(/^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:\/|$)/u)?.[1] ?? null;
}

/**
 * 解析 syndication 的貼文 JSON：作者、全文（去掉結尾的媒體短網址，t.co 換回原網址）、第一支影片。
 * 影片取位元率最低的 mp4（各畫質的音訊相同，檔案最小，給 Whisper 用）。沒有文字也沒有影片時回 null。
 */
export function parseXPost(raw: unknown): { text: string; author: string; video: VideoRef | null; quoted: string } | null {
  const data = raw as XPostJson | null | undefined;
  if (!data || typeof data !== "object") return null;
  const chars = [...String(data.note_tweet?.text ?? data.text ?? "")];
  const [start, end] = Array.isArray(data.display_text_range) && !data.note_tweet ? data.display_text_range : [0, chars.length];
  let text = chars.slice(start, end).join("");
  for (const link of data.entities?.urls ?? []) {
    if (link?.url && link?.expanded_url) text = text.split(link.url).join(link.expanded_url);
  }
  const media = (data.mediaDetails ?? []).find((m) => m?.type === "video" || m?.type === "animated_gif");
  let video: VideoRef | null = null;
  if (media) {
    const mp4 = (media.video_info?.variants ?? [])
      .filter((v): v is XVariant & { url: string } => v?.content_type === "video/mp4" && typeof v.url === "string" && URL.canParse(v.url)
        && new URL(v.url).hostname === X_VIDEO_HOST && new URL(v.url).protocol === "https:")
      .sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0))[0];
    const millis = Number(media.video_info?.duration_millis);
    if (mp4) video = { url: mp4.url, seconds: Number.isFinite(millis) && millis > 0 ? millis / 1000 : null, gif: media.type === "animated_gif" };
  }
  const user = data.user ?? {};
  const author = [user.name, user.screen_name ? `@${user.screen_name}` : ""].filter(Boolean).join(" ");
  const quoted = data.quoted_tweet?.text ? clean(data.quoted_tweet.text, MAX_DESCRIPTION) : "";
  text = clean(text, MAX_X_TEXT);
  if (!text && !video) return null;
  return { text, author: clean(author, MAX_TITLE), video, quoted };
}

/**
 * syndication 要帶 token，不帶時回空物件 `{}`（2026-11-29 實測）。token 由貼文 ID 計算，與 X 嵌入元件的算法相同。
 */
export function xSyndicationToken(id: string | number): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/gu, "");
}

/** 讀一則 X 貼文的 syndication；失敗或沒有內容時回 null（呼叫端改用 oEmbed）。 */
export async function fetchXPost(id: string, fetcher: Fetcher, options: FetchOptions): Promise<ReturnType<typeof parseXPost>> {
  const response = await fetcher(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${xSyndicationToken(id)}`,
    { ...options, redirect: "follow" });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  try {
    return parseXPost(JSON.parse(await readText(response, MAX_HTML_BYTES)));
  } catch {
    return null;
  }
}
