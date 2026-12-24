// 用量計量與熔斷的純函式（架構第 3 節「用量與熔斷」）。DO 流程的測試在 backfill.test.ts 的「用量」。
import { describe, expect, it } from "vitest";
import { USAGE_METRICS, breakGroups, breakNotice, pauseView, periodId, recoverNotice, resetAt, usageLevel, usageRows, usageSummaryLine,
  usageBar, usageClaudeText, usageCloudflareText, usageSummaryText, warnNotice } from "../src/core/usage.ts";
import { exportExtra } from "../src/core/status-text.ts";

const NOW = Date.UTC(2026, 10, 30, 10, 30) / 1000; // 2026-11-30 10:30 UTC = 台灣 18:30
// 使用者看得到的時間依 GLEANER_TIMEZONE（預設台灣時間）。
const AT = { now: NOW, timeZone: "Asia/Taipei" };

describe("用量：週期與等級", () => {
  it("每日用 UTC 日期、每月用 UTC 年月；重置在 UTC 00:00", () => {
    expect(periodId("day", NOW)).toBe("2026-11-30");
    expect(periodId("month", NOW)).toBe("2026-11");
    expect(resetAt("day", NOW)).toBe(Date.UTC(2026, 11, 1) / 1000);
    expect(resetAt("month", NOW)).toBe(Date.UTC(2026, 11, 1) / 1000);
    expect(resetAt("month", Date.UTC(2026, 11, 15) / 1000)).toBe(Date.UTC(2027, 0, 1) / 1000);
  });

  it("80% 提醒、95% 熔斷", () => {
    expect(usageLevel(3_999_999, 5_000_000)).toBe("ok");
    expect(usageLevel(4_000_000, 5_000_000)).toBe("warn");
    expect(usageLevel(4_750_000, 5_000_000)).toBe("break");
  });

  it("上限照 Cloudflare 免費方案（2026-11-30 查證；Log 2026-12-01 改成每天 0.5 GB）", () => {
    const limit = Object.fromEntries(USAGE_METRICS.map((m) => [m.key, m.limit]));
    expect(limit).toEqual({ do_rows_read: 5_000_000, do_rows_written: 100_000, do_requests: 100_000, do_duration: 13_000,
      worker_requests: 100_000, log_mb: 500, ai_neurons: 10_000, media: 5_000 });
  });

  it("Log 用完只是暫停記錄、不影響功能：最多到「注意」，不熔斷、不暫停工作（2026-12-01）", () => {
    const rows = usageRows({ log_mb: 499 });
    const log = rows.find((r) => r.key === "log_mb");
    expect(log?.level).toBe("warn");
    expect(breakGroups(rows)).toEqual([]);
    expect(usageRows({ log_mb: 410 }).find((r) => r.key === "log_mb")?.level).toBe("warn");
    expect(usageRows({ log_mb: 100 }).find((r) => r.key === "log_mb")?.level).toBe("ok");
  });
});

