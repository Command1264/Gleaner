// 直接寫入（ADR 0011 第 2 步之 2，#308）：NotionCards 每次成功改了卡片就記一筆在 card_writes，依序交給 VaultDO
// 套用在它自己那一份；收到確認才刪掉。這裡的失敗都不影響 Notion 與整理：沒送到的之後再送，重複送到的 VaultDO 會略過。
import type { CardOp } from "../core/card-write.ts";
import { backoff } from "../http.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";

/** 一次最多送幾筆（一筆最大約 2 MB，RPC 一次最多 32 MiB）。 */
const BATCH = 10;

export class CardWrites {
  private readonly host: InboxHost;
  /** 管理畫面的「卡片完整副本」（GLEANER_CARD_STORE）。 */
  private on = false;
  private sending: Promise<void> | null = null;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 套用開關；關著時清掉還沒送的（VaultDO 那邊關掉後也會清掉直接寫入的那一份）。 */
  use(on: boolean): void {
    this.on = on;
    if (!on) this.host.sql.exec("DELETE FROM card_writes");
  }

  /** 記下一次已經寫進 Notion 的修改。不丟錯：卡片已經改好，記不下來也不能讓整理失敗。 */
  record(card: string, op: CardOp): void {
    if (!this.on) return;
    const { host } = this;
    try {
      // 編號只增加，也不小於現在的毫秒數：InboxDO 還原到較早的時間後，新的編號仍比 VaultDO 記得的大。
      const seq = Math.max(host.store.meta("card_write_seq") + 1, Math.floor(host.clock() * 1000));
      host.sql.exec("INSERT INTO card_writes (seq, card_page_id, op) VALUES (?, ?, ?)", seq, card, JSON.stringify(op));
      host.store.setMeta("card_write_seq", seq);
    } catch (error) {
      log("WARN", "card_write_record_failed", { state: op.kind, reason: String((error as Error)?.message).slice(0, 60) });
    }
  }

  /** 把記下的修改依序送完。同時只送一批，順序才不會亂；不丟錯。 */
  async flush(): Promise<void> {
    if (!this.on) return;
    this.sending ??= this.send().finally(() => { this.sending = null; });
    await this.sending;
  }

  private async send(): Promise<void> {
    const { host } = this;
    try {
      while (this.on && host.vault?.writeCards && host.store.meta("card_writes_wait") <= host.clock()) {
        const rows = host.sql.exec<{ seq: number; card_page_id: string; op: string }>("SELECT seq, card_page_id, op FROM card_writes ORDER BY seq LIMIT ?", BATCH).toArray();
        if (!rows.length) return;
        const { ready } = await host.vault.writeCards(rows.map((r) => ({ seq: r.seq, card: r.card_page_id, op: JSON.parse(r.op) as CardOp })));
        // 沒有開卡片匯出：沒有地方存，不用留著。
        if (ready) host.sql.exec("DELETE FROM card_writes WHERE seq <= ?", rows.at(-1)!.seq);
        else host.sql.exec("DELETE FROM card_writes");
        if (host.store.meta("card_writes_fails")) host.store.setMeta("card_writes_fails", 0);
      }
    } catch (error) {
      const fails = host.store.meta("card_writes_fails") + 1;
      host.store.setMeta("card_writes_fails", fails);
      host.store.setMeta("card_writes_wait", host.clock() + backoff(fails - 1, { base: 60 }));
      log("WARN", "card_write_failed", { status: statusOf(error), attempt: fails });
    }
  }

  /** 一直送不出去、超過保留期的修改（cutoff 之前）：放棄，不無限重試。編號不小於記下時的毫秒數。 */
  prune(cutoff: number): void {
    this.host.sql.exec("DELETE FROM card_writes WHERE seq < ?", Math.floor(cutoff * 1000));
  }

  /** 還有沒送的：到可以再試的時間醒來。 */
  wakeAt(now: number): number[] {
    if (!this.on || !this.host.sql.exec("SELECT 1 FROM card_writes LIMIT 1").toArray().length) return [];
    return [Math.max(now, this.host.store.meta("card_writes_wait"))];
  }
}
