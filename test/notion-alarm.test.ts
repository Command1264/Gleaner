// 階段 (a) 步驟 4：DO alarm 把事件寫進 Notion 收件匣。全部用假的 Notion，在本機 workerd 執行，不連網。
// 移植自 prototype/node-inbox/test/core.test.mjs、reliability.test.mjs 與 api.test.mjs 的對應案例。
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import { ApiError } from "../src/http.ts";
import { EVENTS_PER_RUN, MAX_ATTEMPTS } from "../src/inbox-do.ts";
import type { NotionClient, ReadyEvent } from "../src/inbox/host.ts";
import { MISSING_NOTE, NOTION_VERSION, Notion, REMOVED_NOTE } from "../src/notion.ts";
import type { CreateEvent } from "../src/notion.ts";

const OWNER = 42;
const START = 1800000000; // 假時鐘：遠在未來，自動 alarm 不會在測試期間觸發而打到真的 Notion

interface FakePage { id: string; key: string; markers: Set<string>; inTrash: boolean }
type Failure = "rate" | "before" | "after" | "reject" | "readback" | "bug";

class FakeNotion {
  token: string | undefined = "fake-token";
  source = "fake-source";
  pages = new Map<string, FakePage>();
  creates = 0;
  appends = 0;
  createOptions: Array<{ priorPageRemoved: number }> = [];
  failure: Failure | null = null;
  hidden = new Set<string>(); // 寫入後暫時讀不到的事件（模擬讀回延遲）

