// Notion 收件匣 client。移植自 prototype/node-inbox/src/api.mjs 的 Notion 類別，另加：
// - pageState：判斷收件匣頁面是否已被刪除（整理成卡片後，架構 3.5）
// - create 可加上「先前的收件頁已刪除／已讀不到」提示
import { ApiError, request } from "./http.ts";
import type { ApiBody } from "./http.ts";
import { eventBlocks, eventMarker } from "./core/notion-blocks.ts";
import type { EventBlockInput } from "./core/notion-blocks.ts";
import { chunk, rich } from "./core/notion-text.ts";
import type { NotionBlock } from "./core/notion-text.ts";
import type { RichTextPart } from "./core/notion-markdown.ts";
import type { ClassifyResult } from "./core/classify.ts";
import { localTitle } from "./core/titles.ts";
import { CLASSIFY_FIELDS, NOTION_VERSION, STATUS_NEEDS_INFO, STATUS_NEW, STATUS_OPT_OUT } from "./core/notion-schema.ts";
import { log } from "./log.ts";
import { DEFAULT_TIME_ZONE } from "./core/time.ts";

/** 一個頁面欄位值（只列會讀的種類）。 */
interface PageProperty {
  type?: string;
  url?: string | null;
  rich_text?: RichTextPart[];
  select?: { name?: string } | null;
  multi_select?: { options?: Array<{ name?: unknown }> };
}

/** data source 的單選或多選欄位定義（只用到選項的 ID 與名稱）。 */
interface OptionProperty {
  type?: string;
  select?: { options?: Array<{ id?: unknown; name?: unknown } | null> };
  multi_select?: { options?: Array<{ id?: unknown; name?: unknown } | null> };
}

/** 頁面物件（pages/{id} 的回應）。 */
interface PageData {
  properties?: Record<string, PageProperty | undefined>;
  in_trash?: unknown;
  archived?: unknown;
}

/** 分頁查詢的回應。 */
interface ListData<T> { results?: T[]; has_more?: boolean; next_cursor?: string | null }

/** 收件匣頁面的分類相關欄位。 */
export interface PageFields {
  url: string;
  originalUrl: string;
  supplement: string;
  category: string | null;
  adoption: string | null;
  model: string;
  /** Status：「待整理」「待人工補充」或「不自動整理」（#114 把人工審查併進來）；沒選時為 null。 */
  status: string | null;
  gone: boolean;
}

/** 建立收件匣頁面的事件（欄位名稱與 SQLite 的事件資料列相同）。 */
export type CreateEvent = EventBlockInput & {
  original_url: string;
  canonical: string;
  source_key: string;
  media?: unknown;
  album?: unknown;
};

export { NOTION_VERSION };
// Status 的三個選項定義在 core/notion-schema.ts（自動建立收件匣也用，#53）。
export { STATUS_NEEDS_INFO, STATUS_NEW, STATUS_OPT_OUT };
export const REMOVED_NOTE = "這個網址之前的收件頁已被刪除，內容可能已整理進卡片；請到卡片資料庫查看。";
// 讀不到舊頁（404）時 API 分不出「已永久刪除」與「移到 Integration 沒有權限的地方」，提示兩種都寫。
export const MISSING_NOTE = "這個網址之前的收件頁已讀不到：可能已永久刪除，或移到 Gleaner 沒有權限的地方；" +
  "內容可能已整理進卡片，請到卡片資料庫查看。";

