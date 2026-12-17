// 一般網頁：og／twitter／<title> 與文章正文（#53 從 metadata.ts 拆出）。
import { MAX_LINK_URL, safeUrl } from "../core/cards.ts";
import { MAX_READ_TEXT } from "../core/classify.ts";
import { MAX_DESCRIPTION, MAX_TITLE, clean, htmlMetas } from "./text.ts";

// 文章正文給分類模型的上限（core/classify.ts 的 MAX_READ_TEXT，12,000 字）；太短（多半是只有 JS 的空殼頁）就不用。
export const MAX_ARTICLE_TEXT = MAX_READ_TEXT;
export const MIN_ARTICLE_TEXT = 200;

/** 從 HTML 取出 og／twitter／一般 meta 與 <title>。屬性順序不固定，所以逐一解析每個 <meta>。 */
export function parseHtmlMeta(html: string, { descriptionMax = MAX_DESCRIPTION }: { descriptionMax?: number } = {}):
  { title: string; description: string } {
  const metas = htmlMetas(html);
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu)?.[1];
  return {
    title: clean(metas["og:title"] ?? metas["twitter:title"] ?? titleTag ?? "", MAX_TITLE),
    description: clean(metas["og:description"] ?? metas["twitter:description"] ?? metas.description ?? "", descriptionMax),
  };
}

// 正文擷取時整段丟掉的元素：程式、樣式、導覽、頁首頁尾、側欄、表單。
export const NOISE_TAGS = ["script", "style", "noscript", "template", "svg", "nav", "header", "footer", "aside", "form", "iframe",
  "button", "select"];

/**
 * 從 HTML 擷取文章正文：優先取 <article>，其次 <main>，再其次 <body>；去掉 NOISE_TAGS，只留標題、段落、清單、引言與表格文字。
 * 太短（少於 MIN_ARTICLE_TEXT 字，多半是只有 JS 的空殼頁）回空字串。
 */
export function extractArticle(html: unknown): string {
  let text = String(html);
  for (const tag of NOISE_TAGS) text = text.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}\\s*>`, "giu"), " ");
  text = text.replace(/<!--[\s\S]*?-->/gu, " ");
  const scope = longest(text, "article") ?? longest(text, "main") ?? text.match(/<body\b[^>]*>([\s\S]*)/iu)?.[1] ?? text;
  const blocks: string[] = [];
  for (const [, , inner] of scope.matchAll(/<(h[1-6]|p|li|blockquote|pre|td|th|figcaption|dd|dt)\b[^>]*>([\s\S]*?)<\/\1\s*>/giu)) {
    const line = clean(inner, MAX_ARTICLE_TEXT);
    if (line && blocks.at(-1) !== line) blocks.push(line);
  }
  const body = clean(blocks.join("\n"), MAX_ARTICLE_TEXT);
  return body.length >= MIN_ARTICLE_TEXT ? body : "";
}

/** 文中連結最多幾筆（#200）：給模型挑資源的候選，太多只會浪費 token。 */
export const MAX_ARTICLE_LINKS = 30;

/** 同一個網站（忽略 www.）。 */
const sameSite = (a: string, b: string): boolean => a.replace(/^www\./u, "") === b.replace(/^www\./u, "");

/**
 * 正文裡的外部連結（#200）：範圍和 extractArticle 相同（去掉導覽列等雜訊，取 <article>／<main>／<body>），
 * 只留 http(s)、不是這個網站的網址，去掉 # 之後的部分與重複，最多 MAX_ARTICLE_LINKS 筆。
 */
export function extractArticleLinks(html: unknown, pageUrl: string): string[] {
  let text = String(html);
  for (const tag of NOISE_TAGS) text = text.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}\\s*>`, "giu"), " ");
  text = text.replace(/<!--[\s\S]*?-->/gu, " ");
  const scope = longest(text, "article") ?? longest(text, "main") ?? text.match(/<body\b[^>]*>([\s\S]*)/iu)?.[1] ?? text;
  let page: URL;
  try { page = new URL(pageUrl); } catch { return []; }
  const links: string[] = [];
  for (const [, , href] of scope.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])([\s\S]*?)\1/giu)) {
    let url: URL;
    try { url = new URL(decodeEntities(href.trim()), page); } catch { continue; }
    if (!/^https?:$/u.test(url.protocol) || sameSite(url.hostname, page.hostname)) continue;
    url.hash = "";
    // 連結裡看起來是憑證的查詢參數去掉（會寫進收件匣頁面與模型提示）；太長的網址 Notion 寫不進去，不收。
    const value = safeUrl(url.toString());
    if (value.length > MAX_LINK_URL) continue;
    if (!links.includes(value)) links.push(value);
    if (links.length >= MAX_ARTICLE_LINKS) break;
  }
  return links;
}

const decodeEntities = (s: string): string => s.replace(/&amp;/gu, "&").replace(/&#x2F;/giu, "/").replace(/&#47;/gu, "/");

/** 最長的一個 <tag>…</tag> 內容（頁面可能有多個 <article>，例如相關文章卡片）；沒有時回 null。 */
export function longest(html: string, tag: string): string | null {
  let best: string | null = null;
  for (const [, inner] of html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, "giu"))) {
    if (!best || inner.length > best.length) best = inner;
  }
  return best;
}
