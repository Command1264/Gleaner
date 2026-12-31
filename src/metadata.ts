// 分類前抓網頁公開的標題與簡介（階段 (b)，架構第 3 節「自動分類」）。
// 只讀公開資料：一般網頁的 og:title／og:description／<title>，YouTube 與 X 的 oEmbed。
// X 貼文先讀 syndication 取全文與影片（階段 (c) 第 3 步，使用者已同意的端點，查證文件 G8），讀不到改問 fxtwitter，再不行才用 oEmbed。
// 階段 (c)（架構第 3 節「平台內容」）：
// - Threads、Instagram 讀公開頁的 og 標籤（使用者已同意，查證文件 G8）；Threads 另外從頁面內嵌的 JSON 讀同作者的後續（2026-12-29 同意）。
// - 一般網頁另外擷取正文（最多 MAX_ARTICLE_TEXT 字）。
// - YouTube 有 API key 時讀 Data API（標題、說明、章節、作者與熱門留言），沒有時用 oEmbed。
// - Facebook 讀官方 oEmbed（免 token；影片有標題與說明，一般貼文只有嵌入框）。使用者 2026-11-29 決定用（查證文件 G11）。
//   2026-11-30 實測：從 Cloudflare 呼叫時影片也只回空的嵌入框，正式環境暫時當書籤（暫時解法，見 ROADMAP 階段 (c) 第 7 步）。
// 不登入、不帶 cookie。
// 跳轉自己跟（最多 5 次），以最後的網址判斷。
// 任何失敗都不丟錯，只回報「沒抓到」，分類照樣以網址與備註進行。

import { USER_AGENT, withDeadline } from "./http.ts";
import { problemOf } from "./core/fetch-problem.ts";
import type { LinkMeta } from "./core/classify.ts";
import { MAX_DESCRIPTION, MAX_HTML_BYTES, MAX_THREADS_BYTES, MAX_TITLE, type FetchOptions, type Fetcher, clean, readText } from "./platforms/text.ts";
import type { VideoRef } from "./platforms/video.ts";
import { extractArticle, extractArticleLinks, parseHtmlMeta } from "./platforms/html.ts";
import { THREADS_HOST, parseThreadsOg, parseThreadsThread, threadsUrlText } from "./platforms/threads.ts";
import { INSTAGRAM_HOST, INSTAGRAM_UNREAD, fetchInstagram, instagramShortcode, parseInstagramOg } from "./platforms/instagram.ts";
import { FACEBOOK_HOST, fetchFacebook } from "./platforms/facebook.ts";
import { blueskyPost, fetchBluesky, fetchBlueskyThread } from "./platforms/bluesky.ts";
import { YOUTUBE_POST_UNREAD, fetchYouTube, youtubePostId, youtubeVideoId } from "./platforms/youtube.ts";
import { fetchXPost, fetchXThread, xStatusId } from "./platforms/x.ts";
import { oembedEndpoint } from "./platforms/oembed.ts";

// 各平台的解析與抓取在 src/platforms/（#53）；呼叫端與測試照舊從這裡匯入。
export { type VideoRef, downloadLinkVideo, isVideoHost } from "./platforms/video.ts";
export { extractArticle, parseHtmlMeta } from "./platforms/html.ts";
export { parseThreadsOg, threadsUrlText } from "./platforms/threads.ts";
export { INSTAGRAM_UNREAD, instagramShortcode, parseInstagramEmbed, parseInstagramOg } from "./platforms/instagram.ts";
export { embedFlags, parseFacebookEmbed } from "./platforms/facebook.ts";
export { blueskyPost } from "./platforms/bluesky.ts";
export { fetchYouTube, isoDurationSeconds, youtubeChapters, youtubeVideoId } from "./platforms/youtube.ts";
export { parseXPost, xStatusId, xSyndicationToken } from "./platforms/x.ts";

