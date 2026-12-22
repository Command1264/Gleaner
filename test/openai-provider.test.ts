// OpenAI 相容服務接到各用途之後的行為（#21，ADR 0012）：選模型、分開暫停、記花費、退回與畫面文字。
// 全部用假的 HTTP 回應，不連任何服務。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { missingKeysFromEnv } from "../src/config.ts";
import { claudeCard } from "../src/core/claude-card.ts";
import { keyLines } from "../src/core/status-text.ts";
import { type ClassifyUsage, usageClaudeText, usageHistoryText, usageSeries } from "../src/core/usage.ts";
import { ALERT_INTERVAL_SECONDS } from "../src/inbox/alerts.ts";
import type { SettingRows } from "../src/inbox/settings.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { parseSetting, settingOptions } from "../src/inbox/settings.ts";
import { GEMMA_ENTRY, type ClassifyPrompt, auditorFromEnv, cardWriterFromEnv, classifierFromEnv } from "../src/llm.ts";
import { readerFromEnv } from "../src/reader.ts";

const OPENAI = { OPENAI_BASE_URL: "https://llm.example/v1", OPENAI_API_KEY: "test-key",
  OPENAI_PRICES: JSON.stringify({ "model-a": [1, 4], free: [0, 0] }) };
const PROMPT = { system: "s", user: "u" } as ClassifyPrompt;
const at = (iso: string): number => Date.parse(iso) / 1000;

/** 換掉全域 fetch：每次回 reply 的內容；usage 是 1000 進、500 出（model-a 是 US$0.003）。 */
function serve(reply: (body: Record<string, any>) => { status?: number; content?: string; code?: string }) {
  const bodies: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe("https://llm.example/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const { status = 200, content = "", code } = reply(body);
    return Response.json(status === 200
      ? { choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } }
      : { error: { code } }, { status });
  });
  return bodies;
}
afterEach(() => vi.unstubAllGlobals());

const fakeAi = () => {
  const calls: string[] = [];
  return { calls, run: async (model: string) => {
    calls.push(model);
    return { choices: [{ message: { content: "Gemma 的描述" } }], usage: { neurons: 5 } };
  } };
};

/** 一個 InboxDO，部署設定加上 vars。 */
async function inbox<T>(vars: Record<string, unknown>, fn: (i: InboxDO) => Promise<T> | T): Promise<T> {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  return runInDurableObject(stub, (instance) => {
    const self = instance as unknown as { baseEnv: Record<string, unknown> };
    self.baseEnv = { ...self.baseEnv, ...vars };
    instance.applySettings();
    return fn(instance);
  });
}

