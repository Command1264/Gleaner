// Cloudflare 官方用量（#332）：任一邊到 95% 就熔斷、通知不重複、每日核對。全部不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type OfficialUsage, usageDifferences } from "../src/core/official-usage.ts";
import { periodId, resetAt } from "../src/core/usage.ts";
import { ApiError } from "../src/http.ts";
import { runOfficialUsage } from "../src/official-usage.ts";
import { released } from "../src/rpc.ts";

const NOON = Date.parse("2027-01-15T12:00:00Z") / 1000;
const DAY = "2027-01-15";
const OWNER = 42;
type Totals = Partial<OfficialUsage>;

async function inbox({ now = NOON, vault = null as object | null } = {}) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now };
  const notices: string[] = [];
  const telegram = { token: "t", notify: async (_chat: number, text: string) => { notices.push(text); return 1; } };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { telegram, owner: OWNER, clock: () => clock.now, reader: null, classifier: null, vault });
  });
  return {
    stub, clock, notices,
    own: (metric: string, amount: number, day = periodId("day", clock.now)) => runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
        ON CONFLICT(period, metric) DO UPDATE SET amount = excluded.amount`, day, metric, amount);
    }),
    official: async (totals: Totals, day = DAY) => released(await stub.recordOfficialUsage(day, totals)),
    alarm: () => runInDurableObject(stub, (instance) => instance.alarm()),
    alarmAt: () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm()),
    paused: () => runInDurableObject(stub, (instance) => ["core", "ai"].filter((g) => instance.governor.paused(g))),
    status: () => runInDurableObject(stub, async (instance) => instance.governor.rows()),
  };
}

describe("任一邊到 95% 就熔斷", () => {
  it("只有官方到：暫停、通知一次並寫明來源；之後自己也到不再通知；隔天恢復並通知", async () => {
    const t = await inbox();
    await t.official({ do_rows_read: 4_800_000 });
    expect(await t.alarmAt()).toBe(NOON * 1000);
    await t.alarm();
    expect(await t.paused()).toEqual(["core"]);
    expect(t.notices).toEqual([expect.stringMatching(/^Gleaner 用量已達 96%（資料庫讀取，Cloudflare 官方數字）/u)]);
    await t.own("do_rows_read", 4_900_000);
    await t.official({ do_rows_read: 4_900_000 });
    await t.alarm();
    expect(t.notices).toHaveLength(1);
    t.clock.now = resetAt("day", NOON) + 1;
    await t.alarm();
    expect(await t.paused()).toEqual([]);
    expect(t.notices.at(-1)).toMatch(/^Gleaner 用量已重置：資料庫讀取/u);
  });

  it("只有 Gleaner 自己到：照原本的熔斷，不寫官方", async () => {
    const t = await inbox();
    await t.own("do_rows_read", 4_800_000);
    await t.official({ do_rows_read: 1_000 });
    await t.alarm();
    expect(await t.paused()).toEqual(["core"]);
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]).not.toContain("官方");
  });

  it("兩邊都到：只通知一次", async () => {
    const t = await inbox();
    await t.own("do_rows_read", 4_800_000);
    await t.official({ do_rows_read: 4_850_000 });
    await t.alarm();
    await t.alarm();
    expect(await t.paused()).toEqual(["core"]);
    expect(t.notices).toHaveLength(1);
  });

  it("Workers AI 分開看：只停 AI，不停資料庫類", async () => {
    const t = await inbox();
    await t.official({ do_rows_read: 10 });
    await t.official({ ai_neurons: 9_600 });
    await t.alarm();
    expect(await t.paused()).toEqual(["ai"]);
  });

  it("當天只增不減：之後讀到較小的數字或只讀到其他項目，仍然熔斷", async () => {
    const t = await inbox();
    await t.official({ do_rows_read: 4_800_000 });
    await t.official({ do_rows_read: 100 });
    await t.official({ ai_neurons: 1 });
    await t.alarm();
    expect(await t.paused()).toEqual(["core"]);
  });

  it("前一天查的數字換日後才到：不算進新的一天", async () => {
    const t = await inbox({ now: resetAt("day", NOON) + 2 });
    await t.official({ do_rows_read: 4_900_000 }, DAY);
    await t.alarm();
    expect(await t.paused()).toEqual([]);
    expect(t.notices).toEqual([]);
  });

  it("沒有跨過門檻時不另外叫醒 alarm", async () => {
    const t = await inbox();
    await t.official({ do_rows_read: 1_000 });
    expect(await t.alarmAt()).toBeNull();
  });

  it("官方到 80% 提醒一次；/status 用的列寫官方的百分比", async () => {
    const t = await inbox();
    await t.official({ do_rows_written: 82_000 });
    await t.alarm();
    await t.alarm();
    expect(t.notices).toEqual([expect.stringMatching(/^Gleaner 用量提醒：資料庫寫入（Cloudflare 官方數字）已用 82%/u)]);
    const row = (await t.status()).find((r) => r.key === "do_rows_written");
    expect(row).toMatchObject({ percent: 82, level: "warn", official: true });
  });

  it("官方熔斷也通知 VaultDO，並把官方數字帶過去（VaultDO 自己判斷 Workers AI）", async () => {
    const breaks: number[] = [];
    const sent: unknown[] = [];
    const t = await inbox({ vault: { exchangeUsage: async (_own: unknown, official: unknown) => { sent.push(official); return {}; },
      setUsageBreak: async (until: number) => { breaks.push(until); } } });
    await t.official({ do_rows_read: 4_800_000, ai_neurons: 9_700 });
    await runInDurableObject(t.stub, (instance) => instance.governor.updateBreaks());
    expect(breaks).toEqual([resetAt("day", NOON)]);
    expect(sent.at(-1)).toEqual({ day: DAY, totals: { do_rows_read: 4_800_000, ai_neurons: 9_700 } });
    await runInDurableObject(t.stub, (instance) => { Object.assign(instance, { vault: null }); });
  });

  it("VaultDO 依官方數字暫停匯出與 Workers AI；別天的數字不算", async () => {
    await runInDurableObject(env.VAULT.get(env.VAULT.newUniqueId()), (vault) => {
      Object.assign(vault, { clock: () => NOON });
      vault.exchangeUsage({}, { day: "2027-01-14", totals: { do_rows_read: 4_900_000, ai_neurons: 9_900 } });
      expect([vault.usageBreakUntil(), vault.aiBreak(NOON)]).toEqual([0, false]);
      vault.exchangeUsage({}, { day: DAY, totals: { do_rows_read: 4_900_000, ai_neurons: 9_900 } });
      expect([vault.usageBreakUntil(), vault.aiBreak(NOON)]).toEqual([resetAt("day", NOON), true]);
    });
  });
});

describe("alarm 與 VaultDO 的時間差", () => {
  it("alarm 送通知途中官方才到 95%：結束後馬上再醒來套用，不是只通知", async () => {
    const t = await inbox();
    await t.stub.officialUsageDenied(403);
    const hold = { on: true, entered: false };
    const tick = () => new Promise((r) => setTimeout(r, 5));
    await runInDurableObject(t.stub, (instance) => {
      Object.assign(instance, { telegram: { token: "t", notify: async (_c: number, text: string) => {
        t.notices.push(text); hold.entered = true; while (hold.on) await tick(); return 1; } } });
    });
    const running = t.alarm();
    while (!hold.entered) await tick();
    await t.official({ do_rows_read: 4_800_000 });
    hold.on = false;
    await running;
    expect(await t.alarmAt()).toBe(NOON * 1000);
    await t.alarm();
    expect(await t.paused()).toEqual(["core"]);
    expect(await t.alarmAt()).toBe(resetAt("day", NOON) * 1000);
    expect(t.notices.filter((n) => n.includes("96%"))).toHaveLength(1);
  });

  it("官方跨門檻時 VaultDO 沒回應：用上次的用量，已經觸發的熔斷不解除", async () => {
    const v = { up: true, breaks: [] as number[] };
    const t = await inbox({ vault: { exchangeUsage: async () => { if (!v.up) throw new Error("vault_timeout"); return { do_rows_read: 3_000_000 }; },
      setUsageBreak: async (until: number) => { v.breaks.push(until); } } });
    await t.own("do_rows_read", 1_800_000);
    await t.alarm();
    v.up = false;
    await t.official({ ai_neurons: 8_100 });
    await t.alarm();
    const paused = await t.paused();
    await runInDurableObject(t.stub, (instance) => { Object.assign(instance, { vault: null }); });
    expect(paused).toEqual(["core"]);
    expect(v.breaks).toEqual([resetAt("day", NOON)]);
  });

  it("帶給 VaultDO 失敗：10 分鐘後醒來再帶一次", async () => {
    const v = { up: false, sent: [] as unknown[] };
    const t = await inbox({ vault: { exchangeUsage: async (_own: unknown, official: unknown) => {
      if (!v.up) throw new Error("vault_timeout"); v.sent.push(official); return {}; }, setUsageBreak: async () => {} } });
    await t.official({ ai_neurons: 9_700 });
    await t.alarm();
    const retryAt = await t.alarmAt();
    v.up = true;
    t.clock.now = NOON + 600;
    await t.alarm();
    const after = await t.alarmAt();
    await runInDurableObject(t.stub, (instance) => { Object.assign(instance, { vault: null }); });
    expect(retryAt).toBe((NOON + 600) * 1000);
    expect(v.sent).toEqual([{ day: DAY, totals: { ai_neurons: 9_700 } }]);
    expect(after).toBe(resetAt("day", NOON) * 1000);
  });
});

describe("管理畫面：兩邊的用量並排", () => {
  const view = (t: Awaited<ReturnType<typeof inbox>>, enabled = true) => runInDurableObject(t.stub, async (instance) => {
    Object.assign(instance, { officialEnabled: enabled });
    return (await instance.dashboard()).usage.official;
  });

  it("沒設定權杖時沒有這一段；設定了但還沒讀到時官方是空的", async () => {
    const t = await inbox();
    expect(await view(t, false)).toBeNull();
    expect(await view(t)).toMatchObject({ at: null, items: { do_rows_read: { official: null } } });
  });

  it("各自的百分比與等級；官方查不到的項目不列；今天只寫時間", async () => {
    const t = await inbox();
    await t.own("do_rows_read", 2_500_000);
    await t.official({ do_rows_read: 4_100_000 });
    const shown = await view(t);
    expect(shown?.at).toBe("20:00");
    expect(shown?.items.do_rows_read).toEqual({ own: { percent: 50, level: "ok" }, official: { percent: 82, level: "warn" } });
    expect(shown?.items.ai_neurons.official).toBeNull();
    expect(shown?.items).not.toHaveProperty("log_mb");
  });

  it("兩組讀到的時間不同時寫較舊的；讀到較小的數字也算更新", async () => {
    const t = await inbox();
    await t.official({ ai_neurons: 5 });
    t.clock.now += 900;
    await t.official({ do_rows_read: 100 });
    expect((await view(t))?.at).toBe("20:00");
    t.clock.now += 900;
    await t.official({ ai_neurons: 4 });
    expect((await view(t))?.at).toBe("20:15");
  });

  it("當地已經換日時加上日期；額度重置後不顯示前一天的", async () => {
    const t = await inbox({ now: Date.parse("2027-01-15T15:55:00Z") / 1000 });
    await t.official({ do_rows_read: 100 });
    t.clock.now += 1_200;
    expect((await view(t))?.at).toBe("01/15 23:55");
    t.clock.now = resetAt("day", NOON) + 1;
    expect(await view(t)).toMatchObject({ at: null, items: { do_rows_read: { official: null } } });
  });
});

describe("權杖失效", () => {
  it("Workers AI 讀得到不代表資料庫類也恢復；恢復後沒有其他工作時也會忘掉，再失效會再通知", async () => {
    const t = await inbox();
    await t.stub.officialUsageDenied(403);
    await t.official({ ai_neurons: 5 });
    await t.alarm();
    expect(t.notices).toHaveLength(1);
    await t.official({ do_rows_read: 1 });
    expect(await t.alarmAt()).toBe(NOON * 1000);
  });

  it("只通知一次；恢復後再失效才再通知", async () => {
    const t = await inbox();
    await t.stub.officialUsageDenied(403);
    await t.alarm();
    await t.stub.officialUsageDenied(403);
    await t.alarm();
    expect(t.notices).toEqual([expect.stringContaining("GLEANER_USAGE_TOKEN")]);
    await t.official({ do_rows_read: 1 });
    await t.alarm();
    await t.stub.officialUsageDenied(403);
    t.clock.now += 3_700;
    await t.alarm();
    expect(t.notices).toHaveLength(2);
  });
});

describe("每日核對", () => {
  const MORNING = Date.parse("2027-01-16T00:31:00Z") / 1000;
  const official: OfficialUsage = { do_rows_read: 1_000_000, do_rows_written: 20_000, do_duration: 500, do_requests: 2_000,
    worker_requests: 600, ai_neurons: 300 };
  const same = async (t: Awaited<ReturnType<typeof inbox>>) => { for (const [k, v] of Object.entries(official)) await t.own(k, v, DAY); };
  const check = async (t: Awaited<ReturnType<typeof inbox>>) => released(await t.stub.checkOfficialUsage(DAY, official));

  it("00:30（UTC）以後才要核對前一天；做完就不再要求；當天漏掉的之後補做", async () => {
    const t = await inbox({ now: MORNING - 120 });
    expect((await t.official({}, "2027-01-16")).checkDay).toBeNull();
    t.clock.now = MORNING + 5 * 3600;
    expect((await t.official({}, "2027-01-16")).checkDay).toBe(DAY);
    await same(t);
    await check(t);
    expect((await t.official({}, "2027-01-16")).checkDay).toBeNull();
    await t.alarm();
    expect(t.notices).toEqual([]);
  });

  it("差超過標準才通知，寫出兩邊的數字；官方數字存進用量歷史但不改變自己的合計", async () => {
    const t = await inbox({ now: MORNING });
    await same(t);
    await t.own("do_rows_written", 21_400, DAY);
    await check(t);
    await t.alarm();
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]).toContain("資料庫寫入：Gleaner 21,400、官方 20,000（多 7.0%）");
    expect(t.notices[0]).not.toContain("資料庫讀取");
    await runInDurableObject(t.stub, (_i, state) => {
      const rows = state.storage.sql.exec("SELECT metric, amount FROM usage WHERE period = ? AND metric LIKE '%rows_written'", DAY).toArray();
      expect(rows).toEqual(expect.arrayContaining([{ metric: "do_rows_written", amount: 21_400 }, { metric: "official:do_rows_written", amount: 20_000 }]));
    });
  });

  it("當天部署過：通知註明", async () => {
    const t = await inbox({ now: MORNING });
    await same(t);
    await t.own("do_rows_read", 1_200_000, DAY);
    await runInDurableObject(t.stub, (instance) => {
      instance.store.setMeta("deploy_versions", JSON.stringify([{ id: "v", at: NOON }]));
    });
    await check(t);
    await t.alarm();
    expect(t.notices[0]).toContain("當天部署過新版本");
  });

  it("取不到 VaultDO 的用量：不下結論，下次再做；當天自己沒有任何紀錄（剛裝好）：不比", async () => {
    const down = await inbox({ now: MORNING, vault: { exchangeUsage: async () => ({}), setUsageBreak: async () => {},
      usageHistory: async () => { throw new Error("down"); } } });
    await same(down);
    await check(down);
    expect((await down.official({}, "2027-01-16")).checkDay).toBe(DAY);
    await runInDurableObject(down.stub, (instance) => { Object.assign(instance, { vault: null }); });
    const fresh = await inbox({ now: MORNING });
    await check(fresh);
    await fresh.alarm();
    expect(fresh.notices).toEqual([]);
    expect((await fresh.official({}, "2027-01-16")).checkDay).toBeNull();
  });

  it("誤差標準：讀寫 0.1%、執行時間 2%、其他 5%；差距小於每日額度 0.1% 不算", () => {
    const own = (changes: Totals) => usageDifferences({ ...official, ...changes }, official).map((d) => d.key);
    expect(own({ do_rows_read: 1_005_100 })).toEqual(["do_rows_read"]);
    expect(own({ do_rows_read: 1_004_900 })).toEqual([]); // 差 0.49%，但小於 5,000 列
    expect(own({ do_duration: 514 })).toEqual(["do_duration"]);
    expect(own({ do_duration: 509 })).toEqual([]);
    expect(own({ do_requests: 1_890 })).toEqual(["do_requests"]);
    expect(own({ do_requests: 1_910 })).toEqual([]);
    expect(own({ worker_requests: 650 })).toEqual([]); // 差 8%，但小於 100 次
  });
});

describe("排程（Worker）", () => {
  const ACCOUNT = "a".repeat(32);
  const TOKEN = "usage-token-value";
  const NS = "b".repeat(32);
  const inboxId = "1".repeat(64);
  const main = (read = 100) => ({ durableObjectsPeriodicGroups: [{ sum: { rowsRead: read, rowsWritten: 20, duration: 1.5 } }],
    durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 7 } }], workersInvocationsAdaptive: [{ sum: { requests: 9 } }] });
  const wrap = (account: unknown) => ({ data: { viewer: { accounts: [account] } }, errors: null });

  function worker({ rpcDown = false, checkDay = null as string | null, reply = (_q: string): Response | null => null,
    read = 100, neurons = 5, kv = true } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const queries: Array<{ query: string; variables: Record<string, string>; auth: string }> = [];
    const sent: string[] = [];
    const store = new Map<string, string>();
    const stub = {
      recordOfficialUsage: async (day: string, totals: Totals) => {
        if (rpcDown) throw new Error("quota");
        calls.push(["record", day, totals]);
        return { checkDay: "ai_neurons" in totals ? null : checkDay };
      },
      officialUsageDenied: async (status: number) => { calls.push(["denied", status]); },
      checkOfficialUsage: async (day: string, totals: Totals) => { calls.push(["check", day, totals]); },
    };
    const fetcher = (async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, string> };
      queries.push({ query, variables, auth: (init.headers as Record<string, string>).Authorization });
      const custom = reply(query);
      if (custom) return custom;
      if (query.includes("aiInferenceAdaptiveGroups")) return Response.json(wrap({ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: neurons } }] }));
      if (query.includes("objectId")) {
        return Response.json(wrap({ durableObjectsInvocationsAdaptiveGroups: [
          { dimensions: { scriptName: "my-gleaner", namespaceId: NS, objectId: inboxId }, sum: { requests: 30 } },
          { dimensions: { scriptName: "my-gleaner", namespaceId: "c".repeat(32), objectId: "2".repeat(64) }, sum: { requests: 12 } },
          { dimensions: { scriptName: "other", namespaceId: "d".repeat(32), objectId: "3".repeat(64) }, sum: { requests: 999 } }] }));
      }
      return Response.json(wrap(main(read)));
    }) as unknown as typeof fetch;
    const testEnv = { INBOX: { idFromName: () => ({ toString: () => inboxId }), get: () => stub }, GLEANER_USAGE_TOKEN: TOKEN,
      GLEANER_USAGE_ACCOUNT_ID: ACCOUNT, TELEGRAM_ALLOWED_USER_ID: String(OWNER),
      ...(kv ? { OAUTH_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); } } } : {}) };
    const run = (extra: object = {}, now = NOON) => runOfficialUsage({ ...testEnv, ...extra } as unknown as Env,
      { fetcher, now: () => now, telegram: { notify: async (_c: number, text: string) => { sent.push(text); return 1; } } });
    return { run, calls, queries, sent, set: (next: { read: number }) => { read = next.read; } };
  }

  it("沒設權杖或帳號：什麼都不做", async () => {
    const t = worker();
    await t.run({ GLEANER_USAGE_TOKEN: "" });
    await t.run({ GLEANER_USAGE_ACCOUNT_ID: undefined });
    expect([t.queries, t.calls]).toEqual([[], []]);
  });

  it("查當天整個帳號；Workers AI 分開查、分開交，它失敗時資料庫類照常", async () => {
    const t = worker({ reply: (q) => (q.includes("aiInference") ? new Response("{}", { status: 504 }) : null) });
    await t.run();
    expect(t.calls).toEqual([["record", DAY, { do_rows_read: 100, do_rows_written: 20, do_duration: 1.5, do_requests: 7, worker_requests: 9 }]]);
    expect(t.queries).toHaveLength(2);
    expect(t.queries[0].variables).toEqual({ account: ACCOUNT, start: `${DAY}T00:00:00Z`, end: `${DAY}T12:00:00Z` });
    expect(t.queries[0].auth).toBe(`Bearer ${TOKEN}`);
    const ok = worker();
    await ok.run();
    expect(ok.calls).toContainEqual(["record", DAY, { ai_neurons: 5 }]);
  });

  it("權杖被拒（HTTP 403、200 帶錯誤、讀不到帳號）才算失效；逾時、5xx 與看不懂的回應不算，也不當成 0", async () => {
    const run = async (make: () => Response) => {
      const t = worker({ reply: (q) => (q.includes("aiInference") ? null : make()) });
      await t.run();
      return t.calls.filter((c) => c[0] === "denied" || !("ai_neurons" in (c[2] as object)));
    };
    expect(await run(() => new Response("", { status: 403 }))).toEqual([["denied", 403]]);
    expect(await run(() => Response.json({ errors: [{ message: "Authentication error" }] }, { status: 400 }))).toEqual([["denied", 403]]);
    expect(await run(() => Response.json({ data: null, errors: [{ message: "not authorized for that account" }] }))).toEqual([["denied", 403]]);
    expect(await run(() => Response.json({ data: { viewer: { accounts: [] } } }))).toEqual([["denied", 403]]);
    expect(await run(() => new Response("oops", { status: 502 }))).toEqual([]);
    expect(await run(() => Response.json({ data: null, errors: [{ message: "quota exceeded" }] }))).toEqual([]);
    expect(await run(() => Response.json(wrap({ ...main(), workersInvocationsAdaptive: [{ sum: {} }] })))).toEqual([]);
  });

  it("InboxDO 沒回應時 Worker 直接送：每個門檻一天一次，沒到門檻不送", async () => {
    const low = worker({ rpcDown: true, read: 100 });
    await low.run();
    expect(low.sent).toEqual([]);
    const t = worker({ rpcDown: true, read: 4_900_000 });
    await t.run();
    await t.run();
    expect(t.sent).toEqual([expect.stringMatching(/98%（資料庫讀取，Cloudflare 官方數字）/u)]);
    await t.run({}, NOON + 86_400);
    expect(t.sent).toHaveLength(2);
  });

  it("InboxDO 沒回應時 Workers AI 到門檻也直接送；KV 寫不進去時不送，不會每 15 分鐘重送", async () => {
    const t = worker({ rpcDown: true, neurons: 9_900 });
    await t.run();
    await t.run();
    expect(t.sent).toEqual([expect.stringMatching(/99%（Workers AI.*Cloudflare 官方數字）/u)]);
    const broken = worker({ rpcDown: true, read: 4_900_000 });
    const kv = { get: async () => null, put: async () => { throw new Error("KV put 429"); } };
    await broken.run({ OAUTH_KV: kv });
    await broken.run({ OAUTH_KV: kv });
    expect(broken.sent).toEqual([]);
  });

  it("InboxDO 有回應時 Worker 不自己送（由 InboxDO 通知，才不會重複）", async () => {
    const t = worker({ read: 4_900_000 });
    await t.run();
    expect(t.sent).toEqual([]);
  });

  describe("和真的 InboxDO 接起來：同一個門檻只通知一次", () => {
    async function both() {
      const t = await inbox();
      const down = { on: false };
      const w = worker({ read: 4_800_000 });
      const stub = {
        recordOfficialUsage: async (...args: Parameters<typeof t.stub.recordOfficialUsage>) => {
          if (down.on) throw new Error("quota");
          return { ...released(await t.stub.recordOfficialUsage(...args)), checkDay: null };
        },
        officialUsageDenied: async () => {}, checkOfficialUsage: async () => {},
      };
      const run = () => w.run({ INBOX: { idFromName: () => ({ toString: () => inboxId }), get: () => stub } }, t.clock.now);
      return { t, w, down, run };
    }

    it("InboxDO 通知過，之後沒回應：Worker 不再送", async () => {
      const { t, w, down, run } = await both();
      await run();
      await t.alarm();
      down.on = true;
      await run();
      expect([t.notices.length, w.sent.length]).toEqual([1, 0]);
    });

    it("Worker 先送，InboxDO 當天恢復：照樣暫停、不再通知，隔天通知恢復", async () => {
      const { t, w, down, run } = await both();
      down.on = true;
      await run();
      down.on = false;
      await run();
      await t.alarm();
      expect(await t.paused()).toEqual(["core"]);
      expect([t.notices.length, w.sent.length]).toEqual([0, 1]);
      t.clock.now = resetAt("day", NOON) + 1;
      await t.alarm();
      expect(t.notices).toEqual([expect.stringMatching(/^Gleaner 用量已重置：資料庫讀取/u)]);
    });

    for (const status of [403, 429]) it(`Telegram 拒絕（${status}）：之後照樣重送，不會因為 Worker 交換過就當成送過`, async () => {
      const { t, w, run } = await both();
      const telegram = (reject: boolean) => runInDurableObject(t.stub, (instance) => {
        Object.assign(instance, { telegram: { token: "t", notify: async (_c: number, text: string) => {
          if (reject) throw new ApiError("telegram", status);
          t.notices.push(text); return 1; } } });
      });
      await telegram(true);
      await run();
      await t.alarm();
      await run();
      await telegram(false);
      t.clock.now += 3_700;
      await t.alarm();
      await run();
      await t.alarm();
      expect(t.notices).toEqual([expect.stringMatching(/96%（資料庫讀取/u)]);
      expect(w.sent).toEqual([]);
    });

    it("Worker 送過，InboxDO 隔天才恢復：隔天通知恢復一次", async () => {
      const { t, w, down, run } = await both();
      down.on = true;
      await run();
      down.on = false;
      t.clock.now = resetAt("day", NOON) + 900;
      w.set({ read: 10 });
      await run();
      await t.alarm();
      await run();
      await t.alarm();
      expect(t.notices).toEqual([expect.stringMatching(/^Gleaner 用量已重置：資料庫讀取/u)]);
    });
  });

  it("每日核對只算 Gleaner 自己的 Worker 與 Durable Object；找不到自己時不交結果", async () => {
    const t = worker({ checkDay: "2027-01-14" });
    await t.run();
    const last = t.queries.find((q) => q.query.includes("namespaceId_in"))!;
    expect(last.query).toContain(`namespaceId_in:["${NS}","${"c".repeat(32)}"]`);
    expect(last.query).toContain('scriptName:"my-gleaner"');
    expect(last.variables).toMatchObject({ start: "2027-01-14T00:00:00Z", end: "2027-01-15T00:00:00Z" });
    expect(t.calls.at(-1)).toEqual(["check", "2027-01-14", { do_rows_read: 100, do_rows_written: 20, do_duration: 1.5,
      do_requests: 42, worker_requests: 9, ai_neurons: 5 }]);
    const lost = worker({ checkDay: "2027-01-14", reply: (q) => (q.includes("objectId")
      ? Response.json(wrap({ durableObjectsInvocationsAdaptiveGroups: [] })) : null) });
    await lost.run();
    expect(lost.calls.some((c) => c[0] === "check")).toBe(false);
  });
});
