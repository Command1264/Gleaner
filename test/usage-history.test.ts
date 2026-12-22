// 用量歷史（2026-12-02 使用者要求）：/usage 列出的項目每天一列存在 usage 表、保留 400 天；
// Claude 費用與提示快取分開記分類與整理，含寫入的 tokens 與省下的金額。/usage 歷史 看摘要，/usage 2026-11 看明細。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { HISTORY_KEYS, HISTORY_RETENTION_DAYS, mergeHistory, usageCloudflareText, usageDetailText, usageHistoryText, usageQuery,
  usageClaudeText }
  from "../src/core/usage.ts";
import type { UsageHistoryRow } from "../src/core/usage.ts";
import { Governor } from "../src/inbox/governor.ts";
import type { InboxHost } from "../src/inbox/host.ts";
import { chargedCaches } from "../src/llm.ts";
import type { VaultDO } from "../src/vault-do.ts";

const NOW = Date.UTC(2026, 11, 2, 10) / 1000; // 2026-12-02 10:00 UTC
const AT = { now: NOW, timeZone: "Asia/Taipei" };
const row = (period: string, metric: string, amount: number): UsageHistoryRow => ({ period, metric, amount });

describe("/usage 的參數", () => {
  it("沒有參數是本期用量；「歷史」看摘要；年月或日期看明細；其他照本期", () => {
    expect(usageQuery("/usage")).toEqual({ kind: "now" });
    expect(usageQuery("/usage@GleanerBot 歷史")).toEqual({ kind: "history" });
    expect(usageQuery("/usage history")).toEqual({ kind: "history" });
    expect(usageQuery("/usage 2026-11")).toEqual({ kind: "detail", period: "2026-11" });
    expect(usageQuery("/usage 2026-11-30")).toEqual({ kind: "detail", period: "2026-11-30" });
    expect(usageQuery("/usage 2026-13")).toEqual({ kind: "now" });
    expect(usageQuery("/usage 2026-02-30")).toEqual({ kind: "now" });
    expect(usageQuery("/usage 隨便")).toEqual({ kind: "now" });
  });
});

