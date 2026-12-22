// Notion 區塊 → Obsidian Markdown（ADR 0004：Worker 從 Notion 卡片資料庫匯出到 R2）。
// 只轉卡片會用到的區塊；最上層的收合區塊（逐字稿、畫面描述）照架構 3.5 只留在 Notion。
// 來源項目底下的收合區塊「文中提到的資源」（#200）寫成子清單。
// 圖片先換成佔位字串，等圖片匯出（或降級）後再由 vault-card.ts 的 fillImages 填入。

const ESCAPE = /([\\`*_[\]<>#|])/gu;
/** Notion rich text 的一段（只列出會讀的欄位）。 */
export interface RichTextPart {
  plain_text?: string;
  text?: { content?: string; link?: { url: string } | null };
  href?: string | null;
  annotations?: { code?: boolean; bold?: boolean; italic?: boolean; strikethrough?: boolean };
}

/** 匯出時讀取的 Notion 區塊（已附上 children）。 */
export interface MarkdownBlock {
  id: string;
  type: string;
  children?: MarkdownBlock[];
  to_do?: { checked?: boolean };
  code?: { rich_text?: RichTextPart[] };
  [field: string]: unknown;
}

const mdUrl = (url: unknown): string => String(url).replace(/\(/gu, "%28").replace(/\)/gu, "%29").replace(/ /gu, "%20");

export const imagePlaceholder = (blockId: string): string => `<!--gleaner-image:${blockId}-->`;
export const IMAGE_PLACEHOLDER = /<!--gleaner-image:([A-Za-z0-9_-]+)-->/gu;

/** Notion rich text 陣列 → 一行 Markdown。 */
export function richToMarkdown(parts: RichTextPart[] | null | undefined): string {
  return (parts ?? []).map((p) => {
    const raw = String(p.plain_text ?? p.text?.content ?? "");
    const a = p.annotations ?? {};
    if (p.href && raw === p.href) return `<${p.href}>`;
    let s = a.code ? `\`${raw.replace(/`/gu, "'")}\`` : raw.replace(ESCAPE, "\\$1");
    if (!a.code) {
      if (a.bold) s = `**${s}**`;
      if (a.italic) s = `*${s}*`;
      if (a.strikethrough) s = `~~${s}~~`;
    }
    return p.href ? `[${s}](${mdUrl(p.href)})` : s;
  }).join("");
}

const text = (b: MarkdownBlock): string => richToMarkdown((b[b.type] as { rich_text?: RichTextPart[] } | undefined)?.rich_text);
const LIST = new Set(["bulleted_list_item", "numbered_list_item", "to_do"]);

function listLines(blocks: MarkdownBlock[], depth: number): string[] {
  const lines: string[] = [];
  for (const b of blocks) {
    // 清單項目底下的收合區塊（卡片來源的「文中提到的資源」，#200）照清單寫出；最上層的收合區塊（逐字稿）不匯出。
    if (!LIST.has(b.type) && !(depth > 0 && b.type === "toggle")) continue;
    const pad = "  ".repeat(depth);
    const mark = b.type === "numbered_list_item" ? "1." : b.type === "to_do" ? `- [${b.to_do?.checked ? "x" : " "}]` : "-";
    lines.push(`${pad}${mark} ${text(b)}`);
    lines.push(...listLines(b.children ?? [], depth + 1));
  }
  return lines;
}

/**
 * 區塊（已附上 children）→ Markdown。相鄰的清單項目合成一個清單；其他區塊之間空一行。
 */
export function blocksToMarkdown(blocks: MarkdownBlock[] | null | undefined): string {
  const out: string[] = [];
  let list: MarkdownBlock[] = [];
  const flush = () => {
    if (list.length) out.push(listLines(list, 0).join("\n"));
    list = [];
  };
  for (const b of blocks ?? []) {
    if (LIST.has(b.type)) { list.push(b); continue; }
    flush();
    switch (b.type) {
      case "paragraph": { const s = text(b); if (s) out.push(s); break; }
      case "heading_1": out.push(`# ${text(b)}`); break;
      case "heading_2": out.push(`## ${text(b)}`); break;
      case "heading_3": out.push(`### ${text(b)}`); break;
      case "quote":
      case "callout": out.push(`> ${text(b)}`); break;
      case "divider": out.push("---"); break;
      case "code": out.push(`\`\`\`\n${(b.code?.rich_text ?? []).map((p) => p.plain_text ?? "").join("")}\n\`\`\``); break;
      case "image": out.push(imagePlaceholder(b.id)); break;
      default: break; // toggle（逐字稿）與其他區塊不匯出
    }
  }
  flush();
  return out.join("\n\n");
}
