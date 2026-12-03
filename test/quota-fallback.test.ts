// 額度用完時的回覆（2026-12-01 使用者決定）：Durable Object 的免費額度用完、資料庫不能用時，
// Worker 直接回覆 Telegram。指令說明暫時無法執行與恢復時間；分享說明還沒存入、恢復後會自動存入（Telegram 會重送）。
import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { HELP_TEXT } from "../src/telegram.ts";
import { FALLBACK_WINDOW_SECONDS, INGEST_COMMITTED, fallbackPlan, isQuotaError } from "../src/quota-fallback.ts";
import { handleWebhook } from "../src/webhook.ts";
import { COMMAND_KINDS } from "../src/inbox/ingest.ts";

const QUOTA = new Error("Exceeded allowed rows read in Durable Objects free tier.");
// 2026-11-30 17:41 UTC = 台灣 12/01 01:41；每日額度在 12/01 00:00 UTC（台灣 08:00）重置。
const NOW = Date.UTC(2026, 10, 30, 17, 41) / 1000;
const AT = { now: NOW, timeZone: "Asia/Taipei" };

describe("判斷是不是額度用完", () => {
  it("Durable Object 免費額度用完的錯誤（讀取、寫入）才算；其他錯誤不算", () => {
    expect(isQuotaError(QUOTA)).toBe(true);
    expect(isQuotaError(new Error("Exceeded allowed rows written in Durable Objects free tier."))).toBe(true);
    expect(isQuotaError(new Error("Network connection lost."))).toBe(false);
    expect(isQuotaError(new TypeError("x is undefined"))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });
});

describe("額度用完時回什麼", () => {
  it("/help 與編輯提醒照常回完整的固定文字；指令不保留（回 200）", () => {
    expect(fallbackPlan("help", AT)).toEqual({ text: HELP_TEXT, retry: false });
    expect(fallbackPlan("edited", AT)?.retry).toBe(false);
  });

  it("其他指令：說明暫時無法執行、何時恢復、恢復後再傳一次；不保留（回 200）", () => {
    expect(fallbackPlan("status", AT)).toEqual({ retry: false,
      text: "暫時無法執行 /status：Cloudflare 免費額度（資料庫）今天已用完，預計 12/01 08:00（UTC+8）恢復。恢復後請再傳一次。" });
    for (const kind of ["usage", "retry", "export", "backfill"]) expect(fallbackPlan(kind, AT)?.text).toContain(`/${kind}`);
  });

  it("分享：說明還沒存入、恢復後會自動存入，不說「已存入」；讓 Telegram 重送（回 500）", () => {
    const plan = fallbackPlan("links", AT);
    expect(plan).toEqual({ retry: true,
      text: "已收到，但 Cloudflare 免費額度（資料庫）今天已用完，暫時無法存入 Notion。預計 12/01 08:00（UTC+8）恢復後會自動存入，不用重傳。" });
    expect(plan?.text).not.toContain("已存入");
    expect(fallbackPlan("media", AT)?.retry).toBe(true);
    expect(fallbackPlan("no_url", AT)).toEqual({ retry: true,
      text: "已收到，但 Cloudflare 免費額度（資料庫）今天已用完，暫時無法處理。預計 12/01 08:00（UTC+8）恢復後會自動處理，不用重傳。" });
  });

  it("每一個指令都有備用回覆且不讓 Telegram 重送（#135：漏掉 /block 會回 500、卡住佇列）", () => {
    for (const kind of COMMAND_KINDS) {
      const plan = fallbackPlan(kind, AT);
      expect(plan, kind).not.toBeNull();
      expect(plan?.retry, kind).toBe(false);
    }
    expect(fallbackPlan("block", AT)?.text).toContain("/block");
  });

  it("時間依設定的時區", () => {
    expect(fallbackPlan("status", { now: NOW, timeZone: "Asia/Tokyo" })?.text).toContain("12/01 09:00（UTC+9）");
  });
});

// webhook：用假的 InboxDO（丟出額度用完的錯誤）與假的 Telegram，不連網。
const OWNER = 42;
const SECRET = "test-secret";
function request(update: unknown): Request {
  return new Request("http://local/telegram/webhook", { method: "POST", body: JSON.stringify(update),
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRET } });
}
function update(id: number, text: string, sentAt = NOW) {
  return { update_id: id, message: { message_id: id, date: sentAt, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text } };
}
function setup(error: Error = QUOTA) {
  const sent: { chat: number; text: string; replyTo: number }[] = [];
  const env = {
    TELEGRAM_BOT_TOKEN: "fake-token", TELEGRAM_ALLOWED_USER_ID: String(OWNER), TELEGRAM_WEBHOOK_SECRET: SECRET,
    NOTION_TOKEN: "fake", NOTION_DATA_SOURCE_ID: "fake", GLEANER_TIMEZONE: "Asia/Taipei",
    INBOX: { idFromName: () => "inbox", get: () => ({ ingest: async () => { throw error; } }) },
  } as unknown as Env; // 測試只用到上面這些欄位
  const telegram = { send: async (chat: number, text: string, replyTo: number) => { sent.push({ chat, text, replyTo }); return 1; } };
  const notified = new Set<number>();
  const call = (u: unknown, at = NOW) => handleWebhook(request(u), env, () => at * 1000, { telegram, notified });
  return { sent, call };
}

