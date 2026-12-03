// Notion 整體不能用時暫停並自動恢復、/retry、編輯訊息提醒、讀不到舊頁。假的 Notion 與 Telegram，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import { ApiError } from "../src/http.ts";
import { NOTION_DOWN_RECHECK_SECONDS } from "../src/inbox-do.ts";
import { BOT_COMMANDS, EDITED_TEXT, HELP_TEXT } from "../src/telegram.ts";
import type { NotionClient, TelegramClient } from "../src/inbox/host.ts";
import type { CreateEvent } from "../src/notion.ts";
import type { TelegramUpdate } from "../src/core/message.ts";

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
  down: number | null = null; // 401／404：整個 Notion 不能用
  reject = false; // 建頁被明確拒絕（400）
  missing = new Set<string>(); // pageState 回 'missing' 的頁
  creates: Array<{ priorPageRemoved: number }> = [];
  probes = 0;
  check() { if (this.down) throw new ApiError("remote_error", this.down); }
  async find(key: string) { this.check(); return [...this.pages.values()].find((p) => p.key === key)?.id ?? null; }
  async pageState(id: string) { this.check(); return this.missing.has(id) ? "missing" : "live"; }
  async hasEvent(id: string, eventId: string) { this.check(); return this.pages.get(id)?.markers.has(eventId) ?? false; }
  async create(event: CreateEvent & { id: string }, options: { priorPageRemoved: number }) {
    this.check();
    if (this.reject) throw new ApiError("remote_error", 400);
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]) });
    this.creates.push(options);
    return id;
  }
  async append(id: string, event: { id: string }) { this.check(); this.pages.get(id)!.markers.add(event.id); }
  async probe() { this.probes++; this.check(); }
}

class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ chat: number; text: string; replyTo: number }> = [];
  edits: Array<{ chat: number; text: string; messageId: number }> = [];
  alerts: Array<{ chat: number; text: string }> = [];
  async send(chat: number, text: string, replyTo: number) { this.sent.push({ chat, text, replyTo }); return 900 + this.sent.length; }
  async edit(chat: number, text: string, messageId: number) { this.edits.push({ chat, text, messageId }); return messageId; }
  async notify(chat: number, text: string) { this.alerts.push({ chat, text }); return 800 + this.alerts.length; }
}

async function setup() {
  const notion = new FakeNotion();
  const telegram = new FakeTelegram();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion: asNotion(notion), telegram: asTelegram(telegram), owner: OWNER, clock: () => clock.now });
  });
  let nextUpdate = 1;
  const ingest = async (update: TelegramUpdate & { update_id: number }) => {
    const { share } = await parseUpdate(update, OWNER, clock.now);
    return stub.ingest(update.update_id, share, new Date(clock.now * 1000).toISOString());
  };
  const message = (id: number, text: string) => ({ message_id: id, date: 1700000000, from: { id: OWNER },
    chat: { id: OWNER, type: "private" }, text });
  return {
    stub, notion, telegram, clock,
    share(text: string) { const id = nextUpdate++; return ingest({ update_id: id, message: message(id, text) }); },
    edit(messageId: number, text: string) {
      return ingest({ update_id: nextUpdate++, edited_message: { ...message(messageId, text), edit_date: 1700000100 } });
    },
    async drain(limit = 30) {
      for (let i = 0; i < limit; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    sql: (query: string) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query).toArray()),
    alarmAt: () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm()),
    advance(seconds: number) { clock.now += seconds; },
  };
}

