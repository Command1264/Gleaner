// 排 alarm（issue #53 從 InboxDO 拆出）：收件時只會提早；alarm 結束時合併各模組的下一次醒來時間並覆寫。
import type { InboxHost } from "./host.ts";

export class Schedule {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 最晚在 seconds 時醒來：已經排了更早的 alarm 就不動。 */
  async scheduleAt(seconds: number): Promise<void> {
    const { host } = this;
    const at = Math.ceil(Math.max(seconds, host.clock()) * 1000);
    const current = await host.storage.getAlarm();
    if (current === null || current > at) {
      await host.storage.setAlarm(at);
      // 每次 setAlarm 算 1 列寫入（#45）。
      host.meter.add("do_rows_written", 1);
    }
  }

  /**
   * alarm 結束時依資料庫重算下一次時間並覆寫（可延後，例如遇到限流）；收件時的 scheduleAt 只會提早。
   * 各模組的 wakeAt 回傳候選時間，取最早的一個；沒有任何候選時刪掉 alarm。
   */
  async scheduleNext(): Promise<void> {
    const { host } = this;
    const now = host.clock();
    const candidates = [...host.writer.wakeAt(now), ...host.replies.wakeAt(now), ...host.governor.wakeAt(now)];
    // 熔斷中或分類沒開時，分類與補讀不排 alarm（熔斷時由 governor 在重置時間醒來重新判斷）。
    if (host.classify.classifyReady() && !host.governor.aiPaused()) {
      candidates.push(...(host.lanes.enabled() ? [] : [...host.classify.wakeAt(now), ...host.video.wakeAt(now)]),
        ...host.backfill.wakeAt(now));
    }
    // 自動整理（ADR 0005）：開關打開、還沒到預算上限、沒有熔斷時才排。
    if (host.organize.ready() && !host.governor.aiPaused() && !host.lanes.enabled()) candidates.push(...host.organize.wakeAt(now));
    // 有通道時（#86 第二段）分類與整理的醒來時間由通道決定：沒在跑的來源到期、或租約到期時。
    if (!host.governor.aiPaused()) candidates.push(...host.lanes.wakeAt(now));
    candidates.push(...host.alerts.wakeAt(now), ...host.organize.noticeWakeAt(now), ...host.cardSync.wakeAt(now), ...host.cardWrites.wakeAt(now), ...host.audit.wakeAt(now),
      ...host.taxonomyJobs.wakeAt(now), ...host.taxonomySuggest.wakeAt(now),
      ...host.agentAccess.wakeAt(now));
    if (!candidates.length) {
      await host.storage.deleteAlarm();
      return;
    }
    await host.storage.setAlarm(Math.ceil(Math.max(Math.min(...candidates), now) * 1000));
    // 每次 setAlarm 算 1 列寫入（Cloudflare 定價頁，查證文件 B2）。
    host.meter.add("do_rows_written", 1);
  }
}
