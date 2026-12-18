// 階段 (a) 步驟 6：/status 與失敗通知。假的 Notion 與 Telegram，在本機 workerd 執行，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import { statusText, workerLine } from "../src/core/status-text.ts";
import { missingKeysFromEnv } from "../src/config.ts";
import { formatLog } from "../src/log.ts";
import { ApiError } from "../src/http.ts";
import { ALERT_INTERVAL_SECONDS } from "../src/inbox-do.ts";
import { Telegram } from "../src/telegram.ts";
import type { NotionClient, TelegramClient } from "../src/inbox/host.ts";
import type { CreateEvent } from "../src/notion.ts";

const OWNER = 42;
const START = 1800000000;

// 假 client 只實作測試用到的方法，所以注入時轉成完整型別。
const asNotion = (n: object): NotionClient => n as unknown as NotionClient;
const asTelegram = (t: object): TelegramClient => t as unknown as TelegramClient;

interface FakePage { id: string; key: string; markers: Set<string> }

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  pages = new Map<string, FakePage>();
  failure: "reject" | null = null; // 'reject'：建頁被明確拒絕
  async find(key: string) { return [...this.pages.values()].find((p) => p.key === key)?.id ?? null; }
  async pageState() { return "live"; }
  async hasEvent(id: string, eventId: string) { return this.pages.get(id)!.markers.has(eventId); }
  async create(event: CreateEvent & { id: string }) {
    if (this.failure === "reject") throw new ApiError("remote_error", 400);
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]) });
    return id;
  }
  async append(id: string, event: { id: string }) { this.pages.get(id)!.markers.add(event.id); }
  async probe() {}
}

class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ chat: number; text: string; replyTo: number }> = [];
  alerts: Array<{ chat: number; text: string }> = [];
  failure: "send_lost" | "send_reject" | null = null; // 回覆：'send_lost' 結果不明、'send_reject' 被拒絕
  alertFailure: "rate" | null = null; // 通知：'rate'
  async send(chat: number, text: string, replyTo: number) {
    if (this.failure === "send_reject") throw new ApiError("remote_error", 400);
    this.sent.push({ chat, text, replyTo });
    if (this.failure === "send_lost") throw new ApiError("network");
    return 900 + this.sent.length;
  }
  async edit(_chat: number, _text: string, messageId: number) { return messageId; }
  async notify(chat: number, text: string) {
    if (this.alertFailure === "rate") throw new ApiError("remote_error", 429, 20);
    this.alerts.push({ chat, text });
    return 800 + this.alerts.length;
  }
}

async function setup({ notion = new FakeNotion(), telegram = new FakeTelegram() }: { notion?: FakeNotion; telegram?: FakeTelegram } = {}) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    instance.notion = asNotion(notion);
    instance.telegram = asTelegram(telegram);
    instance.clock = () => clock.now;
  });
  let nextUpdate = 1;
  return {
    stub, notion, telegram, clock,
    async share(text: string) {
      const id = nextUpdate++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000,
        from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, clock.now);
      return stub.ingest(id, share, new Date(clock.now * 1000).toISOString());
    },
    run: () => runInDurableObject(stub, (instance) => instance.alarm()),
    alarmAt: () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm()),
    advance(seconds: number) { clock.now += seconds; },
  };
}

describe("/status", () => {
  it("回覆收件匣與回覆的狀態計數，回在 /status 訊息下", async () => {
    const t = await setup();
    await t.share("https://example.com/a https://example.com/b");
    await t.run();
    t.notion.failure = "reject";
    await t.share("https://example.com/c");
    await t.run();
    await t.share("/status");
    await t.run();
    const reply = t.telegram.sent.at(-1)!;
    expect(reply.replyTo).toBe(3);
    expect(reply.text).toContain("Notion：正常。");
    expect(reply.text).toContain("已存入 2");
    expect(reply.text).toContain("需要人工檢查 1");
  });

  it("/status 寫出 Bot 接的 Worker 網址與版本（#234）", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => {
      instance.rememberOrigin("https://gleaner-release-test.example.workers.dev");
      instance.workerVersion = () => ({ id: "be690eb8-0171-431f-9d06-45d14d2c0c7e", timestamp: "2026-12-18T07:13:28.000Z" });
    });
    await t.share("/status");
    await t.run();
    expect(t.telegram.sent.at(-1)!.text).toContain("連線\nWorker：gleaner-release-test.example.workers.dev，版本 be690eb8（12/18 15:13 建立）");
  });

  it("狀態文字：沒有資料、Notion 設定缺漏、限流暫停", () => {
    const base = { repliesNeedingCheck: 0, lastWrittenSeconds: null, oldestWaitingSeconds: null };
    const text = statusText({ ...base, events: { pending: 2, uncertain: 1, review: 1 }, repliesNeedingCheck: 2,
      notion: { state: "missing" }, lastWrittenSeconds: 90, oldestWaitingSeconds: 7200 });
    expect(text).toBe("Gleaner 狀態\n\n收件匣\n已存入 0・處理中 3・需要人工檢查 1\n最後寫入：1 分鐘前\n" +
      "最早一則等待中的分享：已等 2 小時 0 分鐘\n\n連線\nNotion：設定缺漏，暫停寫入；分享都已保存，補上設定後會自動繼續。\n" +
      "Bot 回覆：2 則沒有確認送達或被拒絕，需要人工檢查。");
    expect(statusText({ ...base, events: { pending: 1 }, notion: { state: "rate_limited", seconds: 61 } }))
      .toContain("Notion：限流中，約 2 分鐘後繼續。");
  });
});

