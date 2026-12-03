// Notion 文字的共用小工具：rich_text 與依長度切段。Notion 單段 rich_text 上限 2000 字，這裡一律用 1800。
export const NOTION_CHUNK = 1800;

export interface RichText { type: "text"; text: { content: string } }
/** Notion 區塊（只約束共通欄位；各類型的內容欄位依 type 而異）。 */
export interface NotionBlock { object: "block"; type: string; [field: string]: unknown }

export const rich = (text: string): RichText[] => [{ type: "text", text: { content: text } }];

/** 依 UTF-16 長度切段，不把 surrogate pair（例如 emoji）切成兩半；孤立的 surrogate 會讓 Notion 拒絕。 */
export function chunk(text: string, size = NOTION_CHUNK): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

/** 把文字切成 Notion 段落區塊（每段 1,800 字以內，不切斷 emoji）。 */
export const paragraphs = (text: string): NotionBlock[] =>
  chunk(text).map((part) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rich(part) } }));
