// 階段 (e) 第 4 步第 2 段：分類完成後由 InboxDO 自動整理成卡片（假的 Notion、卡片資料庫、分類與寫卡片模型）。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import type { Card } from "../src/core/cards.ts";
import { DEFAULT_TAXONOMY } from "../src/core/taxonomy.ts";
import type { ClassifyPrompt } from "../src/llm.ts";
import type { CardWrite } from "../src/card-store.ts";
import type { CardCopy } from "../src/core/card-copy.ts";
import { applyOp } from "../src/core/card-write.ts";
import { sameSource } from "../src/core/urls.ts";
import { ApiError } from "../src/http.ts";
import { NotionCards } from "../src/notion-cards.ts";
import type { NotionCheck } from "../src/core/notion-check.ts";
import { usageRows } from "../src/core/usage.ts";
import { ORGANIZE_MAX_ATTEMPTS } from "../src/inbox/organize.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";
import { NotionServer, plain, readBack } from "./notion-server.ts";

const OWNER = 42;
const START = 1800000000; // 2027-01-15 08:00 UTC

const good = (extra = {}) => ({ category: "自動化與MCP", adoption: "試用", summary: "一個 MCP server。", tags: ["MCP"], confidence: 0.9, ...extra });
const draft = (extra = {}) => ({ title: "好用的 MCP server", tags: ["MCP"], summary: "介紹一個 MCP server。",
  points: ["可以連到 Notion", "支援讀寫", "開源"], author: "Alice", reposter: "", ...extra });

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  pages = new Map<string, { id: string; key: string; trashed: boolean; status: string; markers: Set<string>;
    props: { category: string | null; adoption: string | null; model: string }; supplement?: string }>();
  async find(key: string) { return [...this.pages.values()].find((p) => p.key === key && !p.trashed)?.id ?? null; }
  async pageState(id: string) { return this.pages.get(id)?.trashed ? "removed" : "live"; }
  async hasEvent(id: string, eventId: string) { return this.pages.get(id)!.markers.has(eventId); }
  async create(event: { id: string; source_key: string }) {
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, trashed: false, status: "待整理", markers: new Set([event.id]),
      props: { category: null, adoption: null, model: "" } });
    return id;
  }
  async append(id: string, event: { id: string }) { this.pages.get(id)!.markers.add(event.id); }
  async appendBlocks() {}
  async hasToggle() { return false; }
  async probe() {}
  async classificationSchema() { return { tags: ["MCP"], missing: [] }; }
  async pageFields(id: string) {
    const page = this.pages.get(id)!;
    return { ...page.props, supplement: page.supplement ?? "", gone: page.trashed, status: page.status };
  }
  async writeClassification(id: string, data: { result: { category: string; adoption: string }; model: string; status?: string }) {
    this.pages.get(id)!.props = { category: data.result.category, adoption: data.result.adoption, model: data.model };
    if (data.status) this.pages.get(id)!.status = data.status;
  }
  trashFails = 0;
  async trashPage(id: string) {
    if (this.trashFails > 0) { this.trashFails--; throw new ApiError("remote_error", 500); }
    this.pages.get(id)!.trashed = true;
  }
  needsInfoFails = 0;
  async markNeedsInfo(id: string) {
    if (this.needsInfoFails > 0) { this.needsInfoFails--; throw new ApiError("remote_error", 500); }
    this.pages.get(id)!.status = "待人工補充";
  }
  async markOptOut(id: string) { this.pages.get(id)!.status = "不自動整理"; }
  markNewFails = 0;
  async markNew(id: string) {
    if (this.markNewFails > 0) { this.markNewFails--; throw new ApiError("remote_error", 500); }
    this.pages.get(id)!.status = "待整理";
  }
  restoreFails = 0;
  /** 還原頁面前先等這個 Promise（測試用來模擬復原進行到一半）。 */
  restoreGate: Promise<void> | null = null;
  async restorePage(id: string) {
    if (this.restoreGate) await this.restoreGate;
    if (this.restoreFails > 0) { this.restoreFails--; throw new ApiError("remote_error", 500); }
    this.pages.get(id)!.trashed = false;
  }
  uploads: string[] = [];
  async upload({ name }: { name: string }) { this.uploads.push(name); return `up-${this.uploads.length}`; }
}

/** 假的 Telegram 檔案來源：download 失敗的次數可以設定（收件時那一次之後才失敗）。 */
class FakeFiles {
  failFrom = Infinity;
  downloads = 0;
  async getFile(fileId: string | null) { return { path: `files/${fileId}`, size: 1000 }; }
  async download() {
    this.downloads++;
    if (this.downloads >= this.failFrom) throw new ApiError("telegram_file_error", 503);
    return new Uint8Array([1, 2, 3]);
  }
}

class FakeCards {
  cards = new Map<string, { card: Card; trashed: boolean; shares: Array<{ urls: string[] | null; line: string }>; updated: string;
    images?: { uploads: string[]; imageNote: string | null }; supplements?: string[]; supplementHeadings?: string[] }>();
  verifyImages: number[] = [];
  verifyResult: string[] = [];
  async createCard(card: Card, images?: { uploads: string[]; imageNote: string | null }) {
    const id = `card-${this.cards.size + 1}`;
    this.cards.set(id, { card, trashed: false, shares: [], updated: card.updated, images });
    this.props.set(id, { title: card.title, keys: card.sources.map((s) => s.key), urls: card.sources.map((s) => s.url).filter((u): u is string => Boolean(u)) });
    this.paragraphs.set(`${id}-summary`, card.summary);
    return id;
  }
  /** 設定檢查（#224）的結果；findFails 不是 null 時查卡片丟出它（模擬 integration 沒連上卡片資料庫）。 */
  checkResult: NotionCheck = { state: "ok" };
  checks = 0;
  findFails: ApiError | null = null;
  async check() { this.checks++; return this.checkResult; }
  async findCardsByKey(key: string) {
    if (this.findFails) throw this.findFails;
    return [...this.cards.entries()].filter(([id, c]) => !c.trashed && (this.props.get(id)?.keys ?? []).includes(key)).map(([id]) => id);
  }
  async findCardsByUrl(url: string) {
    return [...this.cards.entries()].filter(([id, c]) => !c.trashed && (this.props.get(id)?.urls ?? []).some((u) => sameSource(u, url)))
      .map(([id]) => id);
  }
  // 主題卡併入（ADR 0009）：卡片的標題、來源 Key 與網址，主題摘要段落，以及插入的區塊。
  props = new Map<string, { title: string; keys: string[]; urls: string[] }>();
  paragraphs = new Map<string, string>();
  inserts: Array<{ card: string; after: string; blocks: Array<{ type: string; text: string }> }> = [];
  /** 舊版面的卡片（摘要在最上面，Q68）。 */
  oldLayout = new Set<string>();
  async topicLayout(cardId: string) {
    const c = this.cards.get(cardId);
    if (!c || c.trashed || this.oldLayout.has(cardId)) return null;
    const sources = this.props.get(cardId)!.keys.length;
    const last = [...this.inserts].reverse().find((i) => i.card === cardId && i.blocks[0]?.type === "bulleted_list_item");
    return { lastSource: last ? `${cardId}-insert-${this.inserts.indexOf(last)}-0` : `${cardId}-src-1`, sources,
      summaryId: `${cardId}-summary`, summary: this.paragraphs.get(`${cardId}-summary`) ?? "" };
  }
  async topicProps(cardId: string) {
    const c = this.cards.get(cardId);
    return c && !c.trashed ? structuredClone(this.props.get(cardId)!) : null;
  }
  async insertAfter(cardId: string, after: string, blocks: Array<Record<string, unknown>>) {
    const text = (b: Record<string, unknown>): string => ((b[b.type as string] as { rich_text: Array<{ text: { content: string } }> })
      .rich_text ?? []).map((r) => r.text.content).join("");
    const n = this.inserts.push({ card: cardId, after, blocks: blocks.map((b) => ({ type: String(b.type), text: text(b) })) }) - 1;
    return blocks.map((_b, i) => `${cardId}-insert-${n}-${i}`);
  }
  async blocksAfter(cardId: string, after: string, n: number) {
    const i = this.inserts.findLastIndex((x) => x.card === cardId && x.after === after);
    if (i < 0) return [];
    return this.inserts[i]!.blocks.slice(0, n).map((b, j) => ({ id: `${cardId}-insert-${i}-${j}`, type: b.type, text: b.text }));
  }
  async setParagraph(blockId: string, text: string) { this.paragraphs.set(blockId, text); }
  async setTopicProps(cardId: string, props: { title?: string; keys: string[]; urls: string[]; updated?: string }) {
    const cur = this.props.get(cardId)!;
    this.props.set(cardId, { title: props.title ?? cur.title, keys: props.keys, urls: props.urls });
    if (props.updated) this.cards.get(cardId)!.updated = props.updated;
  }
  async verifyCard(_id: string, _card: Card, options?: { images?: number }) {
    this.verifyImages.push(options?.images ?? 0);
    return this.verifyResult;
  }
  async appendShare(cardId: string, urls: string[] | null, line: string) {
    const c = this.cards.get(cardId)!;
    c.shares.push({ urls, line });
    return `block-${c.shares.length}`;
  }
  async touchCard(cardId: string, date: string) { this.cards.get(cardId)!.updated = date; }
  async appendSupplement(cardId: string, text: string, heading = "人工補充") {
    const c = this.cards.get(cardId)!;
    c.supplements = [...(c.supplements ?? []), text];
    c.supplementHeadings = [...(c.supplementHeadings ?? []), heading];
    return [`supplement-${c.supplements.length}-heading`, `supplement-${c.supplements.length}-text`];
  }
  deleted: string[] = [];
  async deleteBlock(id: string) { this.deleted.push(id); }
  async trashPage(id: string) { this.cards.get(id)!.trashed = true; }
  /** 卡片資料庫有沒有「可能同主題」欄位。 */
  related = true;
  /** 卡片資料庫有沒有「分類信心」欄位（#107）。 */
  confidenceColumn = true;
  columnCalls = 0;
  async columns() { this.columnCalls++; return { related: this.related, confidence: this.confidenceColumn }; }
}

/** 假的 VaultDO 相似卡片查詢（#26）：回傳設定好的卡片，記下查詢文字。 */
class FakeSimilar {
  cards: Array<{ id: string; title: string; category: string; tags: string[]; score: number }> = [];
  calls: Array<{ text: string; limit: number }> = [];
  fail = false;
  async similarCards(text: string, limit: number) {
    this.calls.push({ text, limit });
    if (this.fail) throw new Error("vault_timeout");
    return { cards: this.cards.slice(0, limit) };
  }
}

class FakeWriter {
  name = "anthropic:claude-opus-5-5";
  drafts: unknown[] = [];
  calls: Array<{ system: string; shared?: string | null; page: string }> = [];
  shortened: string[] = [];
  async write(prompt: { system: string; shared?: string | null; page: string }) {
    this.calls.push(prompt);
    const next = this.drafts.length ? this.drafts.shift() : draft();
    if (next instanceof Error) throw next;
    return { raw: JSON.stringify(next), costUsd: 0.05, cache: { read: 0, write: 3000 } };
  }
  async shorten(title: string) {
    this.shortened.push(title);
    return { raw: JSON.stringify({ title: "縮短後的標題" }), costUsd: 0.01, cache: { read: 0, write: 0 } };
  }
}

class FakeModel {
  name = "fake-model";
  replies: unknown[] = [];
  async classify(_prompt: ClassifyPrompt) {
    return { raw: this.replies.length ? this.replies.shift() : good(), costUsd: 0.01 };
  }
}

class FakeTelegram {
  token = "fake-telegram-token";
  sent: { chat: number; text: string; replyTo: number }[] = [];
  edits: { text: string; buttons: Array<{ text: string; data: string }> }[] = [];
  answers: { id: string; text: string }[] = [];
  async send(chat: number, text: string, replyTo: number) {
    if (this.failOnce && text.includes(this.failOnce.match)) {
      const { error } = this.failOnce;
      this.failOnce = null;
      throw error;
    }
    this.sent.push({ chat, text, replyTo });
    return 900 + this.sent.length;
  }
  async edit(_chat: number, text: string, messageId: number, buttons: Array<{ text: string; data: string }> = []) {
    this.edits.push({ text, buttons });
    return messageId;
  }
  async answer(id: string, text: string) { this.answers.push({ id, text }); }
  notified: string[] = [];
  /** 文字含 match 的那一次送出丟出 error（只一次）。 */
  failOnce: { match: string; error: Error } | null = null;
  async notify(_chat: number, text: string) { this.notified.push(text); return 1; }
}

async function setup({ organize = true, lanes = 0 } = {}) {
  /** 假的通道：只記下交來的工作，測試再自己呼叫 runJob（模擬通道的 alarm）。 */
  const starts: Array<{ key: string; lane: number; inbox: string }> = [];
  const notion = new FakeNotion();
  const cards = new FakeCards();
  const writer = new FakeWriter();
  const model = new FakeModel();
  const telegram = new FakeTelegram();
  const files = new FakeFiles();
  const similar = new FakeSimilar();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion, telegram, files, owner: OWNER, clock: () => clock.now, classifier: model,
      cardWriter: organize ? writer : null, cards: organize ? cards : null,
      laneClients: lanes ? Array.from({ length: lanes }, () => ({ start: async (job: { key: string; lane: number; inbox: string }) => {
        starts.push(job);
      } })) : null,
      fetchMeta: async () => ({ kind: "html", title: "MCP 工具", description: "簡介", body: "正文", author: "", skipped: null }) });
    // 只換掉相似卡片查詢，其他 VaultDO 呼叫照舊。
    Object.assign(instance, { vault: { ...instance.vault!, similarCards: (text: string, limit: number) => similar.similarCards(text, limit) } });
  });
  let nextUpdate = 1;
  return {
    stub, notion, cards, writer, model, telegram, clock, files, starts, similar,
    photo(caption: string, size = 1000) {
      const id = nextUpdate++;
      const update = { update_id: id, message: { message_id: id, date: clock.now, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, caption,
        photo: [{ file_id: `photo-${id}`, file_unique_id: `uniq-${id}`, file_size: size, width: 800, height: 600 }] } };
      return parseUpdate(update, OWNER, clock.now).then(({ share }) => stub.ingest(id, share, new Date(clock.now * 1000).toISOString()));
    },
    share(text: string) {
      const id = nextUpdate++;
      const update = { update_id: id, message: { message_id: id, date: clock.now, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      return parseUpdate(update, OWNER, clock.now).then(({ share }) => stub.ingest(id, share, new Date(clock.now * 1000).toISOString()));
    },
    async drain(limit = 60) {
      for (let i = 0; i < limit; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    sql: (query: string) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query).toArray()),
    run: <T>(fn: (instance: import("../src/inbox-do.ts").InboxDO) => T | Promise<T>) => runInDurableObject(stub, fn),
    advance(seconds: number) { clock.now += seconds; },
  };
}

const organizeState = (t: Awaited<ReturnType<typeof setup>>) =>
  t.sql("SELECT organize_state AS state, organize_reason AS reason, organize_attempts AS attempts, organize_input IS NOT NULL AS input FROM sources");

/** 「復原」按鈕的資料換成「確定復原」（#213：按「復原」只會先詢問）。 */
const confirmed = (data: string): string => data.replace(/^undo:/u, "undo:ok:");

describe("自動整理：開關", () => {
  it("開關關閉時分類照舊，不排整理", async () => {
    const t = await setup({ organize: false });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(await organizeState(t)).toEqual([{ state: null, reason: null, attempts: 0, input: 0 }]);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(false);
  });
});

describe("自動整理：新卡片", () => {
  it("分類後寫成卡片：分類沿用、來源與備註由程式填；讀回後刪除收件匣頁面並記錄", async () => {
    const t = await setup();
    await t.share("推薦這個 https://example.com/tool");
    await t.drain();
    const [[id, { card }]] = [...t.cards.cards.entries()];
    expect(card).toMatchObject({ title: "好用的 MCP server", category: "自動化與MCP", adoption: "試用", tags: ["MCP"],
      sources: [{ key: expect.any(String), url: "https://example.com/tool", author: "Alice", note: "推薦這個", sharedAt: "2027-01-15T16:00:00+08:00" }],
      created: "2027-01-15T16:00:00+08:00", linkStatus: "正常" });
    expect(t.writer.calls[0].page).toContain("網頁正文（節錄，自動擷取）：正文");
    expect(t.writer.calls[0].page).toContain("（沒有找到相似的卡片）");
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(await organizeState(t)).toEqual([{ state: "done", reason: null, attempts: 1, input: 0 }]);
    const [row] = await t.sql("SELECT card_page_id, inbox_page_id, action, notice_state FROM organized");
    expect(row).toEqual({ card_page_id: id, inbox_page_id: "page-1", action: "new", notice_state: null });
    // 第 5 步：回覆先說「已存入」與「正在整理」，整理完編輯成「已整理成卡片」並附「復原」按鈕。
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣。\n正在整理成卡片…"]);
    expect(t.telegram.edits.at(-1)).toMatchObject({ text: "已存入 Notion 收件匣。\n已整理成卡片〈好用的 MCP server〉。",
      buttons: [{ text: "復原", data: expect.stringMatching(/^undo:\d+$/u) }] });
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
    // 花費：分類 0.01＋整理 0.05，整理的部分另外記。
    const spend = await t.run((i) => ({ total: i.governor.monthSpend(), organize: i.governor.organizeSpend() }));
    expect(spend.total).toBeCloseTo(0.06, 10);
    expect(spend.organize).toBeCloseTo(0.05, 10);
  });

  it("一次分享好幾則：還在等的回覆說前面還有幾則，前面的整理完就更新（#86）", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    t.advance(60);
    await t.share("https://example.com/b");
    t.advance(60);
    await t.share("https://example.com/c");
    await t.drain();
    const texts = [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];
    expect(texts).toContain("已存入 Notion 收件匣。\n正在整理成卡片…（前面還有 2 則）");
    expect(texts).toContain("已存入 Notion 收件匣。\n正在整理成卡片…（前面還有 1 則）");
    // 最後全部整理完。
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }, { state: "done" }, { state: "done" }]);
  });

  it("內容太少（待補資料）：收件匣標「待人工補充」，不呼叫寫卡片的模型", async () => {
    const t = await setup();
    t.model.replies.push(good({ confidence: 0.2 }));
    await t.share("https://example.com/thin");
    await t.drain();
    expect(t.writer.calls).toHaveLength(0);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect(await organizeState(t)).toEqual([{ state: "skipped", reason: "needs_info", attempts: 1, input: 0 }]);
  });

  it("分類有結果但什麼都沒讀到（沒有網頁內容、備註與逐字稿）：同樣標「待人工補充」", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = async () => ({ kind: null, skipped: "網頁回應 403" }) as unknown as Awaited<ReturnType<typeof i.fetchMeta>>; });
    await t.share("https://example.com/blocked");
    await t.drain();
    expect(t.writer.calls).toHaveLength(0);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "needs_info" });
  });

  it("標題太長：請模型縮短一次", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ title: "長".repeat(60) }));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.writer.shortened).toEqual(["長".repeat(60)]);
    expect([...t.cards.cards.values()][0].card.title).toBe("縮短後的標題");
  });

  it("讀回不符：卡片移到垃圾桶、收件匣頁面不動；重試用完轉 blocked，留給 Claude Code", async () => {
    const t = await setup();
    t.cards.verifyResult = ["content"];
    await t.share("https://example.com/tool");
    for (let i = 0; i < ORGANIZE_MAX_ATTEMPTS + 1; i++) {
      await t.drain();
      t.advance(3600 * 6);
    }
    expect([...t.cards.cards.values()].every((c) => c.trashed)).toBe(true);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(false);
    expect((await organizeState(t))[0]).toMatchObject({ state: "blocked", attempts: ORGANIZE_MAX_ATTEMPTS });
    expect(await t.sql("SELECT * FROM organized")).toEqual([]);
  });

  it("模型失敗後重試成功；刪收件匣頁面失敗時，下次只刪頁面、不重寫卡片", async () => {
    const t = await setup();
    t.writer.drafts.push(Object.assign(new ApiError("model_error", 529), { costUsd: 0 }));
    t.notion.trashFails = 1;
    await t.share("https://example.com/tool");
    for (let i = 0; i < 4; i++) {
      await t.drain();
      t.advance(3600);
    }
    expect(t.cards.cards.size).toBe(1);
    expect(t.writer.calls).toHaveLength(2);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect((await organizeState(t))[0]).toMatchObject({ state: "done" });
  });

  it("到每月上限時不整理，頁面留在收件匣", async () => {
    const t = await setup();
    await t.run((i) => { i.budgetUsd = 0.005; });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.writer.calls).toHaveLength(0);
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending" });
    // 回覆說明到上限、什麼時候換月，以及可以用 Claude Code 整理；不寫「正在整理」（#138）。
    const last = [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)].at(-1) ?? "";
    expect(last).toContain("本月 Claude 花費到了上限，02/01 換月後再整理成卡片；急的話可以用 Claude Code 的 /gleaner-organize 整理。");
    expect(last).not.toContain("正在整理成卡片");
  });
});

