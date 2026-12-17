// 首頁與自動設定 webhook（#54 第 3 個 PR）。全部用假資料，不連 Telegram：Telegram API 一律注入假的。
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { WEBHOOK_PATH, handleWebhook } from "../src/webhook.ts";
import { webhookSecret } from "../src/config.ts";
import { type WebhookApi, ensureWebhook, homePage } from "../src/home.ts";

const TOKEN = "123456:fake-token-for-test";
const BASE = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: "42", NOTION_TOKEN: "fake-notion",
  NOTION_INBOX_DATA_SOURCE_ID: "fake-ds", GLEANER_AUTO_WEBHOOK: "1" };

function fakeApi(url: string | Error) {
  const calls: Array<{ method: string; url?: string; secret?: string }> = [];
  const api: WebhookApi = {
    async info() { calls.push({ method: "info" }); if (url instanceof Error) throw url; return { url }; },
    async set(target, secret) { calls.push({ method: "set", url: target, secret }); },
  };
  return { api, calls };
}

describe("webhookSecret", () => {
  it("有設定 TELEGRAM_WEBHOOK_SECRET 就用它", async () => {
    expect(await webhookSecret({ TELEGRAM_WEBHOOK_SECRET: "given", TELEGRAM_BOT_TOKEN: TOKEN })).toBe("given");
  });

  it("沒設定時由 Bot token 推導：固定、符合 Telegram 規格、不含 token", async () => {
    const a = await webhookSecret({ TELEGRAM_WEBHOOK_SECRET: "", TELEGRAM_BOT_TOKEN: TOKEN });
    const b = await webhookSecret({ TELEGRAM_BOT_TOKEN: TOKEN });
    expect(a).toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{1,256}$/u);
    expect(a).not.toContain("fake-token");
    expect(await webhookSecret({ TELEGRAM_BOT_TOKEN: `${TOKEN}x` })).not.toBe(a);
  });

  it("secret 與 token 都沒有時回 null", async () => {
    expect(await webhookSecret({})).toBeNull();
    expect(await webhookSecret({ TELEGRAM_WEBHOOK_SECRET: "", TELEGRAM_BOT_TOKEN: "" })).toBeNull();
  });
});

describe("ensureWebhook", () => {
  const origin = "https://gleaner.example.workers.dev";

  it("沒有 webhook 時設成這個 Worker 的網址，secret 用推導出來的值", async () => {
    const { api, calls } = fakeApi("");
    expect(await ensureWebhook(BASE, origin, api)).toBe("set_now");
    expect(calls[1]).toEqual({ method: "set", url: `${origin}${WEBHOOK_PATH}`,
      secret: await webhookSecret({ TELEGRAM_BOT_TOKEN: TOKEN }) });
  });

  it("已經指向這個 Worker 就不再設定", async () => {
    const { api, calls } = fakeApi(`${origin}${WEBHOOK_PATH}`);
    expect(await ensureWebhook(BASE, origin, api)).toBe("ours");
    expect(calls.map((c) => c.method)).toEqual(["info"]);
  });

  it("指向其他網址時不覆蓋", async () => {
    const { api, calls } = fakeApi("https://elsewhere.example/telegram/webhook");
    expect(await ensureWebhook(BASE, origin, api)).toBe("other");
    expect(calls.map((c) => c.method)).toEqual(["info"]);
  });

  it("GLEANER_AUTO_WEBHOOK 不是 1 時完全不呼叫 Telegram（npm run deploy 與本機開發）", async () => {
    for (const value of [undefined, "0", ""]) {
      const { api, calls } = fakeApi("");
      expect(await ensureWebhook({ ...BASE, GLEANER_AUTO_WEBHOOK: value }, origin, api)).toBe("disabled");
      expect(calls).toEqual([]);
    }
  });

  it("必填設定不完整時不呼叫 Telegram", async () => {
    for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID", "NOTION_TOKEN", "NOTION_INBOX_DATA_SOURCE_ID"]) {
      const { api, calls } = fakeApi("");
      expect(await ensureWebhook({ ...BASE, [name]: "" }, origin, api)).toBe("missing_config");
      expect(calls).toEqual([]);
    }
  });

  it("不是 https 的網址（本機）不設定", async () => {
    const { api, calls } = fakeApi("");
    expect(await ensureWebhook(BASE, "http://localhost:8787", api)).toBe("not_https");
    expect(calls).toEqual([]);
  });

  it("Telegram 出錯時回 failed", async () => {
    const { api } = fakeApi(new Error("network"));
    expect(await ensureWebhook(BASE, origin, api)).toBe("failed");
  });
});

describe("homePage", () => {
  it("列出缺少的必填設定與選用 key，不含任何值", () => {
    const html = homePage({ ...BASE, NOTION_TOKEN: "", ANTHROPIC_API_KEY: "sk-secret-value" }, "missing_config");
    expect(html).toContain("NOTION_TOKEN");
    expect(html).toContain("YOUTUBE_API_KEY");
    expect(html).not.toContain("sk-secret-value");
    expect(html).not.toContain("fake-token");
    expect(html).not.toContain("fake-ds");
  });

  it("列出 Notion 收件匣與卡片資料庫的檢查結果與修法（#224）", () => {
    const html = homePage(BASE, "ours", { inbox: { state: "ok" }, cards: { state: "not_found" } });
    expect(html).toContain("收件匣：正常。");
    expect(html).toContain("卡片資料庫：找不到");
    expect(html).toContain("NOTION_CARDS_DATA_SOURCE_ID");
    expect(homePage(BASE, "ours", { inbox: { state: "forbidden" }, cards: null })).not.toContain("卡片資料庫");
    expect(homePage(BASE, "ours")).not.toContain("<h2>Notion</h2>");
  });

  it("每種 webhook 狀態都有說明", () => {
    const states = ["set_now", "ours", "other", "disabled", "missing_config", "not_https", "failed"] as const;
    const texts = states.map((s) => homePage(BASE, s));
    expect(new Set(texts).size).toBe(states.length);
  });
});

describe("Worker 首頁與推導的 secret", () => {
  it("GET / 回 HTML（測試環境 GLEANER_AUTO_WEBHOOK=0，不連 Telegram）", async () => {
    const res = await exports.default.fetch("http://local/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Gleaner");
  });

  it("沒設定 TELEGRAM_WEBHOOK_SECRET 時，webhook 接受推導出來的 secret", async () => {
    const derived = await webhookSecret({ TELEGRAM_BOT_TOKEN: TOKEN }) ?? "";
    const testEnv = { ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_WEBHOOK_SECRET: "" } as Env;
    // 陌生人的訊息：通過驗證後只記 update_id，不發 Telegram、不寫 Notion。
    const body = JSON.stringify({ update_id: 990001, message: { message_id: 1, date: 1700000000, from: { id: 7 },
      chat: { id: 7, type: "private" }, text: "hi" } });
    const send = (secret: string) => handleWebhook(new Request(`http://local${WEBHOOK_PATH}`, { method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret }, body }), testEnv);
    expect((await send("wrong")).status).toBe(401);
    expect((await send(derived)).status).toBe(200);
  });
});
