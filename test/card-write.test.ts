// 直接寫入（ADR 0011 第 2 步之 2，#308）：Gleaner 每次改 Notion 卡片，同一個修改也套用在自己的副本；
// 結果要和從 Notion 讀回來的一樣。前半是格式與套用，後半是 InboxDO 交給 VaultDO 的過程。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Card } from "../src/core/cards.ts";
import type { CardCopy } from "../src/core/card-copy.ts";
import { type CardOp, applyOp } from "../src/core/card-write.ts";
import { topicSectionBlocks, topicSourceBlocks } from "../src/core/card-blocks.ts";
import { ApiError } from "../src/http.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { NotionCards } from "../src/notion-cards.ts";
import type { VaultDO } from "../src/vault-do.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";
import { NotionServer, plain, readBack } from "./notion-server.ts";
import notionCards from "../src/notion-cards.ts?raw";

const card = (extra: Partial<Card> = {}): Card => ({ title: "測試卡片", category: "自動化與MCP", adoption: "試用", tags: ["MCP", "Prompt"],
  summary: "看 README.md、https://example.org 與 https://example.com/doc 的摘要。", points: ["重點一", "重點二"], details: ["細節一", "細節二"],
  sources: [{ url: "https://example.com/a", key: "key-a", author: "Alice", reposter: "", note: "備註", sharedAt: "2027-01-15T16:00:00+08:00" }],
  created: "2027-01-15T16:00:12+08:00", updated: "2027-01-15T16:00:12+08:00", linkStatus: "正常", ...extra } as Card);

/** 接好假伺服器的卡片用戶端；copies 是直接寫入的結果，gone 是移到垃圾桶的卡片。 */
function direct() {
  const server = new NotionServer();
  const client = server.attach(new NotionCards("t", "ds", { wait: async () => {} }));
  const ops: Array<{ card: string; op: CardOp }> = [];
  const copies = new Map<string, CardCopy | null>();
  const gone = new Set<string>();
  client.onWrite = (id, op) => {
    // 和實際傳送一樣經過 JSON。
    const sent = JSON.parse(JSON.stringify(op)) as CardOp;
    ops.push({ card: id, op: sent });
    if (sent.kind === "trash") gone.add(id);
    else copies.set(id, applyOp(copies.get(id) ?? null, sent));
  };
  const same = async (id: string) => expect(plain(copies.get(id)!)).toEqual(plain(await readBack(client, id)));
  return { server, client, ops, copies, gone, same };
}