describe("卡片存好就立刻更新（#266）", () => {
  type Item = { id: string; seq?: number; gone?: boolean };
  const withSync = async (t: Awaited<ReturnType<typeof setup>>) => {
    const vault = { asked: [] as Item[][], result: { ready: true, paused: false }, fail: false };
    await t.run((i) => { Object.assign(i.vault!, { syncCards: async (items: Item[]) => {
      vault.asked.push(items);
      if (vault.fail) throw new Error("vault_timeout");
      return vault.result;
    } }); });
    return vault;
  };
  const lastText = (t: Awaited<ReturnType<typeof setup>>) => t.telegram.edits.at(-1)?.text ?? t.telegram.sent.at(-1)?.text;
  const done = "已存入 Notion 收件匣。\n已整理成卡片〈好用的 MCP server〉。";

  it("VaultDO 回報更新好之前都是「正在整理」；回報後立刻改成「已整理成卡片」", async () => {
    const t = await setup();
    const vault = await withSync(t);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(vault.asked).toEqual([[{ id: "card-1", seq: 1 }]]);
    expect(lastText(t)).toBe("已存入 Notion 收件匣。\n正在整理成卡片…");
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: [] }));
    expect(t.telegram.edits.at(-1)).toMatchObject({ text: done, buttons: [{ text: "復原" }] });
    expect(await t.sql("SELECT * FROM card_syncs")).toEqual([]);
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
  });

  it("少了向量、聯想詞或 R2：照樣完成，寫明哪一項會自動補上", async () => {
    for (const [missing, note] of [[["vector"], "目前只能用關鍵字搜尋到"], [["terms"], "用相關的詞還搜尋不到"],
      [["obsidian"], "Obsidian 匯出暫停中"]] as const) {
      const t = await setup();
      await withSync(t);
      await t.share("https://example.com/tool");
      await t.drain();
      await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: [...missing] }));
      expect(lastText(t)).toContain(`${done}${note}`);
    }
  });

  it("VaultDO 沒回應、用量熔斷：不等，寫明還沒更新；之後真的回報了就拿掉說明", async () => {
    for (const kind of ["fail", "paused"] as const) {
      const t = await setup();
      const vault = await withSync(t);
      if (kind === "fail") vault.fail = true; else vault.result = { ready: true, paused: true };
      await t.share("https://example.com/tool");
      await t.drain();
      expect(lastText(t)).toBe(`${done}搜尋和 Obsidian 還沒更新完，會自動補上（最慢約 15 分鐘）。`);
      expect(t.cards.cards.size).toBe(1);
      await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: [] }));
      expect(lastText(t)).toBe(done);
    }
  });

  it("一直等不到回報：2 分鐘後照樣收尾", async () => {
    const t = await setup();
    await withSync(t);
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(121);
    await t.drain();
    expect(lastText(t)).toContain(`${done}搜尋和 Obsidian 還沒更新`);
    expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toSatisfy((at: number | null) => at === null || at > t.clock.now * 1000);
  });

  it("沒有開卡片匯出：不等，也不說明", async () => {
    const t = await setup();
    (await withSync(t)).result = { ready: false, paused: false };
    await t.share("https://example.com/tool");
    await t.drain();
    expect(lastText(t)).toBe(done);
  });

  it("用量熔斷時復原新卡片：搜尋已經拿掉，不寫「還沒更新」", async () => {
    const t = await setup();
    const vault = await withSync(t);
    await t.share("https://example.com/tool");
    await t.drain();
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: [] }));
    vault.result = { ready: true, paused: true };
    await t.run((i) => i.pressButton("cb", "undo:ok:1"));
    await t.drain();
    expect(lastText(t)).toContain("已復原");
    expect(lastText(t)).not.toContain("還沒更新");
    expect(await t.sql("SELECT * FROM card_syncs")).toEqual([]);
  });

  it("建立時少了向量、或逾時：復原後不再寫建立時的說明", async () => {
    for (const kind of ["vector", "timeout"] as const) {
      const t = await setup();
      await withSync(t);
      await t.share("https://example.com/tool");
      await t.drain();
      if (kind === "vector") await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: ["vector"] }));
      else { t.advance(121); await t.drain(); }
      expect(lastText(t)).toContain("會自動補上");
      await t.run((i) => i.pressButton("cb", "undo:ok:1"));
      await t.drain();
      expect(lastText(t)).toContain("已復原");
      expect(lastText(t)).not.toContain("自動補上");
    }
  });

  it("併入與復原併入時少了一項或沒回應：一樣寫明", async () => {
    const t = await setup();
    const vault = await withSync(t);
    await t.share("https://example.com/tool");
    await t.drain();
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: [] }));
    t.advance(60);
    await t.share("再看一次 https://example.com/tool");
    await t.drain();
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 2, missing: ["obsidian"] }));
    expect(lastText(t)).toMatch(/已併入原本的卡片.*。Obsidian 匯出暫停中/u);
    vault.fail = true;
    await t.run((i) => i.pressButton("cb", "undo:ok:2"));
    await t.drain();
    expect(lastText(t)).toMatch(/已復原併入.*還沒更新完/u);
    expect(lastText(t)).not.toContain("Obsidian 匯出暫停中");
  });

  it("平行通道整理、真的 VaultDO 匯出後回報：回覆改成「已整理成卡片」時已經搜尋得到，也寫進 R2", async () => {
    const t = await setup({ lanes: 3 });
    // 每個 Durable Object 用自己建立的 stub，不能共用測試這邊的。
    const vaultId = env.VAULT.newUniqueId();
    const vaultStub = env.VAULT.get(vaultId);
    const inboxId = t.stub.id;
    const objects = new Map<string, Uint8Array>();
    const text = (value: string) => ({ rich_text: [{ plain_text: value, annotations: {} }] });
    const cipher = vaultCipher(await deriveVaultKey("test-password-not-real"));
    await runInDurableObject(vaultStub, async (vault) => {
      Object.assign(vault, { missing: [], cipher, base: "gleaner-test", ai: null, clock: () => t.clock.now,
        inbox: { reportCardSync: (r: Parameters<typeof t.stub.reportCardSync>[0]) => env.INBOX.get(inboxId).reportCardSync(r),
          reportExportProgress: async () => {}, reportVaultPause: async () => {} },
        bucket: { put: async (k: string, v: Uint8Array) => { objects.set(k, v); }, delete: async () => {}, head: async () => null },
        notion: { token: "fake", listCards: async () => [], blocks: async () => ({ blocks: [], truncated: false }),
          page: async (id: string) => ({ id, last_edited_time: "2027-01-15T08:00:00.000Z", created_time: "2027-01-15T08:00:00.000Z",
            in_trash: false, properties: { Name: { title: [{ plain_text: "好用的 MCP server", annotations: {} }] },
              分類: { select: { name: "自動化與MCP" } }, 建議: { select: { name: "試用" } }, 標籤: { multi_select: [{ name: "MCP" }] },
              來源網址: text("https://example.com/tool"), 來源Key: text("k"), 建立日期: { date: { start: "2027-01-15" } },
              更新日期: { date: { start: "2027-01-15" } }, 連結狀態: { select: { name: "正常" } }, Obsidian路徑: { rich_text: [] } } }) } });
      vault.setMeta("notes_done", 1);
      await vault.checkConfig();
      vault.setMeta("scan_due", 0);
    });
    await t.run((i) => { Object.assign(i.vault!, { syncCards: (items: Item[]) => env.VAULT.get(vaultId).syncCards(items) }); });
    await t.share("https://example.com/tool");
    for (let n = 0; n < 2; n++) {
      await t.drain();
      await t.stub.runJob(t.starts[n].key, t.starts[n].lane);
    }
    expect(lastText(t)).toContain("正在整理成卡片…");
    for (let n = 0; n < 10 && lastText(t) !== done; n++) await runInDurableObject(vaultStub, (vault) => vault.alarm());
    expect(lastText(t)).toBe(done);
    expect(await vaultStub.similarCards("MCP", 3, { keywords: true })).toMatchObject({ keywordOnly: true, cards: [{ id: "card-1", keyword: true }] });
    expect(objects.size).toBe(1);
  });

  it("復原新卡片：馬上請 VaultDO 拿掉；復原併入：重新匯出好了才顯示「已復原」", async () => {
    const t = await setup();
    const vault = await withSync(t);
    await t.share("https://example.com/tool");
    await t.drain();
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 1, missing: [] }));
    t.advance(60);
    await t.share("再看一次 https://example.com/tool");
    await t.drain();
    expect(vault.asked.at(-1)).toEqual([{ id: "card-1", seq: 2 }]);
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 2, missing: [] }));
    expect(lastText(t)).toContain("已併入原本的卡片");
    await t.run((i) => i.pressButton("cb", "undo:ok:2"));
    await t.drain();
    expect(vault.asked.at(-1)).toEqual([{ id: "card-1", seq: 3 }]);
    expect(t.telegram.edits.at(-1)!.buttons).toMatchObject([{ text: "⏳ 正在復原…" }]);
    await t.run((i) => i.reportCardSync({ id: "card-1", seq: 3, missing: [] }));
    expect(lastText(t)).toContain("已復原併入");
    await t.run((i) => i.pressButton("cb", "undo:ok:1"));
    await t.drain();
    expect(vault.asked.at(-1)).toEqual([{ id: "card-1", seq: 4, gone: true }]);
    expect(lastText(t)).toContain("已復原〈好用的 MCP server〉：卡片已移到垃圾桶");
    expect(await t.sql("SELECT * FROM card_syncs")).toEqual([]);
  });
});

describe("自動整理：建立卡片的結果不明（#138）", () => {
  it("建立卡片前先記下「建立中」：中途被中斷時，下一次不會把那張卡片當成既有卡片併入", async () => {
    const t = await setup();
    const reasons: unknown[] = [];
    await t.run((i) => {
      const create = t.cards.createCard.bind(t.cards);
      t.cards.createCard = async (card, images) => {
        reasons.push(i.sql.exec<{ r: string | null }>("SELECT organize_reason AS r FROM sources").one().r);
        return create(card, images);
      };
    });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(String(reasons[0])).toMatch(/^create:pending@/u);
    expect(await t.sql("SELECT organize_reason FROM sources")).toEqual([{ organize_reason: null }]);
  });

  it("上次建立到一半（卡片已建好、還沒記錄）：先把那張卡片移到垃圾桶再重寫，不併入", async () => {
    const t = await setup();
    await t.run((i) => { i.budgetUsd = 0.005; });
    await t.share("https://example.com/tool");
    await t.drain();
    const [{ key }] = await t.sql("SELECT key FROM sources") as Array<{ key: string }>;
    const orphan = await t.cards.createCard({ title: "殘缺", sources: [{ key }] } as unknown as Card);
    await t.sql(`UPDATE sources SET organize_reason = 'create:pending@${START}'`);
    // 預算恢復（例如換月）後排一次 alarm。
    await t.run((i) => { i.budgetUsd = 100; return i.schedule.scheduleAt(i.clock()); });
    t.advance(60);
    await t.drain();
    expect(t.cards.cards.get(orphan)!.trashed).toBe(true);
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    expect(await t.sql("SELECT action FROM organized")).toEqual([{ action: "new" }]);
  });

  it("上次建立的結果不明、查不到卡片（Notion 可能還沒索引好）：先等 2 分鐘再查，不立刻重建", async () => {
    const t = await setup();
    await t.run((i) => { i.budgetUsd = 0.005; });
    await t.share("https://example.com/tool");
    await t.drain();
    await t.sql(`UPDATE sources SET organize_reason = 'create:pending@${START + 30}'`);
    // 預算恢復（例如換月）後排一次 alarm。
    await t.run((i) => { i.budgetUsd = 100; return i.schedule.scheduleAt(i.clock()); });
    t.advance(60);
    await t.drain();
    expect(t.writer.calls).toHaveLength(0);
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending" });
    t.advance(120);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
  });
});

describe("卡片資料庫的設定問題（#224）", () => {
  const cardsError = (status: number) => Object.assign(new ApiError("object_not_found", status), { service: "notion_cards" as const });

  it("integration 沒連上卡片資料庫：不算失敗、不當成 Claude 的問題；通知一次，修好後自動繼續", async () => {
    const t = await setup();
    // 收到分享時剛檢查過（正常），之後才斷線：整理寫入時才發現。
    await t.run((i) => i.store.setMeta("cards_checked_at", t.clock.now));
    t.cards.findFails = cardsError(404);
    t.cards.checkResult = { state: "not_found" };
    await t.share("https://example.com/a");
    await t.share("https://example.com/b");
    await t.drain();
    const states = await organizeState(t);
    expect(states).toHaveLength(2);
    expect(states[0]).toMatchObject({ state: "pending", reason: "find_card:setup", attempts: 0 });
    expect(await t.run((i) => i.store.meta("claude_auth"))).toBe(0);
    expect(await t.run((i) => i.store.meta("cards_problem"))).toBe(404);
    const notices = t.telegram.notified.filter((n) => n.includes("卡片資料庫"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("連線（Connections）");
    // 暫停期間不再碰卡片資料庫，也不再通知。
    t.advance(300);
    await t.drain();
    expect(t.telegram.notified.filter((n) => n.includes("卡片資料庫"))).toHaveLength(1);
    // 使用者連上之後：下次重新檢查時恢復，照常整理。
    t.cards.findFails = null;
    t.cards.checkResult = { state: "ok" };
    t.advance(600);
    await t.drain();
    expect(t.cards.cards.size).toBe(2);
    expect(await t.run((i) => i.store.meta("cards_problem"))).toBe(0);
  });

  it("有通道時：暫停期間不把整理派給通道、不反覆醒來，回覆說明暫停；到了重新檢查的時間才派（#224 驗收前檢查）", async () => {
    const t = await setup({ lanes: 1 });
    const texts = () => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];
    const run = async () => { const job = t.starts.at(-1)!; await t.stub.runJob(job.key, job.lane); await t.drain(); };
    t.cards.findFails = cardsError(404);
    t.cards.checkResult = { state: "not_found" };
    await t.share("https://example.com/a");
    await t.drain();
    await run();
    await run();
    expect(await t.run((i) => i.store.meta("cards_problem"))).toBe(404);
    t.advance(60);
    await t.share("https://example.com/b");
    await t.drain();
    // b 分類完了，但卡片資料庫還在暫停：不派整理，也不排馬上醒來的 alarm。
    const before = t.starts.length;
    await run();
    expect(t.starts).toHaveLength(before);
    const at = await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm());
    expect(at === null || at > (t.clock.now + 60) * 1000).toBe(true);
    expect(texts().at(-1)).toContain("卡片資料庫無法使用，自動整理暫停");
    // 修好後，到了重新檢查的時間照常派出去。
    t.cards.findFails = null;
    t.cards.checkResult = { state: "ok" };
    t.advance(600);
    await t.drain();
    expect(t.starts.length).toBeGreaterThan(before);
  });

  it("收到分享時先檢查卡片資料庫：第一則回覆就說明暫停，不寫「排隊中」或「正在整理」（#224 驗收回饋）", async () => {
    const t = await setup({ lanes: 1 });
    t.cards.checkResult = { state: "not_found" };
    await t.share("https://example.com/a");
    await t.drain();
    const texts = [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];
    const replies = texts.filter((x) => x.includes("已存入"));
    expect(replies.length).toBeGreaterThan(0);
    for (const x of replies) {
      expect(x).toContain("卡片資料庫無法使用，自動整理暫停");
      expect(x).not.toMatch(/排隊中|正在整理|正在分類/);
    }
    expect(await t.run((i) => i.store.meta("cards_problem"))).toBe(404);
    // 一分鐘內再分享不重複檢查。
    const checks = t.cards.checks;
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.cards.checks).toBe(checks);
  });

  it("讀得到但不能寫（403）：記成沒有權限，同樣暫停並通知", async () => {
    const t = await setup();
    t.cards.findFails = cardsError(403);
    await t.share("https://example.com/a");
    await t.drain();
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending", reason: "find_card:setup", attempts: 0 });
    expect(await t.run((i) => i.store.meta("cards_problem"))).toBe(403);
    expect(await t.run((i) => i.store.meta("claude_auth"))).toBe(0);
    expect(t.telegram.notified.join(" ")).toContain("沒有權限");
  });

  it("卡片資料庫讀得到時，單一頁面的 404 照一般失敗處理（不是設定問題）", async () => {
    const t = await setup();
    t.cards.findFails = cardsError(404);
    await t.share("https://example.com/a");
    await t.drain();
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending", reason: "find_card:object_not_found", attempts: 1 });
    expect(await t.run((i) => i.store.meta("cards_problem"))).toBe(0);
  });

  it("/status 列出卡片資料庫的狀態與修法", async () => {
    const t = await setup();
    t.cards.checkResult = { state: "missing_fields", fields: ["來源Key"] };
    const text = await t.run(async (i) => i.replies.statusFor(usageRows(await i.governor.usageTotals()), null, { now: START, timeZone: "Asia/Taipei" }));
    expect(text).toContain("卡片資料庫：缺少欄位或欄位型別不對：來源Key");
    t.cards.checkResult = { state: "ok" };
    expect(await t.run(async (i) => i.replies.statusFor(usageRows(await i.governor.usageTotals()), null, { now: START, timeZone: "Asia/Taipei" }))).toContain("卡片資料庫：正常。");
  });
});

describe("Claude API 額度用完（#151）", () => {
  it("寫卡片時額度用完：暫停 6 小時、不算失敗次數；回覆與通知說明，之後恢復就照常整理", async () => {
    const t = await setup();
    t.writer.drafts.push(new ApiError("credit_exhausted", 402));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.cards.cards.size).toBe(0);
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending", attempts: 0 });
    expect(await t.run((i) => i.store.meta("claude_auth"))).toBe(402);
    const last = [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)].at(-1) ?? "";
    expect(last).toContain("Claude API 額度用完了");
    expect(t.telegram.notified.join(" ")).toContain("Claude API 額度用完了");
    // 6 小時內不再呼叫寫卡片的模型。
    t.advance(3600);
    await t.drain();
    expect(t.writer.calls).toHaveLength(1);
    t.advance(6 * 3600);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(await t.run((i) => i.store.meta("claude_auth"))).toBe(0);
  });

  it("用 OpenAI 相容服務整理時額度用完（#21）：只暫停那一家，文字不寫 Claude，之後恢復就照常整理", async () => {
    const t = await setup();
    Object.assign(t.writer, { name: "openai:model-a", provider: "openai", paid: true });
    t.writer.drafts.push(new ApiError("credit_exhausted", 402));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(await t.run((i) => [i.governor.authOf("openai"), i.governor.authOf("anthropic")])).toEqual([402, 0]);
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending", attempts: 0 });
    const last = [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)].at(-1) ?? "";
    expect(last).toContain("OpenAI 相容服務 額度用完了");
    expect(last).not.toContain("Claude API");
    expect(t.telegram.notified.join(" ")).toContain("OpenAI 相容服務額度用完了");
    // Claude 的分類不受影響。
    expect(await t.run((i) => i.governor.classifyOptions())).toEqual({ allowPaid: true });
    t.advance(6 * 3600 + 60);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(await t.run((i) => i.governor.authOf("openai"))).toBe(0);
  });

  it("額度用完的暫停期間，分類不用付費模型（改用免費模型）", async () => {
    const t = await setup();
    const options: unknown[] = [];
    const classify = t.model.classify.bind(t.model);
    t.model.classify = async (prompt: ClassifyPrompt, opts?: unknown) => { options.push(opts); return classify(prompt); };
    await t.run((i) => { i.store.setMeta("claude_auth", 402); i.store.setMeta("claude_credit_retry_at", START + 3600); });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(options[0]).toEqual({ allowPaid: false });
  });
});

describe("自動整理：同一個來源再分享", () => {
  it("卡片已存在：在原卡片的來源底下加分享紀錄、更新日期，不呼叫模型，再刪除新的收件匣頁面", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.writer.calls).toHaveLength(1);
    const [card] = [...t.cards.cards.values()];
    expect(card.shares).toEqual([{ urls: expect.arrayContaining(["https://example.com/tool"]), line: "分享時間：2027-01-16 16:00:00" }]);
    expect(card.updated).toBe("2027-01-16T16:00:00+08:00");
    expect(t.notion.pages.get("page-2")!.trashed).toBe(true);
    const rows = await t.sql("SELECT action, inbox_page_id, added_blocks FROM organized ORDER BY id");
    expect(rows).toEqual([
      { action: "new", inbox_page_id: "page-1", added_blocks: "[]" },
      { action: "merge", inbox_page_id: "page-2", added_blocks: "[\"block-1\"]" },
    ]);
  });
});

describe("卡片的來源網址去掉追蹤參數（#225）", () => {
  it("新卡片寫清理後的網址；同一個來源帶不同的追蹤參數再分享，照舊併入同一張卡片", async () => {
    const t = await setup();
    await t.share("https://example.com/tool?utm_source=ig&fbclid=abc");
    await t.drain();
    const [card] = [...t.cards.cards.values()];
    expect(card.card.sources[0]!.url).toBe("https://example.com/tool");
    t.advance(86400);
    await t.share("https://example.com/tool?fbclid=other");
    await t.drain();
    expect(t.writer.calls).toHaveLength(1);
    expect(t.cards.cards.size).toBe(1);
    expect(card.shares).toEqual([{ urls: expect.arrayContaining(["https://example.com/tool"]), line: expect.any(String) }]);
  });

  it("改版前建立的卡片（來源網址還帶參數）：再分享時仍用原本的網址找得到那一行來源", async () => {
    const t = await setup();
    await t.share("https://example.com/tool?utm_source=ig");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool?utm_source=ig");
    await t.drain();
    const [card] = [...t.cards.cards.values()];
    expect(card.shares[0]!.urls).toEqual(expect.arrayContaining(["https://example.com/tool?utm_source=ig", "https://example.com/tool"]));
  });
});

