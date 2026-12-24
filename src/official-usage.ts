// 每 15 分鐘讀 Cloudflare 官方用量（#332），由 Worker 的排程執行。沒設定 GLEANER_USAGE_TOKEN、GLEANER_USAGE_ACCOUNT_ID 時不做事。
// - 熔斷：查當天（UTC）整個帳號的累計交給 InboxDO，和 Gleaner 自己算的比，任一邊到 95% 就暫停；通知也由 InboxDO 送，才不會重複。
// - InboxDO 沒回應（例如資料庫額度用完）時，由這裡直接送 Telegram；送過什麼記在 KV，每個門檻一天一次。
// - 每日核對：InboxDO 說前一天還沒核對時，查 Gleaner 自己那部分交給它比對。
import { ownerId } from "./config.ts";
import { AI_DATASETS, CORE_DATASETS, OBJECTS_QUERY, type OfficialUsage, type OfficialUsageDataset, deniedStatus, ownObjects, ownQuery,
  parseOfficialUsage, totalsQuery } from "./core/official-usage.ts";
import { timeZoneFromEnv } from "./core/time.ts";
import { breakNotice, periodId, usageRows, warnNotice } from "./core/usage.ts";
import { ApiError, withDeadline } from "./http.ts";
import { log } from "./log.ts";
import { released } from "./rpc.ts";
import { Telegram } from "./telegram.ts";

const API = "https://api.cloudflare.com/client/v4/graphql";
/** 官方文件：排程每次最多跑 15 分鐘（查證文件 B1）；Workers AI 的查詢實測 12 秒，也看過超過 20 秒。 */
const TIMEOUT_MS = 60_000;
const NOTICE_TTL_SECONDS = 2 * 86_400;

type UsageEnv = Env & { GLEANER_USAGE_TOKEN?: string; GLEANER_USAGE_ACCOUNT_ID?: string; OAUTH_KV?: KVNamespace };
interface Deps { fetcher?: typeof fetch; now?: () => number; telegram?: Pick<Telegram, "notify"> }

/** 查詢失敗；denied 是 401／403 時代表權杖的問題。 */
class QueryError extends Error {
  readonly denied: number;
  constructor(denied: number, message: string) {
    super(message);
    this.denied = denied;
  }
}

export async function runOfficialUsage(env: UsageEnv, deps: Deps = {}): Promise<void> {
  const token = env.GLEANER_USAGE_TOKEN?.trim();
  const account = env.GLEANER_USAGE_ACCOUNT_ID?.trim();
  if (!token || !account || !env.INBOX) return;
  const { fetcher = (...args: Parameters<typeof fetch>) => fetch(...args), now = () => Math.floor(Date.now() / 1000) } = deps;
  const inboxId = env.INBOX.idFromName("inbox");
  const inbox = env.INBOX.get(inboxId);

  /** 錯誤只帶代碼，不帶回應內容（可能有帳號代號）。 */
  const query = async <T>(text: string, start: number, end: number, parse: (json: unknown) => T): Promise<T> => {
    const variables = { account, start: iso(start), end: iso(end) };
    const { status, json } = await withDeadline(TIMEOUT_MS, async (signal) => {
      const response = await fetcher(API, { method: "POST", redirect: "manual", signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query: text, variables }) });
      return { status: response.status, json: await response.json().catch(() => null) as unknown };
    });
    const denied = deniedStatus(status, json);
    if (denied || status !== 200) throw new QueryError(denied, `http_${status}`);
    return parse(json);
  };
  const totals = (datasets: readonly OfficialUsageDataset[], start: number, end: number) =>
    query(totalsQuery(datasets), start, end, (json) => parseOfficialUsage(json, datasets));

  // 日期在查詢前決定：查到一半換日時，結果仍算前一天的。
  const at = now();
  const day = periodId("day", at);
  const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;

  const readCore = async (): Promise<string | null> => {
    let core: Partial<OfficialUsage>;
    try {
      core = await totals(CORE_DATASETS, midnight, at);
    } catch (error) {
      logFailure("official_usage_failed", error);
      if (error instanceof QueryError && error.denied) await inbox.officialUsageDenied(error.denied);
      return null;
    }
    try {
      return released(await inbox.recordOfficialUsage(day, core)).checkDay;
    } catch (error) {
      logFailure("official_usage_inbox_failed", error);
      await noticeDirectly(env, core, at, deps.telegram);
      return null;
    }
  };
  const readAi = async (): Promise<void> => {
    const ai = await totals(AI_DATASETS, midnight, at);
    await inbox.recordOfficialUsage(day, ai);
  };
  const [checkDay] = await Promise.all([readCore(), readAi().catch((error: unknown) => logFailure("official_usage_ai_failed", error))]);
  if (!checkDay) return;

  try {
    const start = Date.parse(`${checkDay}T00:00:00Z`) / 1000;
    const own = await query(OBJECTS_QUERY, start, start + 86_400, (json) => ownObjects(json, inboxId.toString()));
    if (!own) {
      log("WARN", "official_usage_own_missing");
      return;
    }
    const datasets = ["durableObjectsPeriodicGroups", "workersInvocationsAdaptive"] as const;
    const mine = await query(ownQuery(own), start, start + 86_400, (json) => parseOfficialUsage(json, datasets));
    // Workers AI 的資料沒有分 Worker，只能用整個帳號的。
    const ai = await totals(AI_DATASETS, start, start + 86_400);
    await inbox.checkOfficialUsage(checkDay, { ...mine, ...ai, do_requests: own.requests } as OfficialUsage);
  } catch (error) {
    logFailure("official_usage_check_failed", error);
  }
}

const iso = (seconds: number): string => `${new Date(seconds * 1000).toISOString().slice(0, 19)}Z`;

function logFailure(code: string, error: unknown): void {
  log("WARN", code, { state: error instanceof QueryError ? error.message : String((error as { name?: unknown } | null)?.name ?? "error").slice(0, 60) });
}

/** 不經過 Durable Object 的通知。先查 KV 有沒有送過；被 Telegram 明確拒絕時不記，下次再送，結果不明時不補發。 */
async function noticeDirectly(env: UsageEnv, totals: Partial<OfficialUsage>, now: number, telegram?: Pick<Telegram, "notify">): Promise<void> {
  const owner = ownerId(env);
  const bot = telegram ?? (env.TELEGRAM_BOT_TOKEN ? new Telegram(env.TELEGRAM_BOT_TOKEN) : null);
  if (!bot || owner === null) return;
  if (!env.OAUTH_KV) {
    log("WARN", "official_usage_notice_no_kv");
    return;
  }
  const at = { now, timeZone: timeZoneFromEnv(env) };
  for (const row of usageRows({}, totals)) {
    if (row.level === "ok") continue;
    const key = `usage_notice:${periodId("day", now)}:${row.key}:${row.level}`;
    if (await env.OAUTH_KV.get(key)) continue;
    try {
      await bot.notify(owner, row.level === "break" ? breakNotice(row, at) : warnNotice(row, at));
    } catch (error) {
      logFailure("official_usage_notice_failed", error);
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) continue;
    }
    await env.OAUTH_KV.put(key, "1", { expirationTtl: NOTICE_TTL_SECONDS });
  }
}
