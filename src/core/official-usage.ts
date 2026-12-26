// Cloudflare 官方用量（#332）：GraphQL Analytics 的查詢文字、回應解析與每日核對，純函式。
// Worker 的排程（src/official-usage.ts）與 scripts/check-usage-token.ts 用同一份查詢。
// 欄位與單位的實測紀錄在 docs/research/platform-capabilities.md 的 B2。
import { type TimeContext, formatLocal } from "./time.ts";
import { type OfficialView, USAGE_METRICS, periodId, usageRows } from "./usage.ts";

/** 和 USAGE_METRICS 的 key 相同，才能直接和 Gleaner 自己的數字比。 */
export type OfficialUsage = {
  do_rows_read: number; do_rows_written: number; do_duration: number;
  do_requests: number; worker_requests: number; ai_neurons: number;
};
/** 某一天（UTC）查到的官方累計；兩個查詢分開做，所以可能只有一部分項目。 */
export interface OfficialSnapshot {
  day: string;
  totals: Partial<OfficialUsage>;
  /** 每個項目最後一次讀到的時間（epoch 秒），給管理畫面用；交給 VaultDO 時不帶。 */
  at?: Partial<Record<keyof OfficialUsage, number>>;
}

/** 每種資料的欄位對到哪個計量項目。 */
const FIELDS = {
  durableObjectsPeriodicGroups: { rowsRead: "do_rows_read", rowsWritten: "do_rows_written", duration: "do_duration" },
  durableObjectsInvocationsAdaptiveGroups: { requests: "do_requests" },
  workersInvocationsAdaptive: { requests: "worker_requests" },
  aiInferenceAdaptiveGroups: { totalNeurons: "ai_neurons" },
} as const satisfies Record<string, Record<string, keyof OfficialUsage>>;
export type OfficialUsageDataset = keyof typeof FIELDS;
export const OFFICIAL_USAGE_DATASETS = Object.keys(FIELDS) as OfficialUsageDataset[];
/** 資料庫與請求類一次查完；Workers AI 實測要十幾秒、會逾時，分開查才不會拖住前面的熔斷判斷。 */
export const CORE_DATASETS = OFFICIAL_USAGE_DATASETS.filter((d) => d !== "aiInferenceAdaptiveGroups");
export const AI_DATASETS: readonly OfficialUsageDataset[] = ["aiInferenceAdaptiveGroups"];

/** 時段一律含開始、不含結束。durableObjectsPeriodicGroups 沒有 datetime，用 datetimeMinute。filter 是額外的篩選條件。 */
export function datasetQuery(dataset: OfficialUsageDataset, dimensions = "", filter = ""): string {
  const field = dataset === "durableObjectsPeriodicGroups" ? "datetimeMinute" : "datetime";
  return `${dataset}(limit:${dimensions ? 1000 : 1},filter:{${field}_geq:$start,${field}_lt:$end${filter ? `,${filter}` : ""}}){`
    + `${dimensions ? `dimensions{${dimensions}} ` : ""}sum{${Object.keys(FIELDS[dataset]).join(" ")}}}`;
}

export const accountQuery = (body: string): string =>
  `query($account:String!,$start:Time!,$end:Time!){viewer{accounts(filter:{accountTag:$account}){${body}}}}`;

/** 整個帳號在時段內的用量。 */
export const totalsQuery = (datasets: readonly OfficialUsageDataset[]): string =>
  accountQuery(datasets.map((d) => datasetQuery(d)).join(" "));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 回應裡的那個帳號。HTTP 200 也可能帶 errors；帳號清單是空的代表權杖讀不到這個帳號。 */
export function accountOf(response: unknown): Record<string, unknown> {
  if (!isRecord(response)) throw new Error("official_usage_bad_response");
  if (Array.isArray(response.errors) && response.errors.length) throw new Error("official_usage_query_errors");
  const viewer = isRecord(response.data) ? response.data.viewer : undefined;
  const accounts = isRecord(viewer) ? viewer.accounts : undefined;
  if (!Array.isArray(accounts)) throw new Error("official_usage_bad_response");
  if (!isRecord(accounts[0])) throw new Error("official_usage_no_account");
  return accounts[0];
}

/** 這次失敗是不是權杖的問題：回 401／403；其他（逾時、限流、伺服器錯誤）回 0。 */
export function deniedStatus(status: number, response: unknown): number {
  if (status === 401 || status === 403) return status;
  if (!isRecord(response)) return 0;
  if (Array.isArray(response.errors) && response.errors.length) {
    return response.errors.some((e) => isRecord(e) && /not authorized|unauthorized|authentication|invalid.*token|permission/iu.test(String(e.message))) ? 403 : 0;
  }
  const viewer = isRecord(response.data) ? response.data.viewer : undefined;
  return isRecord(viewer) && Array.isArray(viewer.accounts) && !viewer.accounts.length ? 403 : 0;
}

/** 沒有資料列是 0；欄位不見或不是數字時丟錯，不當成 0（當成 0 會讓熔斷以為沒有用量）。 */
export function parseOfficialUsage(response: unknown, datasets: readonly OfficialUsageDataset[]): Partial<OfficialUsage> {
  const account = accountOf(response);
  const totals: Partial<OfficialUsage> = {};
  for (const dataset of datasets) {
    const rows = account[dataset];
    if (!Array.isArray(rows)) throw new Error("official_usage_bad_response");
    for (const [field, metric] of Object.entries(FIELDS[dataset]) as Array<[string, keyof OfficialUsage]>) {
      totals[metric] = rows.reduce((sum: number, row: unknown) => {
        const value = isRecord(row) && isRecord(row.sum) ? row.sum[field] : undefined;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("official_usage_bad_response");
        return sum + value;
      }, 0);
    }
  }
  return totals;
}