describe("webhook：額度用完時", () => {
  it("指令：直接回覆並回 200（Telegram 不再重送）", async () => {
    const t = setup();
    const res = await t.call(update(1, "/status"));
    expect(res.status).toBe(200);
    expect(t.sent).toEqual([{ chat: OWNER, replyTo: 1,
      text: "暫時無法執行 /status：Cloudflare 免費額度（資料庫）今天已用完，預計 12/01 08:00（UTC+8）恢復。恢復後請再傳一次。" }]);
  });

  it("分享：回覆一次並回 500 讓 Telegram 重送；重送時不再回覆", async () => {
    const t = setup();
    expect((await t.call(update(2, "https://example.com/a"))).status).toBe(500);
    expect((await t.call(update(2, "https://example.com/a"), NOW + 30)).status).toBe(500);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].text).toContain("暫時無法存入 Notion");
  });

  it("訊息已經超過通知時限（例如 Telegram 幾分鐘後的重送）：不回覆，只回 500", async () => {
    const t = setup();
    const res = await t.call(update(3, "https://example.com/b", NOW - FALLBACK_WINDOW_SECONDS - 1));
    expect(res.status).toBe(500);
    expect(t.sent).toEqual([]);
  });

  it("指令晚到（超過通知時限）也一定回覆：指令回 200 不會重送，不回覆就會無聲消失（egm 審查）", async () => {
    const t = setup();
    const res = await t.call(update(5, "/usage", NOW - FALLBACK_WINDOW_SECONDS - 600));
    expect(res.status).toBe(200);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].text).toContain("暫時無法執行 /usage");
  });

  it("已經存進資料庫之後才遇到額度用完：不回覆「請再傳一次」，回 500 讓 Telegram 重送（恢復後照常執行，不會執行兩次）", async () => {
    const t = setup(new Error(`${INGEST_COMMITTED}: ${QUOTA.message}`));
    expect((await t.call(update(6, "/export"))).status).toBe(500);
    expect((await t.call(update(7, "https://example.com/c"))).status).toBe(500);
    expect(t.sent).toEqual([]);
  });

  it("不是額度用完的錯誤：照舊回 500、不回覆", async () => {
    const t = setup(new Error("Network connection lost."));
    expect((await t.call(update(4, "/status"))).status).toBe(500);
    expect(t.sent).toEqual([]);
  });
});

describe("InboxDO.ingest：存入之後才出錯", () => {
  it("錯誤加上已存入的標記，資料已經在資料庫裡", async () => {
    const stub = testEnv.INBOX.get(testEnv.INBOX.newUniqueId());
    const out = await runInDurableObject(stub, async (instance) => {
      // 排 alarm 時才遇到額度用完（交易已經提交）。
      instance.schedule.scheduleAt = async () => { throw QUOTA; };
      const share = { id: "42:9", chatId: 42, text: "/status", kind: "status", receivedAt: "2026-11-30T17:41:00.000Z",
        sharedAt: "2026-11-30T17:41:00.000Z", events: [] };
      const error = await instance.ingest(9, share, "2026-11-30T17:41:00.000Z").then(() => null, (e: unknown) => e);
      const stored = instance.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE id = '42:9'").one().n;
      return { message: error instanceof Error ? error.message : String(error), stored };
    });
    expect(out.message.startsWith(INGEST_COMMITTED)).toBe(true);
    expect(isQuotaError(new Error(out.message))).toBe(true);
    expect(out.stored).toBe(1);
  }, 20_000); // 第一次啟動 Durable Object 要載入整個 Worker（含加密套件），全套測試同時跑時可能超過 5 秒。
});

describe("webhook：按鈕處理失敗（#93）", () => {
  it("pressButton 丟出例外時 webhook 自己回應按鈕，不讓按鈕一直轉圈", async () => {
    const answers: { id: string; text: string }[] = [];
    const env = {
      TELEGRAM_BOT_TOKEN: "fake-token", TELEGRAM_ALLOWED_USER_ID: String(OWNER), TELEGRAM_WEBHOOK_SECRET: SECRET,
      NOTION_TOKEN: "fake", NOTION_DATA_SOURCE_ID: "fake", GLEANER_TIMEZONE: "Asia/Taipei",
      INBOX: { idFromName: () => "inbox", get: () => ({ pressButton: async () => { throw QUOTA; } }) },
    } as unknown as Env; // 測試只用到上面這些欄位
    const telegram = { send: async () => 1, answer: async (id: string, text: string) => { answers.push({ id, text }); } };
    const res = await handleWebhook(request({ update_id: 5, callback_query: { id: "cb-9", data: "undo:1", from: { id: OWNER },
      message: { message_id: 3, chat: { id: OWNER } } } }), env, () => NOW * 1000, { telegram });
    expect(res.status).toBe(200);
    expect(answers).toEqual([{ id: "cb-9", text: "現在無法處理，請稍後再按一次。" }]);
  });
});
