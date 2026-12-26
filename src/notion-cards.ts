// 卡片資料庫的 client。匯出（ADR 0004：Worker 從 Notion 匯出卡片到 R2）只讀；
// 自動整理（ADR 0005，階段 (e) 第 4 步）建立卡片頁、讀回確認、依來源 Key 找卡片。
import { ApiError } from "./http.ts";
import { sameSource, sourceNeedle } from "./core/urls.ts";
import { Notion } from "./notion.ts";
import { cardApiProperties, cardBlocks, inlineRich, paragraphBody } from "./core/card-blocks.ts";
import { type LayoutBlock, type PlacedBlock, type TopicLayout, blockText, topicLayout } from "./core/topic.ts";
import type { NotionBlock } from "./core/notion-text.ts";
import { chunk, paragraphs } from "./core/notion-text.ts";
import type { CardImages } from "./core/card-blocks.ts";
import type { Card } from "./core/cards.ts";
import type { Labels } from "./core/audit.ts";
import { cardFromProperties } from "./core/vault-card.ts";
import type { CardPageProperties } from "./core/vault-card.ts";
import { type MarkdownBlock, blocksToMarkdown } from "./core/notion-markdown.ts";
import type { CardContent } from "./core/card-reread.ts";
import type { RawBlock } from "./core/card-copy.ts";
import { type CardOp, writtenBlock, writtenProps } from "./core/card-write.ts";
import { CARD_FIELDS, fieldProblems } from "./core/notion-schema.ts";
import { checkFromStatus, type NotionCheck } from "./core/notion-check.ts";

/** 卡片頁（只列匯出會讀的欄位）。 */
export interface CardPage {
  properties: CardPageProperties;
  in_trash?: boolean;
  last_edited_time?: unknown;
  created_time?: unknown;
  last_edited_by?: { id?: unknown } | null;
}

/** 讀取內容時的區塊：清單項目的子區塊會一起附上（children）。 */
interface ReadBlock extends MarkdownBlock {
  has_children?: boolean;
}

interface ListData<T> { results?: T[]; has_more?: boolean; next_cursor?: string | null }

type RichPart = { plain_text?: string; href?: string | null; text?: { content?: string; link?: { url?: string } | null } };
/** 讀卡片「來源」段落時用到的區塊欄位。 */
interface SourceBlock {
  id?: string;
  type?: string;
  heading_2?: { rich_text?: RichPart[] };
  bulleted_list_item?: { rich_text?: RichPart[] };
}
const plainText = (body: { rich_text?: RichPart[] } | undefined): string =>
  (body?.rich_text ?? []).map((p) => p.plain_text ?? p.text?.content ?? "").join("");

const MAX_DEPTH = 3;
// 一張卡片最多讀幾次區塊（另外還有讀頁面 1 次、寫 R2 1～2 次，都在 50 個 subrequest 以內）。
export const MAX_BLOCK_CALLS = 40;
// reread_card 讀卡片時的上限（其餘 subrequest 留給重抓網址與 Exa）。
const REREAD_BLOCK_CALLS = 15;
const REREAD_TOGGLES = 4;
export const RELATED = "可能同主題";
/** 分類信心（數字欄位，#107）。 */
export const CONFIDENCE = "分類信心";
// Notion 一次請求最多附 100 個子區塊（API 文件 request limits）。
const MAX_CHILDREN = 100;

export class NotionCards extends Notion {
  /** 每次確認寫進 Notion 之後呼叫（直接寫入，#308）；改卡片的方法都要呼叫它。沒有人要記時是 null。 */
  onWrite: ((card: string, op: CardOp) => void) | null = null;

  override get service(): "notion_cards" {
    return "notion_cards";
  }

