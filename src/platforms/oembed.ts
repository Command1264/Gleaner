// 其他平台的官方 oEmbed 端點（YouTube、X、Vimeo、Reddit）（#53 從 metadata.ts 拆出）。
import { xStatusId } from "./x.ts";

export function oembedEndpoint(host: string, url: string): string | null {
  if (/(^|\.)(youtube\.com|youtu\.be)$/u.test(host)) {
    return `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`;
  }
  if (/(^|\.)(x\.com|twitter\.com)$/u.test(host)) {
    // 貼文只送貼文本身的網址：帶 /video/1、/photo/1 或 /i/web/status 時 oEmbed 回 404（2026-12-27 實測，查證文件 G3）。
    const id = xStatusId(url);
    return `https://publish.twitter.com/oembed?omit_script=1&dnt=true&url=${encodeURIComponent(id ? `https://x.com/i/status/${id}` : url)}`;
  }
  // Vimeo、Reddit 的官方 oEmbed，免 token（2026-11-29 實測，查證文件 G10）。
  if (/(^|\.)vimeo\.com$/u.test(host)) return `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`;
  if (/(^|\.)reddit\.com$/u.test(host) && /\/comments\//u.test(new URL(url).pathname)) {
    return `https://www.reddit.com/oembed?url=${encodeURIComponent(url)}`;
  }
  return null;
}
