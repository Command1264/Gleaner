// 管理畫面第六版（#52）：不用部署就能改的設定。值的檢查、最後改的生效、改回部署設定、缺部署設定時不開，以及路由。
// 全部在本機 workerd 執行，不連 Telegram、Notion 或 Anthropic。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { InboxDO } from "../src/inbox-do.ts";
import { normalSetting, parseSetting } from "../src/inbox/settings.ts";
import { INIT_DATA_HEADER, handleMiniApp } from "../src/miniapp/routes.ts";
import type { AppSetting, SettingActionResponse } from "../src/miniapp/types.ts";

const TOKEN = "123456:fake-token-for-settings-test";
const OWNER = 42;
const encoder = new TextEncoder();

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
}

/** 照 Telegram 的做法簽一份 initData。 */
async function initData(userId = OWNER): Promise<string> {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId, first_name: "Owner" }) };
  const check = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = [...await hmac(await hmac("WebAppData", TOKEN), check)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new URLSearchParams({ ...fields, hash }).toString();
}

const byKey = (list: AppSetting[], key: string) => list.find((s) => s.key === key)!;

/** 模擬重新部署：換掉部署設定（env）後重新套用。 */
function redeploy(instance: InboxDO, vars: Record<string, string>): void {
  const self = instance as unknown as { baseEnv: Record<string, unknown> };
  self.baseEnv = { ...self.baseEnv, ...vars };
  instance.applySettings();
}

describe("設定值的檢查", () => {
  it("開關只收 1 或 0；數字要在範圍內，整數不收小數，預算最多兩位小數", () => {
    expect(parseSetting("GLEANER_AUTO_AUDIT", "1")).toEqual({ key: "GLEANER_AUTO_AUDIT", value: "1" });
    expect(parseSetting("GLEANER_AUTO_AUDIT", "yes")).toBeNull();
    expect(parseSetting("GLEANER_AUTO_AUDIT_DAYS", "14")).toEqual({ key: "GLEANER_AUTO_AUDIT_DAYS", value: "14" });
    expect(parseSetting("GLEANER_AUTO_AUDIT_DAYS", "0")).toBeNull();
    expect(parseSetting("GLEANER_AUTO_AUDIT_DAYS", "91")).toBeNull();
    expect(parseSetting("GLEANER_AUTO_AUDIT_DAYS", "7.5")).toBeNull();
    expect(parseSetting("GLEANER_MONTHLY_BUDGET_USD", "42.50")).toEqual({ key: "GLEANER_MONTHLY_BUDGET_USD", value: "42.5" });
    expect(parseSetting("GLEANER_MONTHLY_BUDGET_USD", "1.234")).toBeNull();
    expect(parseSetting("GLEANER_MONTHLY_BUDGET_USD", "-5")).toBeNull();
    expect(parseSetting("GLEANER_BUDGET_RESET_DAY", "29")).toBeNull();
    expect(parseSetting("GLEANER_LANES", "3")).toEqual({ key: "GLEANER_LANES", value: "3" });
    expect(parseSetting("GLEANER_LANES", "4")).toBeNull();
    expect(parseSetting("GLEANER_TIMEZONE", "Asia/Tokyo")).toBeNull();
    expect(parseSetting("GLEANER_AUTO_AUDIT", 1)).toBeNull();
  });

  it("模型：整理模型要是價目表裡的 Claude 模型；分類模型清單 1～5 個、格式對、不重複", () => {
    expect(parseSetting("GLEANER_ORGANIZE_MODEL", "claude-sonnet-5-5")).toEqual({ key: "GLEANER_ORGANIZE_MODEL", value: "claude-sonnet-5-5" });
    expect(parseSetting("GLEANER_ORGANIZE_MODEL", "gpt-5")).toBeNull();
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", " anthropic:claude-haiku-5-5 , workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast "))
      .toEqual({ key: "GLEANER_CLASSIFY_MODELS", value: "anthropic:claude-haiku-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast" });
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", "anthropic:claude-haiku-4")).toBeNull();
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", "workers-ai:llama")).toBeNull();
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", "anthropic:claude-haiku-5-5,anthropic:claude-haiku-5-5")).toBeNull();
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", " , ")).toBeNull();
    expect(parseSetting("GLEANER_CLASSIFY_MODELS", Array.from({ length: 6 }, (_, i) => `workers-ai:@cf/m${i}`).join(","))).toBeNull();
    expect(normalSetting("GLEANER_ORGANIZE_MODEL", "")).toBe("claude-opus-5-6");
    expect(normalSetting("GLEANER_CLASSIFY_MODELS", "")).toContain("anthropic:claude-sonnet-5-5");
  });

  it("沒設定時顯示實際生效的預設值；檢查新版本沒設定是開", () => {
    expect(normalSetting("GLEANER_UPDATE_CHECK", "")).toBe("1");
    expect(normalSetting("GLEANER_UPDATE_CHECK", "0")).toBe("0");
    for (const key of ["GLEANER_FIND_NOTION_URL", "GLEANER_MERGE_TOPICS"] as const) {
      expect([normalSetting(key, ""), normalSetting(key, "0")]).toEqual(["1", "0"]);
    }
    expect(normalSetting("GLEANER_AUTO_AUDIT", "")).toBe("0");
    // 卡片完整副本（#308）：沒設定是關。
    expect([normalSetting("GLEANER_CARD_STORE", ""), normalSetting("GLEANER_CARD_STORE", "1")]).toEqual(["0", "1"]);
    expect(normalSetting("GLEANER_BUDGET_RESET_DAY", "")).toBe("1");
    expect(normalSetting("GLEANER_LANES", "")).toBe("0");
  });
});

