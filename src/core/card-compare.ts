// 比對直接寫入的內容和從 Notion 讀回來的完整副本（ADR 0011 第 2 步之 3，#308）。
// 不算不同的：Notion 存下來時自己改寫的值、沒填的欄位、直接寫入時還不知道的區塊 ID（2026-12-22 用正式環境核對，#308）。
import type { CardCopy, CopyBlock, CopyProp, CopyText } from "./card-copy.ts";

/** Notion 自己算的欄位：不是誰寫的內容，不比。 */
const COMPUTED = new Set(["formula", "rollup", "created_time", "last_edited_time", "created_by", "last_edited_by", "unique_id", "button", "verification"]);

/** 日期：Notion 去掉秒數，時差也可能換寫法，所以比到分鐘的同一個時刻。只有日期的照原樣。 */
function dateValue(value: unknown): unknown {
  const at = (v: unknown): unknown => (typeof v === "string" && v.includes("T") ? Math.floor(Date.parse(v) / 60_000) : v ?? null);
  const { start, end } = value as { start?: unknown; end?: unknown };
  return { start: at(start), end: at(end) };
}

/** 只有網域的連結，Notion 會補上結尾的斜線。 */
const href = (url: string): string => url.replace(/^(https?:\/\/[^/?#]+)$/u, "$1/");

/** 同樣樣式的相鄰文字合併成一段。 */
function textValue(parts: readonly CopyText[] = []): CopyText[] {
  const out: CopyText[] = [];
  for (const part of parts) {
    if (!part.text) continue;
    const p = part.href ? { ...part, href: href(part.href) } : part;
    const last = out.at(-1);
    if (last && last.href === p.href && stable(last.style) === stable(p.style)) last.text += p.text;
    else out.push({ ...p });
  }
  return out;
}

/** 欄位的值；沒填的一律是 null。 */
function propValue({ type, value }: CopyProp): unknown {
  if (value === null || value === undefined || value === false || value === "" || (Array.isArray(value) && !value.length)) return null;
  if (type === "title" || type === "rich_text") return textValue(value as CopyText[]);
  if (type === "date") return dateValue(value);
  // 選項的順序沒有意思。
  return type === "multi_select" ? [...value as string[]].sort() : value;
}

const blockValue = (b: CopyBlock): unknown => ({ type: b.type, text: textValue(b.text), caption: textValue(b.caption), data: b.data ?? {},
  children: (b.children ?? []).map(blockValue) });

/** 和鍵的順序無關的 JSON。 */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)) ?? "";
}

/** 兩邊不同的部分，用使用者看得到的名稱（標題、欄位名稱、內文）；一樣時是空的。 */
export function cardDifferences(direct: CardCopy, copy: CardCopy): string[] {
  const out: string[] = [];
  // 只看 Notion 現在有的欄位：欄位整欄刪掉或改名，不是這張卡片的內容不同。
  for (const [name, prop] of Object.entries(copy.props)) {
    if (COMPUTED.has(prop.type)) continue;
    const mine = direct.props[name];
    if (stable(mine ? propValue(mine) : null) !== stable(propValue(prop))) out.push(prop.type === "title" ? "標題" : name);
  }
  // 第一層的 ID 兩邊都知道時也要一樣，之後的修改靠它找位置。
  const sameIds = direct.blocks.every((b, i) => !b.id || !copy.blocks[i]?.id || b.id === copy.blocks[i].id);
  if (!sameIds || stable(direct.blocks.map(blockValue)) !== stable(copy.blocks.map(blockValue))) out.push("內文");
  return out;
}
