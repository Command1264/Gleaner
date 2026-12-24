// 每日核對（#332）：前一個 UTC 日 Gleaner 自己算的用量和 Cloudflare 官方數字比，差太多才通知。
// 官方數字由 Worker 的排程查好交進來（src/official-usage.ts），存進 usage 表（項目名稱加 official:），保留 400 天。
import { type OfficialUsage, differenceNotice, usageDifferences } from "../core/official-usage.ts";
import { parseSeen } from "../core/release-notes.ts";
import { periodId } from "../core/usage.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";
import { DEPLOY_VERSIONS_KEY } from "./releases.ts";

const DAY = 86_400;
/** 換日後等這麼久才核對：官方數字最慢晚十幾分鐘。 */
const CHECK_AFTER_SECONDS = 1_800;
const CHECKED_KEY = "official_checked";
/** 還沒送出的核對通知（alerts.usageCheckNotice 送）。 */
export const CHECK_NOTICE_KEY = "official_check_notice";

export class UsageCheck {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 還沒核對的前一天；做過了，或還沒到時間時為 null。失敗的那次不會記下，當天之後的排程會補做。 */
  due(): string | null {
    const now = this.host.clock();
    if (now % DAY < CHECK_AFTER_SECONDS) return null;
    const day = periodId("day", now - DAY);
    return this.host.store.metaText(CHECKED_KEY) === day ? null : day;
  }

  async record(day: string, official: OfficialUsage): Promise<void> {
    const { host } = this;
    if (this.due() !== day) return;
    const { rows, vaultMissing } = await host.governor.usageHistory(day, day);
    // 少了 VaultDO 的部分不能比；下一次排程再做。
    if (vaultMissing) return;
    const own = Object.fromEntries(rows.map((r) => [r.metric, r.amount]));
    const deployed = parseSeen(host.store.metaText(DEPLOY_VERSIONS_KEY)).some((v) => periodId("day", v.at) === day);
    // 那天還沒安裝（自己沒有任何紀錄）就不比。
    const differences = own.do_rows_read ? usageDifferences(own, official) : [];
    host.storage.transactionSync(() => {
      for (const [metric, amount] of Object.entries(official)) {
        host.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
          ON CONFLICT(period, metric) DO UPDATE SET amount = excluded.amount`, day, `official:${metric}`, amount);
      }
      host.store.setMeta(CHECKED_KEY, day);
      if (differences.length) host.store.setMeta(CHECK_NOTICE_KEY, differenceNotice(day, differences, deployed));
    });
    log("INFO", "official_usage_checked", { count: differences.length });
    if (differences.length) await host.schedule.scheduleAt(host.clock());
  }
}