describe("同一個來源的不同網址：短網址展開後、YouTube 的幾種寫法", () => {
  const POST = "https://www.threads.com/@someone/post/AbCdEfGhIjK";
  const VIDEO = "AAAAAAAAAA1";

  /** 用真的 NotionCards 接假的 Notion；網址依 landing 展開（沒列的停在原網址）。 */
  async function linked(landing: Record<string, string | { url: string; skipped: string }> = {}) {
    const t = await setup();
    const server = new NotionServer();
    await t.run((i) => {
      const client = server.attach(new NotionCards("t", "ds", { wait: async () => {} }));
      client.check = async () => ({ state: "ok" });
      Object.assign(i, { cards: client, fetchMeta: async (url: string) => {
        const to = landing[url] ?? url;
        return { kind: "html", title: "標題", description: "簡介", body: "正文", author: "",
          skipped: typeof to === "string" ? null : to.skipped, finalUrl: typeof to === "string" ? to : to.url };
      } });
    });
    const go = async (url: string) => { t.advance(3600); await t.share(url); await t.drain(); };
    const live = () => [...server.pages.values()].filter((p) => !p.trashed);
    const lines = () => JSON.stringify(live().map((p) => p.children)).split(`"content":"分享時間：`).length - 1;
    return { ...t, server, go, live, lines };
  }
  const states = (t: { sql: (q: string) => Promise<unknown> }) => t.sql("SELECT DISTINCT organize_state AS state, organize_reason AS reason FROM sources");

  it("同一篇貼文的兩個短網址與完整網址：都併進第一張卡片，不呼叫寫卡片的模型；同一個短網址第二次再分享也找得到", async () => {
    const t = await linked({ "https://www.threads.com/share/one": `${POST}?xmt=a`, "https://www.threads.com/share/two": `${POST}?xmt=b` });
    await t.go("https://www.threads.com/share/one");
    await t.go("https://www.threads.com/share/two");
    await t.go(`${POST}?xmt=c`);
    await t.go("https://www.threads.com/share/two");
    expect(t.live()).toHaveLength(1);
    expect(t.writer.calls).toHaveLength(1);
    expect(t.lines()).toBe(4);
    expect(await states(t)).toEqual([{ state: "done", reason: null }]);
    expect(t.telegram.edits.at(-1)!.text).toContain("同一個來源再分享");
  });

  it("先分享完整網址，再分享短網址：併進同一張卡片", async () => {
    const t = await linked({ "https://share.google/abc": POST });
    await t.go(POST);
    await t.go("https://share.google/abc");
    expect(t.live()).toHaveLength(1);
    expect(t.lines()).toBe(2);
  });

  it("YouTube 的 youtu.be、watch、shorts 是同一支影片；不同影片各自一張卡片", async () => {
    const t = await linked();
    await t.go(`https://youtu.be/${VIDEO}?si=x`);
    await t.go(`https://www.youtube.com/watch?v=${VIDEO}&t=30`);
    await t.go(`https://youtube.com/shorts/${VIDEO}`);
    expect(t.live()).toHaveLength(1);
    expect(t.lines()).toBe(3);
    await t.go("https://youtu.be/AAAAAAAAAA2");
    expect(t.live()).toHaveLength(2);
  });

  it("舊卡片已經把同一支影片列成兩個來源：再分享記在寫法相同的那一行；寫法都不同時記在第一行", async () => {
    const t = await linked();
    await t.go(`https://youtu.be/${VIDEO}`);
    const [page] = t.live();
    const at = page.children.findIndex((b) => JSON.stringify(b).includes(`youtu.be/${VIDEO}`));
    const copy = JSON.parse(JSON.stringify(page.children[at]).replaceAll(`https://youtu.be/${VIDEO}`, `https://www.youtube.com/watch?v=${VIDEO}`));
    page.children.splice(at + 1, 0, { ...copy, id: "second-row", children: [] });
    await t.go(`https://www.youtube.com/watch?v=${VIDEO}`);
    expect(page.children[at + 1].children).toHaveLength(1);
    const before = page.children[at].children.length;
    await t.go(`https://www.youtube.com/shorts/${VIDEO}`);
    expect(page.children[at].children).toHaveLength(before + 1);
    expect(await states(t)).toEqual([{ state: "done", reason: null }]);
  });

  it("兩個短網址都停在首頁、登入頁或沒讀成功的頁面：不當成同一個來源", async () => {
    for (const to of ["https://example.com/", "https://example.com/zh-tw/", "https://example.com/login?next=x", { url: "https://example.com/wall", skipped: "http_403" }]) {
      const t = await linked({ "https://s.example/1": to, "https://s.example/2": to });
      await t.go("https://s.example/1");
      await t.go("https://s.example/2");
      expect(t.live()).toHaveLength(2);
    }
  });

  it("停在登入頁的卡片刪掉後再分享：不會併進另一張也停在登入頁的卡片", async () => {
    const to = "https://example.com/login";
    const t = await linked({ "https://s.example/1": to, "https://s.example/2": to });
    await t.go("https://s.example/1");
    await t.go("https://s.example/2");
    const [first, second] = t.live();
    first.trashed = true;
    const before = JSON.stringify(second.children);
    await t.go("https://s.example/1");
    expect(JSON.stringify(second.children)).toBe(before);
  });

  it("建立卡片失敗後重試：不會把找到的既有卡片當成自己建到一半的卡片刪掉", async () => {
    const t = await linked({ "https://www.threads.com/share/two": POST });
    await t.go(POST);
    const [page] = t.live();
    t.advance(3600);
    await t.share("https://www.threads.com/share/two");
    // 分類完、整理前，留下「上次讀回失敗」的紀錄。
    for (let n = 0; n < 20 && !(await t.sql("SELECT 1 FROM sources WHERE organize_state = 'pending'")).length; n++) await t.run((i) => i.alarm());
    await t.sql("UPDATE sources SET organize_reason = 'verify:remote' WHERE organize_state = 'pending'");
    await t.drain();
    expect(page.trashed).toBe(false);
    expect(t.live()).toHaveLength(1);
    expect(t.lines()).toBe(2);
  });

  it("按「復原」：只拿掉這次的分享紀錄，原卡片留著", async () => {
    const t = await linked({ "https://www.threads.com/share/two": POST });
    await t.go(POST);
    await t.go("https://www.threads.com/share/two");
    expect(t.lines()).toBe(2);
    await t.run((i) => i.pressButton("cb", "undo:ok:2"));
    await t.drain();
    expect(t.live()).toHaveLength(1);
    expect(t.lines()).toBe(1);
  });

  it("復原原卡片：用短網址併進來的那一次也一起復原，兩個收件匣頁面都還原並標「不自動整理」", async () => {
    const t = await linked({ "https://www.threads.com/share/two": POST });
    await t.go(POST);
    await t.go("https://www.threads.com/share/two");
    await t.run((i) => i.pressButton("cb", "undo:ok:1"));
    await t.drain();
    expect(t.live()).toHaveLength(0);
    expect([...t.notion.pages.values()].map((p) => [p.trashed, p.status])).toEqual([[false, "不自動整理"], [false, "不自動整理"]]);
    expect(await t.sql("SELECT count(*) AS n FROM organized WHERE undone_at IS NULL")).toEqual([{ n: 0 }]);
  });
});

describe("自動整理：整理途中再分享（#134）", () => {
  it("寫卡片時同一個網址又帶備註分享：備註併進卡片後才刪收件匣頁面，不會跟著頁面進垃圾桶", async () => {
    const t = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const write = t.writer.write.bind(t.writer);
    let started = false;
    t.writer.write = async (prompt) => { started = true; await gate; return write(prompt); };
    await t.share("https://example.com/tool");
    const running = t.drain();
    for (let i = 0; i < 200 && !started; i++) await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(true);
    // 整理正在等模型：使用者再分享同一個網址並加備註，收件寫進同一頁並回「已存入」。
    t.advance(60);
    await t.share("https://example.com/tool 補充的備註");
    for (let i = 0; i < 200 && t.notion.pages.get("page-1")!.markers.size < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(t.notion.pages.get("page-1")!.markers.size).toBe(2);
    release();
    await running;
    for (let round = 0; round < 5; round++) { t.advance(120); await t.drain(); }
    const [card] = [...t.cards.cards.values()];
    expect(card.shares.map((s) => s.line).join(" ")).toContain("補充的備註");
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(t.cards.cards.size).toBe(1);
  });
});

describe("自動整理：併入重試（審查 ⑧）", () => {
  it("加了分享紀錄、更新日期失敗：重試時不再加一次分享紀錄", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    const touch = t.cards.touchCard.bind(t.cards);
    t.cards.touchCard = async () => { throw new ApiError("remote_error", 503); };
    await t.share("https://example.com/tool");
    await t.drain();
    t.cards.touchCard = touch;
    t.advance(3600);
    await t.drain();
    const [card] = [...t.cards.cards.values()];
    expect(card.shares).toHaveLength(1);
    expect(card.updated).toBe("2027-01-16T17:00:00+08:00");
    expect(await t.sql("SELECT action, added_blocks FROM organized ORDER BY id"))
      .toEqual([{ action: "new", added_blocks: "[]" }, { action: "merge", added_blocks: "[\"block-1\"]" }]);
  });
});

describe("收到分享立刻寫入（#86 第二段 a）", () => {
  it("alarm 正在等分類模型時，新分享照樣馬上寫進收件匣並回「已存入」", async () => {
    const t = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const classify = t.model.classify.bind(t.model);
    t.model.classify = async (prompt: ClassifyPrompt) => { await gate; return classify(prompt); };
    await t.share("https://example.com/a");
    // alarm 寫入 A 後卡在分類（不 await）。
    const running = t.run((i) => i.alarm());
    for (let i = 0; i < 50 && !t.notion.pages.size; i++) await new Promise((r) => setTimeout(r, 10));
    t.advance(60);
    await t.share("https://example.com/b");
    for (let i = 0; i < 100 && !t.telegram.sent.some((s) => s.replyTo === 2); i++) await new Promise((r) => setTimeout(r, 10));
    expect(t.notion.pages.has("page-2")).toBe(true);
    expect(t.telegram.sent.map((s) => s.replyTo)).toContain(2);
    release();
    await running;
    await t.drain();
    // 不會重複寫：每個來源一頁。
    expect(t.notion.pages.size).toBe(2);
  });
});

describe("通道：多則分享同時處理（#86 第二段 b）", () => {
  const texts = (t: Awaited<ReturnType<typeof setup>>) => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];

  it("快取熱的時候 3 則同時交給 3 條通道；同時執行，各自分類並整理成卡片", async () => {
    const t = await setup({ lanes: 3 });
    await t.run((i) => i.setMeta("lane_done_at", START));
    for (const u of ["a", "b", "c"]) { await t.share(`https://example.com/${u}`); t.advance(60); }
    await t.drain();
    expect(t.starts.map((s) => s.lane).sort()).toEqual([0, 1, 2]);
    expect(new Set(t.starts.map((s) => s.key)).size).toBe(3);
    // alarm 只分派，不在 alarm 裡分類或整理。
    expect(t.writer.calls).toHaveLength(0);
    expect(texts(t).filter((x) => x.endsWith("正在整理成卡片…"))).toHaveLength(3);
    await Promise.all(t.starts.map((s) => t.stub.runJob(s.key, s.lane)));
    await t.drain();
    // 一次工作只做一步（#138）：第一輪分類完，整理另外派一次。
    expect(t.cards.cards.size).toBe(0);
    expect(t.starts).toHaveLength(6);
    await Promise.all(t.starts.slice(3).map((s) => t.stub.runJob(s.key, s.lane)));
    await t.drain();
    expect(t.cards.cards.size).toBe(3);
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }, { state: "done" }, { state: "done" }]);
  });

  it("通道做完時立刻更新回覆：同時在跑的 alarm 結束時刪掉 alarm 也不會停在「正在整理成卡片…」（#227）", async () => {
    const t = await setup({ lanes: 1 });
    await t.share("https://example.com/tool");
    await t.drain();
    await t.stub.runJob(t.starts[0].key, t.starts[0].lane);
    await t.drain();
    expect(t.starts).toHaveLength(2);
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。\n正在整理成卡片…");
    // 收件匣頁面標了「不自動整理」：通道這一步只會略過。
    t.notion.pages.get("page-1")!.status = "不自動整理";
    await t.stub.runJob(t.starts[1].key, t.starts[1].lane);
    // 通道做完時另一次 alarm 正在跑：它在略過之前就重算過回覆，結束時 scheduleNext 找不到要醒來的事，把 alarm 刪掉
    // （2026-12-17 測試 Worker 實際發生）。回覆要在通道這一次就改好，不能等下一次 alarm。
    await runInDurableObject(t.stub, (_i, state) => state.storage.deleteAlarm());
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "opted_out" });
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。");
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
  });

  it("快取冷的時候先只跑 1 則，其他排隊；第一則做完再放其他則", async () => {
    const t = await setup({ lanes: 3 });
    for (const u of ["a", "b", "c"]) { await t.share(`https://example.com/${u}`); t.advance(60); }
    await t.drain();
    expect(t.starts).toHaveLength(1);
    expect(texts(t)).toContain("已存入 Notion 收件匣。\n排隊中，下一則就輪到。");
    expect(texts(t)).toContain("已存入 Notion 收件匣。\n排隊中，前面還有 1 則。");
    await t.stub.runJob(t.starts[0].key, t.starts[0].lane);
    await t.drain();
    // 第一則分類完、快取變熱：第一則的整理與另外兩則的分類一起派出（一次工作只做一步，#138）。
    expect(t.starts).toHaveLength(4);
  });

  it("通道沒有回報：租約 15 分鐘到期後收回，重新交給通道", async () => {
    const t = await setup({ lanes: 3 });
    await t.share("https://example.com/a");
    await t.drain();
    expect(t.starts).toHaveLength(1);
    t.advance(16 * 60);
    await t.drain();
    expect(t.starts).toHaveLength(2);
    expect(t.starts[1].key).toBe(t.starts[0].key);
    // 舊的通道遲到的回呼不做事（租約已經不是它的）。
    await t.stub.runJob(t.starts[0].key, t.starts[0].lane === t.starts[1].lane ? 99 : t.starts[0].lane);
    expect(t.cards.cards.size).toBe(0);
    await t.stub.runJob(t.starts[1].key, t.starts[1].lane);
    await t.drain();
    await t.stub.runJob(t.starts[2].key, t.starts[2].lane);
    expect(t.cards.cards.size).toBe(1);
  });

  it("一次工作只做一步：分類和整理分成兩次執行，各自有 subrequest 額度（#138）", async () => {
    const t = await setup({ lanes: 3 });
    await t.share("https://example.com/a");
    await t.drain();
    await t.stub.runJob(t.starts[0].key, t.starts[0].lane);
    expect(t.writer.calls).toHaveLength(0);
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending" });
    await t.drain();
    expect(t.starts).toHaveLength(2);
    await t.stub.runJob(t.starts[1].key, t.starts[1].lane);
    expect(t.cards.cards.size).toBe(1);
  });

  it("通道關掉之後（回退到 GLEANER_LANES=0）才到的回呼不做事，並收回租約（#138）", async () => {
    const t = await setup({ lanes: 3 });
    await t.share("https://example.com/a");
    await t.drain();
    const [job] = t.starts;
    await t.run((i) => { i.laneClients = null; });
    await t.stub.runJob(job.key, job.lane);
    expect(await t.sql("SELECT classify_state FROM sources")).toEqual([{ classify_state: "pending" }]);
    expect(await t.run((i) => i.store.metaText(`lane:${job.lane}`))).toBe("");
  });
});

describe("LaneDO", () => {
  it("start 記下工作並排 alarm；alarm 回呼 InboxDO.runJob 一次，之後不重做", async () => {
    const stub = env.LANE.get(env.LANE.newUniqueId());
    const calls = await runInDurableObject(stub, async (lane) => {
      const seen: Array<[string, number]> = [];
      lane.inboxOf = () => ({ runJob: async (key: string, n: number) => { seen.push([key, n]); } });
      await lane.start({ key: "k1", lane: 2, inbox: "x" });
      await lane.alarm();
      await lane.alarm();
      return seen;
    });
    expect(calls).toEqual([["k1", 2]]);
  });
});

describe("回覆優先順序（審查 ①）", () => {
  it("很多則舊回覆在等編輯時，新分享的第一則回覆先送", async () => {
    const t = await setup();
    for (let i = 0; i < 6; i++) { await t.share(`https://example.com/t${i}`); t.advance(60); }
    await t.drain();
    expect(t.telegram.sent).toHaveLength(6);
    // 6 則已送出的回覆都排著要編輯（例如排隊數變了）。
    await t.sql("UPDATE replies SET state = 'pending', text = text || ' ' WHERE telegram_id IS NOT NULL");
    await t.share("https://example.com/new");
    await t.run((i) => i.alarm());
    expect(t.telegram.sent).toHaveLength(7);
  });
});

describe("自動整理：標了「其他」的通知", () => {
  it("模型標「其他」：卡片照常寫入，Bot 另發一則回覆原分享的訊息", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ title: "冷門主題", tags: ["其他"] }));
    await t.share("https://example.com/odd");
    await t.drain();
    expect([...t.cards.cards.values()][0].card.tags).toEqual(["其他"]);
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣。\n正在整理成卡片…",
      "這則分享找不到合適的標籤，已整理成卡片並標「其他」：冷門主題"]);
    expect(t.telegram.sent[1].replyTo).toBe(1);
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "sent" });
  });

  it("「其他」和別的標籤並列：不寫卡片，重試", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ tags: ["其他", "MCP"] }));
    await t.share("https://example.com/odd");
    await t.drain();
    expect(t.cards.cards.size).toBe(0);
    expect((await t.sql("SELECT organize_state AS s, organize_reason AS r FROM sources"))[0]).toEqual({ s: "pending", r: "model:draft_invalid" });
  });

  it("另發一則新訊息，回覆原本的分享；送過就不再送", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    // 模擬：卡片已寫好、標了其他，但收件匣頁面還沒刪（例如上一次刪除失敗）。
    await t.sql(`UPDATE organized SET notice_state = 'pending', card = '{"title":"冷門主題"}'`);
    t.notion.pages.get("page-1")!.trashed = false;
    await t.sql("UPDATE sources SET organize_state = 'pending', organize_next_at = 0");
    await t.run((i) => i.organize.organizeNext());
    expect(t.telegram.sent.at(-1)).toEqual({ chat: OWNER, replyTo: 1,
      text: "這則分享找不到合適的標籤，已整理成卡片並標「其他」：冷門主題" });
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "sent" });
    const sent = t.telegram.sent.length;
    await t.sql("UPDATE sources SET organize_state = 'pending', organize_next_at = 0");
    await t.run((i) => i.organize.organizeNext());
    expect(t.telegram.sent).toHaveLength(sent);
  });
});

describe("自動整理：「其他」通知的重試（#93）", () => {
  it("遇到 429：通知留著，限流結束後的 alarm 再送一次，只送一則", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ title: "冷門主題", tags: ["其他"] }));
    t.telegram.failOnce = { match: "找不到合適的標籤", error: new ApiError("remote_error", 429, 30) };
    await t.share("https://example.com/odd");
    await t.drain();
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "pending" });
    expect(t.telegram.sent.filter((s) => s.text.includes("找不到合適的標籤"))).toHaveLength(0);
    t.advance(31);
    await t.drain();
    expect(t.telegram.sent.filter((s) => s.text.includes("找不到合適的標籤"))).toHaveLength(1);
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "sent" });
  });

  it("整理收尾時 Telegram 已在限流（別的回覆遇到 429）：通知留著，限流結束後再送", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ title: "冷門主題", tags: ["其他"] }));
    await t.share("https://example.com/odd");
    await t.drain();
    // 模擬：整理到收尾那一刻，Telegram 正在限流。
    await t.sql("UPDATE organized SET notice_state = 'pending'");
    await t.sql("DELETE FROM meta WHERE key = 'notice_retry'");
    await t.run((i) => i.store.setMeta("telegram_pause", t.clock.now + 60));
    t.notion.pages.get("page-1")!.trashed = false;
    await t.sql("UPDATE sources SET organize_state = 'pending', organize_next_at = 0");
    await t.run((i) => i.organize.organizeNext());
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "pending" });
    // 正式流程裡整理是在 alarm 或通道裡做，結束時都會重排 alarm。
    await t.run((i) => i.schedule.scheduleNext());
    const before = t.telegram.sent.filter((s) => s.text.includes("找不到合適的標籤")).length;
    t.advance(61);
    await t.drain();
    expect(t.telegram.sent.filter((s) => s.text.includes("找不到合適的標籤"))).toHaveLength(before + 1);
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "sent" });
  });

  it("其他錯誤記 failed、不重送（結果可能已送達）", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ title: "冷門主題", tags: ["其他"] }));
    t.telegram.failOnce = { match: "找不到合適的標籤", error: new ApiError("network", 0) };
    await t.share("https://example.com/odd");
    await t.drain();
    t.advance(3600);
    await t.drain();
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "failed" });
    expect(t.telegram.sent.filter((s) => s.text.includes("找不到合適的標籤"))).toHaveLength(0);
  });

  it("上一個實例在發送途中結束：sending 轉 failed，不補發", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await t.sql("UPDATE organized SET notice_state = 'sending'");
    await t.run((i) => i.recoverInterrupted());
    expect((await t.sql("SELECT notice_state FROM organized"))[0]).toEqual({ notice_state: "failed" });
  });
});

