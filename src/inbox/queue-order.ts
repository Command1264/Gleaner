// 等著分類與整理的隊伍順序（#86）：回覆上的「排隊中，前面還有 N 則」。一次更新很多則回覆時共用同一個 QueueOrder，
// 隊伍只讀一次。之前每個來源各自重算整個隊伍，一次傳 50 則要讀 298 萬列（2026-12-23）。
import type { InboxHost } from "./host.ts";
import { SITE_WAIT_REASON } from "../core/fetch-problem.ts";
import { MEDIA_WAIT_REASON } from "../reader.ts";

export class QueueOrder {
  private readonly host: InboxHost;
  private loaded: { running: Set<string>; seqs: Map<string, number>; waiting: number[] } | null = null;

  /** 建立時不讀資料庫，第一次問才讀。讀了就不再更新：重算一輪回覆時共用，下一輪再建新的。 */
  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 依第一次分享的順序。只看有分享事件的來源（補讀的舊頁不算）；兩個 sources 索引讓查詢只讀等待中的列。 */
  private load(): { running: Set<string>; seqs: Map<string, number>; waiting: number[] } {
    if (this.loaded) return this.loaded;
    const running = this.runningKeys();
    const rows = this.host.sql.exec<{ key: string; seq: number | null }>(`WITH waiting AS (
        SELECT key FROM sources WHERE organize_state = 'pending'
        UNION SELECT key FROM sources WHERE organize_state IS NULL AND classify_state = 'pending'
          AND (classify_reason IS NULL OR classify_reason NOT IN ('${MEDIA_WAIT_REASON}', '${SITE_WAIT_REASON}')))
      SELECT w.key, (SELECT min(seq) FROM events WHERE source_key = w.key) AS seq FROM waiting w`).toArray();
    const seqs = new Map(rows.flatMap((r) => (r.seq === null ? [] : [[r.key, r.seq] as const])));
    const waiting = [...seqs].filter(([key]) => !running.has(key)).map(([, seq]) => seq).sort((a, b) => a - b);
    return this.loaded = { running, seqs, waiting };
  }

  /** 等著的來源數（含處理中的）。 */
  size(): number {
    return this.load().seqs.size;
  }

  /** 重讀哪些正在通道裡處理（最多幾列）；順序不變。 */
  refreshRunning(): void {
    if (this.loaded) this.loaded.running = this.runningKeys();
  }

  private runningKeys(): Set<string> {
    return this.host.laneClients?.length ? this.host.lanes.runningKeys() : new Set<string>();
  }

  /** 正在通道裡處理。 */
  running(key: string): boolean {
    return this.load().running.has(key);
  }

  /** 排在這個來源前面、還沒開始處理的來源數。 */
  ahead(key: string): number {
    const { seqs, waiting } = this.load();
    const own = seqs.get(key) ?? this.host.sql.exec<{ seq: number | null }>("SELECT min(seq) AS seq FROM events WHERE source_key = ?", key).one().seq;
    if (own === null) return 0;
    let low = 0;
    for (let high = waiting.length; low < high;) {
      const mid = (low + high) >> 1;
      if (waiting[mid] < own) low = mid + 1; else high = mid;
    }
    return low;
  }
}