describe("用量：文字", () => {
  it("/status 摘要：正常時寫最高的一項，熔斷時寫暫停了什麼", () => {
    expect(usageSummaryLine(usageRows({ do_rows_read: 600_000 }), AT)).toBe("用量：正常（最高 資料庫讀取 12%）・詳細：/usage");
    expect(usageSummaryLine(usageRows({ ai_neurons: 8_500 }), AT)).toBe("用量：注意（最高 Workers AI 85%）・詳細：/usage");
    expect(usageSummaryLine(usageRows({ do_rows_read: 4_800_000 }), AT)).toBe(
      "用量：緊急模式（資料庫讀取 96%），暫停補讀、自動分類（含讀影片與圖片）、進度條更新、匯出到 Obsidian，12/01 08:00（UTC+8） 恢復・詳細：/usage");
  });

  it("手動暫停：/status、/usage 摘要與明細都寫明；資料庫類也自動熔斷時以自動熔斷為準", () => {
    const calm = usageRows({ do_rows_read: 600_000 });
    const text = "手動暫停中，暫停補讀、自動分類（含讀影片與圖片）、進度條更新、匯出到 Obsidian，12/01 08:00（UTC+8） 恢復（傳 /resume 提早恢復）";
    expect(usageSummaryLine(calm, AT, true)).toBe(`用量：${text}・詳細：/usage`);
    expect(usageSummaryText({ rows: calm, vault: null, at: AT, manualPause: true })).toContain(`狀態：${text}`);
    expect(usageCloudflareText({ rows: calm, vault: null, at: AT, manualPause: true })).toContain(`狀態：${text}`);
    expect(usageSummaryLine(usageRows({ ai_neurons: 9_600 }), AT, true)).toContain("手動暫停中");
    expect(usageSummaryLine(usageRows({ do_rows_read: 4_800_000 }), AT, true)).toContain("用量：緊急模式");
  });

  it("管理畫面的背景工作狀態：照常、手動暫停、自動暫停", () => {
    const calm = usageRows({});
    const broken = usageRows({ do_rows_read: 4_800_000 });
    expect(pauseView(calm, AT, false)).toEqual({ manual: false, text: "照常進行" });
    expect(pauseView(calm, AT, true)).toEqual({ manual: true, text: "手動暫停中，12/01 08:00（UTC+8） 恢復" });
    expect(pauseView(broken, AT, false)).toEqual({ manual: false, text: "用量到 95%，部分工作自動暫停中" });
  });

  it("熔斷的組別：資料庫類、Workers AI、抽畫面各自分開", () => {
    expect(breakGroups(usageRows({ do_rows_read: 4_800_000, media: 4_900 }))).toEqual(["core", "media"]);
    expect(breakGroups(usageRows({ ai_neurons: 9_600 }))).toEqual(["ai"]);
  });

  // 階段 (e) 第 3 步：分類呼叫開 5 分鐘 prompt caching，/usage 看得到命中（ADR 0005）。
  it("/usage claude：列出本月 Claude 呼叫的快取命中次數", () => {
    const cache = { calls: 20, hits: 15, readTokens: 18_000 };
    const text = usageClaudeText({ rows: [], vault: null, at: AT, classify: { spendUsd: 1.2, budgetUsd: 100, hasFree: true, cache } });
    expect(text).toContain("Claude 提示快取：本月 20 次呼叫，命中 15 次（75%），讀取 1.8 萬 tokens");
    const none = usageClaudeText({ rows: [], vault: null, at: AT,
      classify: { spendUsd: 0, budgetUsd: 100, hasFree: true, cache: { calls: 0, hits: 0, readTokens: 0 } } });
    expect(none).toContain("Claude 提示快取：本月還沒有 Claude 呼叫");
  });

  it("/usage cloudflare：每日與每月分開列，估算的標「約」，最後寫狀態", () => {
    const text = usageCloudflareText({ rows: usageRows({ do_rows_read: 123_456, ai_neurons: 9_700 }), vault: null, at: AT });
    // 每一項的進度條放在行首（#148）。
    expect(text).toContain("每日（下次重置：12/01 08:00（UTC+8））\n░░░░░░░░░░ 資料庫讀取 2%（12.3 萬／500 萬 列）");
    expect(text).toContain("█████████░ Workers AI 97%（約 9,700／1.0 萬 Neurons）（已熔斷）");
    expect(text).toContain("每月（下次重置：12/01 08:00（UTC+8））\n░░░░░░░░░░ 影片抽畫面 0%（約 0／5,000 次）");
    expect(text).toContain("R2：沒有開啟匯出");
    expect(text).toContain("狀態：緊急模式：只收件與回覆，暫停補讀、自動分類（含讀影片與圖片）");
  });

  it("通知寫出百分比、暫停什麼、何時恢復", () => {
    const [read] = usageRows({ do_rows_read: 4_100_000 });
    expect(warnNotice(read, AT)).toBe("Gleaner 用量提醒：資料庫讀取已用 82%（410 萬／500 萬 列），12/01 08:00（UTC+8） 重置。傳 /usage 查看。");
    const [broken] = usageRows({ do_rows_read: 4_800_000 });
    expect(breakNotice(broken, AT)).toBe("Gleaner 用量已達 96%（資料庫讀取）。接下來只收件與回覆，暫停：補讀、自動分類（含讀影片與圖片）、" +
      "進度條更新、匯出到 Obsidian。12/01 08:00（UTC+8） 自動恢復。傳 /usage 查看。");
    expect(recoverNotice(read)).toBe("Gleaner 用量已重置：資料庫讀取恢復正常，暫停的工作已恢復。");
  });

  it("熔斷中傳 /export：回覆寫明匯出暫停", () => {
    expect(exportExtra({ usageBreak: true, resumeAt: "12/01 08:00（UTC+8）" })).toBe("用量緊急模式中：匯出暫停，12/01 08:00（UTC+8） 自動恢復（傳 /usage 查看）。");
    expect(exportExtra({})).toBe("");
  });
});

describe("/usage 取不到匯出服務時（#148）", () => {
  it("摘要與 Cloudflare 明細說明暫時取不到，和「沒有開啟匯出」分開", () => {
    const summary = usageSummaryText({ rows: usageRows({}), vault: null, vaultMissing: true, at: AT });
    expect(summary).toContain("（這次沒取到匯出服務的用量，R2 沒有列入）");
    const cf = usageCloudflareText({ rows: usageRows({}), vault: null, vaultMissing: true, at: AT });
    expect(cf).toContain("R2：暫時取不到匯出服務的用量");
    expect(cf).not.toContain("沒有開啟匯出");
    expect(usageCloudflareText({ rows: usageRows({}), vault: null, at: AT })).toContain("R2：沒有開啟匯出");
  });
});