describe("直接寫入的結果和讀回 Notion 相同", () => {
  it("新卡片：欄位、來源、摘要、重點、圖片與逐字稿；讀回確認時補上第一層的區塊 ID", async () => {
    const t = direct();
    const c = card({ transcripts: [{ label: "逐字稿", text: "很長的話。".repeat(900) }], confidence: 0.9, related: ["other"] });
    const id = await t.client.createCard(c, { uploads: ["up-1"], imageNote: "有 1 張圖片沒有放進卡片：原檔超過 5 MiB" });
    expect(await t.client.verifyCard(id, c, { images: 1 })).toEqual([]);
    expect(t.copies.get(id)!.blocks.every((b) => b.id)).toBe(true);
    expect(JSON.stringify(t.copies.get(id))).not.toContain("up-1");
    await t.same(id);
  });

  it("超過 100 個區塊的卡片：內容完整，讀回看不到的後面幾個沒有 ID", async () => {
    const t = direct();
    const c = card({ points: Array.from({ length: 130 }, (_, i) => `重點 ${i}`) });
    const id = await t.client.createCard(c);
    await t.client.verifyCard(id, c);
    const back = await readBack(t.client, id);
    const texts = (c: CardCopy) => plain(c).blocks.map((b) => ({ ...(b as object), id: "" }));
    expect(texts(t.copies.get(id)!)).toEqual(texts(back));
    expect(t.copies.get(id)!.blocks.slice(0, 100).map((b) => b.id)).toEqual(back.blocks.slice(0, 100).map((b) => b.id));
  });

  it("再分享、人工補充、更新日期、分類與標籤，以及復原", async () => {
    const t = direct();
    const c = card();
    const id = await t.client.createCard(c);
    await t.client.verifyCard(id, c);
    const before = plain(t.copies.get(id)!);
    const share = await t.client.appendShare(id, ["https://example.com/a"], "（2027-01-16 再分享）");
    const added = await t.client.appendSupplement(id, "補充的原文。".repeat(600));
    await t.same(id);
    for (const block of [share, ...added]) await t.client.deleteBlock(block, id);
    await t.same(id);
    expect(plain(t.copies.get(id)!)).toEqual(before);
    await t.client.touchCard(id, "2027-01-17");
    await t.client.setLabels(id, { category: "前端", tags: ["UI"] });
    await t.same(id);
    await t.client.setPageLabels(id, { category: "", tags: [] }, { withTags: true });
    await t.same(id);
  });

  it("主題卡併入與復原：插入來源與小節、改寫摘要與標題", async () => {
    const t = direct();
    const c = card();
    const id = await t.client.createCard(c);
    await t.client.verifyCard(id, c);
    const layout = (await t.client.topicLayout(id))!;
    const next = card({ title: "第二個來源", sources: [{ ...c.sources[0], url: "https://example.com/b", key: "key-b" }] });
    const source = await t.client.insertAfter(id, layout.lastSource, topicSourceBlocks(next));
    const section = await t.client.insertAfter(id, layout.summaryId, topicSectionBlocks("2027-01-16｜第二個來源", next));
    await t.client.setParagraph(layout.summaryId, "合起來的摘要。", id);
    await t.client.setTopicProps(id, { title: "主題", keys: ["key-a", "key-b"], urls: ["https://example.com/a", "https://example.com/b"], updated: "2027-01-16" });
    await t.same(id);
    for (const block of [...source, ...section]) await t.client.deleteBlock(block, id);
    await t.client.setParagraph(layout.summaryId, layout.summary, id);
    await t.client.setTopicProps(id, { title: c.title, keys: ["key-a"], urls: ["https://example.com/a"] });
    await t.same(id);
  });

  it("插入的結果不明、查證後發現已經寫進去：補記那次插入，重複記也只插一次", async () => {
    const t = direct();
    const c = card();
    const id = await t.client.createCard(c);
    await t.client.verifyCard(id, c);
    const { lastSource } = (await t.client.topicLayout(id))!;
    const blocks = topicSourceBlocks(card({ sources: [{ ...c.sources[0], url: "https://example.com/b", key: "key-b" }] }));
    t.server.fail = (method) => (method === "PATCH" ? { error: new ApiError("timeout", 0), after: true } : null);
    await expect(t.client.insertAfter(id, lastSource, blocks)).rejects.toThrow();
    t.server.fail = null;
    expect(t.ops.at(-1)!.op.kind).toBe("ids");
    const found = await t.client.blocksAfter(id, lastSource, blocks.length);
    t.client.foundInserted(id, lastSource, blocks, found.map((b) => b.id));
    t.client.foundInserted(id, lastSource, blocks, found.map((b) => b.id));
    await t.same(id);
  });

  it("寫入失敗的不記；移到垃圾桶記成刪除", async () => {
    const t = direct();
    t.server.fail = () => ({ error: new ApiError("remote_error", 500) });
    await expect(t.client.createCard(card())).rejects.toThrow();
    await expect(t.client.touchCard("x", "2027-01-17")).rejects.toThrow();
    expect(t.ops).toEqual([]);
    t.server.fail = null;
    const id = await t.client.createCard(card());
    await t.client.trashPage(id);
    expect(t.gone.has(id)).toBe(true);
  });

  it("套不上去（沒有原本的內容、找不到要改的區塊）回 null，不猜位置", () => {
    const base: CardCopy = { edited: "", created: "", props: {}, blocks: [{ id: "a", type: "paragraph", text: [{ text: "x" }] }] };
    const insert = (over: object): CardOp => ({ kind: "insert", parent: null, after: null, blocks: [{ id: "n", type: "divider" }], ...over });
    expect(applyOp(null, insert({}))).toBeNull();
    expect(applyOp(base, insert({ after: "沒有" }))).toBeNull();
    expect(applyOp(base, insert({ parent: "沒有" }))).toBeNull();
    expect(applyOp(base, { kind: "text", block: "沒有", text: [] })).toBeNull();
    expect(applyOp(base, { kind: "ids", blocks: [{ id: "h", type: "heading_2" }] })).toBeNull();
    // 要刪的區塊已經不在：結果本來就一樣。
    expect(applyOp(base, { kind: "remove", block: "沒有" })).toEqual(base);
  });
});

