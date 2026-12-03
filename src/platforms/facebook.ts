// Facebook：官方 oEmbed（免 token）與讀不到時的診斷 log（#53 從 metadata.ts 拆出）。
import { log } from "../log.ts";
import { MAX_HTML_BYTES, MAX_TITLE, MAX_X_TEXT, type FetchOptions, type Fetcher, clean, readText } from "./text.ts";

export const FACEBOOK_HOST = /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/u;
// Graph API 版本（2026-11-29 oEmbed 回應裡的 SDK 版本，實測可用）。
export const GRAPH_VERSION = "v27.0";

/**
 * 解析 Facebook oEmbed 的 html：影片是 <blockquote> 裡的「<a>標題</a><p>說明</p>Posted by <a>發佈者</a> on 日期」；
 * 一般貼文只有空的 <div class="fb-post">（2026-11-29 實測），沒有文字時回 null。
 */
export function parseFacebookEmbed(html: unknown): { title: string; author: string; description: string } | null {
  const quote = String(html ?? "").match(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/iu)?.[1];
  if (!quote) return null;
  const title = clean(quote.match(/^\s*<a\b[^>]*>([\s\S]*?)<\/a>/iu)?.[1] ?? "", MAX_TITLE);
  const description = clean([...quote.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/giu)].map((m) => m[1]).join(" "), MAX_X_TEXT);
  const author = clean(quote.match(/Posted by\s*<a\b[^>]*>([\s\S]*?)<\/a>/iu)?.[1] ?? "", MAX_TITLE);
  if (!title && !description) return null;
  return { title, author, description: description && description !== title ? description : "" };
}

/** 影片、Reels、watch 網址用 oembed_video，其他用 oembed_post。 */
export function facebookIsVideo(url: string): boolean {
  const { hostname, pathname } = new URL(url);
  return /(^|\.)fb\.watch$/u.test(hostname) || /\/(videos?|watch|reels?|video\.php)(\/|$)|^\/share\/[rv]\//u.test(pathname);
}

/**
 * 讀 Facebook 官方 oEmbed（免 token，每端點每小時 1,000 次）；沒有文字時回 null。
 * 讀不到時記一行 facebook_oembed_failed（狀態碼與 Meta 的錯誤代碼，不記網址）：
 * 2026-11-30 同一個請求本機回 200、Cloudflare 上卻讀不到，要從 Worker 紀錄看出原因。
 */
export async function fetchFacebook(url: string, fetcher: Fetcher, options: FetchOptions):
  Promise<{ title: string; author: string; description: string } | null> {
  const kind = facebookIsVideo(url) ? "video" : "post";
  const fail = (state: string, status?: number): null => {
    log("WARN", "facebook_oembed_failed", status === undefined ? { state: `${kind}_${state}` } : { status, state: `${kind}_${state}` });
    return null;
  };
  let response: Response;
  try {
    response = await fetcher(`https://graph.facebook.com/${GRAPH_VERSION}/oembed_${kind}?url=${encodeURIComponent(url)}`,
      { ...options, redirect: "follow" });
  } catch {
    return fail("fetch_error");
  }
  let body: { error?: { code?: unknown; error_subcode?: unknown }; html?: unknown } | null;
  try {
    body = JSON.parse(await readText(response, MAX_HTML_BYTES));
  } catch {
    return fail("not_json", response.status);
  }
  if (!response.ok) {
    const code = Number.isInteger(body?.error?.code) ? `_${body?.error?.code}` : "";
    const subcode = code && Number.isInteger(body?.error?.error_subcode) ? `_${body?.error?.error_subcode}` : "";
    return fail(`meta${code}${subcode}` === "meta" ? "http_error" : `meta${code}${subcode}`, response.status);
  }
  const post = parseFacebookEmbed(body?.html);
  if (post) return post;
  // 只記嵌入碼的結構（有沒有這些標記、長度），不記內容：2026-11-30 Cloudflare 上回 200 卻沒有文字，要知道差在哪。
  const html = typeof body?.html === "string" ? body.html : "";
  const flags = embedFlags(html);
  log("WARN", "facebook_oembed_failed", { status: response.status, state: `${kind}_no_text_${flags}`, count: html.length });
  return null;
}

/**
 * Facebook 嵌入碼的結構標記（只記有沒有，不記內容）：bq＝blockquote、if＝iframe、fv＝fb-video、fp＝fb-post，例如「bq1_if0_fv1_fp0」。
 * 原本的正規表示式在 blockquote、iframe 後面誤放了退格字元（0x08）而不是 `\b`，這兩項一直是 0（#61）。
 */
export function embedFlags(html: string): string {
  return ([["bq", /<blockquote\b/iu], ["if", /<iframe\b/iu], ["fv", /class="fb-video"/u], ["fp", /class="fb-post"/u]] as const)
    .map(([name, re]) => `${name}${re.test(html) ? 1 : 0}`).join("_");
}
