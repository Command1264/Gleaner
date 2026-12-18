// 批次回覆、寫入失敗通知與 /status 的 Notion 檢查。假的 Notion 與 Telegram，在本機 workerd 執行，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import { batchReplyText } from "../src/core/reply-text.ts";
import { formatElapsed, statusText } from "../src/core/status-text.ts";
import { ApiError } from "../src/http.ts";
import type { NotionClient, ReadyEvent, TelegramClient } from "../src/inbox/host.ts";
import {
  ALERT_INTERVAL_SECONDS, BATCH_MAX_MESSAGES, BATCH_MAX_SECONDS, BATCH_WINDOW_SECONDS, MAX_ATTEMPTS,
} from "../src/inbox-do.ts";
import { NO_URL_TEXT } from "../src/telegram.ts";
import { chunk } from "../src/core/notion-text.ts";
import { Notion } from "../src/notion.ts";

const OWNER = 42;
const START = 1800000000;

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  pages = new Map<string, { id: string; key: string; markers: Set<string> }>();
  failure: "reject" | null = null; // 'reject'：建頁被明確拒絕
  probeFailure: ApiError | null = null; // ApiError：/status 檢查 Notion 時丟出
  probes = 0;
  async find(key: string): Promise<string | null> { return [...this.pages.values()].find((p) => p.key === key)?.id ?? null; }
  async pageState() { return "live"; }
  async hasEvent(id: string, eventId: string) { return this.pages.get(id)?.markers.has(eventId) ?? false; }
  async create(event: ReadyEvent) {
    if (this.failure === "reject") throw new ApiError("remote_error", 400);
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]) });
    return id;
  }
  async append(id: string, event: ReadyEvent) { this.pages.get(id)?.markers.add(event.id); }
  async probe() {
    this.probes++;
    if (this.probeFailure) throw this.probeFailure;
  }
}

class FakeTelegram {
  token = "fake-telegram-token";
  sent: { chat: number; text: string; replyTo: number }[] = [];
  edits: { chat: number; text: string; messageId: number }[] = [];
  alerts: { chat: number; text: string }[] = [];
  async send(chat: number, text: string, replyTo: number) { this.sent.push({ chat, text, replyTo }); return 900 + this.sent.length; }
  async edit(chat: number, text: string, messageId: number) { this.edits.push({ chat, text, messageId }); return messageId; }
  async notify(chat: number, text: string) { this.alerts.push({ chat, text }); return 800 + this.alerts.length; }
}

async function setup({ notion = new FakeNotion(), telegram = new FakeTelegram() } = {}) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    // 假 client 只實作這個測試會用到的方法，注入時轉成完整型別。
    instance.notion = notion as unknown as NotionClient;
    // 這組測試專門算每次 alarm 的寫入量與時序：關掉收到分享就立刻寫入（另有測試，#86 第二段）。
    instance.immediateWrite = false;
    instance.telegram = telegram satisfies TelegramClient;
    instance.owner = OWNER;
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
    async drain(limit = 50) {
      for (let i = 0; i < limit; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    replies: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT message_id, text, state FROM replies ORDER BY rowid").toArray()),
    advance(seconds: number) { clock.now += seconds; },
  };
}

describe("批次回覆", () => {
  it("窗口內連續傳的訊息合併成一則回覆，回在第一則下面", async () => {
    const t = await setup();
    for (let i = 0; i < 5; i++) {
      await t.share(`https://example.com/${i}`);
      t.advance(BATCH_WINDOW_SECONDS - 1);
    }
    t.advance(BATCH_WINDOW_SECONDS);
    await t.drain();
    expect(t.telegram.sent).toHaveLength(1);
    expect(t.telegram.sent[0].replyTo).toBe(1);
    const final = t.telegram.edits.at(-1)?.text ?? t.telegram.sent[0].text;
    expect(final).toContain("這批 5 則訊息已處理完成");
    expect(final).toContain("已存入 Notion：5/5");
    expect(await t.replies()).toHaveLength(1);
  });

  it("超過窗口才傳的訊息另起一批，各自回覆", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(BATCH_WINDOW_SECONDS + 1);
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.telegram.sent.map((s) => [s.replyTo, s.text])).toEqual([
      [1, "已存入 Notion 收件匣。"],
      [2, "已存入 Notion 收件匣。"],
    ]);
  });

  it("一批有時間與則數上限，到了就另起一批", async () => {
    const t = await setup();
    const seen = new Set();
    for (let i = 0; i < Math.ceil(BATCH_MAX_SECONDS / 5) + 2; i++) {
      await t.share(`https://example.com/t${i}`);
      t.advance(5);
    }
    for (const r of await t.replies()) seen.add(r.message_id);
    expect(seen.size).toBe(2);

    const u = await setup();
    for (let i = 0; i < BATCH_MAX_MESSAGES + 1; i++) await u.share(`https://example.com/n${i}`);
    expect(await u.replies()).toHaveLength(2);
  });

  it("沒有網址的訊息併入批次計數；/help、/status 單獨立刻回覆", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.share("只有文字");
    await t.share("/help");
    await t.share("/status");
    await t.drain();
    t.advance(BATCH_WINDOW_SECONDS + 1);
    await t.drain();
    expect(await t.replies()).toHaveLength(3);
    const batch = [...t.telegram.sent, ...t.telegram.edits].filter((s) => s.text.startsWith("這批")).at(-1);
    expect(batch?.text).toContain("沒有網址：1 則");
    expect(batch?.text).toContain("已存入 Notion：1/1");
  });

  it("只有一則沒有網址的訊息：照舊回提示", async () => {
    const t = await setup();
    await t.share("只有文字");
    await t.drain();
    expect(t.telegram.sent).toEqual([{ chat: OWNER, text: NO_URL_TEXT, replyTo: 1 }]);
  });

  it("單則訊息已回覆「已存入」後，窗口內又傳一則：編輯成批次回覆，不另發", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣。"]);
    t.advance(3);
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.telegram.sent).toHaveLength(1);
    expect(t.telegram.edits.at(-1)?.text).toContain("已存入 Notion：2/2");
  });
});

