// 卡片存好就立刻更新（#266）：寫進 Notion 的卡片交給 VaultDO 立刻更新副本（搜尋、分類與標籤張數、Claude 連線）與 R2，
// 做完回報（reportCardSync）後，回覆才從「正在整理」改成「已整理成卡片」。15 分鐘的定時掃描只當備援。
// 這裡的失敗都不影響整理本身：卡片已經在 Notion，交代不了或逾時就在回覆寫明還沒更新，由定時掃描補上。
import type { CardSyncGap, CardSyncReport } from "../core/card-sync-gap.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";

/** 最多等 VaultDO 幾秒：過了就先回覆「已整理成卡片」並說明還沒更新完。 */
export const SYNC_WAIT_SECONDS = 120;
/** 「還沒更新」的說明最多留多久（秒）：之後回覆又重新整理時，平常的步驟早就補上了。 */
const SYNC_NOTE_SECONDS = 86400;

/**
 * card_syncs 的狀態：queued 還沒交給 VaultDO、sent 已交代等回報、late 交代不了（匯出沒回應、用量熔斷）、
 * done 已回報但少了 missing 那幾項。全部都好的就刪掉那一列。
 */
type SyncRow = { id: number; organized: number; card_page_id: string; gone: number; state: string; deadline: number; missing: string };

export class CardSync {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 記下這次整理（或復原）改了哪張卡片；gone：卡片移到垃圾桶了。之後由 flush 交給 VaultDO。 */
  queue(organizedId: number, card: string, gone = false): void {
    const { host } = this;
    if (!host.vault?.syncCards) return;
    // 同一次整理只看最後一次：復原之後，建立時「少了向量」之類的說明不再適用。
    host.sql.exec("DELETE FROM card_syncs WHERE organized = ?", organizedId);
    host.sql.exec("INSERT INTO card_syncs (organized, card_page_id, gone, deadline) VALUES (?, ?, ?, ?)",
      organizedId, card, gone ? 1 : 0, host.clock() + SYNC_WAIT_SECONDS);
  }

  /** 把記下的卡片交給 VaultDO，馬上回來、不等更新完。不丟錯。 */
  async flush(): Promise<void> {
    // 直接寫入的修改先送（#308），VaultDO 才會在重新匯出之前就有。
    await this.host.cardWrites.flush();
    try {
      await this.send();
    } catch (error) {
      // 沒交代到的停在 queued 或 sent：下一次 alarm 再送，或到期限時收尾。
      log("WARN", "card_sync_flush_failed", { status: statusOf(error) });
    }
  }

  private async send(): Promise<void> {
    const { host } = this;
    const rows = host.sql.exec<SyncRow>("SELECT * FROM card_syncs WHERE state = 'queued' ORDER BY id").toArray();
    if (!rows.length) return;
    const ids = JSON.stringify(rows.map((r) => r.id));
    const set = (state: string): void => {
      host.sql.exec("UPDATE card_syncs SET state = ? WHERE id IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'sent')", state, ids);
    };
    // 先記 sent 再呼叫：途中被中斷也不會重複交代，到期限時照樣收尾。
    set("sent");
    // 同一張卡片只交代最新的那一次。
    const latest = new Map(rows.map((r) => [r.card_page_id, { id: r.card_page_id, seq: r.id, ...(r.gone ? { gone: true } : {}) }]));
    try {
      const result = await host.vault?.syncCards?.([...latest.values()]);
      // 沒有開卡片匯出：沒有副本可以更新，回覆不用等、也不用說明。
      if (!result?.ready) host.sql.exec("DELETE FROM card_syncs WHERE id IN (SELECT value FROM json_each(?))", ids);
      else {
        // 復原的卡片交代完就已經搜尋不到，不用等回報（用量熔斷時也是，只有 R2 的檔案晚一點刪）；同一張更早的要求也不會再回報。
        for (const r of rows.filter((x) => x.gone)) {
          host.sql.exec("DELETE FROM card_syncs WHERE card_page_id = ? AND id <= ?", r.card_page_id, r.id);
        }
        if (result.paused) set("late");
      }
    } catch (error) {
      log("WARN", "card_sync_failed", { status: statusOf(error), count: latest.size });
      set("late");
    }
    // 交代不了：回覆要馬上收尾，不等到期限。
    await host.schedule.scheduleAt(host.clock());
  }

  /** 不是整理改的卡片（稽核、分類與標籤改名）：請 VaultDO 重新匯出，不等、不追蹤；失敗時由定時掃描補上。 */
  async touch(cards: readonly string[]): Promise<void> {
    await this.host.cardWrites.flush();
    if (!cards.length) return;
    try {
      await this.host.vault?.syncCards?.(cards.map((id) => ({ id })));
    } catch (error) {
      log("WARN", "card_touch_failed", { status: statusOf(error), count: cards.length });
    }
  }

  /** VaultDO 回報一張卡片更新好了：收掉這次與更早的要求，重新打開它們的回覆。 */
  report({ id, seq, missing }: CardSyncReport): void {
    const { host } = this;
    const rows = host.sql.exec<{ organized: number }>("SELECT DISTINCT organized FROM card_syncs WHERE card_page_id = ? AND id <= ?", id, seq).toArray();
    if (missing.length) {
      host.sql.exec("UPDATE card_syncs SET state = 'done', missing = ? WHERE card_page_id = ? AND id <= ?", JSON.stringify(missing), id, seq);
    } else host.sql.exec("DELETE FROM card_syncs WHERE card_page_id = ? AND id <= ?", id, seq);
    for (const row of rows) host.organize.reopenReplies(row.organized);
  }

  /** 這次整理的卡片更新到哪了：null 是都好了（或沒有追蹤），"syncing" 是還在更新，陣列是還沒好的部分。 */
  status(organizedId: number): "syncing" | CardSyncGap[] | null {
    const { host } = this;
    const row = host.sql.exec<SyncRow>("SELECT * FROM card_syncs WHERE organized = ? ORDER BY id DESC LIMIT 1", organizedId).toArray()[0];
    const now = host.clock();
    if (!row || now > row.deadline + SYNC_NOTE_SECONDS) return null;
    if (row.state === "done") return JSON.parse(row.missing) as CardSyncGap[];
    return row.state !== "late" && now < row.deadline ? "syncing" : ["export"];
  }

  /** 還沒交代的馬上醒來；等回報的在期限醒來，讓回覆收尾。 */
  wakeAt(now: number): number[] {
    const rows = this.host.sql.exec<{ state: string; at: number }>(
      "SELECT state, min(deadline) AS at FROM card_syncs WHERE state IN ('queued', 'sent') AND deadline > ? GROUP BY state", now).toArray();
    return rows.map((r) => (r.state === "queued" ? now : r.at));
  }

  /** 超過保留期的紀錄（cutoff 之前）。 */
  prune(cutoff: number): void {
    this.host.sql.exec("DELETE FROM card_syncs WHERE deadline < ?", cutoff);
  }
}
