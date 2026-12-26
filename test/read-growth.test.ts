// 資料庫讀取量的成長（2026-12-23 使用者要求）：讀取量最多和資料量成正比（O(N)），不能是平方或三次方。
// 之前一次傳 50 則要讀 298 萬列（免費方案一天 500 萬列）：每則回覆都各自重算整個隊伍，接近三次方成長。
// 這裡量的是整個流程，不指定查詢：之後新增的查詢讓讀取量成長太快，一樣會失敗，訊息會列出成長最多的查詢。
// 失敗時的改法：迴圈外先讀一次再共用（像 QueueOrder）、替條件加索引（像 sources_video），或記住做到哪裡，不要每一批重讀全部。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import type { VaultDO } from "../src/vault-do.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";

type Reads = { total: number; byQuery: Map<string, number> };

/** 換掉 storage 的 exec，獨立加總每個查詢實際讀的列數；呼叫回傳的函式取得上次之後的讀取量。之後建立的實例都會算到。 */
function watchReads(sql: SqlStorage): () => Reads {
  let cursors: Array<{ cursor: { rowsRead: number }; query: string }> = [];
  const exec = sql.exec.bind(sql);
  Object.defineProperty(sql, "exec", { configurable: true, value: (query: string, ...args: unknown[]) => {
    const cursor = exec(query, ...args);
    cursors.push({ cursor, query });
    return cursor;
  } });
  return () => {
    const reads: Reads = { total: 0, byQuery: new Map() };
    for (const { cursor, query } of cursors) {
      const key = query.replace(/\s+/gu, " ").trim().slice(0, 110);
      reads.total += cursor.rowsRead;
      reads.byQuery.set(key, (reads.byQuery.get(key) ?? 0) + cursor.rowsRead);
    }
    cursors = [];
    return reads;
  };
}

/**
 * 資料變成 times 倍時，讀取量最多變成 limit 倍；超過時列出成長最多的查詢。另外逐一檢查占總量 2% 以上的查詢：
 * 係數小的平方成長會被總數蓋掉，資料再多就會浮出來。
 */
function expectGrowth(small: Reads, large: Reads, { times, limit }: { times: number; limit: number }): void {
  const queries = [...large.byQuery].map(([query, n]) => ({ query, from: small.byQuery.get(query) ?? 0, to: n }));
  const list = (rows: typeof queries): string => rows.sort((a, b) => (b.to - b.from) - (a.to - a.from)).slice(0, 5)
    .map((w) => `${w.from} → ${w.to} 列：${w.query}`).join("\n");
  const ratio = large.total / small.total;
  expect(small.total).toBeGreaterThan(0);
  expect(ratio, `讀取量從 ${small.total} 變成 ${large.total} 列（${ratio.toFixed(1)} 倍，上限 ${limit} 倍）。成長最多的查詢：\n${list(queries)}`)
    .toBeLessThanOrEqual(limit);
  const steep = queries.filter((q) => q.to > large.total * 0.02 && q.to > Math.max(q.from, small.total * 0.01) * times ** 1.7);
  expect(steep, `這些查詢的讀取量接近平方成長：\n${list(steep)}`).toEqual([]);
}

const OWNER = 42;
const START = 1_800_000_000;
// 則數 3 倍時的上限：正比是 3 倍，平方是 9 倍。從 40 則開始量：10 則以內每次都全部重算，剛超過時每則的成本還在上升。
const BURST = { times: 3, limit: 4.5 };

