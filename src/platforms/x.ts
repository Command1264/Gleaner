// X：syndication 讀全文與影片（#53 從 metadata.ts 拆出）；長文與文章的全文向 fxtwitter 補讀（#169），syndication 讀不到時整則改問它。
import type { PostThread } from "../core/classify.ts";
import { withDeadline } from "../http.ts";
import { log } from "../log.ts";
import { MAX_ARTICLE_TEXT } from "./html.ts";
import { MAX_DESCRIPTION, MAX_HTML_BYTES, MAX_TITLE, MAX_X_TEXT, type FetchOptions, type Fetcher, clean, readText } from "./text.ts";
import { type VideoRef, X_VIDEO_HOST } from "./video.ts";

/** X syndication 的貼文 JSON（只列會讀的欄位）。 */
export interface XVariant { content_type?: string; url?: string; bitrate?: number }
export interface XPostJson {
  /** 長貼文：2026-12-06 實測只有 { id }、沒有 text（全文讀不到，text 只有前約 275 字）。 */
  note_tweet?: { id?: string; text?: string };
  /** X 文章（Article）：2026-12-06 實測只有標題、約 38 字的 preview_text 等，沒有正文；text 只有一個 t.co 短網址。 */
  article?: { title?: string; preview_text?: string };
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

/** 原文不完整的原因（寫進閱讀範圍與提示詞；2026-12-06 使用者決定只針對 X 長文與文章）。 */
export const X_LONG_INCOMPLETE = "X 長文只讀到開頭";
export const X_ARTICLE_INCOMPLETE = "X 文章只讀到標題與開頭";

/**
 * parseXPost 的結果。title 只有 X 文章有；body 是向 fxtwitter 補讀到的文章正文；incomplete：讀到的不是全文時的原因。
 */
export interface XPost { text: string; author: string; video: VideoRef | null; quoted: string; title?: string; body?: string; incomplete?: string }

/**
 * 解析 syndication 的貼文 JSON：作者、全文（去掉結尾的媒體短網址，t.co 換回原網址）、第一支影片。
 * 影片取位元率最低的 mp4（各畫質的音訊相同，檔案最小，給 Whisper 用）。沒有文字、標題也沒有影片時回 null。
 * 長貼文的 note_tweet 沒有全文時，保留 text 給的那段（套用 display_text_range）並標「只讀到開頭」；
 * X 文章用 article 的標題與 preview_text，標「只讀到標題與開頭」。
 */
export function parseXPost(raw: unknown): XPost | null {
  const data = raw as XPostJson | null | undefined;
  if (!data || typeof data !== "object") return null;
  const full = typeof data.note_tweet?.text === "string" && data.note_tweet.text ? data.note_tweet.text : null;
  const chars = [...String(full ?? data.text ?? "")];
  // display_text_range 是 text 的範圍，不適用 note_tweet 的全文。
  const [start, end] = Array.isArray(data.display_text_range) && full === null ? data.display_text_range : [0, chars.length];
  let text = chars.slice(start, end).join("");
  for (const link of data.entities?.urls ?? []) {
    if (link?.url && link?.expanded_url) text = text.split(link.url).join(link.expanded_url);
  }
  const article = data.article && typeof data.article === "object" ? data.article : null;
  const title = article ? clean(article.title ?? "", MAX_TITLE) : "";
  if (article) {
    // 文章的 text 只有一個短網址（指向文章本身），不當內容；換成 preview_text。
    const own = /^\s*https?:\/\/\S+\s*$/u.test(text) ? "" : text;
    text = [own, String(article.preview_text ?? "")].filter((part) => part.trim()).join("\n");
  }
  const incomplete = article ? X_ARTICLE_INCOMPLETE : data.note_tweet && full === null ? X_LONG_INCOMPLETE : null;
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
  if (!text && !video && !title) return null;
  return { text, author: clean(author, MAX_TITLE), video, quoted, ...(title ? { title } : {}), ...(incomplete ? { incomplete } : {}) };
}

/**
 * syndication 要帶 token，不帶時回空物件 `{}`（2026-11-29 實測）。token 由貼文 ID 計算，與 X 嵌入元件的算法相同。
 */
export function xSyndicationToken(id: string | number): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/gu, "");
}

/** fxtwitter 的貼文 JSON（只列會讀的欄位，2026-12-13、12-27 實測；GIF 的格式依官方規格）。 */
interface FxBlock { type?: string; text?: string }
interface FxVideo { type?: string; url?: string; duration?: unknown; formats?: Array<{ container?: string; url?: string; bitrate?: number } | null> }
interface FxJson {
  tweet?: {
    text?: string; is_note_tweet?: boolean; author?: { name?: string; screen_name?: string } | null; quote?: { text?: string } | null;
    media?: { videos?: Array<FxVideo | null> } | null;
    article?: { title?: string; preview_text?: string; content?: { blocks?: Array<FxBlock | null> } } | null;
  } | null;
}