/** 每日核對的第一步：每個 Durable Object 的請求數，從 InboxDO 那一列認出這個 Worker 的名稱。 */
export const OBJECTS_QUERY = accountQuery(datasetQuery("durableObjectsInvocationsAdaptiveGroups", "scriptName namespaceId objectId"));

/** 這個 Worker 的名稱、它的 Durable Object 類別代號與請求數；找不到（或名稱格式不對，不能放進查詢）時為 null。 */
export function ownObjects(response: unknown, inboxId: string): { script: string; namespaces: string[]; requests: number } | null {
  const rows = accountOf(response).durableObjectsInvocationsAdaptiveGroups;
  if (!Array.isArray(rows)) throw new Error("official_usage_bad_response");
  const list = rows.map((r: unknown) => {
    const dimensions = isRecord(r) && isRecord(r.dimensions) ? r.dimensions : {};
    const requests = isRecord(r) && isRecord(r.sum) ? Number(r.sum.requests) : NaN;
    return { script: String(dimensions.scriptName), namespace: String(dimensions.namespaceId), object: String(dimensions.objectId), requests };
  });
  const script = list.find((r) => r.object === inboxId)?.script;
  if (!script || !/^[\w-]+$/u.test(script)) return null;
  const own = list.filter((r) => r.script === script);
  // 少算一個類別會變成錯誤的「差太多」通知，所以缺欄位時整次不核對。
  if (own.some((r) => !/^[0-9a-f]{32}$/u.test(r.namespace) || !Number.isFinite(r.requests))) throw new Error("official_usage_bad_response");
  return { script, namespaces: [...new Set(own.map((r) => r.namespace))], requests: own.reduce((n, r) => n + r.requests, 0) };
}

/** 每日核對的第二步：只算這個 Worker 的資料庫用量與請求。名稱與代號由 ownObjects 檢查過格式。 */
export const ownQuery = ({ script, namespaces }: { script: string; namespaces: string[] }): string => accountQuery(
  `${datasetQuery("durableObjectsPeriodicGroups", "", `namespaceId_in:${JSON.stringify(namespaces)}`)} `
  + datasetQuery("workersInvocationsAdaptive", "", `scriptName:${JSON.stringify(script)}`));

/** 核對的誤差標準（占官方數字的比例，#332）；沒列的項目 5%。差距小於每日額度 0.1% 不算。 */
const TOLERANCE: Partial<Record<keyof OfficialUsage, number>> = { do_rows_read: 0.001, do_rows_written: 0.001, do_duration: 0.02 };
const DEFAULT_TOLERANCE = 0.05;
const MIN_SHARE = 0.001;

export interface UsageDifference { key: keyof OfficialUsage; label: string; own: number; official: number }

/** 超過誤差標準的項目。 */
export function usageDifferences(own: Partial<Record<string, number>>, official: OfficialUsage): UsageDifference[] {
  return USAGE_METRICS.filter((m) => m.key in official).flatMap((m) => {
    const key = m.key as keyof OfficialUsage;
    const mine = own[key] ?? 0;
    const gap = Math.abs(mine - official[key]);
    if (gap < m.limit * MIN_SHARE || gap <= official[key] * (TOLERANCE[key] ?? DEFAULT_TOLERANCE)) return [];
    return [{ key, label: m.label, own: mine, official: official[key] }];
  });
}

/** 核對的通知。deployed：那一天部署過，換版時沒寫下的用量會少算。 */
export function differenceNotice(day: string, differences: readonly UsageDifference[], deployed: boolean): string {
  const n = (value: number): string => Math.round(value).toLocaleString("en-US");
  const lines = differences.map(({ label, own, official }) => {
    const gap = official > 0 ? `${own >= official ? "多" : "少"} ${(Math.abs(own / official - 1) * 100).toFixed(1)}%` : "官方沒有用量";
    return `・${label}：Gleaner ${n(own)}、官方 ${n(official)}（${gap}）`;
  });
  return [`Gleaner 自己算的用量和 Cloudflare 官方數字不一樣（${day}，UTC）：`, ...lines,
    ...(deployed ? ["當天部署過新版本，換版時可能少記一些。"] : [])].join("\n");
}

/** 官方數字只算查詢那一天的；換日後才到的舊數字不影響新的一天。 */
export const officialTotals = (snapshot: OfficialSnapshot | null | undefined, now: number): Partial<OfficialUsage> =>
  (snapshot?.day === periodId("day", now) ? snapshot.totals : {});

const OFFICIAL_KEYS = new Set<string>(Object.values(FIELDS).flatMap((fields) => Object.values(fields)));

/** 管理畫面並排的兩邊用量。時間取今天讀到的項目裡最舊的一個；當地已經換日時才寫日期。 */
export function officialView(own: Record<string, number>, snapshot: OfficialSnapshot | null, { now, timeZone }: TimeContext): OfficialView {
  const official = officialTotals(snapshot, now);
  const theirs = usageRows(official);
  const items = usageRows(own).flatMap((row, i) => (OFFICIAL_KEYS.has(row.key) ? [[row.key, {
    own: { percent: row.percent, level: row.level },
    official: row.key in official ? { percent: theirs[i].percent, level: theirs[i].level } : null,
  }] as const] : []));
  const times = Object.keys(official).length ? Object.values(snapshot?.at ?? {}) : [];
  const local = times.length ? formatLocal(Math.min(...times), timeZone) : null;
  const today = formatLocal(now, timeZone).slice(0, 10);
  return { at: local && (local.startsWith(today) ? local.slice(11, 16) : local.slice(5, 16).replace("-", "/")), items: Object.fromEntries(items) };
}