describe("自動整理：圖片（第 3 段）", () => {
  it("截圖重新上傳到 Notion 放進卡片，讀回時檢查圖片張數", async () => {
    const t = await setup();
    await t.photo("這張截圖是 MCP 設定");
    await t.drain();
    const [entry] = [...t.cards.cards.values()];
    // 收件時上傳一次（收件匣頁面），整理時再上傳一次（卡片）。
    expect(t.notion.uploads).toHaveLength(2);
    expect(entry.images).toEqual({ uploads: ["up-2"], imageNote: null });
    expect(t.cards.verifyImages).toEqual([1]);
    expect(entry.card.sources[0].url).toBe("");
  });

  it("下載失敗：卡片照寫，註明圖片沒放進去", async () => {
    const t = await setup();
    t.files.failFrom = 2; // 收件時成功，整理時失敗
    await t.photo("截圖");
    await t.drain();
    const [entry] = [...t.cards.cards.values()];
    expect(entry.images).toEqual({ uploads: [], imageNote: "有 1 張圖片沒有放進卡片：下載或上傳失敗" });
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
  });

  it("超過 5 MiB 的圖片只註明「原檔超過 5 MiB」", async () => {
    const t = await setup();
    await t.photo("很大的截圖", 6 * 1024 * 1024);
    await t.drain();
    const [entry] = [...t.cards.cards.values()];
    expect(entry.images).toEqual({ uploads: [], imageNote: "有 1 張圖片沒有放進卡片：原檔超過 5 MiB" });
  });
});

describe("自動整理：可能同主題（第 4 段，#26 改用卡片向量）", () => {
  it("用收件內容向 VaultDO 找最像的 10 張，附分類與標籤交給模型；回答的編號換成卡片 ID，不存在的丟掉", async () => {
    const t = await setup();
    t.similar.cards = [{ id: "old-1", title: "Notion MCP 設定", category: "自動化與MCP", tags: ["MCP"], score: 0.8 },
      { id: "old-2", title: "別的主題", category: "生活與其他", tags: ["投資"], score: 0.3 }];
    t.writer.drafts.push(draft({ related: ["C1", "C99"] }));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.similar.calls).toHaveLength(1);
    expect(t.similar.calls[0].limit).toBe(10);
    expect(t.similar.calls[0].text).toContain("一個 MCP server。");
    expect(t.similar.calls[0].text).toContain("正文");
    expect(t.writer.calls[0].page).toContain("- C1 Notion MCP 設定｜自動化與MCP｜MCP");
    expect(t.writer.calls[0].page).toContain("- C2 別的主題｜生活與其他｜投資");
    expect([...t.cards.cards.values()][0].card.related).toEqual(["old-1"]);
  });

  it("一小時內自動整理建立、還沒算向量的卡片用 R 編號列在後面；向量已經找到的不重複列", async () => {
    const t = await setup();
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(600);
    t.writer.drafts.push(draft({ title: "第二張", related: ["R1"] }));
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.writer.calls[1].page).toContain("- R1 好用的 MCP server｜自動化與MCP｜MCP");
    expect([...t.cards.cards.values()][1].card.related).toEqual(["card-1"]);
    // 向量已經算好、查得到的卡片只列在 C。
    t.similar.cards = [{ id: "card-1", title: "好用的 MCP server", category: "自動化與MCP", tags: ["MCP"], score: 0.9 }];
    await t.share("https://example.com/c");
    await t.drain();
    expect(t.writer.calls[2].page).toContain("- C1 好用的 MCP server");
    expect(t.writer.calls[2].page).not.toContain("- R1 好用的 MCP server");
    // 超過一小時：不再列在 R（應該已經有向量）。
    t.similar.cards = [];
    t.advance(4000);
    await t.share("https://example.com/d");
    await t.drain();
    expect(t.writer.calls[3].page).not.toContain("- R");
  });

  it("VaultDO 找不到（逾時或失敗）：這張卡片不找可能同主題，照常寫卡片", async () => {
    const t = await setup();
    t.similar.fail = true;
    t.writer.drafts.push(draft({ related: ["C1"] }));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.writer.calls[0].page).not.toContain("既有卡片");
    const [entry] = [...t.cards.cards.values()];
    expect(entry.card.related).toBeUndefined();
    expect(await organizeState(t)).toEqual([{ state: "done", reason: null, attempts: 1, input: 0 }]);
  });

  it("卡片資料庫還沒有「可能同主題」欄位：不查相似卡片、不寫欄位；欄位一天查一次", async () => {
    const t = await setup();
    t.cards.related = false;
    t.writer.drafts.push(draft({ related: ["C1"] }));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.similar.calls).toHaveLength(0);
    expect(t.writer.calls[0].page).not.toContain("既有卡片");
    expect([...t.cards.cards.values()][0].card.related).toBeUndefined();
    t.advance(3600);
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.cards.columnCalls).toBe(1);
  });
});

describe("自動整理：主題卡併入（ADR 0009，Q68～Q73）", () => {
  /** 先建一張卡片（card-1），再分享另一個網址、模型說和 C1 同主題。 */
  async function merged(extra: { title?: string; rewrite?: unknown; before?: (t: Awaited<ReturnType<typeof setup>>) => unknown } = {}) {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    t.similar.cards = [{ id: "card-1", title: "好用的 MCP server", category: "自動化與MCP", tags: ["MCP"], score: 0.9 }];
    t.writer.drafts.push(draft({ title: extra.title ?? "MCP server 的進階用法", summary: "進階用法。", points: ["可以批次寫入"],
      details: ["v2 支援 OAuth"], same_topic: "C1" }));
    t.writer.drafts.push(extra.rewrite ?? { title: "Notion MCP server", summary: "主題摘要：基本與進階用法。" });
    await extra.before?.(t);
    await t.share("用法補充 https://example.com/advanced");
    await t.drain();
    return t;
  }

  it("模型說同主題：不建新卡片；來源加一行、摘要下面加小節，重寫主題摘要，第一次併入改標題，來源 Key 與網址加上新的", async () => {
    const t = await merged();
    expect(t.cards.cards.size).toBe(1);
    expect(t.writer.calls).toHaveLength(3);
    expect(t.writer.calls[1].page).toContain("- C1 好用的 MCP server");
    expect(t.writer.calls[2].page).toContain("目前的主題摘要：介紹一個 MCP server。");
    expect(t.writer.calls[2].page).toContain("新來源：MCP server 的進階用法");
    expect(t.writer.calls[2].system).toContain("主題名稱");
    const [source, section] = t.cards.inserts;
    expect(source).toMatchObject({ card: "card-1", after: "card-1-src-1" });
    expect(source.blocks[0].text).toContain("https://example.com/advanced");
    expect(section.after).toBe("card-1-summary");
    expect(section.blocks.map((b) => b.type)).toEqual(["heading_3", "paragraph", "bulleted_list_item", "bulleted_list_item"]);
    expect(section.blocks[0].text).toBe("2027-01-16｜MCP server 的進階用法");
    expect(t.cards.paragraphs.get("card-1-summary")).toBe("主題摘要：基本與進階用法。");
    const props = t.cards.props.get("card-1")!;
    expect(props.title).toBe("Notion MCP server");
    expect(props.keys).toHaveLength(2);
    expect(props.urls).toEqual(["https://example.com/tool", "https://example.com/advanced"]);
    expect(t.notion.pages.get("page-2")!.trashed).toBe(true);
    expect(t.telegram.edits.at(-1)!.text).toBe("已存入 Notion 收件匣。\n已併入同主題的卡片〈Notion MCP server〉，主題摘要已更新。");
    expect(t.telegram.edits.at(-1)!.buttons[0].text).toBe("復原");
  });

  it("設定「併入舊卡片」關著（#267）：建新卡片、標「可能同主題」，不改舊卡片；同一個網址再分享照舊併入", async () => {
    // 直接關掉欄位：settingAction 會照部署設定重建模型與 Notion client，蓋掉這裡的替身。設定到欄位在 miniapp-settings.test.ts 驗。
    const t = await merged({ before: (x) => x.run((i) => { i.mergeTopics = false; }) });
    expect(t.cards.cards.size).toBe(2);
    expect(t.cards.inserts).toEqual([]);
    expect(t.cards.props.get("card-1")!.title).toBe("好用的 MCP server");
    expect(t.cards.cards.get("card-2")!.card.related).toEqual(["card-1"]);
    t.advance(86400);
    await t.share("https://example.com/advanced");
    await t.drain();
    expect(t.cards.cards.size).toBe(2);
    expect(t.cards.cards.get("card-2")!.shares).toHaveLength(1);
  });

  it("第二次併入：標題不改，只重寫主題摘要；小節插在主題摘要下面（新的在上面）", async () => {
    const t = await merged();
    t.advance(86400);
    t.writer.drafts.push(draft({ title: "第三篇", summary: "第三篇。", same_topic: "C1" }));
    t.writer.drafts.push({ title: "別的名字", summary: "三個來源的主題摘要。" });
    await t.share("https://example.com/third");
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(t.writer.calls.at(-1)!.system).toContain("照抄目前的標題");
    expect(t.cards.props.get("card-1")!.title).toBe("Notion MCP server");
    expect(t.cards.props.get("card-1")!.keys).toHaveLength(3);
    // 新來源接在上一次加的來源後面；小節一樣插在主題摘要下面。
    expect(t.cards.inserts[2].after).toBe("card-1-insert-0-0");
    expect(t.cards.inserts[3].after).toBe("card-1-summary");
  });

  it("舊版面的卡片不併入（Q68）：照舊建新卡片，標「可能同主題」，不多呼叫一次模型", async () => {
    const t = await merged({ before: (t) => t.cards.oldLayout.add("card-1") });
    expect(t.cards.cards.size).toBe(2);
    expect(t.writer.calls).toHaveLength(2);
    expect([...t.cards.cards.values()][1].card.related).toEqual(["card-1"]);
    expect(t.cards.inserts).toEqual([]);
  });

  it("模型的編號不在清單裡、或沒把握（空字串）：照常建新卡片", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ same_topic: "C9" }));
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(t.cards.inserts).toEqual([]);
  });

  it("插入小節失敗：重試時接著做，不重新起草、不重複插入來源", async () => {
    const t2 = await setup();
    await t2.share("https://example.com/tool");
    await t2.drain();
    t2.advance(86400);
    t2.similar.cards = [{ id: "card-1", title: "好用的 MCP server", category: "自動化與MCP", tags: ["MCP"], score: 0.9 }];
    t2.writer.drafts.push(draft({ title: "進階", same_topic: "C1" }), { title: "Notion MCP server", summary: "主題摘要。" });
    // 第一次插入（來源）成功，第二次（小節）失敗一次。
    const insert = t2.cards.insertAfter.bind(t2.cards);
    let calls = 0;
    t2.cards.insertAfter = async (card, after, blocks) => {
      if (++calls === 2) throw new ApiError("notion_error", 503);
      return insert(card, after, blocks);
    };
    await t2.share("https://example.com/advanced");
    await t2.drain();
    t2.advance(3600);
    await t2.drain();
    expect(t2.writer.calls).toHaveLength(3);
    expect(t2.cards.inserts).toHaveLength(2);
    expect(t2.cards.cards.size).toBe(1);
    expect(t2.cards.props.get("card-1")!.keys).toHaveLength(2);
    expect(t2.notion.pages.get("page-2")!.trashed).toBe(true);
  });

  it("直接寫入（#308）：建立、再分享、併入（含插入結果不明的重試）與復原，每一步的結果都和 Notion 上的一樣", async () => {
    const t = await setup();
    const server = new NotionServer();
    const copies = new Map<string, CardCopy | null>();
    const kinds: string[] = [];
    await t.run((i) => {
      const client = server.attach(new NotionCards("t", "ds", { wait: async () => {} }));
      client.onWrite = (id, op) => i.cardWrites.record(id, op);
      client.check = async () => ({ state: "ok" });
      Object.assign(i, { cards: client });
      Object.assign(i.vault!, { writeCards: async (writes: CardWrite[]) => {
        for (const { card, op } of writes) { kinds.push(op.kind); copies.set(card, op.kind === "trash" ? null : applyOp(copies.get(card) ?? null, op)); }
        return { ready: true };
      } });
      i.cardWrites.use(true);
    });
    const reader = server.attach(new NotionCards("t", "ds"));
    const same = async (id: string) => {
      expect(await t.sql("SELECT * FROM card_writes")).toEqual([]);
      expect(plain(copies.get(id)!)).toEqual(plain(await readBack(reader, id)));
    };
    await t.share("https://example.com/tool");
    await t.drain();
    const [id] = [...server.pages.keys()];
    await same(id);
    const first = plain(copies.get(id)!);
    t.advance(60);
    await t.share("再看一次 https://example.com/tool");
    await t.drain();
    expect(plain(copies.get(id)!)).not.toEqual(first);
    await same(id);
    t.advance(60);
    t.similar.cards = [{ id, title: "好用的 MCP server", category: "自動化與MCP", tags: ["MCP"], score: 0.9 }];
    t.writer.drafts.push(draft({ title: "進階用法", summary: "進階用法。", same_topic: "C1" }), { title: "Notion MCP server", summary: "主題摘要。" });
    // 第一次插入其實寫進去了，但回應遺失。
    let lost = false;
    server.fail = (method, path) => {
      if (lost || method !== "PATCH" || path !== `blocks/${id}/children`) return null;
      lost = true;
      return { error: new ApiError("remote_error", 500), after: true };
    };
    await t.share("https://example.com/advanced");
    for (let n = 0; n < 5; n++) { await t.drain(); t.advance(3600); }
    expect(lost).toBe(true);
    expect(await t.sql("SELECT action FROM organized")).toHaveLength(3);
    expect(JSON.stringify(copies.get(id))).toContain("https://example.com/advanced");
    await same(id);
    for (const undo of [3, 2]) {
      await t.run((i) => i.pressButton("cb", `undo:ok:${undo}`));
      await t.drain();
      await same(id);
    }
    expect(plain(copies.get(id)!).blocks).toEqual(first.blocks);
    await t.run((i) => i.pressButton("cb", "undo:ok:1"));
    await t.drain();
    expect(kinds.at(-1)).toBe("trash");
    expect(server.pages.get(id)!.trashed).toBe(true);
  });

  it("插入其實成功、卻回報失敗：重試時讀卡片查證，沿用已插入的來源，不再插一次", async () => {
    const t2 = await setup();
    await t2.share("https://example.com/tool");
    await t2.drain();
    t2.advance(86400);
    t2.similar.cards = [{ id: "card-1", title: "好用的 MCP server", category: "自動化與MCP", tags: ["MCP"], score: 0.9 }];
    t2.writer.drafts.push(draft({ title: "進階", same_topic: "C1" }), { title: "Notion MCP server", summary: "主題摘要。" });
    const insert = t2.cards.insertAfter.bind(t2.cards);
    let calls = 0;
    t2.cards.insertAfter = async (card, after, blocks) => {
      const ids = await insert(card, after, blocks);
      if (++calls === 1) throw new ApiError("invalid_response");
      return ids;
    };
    await t2.share("https://example.com/advanced");
    await t2.drain();
    t2.advance(3600);
    await t2.drain();
    expect(t2.cards.inserts.map((i) => i.blocks[0]!.type)).toEqual(["bulleted_list_item", "heading_3"]);
    expect(t2.cards.props.get("card-1")!.keys).toHaveLength(2);
    expect(t2.notion.pages.get("page-2")!.trashed).toBe(true);
  });

  it("併入後同一個網址再分享：找得到主題卡，照舊在那個來源底下加分享紀錄，不呼叫模型", async () => {
    const t = await merged();
    t.advance(86400);
    await t.share("https://example.com/advanced");
    await t.drain();
    expect(t.writer.calls).toHaveLength(3);
    expect(t.cards.cards.get("card-1")!.shares).toHaveLength(1);
  });

  it("按「復原」：拿掉加的來源與小節，主題摘要、標題、來源 Key 與網址改回去，收件匣頁面還原並標「不自動整理」", async () => {
    const t = await merged();
    const before = structuredClone(t.cards.props.get("card-1")!);
    await t.run((i) => i.pressButton("cb-1", confirmed(t.telegram.edits.at(-1)!.buttons[0].data)));
    await t.drain();
    expect(t.cards.deleted).toEqual(["card-1-insert-0-0", "card-1-insert-1-0", "card-1-insert-1-1", "card-1-insert-1-2", "card-1-insert-1-3"]);
    expect(t.cards.paragraphs.get("card-1-summary")).toBe("介紹一個 MCP server。");
    expect(t.cards.props.get("card-1")).toEqual({ title: "好用的 MCP server", keys: [before.keys[0]], urls: ["https://example.com/tool"] });
    expect(t.notion.pages.get("page-2")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect(t.telegram.edits.at(-1)!.text).toContain("已復原併入〈Notion MCP server〉：拿掉這次併入的來源與小節，主題摘要改回原本的樣子");
  });
});

describe("自動整理：等抽畫面額度重置（#58）", () => {
  it("回覆說明要等額度重置後才整理，不算進排隊數，回覆不收尾", async () => {
    const t = await setup();
    await t.share("https://www.instagram.com/reel/X/");
    t.advance(60);
    await t.share("https://example.com/tool");
    const reset = Date.UTC(2027, 1, 1) / 1000;
    await t.sql(`UPDATE sources SET classify_state = 'pending', classify_reason = 'read:media_paused', classify_next_at = ${reset}
      WHERE canonical LIKE '%instagram%'`);
    const [first, second] = await t.sql("SELECT DISTINCT batch_id AS id FROM messages ORDER BY rowid");
    const waiting = await t.run((i) => i.replies.batchReply(String(first.id)));
    expect(waiting.text).toContain("「影片抽畫面」的免費額度這個月用完了，02/01 重置後再整理成卡片。");
    expect(waiting.final).toBe(false);
    const next = await t.run((i) => i.replies.batchReply(String(second.id)));
    expect(next.text).not.toContain("前面還有");
  });
});

describe("自動整理：分類沒把握（#107）", () => {
  it("讀到內容但信心 0.5：照常整理成卡片，寫入分類信心，回覆說明可以到 Notion 確認", async () => {
    const t = await setup();
    t.model.replies.push(good({ confidence: 0.5 }));
    await t.share("https://example.com/tool");
    await t.drain();
    const [{ card }] = [...t.cards.cards.values()];
    expect(card).toMatchObject({ category: "自動化與MCP", confidence: 0.5 });
    expect(t.telegram.edits.at(-1)!.text).toContain("已整理成卡片〈好用的 MCP server〉（分類沒有把握，可以到 Notion 確認）。");
    expect((await organizeState(t))[0]).toMatchObject({ state: "done" });
  });

  it("信心夠高時也寫分類信心，回覆不加說明；卡片資料庫還沒有欄位時不寫", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    expect([...t.cards.cards.values()][0].card.confidence).toBe(0.9);
    expect(t.telegram.edits.at(-1)!.text).not.toContain("沒有把握");
    const u = await setup();
    u.cards.confidenceColumn = false;
    await u.share("https://example.com/tool");
    await u.drain();
    expect([...u.cards.cards.values()][0].card.confidence).toBeUndefined();
  });
});

describe("自動整理：不自動整理", () => {
  it("收件匣頁面 Status 是「不自動整理」時跳過，不呼叫模型、不刪頁面（#114）", async () => {
    const t = await setup();
    await t.run((i) => { i.cardWriter = null; });
    await t.share("https://example.com/tool");
    await t.drain();
    t.notion.pages.get("page-1")!.status = "不自動整理";
    await t.run((i) => { i.cardWriter = t.writer; });
    await t.sql("UPDATE sources SET organize_state = 'pending', organize_next_at = 0, organize_input = '{}'");
    await t.run((i) => i.organize.organizeNext());
    expect(t.writer.calls).toHaveLength(0);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(false);
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "opted_out" });
  });
});