/** 網址分享可能帶影片（X 貼文、IG 貼文與 Reels）：分類前要等影片讀完（InboxDO 只用這個判斷，#53）。 */
export function mayHaveLinkVideo(url: string): boolean {
  return Boolean(xStatusId(url) || instagramShortcode(url));
}

/** 這個平台接得到同一位作者的整串（#336）。 */
export function hasThread(url: string): boolean {
  return URL.canParse(url) && Boolean(xStatusId(url) || blueskyPost(url) || THREADS_HOST.test(new URL(url).hostname.toLowerCase()));
}

/** 網址是社群貼文（X、Threads、IG、Facebook、Bluesky）：分類後才知道有沒有講完（#336）。短網址不展開，不算。 */
export function isPostUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname.toLowerCase();
  return Boolean(xStatusId(url) || blueskyPost(url)) || [THREADS_HOST, INSTAGRAM_HOST, FACEBOOK_HOST].some((h) => h.test(host));
}

/**
 * fetchMeta 的結果。finalUrl 是最後停下的網址；沒有跳轉時等於原網址。
 * 任何失敗都不丟錯，kind 為 null 並在 skipped 寫原因。
 */
export interface PageMeta extends LinkMeta {
  kind: string | null;
  title: string;
  description: string;
  author: string;
  skipped: string | null;
  finalUrl: string;
  video?: VideoRef | null;
  /** YouTube Data API 失敗時的狀態碼（已改用 oEmbed；#140 給失效通知用）；沒有 key 或成功時沒有這個欄位。 */
  youtubeStatus?: number;
}


const TIMEOUT_MS = 8000;
// share.google 會先跳到 google.com 再跳到目的地（2026-11-25 實測），保留餘裕給多層短網址。
export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// 讀一般網頁用瀏覽器常見的 Accept。不混 application/json：techapple.com（SiteGround CDN）對
// 「text/html,application/json」回 502，改成這個或只寫 text/html 都是 200（2026-12-06 用 Gleaner 的 User-Agent 實測）。
// 平台 API 與 oEmbed 照舊用 options 的 Accept。
export const PAGE_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

