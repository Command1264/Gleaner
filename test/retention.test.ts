// updates 表的保留期：只為擋 Telegram 重送而存在，Telegram 最多保留 24 小時，超過保留期就刪除。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DATA_RETENTION_SECONDS, UPDATE_RETENTION_SECONDS } from "../src/inbox-do.ts";

const START = 1800000000;
const DAY = 86400;

async function setup() {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    instance.clock = () => clock.now;
    instance.telegram.token = "";
  });
  return {
    stub, clock,
    // share 為 null：只記 update_id（例如陌生人的訊息），不產生事件或回覆
    ingest: (id: number) => stub.ingest(id, null, new Date(clock.now * 1000).toISOString()),
    run: () => runInDurableObject(stub, (instance) => instance.alarm()),
    ids: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT update_id FROM updates ORDER BY update_id").toArray().map((r) => r.update_id)),
    advance(seconds: number) { clock.now += seconds; },
  };
}

describe("updates 保留期", () => {
  it("保留 30 天", () => {
    expect(UPDATE_RETENTION_SECONDS).toBe(30 * DAY);
  });

  it("alarm 刪除超過保留期的 update_id，保留期內的不動", async () => {
    const t = await setup();
    await t.ingest(1);
    t.advance(UPDATE_RETENTION_SECONDS - DAY);
    await t.ingest(2);
    t.advance(2 * DAY);
    await t.ingest(3);
    await t.run();
    expect(await t.ids()).toEqual([2, 3]);
  });

  it("一天最多清一次，不會每次 alarm 都掃整張表", async () => {
    const t = await setup();
    await t.ingest(1);
    await t.run(); // 第一次：記下清理時間
    t.advance(UPDATE_RETENTION_SECONDS + 1);
    await t.ingest(2);
    // 上次清理距今已超過一天，所以這次會清
    await t.run();
    expect(await t.ids()).toEqual([2]);
    t.advance(UPDATE_RETENTION_SECONDS + 1);
    await t.ingest(3);
    await runInDurableObject(t.stub, (instance) => instance.setMeta("updates_pruned_at", t.clock.now - 60));
    await t.run(); // 一分鐘前才清過：這次不清
    expect(await t.ids()).toEqual([2, 3]);
  });
});

describe("資料保留（使用者 2026-11-30 決定，issue #56）", () => {
  it("已完成的回覆保留 30 天；寫進 Notion 的逐字稿與畫面描述 30 天後清掉；其他不動", async () => {
    expect(DATA_RETENTION_SECONDS).toBe(30 * DAY);
    const t = await setup();
    const old = new Date((START - 31 * DAY) * 1000).toISOString();
    const recent = new Date((START - DAY) * 1000).toISOString();
    await runInDurableObject(t.stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO sources (key, canonical) VALUES ('k', 'https://example.com/')");
      for (const [id, at] of [["old", old], ["new", recent]]) {
        sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
          VALUES (?, 1, '', 'links', ?, ?, ?)`, id, at, at, id);
        sql.exec(`INSERT INTO events (id, message_id, source_key, original_url, state, understand_state, transcript, visual,
          reading_written) VALUES (?, ?, 'k', 'https://example.com/', 'done', 'done', '逐字稿', '畫面', 1)`, `e-${id}`, id);
      }
      // 30 天前的一批，回覆已收尾（done），但還有事件被擋（blocked）：/retry 之後要能更新原回覆，不刪（egm 審查）。
      sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
        VALUES ('stuck', 1, '', 'links', ?, ?, 'stuck')`, old, old);
      sql.exec(`INSERT INTO events (id, message_id, source_key, original_url, state)
        VALUES ('e-stuck', 'stuck', 'k', 'https://example.com/', 'blocked')`);
      sql.exec("INSERT INTO replies (message_id, chat_id, state, last_at) VALUES ('stuck', 1, 'done', ?)", START - 31 * DAY);
      sql.exec("INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at) VALUES ('unwritten', 1, '', 'links', ?, ?)",
        old, old);
      sql.exec(`INSERT INTO events (id, message_id, source_key, original_url, state, transcript, reading_written)
        VALUES ('e-unwritten', 'unwritten', 'k', 'https://example.com/', 'done', '還沒寫進 Notion', 0)`);
      sql.exec("INSERT INTO replies (message_id, chat_id, state, last_at) VALUES ('old', 1, 'done', ?)", START - 31 * DAY);
      sql.exec("INSERT INTO replies (message_id, chat_id, state, last_at) VALUES ('new', 1, 'done', ?)", START - DAY);
      sql.exec("INSERT INTO replies (message_id, chat_id, state, last_at) VALUES ('unwritten', 1, 'review', ?)", START - 31 * DAY);
    });
    await t.run();
    const rows = await runInDurableObject(t.stub, (_i, state) => ({
      replies: state.storage.sql.exec("SELECT message_id FROM replies ORDER BY message_id").toArray().map((r) => r.message_id),
      events: state.storage.sql.exec("SELECT id, understand_state, transcript, visual FROM events ORDER BY id").toArray(),
    }));
    // 已完成且超過 30 天、整批都完成的回覆刪除；需要人工檢查（review）或整批還有事件沒完成的保留。
    expect(rows.replies).toEqual(["new", "stuck", "unwritten"]);
    // 清掉的事件標成 pruned：之後重新分類時知道內容已清掉，不會當成「讀過但沒內容」。
    expect(rows.events).toEqual([
      { id: "e-new", understand_state: "done", transcript: "逐字稿", visual: "畫面" },
      { id: "e-old", understand_state: "pruned", transcript: null, visual: null },
      { id: "e-stuck", understand_state: null, transcript: null, visual: null },
      { id: "e-unwritten", understand_state: null, transcript: "還沒寫進 Notion", visual: null },
    ]);
  });
});
