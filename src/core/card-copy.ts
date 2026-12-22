// 卡片的完整副本（ADR 0011、#308）：Notion 卡片頁的欄位與整棵區塊樹，去掉會過期的網址與預設樣式。
// 和匯出用的 Markdown（notion-markdown.ts）不同：逐字稿等收合區塊、每一層子區塊與區塊 ID 都留著，之後不靠 Notion 也能還原卡片。
import type { RichTextPart } from "./notion-markdown.ts";

/** 一段文字；style 只列不是預設值的樣式。 */
export interface CopyText { text: string; href?: string; style?: Record<string, unknown> }
export interface CopyProp { type: string; value: unknown }
export interface CopyBlock {
  id: string;
  type: string;
  text?: CopyText[];
  caption?: CopyText[];
  /** 這種區塊的其他設定（程式語言、外部圖片網址…），照 Notion 的格式。 */
  data?: Record<string, unknown>;
  children?: CopyBlock[];
}
export interface CardCopy {
  /** Notion 的最後編輯與建立時間；Gleaner 自己建立、還沒從 Notion 讀過的卡片，edited 是空字串。 */
  edited: string;
  created: string;
  /** 最後在 Notion 編輯的使用者 ID（Gleaner 自己也有一個）；2026-12-22 以前存的沒有。 */
  editor?: string;
  props: Record<string, CopyProp>;
  blocks: CopyBlock[];
}
/** 讀到一半的卡片：todo 是還要讀的子區塊（parent 是 null 時是卡片頁本身），依序讀。 */
export interface CopyWork extends CardCopy { todo: Array<{ parent: string | null; cursor: string | null }> }

/** Notion 回傳的區塊（只列會讀的欄位）。 */
export interface RawBlock { id: string; type: string; has_children?: boolean; [field: string]: unknown }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function copyText(parts: unknown): CopyText[] {
  return (Array.isArray(parts) ? parts as RichTextPart[] : []).map((p) => {
    const style = Object.fromEntries(Object.entries((p.annotations ?? {}) as Record<string, unknown>).filter(([, v]) => v && v !== "default"));
    // 讀回來的用 href，送出去的放在 text.link。
    const href = p.href ?? p.text?.link?.url;
    return { text: String(p.plain_text ?? p.text?.content ?? ""), ...(href ? { href } : {}),
      ...(Object.keys(style).length ? { style } : {}) };
  });
}

/** 卡片頁的欄位：文字留連結與樣式，選項只留名稱，其他照 Notion 的值。 */
export function copyProps(properties: Record<string, unknown>): Record<string, CopyProp> {
  const out: Record<string, CopyProp> = {};
  for (const [name, prop] of Object.entries(properties)) {
    if (!isObject(prop) || typeof prop.type !== "string") continue;
    const { type } = prop;
    const raw = prop[type];
    let value: unknown = raw ?? null;
    if (type === "title" || type === "rich_text") value = copyText(raw);
    else if (type === "select" || type === "status") value = isObject(raw) ? raw.name : null;
    else if (type === "multi_select") value = (Array.isArray(raw) ? raw : []).map((o: { name?: unknown }) => o.name);
    out[name] = { type, value };
  }
  return out;
}

/** 一個區塊（不含子區塊）。Notion 代管檔案的下載網址約一小時就過期，不留；檔案本身由圖片匯出存在 R2。 */
export function copyBlock(block: RawBlock): CopyBlock {
  const body = isObject(block[block.type]) ? block[block.type] as Record<string, unknown> : {};
  const { rich_text: text, caption, file: _file, ...rest } = body;
  const data = Object.fromEntries(Object.entries(rest).filter(([key, v]) => v !== null && v !== false && !(key === "color" && v === "default")));
  const captions = copyText(caption);
  return { id: block.id, type: block.type, ...(text ? { text: copyText(text) } : {}), ...(captions.length ? { caption: captions } : {}),
    ...(Object.keys(data).length ? { data } : {}) };
}

/** 子頁面與子資料庫不是卡片的內容，不往下讀。 */
const SEPARATE = new Set(["child_page", "child_database"]);

/** 把讀到的一頁子區塊接到 todo 第一項的位置，並排入接下來要讀的。 */
export function addChildren(work: CopyWork, blocks: RawBlock[], next: string | null): void {
  const at = work.todo.shift()!;
  let target = work.blocks;
  if (at.parent !== null) {
    const parent = findBlock(work.blocks, at.parent)!;
    target = parent.children ??= [];
  }
  target.push(...blocks.map(copyBlock));
  // 同一層的下一頁先讀，再讀子區塊。
  if (next) work.todo.unshift({ parent: at.parent, cursor: next });
  for (const b of blocks) if (b.has_children && !SEPARATE.has(b.type)) work.todo.push({ parent: b.id, cursor: null });
}

export function findBlock(blocks: CopyBlock[], id: string): CopyBlock | null {
  for (const b of blocks) {
    const found = b.id === id ? b : findBlock(b.children ?? [], id);
    if (found) return found;
  }
  return null;
}