describe("自動整理：舊來源再分享", () => {
  it("分類過、沒變成卡片的來源，收件匣頁面被刪掉後再分享：新頁面重新分類並整理成卡片", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    // 自動整理還沒開的時候分享過：分類好了，但沒有卡片。
    await t.run((i) => { i.cardWriter = null; });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(classify.mock.calls).toHaveLength(1);
    await t.run((i) => { i.cardWriter = t.writer; });
    // 使用者在 Notion 刪掉那頁收件匣頁面。
    t.notion.pages.get("page-1")!.trashed = true;
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(classify.mock.calls).toHaveLength(2);
    expect(t.notion.pages.get("page-2")!.props.model).toBeTruthy();
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    expect(t.telegram.edits.at(-1)!.text).toMatch(/^已存入 Notion 收件匣。\n已整理成卡片〈/u);
  });

  it("按過「復原」的來源：收件匣頁面被刪掉後再分享，當成新的分享整理成卡片，舊回覆拿掉「已復原」（2026-12-21 使用者決定）", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.share("https://example.com/tool");
    await t.drain();
    await t.run((i) => i.pressButton("cb-1", "undo:ok:1"));
    await t.drain();
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(0);
    expect(t.notion.pages.get("page-1")!.status).toBe("不自動整理");
    t.notion.pages.get("page-1")!.trashed = true;
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(classify.mock.calls).toHaveLength(2);
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    expect(await t.sql("SELECT count(*) AS n FROM organized WHERE undone_at IS NOT NULL")).toEqual([{ n: 0 }]);
    const texts = t.telegram.edits.map((e) => e.text);
    expect(texts.at(-1)).toMatch(/^已存入 Notion 收件匣。\n已整理成卡片〈/u);
    expect((await t.sql("SELECT text FROM replies")).filter((r) => String(r.text).includes("已復原"))).toEqual([]);
  });

  it("按過「復原」、收件匣頁面還在（標著「不自動整理」）時再分享：照舊不重新分類、不建卡片", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.share("https://example.com/tool");
    await t.drain();
    await t.run((i) => i.pressButton("cb-1", "undo:ok:1"));
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(classify.mock.calls).toHaveLength(1);
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(0);
    expect(await t.sql("SELECT count(*) AS n FROM organized WHERE undone_at IS NOT NULL")).toEqual([{ n: 1 }]);
  });

  it("同一頁收件匣頁面再分享（頁面還在）：照舊不重新分類", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.run((i) => { i.cardWriter = null; });
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(60);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(classify.mock.calls).toHaveLength(1);
  });
});

describe("回覆與復原（第 5 步）", () => {
  const press = (t: Awaited<ReturnType<typeof setup>>, data: string) =>
    t.run((i) => i.pressButton("cb-1", data)).then(() => t.drain());

  it("按「復原」先確認：不動 Notion，回覆換成「確定復原」「取消」；取消就回到原本的按鈕（#213）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    const original = t.telegram.edits.at(-1)!;
    expect(original.buttons).toEqual([{ text: "復原", data: "undo:1" }]);
    await press(t, "undo:1");
    expect([...t.cards.cards.values()][0].trashed).toBe(false);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    // 不跳提示：回覆訊息原地改變就是回饋（2026-12-12 按鈕回饋的要求）。
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "" });
    expect(t.telegram.edits.at(-1)).toEqual({
      text: `${original.text}\n要復原〈好用的 MCP server〉嗎？卡片會移到垃圾桶，收件匣頁面還原並標「不自動整理」。`,
      // 「確定復原」「取消」同一列、各占一半，肯定的在左（和「允許｜拒絕」「同意｜拒絕」一致，2026-12-17 使用者決定）。
      buttons: [{ text: "確定復原", data: "undo:ok:1" }, { text: "取消", data: "undo:no:1", sameRow: true }] });
    await press(t, "undo:no:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    expect(t.telegram.edits.at(-1)).toEqual(original);
    expect([...t.cards.cards.values()][0].trashed).toBe(false);
    // 再按一次「復原」、這次確定：才真的復原。
    await press(t, "undo:1");
    await press(t, "undo:ok:1");
    expect([...t.cards.cards.values()][0].trashed).toBe(true);
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    // 按下「確定復原」當下：按鈕原地變成「⏳ 正在復原…」，「取消」收掉；做完再改成「已復原」，按鈕換成「重新整理」（#215）。
    expect(t.telegram.edits.at(-2)).toEqual({ text: expect.stringContaining("要復原〈好用的 MCP server〉嗎？"),
      buttons: [{ text: "⏳ 正在復原…", data: "undo:ok:1" }] });
    expect(t.telegram.edits.at(-1)!.buttons).toEqual([{ text: "重新整理", data: "undo:re:1" }]);
  });

  it("確認畫面裡已復原或過期：按「確定復原」「取消」都照實回答，不動 Notion（#213）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:1");
    t.advance(31 * 86400);
    await press(t, "undo:ok:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("已超過 30 天，Notion 垃圾桶已清空，無法復原。");
    expect([...t.cards.cards.values()][0].trashed).toBe(false);
    await press(t, "undo:no:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    await press(t, "undo:no:99");
    expect(t.telegram.answers.at(-1)!.text).toBe("找不到這次整理的紀錄。");
  });

  it("併入的回覆：確認文字說明會拿掉這次的分享紀錄（#213）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:2");
    expect(t.telegram.edits.at(-1)!.text).toContain("要復原〈好用的 MCP server〉嗎？會拿掉這次的分享紀錄，收件匣頁面還原並標「不自動整理」。");
    expect(t.cards.deleted).toEqual([]);
  });

  it("新卡片按「復原」：卡片移到垃圾桶、收件匣頁面還原並標「不自動整理」，回覆改成已復原、按鈕換成「重新整理」", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    const data = t.telegram.edits.at(-1)!.buttons[0].data;
    await press(t, confirmed(data));
    expect([...t.cards.cards.values()][0].trashed).toBe(true);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
    // 先回應按鈕（不讓按鈕一直轉圈），結果顯示在回覆的編輯（#93）。
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "" });
    expect(t.telegram.edits.at(-1)).toEqual({ buttons: [{ text: "重新整理", data: "undo:re:1" }],
      text: "已存入 Notion 收件匣。\n已復原〈好用的 MCP server〉：卡片已移到垃圾桶，收件匣頁面已還原並標「不自動整理」。" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "undone" });
    // 再按一次（畫面還沒換掉的舊按鈕、連按「確定復原」）：不重做，也不跳提示；回覆重新整理成目前的狀態就是回饋（2026-12-17）。
    const edits = t.telegram.edits.length;
    await press(t, data);
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    await press(t, "undo:ok:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    expect(t.cards.deleted).toEqual([]);
    expect(t.telegram.notified).toEqual([]);
    expect(t.telegram.edits.length).toBeGreaterThanOrEqual(edits);
  });

  it("併入按「復原」：拿掉這次加的分享紀錄，新的收件匣頁面還原並標「不自動整理」，原卡片不動", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    const last = t.telegram.edits.at(-1)!;
    expect(last.text).toBe("已存入 Notion 收件匣。\n已併入原本的卡片〈好用的 MCP server〉（同一個來源再分享）。");
    await press(t, confirmed(last.buttons[0].data));
    expect(t.cards.deleted).toEqual(["block-1"]);
    expect([...t.cards.cards.values()][0].trashed).toBe(false);
    expect(t.notion.pages.get("page-2")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    expect(t.telegram.edits.at(-1)!.text).toContain("已復原");
  });

  it("新卡片之後又併入過：復原新卡片時，併入那次的收件匣頁面也一起還原（2026-12-02 審查 ⑦）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.notion.pages.get("page-2")!.trashed).toBe(true);
    await press(t, "undo:ok:1");
    expect([...t.cards.cards.values()][0].trashed).toBe(true);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect(t.notion.pages.get("page-2")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect(await t.sql("SELECT id, undone_at IS NOT NULL AS undone FROM organized ORDER BY id"))
      .toEqual([{ id: 1, undone: 1 }, { id: 2, undone: 1 }]);
    // 併入那則回覆的「復原」也拿掉了（換成「重新整理」）；再按它不會對已進垃圾桶的卡片刪區塊。
    expect(t.telegram.edits.at(-1)!.buttons).toEqual([{ text: "重新整理", data: "undo:re:2" }]);
    await press(t, "undo:2");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    expect(t.cards.deleted).toEqual([]);
  });

  it("收件匣頁面還沒移到垃圾桶（整理在收尾）時不能復原，收尾後才可以（審查 ⑨）", async () => {
    const t = await setup();
    t.notion.trashFails = 1;
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.notion.pages.get("page-1")!.trashed).toBe(false);
    await t.run((i) => i.pressButton("cb-1", "undo:1"));
    expect(t.telegram.answers.at(-1)!.text).toBe("整理還在收尾，請過一下再按一次。");
    expect([...t.cards.cards.values()][0].trashed).toBe(false);
    t.advance(3600);
    await t.drain();
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    await press(t, "undo:ok:1");
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "undone" });
  });

  it("超過 30 天不能復原；不認得的按鈕不做事", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    const data = t.telegram.edits.at(-1)!.buttons[0].data;
    t.advance(31 * 86400);
    await press(t, data);
    expect(t.telegram.answers.at(-1)!.text).toBe("已超過 30 天，Notion 垃圾桶已清空，無法復原。");
    expect([...t.cards.cards.values()][0].trashed).toBe(false);
    await press(t, "rm:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("這個按鈕已經不能用了。");
  });

  it("先回應按鈕再做 Notion 的復原；途中再按一次沒有作用，不重做也不報錯（#93、#213）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    let open!: () => void;
    t.notion.restoreGate = new Promise((resolve) => { open = resolve; });
    const first = t.run((i) => i.pressButton("cb-1", "undo:ok:1"));
    // 第一次按：Notion 還在處理，按鈕已經回應。
    await vi.waitFor(() => expect(t.telegram.answers).toEqual([{ id: "cb-1", text: "" }]));
    expect(t.telegram.edits.at(-1)!.buttons).toEqual([{ text: "⏳ 正在復原…", data: "undo:ok:1" }]);
    await t.run((i) => i.pressButton("cb-2", "undo:ok:1"));
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-2", text: "" });
    open();
    await first;
    t.notion.restoreGate = null;
    await t.drain();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect(t.telegram.notified).toEqual([]);
    // 做完之後再按（畫面上的按鈕還沒換掉）：一樣不跳提示（2026-12-17 使用者回報連按的情況）。
    await t.run((i) => i.pressButton("cb-3", "undo:ok:1"));
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-3", text: "" });
    expect(t.telegram.notified).toEqual([]);
  });

  it("復原失敗：另發一則訊息說沒有完成，再按一次可以完成（#93）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.notion.restoreFails = 1;
    await press(t, "undo:ok:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    expect(t.telegram.notified).toEqual(["「復原」沒有完成，請稍後再按一次。"]);
    expect(await t.sql("SELECT undone_at FROM organized")).toEqual([{ undone_at: null }]);
    await press(t, "undo:ok:1");
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "undone" });
  });

  it("Notion 限流中：按鈕直接說稍後再按，不呼叫 Notion（#93）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await t.run((i) => i.store.setMeta("notion_pause", t.clock.now + 120));
    await t.run((i) => i.pressButton("cb-1", "undo:1"));
    expect(t.telegram.answers.at(-1)!.text).toBe("Notion 暫時限流，請過幾分鐘再按一次。");
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
  });

  it("內容太少：回覆說明留在收件匣等補充，沒有按鈕", async () => {
    const t = await setup();
    t.model.replies.push(good({ confidence: 0.2 }));
    await t.share("https://example.com/thin");
    await t.drain();
    expect(t.telegram.edits.at(-1)).toEqual({ buttons: [],
      text: "已存入 Notion 收件匣。\n內容太少，沒有整理成卡片：已在收件匣標「待人工補充」。" });
  });

  it("開關關閉時回覆照舊，沒有整理的文字", async () => {
    const t = await setup({ organize: false });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣。"]);
    expect(t.telegram.edits).toEqual([]);
  });
});


/** 預設白名單（#143）：有專門讀法的平台。 */
const DEFAULT_ALLOW = ["youtube.com", "youtu.be", "x.com", "twitter.com", "threads.net", "threads.com", "instagram.com",
  "facebook.com", "fb.watch", "bsky.app"];
const allowSection = (hosts = DEFAULT_ALLOW) => `\n\n白名單（不論被拒絕幾次都不會列入讀不到的網站）： ${hosts.join(" 、 ")}\n`
  + "要加入白名單：/block allow 網域；移出：按下面的按鈕或 /block unallow 網域";
const allowButtons = (hosts = DEFAULT_ALLOW) => hosts.map((h) => ({ text: `移出白名單 ${h}`, data: `unallow:${h}` }));

describe("讀網頁失敗與網域黑名單（#115）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  const fail = (kind: string, status: number | null) => async () =>
    ({ kind: null, skipped: `網頁回應 ${status}`, problem: { kind, status } }) as unknown as Meta;
  const ok = async () => ({ kind: "html", title: "MCP 工具", description: "簡介", body: "正文", author: "", skipped: null }) as Meta;
  const texts = (t: Awaited<ReturnType<typeof setup>>) => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];

  it("明確拒絕（403）且沒有備註與人工補充：不呼叫分類模型，直接標「待人工補充」並說明原因", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.run((i) => { i.fetchMeta = fail("refused", 403); });
    await t.share("https://www.example.com/a");
    await t.drain();
    expect(classify).not.toHaveBeenCalled();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充",
      props: { category: "待補資料", model: "gleaner:網站讀不到" } });
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。\n網站 example.com 擋掉讀取（回應 HTTP 403），沒有整理成卡片："
      + "已在收件匣標「待人工補充」，請在「人工補充」寫標題或重點。");
    expect(await t.sql("SELECT host, refusals, blocked_at FROM domains")).toEqual([{ host: "example.com", refusals: 1, blocked_at: null }]);
  });

  it("明確拒絕但分享時有寫備註：照常交給分類模型", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.run((i) => { i.fetchMeta = fail("refused", 403); });
    await t.share("MCP 工具的介紹文章 https://example.com/a");
    await t.drain();
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("同一個網域連續 3 次明確拒絕就列入黑名單：之後不讀網頁，回覆說明這個網站一直擋掉讀取", async () => {
    const t = await setup();
    const calls: string[] = [];
    await t.run((i) => { i.fetchMeta = async (url) => { calls.push(url); return fail("refused", 403)(); }; });
    for (const path of ["a", "b", "c"]) {
      await t.share(`https://example.com/${path}`);
      await t.drain();
      t.advance(60);
    }
    expect(await t.sql("SELECT refusals, blocked_at FROM domains")).toEqual([{ refusals: 3, blocked_at: START + 120 }]);
    await t.share("https://www.example.com/d");
    await t.drain();
    expect(calls).toHaveLength(3);
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。\n網站 example.com 一直擋掉讀取（最近一次 HTTP 403），這次沒有再讀，"
      + "沒有整理成卡片：已在收件匣標「待人工補充」，請在「人工補充」寫標題或重點。");
  });

  it("中間讀成功一次就從 0 重算；30 天後試讀一次，成功就移出黑名單", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = fail("refused", 403); });
    await t.share("https://example.com/a");
    await t.drain();
    await t.run((i) => { i.fetchMeta = ok; });
    await t.share("https://example.com/b");
    await t.drain();
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    // 直接放一筆 31 天前列入的黑名單，下一次分享會試讀。
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('example.com', 3, 403, ${START - 31 * 86400})`);
    const calls: string[] = [];
    await t.run((i) => { i.fetchMeta = async (url) => { calls.push(url); return ok(); }; });
    await t.share("https://example.com/c");
    await t.drain();
    expect(calls).toEqual(["https://example.com/c"]);
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
  });

  it("暫時性錯誤（503）：先不分類，回覆說明發生什麼事與什麼時候再讀；重試讀到就照常整理", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.run((i) => { i.fetchMeta = fail("transient", 503); });
    await t.share("https://example.com/a");
    await t.drain();
    expect(classify).not.toHaveBeenCalled();
    // START 是台北時間 01/15 16:00，10 分鐘後再讀。
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。\n網站 example.com 暫時連不上（回應 HTTP 503，伺服器錯誤），"
      + "01/15 16:10 再讀一次（第 1／3 次重試）。");
    expect(await t.sql("SELECT classify_state, fetch_retries, classify_attempts FROM sources"))
      .toEqual([{ classify_state: "pending", fetch_retries: 1, classify_attempts: 0 }]);
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    await t.run((i) => { i.fetchMeta = ok; });
    t.advance(600);
    await t.drain();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(t.cards.cards.size).toBe(1);
    expect(await t.sql("SELECT fetch_retries FROM sources")).toEqual([{ fetch_retries: 0 }]);
  });

  it("暫時性錯誤重試 3 次都失敗：轉人工，說明網站一直連不上", async () => {
    const t = await setup();
    const classify = vi.spyOn(t.model, "classify");
    await t.run((i) => { i.fetchMeta = fail("transient", 503); });
    await t.share("https://example.com/a");
    await t.drain();
    for (const wait of [600, 3600, 21600]) {
      t.advance(wait);
      await t.drain();
    }
    expect(classify).not.toHaveBeenCalled();
    expect(t.notion.pages.get("page-1")).toMatchObject({ status: "待人工補充" });
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。\n網站 example.com 一直連不上（最近一次回應 HTTP 503），沒有整理成卡片："
      + "已在收件匣標「待人工補充」，請在「人工補充」寫標題或重點。");
  });

  it("/status 列出黑名單網域，並提示用 /block 管理", async () => {
    const t = await setup();
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('hkepc.com', 3, 403, ${START - 86400})`);
    await t.share("/status");
    await t.drain();
    expect(texts(t).at(-1)).toContain("讀不到的網站（改用 Exa）\n・ hkepc.com （HTTP 403，01/14 起）\n"
      + "＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試\n管理清單：/block");
  });

  it("/block 列出清單，每個網站一個「移除」按鈕；按下就移除並更新同一則訊息", async () => {
    const t = await setup();
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('hkepc.com', 3, 403, ${START - 86400})`);
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('a.com', 3, 503, ${START})`);
    await t.share("/block");
    await t.drain();
    const listed = t.telegram.sent.at(-1)!;
    expect(listed.text).toBe("讀不到的網站（改用 Exa）\n"
      + "・ hkepc.com （HTTP 403，01/14 起）\n・ a.com （HTTP 503，01/15 起）\n＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試\n按下面的按鈕移除。要手動加入：/block 網域" + allowSection());
    // 按鈕帶 ID 與列入時間（#136）。
    const rows = (await t.sql("SELECT rowid AS id, host, blocked_at FROM domains ORDER BY blocked_at"))
      .map((r) => ({ ...r, id: `${r.id}:${r.blocked_at}` }));
    const sentButtons = await t.run((i) => i.replies.buttonsFor(
      i.sql.exec<{ message_id: string }>("SELECT message_id FROM replies ORDER BY rowid DESC LIMIT 1").one().message_id, listed.text));
    expect(sentButtons).toEqual([{ text: "移除 hkepc.com", data: `unblock:${rows[0].id}` }, { text: "移除 a.com", data: `unblock:${rows[1].id}` },
      ...allowButtons()]);
    await t.run((i) => i.pressButton("cb-1", `unblock:${rows[0].id}`));
    await t.drain();
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "已移除 hkepc.com，之後分享會照常讀網頁。" });
    expect(t.telegram.edits.at(-1)).toEqual({ text: "讀不到的網站（改用 Exa）\n"
      + "・ a.com （HTTP 503，01/15 起）\n＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試\n按下面的按鈕移除。要手動加入：/block 網域" + allowSection(),
    buttons: [{ text: "移除 a.com", data: `unblock:${rows[1].id}` }, ...allowButtons()] });
    await t.run((i) => i.pressButton("cb-2", `unblock:${rows[0].id}`));
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-2", text: "這個網站已經不在清單裡了。" });
  });

  it("改寫標題前送出的 /block 清單，按「移除」後也會更新成新的清單", async () => {
    const t = await setup();
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('hkepc.com', 3, 403, ${START})`);
    await t.share("/block");
    await t.drain();
    const [row] = await t.sql("SELECT rowid AS id, blocked_at FROM domains");
    await t.sql(`UPDATE replies SET text = '讀不到的網站（分享時不讀網頁，直接標「待人工補充」；30 天後自動再試）' || substr(text, instr(text, char(10)))
      WHERE message_id IN (SELECT id FROM messages WHERE kind = 'block')`);
    await t.run((i) => i.pressButton("cb-1", `unblock:${row.id}:${row.blocked_at}`));
    await t.drain();
    expect(t.telegram.edits.at(-1)?.text).toBe("讀不到的網站清單是空的。要手動加入：/block 網域" + allowSection());
  });

  it("/block 網域 手動加入；/block remove 網域 手動移除（大小寫不拘，中文「移除」是別名）；清單是空的時說明用法", async () => {
    const t = await setup();
    await t.share("/block");
    await t.drain();
    expect(texts(t).at(-1)).toBe("讀不到的網站清單是空的。要手動加入：/block 網域" + allowSection());
    await t.share("/block https://www.HKEPC.com/27358");
    await t.drain();
    expect(texts(t).at(-1)).toBe("已把 hkepc.com 加入讀不到的網站：之後分享改用 Exa 讀（Exa 也讀不到才標「待人工補充」），30 天後自動再試。");
    expect(await t.sql("SELECT host, blocked_at FROM domains")).toEqual([{ host: "hkepc.com", blocked_at: START }]);
    await t.share("/block remove hkepc.com");
    await t.drain();
    expect(texts(t).at(-1)).toBe("已把 hkepc.com 移出讀不到的網站清單，之後分享會照常讀網頁。");
    await t.share("/block Remove hkepc.com");
    await t.drain();
    expect(texts(t).at(-1)).toBe("讀不到的網站清單裡沒有 hkepc.com 這個網域。");
    await t.share("/block hkepc.com");
    await t.share("/block 移除 hkepc.com");
    await t.drain();
    expect(texts(t).at(-1)).toBe("已把 hkepc.com 移出讀不到的網站清單，之後分享會照常讀網頁。");
    await t.share("/block remove");
    await t.drain();
    expect(texts(t).at(-1)).toBe("用法：/block remove 網域，例如「/block remove hkepc.com」。");
  });

  it("平台官方端點拒絕單則內容（oEmbed 403，例如私人影片）：只轉人工這一則，不計入網域黑名單（#136）", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = async () =>
      ({ kind: null, skipped: "oEmbed 回應 403", problem: { kind: "refused", status: 403, item: true } }) as unknown as Meta; });
    for (const path of ["a", "b", "c"]) {
      await t.share(`https://www.youtube.com/watch?v=${path}`);
      await t.drain();
      t.advance(60);
    }
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    expect(texts(t).at(-1)).toContain("這則內容讀不到（網站 youtube.com 回應 HTTP 403");
  });

  it("沒有真的讀到內容（例如不是 HTML、轉到登入頁）：不算讀成功，不清掉拒絕次數（#136）", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = fail("refused", 403); });
    await t.share("https://example.com/a");
    await t.drain();
    await t.run((i) => { i.fetchMeta = async () => ({ kind: null, title: "", description: "", author: "", skipped: "不是 HTML 網頁",
      finalUrl: "https://example.com/b.pdf" }) as unknown as Meta; });
    await t.share("https://example.com/b.pdf");
    await t.drain();
    expect(await t.sql("SELECT host, refusals FROM domains")).toEqual([{ host: "example.com", refusals: 1 }]);
  });

  it("讀取途中剛用 /block 手動加入：這次讀成功也不會把手動加入的網域刪掉（#136）", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = async () => {
      i.sql.exec(`INSERT INTO domains (host, refusals, last_status, blocked_at, updated_at) VALUES ('example.com', 3, NULL, ${START}, ${START})`);
      return ok();
    }; });
    await t.share("https://example.com/a");
    await t.drain();
    expect(await t.sql("SELECT host, blocked_at FROM domains")).toEqual([{ host: "example.com", blocked_at: START }]);
  });

  it("短網址轉到黑名單裡的網域：當成黑名單處理，不再計一次拒絕、不續期（#136）", async () => {
    const t = await setup();
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('hkepc.com', 3, 403, ${START - 86400})`);
    await t.run((i) => { i.fetchMeta = async () => ({ kind: null, skipped: "網頁回應 403", problem: { kind: "refused", status: 403 },
      finalUrl: "https://www.hkepc.com/27358" }) as unknown as Meta; });
    await t.share("https://bit.ly/abc");
    await t.drain();
    expect(await t.sql("SELECT refusals, blocked_at FROM domains")).toEqual([{ refusals: 3, blocked_at: START - 86400 }]);
    expect(texts(t).at(-1)).toContain("網站 hkepc.com 一直擋掉讀取（");
  });

  it("舊的「移除」按鈕：網域被移除後同一個編號給了別的網域，按舊按鈕不會刪到它（#136）", async () => {
    const t = await setup();
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('a.com', 3, 403, ${START - 86400})`);
    const [old] = await t.run((i) => i.domains.buttons());
    await t.run((i) => i.domains.unblock("a.com"));
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('b.com', 3, 403, ${START})`);
    await t.run((i) => i.pressButton("cb-1", old.data));
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "這個網站已經不在清單裡了。" });
    expect(await t.sql("SELECT host FROM domains")).toEqual([{ host: "b.com" }]);
  });

  it("白名單上的平台（含子網域）一直被拒絕也不列入黑名單，回覆照常說明讀不到（#143）", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = async (url) =>
      ({ kind: null, skipped: "網頁回應 403", problem: { kind: "refused", status: 403 }, finalUrl: url }) as unknown as Meta; });
    for (const path of ["a", "b", "c", "d"]) {
      await t.share(`https://m.facebook.com/${path}`);
      await t.drain();
      t.advance(60);
    }
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    expect(texts(t).at(-1)).toContain("網站 m.facebook.com 擋掉讀取（回應 HTTP 403）");
  });

  it("/block allow 加入白名單（同時移出黑名單）、/block unallow 移出；大小寫不拘，中文別名「允許」「取消允許」（#143）", async () => {
    const t = await setup();
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('hkepc.com', 3, 403, ${START})`);
    await t.share("/block Allow hkepc.com");
    await t.drain();
    expect(texts(t).at(-1)).toBe("已把 hkepc.com 加入白名單：不論被拒絕幾次都不會列入讀不到的網站。");
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    await t.run((i) => { i.fetchMeta = async () => ({ kind: null, skipped: "網頁回應 403", problem: { kind: "refused", status: 403 } }) as unknown as Meta; });
    for (const path of ["a", "b", "c"]) { await t.share(`https://hkepc.com/${path}`); await t.drain(); t.advance(60); }
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    await t.share("/block 取消允許 hkepc.com");
    await t.drain();
    expect(t.telegram.sent.at(-1)!.text).toBe("已把 hkepc.com 移出白名單：之後被拒絕會照常計入讀不到的網站。");
    await t.share("/block unallow hkepc.com");
    await t.drain();
    expect(t.telegram.sent.at(-1)!.text).toBe("白名單裡沒有 hkepc.com 這個網域。");
    await t.share("/block 允許");
    await t.drain();
    expect(t.telegram.sent.at(-1)!.text).toBe("用法：/block allow 網域，例如「/block allow hkepc.com」。");
  });

  it("移出預設的平台會記住，清單與比對都不再算它（#143）", async () => {
    const t = await setup();
    await t.share("/block unallow youtube.com");
    await t.drain();
    expect(texts(t).at(-1)).toBe("已把 youtube.com 移出白名單：之後被拒絕會照常計入讀不到的網站。");
    expect(await t.run((i) => i.domains.allowed("youtube.com"))).toBe(false);
    await t.share("/block");
    await t.drain();
    expect(texts(t).at(-1)).toContain(allowSection(DEFAULT_ALLOW.filter((h) => h !== "youtube.com")));
    await t.share("/block allow youtube.com");
    await t.drain();
    expect(await t.run((i) => i.domains.allowed("youtube.com"))).toBe(true);
  });

  it("/block 白名單上的網域：先不封鎖，附「確定封鎖」按鈕；按下才移出白名單並加入讀不到的網站（#143）", async () => {
    const t = await setup();
    await t.share("/block x.com");
    await t.drain();
    const prompt = texts(t).at(-1)!;
    expect(prompt).toBe("x.com 在白名單上，被拒絕也不會列入讀不到的網站。確定要封鎖的話，按下面的「確定封鎖」：會移出白名單並加入讀不到的網站。");
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
    const buttons = await t.run((i) => i.replies.buttonsFor(
      i.sql.exec<{ message_id: string }>("SELECT message_id FROM replies ORDER BY rowid DESC LIMIT 1").one().message_id, prompt));
    expect(buttons).toEqual([{ text: "確定封鎖 x.com", data: "forceblock:x.com" }]);
    await t.run((i) => i.pressButton("cb-1", "forceblock:x.com"));
    await t.drain();
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "已封鎖 x.com：移出白名單並加入讀不到的網站。" });
    expect(await t.sql("SELECT host, blocked_at FROM domains")).toEqual([{ host: "x.com", blocked_at: START }]);
    expect(await t.run((i) => i.domains.allowed("x.com"))).toBe(false);
    // 提示訊息拿掉按鈕，註明已封鎖。
    expect(t.telegram.edits.at(-1)).toEqual({ text: `${prompt}\n（已確定封鎖）`, buttons: [] });
  });

  it("清單上的「移出白名單」按鈕：移出後清單訊息更新（#143）", async () => {
    const t = await setup();
    await t.share("/block");
    await t.drain();
    await t.run((i) => i.pressButton("cb-1", "unallow:bsky.app"));
    await t.drain();
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "已把 bsky.app 移出白名單。" });
    const rest = DEFAULT_ALLOW.filter((h) => h !== "bsky.app");
    expect(t.telegram.edits.at(-1)).toEqual({ text: "讀不到的網站清單是空的。要手動加入：/block 網域" + allowSection(rest),
      buttons: allowButtons(rest) });
    await t.run((i) => i.pressButton("cb-2", "unallow:bsky.app"));
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-2", text: "白名單裡已經沒有 bsky.app 了。" });
  });

  it("/block 不接受不像網域的輸入（#136）", async () => {
    const t = await setup();
    for (const bad of ["/block -", "/block localhost", "/block a..b"]) {
      await t.share(bad);
      await t.drain();
      expect(texts(t).at(-1)).toContain("看不懂");
    }
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
  });

  it("頁面不存在（404）：轉人工、不計入網域黑名單", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = fail("gone", 404); });
    await t.share("https://example.com/a");
    await t.drain();
    expect(texts(t).at(-1)).toContain("網頁不存在或已刪除（網站 example.com 回應 HTTP 404）");
    expect(await t.sql("SELECT * FROM domains")).toEqual([]);
  });
});