/** fxtwitter 整串裡的一則（只列會讀的欄位）；已刪除的佔位沒有 author。 */
interface FxThreadPost { id?: string; text?: string; author?: { id?: string } | null }

/** fxtwitter 補讀到的全文：長文的 text，或文章的標題與正文。 */
export interface XFullText { text?: string; title?: string; body?: string }

/**
 * X 文章的正文（Draft.js 段落）轉成純文字：標題、段落、引用照抄，清單前面加「・」或序號，
 * `atomic`（圖片、分隔線、嵌入貼文）略過。
 */
export function articleText(blocks: Array<FxBlock | null> | undefined): string {
  const lines: string[] = [];
  let n = 0;
  for (const block of blocks ?? []) {
    const text = typeof block?.text === "string" ? block.text.trim() : "";
    if (block?.type !== "ordered-list-item") n = 0;
    if (!text || block?.type === "atomic") continue;
    if (block?.type === "unordered-list-item") lines.push(`・${text}`);
    else if (block?.type === "ordered-list-item") lines.push(`${++n}. ${text}`);
    else lines.push(text);
  }
  return lines.join("\n");
}

/** 解析 fxtwitter 的回應：長文回全文、文章回標題與正文；兩者都不是或沒有內容時回 null。 */
export function parseFxTwitter(raw: unknown): XFullText | null {
  const tweet = (raw as FxJson | null | undefined)?.tweet;
  if (!tweet || typeof tweet !== "object") return null;
  const article = tweet.article && typeof tweet.article === "object" ? tweet.article : null;
  if (article) {
    const body = clean(articleText(article.content?.blocks), MAX_ARTICLE_TEXT);
    return body ? { title: clean(article.title ?? "", MAX_TITLE), body } : null;
  }
  const text = tweet.is_note_tweet && typeof tweet.text === "string" ? clean(tweet.text, MAX_ARTICLE_TEXT) : "";
  return text ? { text } : null;
}

/** fxtwitter 的第一支影片：和 parseXPost 一樣取位元率最低的 mp4，只接受 X 的影片主機。 */
function fxVideo(videos: Array<FxVideo | null> | undefined): VideoRef | null {
  const media = (videos ?? []).find((v) => v?.type === "video" || v?.type === "gif");
  if (!media) return null;
  const own = (url: unknown): url is string => typeof url === "string" && URL.canParse(url)
    && new URL(url).hostname === X_VIDEO_HOST && new URL(url).protocol === "https:" && new URL(url).pathname.endsWith(".mp4");
  const smallest = (media.formats ?? []).filter((f) => f?.container === "mp4" && own(f.url))
    .sort((a, b) => (a?.bitrate ?? 0) - (b?.bitrate ?? 0))[0]?.url;
  const url = smallest ?? media.url;
  const seconds = Number(media.duration);
  return own(url) ? { url, seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null, gif: media.type === "gif" } : null;
}

/** 把 fxtwitter 的回應解析成整則貼文（syndication 讀不到時用）。沒有文字、標題也沒有影片時回 null。 */
export function parseFxPost(raw: unknown): XPost | null {
  const tweet = (raw as FxJson | null | undefined)?.tweet;
  if (!tweet || typeof tweet !== "object") return null;
  const article = tweet.article && typeof tweet.article === "object" ? tweet.article : null;
  const full = parseFxTwitter(raw);
  const title = article ? clean(article.title ?? "", MAX_TITLE) : "";
  // 文章的 text 是文章網址或開頭，改用 preview_text（和 parseXPost 相同）。
  const text = full?.text ?? clean(article ? article.preview_text ?? "" : tweet.text ?? "", MAX_X_TEXT);
  const video = fxVideo(tweet.media?.videos);
  if (!text && !video && !title) return null;
  const author = [tweet.author?.name, tweet.author?.screen_name ? `@${tweet.author.screen_name}` : ""].filter(Boolean).join(" ");
  return { text, author: clean(author, MAX_TITLE), video, quoted: clean(tweet.quote?.text ?? "", MAX_DESCRIPTION),
    ...(title ? { title } : {}), ...(full?.body ? { body: full.body } : article ? { incomplete: X_ARTICLE_INCOMPLETE } : {}) };
}

/**
 * 向 fxtwitter 讀一則貼文（使用者同意的端點，平台查證 G8、G9a）；失敗時回 null。
 * 第三方轉抓的公開端點：用呼叫端的 User-Agent，只在 syndication 讀不到（2026-11-28 同意）、或只讀到長文或文章的開頭時
 * （2026-12-13 同意，#169）問一次，失敗不重試。
 */
