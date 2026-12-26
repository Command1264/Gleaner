// 用量計量（架構第 3 節「用量與熔斷」）：包住 Durable Object 的 SQL，累加每次查詢的讀寫列數，
// 再加上請求、執行時間、Workers AI 與抽畫面的估算；累積在記憶體，每個對外進入點（RPC、alarm）結束時寫進 usage 表。
import { HISTORY_RETENTION_DAYS, SQL_READ_FLUSH, SQL_READ_PREFIX, USAGE_METRICS, periodId, sqlFingerprint } from "./core/usage.ts";
import type { UsageHistoryRow, UsagePeriod } from "./core/usage.ts";
import { log, takeLogCount } from "./log.ts";

// Durable Object 執行時間以 128 MB 計費；官方資料的 GB-s 是「秒數 × 0.128」（2026-12-22 對照，查證文件 B2）。
const DO_MEMORY_GB = 0.128;
// 還沒寫進 usage 表的讀寫列數到這個量就先寫一次：執行到一半被平台中止時，記憶體裡的部分會遺失。
const CHECKPOINT_ROWS_READ = 2_000;
const CHECKPOINT_ROWS_WRITTEN = 200;
/** 寫入失敗（例如額度用完）後隔多久才再提前寫（毫秒）；進入點結束時照樣會試。 */
const CHECKPOINT_RETRY_MS = 10_000;
/** 更新 usage 表既有的一列，Cloudflare 算讀 1 列、寫 1 列。 */
const UPSERT_ROWS = 1;
const UPSERT = `INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
  ON CONFLICT(period, metric) DO UPDATE SET amount = amount + excluded.amount`;