describe("讀不到的網站改用 Exa（#140）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  const refused = async () => ({ kind: null, skipped: "網頁回應 403", problem: { kind: "refused", status: 403 } }) as unknown as Meta;
  const exaPage = (url: string) => ({ ok: true as const, meta: { kind: "exa", title: "Tiny 2.1 開源", description: "", author: "",
    body: "一個能放進軟碟片的 AI 模型。", skipped: null, finalUrl: url } as unknown as import("../src/metadata.ts").PageMeta });
  const texts = (t: Awaited<ReturnType<typeof setup>>) => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];

  it("網站明確拒絕：改向 Exa 拿內容，照常分類與整理，不標待人工補充；網域照樣記一次拒絕", async () => {
    const t = await setup();
    const asked: string[] = [];
    await t.run((i) => { i.fetchMeta = refused; i.exa = async (url) => { asked.push(url); return exaPage(url); }; });
    await t.share("https://www.hkepc.com/27358");
    await t.drain();
    expect(asked).toEqual(["https://www.hkepc.com/27358"]);
    expect(t.cards.cards.size).toBe(1);
    expect(t.notion.pages.get("page-1")!.props.model).not.toBe("gleaner:網站讀不到");
    expect(await t.sql("SELECT host, refusals FROM domains")).toEqual([{ host: "hkepc.com", refusals: 1 }]);
    expect(texts(t).at(-1)).toContain("已整理成卡片");
  });

  it("黑名單上的網域：不直接讀，直接問 Exa", async () => {
    const t = await setup();
    const direct: string[] = [];
    await t.sql(`INSERT INTO domains (host, refusals, last_status, blocked_at) VALUES ('hkepc.com', 3, 403, ${START - 60})`);
    await t.run((i) => { i.fetchMeta = async (url) => { direct.push(url); return refused(); }; i.exa = async (url) => exaPage(url); });
    await t.share("https://www.hkepc.com/27389");
    await t.drain();
    expect(direct).toEqual([]);
    expect(t.cards.cards.size).toBe(1);
  });

  it("沒有設定 Exa：照原本標「待人工補充」", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = refused; i.exa = null; });
    await t.share("https://www.hkepc.com/27358");
    await t.drain();
    expect(t.notion.pages.get("page-1")).toMatchObject({ status: "待人工補充" });
  });

  it("Exa 的 key 失效（401）：這則改標待人工補充、通知一次，6 小時內不再問 Exa；之後恢復", async () => {
    const t = await setup();
    const asked: string[] = [];
    let status = 401;
    await t.run((i) => { i.fetchMeta = refused; i.exa = async (url) => { asked.push(url); return status ? { ok: false, status } : exaPage(url); }; });
    await t.share("https://www.hkepc.com/1");
    await t.drain();
    expect(t.notion.pages.get("page-1")).toMatchObject({ status: "待人工補充" });
    expect(t.telegram.notified.join(" ")).toContain("Exa");
    t.advance(3600);
    await t.share("https://www.hkepc.com/2");
    await t.drain();
    expect(asked).toEqual(["https://www.hkepc.com/1"]);
    status = 0;
    t.advance(6 * 3600);
    await t.share("https://www.hkepc.com/3");
    await t.drain();
    expect(asked).toEqual(["https://www.hkepc.com/1", "https://www.hkepc.com/3"]);
    expect(t.cards.cards.size).toBe(1);
  });

  it("網站暫時連不上（5xx）：先照常重試，不問 Exa；3 次重試都失敗才改向 Exa 拿內容，讀到就照常整理", async () => {
    const t = await setup();
    const asked: string[] = [];
    const transient = async () => ({ kind: null, skipped: "網頁回應 502", problem: { kind: "transient", status: 502 } }) as unknown as Meta;
    await t.run((i) => { i.fetchMeta = transient; i.exa = async (url) => { asked.push(url); return exaPage(url); }; });
    await t.share("https://techapple.com/archives/67333");
    await t.drain();
    expect(asked).toEqual([]);
    expect(await t.sql("SELECT classify_state, fetch_retries FROM sources")).toEqual([{ classify_state: "pending", fetch_retries: 1 }]);
    for (const wait of [600, 3600]) {
      t.advance(wait);
      await t.drain();
    }
    expect(asked).toEqual([]);
    t.advance(21600);
    await t.drain();
    expect(asked).toEqual(["https://techapple.com/archives/67333"]);
    expect(t.cards.cards.size).toBe(1);
    expect(t.notion.pages.get("page-1")!.props.model).not.toBe("gleaner:網站讀不到");
    expect(await t.sql("SELECT fetch_retries, fetch_problem FROM sources")).toEqual([{ fetch_retries: 0, fetch_problem: null }]);
    expect(texts(t).at(-1)).toContain("已整理成卡片");
  });

  it("網站一直連不上、Exa 也讀不到：照原本轉人工，說明網站一直連不上", async () => {
    const t = await setup();
    const transient = async () => ({ kind: null, skipped: "網頁回應 502", problem: { kind: "transient", status: 502 } }) as unknown as Meta;
    await t.run((i) => { i.fetchMeta = transient; i.exa = async () => ({ ok: false, status: 404 }); });
    await t.share("https://techapple.com/archives/67333");
    await t.drain();
    for (const wait of [600, 3600, 21600]) {
      t.advance(wait);
      await t.drain();
    }
    expect(t.notion.pages.get("page-1")).toMatchObject({ status: "待人工補充" });
    expect(texts(t).at(-1)).toContain("網站 techapple.com 一直連不上（最近一次回應 HTTP 502）");
  });

  it("Exa 額度用完（402）同樣暫停；暫時性錯誤（429、5xx）只這一則改標待人工補充，不暫停", async () => {
    const t = await setup();
    const asked: string[] = [];
    const codes = [429, 402];
    await t.run((i) => { i.fetchMeta = refused; i.exa = async (url) => { asked.push(url); return { ok: false, status: codes.shift() ?? 402 }; }; });
    await t.share("https://www.hkepc.com/1");
    await t.drain();
    t.advance(60);
    await t.share("https://www.hkepc.com/2");
    await t.drain();
    t.advance(60);
    await t.share("https://www.hkepc.com/3");
    await t.drain();
    expect(asked).toEqual(["https://www.hkepc.com/1", "https://www.hkepc.com/2"]);
  });
});

describe("YouTube 字幕與 Threads 全文向 Exa 補讀（2026-12-07）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  type Exa = import("../src/platforms/exa.ts").ExaOutcome;
  const exaText = (url: string, body: string): Exa => ({ ok: true, meta: { kind: "exa", title: "", description: "", author: "",
    body, skipped: null, finalUrl: url } as unknown as import("../src/metadata.ts").PageMeta });
  const youtube = async (url: string) => ({ kind: "youtube", title: "MCP 入門", author: "頻道", description: "說明", chapters: [],
    comments: [], seconds: 600, skipped: null, finalUrl: url }) as unknown as Meta;

  it("YouTube 影片：讀完 Data API 再向 Exa 拿字幕，字幕交給分類與整理；用量記一頁", async () => {
    const t = await setup();
    const asked: string[] = [];
    await t.run((i) => { i.fetchMeta = youtube; i.exa = async (url) => { asked.push(url); return exaText(url, "大家好，今天介紹 MCP server 的設定。"); }; });
    await t.share("https://youtu.be/p5bC9gIP3hQ");
    await t.drain();
    expect(asked).toEqual(["https://www.youtube.com/watch?v=p5bC9gIP3hQ"]);
    expect(t.writer.calls[0].page).toContain("影片字幕（節錄，經 Exa 取得）：大家好，今天介紹 MCP server 的設定。");
    expect(await t.run((i) => i.governor.exaPages())).toBe(1);
  });

  it("Threads 貼文：og 標籤只有開頭時，換成 Exa 的全文", async () => {
    const t = await setup();
    const post = "https://www.threads.com/@akiraxtwo/post/DgmCdxHkuhp";
    await t.run((i) => {
      i.fetchMeta = async () => ({ kind: "threads", title: "", author: "Akira (@akiraxtwo)", description: "開頭…", skipped: null, finalUrl: post }) as unknown as Meta;
      i.exa = async (url) => exaText(url, "開頭之後的完整內容：這個 Skill 可以自動整理收件匣。");
    });
    await t.share(post);
    await t.drain();
    expect(t.writer.calls[0].page).toContain("貼文內容：開頭之後的完整內容：這個 Skill 可以自動整理收件匣。");
  });

  it("Exa 讀不到、暫停中或沒有設定：照原本的內容分類與整理，不轉人工", async () => {
    for (const exa of [async () => ({ ok: false, status: 404 }) as Exa, null]) {
      const t = await setup();
      await t.run((i) => { i.fetchMeta = youtube; i.exa = exa; });
      await t.share("https://youtu.be/p5bC9gIP3hQ");
      await t.drain();
      expect(t.cards.cards.size).toBe(1);
      expect(t.writer.calls[0].page).not.toContain("影片字幕");
    }
    const t = await setup();
    const asked: string[] = [];
    await t.run((i) => { i.fetchMeta = youtube; i.exa = async (url) => { asked.push(url); return { ok: false, status: 402 }; }; });
    await t.share("https://youtu.be/p5bC9gIP3hQ");
    await t.drain();
    t.advance(60);
    await t.share("https://youtu.be/agL7gb_aFEQ");
    await t.drain();
    expect(asked).toEqual(["https://www.youtube.com/watch?v=p5bC9gIP3hQ"]);
    expect(t.cards.cards.size).toBe(2);
  });

  it("一般網頁讀得到時不問 Exa", async () => {
    const t = await setup();
    const asked: string[] = [];
    await t.run((i) => { i.exa = async (url) => { asked.push(url); return exaText(url, "x"); }; });
    await t.share("https://example.com/tool");
    await t.drain();
    expect(asked).toEqual([]);
  });
});

