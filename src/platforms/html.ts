// 一般網頁：og／twitter／<title> 與文章正文（#53 從 metadata.ts 拆出）。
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

/** 最長的一個 <tag>…</tag> 內容（頁面可能有多個 <article>，例如相關文章卡片）；沒有時回 null。 */
export function longest(html: string, tag: string): string | null {
  let best: string | null = null;
  for (const [, inner] of html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, "giu"))) {
    if (!best || inner.length > best.length) best = inner;
  }
  return best;
}