async function fetchFx(id: string, fetcher: Fetcher, options: FetchOptions): Promise<unknown> {
  const response = await fetcher(`https://api.fxtwitter.com/status/${id}`, { ...options, redirect: "follow" });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  try {
    return JSON.parse(await readText(response, MAX_HTML_BYTES));
  } catch {
    return null;
  }
}

/** 整串最多接幾則（不含分享的那則）；字數合計的上限是 MAX_ARTICLE_TEXT。 */
export const MAX_THREAD_POSTS = 25;
/** 整串是額外補充：最多等這麼久，不讓整個讀取逾時、連單則都沒有。 */
const THREAD_TIMEOUT_MS = 4000;

/**
 * 解析 fxtwitter 的整串（`/2/thread/<ID>`，2026-12-27 實測）：只取緊接在分享那則前後、同一位作者的貼文。
 * 往前可能有別人的貼文（作者在回覆別人），遇到別人的貼文或已刪除的佔位就停。沒有其他則或格式不對時回 null。
 * 超過上限時先留離分享那則近的，先後文再前文交替。
 */
export function parseFxThread(raw: unknown, id: string): PostThread | null {
  const { status, thread } = (raw ?? {}) as { status?: FxThreadPost | null; thread?: unknown };
  const author = status?.author?.id;
  if (!author || !Array.isArray(thread)) return null;
  const posts = thread as Array<FxThreadPost | null>;
  const at = posts.findIndex((p) => p?.id === id);
  if (at < 0) return null;
  const run = (step: 1 | -1): string[] => {
    const out: string[] = [];
    for (let i = at + step; i >= 0 && i < posts.length && posts[i]?.author?.id === author; i += step) {
      const text = clean(posts[i]?.text ?? "", MAX_ARTICLE_TEXT);
      if (text) out.push(text);
    }
    return out;
  };
  const sides = [{ from: run(1), kept: 0, open: true }, { from: run(-1), kept: 0, open: true }];
  const [after, before] = sides;
  const total = after.from.length + before.from.length;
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

/**
 * 讀同一串的其他貼文（2026-12-27 使用者同意的端點，平台查證 G8，#336）：每則貼文問一次，失敗不重試。
 * 讀不到（連不上、逾時、非 200、對方拿不到整串）時回 null，照原本只用單則。
 */
export async function fetchXThread(id: string, fetcher: Fetcher, options: FetchOptions): Promise<PostThread | null> {
  let status = 0;
  try {
    return await withDeadline(THREAD_TIMEOUT_MS, async (limit) => {
      const response = await fetcher(`https://api.fxtwitter.com/2/thread/${id}`,
        { ...options, redirect: "follow", signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit });
      status = response.status;
      if (response.ok) return parseFxThread(JSON.parse(await readText(response, MAX_HTML_BYTES)), id);
      await response.body?.cancel();
      throw new Error("x_thread_failed");
    });
  } catch {
    // 下面統一記錄。
  }
  log("WARN", "x_thread_failed", { status });
  return null;
}

/** 讀一則貼文的 syndication；失敗或沒有內容時 post 是 null，status 是 HTTP 狀態碼（連不上是 0）。 */
async function fetchSyndication(id: string, fetcher: Fetcher, options: FetchOptions): Promise<{ post: XPost | null; status: number }> {
  let status = 0;
  try {
    const response = await fetcher(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${xSyndicationToken(id)}`,
      { ...options, redirect: "follow" });
    status = response.status;
    if (response.ok) return { post: parseXPost(JSON.parse(await readText(response, MAX_HTML_BYTES))), status };
    await response.body?.cancel();
  } catch {
    // 連不上或內容讀不懂：和讀不到一樣，改問下一個管道。
  }
  return { post: null, status };
}

/**
 * 讀一則 X 貼文：先問 syndication，讀不到時整則改問 fxtwitter（2026-12-27 查到 syndication 全部回 403）；都讀不到時回 null（呼叫端改用 oEmbed）。
 * syndication 只讀到長文或文章的開頭時，也向 fxtwitter 補讀全文；補讀到就拿掉「只讀到開頭」，失敗就照原本處理。
 */
export async function fetchXPost(id: string, fetcher: Fetcher, options: FetchOptions): Promise<XPost | null> {
  const { post, status } = await fetchSyndication(id, fetcher, options);
  if (!post) {
    const found = parseFxPost(await fetchFx(id, fetcher, options).catch(() => null));
    log("WARN", "x_syndication_failed", { status, state: found ? "fxtwitter" : "oembed" });
    return found;
  }
  if (!post.incomplete) return post;
  const full = parseFxTwitter(await fetchFx(id, fetcher, options).catch(() => null));
  const { incomplete, ...rest } = post;
  if (full?.body) return { ...rest, title: full.title || post.title, body: full.body };
  if (full?.text && post.incomplete === X_LONG_INCOMPLETE) return { ...rest, text: full.text };
  return { ...rest, incomplete };
}