  private page(id: string): FakePage {
    const page = this.pages.get(id);
    if (!page) throw new Error(`no fake page ${id}`);
    return page;
  }
  async find(key: string) {
    const live = [...this.pages.values()].filter((p) => p.key === key && !p.inTrash);
    return live[0]?.id ?? null;
  }
  async pageState(id: string) {
    const page = this.pages.get(id);
    return !page || page.inTrash ? "removed" : "live";
  }
  async hasEvent(id: string, eventId: string) {
    if (this.hidden.delete(eventId)) return false;
    return this.page(id).markers.has(eventId);
  }
  fail(stage: "before" | "after") {
    if (this.failure === "bug" && stage === "before") { this.failure = null; throw new TypeError("bug"); }
    if (this.failure === "rate" && stage === "before") throw new ApiError("remote_error", 429, 30);
    if (this.failure === "reject" && stage === "before") throw new ApiError("remote_error", 400);
    if (this.failure === "before" && stage === "before") throw new ApiError("network");
    if (this.failure === "after" && stage === "after") throw new ApiError("network");
  }
  async create(event: ReadyEvent, options: { priorPageRemoved: number }) {
    this.fail("before");
    this.creates++;
    this.createOptions.push(options);
    const id = `page-${this.creates}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]), inTrash: false });
    if (this.failure === "readback") this.hidden.add(event.id);
    this.fail("after");
    return id;
  }
  async append(id: string, event: ReadyEvent) {
    this.fail("before");
    this.appends++;
    this.page(id).markers.add(event.id);
    this.fail("after");
  }
}

async function setup(fake = new FakeNotion()) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  const inject = () => runInDurableObject(stub, (instance) => {
    // 假 client 只實作 alarm 會用到的方法，其餘不會被呼叫。
    instance.notion = fake as unknown as NotionClient;
    // 這組測試專門算每次 alarm 的寫入量與時序：關掉收到分享就立刻寫入（另有測試，#86 第二段）。
    instance.immediateWrite = false;
    instance.telegram = { token: "fake", send: async () => 1, edit: async (_chat, _text, id) => id, notify: async () => 1 };
    instance.clock = () => clock.now;
  });
  await inject();
  let nextUpdate = 1;
  return {
    stub, fake, clock, inject,
    async share(text: string) {
      const id = nextUpdate++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000,
        from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text } };
      const { updateId, share } = await parseUpdate(update, OWNER, clock.now);
      return stub.ingest(updateId, share, new Date(clock.now * 1000).toISOString());
    },
    run: () => runInDurableObject(stub, (instance) => instance.alarm()),
    events: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT id, state, reason, attempts, next_at FROM events ORDER BY seq").toArray()),
    sql: (query: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query, ...params).toArray()),
    alarmAt: () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm()),
    advance(seconds = 4000) { clock.now += seconds; },
  };
}

describe("寫入 Notion 收件匣", () => {
  it("新來源建一頁並讀回確認；同來源再分享只追加，不另建", async () => {
    const t = await setup();
    await t.share("第一次 https://example.com/p?utm_source=ig");
    await t.run();
    expect((await t.events())[0]).toMatchObject({ state: "done", attempts: 1 });
    expect(await t.sql("SELECT notion_page_id FROM sources")).toEqual([{ notion_page_id: "page-1" }]);

    await t.share("第二次 https://example.com/p?utm_source=fb");
    await t.run();
    expect((await t.events()).map((e) => e.state)).toEqual(["done", "done"]);
    expect([t.fake.creates, t.fake.appends]).toEqual([1, 1]);
    expect(await t.alarmAt()).toBeNull(); // 沒有待辦時刪除 alarm
  });

  it("收件後就排好 alarm；沒有待辦時不再排", async () => {
    const t = await setup();
    expect(await t.alarmAt()).toBeNull();
    await t.share("https://example.com/alarm");
    expect(await t.alarmAt()).toBe(START * 1000);
  });

  it("寫入時丟出程式錯誤（不是 ApiError）：這個事件退避重試，不擋住同一次 alarm 的其他事件（#93）", async () => {
    const t = await setup();
    t.fake.failure = "bug";
    await t.share("https://example.com/a https://example.com/b");
    await t.run();
    const [first, second] = await t.events();
    // 在寫入途中出錯：可能已寫入，照「結果不明只查證、不重寫」的規則轉 uncertain。
    expect(first).toMatchObject({ state: "uncertain", reason: "internal_error", attempts: 1 });
    expect(Number(first.next_at)).toBeGreaterThan(START);
    expect(second).toMatchObject({ state: "done" });
    // 下一次 alarm 排在退避之後，不會立刻又卡在同一個事件。
    expect(await t.alarmAt()).toBe(Math.ceil(Number(first.next_at) * 1000));
  });

  it("Notion 429 遵守 Retry-After，暫停整個連線；時間到才繼續", async () => {
    const t = await setup();
    t.fake.failure = "rate";
    await t.share("https://example.com/a https://example.com/b");
    await t.run();
    const [first, second] = await t.events();
    expect(first).toMatchObject({ state: "pending", next_at: START + 30 });
    expect(second).toMatchObject({ state: "pending", attempts: 0 }); // 暫停期間不碰下一個事件
    expect(await t.sql("SELECT value FROM meta WHERE key = 'notion_pause'")).toEqual([{ value: String(START + 30) }]);
    expect(await t.alarmAt()).toBe((START + 30) * 1000);

    t.fake.failure = null;
    t.advance(10);
    await t.run();
    expect((await t.events()).map((e) => e.state)).toEqual(["pending", "pending"]);
    t.advance(30);
    await t.run();
    expect((await t.events()).map((e) => e.state)).toEqual(["done", "done"]);
  });

  it("建立成功但回應遺失：重新查證找回頁面，絕不再建立", async () => {
    const t = await setup();
    t.fake.failure = "after";
    await t.share("https://example.com/lost-response");
    await t.run();
    expect((await t.events())[0].state).toBe("uncertain");
    t.fake.failure = null;
    t.advance();
    await t.run();
    expect((await t.events())[0].state).toBe("done");
    expect(t.fake.creates).toBe(1);
  });

  it("建立失敗且查不到：保持 uncertain，不自動重建；用完次數轉 review", async () => {
    const t = await setup();
    t.fake.failure = "before";
    await t.share("https://example.com/never-created");
    await t.run();
    t.fake.failure = null; // Notion 恢復了，但第一次建頁的結果仍不明：只能查證，不能重建
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) { t.advance(); await t.run(); }
    const [event] = await t.events();
    expect(event.state).toBe("review");
    expect(t.fake.creates).toBe(0);
    expect(await t.sql("SELECT count(*) AS n FROM messages WHERE raw_text != ''")).toEqual([{ n: 1 }]);
  });

  it("追加成功但回應遺失：檢查標記，備註只出現一次", async () => {
    const t = await setup();
    await t.share("https://example.com/append-lost");
    await t.run();
    t.fake.failure = "after";
    await t.share("再分享 https://example.com/append-lost");
    await t.run();
    expect((await t.events())[1].state).toBe("uncertain");
    t.fake.failure = null;
    t.advance();
    await t.run();
    expect((await t.events())[1].state).toBe("done");
    expect(t.fake.appends).toBe(1);
  });

  it("寫入後暫時讀不到：先記 uncertain，之後讀回確認，不重寫", async () => {
    const t = await setup();
    t.fake.failure = "readback";
    await t.share("https://example.com/readback");
    await t.run();
    expect((await t.events())[0]).toMatchObject({ state: "uncertain", reason: "readback_missing" });
    t.advance();
    await t.run();
    expect((await t.events())[0].state).toBe("done");
    expect(t.fake.creates).toBe(1);
  });

  it("Notion 明確拒絕（400）：轉 blocked，不影響其他來源", async () => {
    const t = await setup();
    t.fake.failure = "reject";
    await t.share("https://example.com/rejected");
    await t.run();
    expect((await t.events())[0]).toMatchObject({ state: "blocked", attempts: 1 });
    t.fake.failure = null;
    await t.share("https://example.com/other");
    await t.run();
    expect((await t.events())[1].state).toBe("done");
  });

  it("同一來源依序處理：前一個事件未完成時，不處理後一個", async () => {
    const t = await setup();
    t.fake.failure = "before";
    await t.share("https://example.com/serial");
    await t.run();
    t.fake.failure = null;
    await t.share("第二次 https://example.com/serial");
    await t.run();
    const [first, second] = await t.events();
    expect(first.state).toBe("uncertain");
    expect(second).toMatchObject({ state: "pending", attempts: 0 });
  });

  it("每次 alarm 最多處理固定數量的事件", async () => {
    const t = await setup();
    const urls = Array.from({ length: EVENTS_PER_RUN + 2 }, (_, i) => `https://example.com/batch-${i}`).join(" ");
    await t.share(urls);
    await t.run();
    const states = (await t.events()).map((e) => e.state);
    expect(states.filter((s) => s === "done")).toHaveLength(EVENTS_PER_RUN);
    expect(await t.alarmAt()).toBe(START * 1000);
  });

  it("DO 重啟後繼續處理，不重建頁面", async () => {
    const t = await setup();
    t.fake.failure = "after";
    await t.share("https://example.com/restart");
    await t.run();
    await evictDurableObject(t.stub);
    t.fake.failure = null;
    t.advance();
    await t.inject();
    await t.run();
    expect((await t.events())[0].state).toBe("done");
    expect(t.fake.creates).toBe(1);
  });

  it("收件匣頁面整理後被刪除：再分享時開新頁並註明，不寫進已刪除的頁面", async () => {
    const t = await setup();
    await t.share("https://example.com/curated");
    await t.run();
    t.fake.pages.get("page-1")!.inTrash = true;
    await t.share("又看到 https://example.com/curated");
    await t.run();
    expect((await t.events()).map((e) => e.state)).toEqual(["done", "done"]);
    expect(t.fake.creates).toBe(2);
    expect(t.fake.appends).toBe(0);
    expect(t.fake.createOptions).toEqual([{ priorPageRemoved: 0 }, { priorPageRemoved: 1 }]);
    expect(await t.sql("SELECT notion_page_id, prior_page_removed FROM sources"))
      .toEqual([{ notion_page_id: "page-2", prior_page_removed: 1 }]);
  });

  it("缺少 Notion 設定時不處理、不丟資料", async () => {
    const fake = new FakeNotion();
    fake.token = undefined;
    const t = await setup(fake);
    await t.share("https://example.com/misconfigured");
    await t.run();
    expect((await t.events())[0]).toMatchObject({ state: "pending", attempts: 0 });
  });
});