const START = 1_800_000_000;
type Writes = Parameters<VaultDO["writeCards"]>[0];

/** 真的 InboxDO 與 VaultDO（經過 RPC），兩邊的 Notion 是同一個假伺服器。inbox、vault 在各自的 Durable Object 裡執行。 */
async function both({ on = true } = {}) {
  const cipher = vaultCipher(await deriveVaultKey("test-password-not-real"));
  const clock = { now: START };
  const server = new NotionServer();
  const vaultId = env.VAULT.newUniqueId();
  const inboxStub = env.INBOX.get(env.INBOX.newUniqueId());
  /** 送到 VaultDO 的每一批；lose 是 true 時套用了但回應遺失。 */
  const link = { batches: [] as Writes[], lose: false };
  const vault = <T>(fn: (v: VaultDO) => T | Promise<T>) => runInDurableObject(env.VAULT.get(vaultId), async (v, state) => {
    try { return await fn(v); } finally { await state.storage.deleteAlarm(); }
  });
  const inbox = <T>(fn: (client: NotionCards, i: InboxDO) => T | Promise<T>) => runInDurableObject(inboxStub, async (i, state) => {
    try { return await fn(i.cards as NotionCards, i); } finally { await state.storage.deleteAlarm(); }
  });
  await vault(async (v) => {
    Object.assign(v, { missing: [], cipher, base: "gleaner-test", notion: server.attach(new NotionCards("t", "ds", { wait: async () => {} })), clock: () => clock.now, inbox: null });
    await v.applySettings({ GLEANER_CARD_STORE: { value: on ? "1" : "0", env: "" } });
  });
  await inbox((_c, i) => {
    const client = server.attach(new NotionCards("t", "ds", { wait: async () => {} }));
    client.onWrite = (id, op) => i.cardWrites.record(id, op);
    Object.assign(i, { clock: () => clock.now, cards: client, auditCards: client, vault: { ...i.vault!,
      writeCards: async (w: Writes) => {
        link.batches.push(structuredClone(w));
        const result = await env.VAULT.get(vaultId).writeCards(w);
        if (link.lose) throw new ApiError("vault_timeout", 503);
        return result;
      },
      syncCards: async () => ({ ready: true, paused: false }) } });
    i.cardWrites.use(on);
  });
  const reader = server.attach(new NotionCards("t", "ds", { wait: async () => {} }));
  const row = (id: string) => vault((v) => {
    const r = v.sql.exec<{ seq: number; stale: number; deleted_at: number | null; data: string }>("SELECT * FROM card_direct WHERE page_id = ?", id).toArray()[0];
    return r ? { seq: r.seq, stale: r.stale, deleted_at: r.deleted_at, copy: JSON.parse(r.data) as CardCopy } : null;
  });
  return { clock, server, link, vault, inbox, row,
    queued: () => inbox((_c, i) => i.sql.exec<{ n: number }>("SELECT count(*) AS n FROM card_writes").one().n),
    flush: () => inbox((_c, i) => i.cardWrites.flush()),
    create: (c = card()) => inbox(async (client) => {
      const id = await client.createCard(c);
      await client.verifyCard(id, c);
      return id;
    }),
    /** 從 Notion 存一次全部卡片的完整副本。 */
    copyNow: () => vault(async (v) => { for (const id of server.pages.keys()) v.store.enqueue(id); while (await v.store.step(clock.now)); }),
    same: async (id: string) => expect(plain((await row(id))!.copy)).toEqual(plain(await readBack(reader, id))) };
}