describe("用量歷史的文字", () => {
  const rows = [
    row("2026-12-01", "do_rows_written", 12_000), row("2026-12-01", "do_rows_read", 300_000),
    row("2026-12-01", HISTORY_KEYS.spend("classify"), 0.6), row("2026-12-01", HISTORY_KEYS.spend("organize"), 0.25),
    row("2026-12-01", HISTORY_KEYS.calls("classify"), 20), row("2026-12-01", HISTORY_KEYS.hits("classify"), 15),
    row("2026-12-02", "ai_neurons", 2_000),
    row("2026-11-30", "do_rows_read", 4_800_000), row("2026-11-29", "do_rows_read", 100_000),
    row("2026-11", "media", 12), row("2026-11-30", HISTORY_KEYS.r2Puts, 30), row("2026-11-29", HISTORY_KEYS.r2Puts, 4),
    row("2026-11-29", HISTORY_KEYS.r2StoredMb, 4.5), row("2026-11-30", HISTORY_KEYS.r2StoredMb, 5),
    row("2026-11-30", HISTORY_KEYS.spend("classify"), 10), row("2026-11-30", HISTORY_KEYS.spend("organize"), 2.3),
    row("2026-11-30", HISTORY_KEYS.calls("classify"), 20), row("2026-11-30", HISTORY_KEYS.hits("classify"), 15),
    row("2026-11-30", HISTORY_KEYS.read("classify"), 18_000), row("2026-11-30", HISTORY_KEYS.write("classify"), 4_000),
    row("2026-11-30", HISTORY_KEYS.saved("classify"), 0.03),
    row("2026-11-30", HISTORY_KEYS.calls("organize"), 4), row("2026-11-30", HISTORY_KEYS.hits("organize"), 1),
    row("2026-11-30", HISTORY_KEYS.read("organize"), 3_000), row("2026-11-30", HISTORY_KEYS.write("organize"), 9_000),
    row("2026-11-30", HISTORY_KEYS.saved("organize"), -0.02),
  ];

  it("/usage 歷史的換日時間依設定的時區，不寫死台灣時間（#139）", () => {
    expect(usageHistoryText({ rows, at: AT })).toContain("（日期是 UTC，當地時間每天 08:00（UTC+8）換日；");
    const tokyo = usageHistoryText({ rows, at: { ...AT, timeZone: "Asia/Tokyo" } });
    expect(tokyo).toContain("當地時間每天 09:00（UTC+9）換日");
    expect(tokyo).not.toContain("台灣");
  });

  it("/usage 歷史：最近 7 天每天一行、最近 12 個月每月一行，最後提示怎麼看明細", () => {
    const text = usageHistoryText({ rows, at: AT });
    expect(text).toContain("Gleaner 用量歷史");
    expect(text).toContain("12/02（今天）：最高 Workers AI 20%");
    expect(text).toContain("12/01：最高 資料庫寫入 12%・Claude US$0.85・快取命中 15／20 次");
    expect(text).toContain("11/30：最高 資料庫讀取 96%");
    expect(text).toContain("11/26：沒有紀錄");
    expect(text).toContain("2026-11：最高單日 資料庫讀取 96%（11/30）・Claude US$12.30・快取命中 16／24 次、省下約 US$0.01");
    expect(text).toContain("2026-12：最高單日 Workers AI 20%（12/02）・Claude US$0.85・快取命中 15／20 次");
    expect(text).not.toContain("2026-10");
    expect(text).toContain("/usage 2026-11");
    expect(text.length).toBeLessThan(4096); // Telegram 單則上限
  });

  it("/usage 年月：每日上限的項目寫合計與最高單日，每月的項目照上限，R2 與 Claude 分開列", () => {
    const text = usageDetailText({ rows, period: "2026-11" });
    expect(text).toContain("Gleaner 用量明細：2026-11");
    expect(text).toContain("資料庫讀取：合計 490 萬 列；最高單日 480 萬 列（96%，11/30）");
    expect(text).toContain("░░░░░░░░░░ 影片抽畫面 0%（約 12／5,000 次）");
    expect(text).toContain("R2 寫入：34 次");
    expect(text).toContain("R2 儲存：約 5.0 MB（11/30 的紀錄）");
    expect(text).toContain("Claude 費用：約 US$12.30（分類 US$10.00、整理 US$2.30）");
    expect(text).toContain("提示快取（分類）：20 次呼叫，命中 15 次（75%），讀取 1.8 萬、寫入 4,000 tokens，省下約 US$0.03");
    expect(text).toContain("提示快取（整理）：4 次呼叫，命中 1 次（25%），讀取 3,000、寫入 9,000 tokens，多花約 US$0.02");
  });

  it("/usage 日期：每日上限的項目寫用量與百分比；沒有紀錄就說明保留期", () => {
    const text = usageDetailText({ rows, period: "2026-11-30" });
    expect(text).toContain("Gleaner 用量明細：2026-11-30");
    expect(text).toContain("█████████░ 資料庫讀取 96%（480 萬／500 萬 列）");
    expect(text).toContain("░░░░░░░░░░ Durable Object 請求 0%（約 0／10.0 萬 次）");
    expect(text).not.toContain("影片抽畫面");
    expect(text).toContain("R2 寫入：30 次");
    expect(usageDetailText({ rows: [], period: "2025-01" })).toContain(`沒有這段期間的紀錄（用量歷史保留 ${HISTORY_RETENTION_DAYS} 天）`);
  });

  it("兩個 Durable Object 的歷史相加", () => {
    expect(mergeHistory([row("2026-11-30", "do_rows_read", 1)], [row("2026-11-30", "do_rows_read", 2), row("2026-11", "media", 1)]))
      .toEqual([row("2026-11-30", "do_rows_read", 3), row("2026-11", "media", 1)]);
  });

  it("/usage claude：快取分開列出分類與整理", () => {
    const cache = { calls: 24, hits: 16, readTokens: 21_000 };
    const byKind = {
      classify: { calls: 20, hits: 15, readTokens: 18_000, writeTokens: 4_000, savedUsd: 0.03 },
      organize: { calls: 4, hits: 1, readTokens: 3_000, writeTokens: 9_000, savedUsd: -0.02 },
      audit: { calls: 0, hits: 0, readTokens: 0, writeTokens: 0, savedUsd: 0 },
    };
    const text = usageClaudeText({ rows: [], vault: null, at: AT,
      classify: { spendUsd: 12.3, budgetUsd: 100, hasFree: true, cache, cacheByKind: byKind, organizeUsd: 2.3 } });
    expect(text).toContain("Claude 提示快取：本月 24 次呼叫，命中 16 次（66%），讀取 2.1 萬 tokens");
    expect(text).toContain("・分類：20 次呼叫，命中 15 次（75%），讀取 1.8 萬、寫入 4,000 tokens，省下約 US$0.03");
    expect(text).toContain("・整理：4 次呼叫，命中 1 次（25%），讀取 3,000、寫入 9,000 tokens，多花約 US$0.02");
  });
});