describe("測試環境", () => {
  it("對外連線一律被擋下", async () => {
    await expect(fetch("https://api.notion.com/v1/users/me")).rejects.toThrow("outbound fetch blocked");
  });

  it("DO 裡用預設 Notion client 也連不出去：事件留在 pending，不會誤寫", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => {
      instance.notion.token = "fake-token";
      instance.notion.source = "fake-source";
      Object.assign(instance.notion, { wait: async () => {} });
      instance.clock = () => START;
    });
    const update = { update_id: 1, message: { message_id: 1, date: 1700000000,
      from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text: "https://example.com/offline" } };
    const { updateId, share } = await parseUpdate(update, OWNER, START);
    await stub.ingest(updateId, share, new Date(START * 1000).toISOString());
    await runInDurableObject(stub, (instance) => instance.alarm());
    const rows = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT state, reason FROM events").toArray());
    expect(rows).toEqual([{ state: "pending", reason: "network" }]);
  });
});

describe("Notion client", () => {
  const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
  const event: CreateEvent = {
    id: "42:1:1", source_key: "hash", canonical: "https://example.com/p", original_url: "https://example.com/p?utm_source=ig",
    received_at: "2026-11-24T00:00:00.000Z", shared_at: "2026-11-24T00:00:00.000Z", raw_text: "備註 https://example.com/p",
  };
  // 測試只看送出的網址、標頭與 body：標頭與 body 在 Notion client 都是純物件與字串。
  interface Sent {
    url: string;
    headers: Record<string, string>;
    redirect: string;
    body: string;
  }
  const client = (fetcher: (url: string, options: Sent) => Promise<Response>) =>
    new Notion("fake-token", "source-id", {
      fetcher: async (input, init) => fetcher(String(input), init as unknown as Sent),
      wait: async () => {},
    });
  interface Rich { text: { content: string } }
  interface Body {
    parent: unknown;
    properties: Record<string, { select: { name: string }; rich_text: Rich[] }>;
    children: Array<{ type: string; callout: { rich_text: Rich[] } }>;
  }

  it("建頁請求帶版本、data source 與預設欄位；刪除後再建會加上提示", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; redirect: string; body: Body }> = [];
    const n = client(async (url, options) => { calls.push({ url, headers: options.headers, redirect: options.redirect, body: JSON.parse(options.body) as Body }); return reply({ id: "page-id" }); });
    expect(await n.create(event)).toBe("page-id");
    await n.create(event, { priorPageRemoved: true });
    const [plain, noted] = calls;
    expect(plain.url).toBe("https://api.notion.com/v1/pages");
    expect(plain.headers["Notion-Version"]).toBe(NOTION_VERSION);
    expect(plain.headers.Authorization).toBe("Bearer fake-token");
    expect(plain.redirect).toBe("manual");
    expect(plain.body.parent).toEqual({ type: "data_source_id", data_source_id: "source-id" });
    expect(plain.body.properties.Status.select.name).toBe("待整理");
    expect(plain.body.properties.Key.rich_text[0].text.content).toBe("hash");
    expect(plain.body.children[0].type).toBe("toggle");
    expect(noted.body.children[0].callout.rich_text[0].text.content).toBe(REMOVED_NOTE);
    expect(noted.body.children[1].type).toBe("toggle");
    await n.create(event, { priorPageRemoved: 2 });
    expect(calls[2].body.children[0].callout.rich_text[0].text.content).toBe(MISSING_NOTE);
  });

  it("429 帶出 Retry-After；網路錯誤不保留細節", async () => {
    const rate = client(async () => reply({ object: "error" }, 429, { "retry-after": "7" }));
    await expect(rate.find("hash")).rejects.toMatchObject({ code: "remote_error", status: 429, retryAfter: 7 });
    const down = client(async () => { throw new Error("secret detail"); });
    await expect(down.find("hash")).rejects.toMatchObject({ code: "network", status: 0, message: "network" });
  });

  it("同一 Key 有兩頁時停止，避免誤合併；分頁游標缺漏時停止", async () => {
    await expect(client(async () => reply({ results: [{ id: "a" }, { id: "b" }] })).find("hash"))
      .rejects.toMatchObject({ code: "duplicate_source_pages" });
    await expect(client(async () => reply({ results: [], has_more: true })).hasEvent("page", "42:1:1"))
      .rejects.toMatchObject({ code: "invalid_pagination" });
  });

  it("標記查證跨所有分頁", async () => {
    let calls = 0;
    const n = client(async (url) => {
      calls++;
      if (calls === 1) return reply({ results: [], has_more: true, next_cursor: "cursor +&" });
      expect(url).toContain("cursor%20%2B%26");
      return reply({ results: [{ toggle: { rich_text: [{ plain_text: "inbox-event:42:1:1" }] } }], has_more: false });
    });
    expect(await n.hasEvent("page", "42:1:1")).toBe(true);
  });

  it("頁面狀態：in_trash 視為已刪除；404 是讀不到（刪除或沒權限，分不出來）；其他錯誤照常拋出", async () => {
    expect(await client(async () => reply({ object: "page", in_trash: false })).pageState("p")).toBe("live");
    expect(await client(async () => reply({ object: "page", in_trash: true })).pageState("p")).toBe("removed");
    expect(await client(async () => reply({ object: "error" }, 404)).pageState("p")).toBe("missing");
    await expect(client(async () => reply({ object: "error" }, 500)).pageState("p")).rejects.toMatchObject({ status: 500 });
    await expect(client(async () => reply({ object: "page" })).pageState("p")).rejects.toMatchObject({ code: "invalid_response" });
  });
});
