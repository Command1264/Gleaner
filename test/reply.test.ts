// 階段 (a) 步驟 5：單一 Bot 回覆。假的 Notion 與 Telegram，在本機 workerd 執行，不連網。
// 移植自 prototype/node-inbox/test/ 的單一回覆案例（inbox.mjs 的 refreshReplies／flush）。
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import { ApiError } from "../src/http.ts";
import { BATCH_WINDOW_SECONDS, EVENTS_PER_RUN, REPLY_GRACE_SECONDS } from "../src/inbox-do.ts";
import { REPLY_RECOVER_SECONDS } from "../src/inbox/replies.ts";
import { HELP_TEXT, NO_URL_TEXT, Telegram } from "../src/telegram.ts";
import type { NotionClient, TelegramClient } from "../src/inbox/host.ts";
import type { CreateEvent } from "../src/notion.ts";
import { replyText } from "../src/core/reply-text.ts";

const OWNER = 42;
const START = 1800000000;

/** 假的 Notion 只實作這個測試會用到的方法；注入時轉成完整的 client 型別。 */
interface FakePage { id: string; key: string; markers: Set<string> }
type NotionFailure = "before" | "reject" | null;
type TelegramFailure = "send_lost" | "send_rate" | "send_reject" | "edit_network" | "edit_not_modified" | null;
// 假 client 只實作測試用到的方法，所以注入時轉成完整型別。
const asNotion = (n: object): NotionClient => n as unknown as NotionClient;
const asTelegram = (t: object): TelegramClient => t as unknown as TelegramClient;

class FakeNotion {
  token: string | undefined = "fake-token";
  source = "fake-source";
  pages = new Map<string, FakePage>();
  failure: NotionFailure = null; // 'before'：寫入前查頁就失敗 | 'reject'：建頁被明確拒絕
  async find(key: string) {
    if (this.failure === "before") throw new ApiError("network");
    return [...this.pages.values()].find((p) => p.key === key)?.id ?? null;
  }
  async pageState() { return "live"; }
  async hasEvent(id: string, eventId: string) { return this.pages.get(id)!.markers.has(eventId); }
  fail() {
    if (this.failure === "reject") throw new ApiError("remote_error", 400);
  }
  async create(event: CreateEvent & { id: string }) {
    this.fail();
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]) });
    return id;
  }
  async append(id: string, event: { id: string }) { this.fail(); this.pages.get(id)!.markers.add(event.id); }
  async probe() {}
}

class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ chat: number; text: string; replyTo: number }> = []; // 真正送達的新訊息
  edits: Array<{ chat: number; text: string; messageId: number }> = [];
  failure: TelegramFailure = null; // 'send_lost' | 'send_rate' | 'send_reject' | 'edit_network' | 'edit_not_modified'
  async send(chat: number, text: string, replyTo: number) {
    if (this.failure === "send_rate") throw new ApiError("remote_error", 429, 20);
    if (this.failure === "send_reject") throw new ApiError("remote_error", 400);
    this.sent.push({ chat, text, replyTo });
    // 送達了，但回應遺失：Agent 看不到 message_id。
    if (this.failure === "send_lost") throw new ApiError("network");
    return 900 + this.sent.length;
  }
  alerts: Array<{ chat: number; text: string }> = []; // 失敗通知（第 6 步），與回覆分開記
  async notify(chat: number, text: string) { this.alerts.push({ chat, text }); return 800 + this.alerts.length; }
  async edit(chat: number, text: string, messageId: number) {
    if (this.failure === "edit_network") throw new ApiError("network");
    if (this.failure !== "edit_not_modified") this.edits.push({ chat, text, messageId });
    return messageId;
  }
}

async function setup({ notion = new FakeNotion(), telegram = new FakeTelegram() }: { notion?: FakeNotion; telegram?: FakeTelegram } = {}) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  const inject = () => runInDurableObject(stub, (instance) => {
    instance.notion = asNotion(notion);
    // 這組測試專門算每次 alarm 的寫入量與時序：關掉收到分享就立刻寫入（另有測試，#86 第二段）。
    instance.immediateWrite = false;
    instance.telegram = asTelegram(telegram);
    instance.clock = () => clock.now;
  });
  await inject();
  let nextUpdate = 1;
  return {
    stub, notion, telegram, clock, inject,
    async share(text: string, updateId: number = nextUpdate++, messageId: number = updateId) {
      const update = { update_id: updateId, message: { message_id: messageId, date: 1700000000,
        from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, clock.now);
      return stub.ingest(updateId, share, new Date(clock.now * 1000).toISOString());
    },
    run: () => runInDurableObject(stub, (instance) => instance.alarm()),
    replies: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT message_id, text, sent_text, telegram_id, state, reason FROM replies ORDER BY rowid").toArray()),
    sql: (query: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query, ...params).toArray()),
    alarmAt: () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm()),
    advance(seconds: number) { clock.now += seconds; },
  };
}