describe("InboxDO 的可改設定", () => {
  it("改了立刻生效、標出來源；改回部署設定後用部署的值", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const before = await stub.dashboard();
    expect(byKey(before.editable, "GLEANER_MONTHLY_BUDGET_USD").source).toBe("deploy");

    const set = await stub.settingAction("GLEANER_MONTHLY_BUDGET_USD", "42");
    expect(set.done).toBe(true);
    expect(set.message).toContain("每月 Claude 預算");
    expect(set.message).toContain("不用重新部署");
    expect(byKey(set.editable, "GLEANER_MONTHLY_BUDGET_USD")).toMatchObject({ value: "42", source: "app" });
    await runInDurableObject(stub, (instance) => { expect(instance.budgetUsd).toBe(42); });

    const off = await stub.settingAction("GLEANER_UPDATE_CHECK", "0");
    expect(off.done).toBe(true);
    await runInDurableObject(stub, (instance) => { expect(instance.updateCheck).toBe(false); });

    // 預設開的兩個開關（#267）：關掉立刻生效。
    await runInDurableObject(stub, (instance) => { expect([instance.findNotionUrl, instance.mergeTopics]).toEqual([true, true]); });
    expect((await stub.settingAction("GLEANER_FIND_NOTION_URL", "0")).message).toContain("改成 關");
    await stub.settingAction("GLEANER_MERGE_TOPICS", "0");
    await runInDurableObject(stub, (instance) => { expect([instance.findNotionUrl, instance.mergeTopics]).toEqual([false, false]); });

    const reset = await stub.settingAction("GLEANER_MONTHLY_BUDGET_USD", null);
    expect(reset.done).toBe(true);
    expect(reset.message).toContain("改回部署設定");
    const now = byKey(reset.editable, "GLEANER_MONTHLY_BUDGET_USD");
    expect(now.source).toBe("deploy");
    expect(now.value).toBe(now.deployValue);
    // 管理畫面的設定在 DO 重新建立後還在（存在 SQLite）。
    const dash = await stub.dashboard();
    expect(byKey(dash.editable, "GLEANER_UPDATE_CHECK")).toMatchObject({ value: "0", source: "app" });
  });

  it("最後改的生效：重新部署、部署設定的值變了就改用部署設定", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    expect((await stub.settingAction("GLEANER_BUDGET_RESET_DAY", "15")).done).toBe(true);
    await runInDurableObject(stub, (instance) => {
      // 部署設定沒變：管理畫面的值繼續生效。
      redeploy(instance, {});
      expect(instance.budgetResetDay).toBe(15);
      // 部署設定改成 20：改用部署的值，畫面標出來源是部署設定。
      redeploy(instance, { GLEANER_BUDGET_RESET_DAY: "20" });
      expect(instance.budgetResetDay).toBe(20);
      expect(byKey(instance.editableSettings(), "GLEANER_BUDGET_RESET_DAY")).toMatchObject({ value: "20", source: "deploy" });
    });
    // 之後再從管理畫面改，又是管理畫面的值生效。
    expect((await stub.settingAction("GLEANER_BUDGET_RESET_DAY", "5")).done).toBe(true);
    await runInDurableObject(stub, (instance) => { expect(instance.budgetResetDay).toBe(5); });
  });

  it("值不對或缺少需要的部署設定時不改，照實說明", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const bad = await stub.settingAction("GLEANER_AUTO_AUDIT_DAYS", "200");
    expect(bad).toMatchObject({ done: false, message: "「自動稽核間隔（天）」要是 1～90 的整數。" });
    expect((await stub.settingAction("GLEANER_AUTO_AUDIT", "maybe")).message).toBe("「自動稽核」只能是開或關。");
    expect((await stub.settingAction("GLEANER_TIMEZONE", "Asia/Tokyo")).message).toBe("沒有這項設定。");
    // 測試環境沒有 Anthropic API key 與卡片資料庫：自動整理、自動稽核都不開。
    const organize = await stub.settingAction("GLEANER_AUTO_ORGANIZE", "1");
    expect(organize.done).toBe(false);
    expect(organize.message).toContain("自動整理需要");
    expect(byKey(organize.editable, "GLEANER_AUTO_ORGANIZE")).toMatchObject({ value: "0", source: "deploy" });
    const audit = await stub.settingAction("GLEANER_AUTO_AUDIT", "1");
    expect(audit.done).toBe(false);
    expect(audit.message).toContain("自動稽核需要");
    // 關掉不需要任何部署設定。
    expect((await stub.settingAction("GLEANER_AUTO_AUDIT", "0")).done).toBe(true);
    await runInDurableObject(stub, (instance) => {
      expect(instance.autoAudit).toBeNull();
      expect(instance.cardWriter).toBeNull();
    });
  });
});

