// Cloudflare 官方用量（#332）：GraphQL Analytics 的查詢文字與回應解析，純函式。
// 給 scripts/check-usage-token.ts 確認權杖用；之後 Worker 的熔斷與每日核對也用同一份查詢。
// 欄位與單位的實測紀錄在 docs/research/platform-capabilities.md 的 B2。

/** 和 USAGE_METRICS 的 key 相同，才能直接和 Gleaner 自己的數字比。 */
export type OfficialUsage = {
  do_rows_read: number; do_rows_written: number; do_duration: number;
  do_requests: number; worker_requests: number; ai_neurons: number;
};
export const OFFICIAL_USAGE_DATASETS = [
  "durableObjectsPeriodicGroups", "durableObjectsInvocationsAdaptiveGroups", "workersInvocationsAdaptive", "aiInferenceAdaptiveGroups",
] as const;
export type OfficialUsageDataset = typeof OFFICIAL_USAGE_DATASETS[number];

const SUMS: Record<OfficialUsageDataset, string> = {
  durableObjectsPeriodicGroups: "rowsRead rowsWritten duration",
  durableObjectsInvocationsAdaptiveGroups: "requests",
  workersInvocationsAdaptive: "requests",
  aiInferenceAdaptiveGroups: "totalNeurons",
};

/** 時段一律含開始、不含結束。durableObjectsPeriodicGroups 沒有 datetime，用 datetimeMinute。 */
export function datasetQuery(dataset: OfficialUsageDataset, dimensions = ""): string {
  const field = dataset === "durableObjectsPeriodicGroups" ? "datetimeMinute" : "datetime";
  return `${dataset}(limit:${dimensions ? 1000 : 1},filter:{${field}_geq:$start,${field}_lt:$end}){`
    + `${dimensions ? `dimensions{${dimensions}} ` : ""}sum{${SUMS[dataset]}}}`;
}

export const accountQuery = (body: string): string =>
  `query($account:String!,$start:Time!,$end:Time!){viewer{accounts(filter:{accountTag:$account}){${body}}}}`;

/** 整個帳號在時段內的用量，一次查完四種資料。 */
export const OFFICIAL_USAGE_QUERY = accountQuery(OFFICIAL_USAGE_DATASETS.map((d) => datasetQuery(d)).join(" "));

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

/** 沒有資料列是 0；欄位不見或不是數字時丟錯，不當成 0（當成 0 會讓熔斷以為沒有用量）。 */
function total(account: Record<string, unknown>, dataset: OfficialUsageDataset, field: string): number {
  const rows = account[dataset];
  if (!Array.isArray(rows)) throw new Error("official_usage_bad_response");
  return rows.reduce((sum: number, row: unknown) => {
    const value = isRecord(row) && isRecord(row.sum) ? row.sum[field] : undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("official_usage_bad_response");
    return sum + value;
  }, 0);
}

export function parseOfficialUsage(response: unknown): OfficialUsage {
  const account = accountOf(response);
  return {
    do_rows_read: total(account, "durableObjectsPeriodicGroups", "rowsRead"),
    do_rows_written: total(account, "durableObjectsPeriodicGroups", "rowsWritten"),
    do_duration: total(account, "durableObjectsPeriodicGroups", "duration"),
    do_requests: total(account, "durableObjectsInvocationsAdaptiveGroups", "requests"),
    worker_requests: total(account, "workersInvocationsAdaptive", "requests"),
    ai_neurons: total(account, "aiInferenceAdaptiveGroups", "totalNeurons"),
  };
}