describe("InboxDO 把修改交給 VaultDO", () => {
  it("改完交代時一起送出，另存一份；完整副本不受影響，重存完整副本也不會蓋掉", async () => {
    const t = await both();
    const id = await t.create();
    expect(await t.queued()).toBe(2);
    await t.inbox((_c, i) => i.cardSync.flush());
    expect(await t.queued()).toBe(0);
    await t.same(id);
    expect(await t.vault((v) => v.sql.exec("SELECT * FROM card_copies").toArray())).toEqual([]);
    await t.copyNow();
    const before = (await t.row(id))!;
    expect(before.copy.edited).toBe("");
    await t.inbox(async (client, i) => { await client.setLabels(id, { category: "前端", tags: ["UI"] }); await i.cardSync.touch([id]); });
    await t.same(id);
    expect((await t.row(id))!.seq).toBeGreaterThan(before.seq);
    expect(await t.vault((v) => v.sql.exec<{ data: string }>("SELECT data FROM card_copies").one().data)).toContain("自動化與MCP");
  });

  it("沒有直接寫過的舊卡片：從完整副本開始；完整副本還在等著重存時不拿來用", async () => {
    const t = await both();
    const old = t.server.attach(new NotionCards("t", "ds", { wait: async () => {} }));
    const id = await old.createCard(card());
    await t.copyNow();
    await t.vault((v) => v.store.enqueue(id));
    await t.inbox((client) => client.touchCard(id, "2027-01-16"));
    await t.flush();
    expect(await t.row(id)).toBeNull();
    await t.copyNow();
    await t.inbox((client) => client.appendShare(id, ["https://example.com/a"], "（再分享）"));
    await t.flush();
    await t.same(id);
  });

  it("套不上去時標成過期、內容不動；之後的完整副本存好，再改時從那一份重新開始", async () => {
    const t = await both();
    const id = await t.create();
    await t.flush();
    const before = (await t.row(id))!.copy;
    // Gleaner 改的區塊，直接寫入的這份沒有（例如使用者在 Notion 重貼過那一段）。
    await t.inbox(async (client, i) => {
      i.cardWrites.record(id, { kind: "text", block: "使用者加的", text: [{ text: "x" }] });
      await client.touchCard(id, "2027-01-18");
    });
    await t.flush();
    expect(await t.row(id)).toMatchObject({ stale: 1, copy: before });
    t.clock.now += 5;
    await t.copyNow();
    t.clock.now += 5;
    await t.inbox((client) => client.touchCard(id, "2027-01-19"));
    await t.flush();
    expect((await t.row(id))!.stale).toBe(0);
    await t.same(id);
  });

  it("同一批送兩次（回應遺失）只套用一次；舊的那批晚到也不會蓋掉新的", async () => {
    const t = await both();
    const id = await t.create();
    t.link.lose = true;
    await t.inbox(async (client, i) => { await client.setLabels(id, { category: "前端", tags: [] }); await i.cardSync.touch([id]); });
    expect(await t.queued()).toBe(3);
    t.link.lose = false;
    // 失敗後先等一下，不是每次都馬上重試；時間到了會自己醒來。
    await t.flush();
    expect(await t.queued()).toBe(3);
    const at = await t.inbox((_c, i) => i.cardWrites.wakeAt(START));
    expect(at[0]).toBeGreaterThan(START);
    t.clock.now = at[0];
    await t.inbox((client) => client.setLabels(id, { category: "後端", tags: [] }));
    await t.flush();
    expect(await t.queued()).toBe(0);
    expect(await t.inbox((_c, i) => i.cardWrites.wakeAt(START))).toEqual([]);
    await t.vault((v) => v.writeCards(t.link.batches[0]));
    await t.same(id);
  });

  it("很多筆分批送、順序不變；同時呼叫兩次也不會重複送", async () => {
    const t = await both();
    const id = await t.create();
    await t.inbox(async (client, i) => {
      for (let n = 1; n <= 25; n++) await client.touchCard(id, `2027-02-${String(n).padStart(2, "0")}`);
      await Promise.all([i.cardWrites.flush(), i.cardWrites.flush()]);
    });
    const seqs = t.link.batches.flat().map((w) => w.seq);
    expect(seqs).toHaveLength(27);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
    await t.same(id);
  });

  it("一筆會丟錯的修改不擋住後面的；一直送不出去的過了保留期就放棄", async () => {
    const t = await both();
    const id = await t.create();
    await t.flush();
    const other = await t.inbox((client, i) => {
      i.cardWrites.record(id, { kind: "insert", parent: null, after: null } as unknown as CardOp);
      return client.createCard(card());
    });
    await t.flush();
    expect(await t.queued()).toBe(0);
    expect((await t.row(id))!.stale).toBe(1);
    expect((await t.row(other))!.stale).toBe(0);
    await t.inbox(async (client, i) => {
      await client.touchCard(id, "2027-01-18");
      i.cardWrites.prune(START - 1);
    });
    expect(await t.queued()).toBe(1);
    await t.inbox((_c, i) => i.cardWrites.prune(START + 1));
    expect(await t.queued()).toBe(0);
  });

  it("移到垃圾桶：標成刪除，沒有完整副本的滿 30 天清除", async () => {
    const t = await both();
    const id = await t.create();
    await t.inbox((client) => client.trashPage(id));
    await t.flush();
    expect((await t.row(id))!.deleted_at).toBe(START);
    await t.vault((v) => { v.sql.exec("INSERT INTO vault_cards (page_id, path, state) VALUES ('other', 'x', 'delete')"); });
    const day = async (n: number) => { t.clock.now = START + n * 86400; await t.vault((v) => v.store.step(t.clock.now)); return t.row(id); };
    expect(await day(29)).not.toBeNull();
    expect(await day(31)).toBeNull();
  });

  it("開關關著：不記、不送、兩邊都不寫", async () => {
    const t = await both({ on: false });
    const id = await t.create();
    await t.inbox((_c, i) => i.cardSync.touch([id]));
    expect(await t.queued()).toBe(0);
    expect(t.link.batches).toEqual([]);
    expect(await t.vault((v) => v.writeCards([{ seq: 1, card: id, op: { kind: "create", created: "", props: {}, blocks: [] } }]))).toEqual({ ready: false });
    expect(await t.row(id)).toBeNull();
  });

  it("關掉開關：馬上清掉沒送的與直接寫入的那一份，很快又打開也一樣", async () => {
    const t = await both();
    const id = await t.create();
    await t.flush();
    await t.inbox(async (client, i) => { await client.touchCard(id, "2027-01-18"); i.cardWrites.use(false); });
    expect(await t.queued()).toBe(0);
    await t.vault(async (v) => { for (const value of ["0", "1"]) await v.applySettings({ GLEANER_CARD_STORE: { value, env: "" } }); });
    expect(await t.row(id)).toBeNull();
  });

  it("VaultDO 沒有開匯出：丟掉，不一直重試；記不下來時不影響 Notion 的寫入", async () => {
    const t = await both();
    await t.vault((v) => { Object.assign(v, { missing: ["GLEANER_VAULT_KEY"] }); });
    await t.create();
    await t.flush();
    expect(await t.queued()).toBe(0);
    const id = await t.inbox((client, i) => { i.sql.exec("DROP TABLE card_writes"); return client.createCard(card()); });
    expect(id).toMatch(/^card-/u);
  });
});