describe("選模型", () => {
  it("各用途收 openai:<模型>；看圖與聯想詞不收 Claude，整理與稽核不收 Gemma", () => {
    for (const key of ["GLEANER_ORGANIZE_MODEL", "GLEANER_AUDIT_MODEL", "GLEANER_VISION_MODEL", "GLEANER_TERMS_MODEL"]) {
      expect(parseSetting(key, "openai:model-a")).toEqual({ key, value: "openai:model-a" });
    }
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", "openai:model-a,workers-ai:@cf/x/y")?.value).toBe("openai:model-a,workers-ai:@cf/x/y");
    expect(parseSetting("GLEANER_VISION_MODEL", "claude-opus-5-5")).toBeNull();
    expect(parseSetting("GLEANER_AUDIT_MODEL", GEMMA_ENTRY)).toBeNull();
    expect(settingOptions("GLEANER_VISION_MODEL", OPENAI as never)).toEqual(["openai:free", "openai:model-a", GEMMA_ENTRY]);
    expect(settingOptions("GLEANER_VISION_MODEL")).toEqual([GEMMA_ENTRY]);
  });

  it("選單照名稱排序：先比「:」前面的供應者，再比後面的模型；同系列新版在上（數字由大到小）", () => {
    const prices = { "m-5": [0, 0], "m-5-9-mini": [0, 0], "m-5-9": [0, 0], "m-5-10": [0, 0] };
    const env = { ...OPENAI, OPENAI_PRICES: JSON.stringify(prices) } as never;
    expect(settingOptions("GLEANER_CLASSIFY_MODELS", env)).toEqual([
      "anthropic:claude-haiku-5-5", "anthropic:claude-opus-5-6", "anthropic:claude-opus-5-5",
      "anthropic:claude-sonnet-5-6", "anthropic:claude-sonnet-5-5",
      "openai:m-5-10", "openai:m-5-9", "openai:m-5-9-mini", "openai:m-5",
      "workers-ai:@cf/google/gemma-4-26b-a4b-it", "workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast", "workers-ai:@cf/qwen/qwen3.8-27b",
    ]);
    for (const key of ["GLEANER_ORGANIZE_MODEL", "GLEANER_AUDIT_MODEL"] as const) {
      expect(settingOptions(key, env)).toEqual(["claude-haiku-5-5", "claude-opus-5-6", "claude-opus-5-5",
        "claude-sonnet-5-6", "claude-sonnet-5-5", "openai:m-5-10", "openai:m-5-9", "openai:m-5-9-mini", "openai:m-5"]);
    }
  });

  it("沒填價格或還沒設定服務：不改，說明原因；設定好就立刻換", async () => {
    await inbox({ GLEANER_CLASSIFY: "1" }, async (i) => {
      const none = await i.settingAction("GLEANER_VISION_MODEL", "openai:model-a");
      expect(none.done).toBe(false);
      expect(none.message).toContain("還沒設定好");
    });
    await inbox({ GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI }, async (i) => {
      const unpriced = await i.settingAction("GLEANER_CLASSIFY_MODELS", "openai:model-z");
      expect(unpriced.done).toBe(false);
      expect(unpriced.message).toContain("沒有填價格");
      expect((await i.settingAction("GLEANER_CLASSIFY_MODELS", "openai:model-a")).done).toBe(true);
      expect(i.classifier!.models!.map((m) => [m.name, m.provider])).toEqual([["openai:model-a", "openai"]]);
      expect((await i.settingAction("GLEANER_AUDIT_MODEL", "openai:free")).done).toBe(true);
      expect([i.auditor!.provider, i.auditor!.paid]).toEqual(["openai", false]);
    });
  });

  it("選了 OpenAI 相容服務卻沒設定好：整理與稽核停用，不偷偷改花 Claude 的錢", () => {
    const vars = { GLEANER_CLASSIFY: "1", GLEANER_AUTO_ORGANIZE: "1", NOTION_CARDS_DATA_SOURCE_ID: "x", ANTHROPIC_API_KEY: "k",
      GLEANER_ORGANIZE_MODEL: "openai:model-a", GLEANER_AUDIT_MODEL: "openai:model-a" } as never;
    expect(cardWriterFromEnv(vars, {})).toBeNull();
    expect(auditorFromEnv(vars, "claude-sonnet-5-5", {})).toBeNull();
  });
});