/** 有 history 則舊分享的收件匣，三個通道、假的 Notion 與模型。budgetUsd 是 0 時分類照做、整理全部停著等。 */
async function openInbox(history: number, { budgetUsd = 100 } = {}) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  const starts: Array<{ key: string; lane: number; at: number }> = [];
  const pages = new Map<string, string>();
  let n = 0;
  const run = <T>(fn: (i: InboxDO, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(stub, fn) as Promise<T>;
  const page = { props: { category: null, adoption: null, model: "" }, supplement: "", gone: false, status: "待整理" };
  const card = { title: "工具", tags: ["MCP"], summary: "介紹一個工具。", points: ["一", "二", "三"], author: "", reposter: "" };
  const notion = { token: "fake-token", source: "fake", find: async (key: string) => pages.get(key) ?? null, pageState: async () => "live", hasEvent: async () => true,
    create: async (event: { source_key: string }) => { const id = `page-${++n}`; pages.set(event.source_key, id); return id; }, append: async () => {}, appendBlocks: async () => {}, hasToggle: async () => false, probe: async () => {},
    classificationSchema: async () => ({ tags: ["MCP"], missing: [] }), pageFields: async () => ({ ...page.props, ...page }),
    writeClassification: async () => {}, trashPage: async () => {}, markNeedsInfo: async () => {} };
  const cards = { check: async () => ({ state: "ok" }), findCardsByKey: async () => [], findCardsByUrl: async () => [],
    createCard: async () => `card-${++n}`, verifyCard: async () => [], columns: async () => ({ related: false, confidence: false }) };
  const telegram = { token: "fake-telegram", send: async () => ++n, edit: async (_c: number, _t: string, id: number) => id,
    answer: async () => {}, notify: async () => ++n };
  const reads = await run((i, state) => {
    const old = new Date((START - 5 * 86400) * 1000).toISOString();
    state.storage.transactionSync(() => {
      for (let k = 0; k < history; k++) {
        const at = START - 5 * 86400;
        i.sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
          VALUES (?, ?, '', 'links', ?, ?, ?)`, `m${k}`, OWNER, old, old, `m${k}`);
        i.sql.exec(`INSERT INTO sources (key, canonical, notion_page_id, classify_state, organize_state)
          VALUES (?, ?, ?, 'done', 'done')`, `k${k}`, `https://old.example/${k}`, `p${k}`);
        i.sql.exec("INSERT INTO events (id, message_id, source_key, original_url, state) VALUES (?, ?, ?, ?, 'done')", `e${k}`, `m${k}`,
          `k${k}`, `https://old.example/${k}`);
        i.sql.exec(`INSERT INTO replies (message_id, chat_id, text, sent_text, telegram_id, state, started_at, last_at)
          VALUES (?, ?, 'a', 'a', ?, 'done', ?, ?)`, `m${k}`, OWNER, k + 1, at, at);
        i.sql.exec(`INSERT INTO organized (source_key, card_page_id, inbox_page_id, action, card, at)
          VALUES (?, ?, ?, 'new', ?, ?)`, `k${k}`, `c${k}`, `p${k}`, JSON.stringify({ title: "t", lastSeq: k + 1 }), at);
      }
    });
    // 每天一次的清理另外算，不混進例行工作。
    i.setMeta("updates_pruned_at", START);
    Object.assign(i, { budgetUsd, notion, cards, telegram, owner: OWNER, clock: () => clock.now,
      classifier: { name: "fake", hasFree: true, classify: async () => ({ costUsd: 0,
        raw: { category: "自動化與MCP", adoption: "試用", summary: "工具。", tags: ["MCP"], confidence: 0.9 } }) },
      cardWriter: { name: "fake", write: async () => ({ raw: JSON.stringify(card), costUsd: 0 }) },
      laneClients: [0, 1, 2].map(() => ({ start: async (job: { key: string; lane: number }) => { starts.push({ ...job, at: clock.now + 20 }); } })),
      fetchMeta: async () => ({ kind: "html", title: "工具", description: "簡介", body: "正文", author: "", skipped: null }),
      vault: { ...i.vault!, similarCards: async () => ({ cards: [] }), syncCards: async () => ({ ready: false, paused: false }),
        exchangeUsage: async () => ({}) } });
    return watchReads(state.storage.sql);
  });
  /** 做下一件事（通道的一步，或一次 alarm）；一分鐘內沒有事時回 null。 */
  const step = async (): Promise<"job" | "alarm" | null> => {
    // 照時間順序：通道的一步要 20 秒，途中到期的 alarm 先做。
    const at = await run((_i, state) => state.storage.getAlarm());
    const job = starts[0];
    if (job && (at === null || at / 1000 >= job.at)) {
      starts.shift();
      clock.now = Math.max(clock.now, job.at);
      await run((i) => i.runJob(job.key, job.lane));
      return "job";
    }
    if (at === null || at > (clock.now + 60) * 1000) return null;
    clock.now = Math.max(clock.now, at / 1000);
    await run((i) => i.alarm());
    return "alarm";
  };
  /** 做到沒有事為止，回傳 alarm 的次數。 */
  const settle = async (): Promise<number> => {
    let alarms = 0;
    for (let turn = 0; turn < 5_000; turn++) {
      const did = await step();
      if (!did) return alarms;
      if (did === "alarm") alarms++;
    }
    throw new Error("inbox did not settle");
  };
  /** 傳 shares 則；separate：每則隔 5 分鐘，各自一個回覆。 */
  const send = async (shares: number, separate = false): Promise<void> => {
    for (let k = 1; k <= shares; k++) {
      const { share } = await parseUpdate({ update_id: k, message: { message_id: k, date: clock.now, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text: `https://new.example/${k}` } }, OWNER, clock.now);
      await stub.ingest(k, share, new Date(clock.now * 1000).toISOString());
      clock.now += separate ? 300 : 1;
    }
  };
  await settle();
  return { run, reads, step, settle, send };
}

/** 傳 shares 則，做完全部的分類與整理。 */
async function inboxReads(history: number, shares: number, { separate = false } = {}): Promise<{ wake: Reads; idle: Reads; burst: Reads }> {
  const { run, reads, settle, send } = await openInbox(history);
  await run(() => { reads(); });
  await run((i) => { i.recoverInterrupted(); });
  const wake = await run(() => reads());
  await run((i) => i.alarm());
  const idle = await run(() => reads());
  await send(shares, separate);
  await settle();
  const burst = await run(() => reads());
  const done = await run((i) => i.sql.exec<{ n: number }>("SELECT count(*) AS n FROM organized").one().n);
  expect(done).toBe(history + shares);
  expect(await run((i) => i.sql.exec<{ n: number }>("SELECT count(*) AS n FROM replies WHERE state != 'done'").one().n)).toBe(0);
  return { wake, idle, burst };
}

describe("InboxDO 的讀取量", () => {
  it("一次傳很多則：則數變 3 倍，讀取量約 3 倍，不是平方或三次方", async () => {
    const [small, large] = [await inboxReads(0, 40), await inboxReads(0, 120)];
    expectGrowth(small.burst, large.burst, BURST);
  });

  it("各自一個回覆、一起排隊的分享也一樣", async () => {
    const [small, large] = [await inboxReads(0, 40, { separate: true }), await inboxReads(0, 120, { separate: true })];
    expectGrowth(small.burst, large.burst, BURST);
  });

  it("以前的分享多 4 倍：醒來、例行檢查與傳一則新的，讀取量幾乎不變", async () => {
    const [small, large] = [await inboxReads(200, 1), await inboxReads(800, 1)];
    expectGrowth(small.wake, large.wake, { times: 4, limit: 1.2 });
    expectGrowth(small.idle, large.idle, { times: 4, limit: 1.2 });
    expectGrowth(small.burst, large.burst, { times: 4, limit: 1.2 });
  });
});

describe("隊伍很長時的回覆", () => {
  it("剛做完的那一則馬上更新，不用等輪到", async () => {
    const { run, step, send } = await openInbox(0);
    await send(30, true);
    const done = () => run((i) => i.sql.exec<{ text: string; state: string }>(`SELECT r.sent_text AS text, r.state FROM organized o
      JOIN events e ON e.source_key = o.source_key JOIN replies r ON r.message_id = e.message_id`).toArray());
    for (let turn = 0; turn < 500 && (await done()).length < 5; turn++) {
      const before = (await done()).length;
      await step();
      const now = await done();
      if (now.length > before) expect(now.every((r) => r.state === "done" && r.text.includes("工具")), JSON.stringify(now)).toBe(true);
    }
    expect((await done()).length).toBe(5);
  });

  it("整隊都在等的時候按復原，那一則馬上改成已復原", async () => {
    const { run, step, settle, send } = await openInbox(0);
    await send(30, true);
    const count = () => run((i) => i.sql.exec<{ n: number }>("SELECT count(*) AS n FROM organized").one().n);
    while (await count() < 2) await step();
    await run((i) => { i.budgetUsd = 0; });
    await settle();
    const id = await run((i) => i.sql.exec<{ id: number }>("SELECT id FROM organized ORDER BY id LIMIT 1").one().id);
    await run((i) => {
      i.sql.exec("UPDATE organized SET undone_at = ? WHERE id = ?", i.clock(), id);
      i.organize.reopenReplies(id);
    });
    await run((i) => i.alarm());
    expect(await run((i) => i.sql.exec<{ text: string }>(`SELECT r.sent_text AS text FROM organized o JOIN events e ON e.source_key = o.source_key
      JOIN replies r ON r.message_id = e.message_id WHERE o.id = ?`, id).one().text)).toContain("已復原");
  });

  it("整隊都在等預算重置：回覆更新完就不再醒來", async () => {
    const { run, settle, send } = await openInbox(0, { budgetUsd: 0 });
    await send(30, true);
    await settle();
    const texts = await run((i) => i.sql.exec<{ sent_text: string; state: string }>("SELECT sent_text, state FROM replies").toArray());
    expect(texts).toHaveLength(30);
    expect(new Set(texts.map((r) => r.state))).toEqual(new Set(["sent"]));
    expect(new Set(texts.map((r) => r.sent_text.includes("排隊中")))).toEqual(new Set([false]));
    // 之後因為別的事醒來一次，也不會自己接著一直醒來。
    await run((i) => i.alarm());
    expect(await settle()).toBeLessThanOrEqual(5);
  });
});

/** 卡片資料庫：total 張卡片都換了新文字，把搜尋用的文字、向量與聯想詞全部重做一次。 */
async function rebuildReads(total: number): Promise<Reads> {
  const stub = env.VAULT.get(env.VAULT.newUniqueId());
  return runInDurableObject(stub, async (vault: VaultDO, state) => {
    const vector = Array.from({ length: 1024 }, (_, i) => (i % 7) - 3);
    const ai = { run: async (_model: string, input: { text?: string[] }) => (input.text ? { data: input.text.map(() => vector) }
      : { choices: [{ message: { content: JSON.stringify({ terms: ["詞一", "詞二"] }) } }], usage: { neurons: 0 } }) };
    Object.assign(vault, { missing: [], cipher: vaultCipher(await deriveVaultKey("test-password-not-real")), base: "gleaner-test", ai, inbox: null,
      bucket: { put: async () => {}, delete: async () => {} }, clock: () => START, notion: { token: "fake" } });
    state.storage.transactionSync(() => {
      for (let i = 0; i < total; i++) {
        vault.sql.exec(`INSERT INTO vault_cards (page_id, path, r2_key, state, bytes, card, body, text_hash, exported_at)
          VALUES (?, ?, 'k', 'done', 10, ?, '摘要。', ?, 1)`, `p${String(i).padStart(5, "0")}`, `卡片 ${i}.md`,
        JSON.stringify({ title: `卡片 ${i}`, category: "生活與其他", tags: [], keys: [], urls: [], created: "2026-12-01", updated: "2026-12-01" }), `h${i}`);
      }
    });
    const reads = watchReads(state.storage.sql);
    let turns = 0;
    while (await vault.step()) if (++turns > 5_000) throw new Error("vault did not settle");
    // vectorStep 這類步驟做完最後一批時回傳 false，再確認一次沒有剩下的。
    while (await vault.step()) turns++;
    expect(vault.sql.exec<{ n: number }>("SELECT count(*) AS n FROM vault_vectors").one().n).toBe(total);
    expect(vault.sql.exec<{ n: number }>("SELECT count(*) AS n FROM vault_find WHERE hash != ''").one().n).toBe(total);
    await state.storage.deleteAlarm();
    return reads();
  });
}

/** 稽核：排好名的 total 張可疑卡片，一批 20 張全部看完。 */
async function auditReads(total: number): Promise<Reads> {
  const stub = env.VAULT.get(env.VAULT.newUniqueId());
  return runInDurableObject(stub, async (vault: VaultDO, state) => {
    state.storage.transactionSync(() => {
      for (let i = 0; i < total; i++) {
        vault.sql.exec("INSERT INTO vault_cards (page_id, path, state, card, body, text_hash) VALUES (?, ?, 'done', ?, '摘要。', 'h')", `p${i}`, `p${i}.md`,
          JSON.stringify({ title: `卡片 ${i}`, category: "生活與其他", tags: [] }));
        vault.sql.exec("INSERT INTO vault_audit_rank (page_id, score, tags, categories) VALUES (?, ?, '[]', '[]')", `p${i}`, i % 13);
      }
    });
    vault.setMeta("audit_job", "job");
    vault.setMeta("audit_phase", "done");
    const reads = watchReads(state.storage.sql);
    const seen = new Set<string>();
    for (let offset = 0; offset < total; offset += 20) for (const c of (await vault.auditPage("job", offset, 20))!) seen.add(c.id);
    expect(seen.size).toBe(total);
    return reads();
  });
}

describe("VaultDO 的讀取量", () => {
  it("全部卡片重做向量與搜尋文字：卡片變 4 倍，讀取量約 4 倍", async () => {
    expectGrowth(await rebuildReads(100), await rebuildReads(400), { times: 4, limit: 5 });
  });

  it("看完全部稽核建議：建議變 4 倍，讀取量約 4 倍", async () => {
    expectGrowth(await auditReads(100), await auditReads(400), { times: 4, limit: 5 });
  });
});
