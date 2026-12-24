// 確認 Cloudflare 用量權杖讀不讀得到官方用量（#332）。只讀，不改任何設定；由 scripts/check-usage-token.ts 執行。
// 輸出要能直接貼給別人看：不含權杖，帳號與 Durable Object 代號只留前 4 個字元。
import { accountOf, accountQuery, AI_DATASETS, CORE_DATASETS, datasetQuery, OFFICIAL_USAGE_DATASETS, parseOfficialUsage, totalsQuery,
  type OfficialUsageDataset } from "../../src/core/official-usage.ts";

const API = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 60_000; // 和 src/official-usage.ts 相同：Workers AI 的查詢實測會超過 20 秒

/** 不用 CLOUDFLARE_API_TOKEN／CLOUDFLARE_ACCOUNT_ID：Wrangler 會讀那兩個名稱，唯讀權杖會蓋掉部署用的登入。 */
export const TOKEN_NAME = "GLEANER_USAGE_TOKEN";
export const ACCOUNT_NAME = "GLEANER_USAGE_ACCOUNT_ID";

export type CheckInput = { token: string; accountId: string; day: string; now: number;
  fetcher: (url: string, init: RequestInit) => Promise<Response>; print: (line: string) => void };
type Reply = { status: number; ms: number; bytes: number; json: unknown };

const DIMENSIONS: Record<OfficialUsageDataset, string> = {
  durableObjectsPeriodicGroups: "namespaceId", durableObjectsInvocationsAdaptiveGroups: "namespaceId",
  workersInvocationsAdaptive: "scriptName", aiInferenceAdaptiveGroups: "modelId",
};

/** 去掉權杖，32 個以上的十六進位代號只留前 4 個字元。 */
export function redact(text: string, token: string): string {
  return (token ? text.replaceAll(token, "（權杖）") : text).replace(/[0-9a-f]{32,}/giu, (id) => `${id.slice(0, 4)}…`);
}

function errorsOf(json: unknown): string {
  const errors = (json as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || !errors.length) return "";
  return errors.slice(0, 3).map((e: { message?: unknown; code?: unknown }) =>
    [e?.code, e?.message].filter((v) => v !== undefined).join(" ")).join("；");
}