describe("接線", () => {
  it("InboxDO 建立的卡片用戶端會記下寫入；VaultDO 自己只讀，不記", async () => {
    await runInDurableObject(env.INBOX.get(env.INBOX.newUniqueId()), (inbox) => {
      Object.assign(inbox, { baseEnv: { ...(inbox as unknown as { baseEnv: object }).baseEnv, NOTION_CARDS_DATA_SOURCE_ID: "ds" } });
      inbox.applySettings();
      expect((inbox.auditCards as NotionCards).onWrite).toBeTypeOf("function");
    });
    await runInDurableObject(env.VAULT.get(env.VAULT.newUniqueId()), (vault) => { expect(vault.notion.onWrite).toBeNull(); });
  });

  it("會改卡片的 Notion 請求都有記下來（以後新增寫入方法時，忘了記會在這裡擋下）", () => {
    // 每個送出 POST pages、PATCH 或 DELETE 的方法，本身或它呼叫的 inserted 都要用到 onWrite。
    const source = notionCards.replace(/\r\n/gu, "\n").split(/\n {2}(?=(?:private |override )*(?:async )?\w+\()/u);
    const writers = source.filter((m) => /"PATCH"|"DELETE"|"pages", "POST"/u.test(m));
    expect(writers.length).toBeGreaterThanOrEqual(7);
    expect(writers.filter((m) => !/this\.(?:onWrite\?\.|inserted)\(/u.test(m)).map((m) => m.split("(")[0])).toEqual([]);
  });
});