describe("/usage 摘要（#116：第一頁只放摘要，明細放按鈕）", () => {
  const vault = { usage: { puts: 60_000, putLimit: 100_000, storedBytes: 1e9, storageLimit: 8e9, paused: null } };

  it("文字進度條：10 格，每 10% 一格，和 /backfill、/export 一樣用 █（#148）", () => {
    expect(usageBar(41)).toBe("████░░░░░░ 41%");
    expect(usageBar(0)).toBe("░░░░░░░░░░ 0%");
    expect(usageBar(130)).toBe("██████████ 130%");
  });

  it("摘要：一行狀態、永遠列出最高的 3 項（加進度條，含 R2）、其餘一行、本月 Claude 也有進度條與換月日（#148）", () => {
    const text = usageSummaryText({ rows: usageRows({ worker_requests: 52_000, ai_neurons: 8_500, do_rows_read: 100 }), vault, at: AT,
      classify: { spendUsd: 12.34, budgetUsd: 100, hasFree: true, resetLabel: "12/20" } });
    const lines = text.split("\n");
    expect(lines.slice(0, 7)).toEqual([
      "Gleaner 用量摘要",
      "狀態：注意，有額度用到 80% 以上（到 95% 會自動暫停非必要工作）",
      "",
      "Workers AI ████████░░ 85%（注意）",
      "R2 寫入 ██████░░░░ 60%",
      "Worker 請求 █████░░░░░ 52%",
      lines[6],
    ]);
    expect(lines[6]).toMatch(/^其餘 \d+ 項最高 12%$/u);
    expect(lines.slice(7)).toEqual(["", "本月 Claude █░░░░░░░░░ 12%（$12.3／$100，12/20 換月）", "", "明細與歷史：按下面的按鈕"]);
  });

  it("用量都很低時一樣列出最高的 3 項；熔斷時寫暫停了什麼與恢復時間；Claude 到上限時說明", () => {
    const calm = usageSummaryText({ rows: usageRows({ do_rows_read: 100_000 }), vault: null, at: AT,
      classify: { spendUsd: 0.5, budgetUsd: 100, hasFree: true } });
    expect(calm).toContain("狀態：正常，所有工作照常\n\n資料庫讀取 ░░░░░░░░░░ 2%\n");
    expect(calm).toContain("\n本月 Claude ░░░░░░░░░░ 0%（$0.50／$100）");
    expect(calm).not.toContain("50% 以下");
    const broken = usageSummaryText({ rows: usageRows({ do_rows_read: 4_800_000 }), vault: null, at: AT,
      classify: { spendUsd: 100, budgetUsd: 100, hasFree: false } });
    expect(broken).toContain("狀態：緊急模式，只收件與回覆；暫停補讀、自動分類（含讀影片與圖片）、進度條更新、匯出到 Obsidian，"
      + "12/01 08:00（UTC+8） 恢復");
    expect(broken).toContain("資料庫讀取 █████████░ 96%（已熔斷）");
    expect(broken).toContain("本月 Claude ██████████ 100%（$100／$100）（已到上限，本月停止自動分類）");
    // 沒開自動分類：不寫 Claude 那一行。
    expect(usageSummaryText({ rows: usageRows({}), vault: null, at: AT })).not.toContain("Claude");
  });

  it("明細頁也有進度條（#148）：Cloudflare 每一項（含 R2）行首一條，Claude 明細一條總預算；沒開自動分類時說明", () => {
    const cf = usageCloudflareText({ rows: usageRows({ worker_requests: 52_000 }), vault, at: AT });
    expect(cf.split("\n")[0]).toBe("Cloudflare 用量明細");
    expect(cf).toContain("█████░░░░░ Worker 請求 52%（約 5.2 萬／10.0 萬 次）");
    expect(cf).toContain("██████░░░░ R2 寫入 60%（Gleaner 自訂上限：6.0 萬／10.0 萬 次）");
    expect(cf).toContain("█░░░░░░░░░ R2 儲存 12%（Gleaner 自訂上限：約 1.0 GB／8.0 GB）");
    expect(cf).not.toContain("Claude");
    const claude = usageClaudeText({ rows: [], vault: null, at: AT,
      classify: { spendUsd: 1, budgetUsd: 100, hasFree: true, resetLabel: "12/20" } });
    expect(claude.split("\n").slice(0, 2)).toEqual(["Claude 用量明細", "本月 Claude ░░░░░░░░░░ 1%（$1.00／$100，12/20 換月）"]);
    expect(claude).not.toContain("Exa");
    // 有設定 Exa 時列出本月讀了幾篇（#140）。
    expect(usageClaudeText({ rows: [], vault: null, at: AT, classify: { spendUsd: 1, budgetUsd: 100, hasFree: true, exaPages: 7 } }))
      .toContain("Exa（讀不到的網站、YouTube 字幕、Threads 全文）：本月 7 篇，約 US$0.007（免費方案每月 US$10）");
    expect(usageClaudeText({ rows: [], vault: null, at: AT })).toBe("Claude 用量明細\n自動分類沒有開啟，沒有 Claude 費用。");
  });
});