describe("分開暫停、花費合計", () => {
  it("OpenAI 相容服務額度用完：只暫停它；Claude 失效時它照用；到上限時免費模型照用", async () => {
    await inbox({ GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI, GLEANER_CLASSIFY_MODELS: "openai:model-a,openai:free" }, (i) => {
      const { governor } = i;
      const usable = () => i.classifier!.models!.filter((m) => governor.classifyOptions().allowed!(m)).map((m) => m.name);
      expect(usable()).toEqual(["openai:model-a", "openai:free"]);
      governor.creditExhausted(402, "openai");
      expect([governor.paidAllowed({ provider: "openai" }), governor.paidAllowed({ provider: "anthropic" }), governor.paidAllowed()]).toEqual([false, true, true]);
      // 額度用完不影響免費模型；免費模型成功也不代表額度回來了。
      expect(usable()).toEqual(["openai:free"]);
      governor.noteStatus("openai", 0, false);
      expect(governor.authOf("openai")).toBe(402);
      governor.providerOk({ provider: "openai" });
      governor.noteStatus("openai", 401, false); // 金鑰失效：整家都停
      expect(usable()).toEqual([]);
      governor.noteStatus("openai", 0, false);
      expect(governor.authOf("openai")).toBe(0);
      governor.creditExhausted(401, "anthropic");
      expect([governor.paidAllowed({ provider: "openai" }), governor.paidAllowed()]).toEqual([true, false]);
      governor.addSpend(1000);
      expect([governor.paidAllowed({ provider: "openai" }), governor.paidAllowed({ provider: "openai", paid: false })]).toEqual([false, true]);
    });
  });

  it("分類：呼叫後記花費；第一個模型被拒時改用下一個，並記下失效", async () => {
    let status = 200;
    serve((body) => (body.model === "model-a" && status !== 200 ? { status } : { content: JSON.stringify({ ok: true }) }));
    const router = classifierFromEnv({ GLEANER_CLASSIFY: "1", ...OPENAI, GLEANER_CLASSIFY_MODELS: "openai:model-a,openai:free" } as never)!;
    const first = await router.classify({ ...PROMPT, schema: { type: "object", properties: {} } } as never, { allowPaid: true });
    expect(first).toMatchObject({ name: "openai:model-a", costUsd: 0.003, openaiUsd: 0.003 });
    status = 402;
    const second = await router.classify({ ...PROMPT, schema: { type: "object", properties: {} } } as never, { allowPaid: true });
    expect([second.name, second.costUsd, router.openaiStatus, router.openaiPaid]).toEqual(["openai:free", 0, 402, true]);
    // 不准呼叫的跳過，全部不准就失敗。
    await expect(router.classify(PROMPT, { allowPaid: true, allowed: () => false })).rejects.toThrow("model_unavailable");
  });

  it("花費分開記歷史、合計進每月上限；換月日改了重算後一樣；看圖與聯想詞也算", async () => {
    await inbox({ GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI }, (i) => {
      const clock = { now: at("2026-12-10T12:00:00Z") };
      i.clock = () => clock.now;
      i.budgetResetDay = 1;
      const { governor } = i;
      governor.addSpend(3, "classify", 1); // 一次分類先試 OpenAI（1 元）再用 Claude（2 元）
      governor.addSpend(4, "organize", 4);
      governor.addSpend(0.5, "vision", 0.5);
      governor.addSpend(0.25, "terms", 0.25);
      i.meter.flush(clock.now);
      const expected = { classify: 1, organize: 4, audit: 0, vision: 0.5, terms: 0.25 };
      expect([governor.monthSpend(), governor.organizeSpend(), governor.openaiSpend()]).toEqual([7.75, 4, expected]);
      i.budgetResetDay = 5; // 從每天的紀錄重算
      expect([governor.monthSpend(), governor.organizeSpend(), governor.openaiSpend()]).toEqual([7.75, 4, expected]);
      clock.now = at("2027-01-05T00:00:01Z"); // 換到新的一期
      expect([governor.monthSpend(), governor.openaiSpend().organize]).toEqual([0, 0]);
    });
  });

  it("失效時通知一次，寫明各用途改用什麼；恢復後再失效會再通知", async () => {
    await inbox({ GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI }, async (i) => {
      const sent: string[] = [];
      const clock = { now: at("2026-12-10T12:00:00Z") };
      i.clock = () => clock.now;
      Object.assign(i, { owner: 42, telegram: { token: "t", notify: async (_c: number, text: string) => { sent.push(text); },
        send: async (_c: number, text: string) => { sent.push(text); return { message_id: 1 }; } } });
      i.governor.noteStatus("openai", 401);
      await i.alerts.alert();
      clock.now += ALERT_INTERVAL_SECONDS;
      await i.alerts.alert();
      const mine = () => sent.filter((t) => t.includes("OpenAI 相容服務"));
      expect(mine()).toHaveLength(1);
      expect(mine()[0]).toContain("看圖與聯想詞改用 Gemma 4");
      i.governor.noteStatus("openai", 0);
      await i.alerts.alert();
      i.governor.noteStatus("openai", 402);
      await i.alerts.alert();
      expect(mine()).toHaveLength(2);
      expect(mine()[1]).toContain("額度用完了");
    });
  });
});

