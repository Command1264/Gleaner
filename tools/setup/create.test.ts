// tools/setup/create.ts 的測試：設定精靈自動建立 Notion 資料庫與補欄位（#53）。fetch 是假的，記下每個請求。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { addMissingFields, createDatabase, propertySchema } from "./create.ts";
import { CARD_FIELDS, CLASSIFY_FIELDS, INBOX_FIELDS, INBOX_STATUSES } from "../../src/core/notion-schema.ts";
import { ADOPTIONS, CATEGORIES, UNKNOWN_CATEGORY } from "../../src/core/classify.ts";
import { CARD_TAGS } from "../../src/core/card-rules.ts";
import { LINK_STATUSES } from "../../src/core/cards.ts";

const PAGE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DB = "11111111-2222-3333-4444-555555555555";
const SOURCE = "66666666-7777-8888-9999-000000000000";
type Call = { method: string; url: string; body: Record<string, any> | null; headers: Record<string, string> };

function fakeFetch(responses: Array<[number, unknown] | "network">) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null,
      headers: (init?.headers ?? {}) as Record<string, string> });
    const next = responses.shift();
    if (!next || next === "network") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(next[1]), { status: next[0] });
  }) as typeof fetch;
  return { fetcher, calls };
}
const names = (options: Array<{ name: string }>) => options.map((o) => o.name);

test("欄位定義：收件匣有必要、分類與選用欄位；選項來自程式的常數", () => {
  const schema = propertySchema("inbox", Object.keys({ ...INBOX_FIELDS, ...CLASSIFY_FIELDS }), SOURCE);
  assert.deepEqual(schema.Name, { title: {} });
  assert.deepEqual(schema.URL, { url: {} });
  assert.deepEqual(schema.信心, { number: { format: "number" } });
  assert.deepEqual(names(schema.Status.select.options), [...INBOX_STATUSES]);
  assert.deepEqual(names(schema.分類.select.options), CATEGORIES.map(([n]) => n));
  assert.deepEqual(names(schema.建議.select.options), ADOPTIONS.map(([n]) => n));
  // 收件匣的標籤由分類自由產生，不預先建立選項。
  assert.deepEqual(schema.標籤, { multi_select: {} });
});

test("欄位定義：卡片的分類不含「待補資料」；標籤用卡片標籤清單；可能同主題連到自己", () => {
  const schema = propertySchema("cards", [...Object.keys(CARD_FIELDS), "可能同主題", "分類信心"], SOURCE);
  assert.ok(!names(schema.分類.select.options).includes(UNKNOWN_CATEGORY));
  assert.deepEqual(names(schema.連結狀態.select.options), LINK_STATUSES);
  assert.deepEqual(names(schema.標籤.multi_select.options), [...CARD_TAGS]);
  assert.deepEqual(schema.可能同主題, { relation: { data_source_id: SOURCE, type: "single_property", single_property: {} } });
});