// 自動分類寫入的欄位（名稱與 Notion 收件匣一致，型別是 Notion API 的 property type）。
const CATEGORY = "分類";
const ADOPTION = "建議";
const SUMMARY = "摘要";
const TAGS = "標籤";
const CONFIDENCE = "信心";
const SCOPE = "閱讀範圍";
const MODEL = "分類模型";
const CLASSIFIED_AT = "分類時間";
const FINAL_URL = "實際網址";
// 使用者在 Notion 手動寫的補充（舊 Bot 時期就有）；補讀舊頁時當成備註交給模型。
const SUPPLEMENT = "人工補充（工具／Skill）";
// Notion url 屬性的長度上限（API 文件 property value limits）；超過時不寫，避免整筆寫入被拒。
const MAX_URL_LENGTH = 2000;
// 分類欄位的名稱與型別定義在 core/notion-schema.ts（設定精靈 #51 共用）。
export { CLASSIFY_FIELDS };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class Notion {
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare token: string;
  declare source: string;
  declare fetcher: typeof fetch;
  declare wait: (ms: number) => Promise<void>;
  /** 新頁面預設名稱裡的時間用這個時區（GLEANER_TIMEZONE）。 */
  declare timeZone: string;
  /** 已經查過 source 是不是資料庫 ID（#194）；查過就不再查。 */
  sourceChecked = false;

  constructor(token: string, source: string, { fetcher = (...args: Parameters<typeof fetch>) => fetch(...args), wait = sleep,
    timeZone = DEFAULT_TIME_ZONE }: { fetcher?: typeof fetch; wait?: (ms: number) => Promise<void>; timeZone?: string } = {}) {
    Object.assign(this, { token, source, fetcher, wait, timeZone });
  }

  /** 錯誤上標記的來源（#224）：自動整理分得出是 Notion 而不是 Claude 的 401／403，也分得出是哪個資料庫。 */
  get service(): "notion" | "notion_cards" {
    return "notion";
  }

  async call<T = ApiBody>(path: string, method = "GET", body?: unknown): Promise<T> {
    try {
      return await this.sendOrResolve<T>(path, method, body);
    } catch (error) {
      if (error instanceof ApiError && !error.service) error.service = this.service;
      throw error;
    }
  }

  private async sendOrResolve<T>(path: string, method: string, body?: unknown): Promise<T> {
    try {
      return await this.send<T>(path, method, body);
    } catch (error) {
      // 設定填的是資料庫 ID（貼了資料庫網址，#194）：查出資料庫裡唯一的 data source，換成它再送一次。只查一次。
      const prefix = `data_sources/${this.source}`;
      if (this.sourceChecked || !(error instanceof ApiError) || error.status !== 404 || !path.startsWith(prefix)) throw error;
      this.sourceChecked = true;
      const found = await this.databaseSource(this.source);
      if (!found) throw error;
      this.source = found;
      return this.send<T>(`data_sources/${found}${path.slice(prefix.length)}`, method, body);
    }
  }

  private async send<T>(path: string, method: string, body?: unknown): Promise<T> {
    await this.wait(400); // 約每秒 2.5 次，低於 Notion 的平均 3 次／秒
    return request<T>(`https://api.notion.com/v1/${path}`, {
      method, body, headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": NOTION_VERSION },
    }, this.fetcher);
  }

  /** 資料庫只有一個 data source 時回傳它的 ID；不是資料庫、讀不到或有好幾個時回 null（不猜）。 */
  private async databaseSource(database: string): Promise<string | null> {
    try {
      const data = await this.send<{ data_sources?: Array<{ id?: unknown } | null> }>(`databases/${database}`, "GET");
      const sources = data?.data_sources ?? [];
      const id = sources.length === 1 ? sources[0]?.id : null;
      return typeof id === "string" && id ? id : null;
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }

  /**
   * 自動分類需要的收件匣設定：既有標籤，以及分類用的欄位是否都存在。
   */
  async classificationSchema(): Promise<{ tags: string[]; missing: string[] }> {
    const data = await this.call<PageData>(`data_sources/${this.source}`);
    const props = data?.properties;
    if (!props || typeof props !== "object") throw new ApiError("invalid_response");
    const missing = Object.entries(CLASSIFY_FIELDS).filter(([name, type]) => props[name]?.type !== type).map(([name]) => name);
    const tags = (props[TAGS]?.multi_select?.options ?? []).map((o) => o.name).filter((n): n is string => typeof n === "string");
    return { tags, missing };
  }

  /**
   * 在單選或多選欄位加上選項（分類樹新增分類或標籤時，#133 第 2b 步）；已有的（不分大小寫）不重複加。
   * Notion 更新欄位時 options 是「要保留的完整清單」，沒列到的選項會被移除，所以既有選項全部用 ID 列回去
   * （docs/research/taxonomy-editing-limits.md）。改完讀回確認每個名稱都在；回傳這次真的加上的名稱。
   */
  async addOptions(property: string, names: readonly string[]): Promise<string[]> {
    const read = async () => {
      const data = await this.call<{ properties?: Record<string, OptionProperty | undefined> }>(`data_sources/${this.source}`);
      const prop = data?.properties?.[property];
      const type = prop?.type;
      if (type !== "select" && type !== "multi_select") throw new ApiError("notion_option_property_missing");
      const options = (prop?.[type]?.options ?? []).filter((o): o is { id: string; name: string } =>
        typeof o?.id === "string" && typeof o?.name === "string");
      return { type, options };
    };
    const has = (options: Array<{ name: string }>, name: string) => options.some((o) => o.name.toLowerCase() === name.toLowerCase());
    const { type, options } = await read();
    const missing = [...new Set(names)].filter((name) => !has(options, name));
    if (!missing.length) return [];
    await this.call(`data_sources/${this.source}`, "PATCH", { properties: { [property]: { [type]: {
      options: [...options.map(({ id, name }) => ({ id, name })), ...missing.map((name) => ({ name }))] } } } });
    const after = await read();
    const kept = new Set(after.options.map((o) => o.id));
    if (!missing.every((name) => has(after.options, name)) || !options.every((o) => kept.has(o.id))) {
      throw new ApiError("notion_options_unverified");
    }
    return missing;
  }

  /**
   * 改名、合併、刪除時移除舊選項（#133 第 2c 步）：只在每一頁都改好之後才移除，因為移除只會把頁面上的值藏起來，
   * 同名的選項加回來值又會出現（2026-12-10 實測，docs/research/taxonomy-editing-limits.md）。
   * 其他選項全部用 ID 列回去；改完讀回確認。沒有這個選項時回 false、不動 Notion。
   */
  async removeOption(property: string, name: string): Promise<boolean> {
    const read = async () => {
      const data = await this.call<{ properties?: Record<string, OptionProperty | undefined> }>(`data_sources/${this.source}`);
      const prop = data?.properties?.[property];
      const type = prop?.type;
      if (type !== "select" && type !== "multi_select") throw new ApiError("notion_option_property_missing");
      const options = (prop?.[type]?.options ?? []).filter((o): o is { id: string; name: string } =>
        typeof o?.id === "string" && typeof o?.name === "string");
      return { type, options };
    };
    const { type, options } = await read();
    const kept = options.filter((o) => o.name !== name);
    if (kept.length === options.length) return false;
    await this.call(`data_sources/${this.source}`, "PATCH", { properties: { [property]: { [type]: {
      options: kept.map(({ id, name }) => ({ id, name })) } } } });
    const after = await read();
    const ids = new Set(after.options.map((o) => o.id));
    if (after.options.some((o) => o.name === name) || !kept.every((o) => ids.has(o.id))) throw new ApiError("notion_options_unverified");
    return true;
  }

  /**
   * 幾個單選或多選欄位目前的選項（ID 與名稱，#133 第 2d 步）：一次讀 data source，跟上使用者在 Notion 畫面裡改的名稱。
   * 沒有這個欄位（或不是單選、多選）時那個欄位不放進結果。
   */
  async optionList(properties: readonly string[]): Promise<Record<string, Array<{ id: string; name: string }>>> {
    const data = await this.call<{ properties?: Record<string, OptionProperty | undefined> }>(`data_sources/${this.source}`);
    if (!data?.properties || typeof data.properties !== "object") throw new ApiError("invalid_response");
    const out: Record<string, Array<{ id: string; name: string }>> = {};
    for (const property of properties) {
      const prop = data.properties[property];
      const type = prop?.type;
      if (type !== "select" && type !== "multi_select") continue;
      out[property] = (prop?.[type]?.options ?? []).filter((o): o is { id: string; name: string } =>
        typeof o?.id === "string" && typeof o?.name === "string").map(({ id, name }) => ({ id, name }));
    }
    return out;
  }

  /**
   * 用到某個選項的頁面（#133 第 2c 步），一次最多 100 頁；不含垃圾桶。type 是欄位種類（分類是 select、標籤是 multi_select）。
   * @returns next 是下一頁的 cursor，沒有下一頁時為 null
   */
  async pagesWithOption(property: string, type: "select" | "multi_select", name: string, cursor: string | null = null):
    Promise<{ ids: string[]; next: string | null }> {
    const filter = type === "select" ? { property, select: { equals: name } } : { property, multi_select: { contains: name } };
    const data = await this.call<ListData<{ id?: unknown } | null>>(`data_sources/${this.source}/query?filter_properties[]=title`,
      "POST", { filter, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    const next = data.has_more && typeof data.next_cursor === "string" ? data.next_cursor : null;
    return { ids: data.results.map((r) => r?.id).filter((id): id is string => typeof id === "string"), next };
  }

  /** 頁面目前的「分類」與「標籤」（#133 第 2c 步）；頁面在垃圾桶或讀不到（404）時為 null。 */
  async pageLabels(page: string): Promise<{ category: string; tags: string[] } | null> {
    let data: PageData;
    try {
      data = await this.call<PageData>(`pages/${page}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
    if (data?.in_trash || data?.archived) return null;
    const props = data?.properties;
    if (!props || typeof props !== "object") throw new ApiError("invalid_response");
    return { category: props[CATEGORY]?.select?.name ?? "",
      // 頁面上的多選值是選項陣列（PageProperty 的 multi_select 是欄位定義的形狀）。
      tags: ((props[TAGS] as { multi_select?: Array<{ name?: unknown } | null> } | undefined)?.multi_select ?? [])
        .map((o) => o?.name).filter((n): n is string => typeof n === "string") };
  }

  /** 改頁面的「分類」，withTags 時連「標籤」一起改（收件匣的標籤不是分類樹的標籤，只改分類，#133 Q19）。 */
  async setPageLabels(page: string, labels: { category: string; tags: string[] }, { withTags }: { withTags: boolean }): Promise<void> {
    await this.call(`pages/${page}`, "PATCH", { properties: {
      [CATEGORY]: { select: labels.category ? { name: labels.category } : null },
      ...(withTags ? { [TAGS]: { multi_select: labels.tags.map((name) => ({ name })) } } : {}),
    } });
  }

  /**
   * 補讀（/backfill）：列出所有「待整理」的頁面，一次最多 50 頁。
   * @returns next 是下一頁的 cursor，沒有下一頁時為 null
   */
  async inboxPages(cursor: string | null = null): Promise<{ ids: string[]; next: string | null }> {
    const data = await this.call<ListData<{ id?: unknown } | null>>(`data_sources/${this.source}/query`, "POST", {
      filter: { property: "Status", select: { equals: STATUS_NEW } },
      page_size: 50, ...(cursor ? { start_cursor: cursor } : {}) });
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    const next = data.has_more && typeof data.next_cursor === "string" ? data.next_cursor : null;
    return { ids: data.results.map((r) => r?.id).filter((id): id is string => typeof id === "string"), next };
  }

  /**
   * 收件匣頁面的分類相關欄位與人工補充（分類與補讀共用，#50）。分類用來判斷是不是人工分類過的頁面
   * （分類模型空白、但分類或建議有值）；補讀在處理前重讀，列出之後才被整理或刪除的頁面就不動。
   */
  async pageFields(page: string): Promise<PageFields> {
    const data = await this.call<PageData>(`pages/${page}`);
    const props = data?.properties;
    if (!props || typeof props !== "object") throw new ApiError("invalid_response");
    const text = (p: PageProperty | undefined): string => (p?.rich_text ?? []).map((r) => r.plain_text ?? r.text?.content ?? "").join("");
    return { url: props.URL?.url ?? "", originalUrl: text(props.OriginalURL), supplement: text(props[SUPPLEMENT]),
      category: props[CATEGORY]?.select?.name ?? null, adoption: props[ADOPTION]?.select?.name ?? null,
      model: text(props[MODEL]), status: props.Status?.select?.name ?? null,
      gone: Boolean(data.in_trash || data.archived) };
  }

  /** 寫入分類結果。新標籤由 Notion 自動加進選項。 */
  /** finalUrl：分享網址跳轉後的實際網址；沒有跳轉時為 null，欄位清空。 */
  /** status：同一次寫入一起改 Status（X 長文或文章只讀到開頭、自動整理關閉時標「待人工補充」）；沒給時不動。 */
  async writeClassification(page: string,
    { result, scope, model, at, finalUrl = null, status = null }: { result: ClassifyResult; scope: string; model: string; at: string;
      finalUrl?: string | null; status?: string | null }): Promise<void> {
    await this.call(`pages/${page}`, "PATCH", { properties: {
      [CATEGORY]: { select: { name: result.category } },
      [ADOPTION]: { select: { name: result.adoption } },
      [SUMMARY]: { rich_text: result.summary ? rich(result.summary) : [] },
      [TAGS]: { multi_select: result.tags.map((name) => ({ name })) },
      [CONFIDENCE]: { number: result.confidence },
      [SCOPE]: { rich_text: rich(scope) },
      [MODEL]: { rich_text: rich(model) },
      [CLASSIFIED_AT]: { date: { start: at } },
      [FINAL_URL]: { url: finalUrl && finalUrl.length <= MAX_URL_LENGTH ? finalUrl : null },
      ...(status ? { Status: { select: { name: status } } } : {}),
    } });
  }

  /**
   * 上傳附件（媒體保存）：建立 file upload，再以 multipart 傳送；回傳上傳 ID。Notion 規定 1 小時內要附加到區塊。
   * 上傳不寫進收件匣，失敗或中斷都可以重來；沒附加的上傳會自己過期。
   */
  async upload({ name, mime, bytes }: { name: string; mime?: string | null; bytes: Uint8Array }): Promise<string> {
    const created = await this.call<{ id?: unknown }>("file_uploads", "POST",
      { mode: "single_part", filename: name, ...(mime ? { content_type: mime } : {}) });
    if (typeof created?.id !== "string") throw new ApiError("invalid_response");
    const form = new FormData();
    form.append("file", new Blob([bytes], mime ? { type: mime } : {}), name);
    await this.wait(400);
    // multipart 的 Content-Type（含 boundary）由 fetch 依 FormData 產生，不能自己設定。
    const sent = await request<{ status?: unknown }>(`https://api.notion.com/v1/file_uploads/${created.id}/send`, {
      method: "POST", form, timeout: 60000,
      headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": NOTION_VERSION },
    }, this.fetcher);
    if (sent?.status !== "uploaded") throw new ApiError("upload_not_confirmed");
    return created.id;
  }

  /** 以 Key 查收件匣頁面；查詢不含垃圾桶裡的頁面。同一 Key 出現兩頁時停止，避免誤合併。 */
  async find(key: string): Promise<string | null> {
    const data = await this.call<ListData<{ id?: string }>>(`data_sources/${this.source}/query`, "POST",
      { filter: { property: "Key", rich_text: { equals: key } }, page_size: 2 });
    if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
    if (data.results.length > 1 || data.has_more) throw new ApiError("duplicate_source_pages", 400);
    return data.results[0]?.id ?? null;
  }

  /** /status 用的健康檢查：讀收件匣 data source 的設定，不寫入。失敗時丟出 ApiError。 */
  async probe(): Promise<void> {
    const data = await this.call<{ id?: unknown }>(`data_sources/${this.source}`);
    if (typeof data?.id !== "string") throw new ApiError("invalid_response");
  }

  /** 'live'、'removed'（在垃圾桶裡），或 'missing'（404：已永久刪除，或移到沒有權限的地方）。 */
  async pageState(page: string): Promise<"live" | "removed" | "missing"> {
    try {
      const data = await this.call<PageData>(`pages/${page}`);
      if (typeof data?.in_trash !== "boolean") throw new ApiError("invalid_response");
      if (data.in_trash) log("INFO", "notion_page_removed", { status: 200 });
      return data.in_trash ? "removed" : "live";
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        log("INFO", "notion_page_missing", { status: 404 });
        return "missing";
      }
      throw error;
    }
  }

  async hasEvent(page: string, eventId: string): Promise<boolean> {
    return this.hasToggle(page, eventMarker(eventId));
  }

  /** 頁面第一層有沒有標題是 marker 的收合區塊（事件標記、附件讀取結果都用這種方式查證是否已寫入）。 */
  async hasToggle(page: string, marker: string): Promise<boolean> {
    let cursor: string | null | undefined;
    do {
      const query = cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : "";
      const data = await this.call<ListData<{ toggle?: { rich_text?: RichTextPart[] } }>>(`blocks/${page}/children?page_size=100${query}`);
      if (!Array.isArray(data?.results)) throw new ApiError("invalid_response");
      for (const block of data.results) {
        const text = (block.toggle?.rich_text ?? []).map((part) => part.plain_text ?? part.text?.content ?? "").join("");
        if (text === marker) return true;
      }
      cursor = data.has_more ? data.next_cursor : null;
      if (data.has_more && !cursor) throw new ApiError("invalid_pagination");
    } while (cursor);
    return false;
  }

  async create(event: CreateEvent, { priorPageRemoved = false }: { priorPageRemoved?: boolean | number } = {}): Promise<string> {
    const original: ReturnType<typeof rich> = [];
    for (const part of chunk(event.original_url)) original.push(...rich(part));
    const properties = {
      Name: { title: rich(localTitle(event, this.timeZone)) },
      // 很長的網址仍完整保存在 OriginalURL 與正文；Notion 的 URL 欄位上限 2000 字元。媒體分享沒有網址，留空。
      URL: { url: !event.media && event.canonical.length <= 2000 ? event.canonical : null },
      OriginalURL: { rich_text: original },
      Key: { rich_text: rich(event.source_key) },
      ReceivedAt: { date: { start: event.received_at } },
      Status: { select: { name: STATUS_NEW } },
    };
    // priorPageRemoved：0／false 沒有舊頁；1／true 舊頁在垃圾桶；2 讀不到舊頁。
    const note = priorPageRemoved
      ? [{ object: "block", type: "callout",
        callout: { rich_text: rich(priorPageRemoved === 2 ? MISSING_NOTE : REMOVED_NOTE) } }]
      : [];
    const data = await this.call<{ id?: unknown }>("pages", "POST", {
      parent: { type: "data_source_id", data_source_id: this.source },
      properties,
      children: [...note, ...eventBlocks(event)],
    });
    if (typeof data?.id !== "string") throw new ApiError("invalid_response");
    return data.id;
  }

  /**
   * 把頁面移到垃圾桶（Notion 保留 30 天，可以還原）。自動整理在卡片讀回確認後刪收件匣頁面，或讀回不符時撤掉卡片。
   * 頁面已經讀不到（404）也算完成。
   */
  async trashPage(page: string): Promise<void> {
    try {
      await this.call(`pages/${page}`, "PATCH", { in_trash: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return;
      throw error;
    }
  }

  /**
   * 收件匣頁面的 Status 標成「待人工補充」（自動整理遇到內容太少的頁面，2026-11-30 使用者同意不必逐筆詢問）。
   * Claude Code 的 /gleaner-organize 會把這類頁面列進「需要妳補充」。
   */
  async markNeedsInfo(page: string): Promise<void> {
    await this.call(`pages/${page}`, "PATCH", { properties: { Status: { select: { name: STATUS_NEEDS_INFO } } } });
  }

  /** 收件匣頁面的 Status 標成「不自動整理」（使用者按了「復原」；自動整理與 Claude Code 備援都跳過，ADR 0005）。 */
  async markOptOut(page: string): Promise<void> {
    await this.call(`pages/${page}`, "PATCH", { properties: { Status: { select: { name: STATUS_OPT_OUT } } } });
  }

  /** 收件匣頁面的 Status 改回「待整理」（使用者在已復原的回覆按了「重新整理」，#215）。 */
  async markNew(page: string): Promise<void> {
    await this.call(`pages/${page}`, "PATCH", { properties: { Status: { select: { name: STATUS_NEW } } } });
  }

  /** 從垃圾桶還原頁面（Notion 垃圾桶保留 30 天）。 */
  async restorePage(page: string): Promise<void> {
    await this.call(`pages/${page}`, "PATCH", { in_trash: false });
  }

  /** 附件讀到的逐字稿與畫面描述，追加在頁面最後（架構第 3 節「讀取附件內容」）。 */
  async appendBlocks(page: string, blocks: NotionBlock[]): Promise<void> {
    await this.call(`blocks/${page}/children`, "PATCH", { children: blocks });
  }

  async append(page: string, event: EventBlockInput): Promise<void> {
    await this.call(`blocks/${page}/children`, "PATCH", { children: eventBlocks(event) });
  }
}
