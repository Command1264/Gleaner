// 階段 (a) 步驟 3：Telegram webhook 接收。全部用假資料在本機 workerd 執行。
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_BODY_BYTES, WEBHOOK_PATH, handleWebhook } from "../src/webhook.ts";
import { formatLog } from "../src/log.ts";

const OWNER = Number(env.TELEGRAM_ALLOWED_USER_ID); // vitest.config.ts 綁定的假值 42
const SECRET = env.TELEGRAM_WEBHOOK_SECRET ?? ""; // vitest.config.ts 綁定的假值
let nextId = 1000;

function update({ id = nextId++, messageId = id, text = "備註 https://example.com/post?utm_source=ig&id=7", user = OWNER }: { id?: number; messageId?: number; text?: string; user?: number } = {}) {
  return {
    update_id: id,
    message: { message_id: messageId, date: 1700000000, from: { id: user }, chat: { id: user, type: "private" }, text },
  };
}

function post(body: unknown, { secret = SECRET, headers = {} }: { secret?: string | null; headers?: Record<string, string> } = {}) {
  const init: RequestInit & { headers: Record<string, string> } = { method: "POST", headers: { "content-type": "application/json", ...headers } };
  if (secret !== null) init.headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  init.body = typeof body === "string" ? body : JSON.stringify(body);
  return exports.default.fetch(`http://local${WEBHOOK_PATH}`, init);
}

const inbox = () => env.INBOX.get(env.INBOX.idFromName("inbox"));

async function rows(sql: string, ...params: SqlStorageValue[]) {
  return runInDurableObject(inbox(), (_instance, state) => state.storage.sql.exec(sql, ...params).toArray());
}

const countFor = async (messageId: string) => ({
  messages: (await rows("SELECT count(*) AS n FROM messages WHERE id = ?", messageId))[0].n,
  events: (await rows("SELECT count(*) AS n FROM events WHERE message_id = ?", messageId))[0].n,
});

describe("webhook 驗證", () => {
  it("secret 錯誤或缺少時回 401，不留下任何紀錄", async () => {
    for (const secret of [null, "", "wrong", SECRET + "x"]) {
      const u = update();
      const res = await post(u, { secret });
      expect(res.status).toBe(401);
      expect(await rows("SELECT 1 FROM updates WHERE update_id = ?", u.update_id)).toEqual([]);
    }
  });

  it("只接受 POST", async () => {
    const res = await exports.default.fetch(`http://local${WEBHOOK_PATH}`, { method: "GET" });
    expect(res.status).toBe(405);
  });

  it("超過大小上限回 413（宣告的 Content-Length 與實際內容都檢查）", async () => {
    const big = JSON.stringify(update({ text: "x".repeat(MAX_BODY_BYTES) }));
    expect((await post(big)).status).toBe(413);
    const lying = await post(big, { headers: { "content-length": "10" } }).catch(() => null);
    // 執行環境可能拒絕不一致的 Content-Length；不論哪種情況都不能被接受。
    if (lying) expect(lying.status).not.toBe(200);
  });

  it("不是 JSON 或 update_id 不合法時回 400", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ update_id: -1 })).status).toBe(400);
    expect((await post({ message: {} })).status).toBe(400);
  });
});