test("建立收件匣：POST /v1/databases 帶父頁面、標題與全部欄位，回傳新的 data source ID", async () => {
  const { fetcher, calls } = fakeFetch([[200, { object: "database", id: DB, data_sources: [{ id: SOURCE, name: "x" }] }]]);
  const result = await createDatabase("ntn_x", PAGE, "inbox", "Gleaner 收件匣", fetcher);
  assert.deepEqual(result, { ok: true, source: SOURCE, warnings: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://api.notion.com/v1/databases");
  assert.equal(calls[0].headers.Authorization, "Bearer ntn_x");
  assert.ok(calls[0].headers["Notion-Version"]);
  assert.deepEqual(calls[0].body!.parent, { type: "page_id", page_id: PAGE });
  assert.equal(calls[0].body!.title[0].text.content, "Gleaner 收件匣");
  const props = calls[0].body!.initial_data_source.properties;
  for (const name of [...Object.keys(INBOX_FIELDS), ...Object.keys(CLASSIFY_FIELDS), "人工補充（工具／Skill）"]) {
    assert.ok(name in props, `缺少 ${name}`);
  }
});

test("建立卡片資料庫：建好後再加連到自己的「可能同主題」；回應沒有 data_sources 時讀資料庫取得", async () => {
  const { fetcher, calls } = fakeFetch([[200, { object: "database", id: DB }], [200, { id: DB, data_sources: [{ id: SOURCE }] }],
    [200, {}]]);
  const result = await createDatabase("ntn_x", PAGE, "cards", "Gleaner 卡片", fetcher);
  assert.deepEqual(result, { ok: true, source: SOURCE, warnings: [] });
  assert.ok(!("可能同主題" in calls[0].body!.initial_data_source.properties));
  assert.equal(calls[1].url, `https://api.notion.com/v1/databases/${DB}`);
  assert.equal(calls[2].method, "PATCH");
  assert.equal(calls[2].url, `https://api.notion.com/v1/data_sources/${SOURCE}`);
  assert.deepEqual(Object.keys(calls[2].body!.properties), ["可能同主題"]);
  assert.equal(calls[2].body!.properties.可能同主題.relation.data_source_id, SOURCE);
});

test("卡片資料庫建好但加關聯失敗：照樣回傳成功，附上警告（選用欄位，重跑可以補）", async () => {
  const { fetcher } = fakeFetch([[200, { id: DB, data_sources: [{ id: SOURCE }] }], [500, {}]]);
  assert.deepEqual(await createDatabase("ntn_x", PAGE, "cards", "Gleaner 卡片", fetcher),
    { ok: true, source: SOURCE, warnings: ["可能同主題"] });
});

test("建立失敗：401、403、404、其他狀態碼與連不上分別說明", async () => {
  for (const [response, detail] of [[[401, {}], "unauthorized"], [[403, {}], "no_insert"], [[404, {}], "not_found"],
    [[429, {}], "http_429"], ["network", "network"]] as const) {
    const { fetcher } = fakeFetch([response as [number, unknown] | "network"]);
    assert.deepEqual(await createDatabase("ntn_x", PAGE, "inbox", "t", fetcher), { ok: false, detail });
  }
});

test("補欄位：只 PATCH 缺少的欄位，型別不同的欄位絕不送出（避免轉換既有欄位）", async () => {
  const { fetcher, calls } = fakeFetch([[200, {}]]);
  const problems = [{ name: "Status", expected: "select", actual: null }, { name: "URL", expected: "url", actual: "rich_text" },
    { name: "分類時間", expected: "date", actual: null }] as const;
  assert.deepEqual(await addMissingFields("ntn_x", SOURCE, "inbox", [...problems], fetcher), { ok: true, added: ["Status", "分類時間"] });
  assert.equal(calls[0].method, "PATCH");
  assert.deepEqual(Object.keys(calls[0].body!.properties), ["Status", "分類時間"]);
  assert.deepEqual(names(calls[0].body!.properties.Status.select.options), [...INBOX_STATUSES]);
});

test("補欄位：沒有缺少的欄位時不呼叫 API；失敗時回報原因", async () => {
  const none = fakeFetch([]);
  assert.deepEqual(await addMissingFields("ntn_x", SOURCE, "inbox", [{ name: "URL", expected: "url", actual: "rich_text" }],
    none.fetcher), { ok: true, added: [] });
  assert.equal(none.calls.length, 0);
  const failed = fakeFetch([[403, {}]]);
  assert.deepEqual(await addMissingFields("ntn_x", SOURCE, "inbox", [{ name: "Status", expected: "select", actual: null }],
    failed.fetcher), { ok: false, detail: "no_update" });
});

test("建在工作區最上層：parent 用 workspace；Notion 拒絕時回報原因（內部整合可能不允許）", async () => {
  const ok = fakeFetch([[200, { id: DB, data_sources: [{ id: SOURCE }] }]]);
  assert.deepEqual(await createDatabase("ntn_x", null, "inbox", "t", ok.fetcher), { ok: true, source: SOURCE, warnings: [] });
  assert.deepEqual(ok.calls[0].body!.parent, { type: "workspace", workspace: true });
  const refused = fakeFetch([[400, { code: "validation_error" }]]);
  assert.deepEqual(await createDatabase("ntn_x", null, "inbox", "t", refused.fetcher), { ok: false, detail: "http_400" });
});