describe("第二批：自動分類與模型", () => {
  const workers = "workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  /** 假的 Workers AI：不連網，回一份分類結果。 */
  const fakeAi = { run: async () => ({ response: { category: "AI", adoption: "參考", summary: "測試", tags: [] } }) };

  it("自動分類可以開關，立刻建立或拿掉分類模型，並同步給 VaultDO（算卡片向量）", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => {
      redeploy(instance, { GLEANER_CLASSIFY: "0" });
      expect(instance.classifier).toBeNull();
    });
    const on = await stub.settingAction("GLEANER_CLASSIFY", "1");
    expect(on.done).toBe(true);
    expect(byKey(on.editable, "GLEANER_CLASSIFY")).toMatchObject({ value: "1", source: "app" });
    await runInDurableObject(stub, (instance) => { expect(instance.classifier).not.toBeNull(); });
    const vault = env.VAULT.get(env.VAULT.idFromName("vault"));
    await runInDurableObject(vault, (instance) => {
      expect(JSON.parse(instance.meta("app_settings") ?? "{}")).toMatchObject({ GLEANER_CLASSIFY: { value: "1", env: "0" } });
      expect(instance.ai).not.toBeNull();
    });
    expect((await stub.settingAction("GLEANER_CLASSIFY", null)).done).toBe(true);
    await runInDurableObject(stub, (instance) => { expect(instance.classifier).toBeNull(); });
    await runInDurableObject(vault, (instance) => {
      expect(JSON.parse(instance.meta("app_settings") ?? "{}")).toEqual({});
      expect(instance.ai).toBeNull();
    });
  });

  it("VaultDO 沒回應時不改，兩邊維持一致", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => {
      redeploy(instance, { GLEANER_CLASSIFY: "0" });
      (instance as unknown as { vault: object }).vault = { applySettings: () => Promise.reject(new Error("vault_timeout")) };
    });
    const res = await stub.settingAction("GLEANER_CLASSIFY", "1");
    expect(res.done).toBe(false);
    expect(res.message).toContain("沒有改");
    expect(byKey(res.editable, "GLEANER_CLASSIFY").source).toBe("deploy");
    await runInDurableObject(stub, (instance) => { expect(instance.classifier).toBeNull(); });
  });

  it("分類模型：缺 API key 的模型不改；整理模型改了就用新的模型寫卡片", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const refused = await stub.settingAction("GLEANER_CLASSIFY_MODELS", `anthropic:claude-haiku-5-5,${workers}`);
    expect(refused).toMatchObject({ done: false, message: "這些模型缺少 API key 或 Workers AI binding，沒有改：anthropic:claude-haiku-5-5。" });
    expect((await stub.settingAction("GLEANER_CLASSIFY_MODELS", workers)).done).toBe(true);
    const model = await stub.settingAction("GLEANER_ORGANIZE_MODEL", "claude-haiku-5-5");
    expect(model.done).toBe(true);
    expect(byKey(model.editable, "GLEANER_ORGANIZE_MODEL")).toMatchObject({ value: "claude-haiku-5-5", source: "app" });
    expect(byKey(model.editable, "GLEANER_ORGANIZE_MODEL").options).toContain("claude-opus-5-5");
    await runInDurableObject(stub, (instance) => {
      redeploy(instance, { ANTHROPIC_API_KEY: "sk-ant-fake-for-test", GLEANER_AUTO_ORGANIZE: "1",
        NOTION_CARDS_DATA_SOURCE_ID: "cards-test" });
      expect(instance.cardWriter?.name).toBe("anthropic:claude-haiku-5-5");
    });
  });

  it("測試：照輸入的值呼叫每個模型一次，不改設定；缺 key 的照實說明", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => { redeploy(instance, { AI: fakeAi } as unknown as Record<string, string>); });
    const res = await stub.settingAction("GLEANER_CLASSIFY_MODELS", `anthropic:claude-haiku-5-5,${workers}`, true);
    expect(res.done).toBe(false);
    expect(res.message).toContain("沒有改設定");
    expect(res.message).toContain("anthropic:claude-haiku-5-5：不能用（缺少 Anthropic API key）");
    expect(res.message).toContain(`${workers}：可以用（Workers AI 免費額度）`);
    expect(byKey(res.editable, "GLEANER_CLASSIFY_MODELS").source).toBe("deploy");
    const ok = await stub.settingAction("GLEANER_CLASSIFY_MODELS", workers, true);
    expect(ok.done).toBe(true);
    const organize = await stub.settingAction("GLEANER_ORGANIZE_MODEL", "claude-haiku-5-5", true);
    expect(organize.message).toContain("claude-haiku-5-5：不能用（缺少 Anthropic API key）");
    expect((await stub.settingAction("GLEANER_LANES", "1", true)).message).toBe("「同時處理數」不用測試。");
    expect((await stub.settingAction("GLEANER_ORGANIZE_MODEL", "gpt-5", true)).message).toContain("Claude 模型的名稱");
  });
});

