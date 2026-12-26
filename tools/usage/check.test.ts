import assert from "node:assert/strict";
import { test } from "node:test";
import { AI_DATASETS, CORE_DATASETS, OFFICIAL_USAGE_DATASETS, ownObjects, parseOfficialUsage as parse, totalsQuery } from "../../src/core/official-usage.ts";
import { checkUsageToken, redact } from "./check.ts";

const TOKEN = "test-token-value";
const ACCOUNT = "a".repeat(32);
const NAMESPACE = "b".repeat(32);
const NOW = Date.parse("2026-12-24T06:20:00Z");

const totals = {
  durableObjectsPeriodicGroups: [{ sum: { rowsRead: 100, rowsWritten: 20, duration: 1.5 } }],
  durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 7 } }],
  workersInvocationsAdaptive: [{ sum: { requests: 9 } }],
  aiInferenceAdaptiveGroups: [] as unknown[],
};
const parseOfficialUsage = (response: unknown) => parse(response, OFFICIAL_USAGE_DATASETS);
const wrap = (account: unknown) => ({ data: { viewer: { accounts: [account] } }, errors: null });

test("官方用量：沒有資料列是 0，帶錯誤、沒有帳號或缺欄位時丟錯", () => {
  assert.deepEqual(parseOfficialUsage(wrap(totals)), { do_rows_read: 100, do_rows_written: 20, do_duration: 1.5, do_requests: 7,
    worker_requests: 9, ai_neurons: 0 });
  assert.throws(() => parseOfficialUsage({ ...wrap(totals), errors: [{ message: "x" }] }), /query_errors/u);
  assert.throws(() => parseOfficialUsage({ data: { viewer: { accounts: [] } } }), /no_account/u);
  assert.throws(() => parseOfficialUsage(wrap({ ...totals, workersInvocationsAdaptive: [{ sum: {} }] })), /bad_response/u);
  assert.throws(() => parseOfficialUsage(wrap({ ...totals, workersInvocationsAdaptive: undefined })), /bad_response/u);
});

/** denied：這種資料在 HTTP 200 裡回 errors，和 Cloudflare 拒絕存取時一樣。 */
function fakeApi(denied = "") {
  const lines: string[] = [];
  const calls: { url: string; init: RequestInit; variables?: Record<string, string> }[] = [];
  const fetcher = (url: string, init: RequestInit): Promise<Response> => {
    const body = init.body ? JSON.parse(String(init.body)) as { query: string; variables: Record<string, string> } : undefined;
    calls.push({ url, init, variables: body?.variables });
    const send = (json: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(json), { status }));
    if (!body) return url.endsWith("/accounts") ? send({ result: [{ id: ACCOUNT }] }) : send({ errors: [{ code: 10000, message: `no ${TOKEN}` }] }, 403);
    const q = body.query;
    if (denied && q.includes(denied)) return send({ data: null, errors: [{ message: `not authorized for ${ACCOUNT}` }] });
    if (q.includes("__schema")) return send({ data: { __schema: { types: [{ name: "Other" }, { name: "AccountDurableObjectsPeriodicGroupsDimensions" }] } } });
    if (q.includes("__type")) return send({ data: { __type: { fields: [{ name: "namespaceId" }] } } });
    if (q === totalsQuery(CORE_DATASETS) || q === totalsQuery(AI_DATASETS)) return send(wrap(totals));
    if (q.includes("settings")) return send(wrap({ settings: { durableObjectsPeriodicGroups: { enabled: true } } }));
    if (q.includes("orderBy")) return send(wrap({ durableObjectsPeriodicGroups: [{ dimensions: { datetimeMinute: "2026-12-24T06:10:00Z" } }] }));
    return send(wrap(Object.fromEntries(Object.entries(totals).map(([k, rows]) =>
      [k, rows.map((r) => ({ ...(r as object), dimensions: { namespaceId: NAMESPACE, scriptName: "gleaner", modelId: "m" } }))]))));
  };
  const run = () => checkUsageToken({ token: TOKEN, accountId: ACCOUNT, day: "2026-12-23", now: NOW, fetcher, print: (l) => lines.push(l) });
  return { run, lines, calls };
}

test("權杖檢查：全部讀得到時通過；選用項目失敗不影響結論；輸出不含權杖與完整代號", async () => {
  const api = fakeApi();
  assert.equal(await api.run(), true);
  const out = api.lines.join("\n");
  assert.match(out, /10 分鐘前/u);
  assert.match(out, /\[不行\] Durable Object 清單：HTTP 403/u);
  assert.match(out, /結論：權杖可以讀到/u);
  for (const secret of [TOKEN, ACCOUNT, NAMESPACE]) assert.ok(!out.includes(secret));
  assert.deepEqual(api.calls[0].variables, { account: ACCOUNT, start: "2026-12-23T00:00:00Z", end: "2026-12-24T00:00:00Z" });
  for (const { url, init } of api.calls) {
    assert.ok(url.startsWith("https://api.cloudflare.com/client/v4/"));
    assert.equal(init.redirect, "manual");
  }
});

test("權杖檢查：HTTP 200 帶 errors 算失敗，其他項目照樣檢查", async () => {
  const api = fakeApi("aiInferenceAdaptiveGroups");
  assert.equal(await api.run(), false);
  const out = api.lines.join("\n");
  assert.match(out, /\[不行\] aiInferenceAdaptiveGroups：HTTP 200 not authorized for aaaa…/u);
  assert.match(out, /\[可以\] workersInvocationsAdaptive/u);
  assert.match(out, /帳號清單/u);
});

test("權杖檢查：連不上時逐項說明，不中斷", async () => {
  const lines: string[] = [];
  assert.equal(await checkUsageToken({ token: TOKEN, accountId: ACCOUNT, day: "2026-12-23", now: NOW,
    fetcher: () => Promise.reject(new Error(`fetch failed ${TOKEN}`)), print: (l) => lines.push(l) }), false);
  assert.ok(lines.filter((l) => l.startsWith("[不行]")).length >= 9);
  assert.ok(!lines.join("\n").includes(TOKEN));
});

test("權杖檢查：很長的錯誤訊息先遮再截斷，不會印出半個權杖或代號", async () => {
  for (const secret of [TOKEN, ACCOUNT]) {
    const lines: string[] = [];
    await checkUsageToken({ token: TOKEN, accountId: ACCOUNT, day: "2026-12-23", now: NOW, print: (l) => lines.push(l),
      fetcher: async () => Response.json({ errors: [{ message: "x".repeat(290) + secret }] }, { status: 403 }) });
    assert.ok(lines.some((l) => l.startsWith("[不行]")));
    assert.ok(!lines.join("\n").includes(secret.slice(0, 8)));
  }
});

test("每日核對：自己的列缺欄位時丟錯，不默默少算", () => {
  const row = (ns: string, object: string, sum: unknown) => ({ dimensions: { scriptName: "g", namespaceId: ns, objectId: object }, sum });
  assert.throws(() => ownObjects(wrap({ durableObjectsInvocationsAdaptiveGroups: [
    row("b".repeat(32), "inbox", { requests: 30 }), row("c".repeat(32), "vault", {})] }), "inbox"), /bad_response/u);
});

test("redact 遮住權杖與長代號", () => {
  assert.equal(redact(`x ${TOKEN} ${NAMESPACE}`, TOKEN), "x （權杖） bbbb…");
});