describe("看圖", () => {
  const vars = (ai: unknown) => ({ GLEANER_CLASSIFY: "1", AI: ai, ...OPENAI, GLEANER_VISION_MODEL: "openai:model-a" }) as never;
  const image = new Uint8Array([1, 2, 3]);

  it("圖片用 data URL 送出，記花費；失敗時退回 Gemma 4 並記狀態；不准用時不呼叫", async () => {
    let status = 200;
    const bodies = serve(() => ({ status, content: "一隻  貓" }));
    const ai = fakeAi();
    const used: Array<[number, number | null]> = [];
    let allowed = true;
    const reader = readerFromEnv(vars(ai), { allowed: () => allowed, used: (c, s) => { used.push([c, s]); } })!;
    expect(await reader.describe([image], "image/png")).toBe("一隻 貓");
    expect(bodies[0].messages[0].content[1].image_url.url).toBe("data:image/png;base64,AQID");
    expect(bodies[0].response_format).toBeUndefined();
    expect([used, reader.visionName, ai.calls.length]).toEqual([[[0.003, 0]], "openai:model-a", 0]);
    status = 401;
    expect(await reader.describe([image], "image/png")).toBe("Gemma 的描述");
    expect([used.at(-1), ai.calls.length]).toEqual([[0, 401], 1]);
    expect(reader.visionName).toContain("gemma");
    allowed = false;
    await reader.describe([image], "image/png");
    expect(bodies).toHaveLength(2);
  });

  it("沒有給計費的入口（gate）或沒設定時，一律用 Gemma 4", async () => {
    const ai = fakeAi();
    await readerFromEnv(vars(ai))!.describe([image], "image/png");
    await readerFromEnv({ GLEANER_CLASSIFY: "1", AI: ai } as never, { allowed: () => true, used: () => {} })!.describe([image], "image/png");
    expect(ai.calls).toHaveLength(2);
  });
});

describe("聯想詞的帳（InboxDO 這一側）", () => {
  it("先記回報的花費與狀態，再回答能不能用；沒開自動分類時不能用", async () => {
    await inbox({ GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI }, async (i) => {
      expect(await i.termsBudget({ costUsd: 0.2, status: 0, paid: true })).toBe(true);
      expect([i.governor.monthSpend(), i.governor.openaiSpend().terms]).toEqual([0.2, 0.2]);
      expect(await i.termsBudget({ costUsd: Number.NaN, status: 402, paid: true })).toBe(false);
      expect([i.governor.monthSpend(), i.governor.authOf("openai")]).toEqual([0.2, 402]);
    });
    await inbox({ GLEANER_CLASSIFY: "0", ...OPENAI }, async (i) => {
      expect(await i.termsBudget({ costUsd: 0, status: null, paid: false })).toBe(false);
    });
  });
});

describe("聯想詞的帳（兩個真的 Durable Object）", () => {
  it("設定從 InboxDO 同步到 VaultDO 後建立模型；花費經 RPC 記進 InboxDO，記過就不再回報", async () => {
    const inboxId = env.INBOX.newUniqueId();
    const setEnv = (instance: unknown, vars: Record<string, unknown>) => {
      const self = instance as { baseEnv: Record<string, unknown> };
      self.baseEnv = { ...self.baseEnv, ...vars };
    };
    const rows = await runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) => {
      setEnv(i, { GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI });
      i.applySettings();
      // 按管理畫面的「儲存」，攔下 InboxDO 真正送給 VaultDO 的紀錄。
      let sent: SettingRows = {};
      Object.assign(i, { vault: { applySettings: async (next: SettingRows) => { sent = next; } } });
      expect((await i.settingAction("GLEANER_TERMS_MODEL", "openai:model-a")).done).toBe(true);
      Object.assign(i, { vault: null });
      return sent;
    });
    await runInDurableObject(env.VAULT.get(env.VAULT.newUniqueId()), async (vault) => {
      setEnv(vault, { GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI });
      Object.assign(vault, { inbox: env.INBOX.get(inboxId) });
      await vault.applySettings(rows);
      expect(vault.terms?.name).toBe("openai:model-a");
      const allowed = () => (vault as unknown as { termsAllowed(): Promise<boolean> }).termsAllowed();
      vault.setMeta("terms_usd_pending", 0.25);
      expect([await allowed(), await allowed()]).toEqual([true, true]);
      await vault.applySettings({});
      expect(vault.terms).toBeNull();
    });
    await runInDurableObject(env.INBOX.get(inboxId), (i: InboxDO) => { expect(i.governor.openaiSpend().terms).toBe(0.25); });
  });
});