describe("webhook 寫入 DO", () => {
  it("擁有者的分享：寫入訊息、來源與事件後才回 200", async () => {
    const u = update({ text: "我的備註 https://example.com/a https://x.com/b" });
    const res = await post(u);
    expect(res.status).toBe(200);
    const id = `${OWNER}:${u.message.message_id}`;
    expect(await countFor(id)).toEqual({ messages: 1, events: 2 });
    const [message] = await rows("SELECT raw_text, kind FROM messages WHERE id = ?", id);
    expect(message).toEqual({ raw_text: u.message.text, kind: "links" });
    const events = await rows("SELECT state, attempts FROM events WHERE message_id = ?", id);
    expect(events.every((e) => e.state === "pending" && e.attempts === 0)).toBe(true);
  });

  it("重複的 update_id 只記一次", async () => {
    const u = update();
    expect((await post(u)).status).toBe(200);
    expect((await post(u)).status).toBe(200);
    expect(await countFor(`${OWNER}:${u.message.message_id}`)).toEqual({ messages: 1, events: 1 });
    expect(await rows("SELECT count(*) AS n FROM updates WHERE update_id = ?", u.update_id)).toEqual([{ n: 1 }]);
  });

  it("並發投遞同一個更新，只產生一組事件", async () => {
    const u = update({ text: "並發 https://example.com/concurrent" });
    const results = await Promise.all(Array.from({ length: 8 }, () => post(u)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await countFor(`${OWNER}:${u.message.message_id}`)).toEqual({ messages: 1, events: 1 });
  });

  it("同一則訊息換了 update_id 重送，不重複產生事件", async () => {
    const first = update({ text: "換號 https://example.com/renumbered" });
    const again = update({ messageId: first.message.message_id, text: first.message.text });
    await post(first);
    await post(again);
    expect(await countFor(`${OWNER}:${first.message.message_id}`)).toEqual({ messages: 1, events: 1 });
  });

  it("同一個網址在不同訊息分享兩次：一個來源、兩個事件", async () => {
    const url = "https://example.com/shared-twice";
    const a = update({ text: `第一次 ${url}` });
    const b = update({ text: `第二次 ${url}?utm_source=fb` });
    await post(a);
    await post(b);
    const sources = await rows("SELECT count(*) AS n FROM sources WHERE canonical = ?", url);
    expect(sources).toEqual([{ n: 1 }]);
    const events = await rows(
      "SELECT count(*) AS n FROM events WHERE message_id IN (?, ?)",
      `${OWNER}:${a.message.message_id}`, `${OWNER}:${b.message.message_id}`,
    );
    expect(events).toEqual([{ n: 2 }]);
  });

  it("陌生人與群組：回 200，只記 update_id，不保留內容", async () => {
    const sentinel = "REJECTED_SYNTHETIC_CONTENT";
    const stranger = update({ user: 99, text: `${sentinel} https://example.com/stranger` });
    const group = update({ text: `${sentinel} https://example.com/group` });
    group.message.chat.type = "group";
    for (const u of [stranger, group]) {
      expect((await post(u)).status).toBe(200);
      expect(await rows("SELECT 1 AS seen FROM updates WHERE update_id = ?", u.update_id)).toEqual([{ seen: 1 }]);
    }
    expect(await rows("SELECT count(*) AS n FROM messages WHERE raw_text LIKE ?", `%${sentinel}%`)).toEqual([{ n: 0 }]);
  });

  it("命令與無網址訊息保存原文、不產生事件", async () => {
    const u = update({ text: "只有備註" });
    await post(u);
    expect(await countFor(`${OWNER}:${u.message.message_id}`)).toEqual({ messages: 1, events: 0 });
  });

  it("DO 被移出記憶體後資料仍在，重送仍被擋下", async () => {
    const u = update({ text: "重啟 https://example.com/evicted" });
    await post(u);
    await evictDurableObject(inbox());
    expect((await post(u)).status).toBe(200);
    expect(await countFor(`${OWNER}:${u.message.message_id}`)).toEqual({ messages: 1, events: 1 });
  });
});

describe("webhook 的按鈕（callback_query）只接受擁有者的私人聊天（#139）", () => {
  const callback = (over: { from?: number; chat?: number; chatType?: string; data?: string } = {}) => ({
    update_id: nextId++,
    callback_query: { id: "cb-x", data: over.data ?? "unblock:1", from: { id: over.from ?? OWNER },
      message: { message_id: 5, chat: { id: over.chat ?? over.from ?? OWNER, type: over.chatType ?? "private" } } },
  });

  it("陌生人或群組按的按鈕：不交給 InboxDO，仍回 200", async () => {
    const calls: unknown[][] = [];
    const fakeEnv = {
      TELEGRAM_BOT_TOKEN: "fake-token", TELEGRAM_ALLOWED_USER_ID: String(OWNER), TELEGRAM_WEBHOOK_SECRET: SECRET,
      NOTION_TOKEN: "fake", NOTION_INBOX_DATA_SOURCE_ID: "fake", GLEANER_TIMEZONE: "Asia/Taipei",
      INBOX: { idFromName: () => "inbox", get: () => ({ pressButton: async (...args: unknown[]) => { calls.push(args); } }) },
    } as unknown as Env; // 測試只用到上面這些欄位
    const send = (body: unknown) => handleWebhook(new Request(`http://local${WEBHOOK_PATH}`, { method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET }, body: JSON.stringify(body) }), fakeEnv);
    // 陌生人、群組（聊天編號不是擁有者）、擁有者在群組裡按的。
    for (const body of [callback({ from: 99 }), callback({ from: OWNER, chat: -100123, chatType: "group" }),
      callback({ from: 99, chat: -100123, chatType: "supergroup" })]) {
      expect((await send(body)).status).toBe(200);
    }
    expect(calls).toEqual([]);
    // 對照：擁有者的私人聊天會交給 InboxDO。
    expect((await send(callback())).status).toBe(200);
    expect(calls).toEqual([["cb-x", "unblock:1"]]);
  });

  it("陌生人按「移除」按鈕：黑名單的網站還在，不會被移除", async () => {
    await runInDurableObject(inbox(), (instance) => {
      instance.sql.exec("DELETE FROM domains WHERE host = 'blocked-139.example'");
      instance.sql.exec("INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('blocked-139.example', 3, 403, 1700000000)");
    });
    const [{ id }] = await rows("SELECT rowid AS id FROM domains WHERE host = 'blocked-139.example'") as Array<{ id: number }>;
    const data = `unblock:${id}:1700000000`;
    expect((await post(callback({ from: 99, data }))).status).toBe(200);
    expect((await post(callback({ from: OWNER, chat: -100123, chatType: "group", data }))).status).toBe(200);
    expect(await rows("SELECT host FROM domains WHERE host = 'blocked-139.example'")).toEqual([{ host: "blocked-139.example" }]);
  });
});

describe("log 格式", () => {
  it("只輸出代碼與安全的計數，丟掉看起來像原文或網址的值", () => {
    const line = formatLog("INFO", "webhook_accepted",
      { events: 2, url: "https://example.com/x", text: "秘密 備註", Bad: 1 }, new Date("2026-11-24T08:09:10Z"));
    expect(line).toBe("[2026-11-24 08:09:10] [INFO] webhook_accepted events=2");
  });
});