describe("批次回覆文字", () => {
  const ev = (state: string, url = "https://example.com/x", extra = {}) =>
    ({ state, reason: null, dependency_blocked: 0, original_url: url, ...extra });

  it("進度條只算已存入；處理中與需要人工檢查分開列", () => {
    const { text, final, progress } = batchReplyText({ messages: 4, noUrl: 1,
      events: [ev("done"), ev("done"), ev("pending"), ev("blocked", "https://example.com/bad")] });
    expect(text).toBe([
      "這批 4 則訊息處理中。",
      "已存入 Notion：2/4 █████░░░░░",
      "處理中：1",
      "需要人工檢查：1",
      "・https://example.com/bad",
      "沒有網址：1 則（沒有寫進 Notion）",
    ].join("\n"));
    expect(final).toBe(false);
    expect(progress).toBe(false);
  });

  it("全部完成：標題改成已處理完成，final", () => {
    const r = batchReplyText({ messages: 2, noUrl: 0, events: [ev("done"), ev("done")] });
    expect(r.text).toBe("這批 2 則訊息已處理完成。\n已存入 Notion：2/2 ██████████");
    expect(r.final).toBe(true);
  });

  it("需要人工檢查的網址最多列 5 個，其餘寫另有幾個；過長的網址截斷", () => {
    const long = `https://example.com/${"a".repeat(200)}`;
    const events = [ev("review", long), ...Array.from({ length: 6 }, (_, i) => ev("blocked", `https://e.com/${i}`))];
    const { text } = batchReplyText({ messages: 7, noUrl: 0, events });
    expect(text).toContain("需要人工檢查：7");
    expect(text?.match(/^・http/gmu)).toHaveLength(5);
    expect(text).toContain("・另有 2 個");
    expect(text).not.toContain(long);
    expect(text).toContain("…");
  });

  it("全部都只是寫入中：progress，可以等寬限期", () => {
    expect(batchReplyText({ messages: 2, noUrl: 0, events: [ev("pending"), ev("done")] }).progress).toBe(true);
  });
});

describe("寫入失敗通知", () => {
  it("事件轉成需要人工檢查時另發通知（編輯回覆不會跳通知）", async () => {
    const t = await setup();
    t.notion.failure = "reject";
    await t.share("https://example.com/a");
    await t.drain();
    expect(t.telegram.alerts).toHaveLength(1);
    expect(t.telegram.alerts[0].text).toBe("Gleaner 需要人工檢查：1 個網址沒有寫進 Notion。傳 /status 查看。");
  });

  it("同一批問題只通知一次；變多時隔滿間隔再通知", async () => {
    const t = await setup();
    t.notion.failure = "reject";
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(BATCH_WINDOW_SECONDS + 1);
    await t.drain();
    expect(t.telegram.alerts).toHaveLength(1);
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.telegram.alerts).toHaveLength(1);
    t.advance(ALERT_INTERVAL_SECONDS);
    await t.drain();
    expect(t.telegram.alerts.at(-1)?.text).toContain("2 個網址");
  });

  it("暫時性錯誤先重試，次數用完才通知", async () => {
    const t = await setup();
    t.notion.find = async () => { throw new ApiError("network"); };
    await t.share("https://example.com/a");
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      await t.drain();
      t.advance(3601);
    }
    expect(t.telegram.alerts).toHaveLength(0);
    await t.drain();
    expect(t.telegram.alerts).toHaveLength(1);
  });
});