describe("沒有字幕的 YouTube 影片請 Gemini 看影片（ADR 0009 Q53）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  type Gemini = import("../src/platforms/gemini.ts").GeminiVideoOutcome;
  const youtube = async (url: string) => ({ kind: "youtube", title: "學 AI 遊戲", author: "Mia", description: "說明", chapters: [],
    comments: [], seconds: 890, skipped: null, finalUrl: url }) as unknown as Meta;
  const notes = (): Extract<Gemini, { ok: true }> => ({ ok: true, notes: "* 10:20 程式是 Claude Fable 5.2 寫的\n* 12:34 「Token 有七八亿个」",
    model: "gemini-3.8-flash", inputTokens: 90000, outputTokens: 2000 });

  it("Exa 沒拿到字幕：Gemini 的重點交給分類與整理、寫進收件匣頁面；只送 watch 網址；用量記一支", async () => {
    const t = await setup();
    const asked: string[] = [];
    const prompts: string[] = [];
    const appended: unknown[] = [];
    const classify = t.model.classify.bind(t.model);
    t.model.classify = async (prompt) => { prompts.push(prompt.user); return classify(prompt); };
    Object.assign(t.notion, { appendBlocks: async (_page: string, blocks: unknown[]) => { appended.push(...blocks); } });
    await t.run((i) => {
      i.fetchMeta = youtube;
      i.exa = async () => ({ ok: false, status: 404 });
      i.gemini = async (url) => { asked.push(url); return notes(); };
    });
    await t.share("看這支 https://youtu.be/bp5VQw9FAGw");
    await t.drain();
    expect(asked).toEqual(["https://www.youtube.com/watch?v=bp5VQw9FAGw"]);
    expect(prompts[0]).toContain("程式是 Claude Fable 5.2 寫的");
    expect(t.writer.calls[0].page).toContain("影片重點（Gemini 看影片整理");
    expect(t.writer.calls[0].page).toContain("「Token 有七八亿个」");
    expect(JSON.stringify(appended)).toContain("Claude Fable 5.2");
    expect(await t.run((i) => i.governor.geminiVideos())).toBe(1);
  });

  it("已經有字幕、不是 YouTube 或沒有設定時不呼叫 Gemini", async () => {
    const asked: string[] = [];
    const exaCaptions = async (url: string) => ({ ok: true, meta: { kind: "exa", title: "", description: "", author: "",
      body: "大家好，今天介紹 MCP server 的設定。", skipped: null, finalUrl: url } }) as import("../src/platforms/exa.ts").ExaOutcome;
    const t = await setup();
    await t.run((i) => { i.fetchMeta = youtube; i.exa = exaCaptions; i.gemini = async (url) => { asked.push(url); return notes(); }; });
    await t.share("https://youtu.be/p5bC9gIP3hQ");
    await t.drain();
    await t.share("https://example.com/tool");
    await t.drain();
    expect(asked).toEqual([]);
    const off = await setup();
    await off.run((i) => { i.fetchMeta = youtube; i.gemini = null; });
    await off.share("https://youtu.be/bp5VQw9FAGw");
    await off.drain();
    expect(off.cards.cards.size).toBe(1);
    expect(off.writer.calls[0].page).not.toContain("影片重點");
  });

  const M = { flash: "gemini-3.8-flash", hydrogen: "gemini-4-hydrogen", lite35: "gemini-3.5-flash-lite", lite31: "gemini-3.1-flash-lite" };
  const fail = (status: number, quota?: "day" | "minute"): Gemini => ({ ok: false, status, ...(quota ? { quota } : {}) });
  /** 依序回傳 replies 的假 Gemini，記下問了哪個模型。 */
  const scripted = (replies: Gemini[]) => {
    const asked: string[] = [];
    return { asked, gemini: async (_url: string, model: string) => { asked.push(model); return replies.shift() ?? notes(); } };
  };

  it("key 失效（401）暫停並通知；影片不能讀（400）不換模型：都照說明與章節整理", async () => {
    const t = await setup();
    const g = scripted([fail(400), fail(401)]);
    await t.run((i) => { i.fetchMeta = youtube; i.gemini = g.gemini; });
    for (const id of ["aaaaaaaaaa1", "aaaaaaaaaa2", "aaaaaaaaaa3"]) {
      await t.share(`https://youtu.be/${id}`);
      await t.drain();
      t.advance(60);
    }
    expect(g.asked).toEqual([M.flash, M.flash]);
    expect(t.cards.cards.size).toBe(3);
    expect(t.writer.calls.every((c) => !c.page.includes("影片重點"))).toBe(true);
    expect(t.telegram.notified.join(" ")).toContain("Gemini API key");
    expect(await t.run((i) => i.governor.geminiVideos())).toBe(0);
  });

  it("3.8 Flash 當天額度用完改用 Hydrogen；兩個都沒拿到就等，不用 Lite，期間其他分享照常整理；額度恢復後交回 3.8 Flash", async () => {
    const t = await setup();
    const g = scripted([fail(429, "day"), fail(503), fail(429, "day"), fail(503)]);
    await t.run((i) => { i.fetchMeta = youtube; i.gemini = g.gemini; });
    await t.share("https://youtu.be/bp5VQw9FAGw");
    await t.drain();
    expect(g.asked).toEqual([M.flash, M.hydrogen]);
    expect(t.cards.cards.size).toBe(0);
    expect(t.model.replies).toEqual([]);
    expect(t.telegram.edits.map((e) => e.text).join(" ")).toContain("正在請 Gemini 看影片");
    // 等額度期間，其他分享不受影響。
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    t.advance(30 * 60);
    await t.drain();
    expect(g.asked).toEqual([M.flash, M.hydrogen, M.flash, M.hydrogen]);
    expect(t.cards.cards.size).toBe(1);
    t.advance(30 * 60);
    await t.drain();
    expect(g.asked).toEqual([M.flash, M.hydrogen, M.flash, M.hydrogen, M.flash]);
    expect(t.cards.cards.size).toBe(2);
    expect(t.writer.calls.at(-1)!.page).toContain("影片重點（Gemini 看影片整理");
    expect(await t.run((i) => i.governor.geminiVideos())).toBe(1);
  });

  it("3.8 Flash 每分鐘額度用完：1 分鐘後再試，不改用 Hydrogen；當天額度用完時 Hydrogen 拿到就用", async () => {
    const t = await setup();
    const g = scripted([fail(429, "minute"), fail(429, "day"), { ...notes(), model: M.hydrogen }]);
    await t.run((i) => { i.fetchMeta = youtube; i.gemini = g.gemini; });
    await t.share("https://youtu.be/bp5VQw9FAGw");
    await t.drain();
    expect(g.asked).toEqual([M.flash]);
    t.advance(60);
    await t.drain();
    expect(g.asked).toEqual([M.flash, M.flash, M.hydrogen]);
    expect(t.writer.calls[0].page).toContain("Claude Fable 5.2");
  });

  it("3.8 Flash 一直出錯（不是額度）：重試 3 次，最後一次加上 3.5、3.1 Flash Lite", async () => {
    const t = await setup();
    const g = scripted([fail(503), fail(0), fail(503), fail(503), fail(0), fail(503), fail(503), { ...notes(), model: M.lite31 }]);
    const spy = vi.spyOn(console, "log");
    await t.run((i) => { i.fetchMeta = youtube; i.gemini = g.gemini; });
    await t.share("https://youtu.be/bp5VQw9FAGw");
    await t.drain();
    t.advance(10 * 60);
    await t.drain();
    expect(t.cards.cards.size).toBe(0);
    t.advance(30 * 60);
    await t.drain();
    expect(g.asked).toEqual([M.flash, M.hydrogen, M.flash, M.hydrogen, M.flash, M.hydrogen, M.lite35, M.lite31]);
    expect(t.cards.cards.size).toBe(1);
    // 紀錄要看得出兩個模型各回什麼狀態碼（0 是逾時或連不上）、最後用哪個模型；不記影片網址。
    const lines = spy.mock.calls.map((c) => String(c[0]));
    spy.mockRestore();
    expect(lines.filter((l) => /video_(retry|read)/u.test(l)).map((l) => l.replace(/^.*\[INFO\] /u, ""))).toEqual([
      "video_retry attempt=1 primary=503 backup=0", "video_retry attempt=2 primary=503 backup=503", `video_read model=${M.lite31}`]);
    expect(lines.join("\n")).not.toContain("bp5VQw9FAGw");
    expect(t.writer.calls[0].page).toContain("影片重點");
  });

  it("有通道時：看影片交給專用通道，Claude 的通道照常處理其他分享", async () => {
    const t = await setup({ lanes: 3 });
    const video: Array<{ key: string; lane: number }> = [];
    const g = scripted([]);
    await t.run((i) => {
      i.fetchMeta = youtube;
      i.gemini = g.gemini;
      i.videoClient = { start: async (job) => { video.push(job); } };
      i.setMeta("lane_done_at", START);
    });
    await t.share("https://youtu.be/bp5VQw9FAGw");
    await t.drain();
    await t.stub.runJob(t.starts[0].key, t.starts[0].lane);
    await t.drain();
    // 分類發現要看影片：排進看影片的佇列、交給專用通道，不佔 Claude 的通道。
    expect(video).toHaveLength(1);
    expect(t.model.replies).toEqual([]);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.starts.at(-1)!.key).not.toBe(video[0].key);
    await t.stub.runJob(video[0].key, video[0].lane);
    expect(g.asked).toEqual([M.flash]);
    await t.drain();
    expect(t.starts.filter((s) => s.key === video[0].key)).toHaveLength(2);
  });

  it("拿掉 GEMINI_API_KEY 後，還在排隊的影片不再等，照說明與章節整理", async () => {
    const t = await setup({ lanes: 3 });
    const video: Array<{ key: string; lane: number }> = [];
    await t.run((i) => {
      i.fetchMeta = youtube;
      i.gemini = scripted([]).gemini;
      i.videoClient = { start: async (job) => { video.push(job); } };
      i.setMeta("lane_done_at", START);
    });
    await t.share("https://youtu.be/bp5VQw9FAGw");
    await t.drain();
    await t.stub.runJob(t.starts[0].key, t.starts[0].lane);
    await t.run((i) => { i.gemini = null; i.videoClient = null; });
    await t.drain();
    expect(await t.sql("SELECT video_state AS v, video_notes AS n FROM sources")).toEqual([{ v: "done", n: null }]);
    for (let round = 0; round < 3 && !t.cards.cards.size; round++) {
      await Promise.all(t.starts.slice(1).map((s) => t.stub.runJob(s.key, s.lane)));
      await t.drain();
    }
    expect(t.cards.cards.size).toBe(1);
  });
});

describe("各 API key 失效時降級並通知（#140）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;

  it("YouTube Data API 失敗：照常改用 oEmbed，並通知一次 key 可能失效或額度用完", async () => {
    const t = await setup();
    await t.run((i) => { i.fetchMeta = async () => ({ kind: "oembed", title: "影片", description: "", author: "頻道", skipped: null,
      youtubeStatus: 403 }) as unknown as Meta; });
    await t.share("https://youtu.be/abc");
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(t.telegram.notified.join(" ")).toContain("YouTube Data API");
  });

  it("寫卡片時 Claude key 失效（401）：暫停付費模型、不算失敗次數，和額度用完一樣之後再試", async () => {
    const t = await setup();
    t.writer.drafts.push(new ApiError("model_error", 401));
    await t.share("https://example.com/tool");
    await t.drain();
    expect((await organizeState(t))[0]).toMatchObject({ state: "pending", attempts: 0 });
    expect(await t.run((i) => i.store.meta("claude_auth"))).toBe(401);
    expect(t.telegram.notified.join(" ")).toContain("Claude API key");
    t.advance(6 * 3600 + 60);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
  });
});

describe("X 長文與文章只讀到開頭（2026-12-06 使用者決定）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  const X_URL = "https://x.com/poteto/status/2116576229319233596";
  const xMeta = (incomplete: string | null = "X 長文只讀到開頭") => async () => ({ kind: "x_post", title: "", description: "長文的開頭",
    author: "P @p", ...(incomplete ? { incomplete } : {}), skipped: null, finalUrl: X_URL }) as unknown as Meta;
  const NOTE = "但 X 長文／文章只讀到開頭：收件匣先保留並標「待人工補充」，請在「人工補充」貼上原文，貼好後把連結再傳一次給我（或執行 /gleaner-organize），就會併進卡片。";
  const texts = (t: Awaited<ReturnType<typeof setup>>) => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];
  const xSetup = async (options: { organize?: boolean } = {}, incomplete: string | null = "X 長文只讀到開頭") => {
    const t = await setup(options);
    await t.run((i) => { i.fetchMeta = xMeta(incomplete); });
    return t;
  };

  it("照常建立卡片（用讀得到的部分），收件匣頁面不刪、標「待人工補充」；回覆提醒貼上原文並附復原按鈕", async () => {
    const t = await xSetup();
    await t.share(X_URL);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(t.writer.calls[0].page).toContain("原文不完整：X 長文只讀到開頭");
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "incomplete" });
    expect(t.telegram.edits.at(-1)).toMatchObject({ text: `已存入 Notion 收件匣。\n已整理成卡片〈好用的 MCP server〉，${NOTE}`,
      buttons: [{ text: "復原" }] });
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
  });

  it("補人工補充之前再分享：分享紀錄併進同一張卡片，收件匣頁面仍保留、仍提醒", async () => {
    const t = await xSetup();
    await t.share(X_URL);
    await t.drain();
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(t.writer.calls).toHaveLength(1);
    expect(t.cards.cards.size).toBe(1);
    const [card] = [...t.cards.cards.values()];
    expect(card.shares).toHaveLength(1);
    expect(card.supplements).toBeUndefined();
    expect(t.notion.pages.size).toBe(1);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect(texts(t)).toContain(`已存入 Notion 收件匣。\n已併入原本的卡片〈好用的 MCP server〉（同一個來源再分享），${NOTE}`);
  });

  it("補了人工補充之後再整理：用同一個來源 Key 併進既有卡片（原文加在卡片裡），再刪收件匣頁面", async () => {
    const t = await xSetup();
    await t.share(X_URL);
    await t.drain();
    t.notion.pages.get("page-1")!.supplement = "這是長文的原文全文";
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(t.writer.calls).toHaveLength(1);
    expect(t.cards.cards.size).toBe(1);
    const [card] = [...t.cards.cards.values()];
    expect(card.supplements).toEqual(["這是長文的原文全文"]);
    expect(card.shares).toHaveLength(1);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect((await organizeState(t))[0]).toMatchObject({ state: "done" });
    const rows = await t.sql("SELECT action, inbox_page_id, added_blocks FROM organized ORDER BY id");
    expect(rows.map((r) => r.action)).toEqual(["new", "merge", "merge"]);
    expect(rows[2].added_blocks).toBe(JSON.stringify(["supplement-1-heading", "supplement-1-text"]));
    // 之後再分享：收件匣開新頁，照一般規則併入並刪頁面，不再提醒。
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(t.notion.pages.get("page-2")!.trashed).toBe(true);
    expect([...t.cards.cards.values()][0].supplements).toHaveLength(1);
    expect(texts(t).at(-1)).not.toContain("只讀到開頭");
  });

  it("併入原文後按「復原」：拿掉加上的原文，收件匣頁面還原並標「不自動整理」", async () => {
    const t = await xSetup();
    await t.share(X_URL);
    await t.drain();
    t.notion.pages.get("page-1")!.supplement = "原文";
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    const [last] = await t.sql("SELECT id FROM organized ORDER BY id DESC LIMIT 1");
    expect(await t.run((i) => i.organize.undo(Number(last.id)))).toContain("已復原");
    expect(t.cards.deleted).toEqual(["supplement-1-heading", "supplement-1-text"]);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
  });

  it("標「待人工補充」失敗：重試時只補標，不刪收件匣頁面、不重建卡片", async () => {
    const t = await xSetup();
    t.notion.needsInfoFails = 1;
    await t.share(X_URL);
    for (let i = 0; i < 3; i++) { await t.drain(); t.advance(3600); }
    expect(t.writer.calls).toHaveLength(1);
    expect(t.cards.cards.size).toBe(1);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "incomplete" });
  });

  it("讀到全文的 X 貼文照一般流程：整理後刪收件匣頁面，不提醒", async () => {
    const t = await xSetup({}, null);
    await t.share(X_URL);
    await t.drain();
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(texts(t).join("\n")).not.toContain("只讀到開頭");
  });

  it("自動整理關閉：不建卡片，收件匣標「待人工補充」，回覆提醒貼上原文", async () => {
    const t = await xSetup({ organize: false });
    await t.share(X_URL);
    await t.drain();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect(texts(t).at(-1)).toBe("已存入 Notion 收件匣。\nX 長文／文章只讀到開頭，或貼文還沒講完：已在收件匣標「待人工補充」，請在「人工補充」貼上原文或後續內容，貼好後把連結再傳一次給我（或執行 /gleaner-organize），就會併進卡片；不用補的話，刪掉收件匣那一頁就好。");
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
  });

  it("自動整理關閉、X 貼文讀到全文：回覆照舊，不提醒、不改 Status", async () => {
    const t = await xSetup({ organize: false }, null);
    await t.share(X_URL);
    await t.drain();
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣。"]);
    expect(t.telegram.edits).toEqual([]);
    expect(t.notion.pages.get("page-1")!.status).toBe("待整理");
  });
});

describe("貼文看起來沒講完、接不到後續（#336，2026-12-27 使用者決定）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  const THREADS = "https://www.threads.com/@someone/post/DExample1";
  const X_URL = "https://x.com/poteto/status/2116576229319233596";
  const NOTE = "這則貼文看起來還沒講完，後續可能在下一則或留言：";
  const HOW = "請在「人工補充」貼上後續內容，貼好後把連結再傳一次給我（或執行 /gleaner-organize），就會併進卡片；不用補的話，刪掉收件匣那一頁就好。";
  const texts = (t: Awaited<ReturnType<typeof setup>>) => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];
  const postSetup = async (results: Array<Record<string, unknown>>, options: { organize?: boolean } = {}) => {
    const t = await setup(options);
    const reads: string[] = [];
    await t.run((i) => {
      i.fetchMeta = async (url) => {
        reads.push(url);
        return { kind: "threads", title: "", author: "S @someone", description: "這篇整理入門方式👇", skipped: null, finalUrl: url,
          ...(results.length > 1 ? results.shift()! : results[0]) } as unknown as Meta;
      };
    });
    return { ...t, reads };
  };

  it("照常建立卡片，收件匣頁面留著標「待人工補充」，回覆說明怎麼補或不補", async () => {
    const t = await postSetup([{}]);
    await t.share(THREADS);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect(t.writer.calls[0].page).toContain("原文不完整：貼文看起來沒講完");
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect(t.telegram.edits.at(-1)).toMatchObject({
      text: `已存入 Notion 收件匣。\n已整理成卡片〈好用的 MCP server〉，但${NOTE}收件匣先保留並標「待人工補充」，${HOW}`, buttons: [{ text: "復原" }] });
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
  });

  it("補了後續再分享：併進同一張卡片、刪收件匣頁面，不重讀、不再提醒", async () => {
    const t = await postSetup([{}]);
    await t.share(THREADS);
    await t.drain();
    t.notion.pages.get("page-1")!.supplement = "第二則的內容";
    t.advance(86400);
    await t.share(THREADS);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect([...t.cards.cards.values()][0]).toMatchObject({ supplements: ["第二則的內容"], supplementHeadings: ["人工補充"] });
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(t.reads).toHaveLength(1);
    expect(texts(t).at(-1)).not.toContain("還沒講完");
  });

  it.each([["IG", "https://www.instagram.com/p/DExample1/", { kind: "instagram" }],
    ["Facebook（文字只在標題）", "https://www.facebook.com/someone/videos/1/", { kind: "facebook", title: "這篇整理入門方式👇", description: "" }]])(
    "%s：沒講完時提醒，補上後併進同一張卡片；已經講完的不提醒", async (_name, link, meta) => {
    const t = await postSetup([meta]);
    await t.share(link);
    await t.drain();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect(texts(t).at(-1)).toContain(NOTE);
    t.notion.pages.get("page-1")!.supplement = "後續內容";
    t.advance(86400);
    await t.share(link);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect([...t.cards.cards.values()][0].supplements).toEqual(["後續內容"]);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    const done = await postSetup([{ ...meta, title: "", description: "一般貼文，講完了。" }]);
    await done.share(link);
    await done.drain();
    expect(done.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(texts(done).join("\n")).not.toContain("還沒講完");
  });

  it.each([["Threads 重讀還是沒有後續", "threads", THREADS, 2], ["IG 不重讀", "instagram", "https://www.instagram.com/p/DExample1/", 1]])(
    "沒補就再分享（%s）：不把同一段文字當成後續加進卡片，頁面照舊保留", async (_name, kind, link, reads) => {
    const t = await postSetup([{ kind }]);
    await t.share(link);
    await t.drain();
    t.advance(86400);
    await t.share(link);
    await t.drain();
    expect(t.reads).toHaveLength(reads);
    expect([...t.cards.cards.values()][0].supplements).toBeUndefined();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
  });

  it("使用者刪掉收件匣頁面（不補）再分享：併進原本的卡片，不再提醒", async () => {
    const t = await postSetup([{}]);
    await t.share(THREADS);
    await t.drain();
    t.notion.pages.get("page-1")!.trashed = true;
    t.advance(86400);
    await t.share(THREADS);
    await t.drain();
    expect(t.cards.cards.size).toBe(1);
    expect([...t.notion.pages.values()].every((p) => p.trashed)).toBe(true);
    expect(texts(t).at(-1)).not.toContain("還沒講完");
  });

  it.each([["X", "x_post", X_URL], ["Bluesky", "bluesky", "https://bsky.app/profile/someone.bsky.social/post/3n3fbpqxoj227"],
    ["Threads", "threads", THREADS]])(
    "%s 收件時沒接到整串、再分享時接到了：整串加進卡片；還是沒接到就照舊保留", async (_name, kind, link) => {
    const x = { kind };
    const t = await postSetup([x, x, { ...x, thread: { before: ["第一則"], after: ["第三則"], omitted: 0 } }]);
    await t.share(link);
    await t.drain();
    t.advance(86400);
    await t.share(link);
    await t.drain();
    expect([...t.cards.cards.values()][0].supplements).toBeUndefined();
    t.advance(86400);
    await t.share(link);
    await t.drain();
    expect([...t.cards.cards.values()][0].supplements).toEqual(["第一則\n\n這篇整理入門方式👇\n\n第三則"]);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
  });

  it("講完的貼文照一般流程，不提醒", async () => {
    const t = await postSetup([{ description: "一般貼文，講完了。" }]);
    await t.share(THREADS);
    await t.drain();
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect(texts(t).join("\n")).not.toContain("還沒講完");
  });

  it("自動整理關閉：不建卡片，標「待人工補充」並提醒；講完的貼文回覆照舊", async () => {
    const t = await postSetup([{}], { organize: false });
    await t.share(THREADS);
    await t.drain();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect(texts(t).at(-1)).toBe(`已存入 Notion 收件匣。\n${NOTE}已在收件匣標「待人工補充」，${HOW}`);
    expect(await t.sql("SELECT state FROM replies")).toEqual([{ state: "done" }]);
    const done = await postSetup([{ description: "講完了。" }], { organize: false });
    await done.share(THREADS);
    await done.drain();
    expect(texts(done)).toEqual(["已存入 Notion 收件匣。"]);
  });
});

