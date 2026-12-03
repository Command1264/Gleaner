// 每月 Claude 預算的換月日（#151）：可以設定成 API 額度的入帳日（例如每月 20 日），不一定是每月 1 日。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { budgetPeriod, budgetResetAt, budgetResetDayFromEnv } from "../src/inbox/governor.ts";

const at = (iso: string): number => Date.parse(iso) / 1000;

describe("預算週期", () => {
  it("換月日預設 1 日；設定 1～28 才採用，其他值用 1", () => {
    expect(budgetResetDayFromEnv({})).toBe(1);
    expect(budgetResetDayFromEnv({ GLEANER_BUDGET_RESET_DAY: "20" })).toBe(20);
    for (const bad of ["0", "29", "31", "abc", "1.5", "-3"]) expect(budgetResetDayFromEnv({ GLEANER_BUDGET_RESET_DAY: bad })).toBe(1);
  });

  it("每月 1 日換月：週期就是日曆月", () => {
    expect(budgetPeriod(at("2026-12-03T00:00:00Z"), 1)).toBe(202612);
    expect(budgetResetAt(at("2026-12-03T00:00:00Z"), 1)).toBe(at("2027-01-01T00:00:00Z"));
  });

  it("每月 20 日換月：20 日以前還算上一個週期，20 日 00:00（UTC）起換到新週期", () => {
    expect(budgetPeriod(at("2026-12-03T00:00:00Z"), 20)).toBe(202611);
    expect(budgetPeriod(at("2026-12-19T23:59:59Z"), 20)).toBe(202611);
    expect(budgetPeriod(at("2026-12-20T00:00:00Z"), 20)).toBe(202612);
    expect(budgetResetAt(at("2026-12-03T00:00:00Z"), 20)).toBe(at("2026-12-20T00:00:00Z"));
    expect(budgetResetAt(at("2026-12-25T00:00:00Z"), 20)).toBe(at("2027-01-20T00:00:00Z"));
    // 跨年：1 月 5 日還在前一年 12 月 20 日開始的週期。
    expect(budgetPeriod(at("2027-01-05T00:00:00Z"), 20)).toBe(202612);
  });

  it("InboxDO 的本月花費依換月日歸零", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => {
      const clock = { now: at("2026-12-19T12:00:00Z") };
      instance.clock = () => clock.now;
      instance.budgetResetDay = 20;
      // 花費只在分類開啟時記（換月歸零也是）。
      instance.classifier = { name: "fake", classify: async () => ({ raw: {}, costUsd: 0 }) };
      instance.governor.addSpend(3);
      instance.meter.flush(clock.now); // 每次 alarm 結束都會寫入每天的紀錄
      expect(instance.governor.monthSpend()).toBe(3);
      clock.now = at("2026-12-20T00:00:01Z");
      expect(instance.governor.monthSpend()).toBe(0);
      expect(instance.governor.budgetResetAt()).toBe(at("2027-01-20T00:00:00Z"));
    });
  });
});

describe("本期花費由每天的紀錄加總，換月日改了就重新計算（#151 後續）", () => {
  const setup = async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const clock = { now: at("2026-12-02T12:00:00Z") };
    await runInDurableObject(stub, (instance) => {
      instance.clock = () => clock.now;
      instance.budgetResetDay = 1;
      instance.classifier = { name: "fake", classify: async () => ({ raw: {}, costUsd: 0 }) };
    });
    const spend = (iso: string, usd: number, kind: "classify" | "organize" = "classify") =>
      runInDurableObject(stub, (instance) => {
        clock.now = at(iso);
        instance.governor.addSpend(usd, kind);
        instance.meter.flush(clock.now);
      });
    const read = (day: number) => runInDurableObject(stub, (instance) => {
      instance.budgetResetDay = day;
      return { total: instance.governor.monthSpend(), organize: instance.governor.organizeSpend() };
    });
    return { stub, clock, spend, read };
  };

  it("換月日從 1 日改成 20 日或 5 日：依每天的紀錄重算這一期的花費", async () => {
    const t = await setup();
    await t.spend("2026-12-02T12:00:00Z", 2);
    await t.spend("2026-12-10T12:00:00Z", 3, "organize");
    await t.spend("2026-12-21T12:00:00Z", 5);
    expect(await t.read(1)).toEqual({ total: 10, organize: 3 });
    expect(await t.read(20)).toEqual({ total: 5, organize: 0 });
    expect(await t.read(5)).toEqual({ total: 8, organize: 3 });
  });

  it("換期後接著記花費：不重複計算剛記下的那一筆", async () => {
    const t = await setup();
    await t.spend("2026-12-02T12:00:00Z", 2);
    await t.read(20);
    await t.spend("2026-12-21T12:00:00Z", 5);
    await t.spend("2026-12-22T12:00:00Z", 1);
    expect(await t.read(20)).toEqual({ total: 6, organize: 0 });
  });

  it("舊版只記一個數字（spend_month 是日曆月）：改用 20 日後，從每天的紀錄補算這一期已經花的", async () => {
    const t = await setup();
    await t.spend("2026-12-02T12:00:00Z", 1);
    await t.spend("2026-12-03T01:00:00Z", 2);
    // 模擬舊版留下的計數：12 月花了 7（含紀錄以前的部分）。
    await runInDurableObject(t.stub, (instance) => {
      instance.store.setMeta("spend_month", 202612);
      instance.store.setMeta("spend_usd", 7);
    });
    expect(await t.read(20)).toEqual({ total: 3, organize: 0 });
  });
});