describe("Log 資料量估算（2026-12-01 Workers Logs 改成依資料量計算）", () => {
  it("每行 log 與每次請求（Cloudflare 自動記的呼叫紀錄）各估 LOG_EVENT_MB", async () => {
    const { LOG_EVENT_MB, UsageMeter } = await import("../src/usage-meter.ts");
    const { log, takeLogCount } = await import("../src/log.ts");
    takeLogCount();
    const fakeSql = { exec: () => ({ rowsRead: 0, rowsWritten: 0, toArray: () => [], one: () => ({}) }) } as unknown as SqlStorage; // 只用到 exec
    expect(LOG_EVENT_MB).toBeGreaterThan(0);
    const meter2 = new UsageMeter(fakeSql);
    meter2.add("worker_requests", 2);
    meter2.request(0);
    log("INFO", "test_line");
    meter2.settle();
    expect(meter2.pendingLogMb(takeLogCount())).toBeCloseTo(4 * LOG_EVENT_MB, 10);
  });
});

describe("資料庫讀取依查詢分項（2026-12-08 使用者同意）", () => {
  it("同一種查詢（空白不同、參數不同）合在一起；累積滿門檻才記成一項，沒滿的留在記憶體", async () => {
    const { UsageMeter } = await import("../src/usage-meter.ts");
    const { SQL_READ_FLUSH, SQL_READ_PREFIX, sqlFingerprint } = await import("../src/core/usage.ts");
    expect(sqlFingerprint("SELECT *\n   FROM events  WHERE id = ?")).toBe("SELECT * FROM events WHERE id = ?");
    expect(sqlFingerprint(`SELECT ${"x".repeat(300)}`).length).toBeLessThanOrEqual(120);
    let reads = 0;
    const fakeSql = { exec: () => ({ rowsRead: reads, rowsWritten: 0, toArray: () => [], one: () => ({}) }) } as unknown as SqlStorage;
    const meter = new UsageMeter(fakeSql);
    reads = SQL_READ_FLUSH - 1;
    meter.sql.exec("SELECT * FROM events WHERE id = ?", 1);
    reads = 5;
    meter.sql.exec("SELECT  *  FROM events WHERE id = ?", 2);
    meter.sql.exec("SELECT 1");
    meter.settle();
    const key = `${SQL_READ_PREFIX}SELECT * FROM events WHERE id = ?`;
    expect(meter.pending.get(key)).toBe(SQL_READ_FLUSH + 4);
    expect(meter.pending.get(`${SQL_READ_PREFIX}SELECT 1`)).toBeUndefined();
    expect(meter.pending.get("do_rows_read")).toBe(SQL_READ_FLUSH + 9);
    // 沒滿門檻的查詢下次繼續累加。
    reads = SQL_READ_FLUSH;
    meter.sql.exec("SELECT 1");
    meter.settle();
    expect(meter.pending.get(`${SQL_READ_PREFIX}SELECT 1`)).toBe(SQL_READ_FLUSH + 5);
  });

  it("/usage 某天或某月列出讀取最多的查詢（兩個 Durable Object 合計，最多 5 個）", async () => {
    const { SQL_READ_PREFIX, usageDetailText } = await import("../src/core/usage.ts");
    const rows = [
      { period: "2026-12-08", metric: "do_rows_read", amount: 1_000_000 },
      ...Array.from({ length: 7 }, (_, i) => ({ period: "2026-12-08", metric: `${SQL_READ_PREFIX}SELECT q${i}`, amount: (i + 1) * 10_000 })),
      { period: "2026-12-08", metric: `${SQL_READ_PREFIX}SELECT q0`, amount: 100_000 },
    ];
    const text = usageDetailText({ rows, period: "2026-12-08" });
    expect(text).toContain("讀取最多的查詢（每種累積滿 2,000 列才記一次，數字偏少）");
    expect(text).toContain("1. 11.0 萬 列（11%）：SELECT q0");
    expect(text).toContain("2. 7.0 萬 列（7%）：SELECT q6");
    expect(text).not.toContain("SELECT q1");
    expect(usageDetailText({ rows, period: "2026-12" })).toContain("1. 11.0 萬 列（11%）：SELECT q0");
    expect(usageDetailText({ rows: rows.slice(0, 1), period: "2026-12-08" })).not.toContain("讀取最多的查詢");
  });
});
