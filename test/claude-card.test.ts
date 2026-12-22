// 管理畫面「Claude 本月花費」與「其他服務」卡片的內容（#123）。
import { describe, expect, it } from "vitest";
import { claudeCard } from "../src/core/claude-card.ts";
import type { ClassifyUsage } from "../src/core/usage.ts";

const FULL: ClassifyUsage = {
  spendUsd: 9.44, budgetUsd: 50, hasFree: true, organizeUsd: 5.48, auditUsd: 0.84, exaPages: 48, geminiVideos: 3,
  cache: { calls: 465, hits: 376, readTokens: 1_900_000 },
  cacheByKind: {
    classify: { calls: 312, hits: 268, readTokens: 1_100_000, writeTokens: 200_000, savedUsd: 0.9 },
    organize: { calls: 120, hits: 86, readTokens: 620_000, writeTokens: 240_000, savedUsd: 1.5 },
    audit: { calls: 33, hits: 22, readTokens: 180_000, writeTokens: 60_000, savedUsd: 0.2 },
  },
};

describe("claudeCard", () => {
  it("三項花費加起來是總額，橫條長度是占總花費的比例", () => {
    const { spend, note } = claudeCard(FULL);
    expect(spend.map((r) => [r.label, r.value])).toEqual([["分類", "US$3.12"], ["整理", "US$5.48"], ["稽核", "US$0.84"]]);
    expect(spend.map((r) => Math.round(r.share))).toEqual([33, 58, 9]);
    expect(note).toBe("");
  });

  it("快取：平常看得到命中率與省下的金額，明細保留每項與合計的次數、tokens", () => {
    const { cacheSummary, cacheRows } = claudeCard(FULL);
    expect(cacheSummary).toBe("命中 80%・省下 US$2.60");
    expect(cacheRows[0]).toEqual({ label: "分類", calls: "312", hit: "85%", read: "110 萬", write: "20.0 萬", saved: "$0.90" });
    expect(cacheRows[3]).toEqual({ label: "合計", calls: "465", hit: "80%", read: "190 萬", write: "50.0 萬", saved: "$2.60" });
  });

  it("快取反而多花時寫明，不寫成省下", () => {
    const audit = { ...FULL.cacheByKind!.audit, savedUsd: -3 };
    const card = claudeCard({ ...FULL, cacheByKind: { ...FULL.cacheByKind!, audit } });
    expect(card.cacheSummary).toBe("命中 80%・多花 US$0.60");
    expect(card.cacheRows[2].saved).toBe("-$3.00");
  });

  it("到上限時說明本月怎麼處理", () => {
    expect(claudeCard({ ...FULL, spendUsd: 50 }).note).toBe("已到上限，本月改用免費模型分類");
    expect(claudeCard({ ...FULL, spendUsd: 50, hasFree: false }).note).toBe("已到上限，本月停止自動分類");
  });

  it("Exa 與 Gemini 列在其他服務；沒有設定時寫「未設定」", () => {
    expect(claudeCard(FULL).services.map((s) => s.value)).toEqual(["48 篇・US$0.05 / US$10.00", "3 支・免費"]);
    expect(claudeCard({ spendUsd: 0, budgetUsd: 50, hasFree: true }).services.map((s) => s.value)).toEqual(["未設定", "未設定"]);
  });

  it("還沒載入、沒開自動分類、沒開自動整理、本月還沒花費：列數都一樣", () => {
    const loading = claudeCard(null, false);
    const off = claudeCard(null);
    const fresh = claudeCard({ spendUsd: 0, budgetUsd: 50, hasFree: true, cache: { calls: 0, hits: 0, readTokens: 0 } });
    for (const card of [loading, off, fresh, claudeCard(FULL)]) {
      expect([card.spend.length, card.cacheRows.length, card.services.length]).toEqual([3, 4, 2]);
    }
    expect(loading.note).toBe("");
    expect(off.note).toBe("自動分類沒有開啟，沒有 Claude 費用。");
    expect(fresh.spend.map((r) => [r.value, r.share])).toEqual([["US$0.00", 0], ["未開啟", 0], ["US$0.00", 0]]);
    expect(fresh.cacheSummary).toBe("本月還沒有呼叫");
  });
});
