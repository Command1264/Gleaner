// 卡片 → Notion API 的區塊與欄位（階段 (e) 自動整理，ADR 0005）。
// Claude Code 備援用 Notion 連接器寫 Markdown（cards.ts 的 notionContent）；Worker 用區塊 API 寫同樣的內容。
// 兩者共用 noAutoLink 與 sourceLines，test/organize-core.test.ts 比對匯出後的 Markdown 相同。
// 圖片：Worker 先把圖片上傳到 Notion（file_uploads），這裡只放上傳 ID 的圖片區塊（第 3 段）。
import { RESOURCES_LABEL, linkLine, noAutoLink, oneLine, sourceLines } from "./cards.ts";
import type { Card } from "./cards.ts";
import { chunk, paragraphs } from "./notion-text.ts";
import type { NotionBlock } from "./notion-text.ts";

/** 寫入用的 rich text 一段：純文字、行內程式碼或連結。 */
export interface InlinePart {
  type: "text";
  text: { content: string; link?: { url: string } };
  annotations?: { code: true };
}

// noAutoLink 的輸出只有三種片段：`行內程式碼`、[文字](網址) 與純文字。
const INLINE = /`([^`\n]*)`|\[([^\]\n]*)\]\(([^)\n]*)\)/gu;

const parts = (content: string, extra: Omit<InlinePart, "type" | "text"> & { link?: { url: string } } = {}): InlinePart[] =>
  chunk(content).map((piece) => {
    const { link, ...rest } = extra;
    return { type: "text", text: { content: piece, ...(link ? { link } : {}) }, ...rest } as InlinePart;
  });

/** noAutoLink 處理過的一行 → rich text：行內程式碼加 code 標註，[文字](網址) 變成連結；每段 1,800 字以內。 */
export function inlineRich(text: string): InlinePart[] {
  const out: InlinePart[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push(...parts(text.slice(at, m.index)));
    if (m[1] !== undefined) out.push(...parts(m[1], { annotations: { code: true } }));
    else out.push(...parts(m[2], { link: { url: m[3] } }));
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(...parts(text.slice(at)));
  return out;
}

const block = (type: string, text: string, children?: NotionBlock[]): NotionBlock =>
  ({ object: "block", type, [type]: { rich_text: inlineRich(text), ...(children?.length ? { children } : {}) } });

/**
 * sourceLines 的 Markdown 行（「- 」第一層、「  - 」第二層、「    - 」第三層）→ 清單區塊。
 * 第二層的「文中提到的資源（N）」寫成收合區塊（#200），第三層是它底下的資源。
 */
function sourceBlocks(lines: string[]): NotionBlock[] {
  type Item = { text: string; children: Item[] };
  const out: Item[] = [];
  for (const line of lines) {
    const third = /^ {4}- (.*)$/u.exec(line);
    const second = /^ {2}- (.*)$/u.exec(line);
    const parent = out.at(-1);
    if (third && parent?.children.length) parent.children.at(-1)!.children.push({ text: third[1], children: [] });
    else if (second && parent) parent.children.push({ text: second[1], children: [] });
    else out.push({ text: line.replace(/^- /u, ""), children: [] });
  }
  const toBlock = (item: Item): NotionBlock =>
    block(RESOURCES_LABEL.test(item.text) ? "toggle" : "bulleted_list_item", item.text, item.children.map(toBlock));
  return out.map(toBlock);
}

/** 主題卡併入（ADR 0009 Q70）：新來源在「來源」清單的項目（和建立卡片時的寫法相同，再分享時 appendShare 找得到）。 */
export function topicSourceBlocks(card: Card): NotionBlock[] {
  return sourceBlocks(sourceLines(card.sources, noAutoLink));
}

/**
 * 主題卡併入（ADR 0009 Q70）：新來源的小節，放在主題摘要下面。標題是「分享日期｜這個來源的標題」，
 * 接著這個來源的摘要、重點，細節是「細節」底下的子項目（和卡片的「重點」同一種寫法）。
 */
export function topicSectionBlocks(heading: string, card: Card): NotionBlock[] {
  const item = (text: string): NotionBlock => block("bulleted_list_item", noAutoLink(oneLine(text)));
  return [
    block("heading_3", noAutoLink(oneLine(heading))),
    block("paragraph", noAutoLink(oneLine(card.summary))),
    ...card.points.map(item),
    ...(card.details?.length ? [block("bulleted_list_item", "細節", card.details.map(item))] : []),
  ];
}

/** 改寫主題摘要的段落內容（PATCH blocks/{id} 的 body）。 */
export function paragraphBody(text: string): Record<string, unknown> {
  return { paragraph: { rich_text: inlineRich(noAutoLink(oneLine(text))) } };
}

/** 卡片的圖片：已上傳到 Notion 的上傳 ID，以及沒放進卡片的圖片說明（沒有時為 null）。 */
export interface CardImages { uploads: string[]; imageNote: string | null }
const NO_IMAGES: CardImages = { uploads: [], imageNote: null };

/**
 * 卡片頁的內文區塊：來源、摘要、重點與細節、連結狀態、圖片（和 notionContent 的位置相同），逐字稿與畫面描述放收合區塊。
 */
export function cardBlocks(card: Card, images: CardImages = NO_IMAGES): NotionBlock[] {
  const item = (text: string): NotionBlock => block("bulleted_list_item", noAutoLink(oneLine(text)));
  // ADR 0009：來源在最上面，接著摘要、重點；細節是「細節」底下的子項目。
  const blocks: NotionBlock[] = [
    block("heading_2", "來源"),
    ...sourceBlocks(sourceLines(card.sources, noAutoLink)),
    block("paragraph", noAutoLink(oneLine(card.summary))),
    block("heading_2", "重點"),
    ...card.points.map(item),
    ...(card.details?.length ? [block("bulleted_list_item", "細節", card.details.map(item))] : []),
  ];
  const status = linkLine(card);
  if (status) blocks.push(block("paragraph", status));
  for (const id of images.uploads) {
    blocks.push({ object: "block", type: "image", image: { type: "file_upload", file_upload: { id } } });
  }
  if (images.imageNote) blocks.push(block("paragraph", `（${images.imageNote}）`));
  for (const t of card.transcripts ?? []) {
    // 逐字稿照原文，不轉連結（只放 Notion，不匯出）；超過 1,800 字切成多段。
    blocks.push({ object: "block", type: "toggle",
      toggle: { rich_text: inlineRich(oneLine(t.label)), children: paragraphs(String(t.text).trim()) } });
  }
  return blocks;
}

const richText = (text: string) => chunk(text).map((content) => ({ type: "text", text: { content } }));

/**
 * 卡片資料庫的欄位值（Notion API 格式）。和 cards.ts 的 notionProperties（連接器格式）寫同樣的欄位；
 * 不寫 Obsidian路徑：路徑由 Worker 匯出時決定（ADR 0004）。
 */
export function cardApiProperties(card: Card): Record<string, unknown> {
  return {
    Name: { title: richText(card.title) },
    分類: { select: { name: card.category } },
    建議: { select: { name: card.adoption } },
    標籤: { multi_select: (card.tags ?? []).map((name) => ({ name })) },
    來源網址: { rich_text: richText(card.sources.map((s) => s.url).filter(Boolean).join("\n")) },
    來源Key: { rich_text: richText(card.sources.map((s) => s.key).join("\n")) },
    建立日期: { date: { start: card.created } },
    更新日期: { date: { start: card.updated } },
    連結狀態: { select: { name: card.linkStatus } },
    // 可能同主題（單向關聯，2026-12-02 使用者決定）：有才送，卡片資料庫還沒有這個欄位時呼叫端不會給。
    ...(card.related?.length ? { 可能同主題: { relation: card.related.map((id) => ({ id })) } } : {}),
    // 分類信心（#107）：有才送；卡片資料庫還沒有這個欄位時呼叫端不會給。
    ...(typeof card.confidence === "number" ? { 分類信心: { number: card.confidence } } : {}),
  };
}
