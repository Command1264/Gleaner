// 設定精靈自動建立 Notion 資料庫與補上缺少的欄位（#53）。只在使用者看過要建立的內容並同意後由精靈呼叫。
// 欄位清單沿用 src/core/notion-schema.ts（和檢查共用）；select 的選項直接用 Worker 的常數，兩邊的值一定一致。
// 既有的欄位與選項一律不改、不刪：補欄位只送缺少的欄位，型別不同的欄位留給使用者自己處理。
import { CARD_FIELDS, CARD_OPTIONAL_FIELDS, CLASSIFY_FIELDS, type FieldProblem, type Fields, INBOX_FIELDS, INBOX_OPTIONAL_FIELDS,
  INBOX_STATUSES, NOTION_VERSION } from "../../src/core/notion-schema.ts";
import { ADOPTIONS, CATEGORIES, UNKNOWN_CATEGORY } from "../../src/core/classify.ts";
import { CARD_TAGS } from "../../src/core/card-rules.ts";
import { LINK_STATUSES } from "../../src/core/cards.ts";

export type DatabaseKind = "inbox" | "cards";
export type CreateResult = { ok: true; source: string; warnings: string[] } | { ok: false; detail: string };
export type AddResult = { ok: true; added: string[] } | { ok: false; detail: string };

/** 卡片資料庫連到自己的關聯欄位：要先有 data source ID，所以建立資料庫之後另外加。 */
const SELF_RELATION = "可能同主題";
const API = "https://api.notion.com/v1";

/** 自動建立時的全部欄位（必要＋選用）。收件匣一併建立分類欄位，之後打開自動分類不必再補。 */
export function allFields(kind: DatabaseKind): Fields {
  return kind === "inbox" ? { ...INBOX_FIELDS, ...CLASSIFY_FIELDS, ...INBOX_OPTIONAL_FIELDS } : { ...CARD_FIELDS, ...CARD_OPTIONAL_FIELDS };
}

const categoryNames = (kind: DatabaseKind) => CATEGORIES.map(([name]) => name)
  .filter((name) => kind === "inbox" || name !== UNKNOWN_CATEGORY); // 卡片不會是「待補資料」
const OPTIONS: Record<DatabaseKind, Record<string, () => readonly string[]>> = {
  inbox: { Status: () => INBOX_STATUSES, 分類: () => categoryNames("inbox"), 建議: () => ADOPTIONS.map(([name]) => name) },
  cards: { 分類: () => categoryNames("cards"), 建議: () => ADOPTIONS.map(([name]) => name), 連結狀態: () => LINK_STATUSES,
    標籤: () => [...CARD_TAGS] },
};

/** 這個欄位自動建立時的預設選項；沒有預設選項時是空陣列。 */
export function optionNames(kind: DatabaseKind, name: string): readonly string[] {
  return OPTIONS[kind][name]?.() ?? [];
}

/**
 * Notion data source 的欄位定義（properties）。source 是卡片資料庫自己的 data source ID，給「可能同主題」關聯用。
 * 沒有預設選項的 select／multi-select 建成空的：Worker 寫入新的選項名稱時 Notion 會自動加上。
 */
export function propertySchema(kind: DatabaseKind, names: readonly string[], source: string): Record<string, any> {
  const fields = allFields(kind);
  const schema: Record<string, any> = {};
  for (const name of names) {
    const type = fields[name];
    if (!type) continue;
    if (type === "relation") {
      schema[name] = { relation: { data_source_id: source, type: "single_property", single_property: {} } };
    } else if (type === "select" || type === "multi_select") {
      const options = optionNames(kind, name);
      schema[name] = { [type]: options.length ? { options: options.map((option) => ({ name: option })) } : {} };
    } else {
      schema[name] = { [type]: type === "number" ? { format: "number" } : {} };
    }
  }
  return schema;
}

async function call(fetcher: typeof fetch, token: string, method: string, url: string, body?: unknown):
  Promise<{ status: number; body: Record<string, any> } | null> {
  try {
    const response = await fetcher(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({})) as Record<string, any>;
    return { status: response.status, body: data && typeof data === "object" ? data : {} };
  } catch {
    return null;
  }
}

/** 401 → unauthorized；403 → 整合沒有對應的權限（denied）；404 → not_found；其他 → http_<狀態碼>；連不上 → network。 */
function failure(result: { status: number } | null, denied: string): string {
  if (!result) return "network";
  if (result.status === 401) return "unauthorized";
  if (result.status === 403) return denied;
  if (result.status === 404) return "not_found";
  return `http_${result.status}`;
}

/**
 * 在 parentPage（頁面 ID）底下建立資料庫，回傳新的 data source ID。parentPage 是 null 時建在工作區最上層；
 * Notion 文件說內部整合建立頁面一定要有父頁面，資料庫沒有明說，所以照試，被拒絕時由精靈請使用者改選頁面。卡片資料庫建好後再加「可能同主題」；
 * 這一步失敗時資料庫照樣可用（選用欄位），warnings 列出沒加上的欄位，重跑精靈的補欄位可以補。
 */
export async function createDatabase(token: string, parentPage: string | null, kind: DatabaseKind, title: string,
  fetcher: typeof fetch = fetch): Promise<CreateResult> {
  const names = Object.keys(allFields(kind)).filter((name) => name !== SELF_RELATION);
  const created = await call(fetcher, token, "POST", `${API}/databases`, {
    parent: parentPage ? { type: "page_id", page_id: parentPage } : { type: "workspace", workspace: true },
    title: [{ type: "text", text: { content: title } }],
    initial_data_source: { properties: propertySchema(kind, names, "") },
  });
  if (!created || created.status !== 200) return { ok: false, detail: failure(created, "no_insert") };
  let sources = created.body.data_sources;
  if (!Array.isArray(sources) && typeof created.body.id === "string") {
    // 回應可能只有 id（部分物件），再讀一次資料庫取得 data source。
    const db = await call(fetcher, token, "GET", `${API}/databases/${created.body.id}`);
    sources = db?.status === 200 ? db.body.data_sources : undefined;
  }
  const source = Array.isArray(sources) && typeof sources[0]?.id === "string" ? sources[0].id as string : null;
  if (!source) return { ok: false, detail: "invalid_response" };
  const warnings: string[] = [];
  if (kind === "cards") {
    const relation = await call(fetcher, token, "PATCH", `${API}/data_sources/${source}`,
      { properties: propertySchema(kind, [SELF_RELATION], source) });
    if (!relation || relation.status !== 200) warnings.push(SELF_RELATION);
  }
  return { ok: true, source, warnings };
}

/**
 * 補上缺少的欄位（problems 裡 actual 是 null 的）。型別不同的欄位不送出：PATCH 同名欄位會轉換它的型別，
 * 可能弄丟使用者的資料。沒有缺少的欄位時不呼叫 API。
 */
export async function addMissingFields(token: string, source: string, kind: DatabaseKind, problems: readonly FieldProblem[],
  fetcher: typeof fetch = fetch): Promise<AddResult> {
  const missing = problems.filter((p) => p.actual === null && p.name in allFields(kind)).map((p) => p.name);
  if (!missing.length) return { ok: true, added: [] };
  const result = await call(fetcher, token, "PATCH", `${API}/data_sources/${source}`,
    { properties: propertySchema(kind, missing, source) });
  return result?.status === 200 ? { ok: true, added: missing } : { ok: false, detail: failure(result, "no_update") };
}