describe("按「測試」", () => {
  const run = (key: string, value: string) => inbox({ GLEANER_CLASSIFY: "1", AI: fakeAi(), ...OPENAI }, async (i) => {
    const out = await i.settingAction(key as never, value, true);
    return { text: out.message, spend: i.governor.openaiSpend(), auth: i.governor.authOf("openai") };
  });

  it("看圖要答得出顏色才算可以用，花費記在看圖", async () => {
    let content = "紅色";
    serve(() => ({ content }));
    const ok = await run("GLEANER_VISION_MODEL", "openai:model-a");
    expect(ok.text).toContain("openai:model-a：可以用（花費約 US$0.0030）");
    expect(ok.spend.vision).toBeCloseTo(0.003);
    content = "我無法看到圖片";
    expect((await run("GLEANER_VISION_MODEL", "openai:model-a")).text).toContain("看不到圖片");
  });

  it("聯想詞、整理、稽核各自呼叫；失敗寫出原因並記下失效", async () => {
    serve((body) => ({ content: JSON.stringify(body.messages.some((m: { content: string }) => String(m.content).includes("記帳"))
      ? { terms: ["理財"] } : { title: "測試標題" }) }));
    expect((await run("GLEANER_TERMS_MODEL", "openai:free")).text).toContain("可以用（價格設定為 0）");
    expect((await run("GLEANER_ORGANIZE_MODEL", "openai:model-a")).spend.organize).toBeCloseTo(0.003);
    expect((await run("GLEANER_AUDIT_MODEL", "openai:model-a")).spend.audit).toBeCloseTo(0.003);
    serve(() => ({ status: 401 }));
    const bad = await run("GLEANER_AUDIT_MODEL", "openai:model-a");
    expect(bad.text).toContain("失敗（API key 無效或沒有權限）");
    expect(bad.auth).toBe(401);
  });
});

describe("畫面與狀態文字", () => {
  const USAGE: ClassifyUsage = { spendUsd: 10, budgetUsd: 50, hasFree: true, organizeUsd: 5, auditUsd: 1,
    openai: { classify: 1, organize: 2, audit: 0, vision: 0.5, terms: 0.25 } };

  it("用量卡片：五種用途加起來是總額，兩家小計也是；沒有 OpenAI 花費時維持原本的樣子", () => {
    const card = claudeCard(USAGE);
    expect(card.name).toBe("AI");
    expect(card.spend.map((r) => [r.label, r.value])).toEqual([["分類", "US$3.25"], ["整理", "US$5.00"], ["稽核", "US$1.00"],
      ["看圖", "US$0.50"], ["聯想詞", "US$0.25"]]);
    expect(card.providers).toEqual([{ label: "Claude", value: "US$6.25" }, { label: "OpenAI 相容服務", value: "US$3.75" }]);
    const plain = claudeCard({ ...USAGE, openai: undefined });
    expect([plain.name, plain.spend.length, plain.providers]).toEqual(["Claude", 3, []]);
  });

  it("/usage 的明細與歷史列出兩家", () => {
    const text = usageClaudeText({ rows: [], vault: null, classify: USAGE, at: { now: 0, timeZone: "UTC" } });
    expect(text).toContain("本月 AI ");
    expect(text).toContain("看圖 US$0.50");
    expect(text).toContain("Claude US$6.25、OpenAI 相容服務 US$3.75");
    const now = at("2026-12-10T00:00:00Z");
    const rows = [{ period: "2026-12-10", metric: "openai_vision_usd", amount: 0.5 }, { period: "2026-12-10", metric: "claude_classify_usd", amount: 2 }];
    expect(usageHistoryText({ rows, at: { now, timeZone: "UTC" } })).toContain("Claude US$2.00・OpenAI 相容服務 US$0.50");
    const { days } = usageSeries(rows, now, 2);
    expect([days[1].openaiUsd, days[1].claudeUsd.classify, "openaiUsd" in days[0]]).toEqual([0.5, 2, false]);
  });

  it("/status：沒有 Claude key 但改用其他服務時，只列真的不能用的；選錯的模型寫原因", () => {
    const all = { GLEANER_CLASSIFY_MODELS: "openai:model-a", GLEANER_ORGANIZE_MODEL: "openai:model-a", GLEANER_AUDIT_MODEL: "openai:model-a",
      GLEANER_AUTO_ORGANIZE: "1", YOUTUBE_API_KEY: "y", ...OPENAI };
    expect(keyLines(missingKeysFromEnv(all as never))).toEqual([]);
    const some = keyLines(missingKeysFromEnv({ ...all, GLEANER_AUDIT_MODEL: "", GLEANER_ORGANIZE_MODEL: "openai:model-z" } as never)).join("\n");
    expect(some).toContain("整理模型「openai:model-z」不能用：沒有填價格");
    expect(some).toContain("不能用：稽核模型。");
    // 沒用 OpenAI 相容服務：和以前一樣。
    expect(keyLines(missingKeysFromEnv({ YOUTUBE_API_KEY: "y" })).join()).toContain("自動整理與 /audit 不能用");
  });
});