describe("失敗通知", () => {
  it("有 Bot 回覆被拒絕（需要人工檢查）時，另發一則通知；同一批問題只通知一次", async () => {
    const t = await setup();
    t.telegram.failure = "send_reject";
    await t.share("https://example.com/a");
    await t.run();
    expect(t.telegram.alerts).toEqual([{ chat: OWNER,
      text: "Gleaner 需要人工檢查：1 則 Bot 回覆沒有確認送達或被拒絕。傳 /status 查看。" }]);
    t.advance(ALERT_INTERVAL_SECONDS + 1);
    await t.run();
    expect(t.telegram.alerts).toHaveLength(1);
  });

  it("問題變多時再通知，但兩次通知至少相隔一段時間；時間到才補發", async () => {
    const t = await setup();
    t.telegram.failure = "send_reject";
    await t.share("https://example.com/a");
    await t.run();
    await t.share("https://example.com/b");
    await t.run();
    expect(t.telegram.alerts).toHaveLength(1);
    expect(await t.alarmAt()).toBe((START + ALERT_INTERVAL_SECONDS) * 1000);
    t.advance(ALERT_INTERVAL_SECONDS);
    await t.run();
    expect(t.telegram.alerts.map((a) => a.text)).toEqual([
      "Gleaner 需要人工檢查：1 則 Bot 回覆沒有確認送達或被拒絕。傳 /status 查看。",
      "Gleaner 需要人工檢查：2 則 Bot 回覆沒有確認送達或被拒絕。傳 /status 查看。",
    ]);
  });

  it("Notion 設定缺漏時通知一次；分享照常保存", async () => {
    const notion = new FakeNotion();
    notion.token = "";
    const t = await setup({ notion });
    await t.share("https://example.com/a");
    await t.run();
    await t.share("https://example.com/b");
    await t.run();
    expect(t.telegram.alerts.map((a) => a.text)).toEqual([
      "Gleaner 無法寫入 Notion：設定缺漏。分享都已保存，補上設定後會自動繼續。",
    ]);
  });

  it("事件被擋住時另發通知：回覆只會被編輯，編輯不會跳通知", async () => {
    const t = await setup();
    t.notion.failure = "reject";
    await t.share("https://example.com/a");
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["Notion 尚未完成；分享已保存在 Gleaner，需要人工檢查。"]);
    expect(t.telegram.alerts.map((a) => a.text)).toEqual(["Gleaner 需要人工檢查：1 個網址沒有寫進 Notion。傳 /status 查看。"]);
  });

  it("通知發送結果不明時不補發；被限流則照 Retry-After 之後重送", async () => {
    const lost = await setup();
    lost.telegram.failure = "send_reject";
    const notify = lost.telegram.notify.bind(lost.telegram);
    lost.telegram.notify = async (...args) => { await notify(...args); throw new ApiError("network"); };
    await lost.share("https://example.com/a");
    await lost.run();
    lost.advance(ALERT_INTERVAL_SECONDS + 1);
    await lost.run();
    expect(lost.telegram.alerts).toHaveLength(1);

    const rate = await setup();
    rate.telegram.failure = "send_reject";
    await rate.share("https://example.com/a");
    rate.telegram.alertFailure = "rate";
    await rate.run();
    expect(rate.telegram.alerts).toHaveLength(0);
    expect(await rate.alarmAt()).toBe((START + 20) * 1000);
    rate.telegram.alertFailure = null;
    rate.advance(20);
    await rate.run();
    expect(rate.telegram.alerts).toHaveLength(1);
  });

  it("通知被明確拒絕（400）：等滿間隔再試，alarm 不會立刻重來", async () => {
    const t = await setup();
    t.telegram.failure = "send_reject";
    await t.share("https://example.com/a");
    t.telegram.notify = async () => { throw new ApiError("remote_error", 400); };
    await t.run();
    expect(await t.alarmAt()).toBe((START + ALERT_INTERVAL_SECONDS) * 1000);
  });

  it("通知不接在任何訊息下，只發給擁有者", async () => {
    const calls: Array<{ url: string | URL | Request; body: unknown }> = [];
    const tg = new Telegram("123:fake", { wait: async () => {}, fetcher: async (url, options) => {
      calls.push({ url, body: JSON.parse(String(options?.body)) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 5, chat: { id: OWNER } } }));
    } });
    expect(await tg.notify(OWNER, "hi")).toBe(5);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:fake/sendMessage");
    expect(calls[0]!.body).toEqual({ chat_id: OWNER, text: "hi", link_preview_options: { is_disabled: true } });
  });
});

