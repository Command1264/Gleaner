// 用量計量（架構第 3 節「用量與熔斷」）：包住 Durable Object 的 SQL，累加每次查詢的讀寫列數，
// 再加上請求、執行時間、Workers AI 與抽畫面的估算；累積在記憶體，alarm 結束時寫進 usage 表一次。
import { HISTORY_RETENTION_DAYS, SQL_READ_FLUSH, SQL_READ_PREFIX, USAGE_METRICS, periodId, sqlFingerprint } from "./core/usage.ts";
import type { UsageHistoryRow, UsagePeriod } from "./core/usage.ts";
import { takeLogCount } from "./log.ts";

// Durable Object 執行時間以 128 MB 計費（Cloudflare 定價頁，查證文件 B2）。
const DO_MEMORY_GB = 0.125;
const PERIOD: Record<string, UsagePeriod> = Object.fromEntries(USAGE_METRICS.map((m) => [m.key, m.period]));
// 舊週期的列保留 400 天（用量歷史，2026-12-02 使用者同意；之前 62 天），以月為單位刪：更早的月份整個刪掉。
const KEEP_SECONDS = HISTORY_RETENTION_DAYS * 86_400;

export const USAGE_TABLE = `CREATE TABLE IF NOT EXISTS usage (
  period TEXT NOT NULL,
  metric TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (period, metric))`;

/**
 * Workers Logs 每筆事件的估計大小（MB）。官方以未壓縮的事件大小計算（含 Cloudflare 自動加的欄位），沒有寫典型大小；
 * Gleaner 的 log 一行只有一兩百字元，加上自動欄位用 1.5 KB 估（偏保守）。每次請求另有一筆 Cloudflare 自動記的呼叫紀錄。
 */
export const LOG_EVENT_MB = 0.0015;

export class UsageMeter {
  raw: SqlStorage;
  cursors: Array<{ cursor: SqlStorageCursor<Record<string, SqlStorageValue>>; query: string }>;
  /** 每種查詢還沒滿 SQL_READ_FLUSH 的讀取列數（依查詢分項，2026-12-08）。 */
  sqlReads: Map<string, number>;
  pending: Map<string, number>;
  /** 快照項目（例如 R2 已存大小）：寫最後的值、不累加。 */
  snapshots: Map<string, number>;
  sql: Pick<SqlStorage, "exec">;
  declare prunedDay?: string;

  /** @param raw ctx.storage.sql */
  constructor(raw: SqlStorage) {
    this.raw = raw;
    this.cursors = [];
    this.sqlReads = new Map();
    this.pending = new Map();
    this.snapshots = new Map();
    // 包住 exec：之後讀完或寫完的列數都在 cursor 上（rowsRead／rowsWritten 會隨讀取更新）。
    this.sql = {
      exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T> => {
        const c = raw.exec<T>(query, ...bindings);
        this.cursors.push({ cursor: c as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>, query });
        return c;
      },
    };
  }

  add(metric: string, n: number): void {
    if (!n || !Number.isFinite(n)) return;
    this.pending.set(metric, (this.pending.get(metric) ?? 0) + n);
    // 每次 Worker 或 Durable Object 請求，Workers Logs 都會自動記一筆呼叫紀錄。
    if (metric === "worker_requests" || metric === "do_requests") {
      this.pending.set("log_mb", (this.pending.get("log_mb") ?? 0) + n * LOG_EVENT_MB);
    }
  }

  /** 快照項目：記下目前的值，寫入時覆蓋當天那一列（例如 R2 已存大小）。 */
  set(metric: string, value: number): void {
    if (Number.isFinite(value)) this.snapshots.set(metric, value);
  }

  /** 還沒寫入的 Log 資料量估算，加上 lines 行還沒結算的 log（給測試檢查估算）。 */
  pendingLogMb(lines: number): number {
    return (this.pending.get("log_mb") ?? 0) + lines * LOG_EVENT_MB;
  }