/** 資料庫讀寫列數：最後寫，才能把寫入本身算進去。 */
const ROWS = ["do_rows_read", "do_rows_written"];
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
  /** 寫入前先收集其他地方累積的用量（例如模型的 Neurons）。 */
  collect: (() => void) | null = null;
  private readonly clock: () => number;
  /** 進行中的進入點與背景工作；執行時間只算有工作在跑的時間，同時跑的不重複算。 */
  private active = 0;
  private activeSince = 0;
  private queued = false;
  /** 正在寫 usage 表：寫入本身的查詢不再觸發提前寫入。 */
  private flushing = false;
  private retryAt = 0;

  /** @param raw ctx.storage.sql  @param clock 現在的時間（秒） */
  constructor(raw: SqlStorage, clock: () => number = () => Date.now() / 1000) {
    this.clock = clock;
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
        if (!this.queued && !this.flushing) {
          this.queued = true;
          // 同步的程式（含 transactionSync）跑完才檢查：交易復原時，寫好的用量不會跟著消失。
          queueMicrotask(() => {
            this.queued = false;
            this.checkpoint();
          });
        }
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

  /** 代記別的 Durable Object 的一次請求（通道沒有自己的用量表），wallMs 是那次花的時間。 */
  request(wallMs: number): void {
    this.add("do_requests", 1);
    this.add("do_duration", (Math.max(0, wallMs) / 1000) * DO_MEMORY_GB);
  }

  /**
   * 一個對外進入點（RPC 或 alarm）：算一次 Durable Object 請求與執行時間，結束（或失敗）時寫進 usage 表。
   * work 是同步的就同步回傳。
   */
  entry<T>(work: () => T): T {
    this.add("do_requests", 1);
    return this.track(work);
  }

  /** 進入點回傳後還在背景跑的工作：只算執行時間，不算請求。 */
  track<T>(work: () => T): T {
    if (this.active++ === 0) this.activeSince = Date.now();
    let result: T;
    try {
      result = work();
    } catch (error) {
      this.leave();
      throw error;
    }
    if (result instanceof Promise) return result.finally(() => this.leave()) as T;
    this.leave();
    return result;
  }

  private leave(): void {
    this.active--;
    // 用量寫不進去（例如額度用完）不能蓋過進入點自己的結果；沒寫的留在記憶體，下次再寫。
    try {
      this.flush(this.clock());
    } catch (error) {
      this.failed(error);
    }
  }

  /** 把到目前為止的執行時間記進去。 */
  private addDuration(): void {
    if (!this.activeSince) return;
    const now = Date.now();
    this.add("do_duration", (Math.max(0, now - this.activeSince) / 1000) * DO_MEMORY_GB);
    this.activeSince = this.active ? now : 0;
  }

  private failed(error: unknown): void {
    this.retryAt = Date.now() + CHECKPOINT_RETRY_MS;
    log("WARN", "usage_flush_failed", { state: String((error as { name?: unknown } | null)?.name ?? "error").slice(0, 60) });
  }

  private checkpoint(): void {
    this.settle();
    if ((this.pending.get("do_rows_read") ?? 0) < CHECKPOINT_ROWS_READ
      && (this.pending.get("do_rows_written") ?? 0) < CHECKPOINT_ROWS_WRITTEN) return;
    if (Date.now() < this.retryAt) return;
    try {
      this.flush(this.clock());
    } catch (error) {
      this.failed(error);
    }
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

  /** 寫進 usage 表。寫入本身的列數也算進去；中途失敗時，還沒寫的留在記憶體。 */
  flush(nowSeconds: number): void {
    this.flushing = true;
    try {
      this.save(nowSeconds);
    } finally {
      this.flushing = false;
    }
  }

  private save(nowSeconds: number): void {
    this.collect?.();
    this.addDuration();
    this.add("log_mb", takeLogCount() * LOG_EVENT_MB);
    // 每個實例每天最多清一次舊週期。
    const today = periodId("day", nowSeconds);
    if (this.prunedDay !== today) {
      this.sql.exec("DELETE FROM usage WHERE period < ?", periodId("month", nowSeconds - KEEP_SECONDS));
      this.prunedDay = today;
    }
    for (const [metric, n] of [...this.snapshots]) {
      this.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
        ON CONFLICT(period, metric) DO UPDATE SET amount = excluded.amount`, today, metric, n);
      this.snapshots.delete(metric);
    }
    this.settle();
    // 讀寫列數最後寫，才包含前面幾列的成本。
    for (const metric of [...this.pending.keys()]) if (!ROWS.includes(metric)) this.write(metric, nowSeconds, 0);
    this.settle();
    if (!ROWS.some((metric) => this.pending.get(metric))) return;
    // 這兩列自己的成本先照「更新既有的列」算進去；和實際不同時（當天第一次是新增），差額留到下一次。
    for (const metric of ROWS) this.write(metric, nowSeconds, ROWS.length * UPSERT_ROWS);
    this.settle();
  }

  /** 把一項寫進 usage 表；extra 是先算進去、之後才會結算到的量。 */
  private write(metric: string, nowSeconds: number, extra: number): void {
    const n = this.pending.get(metric) ?? 0;
    this.sql.exec(UPSERT, periodId(PERIOD[metric] ?? "day", nowSeconds), metric, n + extra);
    if (extra) this.pending.set(metric, -extra);
    else this.pending.delete(metric);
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

/**
 * 把類別的對外進入點（RPC 與 alarm）包上計量（UsageMeter.entry）。用清單列出，不靠每個方法自己記得算；
 * 新增 RPC 沒列進清單時 test/usage-accuracy.test.ts 會失敗。這些方法不要從類別裡面呼叫，會多算一次請求。
 */
export function meterEntries<T extends { meter: UsageMeter }>(type: { prototype: T }, names: ReadonlyArray<keyof T & string>): void {
  const proto = type.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of names) {
    const method = proto[name];
    Object.defineProperty(proto, name, { configurable: true, writable: true, value(this: T, ...args: unknown[]) {
      return this.meter.entry(() => method.apply(this, args));
    } });
  }
}

/** 兩個 Durable Object 的用量相加。 */
export function addTotals(...list: Array<Record<string, unknown> | null | undefined>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of list) for (const [k, v] of Object.entries(t ?? {})) out[k] = (out[k] ?? 0) + (Number(v) || 0);
  return out;
}