/** 解析成 http／https 網址；其他協定或無法解析時回傳 null。 */
function httpUrl(value: string, base?: string): string | null {
  try {
    const parsed = new URL(value, base);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * 自己一站一站跟跳轉（最多 MAX_REDIRECTS 次），每一站都套用「不抓」規則、X、YouTube 與 oEmbed，
 * 所以 share.google 之類的短網址跳到其他平台時，會照那個平台的方式讀。
 * @param url 分享的原始網址
 * @param options.youtubeKey YouTube Data API key，沒有時 YouTube 用 oEmbed
 * @returns kind 為 html、oembed、url_text、x_post、youtube、threads、instagram、bluesky、facebook，或讀不到時為 null
 */
export function fetchMeta(url: string,
  { fetcher = (...args: Parameters<typeof fetch>) => fetch(...args), youtubeKey = "" }: { fetcher?: Fetcher; youtubeKey?: string } = {}): Promise<PageMeta> {
  // 期限是整串跳轉加起來的時間。
  return withDeadline(TIMEOUT_MS, (signal) => readMeta(url, fetcher, youtubeKey, signal));
}

async function readMeta(url: string, fetcher: Fetcher, youtubeKey: string, signal: AbortSignal): Promise<PageMeta> {
  let current = url;
  const empty = (skipped: string): PageMeta => ({ kind: null, title: "", description: "", author: "", skipped, finalUrl: current });
  // Threads 讀不到公開頁時，退回網址裡的貼文文字；IG 讀不到時提示改轉傳影片檔。
  const unread = (reason: string): PageMeta => {
    const host = new URL(current).hostname.toLowerCase();
    if (THREADS_HOST.test(host)) {
      const text = threadsUrlText(current);
      if (text) return { kind: "url_text", ...text, description: "", skipped: null, finalUrl: current };
      return empty("Threads 讀不到內容");
    }
    if (INSTAGRAM_HOST.test(host)) return empty(INSTAGRAM_UNREAD);
    return empty(reason);
  };
  if (!URL.canParse(url)) return empty("網址無法解析");
  if (!httpUrl(url)) return empty("不是網頁網址");

  const options: FetchOptions = { headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/json" },
    redirect: "manual", signal };
  const pageOptions: FetchOptions = { ...options, headers: { ...options.headers, Accept: PAGE_ACCEPT } };
  try {
    for (let hops = 0; ; hops++) {
      const host = new URL(current).hostname.toLowerCase();
      if (FACEBOOK_HOST.test(host)) {
        // fb.watch 與 /share/ 分享連結先展開（只讀跳轉的 Location，不讀 Facebook 網頁）。
        if (/(^|\.)fb\.watch$/u.test(host) || new URL(current).pathname.startsWith("/share/")) {
          const response = await fetcher(current, pageOptions);
          await response.body?.cancel();
          const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
          const next = location ? httpUrl(location, current) : null;
          if (next && hops < MAX_REDIRECTS && !/\/log_?in\b/iu.test(new URL(next).pathname)) {
            current = next;
            continue;
          }
        }
        const post = await fetchFacebook(current, fetcher, options).catch(() => null);
        return post ? { kind: "facebook", ...post, skipped: null, finalUrl: current }
          : empty("Facebook 沒有提供文字（只有嵌入框，或貼文不公開）");
      }
      const gram = instagramShortcode(current);
      if (gram) {
        const post = await fetchInstagram(gram, fetcher, options).catch(() => null);
        return post ? { kind: "instagram", title: "", author: post.author, description: post.text, video: post.video,
          skipped: null, finalUrl: current } : empty(INSTAGRAM_UNREAD);
      }
      const tweet = xStatusId(current);
      if (tweet) {
        const post = await fetchXPost(tweet, fetcher, options).catch(() => null);
        if (post) {
          const thread = await fetchXThread(tweet, fetcher, options);
          return { kind: "x_post", title: post.title ?? "", author: post.author, description: post.text, quoted: post.quoted,
            video: post.video, ...(post.body ? { body: post.body } : {}), ...(post.incomplete ? { incomplete: post.incomplete } : {}),
            ...(thread ? { thread } : {}),
            skipped: null, finalUrl: current };
        }
      }
      // YouTube 貼文（#226）：沒有讀得到的官方管道（oEmbed 只支援影片，貼文回 404 會被當成失效連結），直接請使用者補充。
      if (youtubePostId(current)) return empty(YOUTUBE_POST_UNREAD);
      const video = youtubeKey ? youtubeVideoId(current) : null;
      let youtubeStatus: number | undefined;
      if (video) {
        const data = await fetchYouTube(video, youtubeKey, fetcher, options)
          .catch((error: unknown) => ({ failed: error instanceof Error && "status" in error ? Number(error.status) : 0 }));
        if (data && !("failed" in data)) return { kind: "youtube", ...data, skipped: null, finalUrl: current };
        youtubeStatus = data && "failed" in data ? data.failed : 404;
      }
      const sky = blueskyPost(current);
      if (sky) {
        const post = await fetchBluesky(sky, fetcher, options).catch(() => null);
        if (!post) return empty("Bluesky 讀不到貼文");
        const thread = await fetchBlueskyThread(post.uri, fetcher, options);
        return { kind: "bluesky", title: "", author: post.author, description: post.text, ...(thread ? { thread } : {}),
          skipped: null, finalUrl: current };
      }
      const oembed = oembedEndpoint(host, current);
      if (oembed) {
        const response = await fetcher(oembed, { ...options, redirect: "follow" });
        // oEmbed 拒絕的是這一則（私人、不開放嵌入），不是整個平台：不計入網域黑名單（#136）。
        if (!response.ok) return failed(empty(`oEmbed 回應 ${response.status}`), response, true);
        const data = JSON.parse(await readText(response, MAX_HTML_BYTES)) as
          { title?: unknown; author_name?: unknown; description?: unknown; html?: unknown; duration?: unknown };
        // Vimeo 另外回 description 與 duration（秒）；其他平台的內文在 html 裡。
        const seconds = Number(data.duration);
        return { kind: "oembed", title: clean(data.title ?? "", MAX_TITLE), author: clean(data.author_name ?? "", MAX_TITLE),
          description: clean(data.description || data.html || "", MAX_DESCRIPTION),
          ...(Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}), skipped: null, finalUrl: current,
          ...(youtubeStatus !== undefined ? { youtubeStatus } : {}) };
      }
      const response = await fetcher(current, pageOptions);
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
      if (location) {
        await response.body?.cancel();
        if (hops >= MAX_REDIRECTS) return empty(`跳轉超過 ${MAX_REDIRECTS} 次`);
        const next = httpUrl(location, current);
        if (!next) return empty("跳轉到非網頁網址");
        // 被導到登入頁：不登入，當作讀不到（IG 會提示改轉傳影片檔）。
        if (/\/(accounts\/)?log_?in\b/iu.test(new URL(next).pathname)) return unread("需要登入才看得到");
        current = next;
        continue;
      }
      // 讀取失敗（#115）：回報失敗種類與狀態碼，分類時決定要重試、轉人工或計入網域黑名單。
      // Cloudflare 驗證頁即使回 200 也算失敗（帶 cf-mitigated: challenge）。
      if (!response.ok || problemOf(response.status, response.headers)) {
        await response.body?.cancel();
        return failed(unread(`網頁回應 ${response.status}`), response);
      }
      if (!/html/iu.test(response.headers.get("content-type") ?? "")) return unread("不是 HTML 網頁");
      // Threads 要讀到整頁後段才有同作者的後續；來不及讀完時，前段的 og 標籤照用。
      const html = THREADS_HOST.test(host) ? await readText(response, MAX_THREADS_BYTES, true) : await readText(response, MAX_HTML_BYTES);
      if (THREADS_HOST.test(host)) {
        const post = parseThreadsOg(html);
        if (!post) return unread("Threads 讀不到內容");
        const thread = parseThreadsThread(html);
        return { kind: "threads", title: "", author: post.author, description: post.text, ...(thread ? { thread } : {}),
          skipped: null, finalUrl: current };
      }
      if (INSTAGRAM_HOST.test(host)) {
        const post = parseInstagramOg(html);
        return post ? { kind: "instagram", title: "", author: post.author, description: post.text, skipped: null, finalUrl: current }
          : unread(INSTAGRAM_UNREAD);
      }
      const meta = parseHtmlMeta(html);
      const body = extractArticle(html);
      if (!meta.title && !meta.description && !body) return empty("網頁沒有標題或簡介");
      const links = extractArticleLinks(html, current);
      return { kind: "html", ...meta, author: "", ...(body ? { body } : {}), ...(links.length ? { links } : {}), skipped: null, finalUrl: current };
    }
  } catch (error) {
    // 逾時與連不上（fetch 丟 TypeError）是暫時性錯誤（#115）；其他例外（例如解析失敗）不算網站的問題。
    const network = error instanceof TypeError
      || (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError"));
    const meta = unread("讀取失敗或逾時");
    return network && !meta.kind ? { ...meta, problem: { kind: "transient", status: null } } : meta;
  }
}

/** 讀不到內容時附上失敗種類（#115）；Threads 改用網址文字等已有內容的結果不附。 */
function failed(meta: PageMeta, response: Response, item = false): PageMeta {
  const kind = problemOf(response.status, response.headers);
  if (!kind || meta.kind) return meta;
  const challenge = response.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
  return { ...meta, problem: { kind, status: response.status, ...(challenge ? { challenge: true as const } : {}),
    ...(item ? { item: true as const } : {}) } };
}
