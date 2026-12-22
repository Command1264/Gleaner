// 直接寫入（ADR 0011 第 2 步之 2，#308）：Gleaner 對 Notion 卡片的一次修改，和把它套用在自己那份內容的規則。
// 區塊 ID 用 Notion 回傳的；建立卡片時還不知道的先留空，讀回確認時補上第一層（之後的修改只會指到第一層或自己加的區塊）。
import type { CardCopy, CopyBlock, CopyProp, CopyText } from "./card-copy.ts";
import { copyBlock, copyProps, findBlock } from "./card-copy.ts";
import type { NotionBlock } from "./notion-text.ts";

export type CardOp =
  | { kind: "create"; created: string; props: Record<string, CopyProp>; blocks: CopyBlock[] }
  /** 讀回確認時看到的第一層區塊，依序補上 ID。 */
  | { kind: "ids"; blocks: Array<{ id: string; type: string }> }
  /** parent 是 null 時加在卡片第一層；after 是 null 時加在最後。 */
  | { kind: "insert"; parent: string | null; after: string | null; blocks: CopyBlock[] }
  | { kind: "remove"; block: string }
  | { kind: "text"; block: string; text: CopyText[] }
  | { kind: "props"; props: Record<string, CopyProp> }
  | { kind: "trash" };

/** 送出去的區塊 → 副本的格式。上傳的圖片讀回來是 Notion 代管的檔案，這裡也只留「有一張圖片」。 */
export function writtenBlock(block: NotionBlock, id = ""): CopyBlock {
  const { children, file_upload: upload, ...body } = block[block.type] as Record<string, unknown> & { children?: NotionBlock[] };
  return { ...copyBlock({ id, type: block.type, [block.type]: { ...body, ...(upload ? { type: "file" } : {}) } }),
    ...(children?.length ? { children: children.map((c) => writtenBlock(c)) } : {}) };
}

/** 送出去的欄位（沒有 type）→ 副本的格式；日期補成讀回來的樣子。 */
export function writtenProps(properties: Record<string, unknown>): Record<string, CopyProp> {
  return copyProps(Object.fromEntries(Object.entries(properties).map(([name, value]) => {
    const [type, raw] = Object.entries(value as Record<string, unknown>)[0];
    return [name, { type, [type]: type === "date" && raw ? { end: null, time_zone: null, ...raw } : raw }];
  })));
}

/** 套用一次修改，回傳新的內容（不改動原本的）；套不上去時回 null，不猜位置。trash 不改內容，由呼叫端標記。 */
export function applyOp(copy: CardCopy | null, op: CardOp): CardCopy | null {
  if (op.kind === "create") return { edited: "", created: op.created, props: op.props, blocks: op.blocks };
  if (!copy) return null;
  if (op.kind === "trash") return copy;
  if (op.kind === "props") return { ...copy, props: { ...copy.props, ...op.props } };
  const blocks = structuredClone(copy.blocks);
  const next = { ...copy, blocks };
  switch (op.kind) {
    case "ids":
      if (op.blocks.length > blocks.length || op.blocks.some((b, i) => b.type !== blocks[i].type)) return null;
      op.blocks.forEach((b, i) => { blocks[i].id = b.id; });
      return next;
    case "insert": {
      // 已經有了：起點的完整副本比這次修改新，或重複記了同一次。
      if (op.blocks.some((b) => b.id && findBlock(blocks, b.id))) return next;
      const parent = op.parent === null ? null : findBlock(blocks, op.parent);
      if (op.parent !== null && !parent) return null;
      const list = parent ? parent.children ??= [] : blocks;
      const at = op.after === null ? list.length : list.findIndex((b) => b.id === op.after) + 1;
      if (op.after !== null && !at) return null;
      list.splice(at, 0, ...op.blocks);
      return next;
    }
    case "remove":
      removeBlock(blocks, op.block);
      return next;
    case "text": {
      const block = findBlock(blocks, op.block);
      if (!block) return null;
      block.text = op.text;
      return next;
    }
  }
}

function removeBlock(blocks: CopyBlock[], id: string): boolean {
  const at = blocks.findIndex((b) => b.id === id);
  if (at >= 0) blocks.splice(at, 1);
  else if (!blocks.some((b) => {
    if (!b.children || !removeBlock(b.children, id)) return false;
    // 讀回來的卡片，沒有子區塊的就沒有 children。
    if (!b.children.length) delete b.children;
    return true;
  })) return false;
  return true;
}