  /**
   * 設定檢查（#224）：讀卡片資料庫的欄位，和 CARD_FIELDS 比對（只讀，不寫入）。
   * 讀不到時回對應的狀態（401／403／404），不丟錯；限流與其他錯誤照常丟 ApiError。
   */
  async check(): Promise<NotionCheck> {
    try {
      const data = await this.call<{ properties?: Record<string, { type?: unknown } | undefined> }>(`data_sources/${this.source}`);
      if (!data?.properties || typeof data.properties !== "object") throw new ApiError("invalid_response");
      const fields = fieldProblems(data.properties, CARD_FIELDS).map((p) => p.name);
      return fields.length ? { state: "missing_fields", fields } : { state: "ok" };
    } catch (error) {
      if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) return checkFromStatus(error.status);
      throw error;
    }
  }

  /** 全部卡片的 ID 與最後編輯時間（不含垃圾桶）。只取標題欄位，回應小、解析快。 */
  async listCards(): Promise<Array<{ id: string; edited: string }>> {
    const cards: Array<{ id: string; edited: string }> = [];
    let cursor: string | null | undefined;
    do {
      const data = await this.call<ListData<{ id?: unknown; in_trash?: boolean; last_edited_time?: unknown } | null>>(`data_sources/${this.source}/query?filter_properties[]=title`, "POST",
        { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
      for (const page of data.results) {
        if (typeof page?.id === "string" && !page.in_trash) cards.push({ id: page.id, edited: String(page.last_edited_time ?? "") });
      }
      cursor = data.has_more ? data.next_cursor : null;
      if (data.has_more && !cursor) throw new ApiError("invalid_pagination");
    } while (cursor);
    return cards;
  }

  /**
   * 卡片資料庫有沒有「可能同主題」關聯欄位（ROADMAP 第 6 步）與「分類信心」數字欄位（#107）；
   * 欄位加好之前不寫。一次查詢。
   */
  async columns(): Promise<{ related: boolean; confidence: boolean }> {
    const data = await this.call<{ properties?: Record<string, { type?: string } | undefined> }>(`data_sources/${this.source}`);
    if (!data?.properties || typeof data.properties !== "object") throw new ApiError("invalid_response");
    return { related: data.properties[RELATED]?.type === "relation", confidence: data.properties[CONFIDENCE]?.type === "number" };
  }

  /** 卡片頁的欄位；在垃圾桶或讀不到時回 null。 */
  async page(id: string): Promise<CardPage | null> {
    try {
      const data = await this.call<CardPage>(`pages/${id}`);
      if (!data?.properties || typeof data.properties !== "object") throw new ApiError("invalid_response");
      return data.in_trash ? null : data;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Gleaner 自己在 Notion 的使用者 ID：它寫入的頁面，最後編輯者是這個。 */
  async botId(): Promise<string> {
    const data = await this.call<{ id?: unknown }>("users/me");
    if (typeof data?.id !== "string" || !data.id) throw new ApiError("invalid_response");
    return data.id;
  }

  /**
   * 頁面的區塊，清單項目的子區塊一起讀（收合區塊的內容不匯出，所以不讀）。
   * 最多呼叫 budget 次 Notion（Workers 每次執行最多 50 個 subrequest，還要留給讀頁面與寫 R2）；
   * 超過時不再往下讀，回傳 truncated: true，卡片註明完整內容在 Notion。
   */
  async blocks(id: string, budget = MAX_BLOCK_CALLS): Promise<{ blocks: MarkdownBlock[]; truncated: boolean }> {
    const state = { calls: 0, budget, truncated: false };
    const blocks = await this.readBlocks(id, 0, state);
    return { blocks, truncated: state.truncated };
  }

  /** 一頁子區塊（最多 100 個，id 可以是頁面或區塊）；next 是下一頁的 cursor，沒有下一頁時是 null。 */
  async childrenPage(id: string, cursor: string | null): Promise<{ blocks: RawBlock[]; next: string | null }> {
    const query = cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : "";
    const data = await this.call<ListData<RawBlock>>(`blocks/${id}/children?page_size=100${query}`);
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    if (data.has_more && !data.next_cursor) throw new ApiError("invalid_pagination");
    return { blocks: data.results, next: data.has_more ? data.next_cursor! : null };
  }

  async readBlocks(id: string, depth: number, state: { calls: number; budget: number; truncated: boolean }): Promise<MarkdownBlock[]> {
    const out: ReadBlock[] = [];
    let cursor: string | null = null;
    do {
      if (state.calls >= state.budget) { state.truncated = true; break; }
      state.calls++;
      const { blocks, next } = await this.childrenPage(id, cursor);
      out.push(...blocks);
      cursor = next;
    } while (cursor);
    for (const block of out) {
      // 最上層的收合區塊（逐字稿）不讀，省 API 次數；清單項目底下的（來源的「文中提到的資源」，#200）要匯出，照讀。
      const wanted = block.has_children && (block.type !== "toggle" || depth > 0);
      if (wanted && depth >= MAX_DEPTH) state.truncated = true;
      block.children = wanted && depth < MAX_DEPTH ? await this.readBlocks(block.id, depth + 1, state) : [];
    }
    return out;
  }

  /**
   * 建立卡片頁，回傳頁面 ID。Notion 一次最多附 100 個區塊：第一批跟著建立，其餘依序追加。
   * 沒有回傳 ID 或追加失敗時丟錯；結果不明時呼叫端先用 findCardsByKey 查證，不盲目重建（架構「不可妥協的行為」）。
   */
  async createCard(card: Card, images?: CardImages): Promise<string> {
    const blocks = cardBlocks(card, images);
    const properties = cardApiProperties(card);
    const data = await this.call<{ id?: unknown; created_time?: unknown }>("pages", "POST", {
      parent: { type: "data_source_id", data_source_id: this.source },
      properties,
      children: blocks.slice(0, MAX_CHILDREN),
    });
    if (typeof data?.id !== "string") throw new ApiError("invalid_response");
    for (let i = MAX_CHILDREN; i < blocks.length; i += MAX_CHILDREN) {
      await this.appendBlocks(data.id, blocks.slice(i, i + MAX_CHILDREN));
    }
    this.onWrite?.(data.id, { kind: "create", created: String(data.created_time ?? ""), props: writtenProps(properties),
      blocks: blocks.map((b) => writtenBlock(b)) });
    return data.id;
  }

  /** 來源 Key 含這個 Key 的卡片 ID（整行相同才算；不含垃圾桶）。 */
  async findCardsByKey(key: string): Promise<string[]> {
    return this.findByLine("來源Key", key, (line) => line === key);
  }

  /** 「來源網址」有同一個來源的卡片 ID（sameSource：YouTube 影片只看 ID，其他看正規化後的網址；不含垃圾桶）。 */
  async findCardsByUrl(url: string): Promise<string[]> {
    const needle = sourceNeedle(url);
    return needle ? this.findByLine("來源網址", needle, (line) => sameSource(line, url)) : [];
  }

  /** 文字欄位含 needle，而且有一行符合 match 的卡片 ID（不含垃圾桶）。 */
  private async findByLine(property: "來源Key" | "來源網址", needle: string, match: (line: string) => boolean): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | null | undefined;
    do {
      const data = await this.call<ListData<{ id?: unknown; in_trash?: boolean; properties?: CardPageProperties } | null>>(
        `data_sources/${this.source}/query`, "POST",
        { filter: { property, rich_text: { contains: needle } }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
      for (const page of data.results) {
        if (typeof page?.id !== "string" || page.in_trash) continue;
        const lines = (page.properties?.[property]?.rich_text ?? []).map((r) => r.plain_text ?? r.text?.content ?? "").join("")
          .split("\n").map((k) => k.trim());
        if (lines.some(match)) ids.push(page.id);
      }
      cursor = data.has_more ? data.next_cursor : null;
      if (data.has_more && !cursor) throw new ApiError("invalid_pagination");
    } while (cursor);
    return ids;
  }

  /**
   * 讀回剛寫的卡片：標題、分類、來源 Key 與內文的「重點」「來源」段落都在才算通過。
   * images：應該有幾張圖片（第一層的圖片區塊）。
   * 回傳不符的項目（title、category、keys、content、images；頁面讀不到或在垃圾桶是 missing）；空陣列代表通過。
   */
  async verifyCard(id: string, card: Card, { images = 0 }: { images?: number } = {}): Promise<string[]> {
    const page = await this.page(id);
    if (!page) return ["missing"];
    const read = cardFromProperties(id, page.properties);
    const bad: string[] = [];
    if (read?.title !== card.title) bad.push("title");
    if (read?.category !== card.category) bad.push("category");
    if ((read?.keys ?? []).join("\n") !== card.sources.map((s) => s.key).join("\n")) bad.push("keys");
    const data = await this.call<ListData<{ id: string; type: string; heading_2?: { rich_text?: Array<{ plain_text?: string }> } }>>(
      `blocks/${id}/children?page_size=100`);
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    this.onWrite?.(id, { kind: "ids", blocks: data.results.map((b) => ({ id: b.id, type: b.type })) });
    const headings = data.results.filter((b) => b.type === "heading_2")
      .map((b) => (b.heading_2?.rich_text ?? []).map((r) => r.plain_text ?? "").join(""));
    if (!headings.includes("重點") || !headings.includes("來源")) bad.push("content");
    if (data.results.filter((b) => b.type === "image").length < images) bad.push("images");
    return bad;
  }

  /**
   * 同一個來源再分享（併入）：在卡片「來源」段落裡這個來源的項目底下加一行分享紀錄，回傳新區塊的 ID（復原用）。
   * urls 是這個來源可能的網址（原始網址、實際網址）；媒體分享（null）只在「來源」裡剛好一個媒體項目時才加。
   * 先找網址相同的項目，沒有時找同一個來源的其他寫法（sameSource）。以前可能把同一個來源列成幾個項目，記在第一個。
   * 找不到、或媒體分享對到不只一個項目時丟出 card_source_not_found，不猜。
   */
  async appendShare(cardId: string, urls: string[] | null, line: string): Promise<string> {
    const data = await this.call<ListData<SourceBlock>>(`blocks/${cardId}/children?page_size=100`);
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    const start = data.results.findIndex((b) => b.type === "heading_2" && plainText(b.heading_2) === "來源");
    const items: SourceBlock[] = [];
    for (const block of start < 0 ? [] : data.results.slice(start + 1)) {
      if (block.type !== "bulleted_list_item") break;
      items.push(block);
    }
    const norm = (u: string): string => u.replace(/\(/gu, "%28").replace(/\)/gu, "%29").replace(/ /gu, "%20");
    const linked = (match: (href: string) => boolean): SourceBlock[] => items.filter((b) => (b.bulleted_list_item?.rich_text ?? [])
      .some((p) => { const href = p.href ?? p.text?.link?.url; return Boolean(href) && match(String(href)); }));
    let matches: SourceBlock[];
    if (urls?.length) {
      const wanted = new Set(urls.map(norm));
      matches = linked((href) => wanted.has(norm(href)));
      if (!matches.length) matches = linked((href) => urls.some((u) => sameSource(u, href)));
    } else {
      matches = items.filter((b) => plainText(b.bulleted_list_item).endsWith("Telegram 分享的媒體"));
      if (matches.length > 1) matches = [];
    }
    if (typeof matches[0]?.id !== "string") throw new ApiError("card_source_not_found", 409);
    const block: NotionBlock = { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: inlineRich(line) } };
    const added = await this.call<{ results?: Array<{ id?: unknown }> }>(`blocks/${matches[0].id}/children`, "PATCH", { children: [block] });
    const id = added?.results?.[0]?.id;
    if (typeof id !== "string") throw new ApiError("invalid_response");
    this.inserted(cardId, { parent: matches[0].id }, [block], [id]);
    return id;
  }

  /**
   * X 長文或文章只讀到開頭、使用者在收件匣補了「人工補充」（原文）之後：把原文加在卡片最後（「人工補充」標題加段落，
   * 會匯出到 Obsidian），回傳加上的區塊 ID（復原用）。超過一次請求的上限（100 個區塊）時不截斷也不寫入，丟 supplement_too_long：
   * 收件匣頁面留著（原文不會跟著頁面被刪），重試用完後留給 /gleaner-organize。
   * heading：預設「人工補充」；重讀到的全文用「全文」（#169）。
   */
  async appendSupplement(cardId: string, text: string, heading = "人工補充"): Promise<string[]> {
    const blocks: NotionBlock[] = [{ object: "block", type: "heading_2", heading_2: { rich_text: inlineRich(heading) } },
      ...paragraphs(text.trim())];
    if (blocks.length > MAX_CHILDREN) throw new ApiError("supplement_too_long");
    const added = await this.call<{ results?: Array<{ id?: unknown }> }>(`blocks/${cardId}/children`, "PATCH", { children: blocks });
    const ids = (added?.results ?? []).map((r) => r?.id).filter((id): id is string => typeof id === "string");
    if (ids.length !== blocks.length) throw new ApiError("invalid_response");
    this.inserted(cardId, {}, blocks, ids);
    return ids;
  }

  /** 刪除 cardId 這張卡片的一個區塊（復原併入時拿掉加上的分享紀錄）。已經不在（404）也算完成。 */
  async deleteBlock(id: string, cardId: string): Promise<void> {
    try {
      await this.call(`blocks/${id}`, "DELETE");
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
    this.onWrite?.(cardId, { kind: "remove", block: id });
  }

  /** 卡片移到垃圾桶。 */
  override async trashPage(page: string): Promise<void> {
    await super.trashPage(page);
    this.onWrite?.(page, { kind: "trash" });
  }

  private inserted(cardId: string, at: { parent?: string; after?: string }, blocks: NotionBlock[], ids: string[]): void {
    this.onWrite?.(cardId, { kind: "insert", parent: at.parent ?? null, after: at.after ?? null, blocks: blocks.map((b, i) => writtenBlock(b, ids[i])) });
  }

  /** insertAfter 的結果不明、之後用 blocksAfter 查到其實已經插入：補記那一次修改。 */
  foundInserted(cardId: string, afterId: string, blocks: NotionBlock[], ids: string[]): void {
    this.inserted(cardId, { after: afterId }, blocks, ids);
  }

  /**
   * 主題卡併入（ADR 0009 Q68）：讀卡片第一層區塊，認出新版面（來源在最上面）。舊版面或卡片不在時回 null。
   * 新版面的來源清單、摘要都在前 100 個區塊裡，讀一次就夠。
   */
  async topicLayout(cardId: string): Promise<TopicLayout | null> {
    try {
      const data = await this.call<ListData<LayoutBlock>>(`blocks/${cardId}/children?page_size=100`);
      if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
      return topicLayout(data.results);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** 在卡片第一層的某個區塊後面插入區塊（Notion 的 position: after_block），回傳插入的第一層區塊 ID。 */
  async insertAfter(cardId: string, afterId: string, blocks: NotionBlock[]): Promise<string[]> {
    if (blocks.length > MAX_CHILDREN) throw new ApiError("blocks_too_many");
    const added = await this.call<{ results?: Array<{ id?: unknown; type?: unknown }> }>(`blocks/${cardId}/children`, "PATCH",
      { children: blocks, position: { type: "after_block", after_block: { id: afterId } } });
    // 回應除了新區塊，還會列出插入位置後面原有的區塊（2026-12-13 實測）：取前面幾個，核對類型。
    const results = (added?.results ?? []).slice(0, blocks.length);
    if (results.length !== blocks.length || results.some((r, i) => typeof r?.id !== "string" || r.type !== blocks[i]!.type)) {
      throw new ApiError("invalid_response");
    }
    const ids = results.map((r) => r.id as string);
    this.inserted(cardId, { after: afterId }, blocks, ids);
    return ids;
  }

  /** 卡片第一層某個區塊後面的 n 個區塊（插入結果不明時查證用）；找不到那個區塊時回空陣列。 */
  async blocksAfter(cardId: string, afterId: string, n: number): Promise<PlacedBlock[]> {
    const data = await this.call<ListData<{ id?: unknown; type?: unknown; [field: string]: unknown }>>(`blocks/${cardId}/children?page_size=100`);
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    const at = data.results.findIndex((b) => b?.id === afterId);
    if (at < 0) return [];
    return data.results.slice(at + 1, at + 1 + n).filter((b) => typeof b?.id === "string")
      .map((b) => ({ id: b.id as string, type: String(b.type), text: blockText(b) }));
  }

  /** 改寫 cardId 這張卡片的一個段落區塊（主題摘要）。 */
  async setParagraph(blockId: string, text: string, cardId: string): Promise<void> {
    const body = paragraphBody(text);
    await this.call(`blocks/${blockId}`, "PATCH", body);
    this.onWrite?.(cardId, { kind: "text", block: blockId, text: writtenBlock({ object: "block", type: "paragraph", ...body }).text ?? [] });
  }

  /** 改卡片頁的欄位；所有改欄位的方法都經過這裡。 */
  private async setProps(cardId: string, properties: Record<string, unknown>): Promise<void> {
    await this.call(`pages/${cardId}`, "PATCH", { properties });
    this.onWrite?.(cardId, { kind: "props", props: writtenProps(properties) });
  }

  /** 卡片的標題、來源 Key 與來源網址（主題卡併入與復原用）；卡片不存在或在垃圾桶時為 null。 */
  async topicProps(cardId: string): Promise<{ title: string; keys: string[]; urls: string[] } | null> {
    const page = await this.page(cardId);
    if (!page) return null;
    const text = (prop: { rich_text?: RichPart[]; title?: RichPart[] } | undefined): string =>
      (prop?.rich_text ?? prop?.title ?? []).map((r) => r.plain_text ?? r.text?.content ?? "").join("");
    const lines = (value: string): string[] => value.split("\n").map((l) => l.trim()).filter(Boolean);
    const p = page.properties;
    return { title: text(p?.Name as never).trim(), keys: lines(text(p?.來源Key as never)), urls: lines(text(p?.來源網址 as never)) };
  }

  /** 改卡片的標題（有給時）、來源 Key、來源網址與更新日期（主題卡併入與復原）。 */
  async setTopicProps(cardId: string, props: { title?: string; keys: string[]; urls: string[]; updated?: string }): Promise<void> {
    // 和建立卡片時一樣寫純文字（cardApiProperties），不轉連結。
    const parts = (value: string) => chunk(value).map((content) => ({ type: "text", text: { content } }));
    const rich = (value: string) => ({ rich_text: parts(value) });
    await this.setProps(cardId, {
      ...(props.title ? { Name: { title: parts(props.title) } } : {}),
      來源Key: rich(props.keys.join("\n")),
      來源網址: rich(props.urls.join("\n")),
      ...(props.updated ? { 更新日期: { date: { start: props.updated } } } : {}),
    });
  }

  /** 更新卡片的「更新日期」（YYYY-MM-DD）。 */
  async touchCard(cardId: string, date: string): Promise<void> {
    await this.setProps(cardId, { 更新日期: { date: { start: date } } });
  }

  /**
   * 遠端 MCP 的 reread_card（ADR 0009）：卡片的欄位、內文（Markdown）與收合區塊（逐字稿、畫面描述）的文字。
   * 卡片不存在或在垃圾桶時為 null。重抓網址也要用 subrequest，所以內文最多讀 REREAD_BLOCK_CALLS 次、收合區塊最多 REREAD_TOGGLES 個。
   */
  async content(id: string): Promise<CardContent | null> {
    const page = await this.page(id);
    if (!page) return null;
    const p = page.properties;
    const text = (prop: { rich_text?: RichPart[]; title?: RichPart[] } | undefined): string =>
      (prop?.rich_text ?? prop?.title ?? []).map((r) => r.plain_text ?? r.text?.content ?? "").join("");
    const { blocks, truncated } = await this.blocks(id, REREAD_BLOCK_CALLS);
    const toggles: CardContent["toggles"] = [];
    for (const block of blocks.filter((b) => b.type === "toggle").slice(0, REREAD_TOGGLES)) {
      const data = await this.call<ListData<SourceBlock & { paragraph?: { rich_text?: RichPart[] } }>>(
        `blocks/${block.id}/children?page_size=100`);
      if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
      toggles.push({ label: plainText(block.toggle as { rich_text?: RichPart[] } | undefined),
        text: data.results.map((b) => plainText(b.paragraph)).join("\n").trim() });
    }
    return {
      title: text(p?.Name as never).trim(),
      category: p?.分類?.select?.name ?? "",
      tags: (p?.標籤?.multi_select ?? []).map((o) => o.name).filter((n): n is string => Boolean(n)),
      urls: text(p?.來源網址 as never).split("\n").map((s) => s.trim()).filter(Boolean),
      body: blocksToMarkdown(blocks) + (truncated ? "\n\n（內文很長，只讀了前面一段）" : ""),
      toggles,
    };
  }

  /** /audit（#14）：卡片目前的分類與標籤；卡片不存在或在垃圾桶時為 null。 */
  async labels(id: string): Promise<Labels | null> {
    const page = await this.page(id);
    if (!page) return null;
    const props = page.properties;
    return { category: props?.分類?.select?.name ?? "",
      tags: (props?.標籤?.multi_select ?? []).map((o) => o.name).filter((name): name is string => Boolean(name)) };
  }

  /** /audit 套用（#14）：只改分類與標籤（呼叫端再用 labels 讀回確認）。 */
  async setLabels(id: string, labels: Labels): Promise<void> {
    await this.setPageLabels(id, labels, { withTags: true });
  }

  /** 改分類與標籤（分類樹的改名、合併、刪除與復原也用這個）。 */
  override async setPageLabels(page: string, labels: { category: string; tags: string[] }, { withTags }: { withTags: boolean }): Promise<void> {
    await this.setProps(page, { 分類: { select: labels.category ? { name: labels.category } : null },
      ...(withTags ? { 標籤: { multi_select: labels.tags.map((name) => ({ name })) } } : {}) });
  }

  /** 單一圖片區塊目前的下載網址（Notion 的檔案網址約 1 小時過期，每次匯出前重新讀）。區塊已刪除時回 null。 */
  async imageUrl(blockId: string): Promise<string | null> {
    try {
      const block = await this.call<{ in_trash?: boolean; archived?: boolean; type?: string;
        image?: { type?: string; external?: { url?: string }; file?: { url?: string } } }>(`blocks/${blockId}`);
      if (block?.in_trash || block?.archived || block?.type !== "image") return null;
      const image = block.image;
      return image?.type === "external" ? image.external?.url ?? null : image?.file?.url ?? null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }
}
