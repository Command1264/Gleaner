// tools/setup/checks.ts 的測試：設定精靈（#51）的唯讀驗證，用假的 fetch，不連網。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAnthropic, checkExa, checkNotionSource, checkTelegram, checkYouTube, notionId } from "./checks.ts";
import { INBOX_FIELDS } from "../../src/core/notion-schema.ts";

type Call = { url: string; init?: RequestInit };
function fakeFetch(routes: Record<string, [number, unknown]>, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!hit) throw new TypeError("fetch failed");
    const [status, body] = hit[1];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
const ID = "1959780c6cb3475cc8cf706038132eb6a".slice(0, 32);
const DASHED = `${ID.slice(0, 8)}-${ID.slice(8, 12)}-${ID.slice(12, 16)}-${ID.slice(16, 20)}-${ID.slice(20)}`;
const inboxProps = Object.fromEntries(Object.entries(INBOX_FIELDS).map(([k, type]) => [k, { type }]));

test("Notion ID：接受 ID、帶連字號的 ID 或整段網址", () => {
  assert.equal(notionId(DASHED), DASHED);
  assert.equal(notionId(ID), DASHED);
  assert.equal(notionId(`https://www.notion.so/me/Inbox-${ID}?v=abc`), DASHED);
  assert.equal(notionId("不是 ID"), null);
});

test("Telegram：getMe 成功回 Bot 名稱；token 錯誤回原因（不含 token）", async () => {
  const calls: Call[] = [];
  const ok = await checkTelegram("123:abc", fakeFetch({ "https://api.telegram.org/bot123:abc/getMe": [200, { ok: true, result: { username: "MyBot" } }] }, calls));
  assert.deepEqual(ok, { ok: true, detail: "@MyBot" });
  assert.equal(calls[0].init?.method ?? "GET", "GET");
  const bad = await checkTelegram("123:bad", fakeFetch({ "https://api.telegram.org/": [401, { ok: false, description: "Unauthorized" }] }));
  assert.equal(bad.ok, false);
  assert.ok(!bad.detail.includes("123:bad"));
  const down = await checkTelegram("1:x", fakeFetch({}));
  assert.deepEqual(down, { ok: false, detail: "network" });
});

test("Notion：讀 data source 比對欄位；用唯讀的 GET", async () => {
  const calls: Call[] = [];
  const props = { ...inboxProps, URL: { type: "rich_text" } };
  const r = await checkNotionSource("secret_x", DASHED, INBOX_FIELDS,
    fakeFetch({ [`https://api.notion.com/v1/data_sources/${DASHED}`]: [200, { object: "data_source", properties: props }] }, calls));
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.problems, [{ name: "URL", expected: "url", actual: "rich_text" }]);
  assert.equal(calls[0].init?.method, "GET");
  assert.equal((calls[0].init?.headers as Record<string, string>)["Notion-Version"], "2026-03-11");
});

test("Notion：貼的是資料庫 ID 時，查出它底下唯一的 data source 改用它", async () => {
  const other = "22222222-3333-4444-5555-666666666666";
  const r = await checkNotionSource("secret_x", DASHED, INBOX_FIELDS, fakeFetch({
    [`https://api.notion.com/v1/data_sources/${DASHED}`]: [404, { object: "error", code: "object_not_found" }],
    [`https://api.notion.com/v1/databases/${DASHED}`]: [200, { object: "database", data_sources: [{ id: other }] }],
    [`https://api.notion.com/v1/data_sources/${other}`]: [200, { object: "data_source", properties: inboxProps }],
  }));
  assert.deepEqual(r, { ok: true, source: other, problems: [] });
});

test("Notion：沒有權限或找不到、token 錯誤分開說明", async () => {
  const notFound = await checkNotionSource("secret_x", DASHED, INBOX_FIELDS, fakeFetch({ "https://api.notion.com/": [404, { code: "object_not_found" }] }));
  assert.deepEqual(notFound, { ok: false, detail: "not_found" });
  const unauthorized = await checkNotionSource("bad", DASHED, INBOX_FIELDS, fakeFetch({ "https://api.notion.com/": [401, { code: "unauthorized" }] }));
  assert.deepEqual(unauthorized, { ok: false, detail: "unauthorized" });
  // 403 是 integration 沒有讀取能力（#224）：不是 token 錯，不要叫使用者重貼 token。
  const forbidden = await checkNotionSource("secret_x", DASHED, INBOX_FIELDS, fakeFetch({ "https://api.notion.com/": [403, { code: "restricted_resource" }] }));
  assert.deepEqual(forbidden, { ok: false, detail: "forbidden" });
});

test("Anthropic：列模型（不花費）確認 key 有效", async () => {
  const calls: Call[] = [];
  assert.deepEqual(await checkAnthropic("sk-x", fakeFetch({ "https://api.anthropic.com/v1/models": [200, { data: [] }] }, calls)),
    { ok: true, detail: "" });
  assert.equal((calls[0].init?.headers as Record<string, string>)["x-api-key"], "sk-x");
  assert.deepEqual(await checkAnthropic("bad", fakeFetch({ "https://api.anthropic.com/": [401, {}] })), { ok: false, detail: "unauthorized" });
});

test("YouTube：讀一部公開影片（videos.list，1 單位額度，不花錢）；key 錯誤、沒有開 API 分開說明，不含 key", async () => {
  const calls: Call[] = [];
  assert.deepEqual(await checkYouTube("yt-key", fakeFetch({ "https://www.googleapis.com/youtube/v3/videos": [200, { items: [] }] }, calls)),
    { ok: true, detail: "" });
  assert.ok(calls[0].url.includes("key=yt-key"));
  assert.equal(calls[0].init?.method, "GET");
  assert.deepEqual(await checkYouTube("bad", fakeFetch({ "https://www.googleapis.com/": [400, {}] })), { ok: false, detail: "invalid" });
  assert.deepEqual(await checkYouTube("bad", fakeFetch({ "https://www.googleapis.com/": [403, {}] })), { ok: false, detail: "forbidden" });
  assert.deepEqual(await checkYouTube("x", fakeFetch({})), { ok: false, detail: "network" });
});

test("Exa：讀一頁內容確認 key 有效（約 US$0.001，精靈先問過才呼叫）；401 是 key 無效", async () => {
  const calls: Call[] = [];
  assert.deepEqual(await checkExa("exa-key", fakeFetch({ "https://api.exa.ai/contents": [200, { results: [] }] }, calls)),
    { ok: true, detail: "" });
  assert.equal(calls[0].init?.method, "POST");
  assert.equal((calls[0].init?.headers as Record<string, string>)["x-api-key"], "exa-key");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)).urls.length, 1);
  assert.deepEqual(await checkExa("bad", fakeFetch({ "https://api.exa.ai/": [401, {}] })), { ok: false, detail: "unauthorized" });
  assert.deepEqual(await checkExa("x", fakeFetch({})), { ok: false, detail: "network" });
});