describe("/status 的 Notion 檢查", () => {
  it("收到 /status 時實際檢查 Notion，並附最後寫入與最早等待時間", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(600);
    t.notion.failure = "reject";
    t.notion.find = async () => { throw new ApiError("network"); };
    await t.share("https://example.com/b");
    t.advance(120);
    await t.share("/status");
    await t.run();
    const text = t.telegram.sent.find((s) => s.replyTo === 3)?.text;
    expect(t.notion.probes).toBe(1);
    expect(text).toContain("Notion：正常");
    expect(text).toContain("最後寫入：12 分鐘前");
    expect(text).toContain("最早一則等待中的分享：已等 2 分鐘");
  });

  it("Notion 回 401、404、429 或沒有回應：顯示對應原因", async () => {
    const cases: [ApiError, string][] = [
      [new ApiError("remote_error", 401), "Notion：權杖失效"],
      [new ApiError("remote_error", 404), "Notion：找不到收件匣"],
      // ID 格式不對時 Notion 回 400（#194）：以前只顯示「沒有回應」，現在說明要貼收件匣資料庫的網址。
      [new ApiError("remote_error", 400), "NOTION_INBOX_DATA_SOURCE_ID"],
      [new ApiError("remote_error", 429, 120), "Notion：限流中"],
      [new ApiError("network"), "Notion：沒有回應"],
    ];
    for (const [error, expected] of cases) {
      const t = await setup();
      t.notion.probeFailure = error;
      await t.share("/status");
      await t.run();
      expect(t.telegram.sent[0].text).toContain(expected);
    }
  });

  it("時間格式", () => {
    expect(formatElapsed(30)).toBe("不到 1 分鐘");
    expect(formatElapsed(150)).toBe("2 分鐘");
    expect(formatElapsed(3 * 3600 + 5 * 60)).toBe("3 小時 5 分鐘");
    expect(formatElapsed(2 * 86400 + 3 * 3600)).toBe("2 天 3 小時");
  });

  it("狀態文字：沒有寫入過也沒有等待中的分享", () => {
    const text = statusText({ events: {}, repliesNeedingCheck: 0, notion: { state: "ok" },
      lastWrittenSeconds: null, oldestWaitingSeconds: null });
    expect(text).toBe("Gleaner 狀態\n\n收件匣\n還沒有收到網址。\n最後寫入：還沒有\n\n連線\nNotion：正常。\nBot 回覆：正常。");
  });
});


describe("其他修正", () => {
  it("升級前的舊回覆（沒有批次時間）不會被新訊息併入", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await runInDurableObject(t.stub, (_i, state) => state.storage.sql.exec("UPDATE replies SET started_at = 0, last_at = 0"));
    await t.share("https://example.com/b");
    expect(await t.replies()).toHaveLength(2);
  });

  it("第一則回覆正在送出時傳來的訊息仍併入同一批，送出後依新的計數編輯", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    const telegram = t.telegram;
    const send = telegram.send.bind(telegram);
    const update = { update_id: 2, message: { message_id: 2, date: 1700000000,
      from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text: "https://example.com/b" } };
    const { share } = await parseUpdate(update, OWNER, t.clock.now);
    const instance = await runInDurableObject(t.stub, (i) => i);
    telegram.send = async (...args) => {
      telegram.send = send;
      // 模擬 alarm 等 Telegram 回應時收件插進來：此時回覆是 sending
      expect(instance.sql.exec("SELECT state FROM replies").one().state).toBe("sending");
      await instance.ingest(2, share, new Date(t.clock.now * 1000).toISOString());
      return send(...args);
    };
    await t.drain();
    expect(await t.replies()).toHaveLength(1);
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.edits.at(-1)?.text).toContain("已存入 Notion：2/2");
  });

  it("同一個更新重送時也會補排 alarm：上次交易已提交、但排程失敗時才不會卡住", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await runInDurableObject(t.stub, (_i, state) => state.storage.deleteAlarm());
    const update = { update_id: 1, message: { message_id: 1, date: 1700000000,
      from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text: "https://example.com/a" } };
    const { share } = await parseUpdate(update, OWNER, t.clock.now);
    expect((await t.stub.ingest(1, share, new Date(t.clock.now * 1000).toISOString())).status).toBe("duplicate_update");
    expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toBe(START * 1000);
  });

  it("長網址切段時不切斷 emoji（surrogate pair）", () => {
    const text = `${"a".repeat(1799)}😀${"b".repeat(10)}`;
    const parts = chunk(text, 1800);
    expect(parts.join("")).toBe(text);
    expect(parts[0]).toHaveLength(1799);
    expect(parts[1].startsWith("😀")).toBe(true);
  });

  it("probe 只讀收件匣 data source 的設定", async () => {
    const calls: { url: RequestInfo | URL; method: string | undefined }[] = [];
    const n = new Notion("fake-token", "source-id", { wait: async () => {}, fetcher: async (url, options) => {
      calls.push({ url, method: options?.method });
      return new Response(JSON.stringify({ object: "data_source", id: "source-id" }), { status: 200 });
    } });
    await n.probe();
    expect(calls).toEqual([{ url: "https://api.notion.com/v1/data_sources/source-id", method: "GET" }]);
  });
});