describe("log 格式（架構第 1 節 #9）", () => {
  it("時間格式固定；網址、原文、token 這類值不會出現", () => {
    const line = formatLog("INFO", "reply_sent", {
      attempt: 2, url: "https://example.com/a", text: "私人備註", token: "123:abc def", chat: OWNER,
    }, new Date("2026-11-24T01:02:03Z"));
    expect(line).toBe("[2026-11-24 01:02:03] [INFO] reply_sent attempt=2"); // chat ID 也不記
  });

  it("遠端 MCP 的診斷欄位：種類與授權 ID 前 4 碼會記下", () => {
    const line = formatLog("INFO", "oauth_token", { kind: "authorization_code", status: 200, grant: "abcD" }, new Date("2026-12-13T08:02:38Z"));
    expect(line).toBe("[2026-12-13 08:02:38] [INFO] oauth_token kind=authorization_code status=200 grant=abcD");
  });
});

describe("新手模式（#54）：沒設定的選用金鑰在 /status 說明", () => {
  const base = { events: {}, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: null, oldestWaitingSeconds: null };

  it("兩把金鑰都有：不多一段", () => {
    expect(statusText({ ...base, missingKeys: { anthropic: false, youtube: false, autoOrganize: true } })).not.toContain("沒有設定");
  });

  it("沒有 Anthropic key：說明分類只用免費模型、自動整理與 /audit 不能用；自動整理開著時另外提醒", () => {
    const text = statusText({ ...base, missingKeys: { anthropic: true, youtube: false, autoOrganize: false } });
    expect(text).toContain("Claude：沒有設定 API key（ANTHROPIC_API_KEY）。自動分類只用免費的 Workers AI，自動整理與 /audit 不能用。");
    expect(text).not.toContain("GLEANER_AUTO_ORGANIZE");
    expect(statusText({ ...base, missingKeys: { anthropic: true, youtube: false, autoOrganize: true } }))
      .toContain("自動整理已開啟（GLEANER_AUTO_ORGANIZE），但沒有 Claude key，不會寫卡片。");
  });

  it("Worker 的網址與版本（#234）：放在「連線」第一行；沒有網址只寫版本，沒有版本不寫", () => {
    const version = { id: "be690eb8-0171-431f-9d06-45d14d2c0c7e", timestamp: "2026-12-18T07:13:28.000Z" };
    const line = workerLine("https://gleaner-release-test.example.workers.dev", version, "Asia/Taipei");
    expect(line).toBe("Worker：gleaner-release-test.example.workers.dev，版本 be690eb8（12/18 15:13 建立）");
    expect(workerLine("", version, "Asia/Taipei")).toBe("Worker：版本 be690eb8（12/18 15:13 建立）");
    expect(workerLine("https://a.workers.dev", { id: "be690eb8-0171", timestamp: "" }, "Asia/Taipei")).toBe("Worker：a.workers.dev，版本 be690eb8");
    expect(workerLine("https://a.workers.dev", null, "Asia/Taipei")).toBeNull();
    const text = statusText({ ...base, worker: line });
    expect(text).toContain(`連線\n${line}\nNotion：`);
    expect(statusText(base)).not.toContain("Worker：");
  });

  it("沒有 YouTube key：說明只讀得到標題與作者；段落放在「連線」之前", () => {
    const text = statusText({ ...base, missingKeys: { anthropic: false, youtube: true, autoOrganize: false } });
    expect(text).toContain("選用的金鑰\nYouTube：沒有設定 API key（YOUTUBE_API_KEY）。YouTube 影片只讀得到標題與作者。");
    expect(text.indexOf("選用的金鑰")).toBeLessThan(text.indexOf("連線"));
  });

  it("missingKeysFromEnv：空字串與沒有設定都算沒有", () => {
    expect(missingKeysFromEnv({ ANTHROPIC_API_KEY: "", GLEANER_AUTO_ORGANIZE: "1" }))
      .toEqual({ anthropic: true, youtube: true, autoOrganize: true });
    expect(missingKeysFromEnv({ ANTHROPIC_API_KEY: "k", YOUTUBE_API_KEY: "y" }))
      .toEqual({ anthropic: false, youtube: false, autoOrganize: false });
  });

  it("/status 的回覆帶上這一段（測試環境沒有 Anthropic 與 YouTube key）", async () => {
    const stub = env.INBOX.get(env.INBOX.idFromName("status-missing-keys"));
    const keys = await runInDurableObject(stub, (instance) => (instance as unknown as { missingKeys: unknown }).missingKeys);
    expect(keys).toEqual({ anthropic: true, youtube: true, autoOrganize: false });
  });
});