describe("用量歷史的記錄", () => {
  let n = 0;
  const inVault = <T>(fn: (vault: VaultDO) => T | Promise<T>) =>
    runInDurableObject(env.VAULT.get(env.VAULT.idFromName(`history-${n++}`)), fn);

  it(`保留 ${HISTORY_RETENTION_DAYS} 天：更早的月份才刪`, async () => {
    await inVault((vault) => {
      const { meter } = vault;
      const day = 86_400;
      meter.sql.exec("INSERT INTO usage (period, metric, amount) VALUES ('2025-10-31', 'x', 1), ('2025-10', 'media', 1), " +
        "('2025-11-01', 'x', 1), ('2025-11', 'media', 1)");
      meter.prunedDay = undefined;
      meter.flush(Date.UTC(2025, 10, 1) / 1000 + HISTORY_RETENTION_DAYS * day);
      const kept = meter.sql.exec<{ period: string }>("SELECT period FROM usage WHERE metric IN ('x', 'media') ORDER BY period").toArray().map((r) => r.period);
      expect(kept).toEqual(["2025-11", "2025-11-01"]);
    });
  });

  it("快照項目寫最後的值、不累加；歷史包含還沒寫入的部分", async () => {
    await inVault((vault) => {
      const { meter } = vault;
      meter.set(HISTORY_KEYS.r2StoredMb, 3);
      meter.flush(NOW);
      meter.set(HISTORY_KEYS.r2StoredMb, 5);
      meter.flush(NOW);
      meter.add(HISTORY_KEYS.r2Puts, 2);
      meter.set(HISTORY_KEYS.r2StoredMb, 6);
      const history = meter.history("2026-12", "2026-12-99", NOW);
      expect(history.find((r) => r.metric === HISTORY_KEYS.r2StoredMb)?.amount).toBe(6);
      expect(history.find((r) => r.metric === HISTORY_KEYS.r2Puts)?.amount).toBe(2);
      expect(meter.history("2026-11", "2026-11-99", NOW)).toEqual([]);
      // 快照與歷史項目不影響熔斷用的本期用量。
      expect(Object.keys(meter.totals(NOW))).not.toContain(HISTORY_KEYS.r2StoredMb);
    });
  });

  it("VaultDO 每次寫進 R2 記一次 r2_puts，已存大小記成快照；RPC usageHistory 取回", async () => {
    await inVault((vault) => {
      Object.assign(vault, { clock: () => NOW });
      vault.meter.add(HISTORY_KEYS.r2Puts, 0); // 沒寫入時沒有這一項
      vault.storedBytes();
      const rows = vault.usageHistory("2026-12", "2026-12-99");
      expect(rows.find((r) => r.metric === HISTORY_KEYS.r2StoredMb)).toEqual(row("2026-12-02", HISTORY_KEYS.r2StoredMb, 0));
    });
  });
});

describe("失敗但已計費的 Claude 呼叫", () => {
  it("錯誤帶出的快取用量：單次呼叫的 cache，或模型順序裡先失敗的 failedCaches", () => {
    const one = { read: 10, write: 0, savedUsd: 0.001 };
    expect(chargedCaches(Object.assign(new Error("model_refusal"), { costUsd: 0.1, cache: one }))).toEqual([one]);
    expect(chargedCaches(Object.assign(new Error("model_unavailable"), { costUsd: 0.1, failedCaches: [one, one] }))).toEqual([one, one]);
    expect(chargedCaches(new Error("x"))).toEqual([]);
    expect(chargedCaches(null)).toEqual([]);
  });
});