const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/${i}`).join(" ");

describe("單一 Bot 回覆", () => {
  it("全部寫進收件匣並讀回確認後，只回一則「已存入」，回覆在原訊息下", async () => {
    const t = await setup();
    await t.share("備註 https://example.com/a");
    await t.run();
    expect(t.telegram.sent).toEqual([{ chat: OWNER, text: "已存入 Notion 收件匣。", replyTo: 1 }]);
    expect(t.telegram.edits).toEqual([]);
    expect((await t.replies())[0]).toMatchObject({ state: "done", telegram_id: 901 });
    expect(await t.alarmAt()).toBeNull();
  });

  it("多個網址：顯示完成數", async () => {
    const t = await setup();
    await t.share(urls(2));
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣（2/2）。"]);
  });

  it("寬限期內還沒寫完時不發中間狀態；寫完後直接回「已存入」", async () => {
    const t = await setup();
    await t.share(urls(EVENTS_PER_RUN + 1));
    await t.run();
    expect(t.telegram.sent).toEqual([]);
    expect(await t.alarmAt()).toBe(START * 1000); // 第 5 個事件立刻接著處理
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual([`已存入 Notion 收件匣（${EVENTS_PER_RUN + 1}/${EVENTS_PER_RUN + 1}）。`]);
  });

  it("超過寬限期還沒寫完：先回進度，完成後編輯同一則訊息", async () => {
    const t = await setup();
    await t.share(urls(EVENTS_PER_RUN + 1));
    t.advance(REPLY_GRACE_SECONDS + 1);
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual([`已收到，正在寫入 Notion（${EVENTS_PER_RUN}/${EVENTS_PER_RUN + 1}）。`]);
    await t.run();
    expect(t.telegram.sent).toHaveLength(1);
    expect(t.telegram.edits).toEqual([{ chat: OWNER, text: `已存入 Notion 收件匣（${EVENTS_PER_RUN + 1}/${EVENTS_PER_RUN + 1}）。`, messageId: 901 }]);
    expect((await t.replies())[0].state).toBe("done");
  });

  it("Notion 暫時失敗：立刻回報會重試；恢復後編輯成「已存入」", async () => {
    const t = await setup();
    t.notion.failure = "before";
    await t.share("https://example.com/retry");
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["Notion 暫時無法寫入；分享已保存在 Gleaner，稍後自動重試。"]);
    t.notion.failure = null;
    t.advance(4000);
    await t.run();
    expect(t.telegram.edits.map((e) => e.text)).toEqual(["已存入 Notion 收件匣。"]);
    expect(t.telegram.sent).toHaveLength(1);
  });

  it("Notion 明確拒絕：回報需要人工檢查", async () => {
    const t = await setup();
    t.notion.failure = "reject";
    await t.share("https://example.com/rejected");
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["Notion 尚未完成；分享已保存在 Gleaner，需要人工檢查。"]);
  });

  it("沒有網址、/help 與 /status：立刻回覆，不寫 Notion", async () => {
    const t = await setup();
    await t.share("只有備註");
    await t.share("/help");
    await t.share("/status");
    expect(await t.alarmAt()).toBe(START * 1000);
    await t.run();
    // 指令立刻回覆，可能比「沒有網址」那一則先送出；只比對內容，不比對順序。
    expect(t.telegram.sent).toHaveLength(3);
    expect(t.telegram.sent).toEqual(expect.arrayContaining([
      { chat: OWNER, text: NO_URL_TEXT, replyTo: 1 },
      { chat: OWNER, text: HELP_TEXT, replyTo: 2 },
      { chat: OWNER, text: expect.stringContaining("Gleaner 狀態"), replyTo: 3 },
    ]));
    expect(t.notion.pages.size).toBe(0);
    expect((await t.replies()).map((r) => r.state)).toEqual(["done", "done", "done"]);
  });

  it("重複的 update 或同一則訊息重送：仍只有一則回覆", async () => {
    const t = await setup();
    await t.share("https://example.com/dup", 7, 7);
    await t.share("https://example.com/dup", 7, 7);
    await t.share("https://example.com/dup", 8, 7);
    await t.run();
    expect(t.telegram.sent).toHaveLength(1);
    expect(await t.replies()).toHaveLength(1);
  });

  it("首次發送結果不明：轉 review；整批完成後自動補發一則最終結果，警告跟著消失", async () => {
    const t = await setup();
    t.telegram.failure = "send_lost";
    await t.share("https://example.com/lost");
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "review", reason: "send_outcome_unknown", telegram_id: null });
    expect(await t.alarmAt()).toBe((START + REPLY_RECOVER_SECONDS) * 1000);
    t.telegram.failure = null;
    t.advance(REPLY_RECOVER_SECONDS - 1);
    await t.run();
    expect(t.telegram.sent).toHaveLength(1); // 等待時間還沒到
    t.advance(1);
    await t.run();
    expect(t.telegram.sent.map((s) => [s.replyTo, s.text])).toEqual([[1, "已存入 Notion 收件匣。"], [1, "已存入 Notion 收件匣。"]]);
    expect((await t.replies())[0]).toMatchObject({ state: "done", telegram_id: 902 });
    expect(t.telegram.alerts).toEqual([]);
  });

  it("補發只有一次：補發也結果不明就留給人工檢查，不再自動送", async () => {
    const t = await setup();
    t.telegram.failure = "send_lost";
    await t.share("https://example.com/lost");
    await t.run();
    t.advance(REPLY_RECOVER_SECONDS);
    await t.run(); // 自動補發，又結果不明
    expect((await t.replies())[0]).toMatchObject({ state: "review", reason: "send_outcome_unknown" });
    expect(t.telegram.alerts.map((a) => a.text)).toEqual(["Gleaner 需要人工檢查：1 則 Bot 回覆沒有確認送達或被拒絕。傳 /status 查看。"]);
    t.telegram.failure = null;
    t.advance(4000);
    await t.run();
    await t.share("https://example.com/other");
    await t.run();
    expect(t.telegram.sent.map((s) => s.replyTo)).toEqual([1, 1, 2]);
  });

  it("整批還沒完成時不補發，也先不發警告（等自動補發的結果）", async () => {
    const t = await setup();
    t.notion.failure = "before";
    t.telegram.failure = "send_lost";
    await t.share("https://example.com/slow");
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "review" });
    t.telegram.failure = null;
    t.advance(60);
    await t.run();
    expect(t.telegram.sent).toHaveLength(1);
    expect(t.telegram.alerts).toEqual([]);
    expect(await t.alarmAt()).not.toBe(t.clock.now * 1000); // 等待時間過了、整批還沒完成：不空轉
    t.notion.failure = null;
    t.advance(4000);
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual([expect.stringContaining("重試"), "已存入 Notion 收件匣。"]);
    expect((await t.replies())[0]).toMatchObject({ state: "done" });
  });

  it("/retry 重新送出沒有確認送達或被拒絕的回覆（另發一則新訊息）", async () => {
    const t = await setup();
    t.telegram.failure = "send_reject";
    await t.share("https://example.com/gone");
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "blocked" });
    t.telegram.failure = null;
    t.advance(60);
    await t.share("/retry");
    await t.run();
    expect(t.telegram.sent.find((s) => s.replyTo === 2)!.text).toBe("已把 1 則沒有確認送達的 Bot 回覆重新送出。");
    expect(t.telegram.sent.filter((s) => s.replyTo === 1).map((s) => s.text)).toEqual(["已存入 Notion 收件匣。"]);
    expect((await t.replies())[0]).toMatchObject({ state: "done" });
  });

  it("首次發送被 Telegram 限流（429）：沒有送出，依 Retry-After 暫停後重送", async () => {
    const t = await setup();
    t.telegram.failure = "send_rate";
    await t.share("https://example.com/rate");
    await t.share("只有備註"); // 窗口內：併入同一批，只有一則回覆
    await t.run();
    expect((await t.replies()).map((r) => r.state)).toEqual(["pending"]);
    expect(await t.alarmAt()).toBe((START + 20) * 1000);
    t.telegram.failure = null;
    t.advance(10);
    await t.run();
    expect(t.telegram.sent).toEqual([]);
    t.advance(10);
    await t.run();
    expect(t.telegram.sent).toHaveLength(1);
  });

  it("首次發送被明確拒絕（原訊息已刪除等）：轉 blocked，不無限重試", async () => {
    const t = await setup();
    t.telegram.failure = "send_reject";
    await t.share("https://example.com/gone");
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "blocked" });
    expect(await t.alarmAt()).toBeNull();
  });

  it("編輯失敗會重試；Telegram 回「內容沒變」視為成功", async () => {
    const t = await setup();
    t.notion.failure = "before";
    await t.share("https://example.com/edit");
    await t.run();
    t.notion.failure = null;
    t.telegram.failure = "edit_network";
    t.advance(4000);
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "pending", telegram_id: 901 });
    t.telegram.failure = "edit_not_modified";
    t.advance(4000);
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "done", sent_text: "已存入 Notion 收件匣。" });
    expect(t.telegram.sent).toHaveLength(1);
  });

  it("DO 在發送途中重啟：首次發送轉 review，整批完成後補發一次；編輯則重試", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    t.advance(BATCH_WINDOW_SECONDS + 1); // 另起一批，才有兩則回覆
    await t.share("https://example.com/b");
    await t.sql("UPDATE replies SET state = 'sending', text = 'x' WHERE message_id = ?", `${OWNER}:1`);
    await t.sql("UPDATE replies SET state = 'sending', text = 'y', telegram_id = 555, sent_text = 'z' WHERE message_id = ?", `${OWNER}:2`);
    await evictDurableObject(t.stub);
    await t.inject();
    const rows = await t.replies();
    expect(rows.map((r) => [r.state, r.reason])).toEqual([["review", "send_outcome_unknown"], ["pending", "edit_interrupted"]]);
    await t.run();
    expect(t.telegram.sent.map((s) => [s.replyTo, s.text])).toEqual([[1, "已存入 Notion 收件匣。"]]);
    expect(t.telegram.edits.map((e) => e.messageId)).toEqual([555]);
  });

  it("缺少 Telegram token 時不發送、不丟回覆，也不讓 alarm 空轉", async () => {
    const telegram = new FakeTelegram();
    telegram.token = "";
    const t = await setup({ telegram });
    await t.share("https://example.com/no-token");
    await t.run();
    expect((await t.replies())[0]).toMatchObject({ state: "pending", telegram_id: null });
    expect(await t.alarmAt()).toBeGreaterThan(START * 1000);
  });
});

describe("alarm 不空轉（第 4 步排程修正）", () => {
  it("同來源前一個事件 blocked 時，後一個事件不會讓 alarm 立刻重來", async () => {
    const t = await setup();
    t.notion.failure = "reject";
    await t.share("https://example.com/same");
    await t.run();
    await t.share("https://example.com/same");
    await t.run();
    expect((await t.sql("SELECT state FROM events ORDER BY seq")).map((e) => e.state)).toEqual(["blocked", "pending"]);
    expect(await t.alarmAt()).toBeNull();
  });

  it("缺少 Notion 設定時延後一小時再檢查，不立刻重來", async () => {
    const notion = new FakeNotion();
    notion.token = undefined;
    const t = await setup({ notion });
    await t.share("https://example.com/misconfigured");
    t.advance(REPLY_GRACE_SECONDS + 1);
    await t.run();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已收到，正在寫入 Notion。"]);
    expect(await t.alarmAt()).toBe((t.clock.now + 3600) * 1000);
  });
});

describe("Telegram client", () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  const fail = (status: number, description: string, extra: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ ok: false, error_code: status, description, ...extra }), { status, headers: { "content-type": "application/json" } });
  const client = (fetcher: typeof fetch) => new Telegram("123:fake", { fetcher, wait: async () => {} });

  it("sendMessage 回覆原訊息、關閉連結預覽、原訊息不在時不改成一般訊息", async () => {
    const calls: Array<{ url: string | URL | Request; body: unknown; redirect: string | undefined }> = [];
    const tg = client(async (url, options) => { calls.push({ url, body: JSON.parse(String(options?.body)), redirect: options?.redirect }); return ok({ message_id: 77, chat: { id: OWNER } }); });
    expect(await tg.send(OWNER, "hi", 5)).toBe(77);
    expect(calls[0].url).toBe("https://api.telegram.org/bot123:fake/sendMessage");
    expect(calls[0].redirect).toBe("manual");
    expect(calls[0].body).toEqual({ chat_id: OWNER, text: "hi", link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 5, allow_sending_without_reply: false } });
  });

  it("送出、通知與編輯時，訊息裡的中文網域與編碼過的中文顯示成看得懂的字，連結仍是原本的網址", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const tg = client(async (_url, options) => { bodies.push(JSON.parse(String(options?.body))); return ok({ message_id: 77, chat: { id: OWNER } }); });
    const raw = "https://xn--pssy23gqgbz2d718b.com/zh-hant/";
    const link = [{ type: "text_link", offset: 3, length: "https://蓝色大肥鱼.com/zh-hant/".length, url: raw }];
    await tg.send(OWNER, `網址 ${raw}`, 5);
    await tg.notify(OWNER, `網址 ${raw}`);
    await tg.edit(OWNER, `網址 ${raw}`, 77);
    for (const body of bodies) expect(body).toMatchObject({ text: "網址 https://蓝色大肥鱼.com/zh-hant/", entities: link });
  });

  it("editMessageText：「內容沒變」視為成功；其他 400 照常拋出", async () => {
    const tg = client(async () => fail(400, "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message"));
    expect(await tg.edit(OWNER, "same", 77)).toBe(77);
    const bad = client(async () => fail(400, "Bad Request: message to edit not found"));
    await expect(bad.edit(OWNER, "x", 77)).rejects.toMatchObject({ status: 400, code: "remote_error" });
  });

  it("429 帶出 retry_after；錯誤訊息不含 token", async () => {
    const tg = client(async () => fail(429, "Too Many Requests", { parameters: { retry_after: 9 } }));
    const error = await tg.send(OWNER, "x", 1).catch((e) => e);
    expect(error).toMatchObject({ status: 429, retryAfter: 9 });
    expect(JSON.stringify(error) + error.message).not.toContain("123:fake");
  });

  it("回應的 message_id 或 chat 不符時視為無效回應", async () => {
    await expect(client(async () => ok({ message_id: 0 })).send(OWNER, "x", 1)).rejects.toMatchObject({ code: "invalid_response" });
    await expect(client(async () => ok({ message_id: 3, chat: { id: 7 } })).send(OWNER, "x", 1)).rejects.toMatchObject({ code: "invalid_response" });
    await expect(client(async () => ok({ message_id: 4 })).edit(OWNER, "x", 3)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("只發送、編輯訊息、回應按鈕與下載附件（getFile）；不碰 webhook 或 getUpdates", async () => {
    const methods = Object.getOwnPropertyNames(Telegram.prototype).filter((m) => m !== "constructor");
    expect(methods.sort()).toEqual(["answer", "call", "download", "edit", "getFile", "notify", "readFile", "send"]);
    const telegram = new Telegram("T", { wait: async () => {}, fetcher: async () => { throw new Error("不該送出"); } });
    for (const method of ["getUpdates", "setWebhook", "deleteWebhook"]) {
      await expect(telegram.call(method, {})).rejects.toThrow("unsupported_telegram_method");
    }
  });
});

describe("回覆文字", () => {
  const ev = (state: string, reason: string | null = null, dependency_blocked = 0) => ({ state, reason, dependency_blocked });
  it("依事件狀態決定文字；只有全部完成才是「已存入」", () => {
    expect(replyText([ev("done"), ev("done")])).toEqual({ text: "已存入 Notion 收件匣（2/2）。", final: true, progress: false });
    expect(replyText([ev("done"), ev("uncertain", "write_in_flight")]).text).toBe("Notion 結果待確認（1/2）；分享已保存在 Gleaner，會自動查證。");
    expect(replyText([ev("pending", null, 1)]).text).toBe("Notion 尚未完成；分享已保存在 Gleaner，需要人工檢查。");
    expect(replyText([ev("pending")])).toEqual({ text: "已收到，正在寫入 Notion。", final: false, progress: true });
    expect(replyText([]).text).toBeNull();
  });
});
