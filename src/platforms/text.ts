// 各平台共用：HTML 實體解碼、清理文字、讀 <meta>、讀回應文字，以及長度上限（#53 從 metadata.ts 拆出）。
import { readCapped } from "../http.ts";

/** 對外抓取時共用的選項（標頭、逾時、跳轉規則）。 */
export type FetchOptions = RequestInit;
export type Fetcher = typeof fetch;

/** 貼文類平台讀到的內容。 */
export interface PostText { author: string; text: string }

export const MAX_HTML_BYTES = 512 * 1024;
/** Threads 貼文頁：同作者的後續放在 750～1,240 KB 處（2026-12-29 實測，整頁最大約 1.3 MB），要多讀一些。 */
export const MAX_THREADS_BYTES = 3 * 1024 * 1024;
export const MAX_TITLE = 200;
export const MAX_DESCRIPTION = 500;
// X 貼文全文（長文也可能超過 280 字）；給分類模型與「閱讀範圍」用。Threads、IG 的貼文文字同一上限。
export const MAX_X_TEXT = 2000;

export const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", middot: "·", bull: "•", copy: "©", reg: "®",
  trade: "™" };
export function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole: string, code: string) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

export const clean = (text: unknown, max: number): string => {
  const value = decode(String(text ?? "").replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** 每個 <meta> 的 property／name → content（第一個為準）。content 可能跨行（Threads 的 og:description）。 */
export function htmlMetas(html: string): Record<string, string | undefined> {
  const metas: Record<string, string | undefined> = {};
  for (const tag of html.match(/<meta\b[^>]*>/giu) ?? []) {
    const attrs: Record<string, string | undefined> = {};
    for (const [, name, , value] of tag.matchAll(/([a-z:_-]+)\s*=\s*(["'])([\s\S]*?)\2/giu)) attrs[name.toLowerCase()] = value;
    const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
    if (key && attrs.content !== undefined && metas[key] === undefined) metas[key] = attrs.content;
  }
  return metas;
}

/** @param partial 讀到一半逾時或斷線時，回傳已經讀到的部分 */
export async function readText(response: Response, limit: number, partial = false): Promise<string> {
  return new TextDecoder("utf-8").decode(await readCapped(response, limit, { truncate: true, partial }));
}
