// InboxDO 呼叫 VaultDO 的 client（#53）：每個 RPC 都加逾時。VaultDO 卡住時不讓 InboxDO 的 alarm（收件、回覆）一直等，
// 逾時丟出暫時性錯誤（vault_timeout，503），呼叫端照既有的失敗處理走（/status 少匯出狀態、/export 稍後再試、用量沿用上次的值）。
import { withTimeout } from "./http.ts";
import type { VaultClient } from "./inbox/host.ts";

/** 每個 VaultDO 呼叫最多等多久（毫秒）。VaultDO 的 RPC 都只讀寫自己的 SQLite、排 alarm，正常幾十毫秒內回來。 */
export const VAULT_TIMEOUT_MS = 20_000;

/** 把 VaultDO 的 stub 包成有逾時的 client。ms：測試可以縮短。 */
// 回傳 Required：VaultClient 裡可省略的方法（測試的假物件不必實作）在這裡一個都不能漏，漏了就是型別錯誤
// （#133 第 4 步驗收：漏接 labelCards，list_cards 在正式環境一直回「匯出沒開」）。
export function vaultClient(stub: VaultClient, ms = VAULT_TIMEOUT_MS): Required<VaultClient> {
  const limit = <T>(call: Promise<T>): Promise<Awaited<T>> => withTimeout(call, ms, "vault_timeout");
  return {
    exchangeUsage: (totals, official) => limit(stub.exchangeUsage(totals, official)),
    usageHistory: (from, to) => limit(stub.usageHistory(from, to)),
    setUsageBreak: (until) => limit(stub.setUsageBreak(until)),
    exportProgress: (since) => limit(stub.exportProgress(since)),
    exportNow: (options) => limit(stub.exportNow(options)),
    stats: () => limit(stub.stats()),
    overflowCounts: () => limit(stub.overflowCounts!()),
    auditRank: (job) => limit(stub.auditRank(job)),
    auditPage: (job, offset, n) => limit(stub.auditPage(job, offset, n)),
    markAudited: (marks) => limit(stub.markAudited(marks)),
    similarCards: (text, n, options) => limit(stub.similarCards(text, n, options)),
    syncCards: (items) => limit(stub.syncCards!(items)),
    writeCards: (writes) => limit(stub.writeCards!(writes)),
    applySettings: (rows) => limit(stub.applySettings!(rows)),
    labelCounts: () => limit(stub.labelCounts!()),
    labelCards: (field, name, max, offset) => limit(stub.labelCards!(field, name, max, offset)),
    cardBody: (id) => limit(stub.cardBody!(id)),
  };
}