  /** 一次 Durable Object 請求（RPC 或 alarm），wallMs 是這次花的時間。 */
  request(wallMs: number): void {
    this.add("do_requests", 1);
    this.add("do_duration", (Math.max(0, wallMs) / 1000) * DO_MEMORY_GB);
  }

  /** 把已執行查詢的讀寫列數結算成數字（cursor 不再留在記憶體；熔斷判斷也看得到，#45）。 */
  settle(): void {
    for (const { cursor: c, query } of this.cursors) {
      this.add("do_rows_read", c.rowsRead);
      this.add("do_rows_written", c.rowsWritten);
      if (c.rowsRead > 0) {
        const key = sqlFingerprint(query);
        const sum = (this.sqlReads.get(key) ?? 0) + c.rowsRead;
        if (sum >= SQL_READ_FLUSH) {
          this.add(SQL_READ_PREFIX + key, sum);
          this.sqlReads.delete(key);
        } else {
          this.sqlReads.set(key, sum);
        }
      }
    }
    this.cursors = [];
  }

  /** 寫進 usage 表；寫入本身的列數算到下一次。 */
  flush(nowSeconds: number): void {
    this.settle();
    this.add("log_mb", takeLogCount() * LOG_EVENT_MB);
    for (const [metric, n] of this.pending) {
      this.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
        ON CONFLICT(period, metric) DO UPDATE SET amount = amount + excluded.amount`,
      periodId(PERIOD[metric] ?? "day", nowSeconds), metric, n);
    }
    this.pending.clear();
    for (const [metric, n] of this.snapshots) {
      this.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
        ON CONFLICT(period, metric) DO UPDATE SET amount = excluded.amount`, periodId("day", nowSeconds), metric, n);
    }
    this.snapshots.clear();
    // 每個實例每天最多清一次舊週期。
    const today = periodId("day", nowSeconds);
    if (this.prunedDay !== today) {
      this.prunedDay = today;
      this.sql.exec("DELETE FROM usage WHERE period < ?", periodId("month", nowSeconds - KEEP_SECONDS));
    }
  }

  /** 這個 Durable Object 目前週期的用量：{ metric: amount }（含還沒寫入的部分）。 */
  totals(nowSeconds: number): Record<string, number> {
    this.settle();
    const out: Record<string, number> = {};
    for (const m of USAGE_METRICS) {
      const row = this.sql.exec<{ amount: number }>("SELECT amount FROM usage WHERE period = ? AND metric = ?",
        periodId(m.period, nowSeconds), m.key).toArray()[0];
      out[m.key] = (row?.amount ?? 0) + (this.pending.get(m.key) ?? 0);
    }
    return out;
  }

  /**
   * 用量歷史：週期在 from～to 之間（字串比較；年月 2026-11 到 2026-11-99 包含當月每一天與每月的列），
   * 加上還沒寫入的部分。
   */
  history(from: string, to: string, nowSeconds: number): UsageHistoryRow[] {
    this.settle();
    const rows = this.sql.exec<{ period: string; metric: string; amount: number }>(
      "SELECT period, metric, amount FROM usage WHERE period >= ? AND period <= ?", from, to).toArray()
      .map((r) => ({ period: r.period, metric: r.metric, amount: r.amount }));
    const at = (period: string, metric: string) => {
      if (period < from || period > to) return null;
      let row = rows.find((r) => r.period === period && r.metric === metric);
      if (!row) rows.push(row = { period, metric, amount: 0 });
      return row;
    };
    for (const [metric, n] of this.pending) {
      const row = at(periodId(PERIOD[metric] ?? "day", nowSeconds), metric);
      if (row) row.amount += n;
    }
    for (const [metric, n] of this.snapshots) {
      const row = at(periodId("day", nowSeconds), metric);
      if (row) row.amount = n;
    }
    return rows;
  }
}

/** 兩個 Durable Object 的用量相加。 */
export function addTotals(...list: Array<Record<string, unknown> | null | undefined>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of list) for (const [k, v] of Object.entries(t ?? {})) out[k] = (out[k] ?? 0) + (Number(v) || 0);
  return out;
}