/** 回傳四種資料與合併查詢是否都讀得到。其他項目讀不到只影響之後的做法，不算失敗。 */
export async function checkUsageToken(input: CheckInput): Promise<boolean> {
  const { token, accountId, now } = input;
  const print = (line: string): void => input.print(redact(line, token));
  const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 19) + "Z";

  async function call(path: string, body?: unknown): Promise<Reply> {
    const started = performance.now();
    const response = await input.fetcher(`${API}${path}`, {
      method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* 不是 JSON 時由狀態碼說明 */ }
    return { status: response.status, ms: Math.round(performance.now() - started), bytes: text.length, json };
  }
  const graphql = (query: string, variables: Record<string, string> = {}): Promise<Reply> => call("/graphql", { query, variables });

  /** 每一項分開處理：一項失敗時照樣檢查其他項，一次就能看到全部結果。 */
  async function step(name: string, run: () => Promise<string>): Promise<boolean> {
    try { print(`[可以] ${name}：${await run()}`); return true; } catch (error) {
      print(`[不行] ${name}：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  function ok(reply: Reply): Reply {
    const problem = redact(errorsOf(reply.json), token).slice(0, 300); // 先遮再截斷，才不會留下半個權杖
    if (reply.status !== 200 || problem || reply.json === null) throw new Error(`HTTP ${reply.status} ${problem || "回應不是預期的格式"}`);
    return reply;
  }

  const dayStart = Date.parse(`${input.day}T00:00:00Z`);
  const day = { account: accountId, start: iso(dayStart), end: iso(dayStart + 86_400_000) };
  const today = { account: accountId, start: `${iso(now).slice(0, 10)}T00:00:00Z`, end: iso(now) };
  let usable = true;

  print(`一、${input.day}（UTC）整天，四種資料分開查`);
  for (const dataset of OFFICIAL_USAGE_DATASETS) {
    const dimension = DIMENSIONS[dataset];
    usable = await step(dataset, async () => {
      const rows = accountOf(ok(await graphql(accountQuery(datasetQuery(dataset, dimension)), day)).json)[dataset] as
        { dimensions: Record<string, string>; sum: Record<string, number> }[];
      return rows.map((r) => `${r.dimensions[dimension] || "（空白）"} ${JSON.stringify(r.sum)}`).join("、") || "沒有資料";
    }) && usable;
  }

  print("二、今天到現在整個帳號（熔斷用的兩個查詢）");
  for (const [name, datasets] of [["資料庫與請求", CORE_DATASETS], ["Workers AI", AI_DATASETS]] as const) {
    usable = await step(name, async () => {
      const reply = ok(await graphql(totalsQuery(datasets), today));
      return `${JSON.stringify(parseOfficialUsage(reply.json, datasets))}，${reply.ms} ms，${reply.bytes} 字元`;
    }) && usable;
  }

  print("三、資料多新");
  await step("最新一分鐘", async () => {
    const query = accountQuery("durableObjectsPeriodicGroups(limit:1,orderBy:[datetimeMinute_DESC],"
      + "filter:{datetimeMinute_geq:$start,datetimeMinute_lt:$end}){dimensions{datetimeMinute}}");
    const account = accountOf(ok(await graphql(query, { ...today, start: iso(now - 6 * 3_600_000) })).json);
    const newest = (account.durableObjectsPeriodicGroups as { dimensions: { datetimeMinute: string } }[])[0]?.dimensions.datetimeMinute;
    if (!newest) return "最近 6 小時沒有資料";
    return `${newest}，${Math.round((now - Date.parse(newest)) / 60_000)} 分鐘前（包含這段時間沒有活動的可能）`;
  });

  print("四、這個方案的查詢限制");
  for (const dataset of OFFICIAL_USAGE_DATASETS) {
    await step(dataset, async () => {
      const query = `query($account:String!){viewer{accounts(filter:{accountTag:$account}){settings{${dataset}`
        + "{enabled maxDuration notOlderThan maxPageSize}}}}}";
      const settings = accountOf(ok(await graphql(query, { account: accountId })).json).settings as Record<string, unknown>;
      return JSON.stringify(settings[dataset]);
    });
  }

  print("五、能不能自己找出代號（不行也沒關係，只影響之後要不要手動設定）");
  await step("Durable Object 資料的分組欄位", async () => {
    const schema = ok(await graphql("{__schema{types{name}}}")).json as { data: { __schema: { types: { name: string }[] } } };
    const names = schema.data.__schema.types.map((t) => t.name)
      .filter((name) => /durableObjects(?:Periodic|InvocationsAdaptive)GroupsDimensions$/iu.test(name));
    const found: string[] = [];
    for (const name of names) {
      const type = ok(await graphql(`{__type(name:${JSON.stringify(name)}){fields{name}}}`)).json as
        { data: { __type: { fields: { name: string }[] } } };
      found.push(`${name}: ${type.data.__type.fields.map((f) => f.name).join(" ")}`);
    }
    return found.join("、") || "找不到這兩種資料的型別";
  });
  await step("Durable Object 清單", async () => {
    const reply = ok(await call(`/accounts/${accountId}/workers/durable_objects/namespaces`));
    const list = (reply.json as { result?: { id: string; script?: string; class?: string }[] }).result ?? [];
    return list.map((n) => `${n.id} ${n.script ?? ""} ${n.class ?? ""}`).join("、") || "空的";
  });
  await step("帳號清單", async () => {
    const list = (ok(await call("/accounts")).json as { result?: { id: string }[] }).result ?? [];
    return `${list.length} 個，${list.some((a) => a.id === accountId) ? "包含" : "不包含"}這個帳號`;
  });

  print(usable ? "結論：權杖可以讀到需要的四種用量。" : "結論：有需要的用量讀不到，請把上面的結果貼給 Agent。");
  return usable;
}