describe("管理畫面第六版：改設定的路由", () => {
  const testEnv = () => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER) }) as typeof env;
  const url = "https://gleaner.test/app/api/settings";
  const post = async (body: string, owner = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (owner) headers[INIT_DATA_HEADER] = await initData();
    return (await handleMiniApp(new Request(url, { method: "POST", headers, body }), testEnv(), new URL(url)))!;
  };

  it("不是擁有者回 401；GET 回 405；格式不對或未知的設定回 400", async () => {
    expect((await post(JSON.stringify({ key: "GLEANER_LANES", value: "0" }), false)).status).toBe(401);
    expect((await handleMiniApp(new Request(url), testEnv(), new URL(url)))?.status).toBe(405);
    for (const bad of [{ key: "GLEANER_TIMEZONE", value: "Asia/Tokyo" }, { key: "GLEANER_LANES" }, { key: "GLEANER_LANES", value: 1 },
      { value: "1" }, { key: "GLEANER_LANES", value: "1".repeat(301) }, { key: "GLEANER_ORGANIZE_MODEL", value: "x", test: "yes" }]) {
      expect((await post(JSON.stringify(bad))).status).toBe(400);
    }
  });

  it("擁有者改設定與改回部署設定，拿到結果文字與新的設定清單", async () => {
    const res = await post(JSON.stringify({ key: "GLEANER_AUTO_AUDIT_DAYS", value: "14" }));
    expect(res.status).toBe(200);
    const body = await res.json() as SettingActionResponse;
    if (!body.ok) throw new Error(body.error);
    expect(body.result.done).toBe(true);
    expect(byKey(body.result.editable, "GLEANER_AUTO_AUDIT_DAYS")).toMatchObject({ value: "14", source: "app" });
    const back = await (await post(JSON.stringify({ key: "GLEANER_AUTO_AUDIT_DAYS", value: null }))).json() as SettingActionResponse;
    expect(back.ok && byKey(back.result.editable, "GLEANER_AUTO_AUDIT_DAYS").source).toBe("deploy");
  });
});

describe("設定分頁「已連線的 Agent」的路由", () => {
  const testEnv = () => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER) }) as typeof env;
  const url = "https://gleaner.test/app/api/agents";
  const post = async (body: unknown, owner = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (owner) headers[INIT_DATA_HEADER] = await initData();
    return (await handleMiniApp(new Request(url, { method: "POST", headers, body: JSON.stringify(body) }), testEnv(), new URL(url)))!;
  };

  it("不是擁有者回 401；動作或欄位不對回 400；取名找不到連線回 404", async () => {
    expect((await post({ action: "rename", id: "owner:a:b", name: "桌機" }, false)).status).toBe(401);
    for (const bad of [{ action: "rename", id: "owner:a:b" }, { action: "rename", id: "owner:a:b", name: 1 },
      { action: "rename", id: "owner:a:b", name: "字".repeat(161) }, { action: "rename", id: "", name: "桌機" },
      { action: "delete", id: "owner:a:b" }, { action: "revoke" }]) {
      expect((await post(bad)).status).toBe(400);
    }
    const missing = await post({ action: "rename", id: "owner:a:b", name: "桌機" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: "not_found" });
  });
});