describe("governor：Claude 花費與快取分開記分類與整理", () => {
  const fakeHost = () => {
    const meta = new Map<string, string>([["spend_month", "202612@1"]]);
    const added: Record<string, number> = {};
    const meter = { add: (k: string, v: number) => { if (v) added[k] = (added[k] ?? 0) + v; },
      history: () => Object.entries(added).map(([metric, amount]) => ({ period: "2026-12-02", metric, amount })) };
    const host = { clock: () => NOW, classifier: { name: "m" }, meter, budgetResetDay: 1,
      store: { meta: (k: string) => Number(meta.get(k) ?? 0), metaText: (k: string) => meta.get(k) ?? "",
        setMeta: (k: string, v: unknown) => meta.set(k, String(v)) } };
    return { governor: new Governor(host as unknown as InboxHost), added };
  };

  it("每次呼叫記花費、呼叫次數、命中、讀取與寫入的 tokens、省下的金額；Workers AI 不算", () => {
    const { governor, added } = fakeHost();
    governor.addSpend(0.5);
    governor.addSpend(0.2, "organize");
    governor.addCache({ read: 1000, write: 0, savedUsd: 0.002 });
    governor.addCache({ read: 0, write: 3000, savedUsd: -0.006 }, "organize");
    governor.addCache(undefined);
    expect(added).toEqual({ claude_classify_usd: 0.5, claude_organize_usd: 0.2,
      cache_classify_calls: 1, cache_classify_hits: 1, cache_classify_read_tokens: 1000, cache_classify_saved_usd: 0.002,
      cache_organize_calls: 1, cache_organize_write_tokens: 3000, cache_organize_saved_usd: -0.006 });
    expect(governor.cacheByKind()).toEqual({
      classify: { calls: 1, hits: 1, readTokens: 1000, writeTokens: 0, savedUsd: 0.002 },
      organize: { calls: 1, hits: 0, readTokens: 0, writeTokens: 3000, savedUsd: -0.006 },
      audit: { calls: 0, hits: 0, readTokens: 0, writeTokens: 0, savedUsd: 0 } });
  });
});

describe("governor：各用途的快取和花費算同一段期間", () => {
  it("換月日是 20 日時，20 日以前的呼叫不算進本期", () => {
    const now = Date.UTC(2026, 11, 21, 12) / 1000;
    const calls = HISTORY_KEYS.calls("classify");
    const rows = [row("2026-12-19", calls, 400), row("2026-12-20", calls, 90), row("2026-12-21", calls, 10)];
    const host = { clock: () => now, classifier: { name: "m" }, budgetResetDay: 20,
      meter: { history: (from: string, to: string) => rows.filter((r) => r.period >= from && r.period <= to) },
      store: { meta: () => 0, metaText: () => "" } };
    const governor = new Governor(host as unknown as InboxHost);
    expect(governor.cacheByKind().classify.calls).toBe(100);
    expect(governor.cacheStats().calls).toBe(100);
  });
});

describe("/usage 的卡片向量與稽核（#14）", () => {
  it("Claude 明細分開列出稽核的花費；沒有稽核時照舊", () => {
    const text = usageClaudeText({ rows: [], vault: null, at: AT,
      classify: { spendUsd: 3, budgetUsd: 100, hasFree: true, organizeUsd: 1, auditUsd: 0.5 } });
    expect(text).toContain("其中分類 US$1.50、整理 US$1.00、稽核 US$0.50");
    const plain = usageClaudeText({ rows: [], vault: null, at: AT, classify: { spendUsd: 3, budgetUsd: 100, hasFree: true } });
    expect(plain).toContain("Claude 分類費用（Gleaner 自訂上限）：約 US$3.00");
  });

  it("Cloudflare 明細列出已算向量的卡片數與今天算向量的 Neurons", () => {
    const text = usageCloudflareText({ rows: [], at: AT,
      vault: { usage: null, vectors: { cards: 316, done: 300, neuronsToday: 12.4 } } });
    expect(text).toContain("卡片向量：已算 300／316 張；今天約 12 Neurons（已算在 Workers AI 裡）");
  });

  it("期間明細列出算向量的 Neurons 與稽核的花費", () => {
    const rows = [row("2026-11-30", HISTORY_KEYS.embedNeurons, 25), row("2026-11-30", HISTORY_KEYS.spend("audit"), 0.4),
      row("2026-11-30", HISTORY_KEYS.spend("classify"), 1)];
    const text = usageDetailText({ rows, period: "2026-11" });
    expect(text).toContain("卡片向量：約 25 Neurons");
    expect(text).toContain("稽核 US$0.40");
  });
});