describe("Notion 整體不能用", () => {
  it("權杖失效：事件不轉人工檢查、不消耗重試次數，暫停整個佇列並通知一次；修好後自動繼續", async () => {
    const t = await setup();
    t.notion.down = 401;
    await t.share("https://example.com/a https://example.com/b");
    await t.drain();
    // 第一個事件碰到錯誤就暫停整個佇列，第二個根本不會去打 Notion。
    expect(await t.sql("SELECT state, attempts, reason FROM events ORDER BY seq")).toEqual([
      { state: "pending", attempts: 0, reason: "notion_unavailable" },
      { state: "pending", attempts: 0, reason: null },
    ]);
    expect(await t.alarmAt()).toBe((START + NOTION_DOWN_RECHECK_SECONDS) * 1000);
    expect(t.telegram.alerts.map((a) => a.text)).toEqual([expect.stringContaining("權杖失效")]);

    t.advance(NOTION_DOWN_RECHECK_SECONDS);
    await t.drain(); // 還沒修好：再暫停一次，不重複通知
    expect(t.telegram.alerts).toHaveLength(1);
    expect((await t.sql("SELECT state FROM events")).every((e) => e.state === "pending")).toBe(true);

    t.notion.down = null;
    t.advance(NOTION_DOWN_RECHECK_SECONDS);
    await t.drain();
    expect((await t.sql("SELECT state FROM events")).map((e) => e.state)).toEqual(["done", "done"]);
    expect(await t.sql("SELECT value FROM meta WHERE key = 'notion_down'")).toEqual([{ value: "0" }]);
  });

  it("找不到收件匣（404）也一樣暫停，通知內容指向 Integration 權限", async () => {
    const t = await setup();
    t.notion.down = 404;
    await t.share("https://example.com/a");
    await t.drain();
    expect((await t.sql("SELECT state FROM events"))[0].state).toBe("pending");
    expect(t.telegram.alerts[0].text).toContain("找不到收件匣");
  });

  it("/status 檢查到 Notion 已恢復：立刻解除暫停，不必等下一次自動重試", async () => {
    const t = await setup();
    t.notion.down = 401;
    await t.share("https://example.com/a");
    await t.drain();
    t.notion.down = null;
    t.advance(60);
    await t.share("/status");
    await t.drain();
    expect(t.telegram.sent.find((s) => s.replyTo === 2)!.text).toContain("Notion：正常。");
    expect((await t.sql("SELECT state FROM events"))[0].state).toBe("done");
  });

  it("/status 檢查時 Notion 仍不能用：顯示原因，不解除暫停", async () => {
    const t = await setup();
    t.notion.down = 401;
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(60);
    await t.share("/status");
    await t.drain();
    expect(t.telegram.sent.find((s) => s.replyTo === 2)!.text).toContain("Notion：權杖失效");
    expect(await t.alarmAt()).toBe((START + NOTION_DOWN_RECHECK_SECONDS) * 1000);
  });
});

describe("/retry", () => {
  it("把需要人工檢查的網址重新排入佇列；原本的回覆跟著更新", async () => {
    const t = await setup();
    t.notion.reject = true;
    await t.share("https://example.com/a");
    await t.drain();
    expect((await t.sql("SELECT state FROM events"))[0].state).toBe("blocked");
    expect(t.telegram.sent[0].text).toContain("需要人工檢查");

    t.notion.reject = false;
    t.advance(60);
    await t.share("/retry");
    await t.drain();
    expect(t.telegram.sent.find((s) => s.replyTo === 2)!.text).toBe("已把 1 個需要人工檢查的網址重新排入佇列；完成後會更新原本的回覆。");
    expect((await t.sql("SELECT state FROM events"))[0].state).toBe("done");
    expect(t.telegram.edits.at(-1)).toMatchObject({ messageId: 901, text: "已存入 Notion 收件匣。" });
  });

  it("結果不明而轉人工檢查的事件：先查證，已寫入就直接完成，不重複寫入", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    await t.sql("UPDATE events SET state = 'review'");
    t.advance(60);
    await t.share("/retry");
    await t.drain();
    expect((await t.sql("SELECT state FROM events"))[0].state).toBe("done");
    expect(t.notion.creates).toHaveLength(1);
  });

  it("沒有需要重試的項目", async () => {
    const t = await setup();
    await t.share("/retry");
    await t.drain();
    expect(t.telegram.sent[0].text).toBe("目前沒有需要人工檢查的網址。");
  });
});

describe("編輯過的訊息", () => {
  it("回一次提醒在原訊息下；同一則再編輯不重複提醒，也不寫 Notion", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(60);
    await t.edit(1, "https://example.com/typo-fixed");
    await t.edit(1, "https://example.com/typo-fixed-again");
    await t.drain();
    const reminders = t.telegram.sent.filter((s) => s.text === EDITED_TEXT);
    expect(reminders).toEqual([{ chat: OWNER, text: EDITED_TEXT, replyTo: 1 }]);
    expect(t.notion.pages.size).toBe(1);
  });
});

describe("讀不到舊頁（404）", () => {
  it("開新頁，提示寫「已讀不到：可能已永久刪除或沒有權限」", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    t.notion.missing.add("page-1");
    t.notion.pages.get("page-1")!.key = "moved-away"; // 移出收件匣後，查 Key 也找不到
    t.advance(60);
    await t.share("https://example.com/a");
    await t.drain();
    expect(t.notion.creates.at(-1)).toEqual({ priorPageRemoved: 2 });
    expect(await t.sql("SELECT notion_page_id, prior_page_removed FROM sources"))
      .toEqual([{ notion_page_id: "page-2", prior_page_removed: 2 }]);
  });
});

describe("/help 與指令清單", () => {
  it("說明列出每一個 BotFather 指令", () => {
    for (const [command] of BOT_COMMANDS) expect(HELP_TEXT).toContain(`/${command}`);
  });
});