describe("重讀只讀到開頭的 X 長文與文章（#169，2026-12-13 使用者決定）", () => {
  type Meta = Awaited<ReturnType<import("../src/inbox-do.ts").InboxDO["fetchMeta"]>>;
  const X_URL = "https://x.com/poteto/status/2116576229319233596";
  const texts = (t: Awaited<ReturnType<typeof setup>>) => [...t.telegram.sent.map((s) => s.text), ...t.telegram.edits.map((e) => e.text)];
  /** 依序回傳的讀取結果：null 是只讀到開頭，其他是讀到的全文（article 時放在 body）。 */
  const xSetup = async (results: Array<string | { body: string } | null>) => {
    const t = await setup();
    const reads: string[] = [];
    await t.run((i) => {
      i.fetchMeta = async (url) => {
        reads.push(url);
        const r = results.length > 1 ? results.shift()! : results[0];
        return { kind: "x_post", title: "", description: typeof r === "string" ? r : "長文的開頭", author: "P @p",
          ...(r === null ? { incomplete: "X 長文只讀到開頭" } : {}), ...(r && typeof r === "object" ? r : {}),
          skipped: null, finalUrl: url } as unknown as Meta;
      };
    });
    return { ...t, reads };
  };
  const card = (t: Awaited<ReturnType<typeof setup>>) => [...t.cards.cards.values()][0];

  it("再分享時重讀到全文：全文加在卡片最後（標題「全文」），收件匣頁面刪除，回覆不再提醒貼原文", async () => {
    const t = await xSetup([null, "長文的全文"]);
    await t.share(X_URL);
    await t.drain();
    expect(t.reads).toHaveLength(1);
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(t.reads).toHaveLength(2);
    expect(t.writer.calls).toHaveLength(1);
    expect(card(t)).toMatchObject({ supplements: ["長文的全文"], supplementHeadings: ["全文"] });
    expect(card(t).shares).toHaveLength(1);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
    expect((await organizeState(t))[0]).toMatchObject({ state: "done" });
    const rows = await t.sql("SELECT action, card FROM organized ORDER BY id");
    expect(JSON.parse(String(rows.at(-1)!.card))).toMatchObject({ supplemented: true, reread: true });
    expect(texts(t).at(-1)).not.toContain("只讀到開頭");
  });

  it("X 文章重讀到正文：加進卡片的是正文", async () => {
    const t = await xSetup([null, { body: "文章正文" }]);
    await t.share(X_URL);
    await t.drain();
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(card(t).supplements).toEqual(["文章正文"]);
  });

  it("再分享時還是只讀到開頭：照舊保留頁面、標「待人工補充」，不加任何東西進卡片", async () => {
    const t = await xSetup([null]);
    await t.share(X_URL);
    await t.drain();
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(t.reads).toHaveLength(2);
    expect(card(t).supplements).toBeUndefined();
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "待人工補充" });
    expect((await organizeState(t))[0]).toMatchObject({ state: "skipped", reason: "incomplete" });
  });

  it("使用者貼了人工補充：用人工補充，不重讀", async () => {
    const t = await xSetup([null, "不該用到的全文"]);
    await t.share(X_URL);
    await t.drain();
    t.notion.pages.get("page-1")!.supplement = "使用者貼的原文";
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    expect(t.reads).toHaveLength(1);
    expect(card(t)).toMatchObject({ supplements: ["使用者貼的原文"], supplementHeadings: ["人工補充"] });
  });

  it("重讀的全文加進卡片後按「復原」：拿掉全文，收件匣頁面還原", async () => {
    const t = await xSetup([null, "長文的全文"]);
    await t.share(X_URL);
    await t.drain();
    t.advance(86400);
    await t.share(X_URL);
    await t.drain();
    const [last] = await t.sql("SELECT id FROM organized ORDER BY id DESC LIMIT 1");
    expect(await t.run((i) => i.organize.undo(Number(last.id)))).toContain("已復原");
    expect(t.cards.deleted).toEqual(["supplement-1-heading", "supplement-1-text"]);
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: false, status: "不自動整理" });
  });

  it("部署後補齊一次：等人工補充的來源排入整理（每則間隔 60 秒），重讀到全文就加進卡片；只做一次", async () => {
    const t = await xSetup([null, null, "第一則全文", "第二則全文"]);
    const OTHER = "https://x.com/poteto/status/2116576229319233597";
    await t.share(X_URL);
    await t.drain();
    await t.share(OTHER);
    await t.drain();
    expect(t.cards.cards.size).toBe(2);
    expect((await organizeState(t)).map((r) => r.reason)).toEqual(["incomplete", "incomplete"]);
    // 測試的 InboxDO 建立時還沒有來源（已經記下做過）：清掉紀錄，模擬部署後第一次啟動。
    await t.sql("DELETE FROM meta WHERE key = 'organize_reread_sweep'");
    expect(await t.run(async (i) => {
      const n = i.organize.sweepIncomplete();
      await i.schedule.scheduleAt(i.clock());
      return n;
    })).toBe(2);
    const due = await t.sql("SELECT organize_next_at AS at FROM sources ORDER BY organize_next_at");
    expect(Number(due[1].at) - Number(due[0].at)).toBe(60);
    for (let i = 0; i < 3; i++) { await t.drain(); t.advance(61); }
    expect([...t.cards.cards.values()].flatMap((c) => c.supplements ?? []).sort()).toEqual(["第一則全文", "第二則全文"]);
    expect([...t.notion.pages.values()].every((p) => p.trashed)).toBe(true);
    expect(await t.run((i) => i.organize.sweepIncomplete())).toBe(0);
  });

  it("部署後補讀一次：因 404 轉人工的 X 貼文重新讀取並整理成卡片；其他網站、頁面已不在的不動；只做一次", async () => {
    const t = await setup();
    const gone = (host: string) => ({ kind: null, title: "", description: "", author: "", skipped: "oEmbed 回應 404",
      problem: { kind: "gone", status: 404, item: true, host } }) as unknown as Meta;
    await t.run((i) => { i.fetchMeta = async (url) => gone(new URL(url).hostname); });
    const urls = ["https://x.com/a/status/2136199710880993294/video/1", "https://x.com/b/status/2116576229319233597/photo/1",
      "https://x.com/c/status/2131383369913274398", "https://www.youtube.com/watch?v=gone"];
    for (const url of urls) { await t.share(url); await t.drain(); }
    expect((await organizeState(t)).map((r) => r.reason)).toEqual(Array(4).fill("needs_info"));
    expect(t.cards.cards.size).toBe(0);
    // 第三則使用者已經自己處理掉（收件匣頁面在垃圾桶）。
    t.notion.pages.get("page-3")!.trashed = true;
    const read: string[] = [];
    await t.run((i) => { i.fetchMeta = async (url) => {
      read.push(url);
      return { kind: "x_post", title: "", description: "貼文全文", author: "作者 @a", skipped: null } as unknown as Meta;
    }; });
    const classify = vi.spyOn(t.model, "classify");
    await t.sql("DELETE FROM meta WHERE key = 'x_gone_reread_sweep'");
    expect(await t.run(async (i) => {
      const n = i.organize.sweepGoneX();
      await i.schedule.scheduleAt(i.clock());
      return n;
    })).toBe(3);
    const due = await t.sql("SELECT classify_next_at AS at FROM sources WHERE classify_state = 'pending' ORDER BY classify_next_at");
    expect(due.map((r) => Number(r.at) - Number(due[0].at))).toEqual([0, 60, 120]);
    for (let i = 0; i < 4; i++) { await t.drain(); t.advance(61); }
    expect(read.sort()).toEqual(urls.slice(0, 2).sort());
    // 讀到內容的兩則才呼叫模型；頁面不在的那則不呼叫。
    expect(classify).toHaveBeenCalledTimes(2);
    expect(t.cards.cards.size).toBe(2);
    expect(["page-1", "page-2"].every((p) => t.notion.pages.get(p)!.trashed)).toBe(true);
    // YouTube 那則照舊等人工補充；頁面不在的那則不再處理。
    expect(await t.sql("SELECT organize_reason AS r FROM sources WHERE canonical LIKE '%youtube%'")).toEqual([{ r: "needs_info" }]);
    expect(await t.sql("SELECT classify_reason AS r FROM sources WHERE notion_page_id = 'page-3'")).toEqual([{ r: "inbox_page_gone" }]);
    // 原本的回覆改成整理結果，不再說讀不到。
    expect(texts(t).filter((text) => text.includes("已整理成卡片")).length).toBeGreaterThanOrEqual(2);
    expect(await t.run((i) => i.organize.sweepGoneX())).toBe(0);
  });
});

describe("分類樹（#133 第 2 步）：整理卡片用 InboxDO 存的分類樹", () => {
  it("存了新的標籤後，卡片寫法、schema 與卡片檢查都用新的清單", async () => {
    const t = await setup();
    const taxonomy = { ...DEFAULT_TAXONOMY, tagGroups: [...DEFAULT_TAXONOMY.tagGroups, { name: "測試", tags: [{ name: "測試新標籤", guide: "只在測試裡用" }] }] };
    expect((await t.run((i) => i.taxonomy.save(taxonomy, "test"))).ok).toBe(true);
    t.writer.drafts.push(draft({ tags: ["測試新標籤"] }));
    await t.share("推薦這個 https://example.com/tool");
    await t.drain();
    const call = t.writer.calls[0] as { system: string; schema?: { properties: { tags: { items: { enum: string[] } } } } };
    expect(call.system).toContain("- 測試新標籤：只在測試裡用");
    expect(call.schema?.properties.tags.items.enum).toContain("測試新標籤");
    const [[, { card }]] = [...t.cards.cards.entries()];
    expect(card.tags).toEqual(["測試新標籤"]);
  });

  it("沒存過分類樹時，預設清單沒有的標籤不能寫進卡片", async () => {
    const t = await setup();
    t.writer.drafts.push(draft({ tags: ["測試新標籤"] }));
    await t.share("推薦這個 https://example.com/tool");
    await t.drain();
    expect(t.cards.cards.size).toBe(0);
    expect(await organizeState(t)).toMatchObject([{ reason: expect.stringContaining("draft_invalid") }]);
  });
});

describe("復原後「重新整理」（#215）", () => {
  const press = (t: Awaited<ReturnType<typeof setup>>, data: string) =>
    t.run((i) => i.pressButton("cb-1", data)).then(() => t.drain());
  const undone = async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:ok:1");
    return t;
  };

  it("已復原的回覆有「重新整理」：按下去收件匣頁面改回「待整理」，重新分類並整理成卡片", async () => {
    const t = await undone();
    expect(t.telegram.edits.at(-1)).toEqual({ buttons: [{ text: "重新整理", data: "undo:re:1" }],
      text: "已存入 Notion 收件匣。\n已復原〈好用的 MCP server〉：卡片已移到垃圾桶，收件匣頁面已還原並標「不自動整理」。" });
    const edits = t.telegram.edits.length;
    await press(t, "undo:re:1");
    // 不跳提示；按鈕原地變成「⏳ 整理中…」，接著回覆改成正在整理、整理好再改成新卡片。
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-1", text: "" });
    const later = t.telegram.edits.slice(edits);
    expect(later[0]).toEqual({ text: expect.stringContaining("已復原〈好用的 MCP server〉"),
      buttons: [{ text: "⏳ 整理中…", data: "undo:re:1" }] });
    expect(t.notion.pages.get("page-1")).toMatchObject({ trashed: true, status: "待整理" });
    const live = [...t.cards.cards.values()].filter((c) => !c.trashed);
    expect(live).toHaveLength(1);
    expect(t.telegram.edits.at(-1)).toEqual({ buttons: [{ text: "復原", data: "undo:2" }],
      text: "已存入 Notion 收件匣。\n已整理成卡片〈好用的 MCP server〉。" });
    // Worker 的「已復原」紀錄清掉了：之後照常整理、可以再復原。
    expect(await t.sql("SELECT id, undone_at FROM organized")).toEqual([{ id: 2, undone_at: null }]);
    expect((await organizeState(t))[0]).toMatchObject({ state: "done" });
  });

  it("併入的復原也可以重新整理：照常併回原本的卡片", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:ok:2");
    expect(t.telegram.edits.at(-1)!.buttons).toEqual([{ text: "重新整理", data: "undo:re:2" }]);
    await press(t, "undo:re:2");
    expect(t.notion.pages.get("page-2")!.trashed).toBe(true);
    expect(t.telegram.edits.at(-1)!.text).toBe("已存入 Notion 收件匣。\n已併入原本的卡片〈好用的 MCP server〉（同一個來源再分享）。");
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
  });

  it("復原超過 30 天：沒有「重新整理」按鈕，舊按鈕說明已過期", async () => {
    const t = await undone();
    t.advance(31 * 86400);
    await press(t, "undo:re:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("復原已超過 30 天，無法重新整理；可以用 Claude Code 的 /gleaner-organize 整理。");
    expect(t.notion.pages.get("page-1")!.status).toBe("不自動整理");
  });

  it("還沒復原、Notion 限流：照實回答，不動 Notion；紀錄已經不在（重新整理過）時不跳提示", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:re:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("這次整理沒有復原，不用重新整理。");
    await press(t, "undo:re:99");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    await press(t, "undo:ok:1");
    await t.run((i) => i.store.setMeta("notion_pause", t.clock.now + 120));
    await t.run((i) => i.pressButton("cb-1", "undo:re:1"));
    expect(t.telegram.answers.at(-1)!.text).toBe("Notion 暫時限流，請過幾分鐘再按一次。");
    expect(t.notion.pages.get("page-1")!.status).toBe("不自動整理");
  });

  it("收件匣頁面已被刪除：清掉紀錄，原本的回覆改成說明再分享一次就會整理（不另發訊息）；再分享時照常整理", async () => {
    const t = await undone();
    t.notion.pages.get("page-1")!.trashed = true;
    await press(t, "undo:re:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    // 說明寫在原本的回覆上，不另發訊息：另發的話原本的回覆會退回「已存入」，兩則互相矛盾（2026-12-17 使用者回報）。
    expect(t.telegram.notified).toEqual([]);
    expect(t.telegram.edits.at(-1)).toEqual({ buttons: [],
      text: "收件匣頁面已經不在了，沒有重新整理。把連結再傳一次給我，就會照常整理成卡片。" });
    expect(await t.sql("SELECT id FROM organized")).toEqual([]);
    t.advance(60);
    await t.share("https://example.com/tool");
    await t.drain();
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    expect(t.telegram.edits.at(-1)!.text).toContain("已整理成卡片〈好用的 MCP server〉");
  });

  it("重新整理做完之後再按（畫面上的按鈕還沒換掉）：不跳提示、不重做", async () => {
    const t = await undone();
    await press(t, "undo:re:1");
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    await press(t, "undo:re:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("");
    expect(t.telegram.notified).toEqual([]);
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    expect(t.notion.pages.get("page-1")!.trashed).toBe(true);
  });

  it("改 Notion 失敗：另發訊息請再按一次，紀錄不動；再按一次可以完成", async () => {
    const t = await undone();
    t.notion.markNewFails = 1;
    await press(t, "undo:re:1");
    expect(t.telegram.notified).toEqual(["「重新整理」沒有完成，請稍後再按一次。"]);
    expect(await t.sql("SELECT undone_at IS NOT NULL AS undone FROM organized")).toEqual([{ undone: 1 }]);
    expect(t.telegram.edits.at(-1)!.buttons).toEqual([{ text: "重新整理", data: "undo:re:1" }]);
    await press(t, "undo:re:1");
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
  });

  it("讀到的內容已依保留期清掉：說明無法自動重新整理", async () => {
    const t = await undone();
    await t.sql("UPDATE events SET understand_state = 'pruned'");
    expect(await t.run((i) => i.replies.batchReply(i.sql.exec<{ batch_id: string }>("SELECT batch_id FROM messages LIMIT 1").one().batch_id).buttons))
      .toEqual([]);
    await press(t, "undo:re:1");
    expect(t.telegram.answers.at(-1)!.text).toBe("讀到的內容已過保留期清掉，無法自動重新整理；可以用 Claude Code 的 /gleaner-organize 整理。");
  });
});

describe("Agent 經 MCP 清掉「已復原」紀錄（#216）", () => {
  const press = (t: Awaited<ReturnType<typeof setup>>, data: string) =>
    t.run((i) => i.pressButton("cb-1", data)).then(() => t.drain());

  it("使用者同意後清掉紀錄：回覆拿掉「已復原」，之後再分享照常併進 Agent 整理好的卡片", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:ok:2");
    const key = (await t.sql("SELECT key FROM sources"))[0].key as string;
    // Agent 用 /gleaner-organize 把分享併回卡片、刪掉收件匣頁面之後，提出清掉紀錄。
    t.notion.pages.get("page-2")!.trashed = true;
    const got = await t.run((i) => i.agentClearUndo({ key }, "使用者誤觸復原，已手動併回卡片", "Claude Code"));
    if (!got.ok) throw new Error(got.error);
    expect(got.proposal).toMatchObject({ state: "pending",
      change: "清掉〈好用的 MCP server〉的「已復原」紀錄：收件匣頁面還在就改回「待整理」並整理成卡片；已經整理掉的話，之後同一個網址再分享會照常併進卡片" });
    // 還沒同意：紀錄不動。
    await t.run((i) => i.agentAccess.step());
    expect(await t.sql("SELECT count(*) AS n FROM organized WHERE undone_at IS NOT NULL")).toEqual([{ n: 1 }]);
    await t.run((i) => i.proposalAction(got.proposal.id, "approve"));
    await t.run((i) => i.agentAccess.step());
    expect(await t.run((i) => i.agentProposal(got.proposal.id))).toMatchObject({ state: "applied",
      message: "已清掉「已復原」紀錄：之後再分享同一個網址，會照常自動併進卡片。" });
    expect(await t.sql("SELECT id FROM organized")).toEqual([{ id: 1 }]);
    await t.drain();
    expect(t.telegram.edits.at(-1)).toEqual({ text: "已存入 Notion 收件匣。", buttons: [] });
    // 再分享：建新頁面，依「來源Key」併進原本的卡片。
    t.advance(86400);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.telegram.edits.at(-1)!.text).toBe("已存入 Notion 收件匣。\n已併入原本的卡片〈好用的 MCP server〉（同一個來源再分享）。");
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
  });

  it("收件匣頁面還在（還沒有人整理）：同意時頁面改回「待整理」，照常重新分類並整理成卡片（2026-12-17 驗收 E5）", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:ok:1");
    expect(t.notion.pages.get("page-1")!.status).toBe("不自動整理");
    const got = await t.run((i) => i.agentClearUndo({ url: "https://example.com/tool" }, "r", "c"));
    if (!got.ok) throw new Error(got.error);
    await t.run((i) => i.proposalAction(got.proposal.id, "approve"));
    await t.run((i) => i.agentAccess.step());
    expect(await t.run((i) => i.agentProposal(got.proposal.id))).toMatchObject({ state: "applied",
      message: "已清掉「已復原」紀錄，收件匣頁面改回「待整理」，會重新整理成卡片。" });
    expect(t.notion.pages.get("page-1")!.status).toBe("待整理");
    await t.drain();
    expect([...t.cards.cards.values()].filter((c) => !c.trashed)).toHaveLength(1);
    expect(t.telegram.edits.at(-1)!.text).toMatch(/^已存入 Notion 收件匣。\n已整理成卡片〈/u);
  });

  it("收件匣頁面還在、改 Notion 失敗：提案記成失敗並說明，紀錄不動", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:ok:1");
    const got = await t.run((i) => i.agentClearUndo({ url: "https://example.com/tool" }, "r", "c"));
    if (!got.ok) throw new Error(got.error);
    await t.run((i) => i.proposalAction(got.proposal.id, "approve"));
    t.notion.markNewFails = 1;
    await t.run((i) => i.agentAccess.step());
    expect(await t.run((i) => i.agentProposal(got.proposal.id))).toMatchObject({ state: "failed",
      message: "收件匣頁面改不回「待整理」（Notion 暫時有問題），紀錄沒有清掉；請稍後再請 Agent 提出一次。" });
    expect(await t.sql("SELECT count(*) AS n FROM organized WHERE undone_at IS NOT NULL")).toEqual([{ n: 1 }]);
  });

  it("找不到來源、沒有復原過：直接回錯誤，不建立提案；可以用分享的網址找", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    expect(await t.run((i) => i.agentClearUndo({ key: "nope" }, "r", "c"))).toEqual({ ok: false, error: "No source with this Key." });
    expect(await t.run((i) => i.agentClearUndo({ url: "https://example.com/tool" }, "r", "c")))
      .toMatchObject({ ok: false, error: expect.stringContaining("no undone record") });
    await press(t, "undo:ok:1");
    expect(await t.run((i) => i.agentClearUndo({ url: "https://example.com/tool" }, "r", "c"))).toMatchObject({ ok: true });
  });

  it("同意前使用者已經按了「重新整理」：套用時說明紀錄已經沒有了", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    await press(t, "undo:ok:1");
    const got = await t.run((i) => i.agentClearUndo({ url: "https://example.com/tool" }, "r", "c"));
    if (!got.ok) throw new Error(got.error);
    await press(t, "undo:re:1");
    await t.run((i) => i.proposalAction(got.proposal.id, "approve"));
    await t.run((i) => i.agentAccess.step());
    expect(await t.run((i) => i.agentProposal(got.proposal.id))).toMatchObject({ state: "failed",
      message: "這個來源已經沒有「已復原」紀錄了（可能已經按過「重新整理」）。" });
  });
});
