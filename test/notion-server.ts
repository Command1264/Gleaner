// 測試用的假 Notion 伺服器：照 API 的格式收寫入、回讀取結果（取代 Notion.call），給「直接寫入」和讀回的內容比對用。
import { type CardCopy, type CopyBlock, type CopyText, addChildren, copyProps } from "../src/core/card-copy.ts";
import { ApiError } from "../src/http.ts";
import type { NotionCards } from "../src/notion-cards.ts";

type Part = { text: { content: string; link?: { url: string } }; annotations?: Record<string, unknown> };
type Input = { type: string; [field: string]: unknown };
interface Stored { id: string; type: string; body: Record<string, unknown>; children: Stored[] }
interface Page { editor?: string; id: string; trashed: boolean; edited: number; props: Record<string, Record<string, unknown>>; children: Stored[] }

// 2026-12-22 用正式環境的完整副本核對過：Notion 會去掉日期的秒數（寫成 :00.000），只有網域的連結補上結尾的斜線。
const notionDate = (v: string): string => v.replace(/^(.+T\d\d:\d\d):\d\d(?:\.\d+)?/u, "$1:00.000");
const notionHref = (v: string): string => v.replace(/^(https?:\/\/[^/?#]+)$/u, "$1/");

const rich = (parts: unknown) => ((parts ?? []) as Part[]).map((p) => ({ type: "text", text: p.text, plain_text: p.text.content,
  href: p.text.link ? notionHref(p.text.link.url) : null, annotations: { bold: false, italic: false, code: false, color: "default", ...p.annotations } }));

export class NotionServer {
  pages = new Map<string, Page>();
  calls: string[] = [];
  /** 下一次寫入算誰改的：Gleaner 自己（預設），或有人在 Notion 改。 */
  editor = "bot";
  /** 回傳錯誤時，那一次呼叫失敗；after 是 true 時寫入已經生效才失敗（回應遺失）。 */
  fail: ((method: string, path: string) => { error: Error; after?: boolean } | null) | null = null;
  private n = 0;
  private id(kind: string): string { return `${kind}-${++this.n}`; }

  /** 讓這個 client 改向這裡讀寫。 */
  attach<T extends NotionCards>(client: T): T {
    client.call = (async (path: string, method = "GET", body?: unknown) => {
      this.calls.push(`${method} ${path}`);
      const failure = this.fail?.(method, path);
      if (failure && !failure.after) throw failure.error;
      const result = structuredClone(this.handle(path, method, structuredClone(body) as Record<string, unknown>));
      if (failure) throw failure.error;
      return result;
    }) as typeof client.call;
    return client;
  }

  private store(b: Input): Stored {
    const { children, rich_text: text, file_upload: upload, ...rest } = b[b.type] as Record<string, unknown>;
    return { id: this.id("block"), type: b.type, body: { ...rest, color: "default", ...(text ? { rich_text: rich(text) } : {}),
      ...(upload ? { type: "file", file: { url: "https://signed.example/x", expiry_time: "x" }, caption: [] } : {}) },
      children: ((children ?? []) as Input[]).map((c) => this.store(c)) };
  }

  private show(b: Stored) { return { object: "block", id: b.id, type: b.type, has_children: b.children.length > 0, [b.type]: b.body }; }

  private props(input: Record<string, Record<string, unknown>>): Page["props"] {
    return Object.fromEntries(Object.entries(input).map(([name, v]) => {
      const type = Object.keys(v)[0];
      const value = v[type];
      if (type === "title" || type === "rich_text") return [name, { type, [type]: rich(value) }];
      if (type === "date") return [name, { type, date: value && { end: null, time_zone: null, start: notionDate((value as { start: string }).start) } }];
      return [name, { type, [type]: value }];
    }));
  }

  /** 找出子區塊的清單，以及這個區塊在清單裡的位置。 */
  private locate(id: string): { page: Page; list: Stored[]; at: number } | null {
    const search = (list: Stored[]): { list: Stored[]; at: number } | null => {
      const at = list.findIndex((b) => b.id === id);
      if (at >= 0) return { list, at };
      for (const b of list) { const found = search(b.children); if (found) return found; }
      return null;
    };
    for (const page of this.pages.values()) { const found = search(page.children); if (found) return { page, ...found }; }
    return null;
  }

  private handle(path: string, method: string, body: Record<string, unknown>): unknown {
    const [kind, id, rest] = path.split("?")[0].split("/");
    if (path === "users/me") return { id: "bot", type: "bot" };
    if (method !== "GET") { const target = this.pages.get(id) ?? this.locate(id)?.page; if (target) target.editor = this.editor; }
    if (kind === "data_sources" && method === "GET") return { properties: { 可能同主題: { type: "relation" }, 分類信心: { type: "number" } } };
    if (kind === "data_sources" && !body.filter) {
      return { results: [...this.pages.values()].filter((p) => !p.trashed).map((p) => ({ id: p.id, last_edited_time: `edit-${p.edited}` })), has_more: false };
    }
    if (kind === "data_sources") {
      const { property, rich_text: { contains } } = body.filter as { property: string; rich_text: { contains: string } };
      return { results: [...this.pages.values()].filter((p) => !p.trashed && JSON.stringify(p.props[property] ?? null).includes(contains))
        .map((p) => ({ id: p.id, properties: p.props })), has_more: false };
    }
    if (kind === "pages" && method === "POST") {
      const page: Page = { id: this.id("card"), trashed: false, edited: ++this.n, props: { 可能同主題: { type: "relation", relation: [] },
        分類信心: { type: "number", number: null }, ...this.props(body.properties as never) }, children: ((body.children ?? []) as Input[]).map((c) => this.store(c)) };
      this.pages.set(page.id, page);
      return { id: page.id, created_time: "2027-01-15T08:00:00.000Z" };
    }
    if (kind === "pages") {
      const page = this.pages.get(id);
      if (!page) throw new ApiError("not_found", 404);
      if (method === "PATCH") {
        page.edited = ++this.n;
        if (typeof body.in_trash === "boolean") page.trashed = body.in_trash;
        Object.assign(page.props, this.props((body.properties ?? {}) as never));
      }
      return { id, in_trash: page.trashed, properties: page.props, created_time: "2027-01-15T08:00:00.000Z", last_edited_time: `edit-${page.edited}`,
        last_edited_by: { object: "user", id: page.editor ?? "bot" } };
    }
    const page = this.pages.get(id);
    const found = page ? null : this.locate(id);
    if (!page && !found) throw new ApiError("not_found", 404);
    const owner = page ?? found!.page;
    if (rest === "children") {
      const list = page ? page.children : found!.list[found!.at].children;
      if (method === "GET") {
        const from = Number(new URLSearchParams(path.split("?")[1]).get("start_cursor") ?? 0);
        const more = from + 100 < list.length;
        return { results: list.slice(from, from + 100).map((b) => this.show(b)), has_more: more, next_cursor: more ? String(from + 100) : null };
      }
      owner.edited = ++this.n;
      const added = (body.children as Input[]).map((c) => this.store(c));
      const after = (body.position as { after_block?: { id: string } } | undefined)?.after_block?.id;
      const at = after ? list.findIndex((b) => b.id === after) + 1 : list.length;
      if (after && !at) throw new ApiError("validation_error", 400);
      list.splice(at, 0, ...added);
      // 回應會連插入位置後面原有的區塊一起列出（2026-12-13 實測）。
      return { results: list.slice(at).map((b) => this.show(b)) };
    }
    if (!found) throw new ApiError("not_found", 404);
    const block = found.list[found.at];
    if (method === "GET") return this.show(block);
    owner.edited = ++this.n;
    if (method === "DELETE") found.list.splice(found.at, 1);
    else block.body = { ...block.body, rich_text: rich((body[block.type] as { rich_text: unknown }).rich_text) };
    return this.show(block);
  }
}

/** 比對用的樣子：Notion 自己改寫的日期與連結（上面兩條）當成一樣；同樣樣式的相鄰文字合併、去掉空欄位；建立卡片時不知道 ID 的下層區塊不比 ID。 */
export function plain(copy: CardCopy) {
  const text = (parts: CopyText[] = []) => parts.reduce<CopyText[]>((out, part) => {
    const p = part.href ? { ...part, href: notionHref(part.href) } : part;
    const last = out.at(-1);
    if (last && last.href === p.href && JSON.stringify(last.style) === JSON.stringify(p.style)) last.text += p.text;
    else out.push({ ...p });
    return out;
  }, []);
  const block = (top: boolean) => (b: CopyBlock): unknown => ({ ...b, id: top ? b.id : undefined, text: b.text && text(b.text), children: (b.children ?? []).map(block(false)) });
  const props = Object.fromEntries(Object.entries(copy.props).map(([k, p]) =>
    [k, p.type === "title" || p.type === "rich_text" ? text(p.value as CopyText[])
      : p.type === "date" && p.value ? { ...p.value, start: notionDate((p.value as { start: string }).start) } : p.value])
    .filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length)));
  return { created: copy.created, props, blocks: copy.blocks.map(block(true)) };
}

export async function readBack(client: NotionCards, id: string): Promise<CardCopy> {
  const page = (await client.page(id))!;
  const work = { edited: String(page.last_edited_time), created: String(page.created_time), props: copyProps(page.properties as Record<string, unknown>),
    blocks: [] as CopyBlock[], todo: [{ parent: null, cursor: null }] as Array<{ parent: string | null; cursor: string | null }> };
  while (work.todo.length) {
    const { parent, cursor } = work.todo[0];
    const { blocks, next } = await client.childrenPage(parent ?? id, cursor);
    addChildren(work, blocks, next);
  }
  return work;
}
