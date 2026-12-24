// 補讀舊頁（/backfill）：舊 Bot 建立、Gleaner 沒讀過的收件匣頁面，由 Worker 逐頁補上閱讀結果。全部不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { messageKind, parseUpdate } from "../src/core/message.ts";
import { backfillProgressText, exportProgressText, progressBar, progressRatio, statusText } from "../src/core/status-text.ts";
import { ApiError } from "../src/http.ts";
import { Governor } from "../src/inbox/governor.ts";
import type { ClassifyPrompt } from "../src/llm.ts";
import type { ClassifyResult, InboxHost, PageFields, ReadyEvent } from "../src/inbox/host.ts";
import { CLASSIFY_MAX_ATTEMPTS } from "../src/inbox-do.ts";
import { Notion } from "../src/notion.ts";
import { BOT_COMMANDS, HELP_TEXT } from "../src/telegram.ts";
import { BACKFILL_CONFIRM_TEXT } from "../src/core/command-buttons.ts";
import { periodId, resetAt } from "../src/core/usage.ts";

const OWNER = 42;
const START = 1800000000;
const good = (extra: Partial<ClassifyResult> = {}) => ({ category: "自動化與MCP", adoption: "試用", summary: "一個 MCP server。",
  tags: ["MCP"], confidence: 0.9, ...extra });

/** 舊頁：只有欄位，DO 裡沒有它的來源與事件。 */
type OldPage = PageFields & { id: string; key?: string };
function oldPage(id: string, extra: Partial<OldPage> = {}): OldPage {
  return { id, url: `https://example.com/${id}`, originalUrl: `https://example.com/${id}?utm=1`, supplement: "",
    category: null, adoption: null, model: "", status: "待整理", gone: false, ...extra };
}

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  old = new Map<string, OldPage>();
  listed: (string | null)[] = [];
  writes: { id: string; result: ClassifyResult; scope: string; model: string; at: string; finalUrl: string | null }[] = [];
  pageSize = 2;
  listError: ApiError | null = null;
  blocks: { page: string; blocks: { toggle?: { rich_text: { text: { content: string } }[];
    children: { paragraph: { rich_text: { text: { content: string } }[] } }[] } }[] }[] = [];
  page(id: string): OldPage {
    const page = this.old.get(id);
    if (!page) throw new Error(`no page ${id}`);
    return page;
  }
  async probe() {}
  // 新版 Bot 的收件（DO 有來源）：頁面也放在 old，欄位相同。
  async find(key: string) { return [...this.old.values()].find((p) => p.key === key)?.id ?? null; }
  async pageState() { return "live"; }
  async hasEvent() { return true; }
  async create(event: ReadyEvent) {
    const id = `page-${this.old.size + 1}`;
    this.old.set(id, { ...oldPage(id), key: event.source_key, url: event.canonical, originalUrl: event.original_url ?? "" });
    return id;
  }
  async append() {}
  async appendBlocks(page: string, blocks: FakeNotion["blocks"][number]["blocks"]) { this.blocks.push({ page, blocks }); }
  async hasToggle(page: string, marker: string) {
    return this.blocks.some((b) => b.page === page && b.blocks.some((x) => x.toggle?.rich_text[0].text.content === marker));
  }
  async classificationSchema() { return { tags: ["MCP"], missing: [] }; }
  async inboxPages(cursor: string | null) {
    this.listed.push(cursor);
    if (this.listError) throw this.listError;
    const ids = [...this.old.values()].filter((p) => p.status === "待整理").map((p) => p.id);
    const start = cursor ? Number(cursor) : 0;
    const end = start + this.pageSize;
    return { ids: ids.slice(start, end), next: end < ids.length ? String(end) : null };
  }
  async pageFields(id: string) {
    const page = this.old.get(id);
    if (!page) throw new ApiError("object_not_found", 404);
    return { ...page };
  }
  async writeClassification(id: string, data: Omit<FakeNotion["writes"][number], "id">) {
    this.writes.push({ id, ...data });
    Object.assign(this.old.get(id) ?? {}, { category: data.result.category, adoption: data.result.adoption, model: data.model });
  }
}

class FakeModel {
  name = "fake-model";
  calls: ClassifyPrompt[] = [];
  replies: unknown[] = [];
  gate: Promise<unknown> | null = null;
  async classify(prompt: ClassifyPrompt) {
    this.calls.push(prompt);
    if (this.gate) await this.gate;
    const next = this.replies.length ? this.replies.shift() : good();
    if (next instanceof Error) throw next;
    return { raw: next, costUsd: 0 };
  }
}

type Button = { text: string; data: string; sameRow?: boolean };
class FakeTelegram {
  token = "fake-telegram-token";
  sent: { chat: number; text: string; replyTo: number }[] = [];
  sentButtons: Button[][] = [];
  async send(chat: number, text: string, replyTo: number, buttons: Button[] = []) {
    this.sent.push({ chat, text, replyTo });
    this.sentButtons.push(buttons);
    return 900 + this.sent.length;
  }
  edits: { text: string; messageId: number }[] = [];
  editButtons: Button[][] = [];
  async edit(_chat: number, text: string, messageId: number, buttons: Button[] = []) {
    this.edits.push({ text, messageId });
    this.editButtons.push(buttons);
    return messageId;
  }
  answers: { id: string; text: string }[] = [];
  async answer(id: string, text: string) { this.answers.push({ id, text }); }
  notices: string[] = [];
  async notify(_chat: number, text: string) { this.notices.push(text); return 800; }
}

async function setup({ classify = true } = {}) {
  const notion = new FakeNotion();
  const model = new FakeModel();
  const telegram = new FakeTelegram();
  const metaCalls: string[] = [];
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion, telegram, owner: OWNER, clock: () => clock.now, reader: null,
      classifier: classify ? model : null,
      fetchMeta: async (url: string) => { metaCalls.push(url); return { kind: "html", title: "標題", description: "簡介", author: "", skipped: null, finalUrl: "" }; } });
  });
  let nextUpdate = 1;
  return {
    stub, notion, model, telegram, clock, metaCalls,
    share(text: string) { return this.send(text); },
    send(text: string) {
      const id = nextUpdate++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      return parseUpdate(update, OWNER, clock.now).then(({ share }) =>
        stub.ingest(id, share, new Date(clock.now * 1000).toISOString()));
    },
    async drain(limit = 60) {
      for (let i = 0; i < limit; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    rows: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT page_id AS id, state, reason, attempts FROM backfill ORDER BY rowid").toArray()),
    advance(seconds: number) { clock.now += seconds; },
  };
}

describe("/backfill 指令", () => {
  it("是指令，也列在說明與指令清單", () => {
    expect(messageKind("/backfill", [])).toBe("backfill");
    expect(messageKind("/backfill@GleanerBot", [])).toBe("backfill");
    expect(BOT_COMMANDS.map(([c]) => c)).toContain("backfill");
    expect(HELP_TEXT).toContain("/backfill");
  });

  it("沒開自動分類時不開始，回覆原因", async () => {
    const t = await setup({ classify: false });
    t.notion.old.set("a", oldPage("a"));
    await t.send("/backfill");
    await t.drain();
    expect(t.telegram.sent[0].text).toContain("自動分類沒有開啟");
    expect(t.telegram.sentButtons[0]).toEqual([]);
    expect(t.notion.listed).toEqual([]);
  });

  it("會花模型費用：先回覆說明並附「確認補讀」按鈕，按了才開始，同一則訊息改成進度條（#117）", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    await t.send("/backfill");
    await t.drain();
    expect(t.telegram.sent[0].text).toBe(BACKFILL_CONFIRM_TEXT);
    expect(t.telegram.sentButtons[0]).toEqual([{ text: "確認補讀", data: "backfill:confirm:1" }]);
    expect(t.notion.listed).toEqual([]);
    await runInDurableObject(t.stub, (instance) => instance.pressButton("cb-1", "backfill:confirm:1"));
    expect(t.telegram.answers).toEqual([{ id: "cb-1", text: "開始補讀。" }]);
    expect(t.telegram.edits[0]).toEqual({ text: expect.stringContaining("補讀：正在找收件匣裡待整理的頁面"), messageId: 901 });
    // 進度條不再附按鈕。
    expect(t.telegram.editButtons[0]).toEqual([]);
    await t.drain();
    t.advance(20);
    await t.drain();
    expect(t.telegram.edits.at(-1)?.text).toBe("補讀完成\n██████████ 1/1（100%）\n已補 1・略過 0・失敗 0");
    expect(t.telegram.sent).toHaveLength(1);
    // 再按一次舊的按鈕：不重複開始。
    await runInDurableObject(t.stub, (instance) => instance.pressButton("cb-2", "backfill:confirm:1"));
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-2", text: "這個按鈕已經用過了；要再補讀請重新傳 /backfill。" });
    expect(t.notion.writes).toHaveLength(1);
  });

  it("打字「/backfill confirm」（大小寫不拘，別名「確認」）直接開始，不再確認", async () => {
    for (const text of ["/backfill confirm", "/backfill CONFIRM", "/backfill 確認"]) {
      const t = await setup();
      t.notion.old.set("a", oldPage("a"));
      await t.send(text);
      await t.drain();
      expect(t.telegram.sent[0].text).toContain("補讀：正在找收件匣裡待整理的頁面");
      expect(t.telegram.sentButtons[0]).toEqual([]);
    }
  });
});

describe("補讀舊頁", () => {
  it("分頁列出待整理的舊頁，逐頁讀網址與人工補充後寫回", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a", { supplement: "https://github.com/x/tool 好用的工具" }));
    t.notion.old.set("b", oldPage("b"));
    t.notion.old.set("c", oldPage("c", { url: "", originalUrl: "", supplement: "截圖：一個 CLI 工具" }));
    await t.send("/backfill confirm");
    await t.drain();
    // 進度只在到了編輯時間（20 秒）才重算，完成的那一版最多晚 20 秒。
    t.advance(20);
    await t.drain();
    expect(t.telegram.sent[0].text).toContain("補讀：正在找收件匣裡待整理的頁面");
    // 同一則回覆最後編輯成完成的進度條。
    expect(t.telegram.edits.at(-1)?.text).toBe("補讀完成\n██████████ 3/3（100%）\n已補 3・略過 0・失敗 0");
    // 每次列 2 頁：第一次 cursor 是 null，第二次接著上次的位置。
    expect(t.notion.listed).toEqual([null, "2"]);
    expect(t.notion.writes.map((w) => w.id)).toEqual(["a", "b", "c"]);
    // 人工補充原樣當備註（含網址），網址抓標題與簡介用原始網址。
    expect(t.model.calls[0].user).toContain("https://github.com/x/tool 好用的工具");
    expect(t.metaCalls).toEqual(["https://example.com/a?utm=1", "https://example.com/b?utm=1"]);
    expect(t.notion.writes[0]).toMatchObject({ scope: "網址＋人工補充＋網頁標題與簡介", model: "fake-model",
      result: { category: "自動化與MCP", adoption: "試用", tags: ["MCP"] } });
    expect(t.notion.writes[1].scope).toBe("網址＋網頁標題與簡介");
    // 沒有網址的頁面（舊的媒體分享）只讀人工補充，不抓網頁。
    expect(t.notion.writes[2].scope).toBe("人工補充");
    expect(await t.rows()).toEqual([
      { id: "a", state: "done", reason: null, attempts: 1 },
      { id: "b", state: "done", reason: null, attempts: 1 },
      { id: "c", state: "done", reason: null, attempts: 1 },
    ]);
  });

  it("網址讀到的標題、簡介寫進頁面的收合區塊；已經有這個區塊時不重複寫", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    t.notion.old.set("b", oldPage("b"));
    t.notion.hasToggle = async (page: string, marker: string) => page === "b" && marker.startsWith("inbox-reading:link:");
    await t.send("/backfill confirm");
    await t.drain();
    expect(t.notion.blocks.map((b) => b.page)).toEqual(["a"]);
    const toggle = t.notion.blocks[0].blocks[0].toggle;
    if (!toggle) throw new Error("toggle expected");
    expect(toggle.rich_text[0].text.content).toMatch(/^inbox-reading:link:/u);
    expect(toggle.children[0].paragraph.rich_text[0].text.content).toContain("標題：標題");
    expect(t.notion.writes.map((w) => w.id)).toEqual(["a", "b"]);
  });

  it("既有的分類與建議重新判斷（2026-11-30 使用者決定）；分類過的舊頁也重讀", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a", { category: "安全與隱私", adoption: "現在採用" }));
    t.notion.old.set("b", oldPage("b", { model: "old-model", category: "學習資源" }));
    await t.send("/backfill confirm");
    await t.drain();
    expect(t.notion.writes.map((w) => [w.id, w.result.category, w.result.adoption])).toEqual([
      ["a", "自動化與MCP", "試用"], ["b", "自動化與MCP", "試用"]]);
  });

  it("處理前重讀頁面：已整理或已刪除就略過；沒網址也沒補充就不呼叫模型", async () => {
    const t = await setup();
    for (const id of ["a", "b", "c", "d"]) t.notion.old.set(id, oldPage(id));
    t.notion.page("d").url = "";
    t.notion.page("d").originalUrl = "";
    await t.send("/backfill confirm");
    // 先列完（每次 2 頁，共 2 次）再改：模擬列出之後才發生的變化。
    for (let i = 0; i < 2; i++) await runInDurableObject(t.stub, (instance) => instance.backfillNext());
    t.notion.page("a").status = "已整理";
    t.notion.page("b").gone = true;
    t.notion.old.delete("c");
    await t.drain();
    expect(t.notion.writes).toEqual([]);
    expect(t.model.calls).toEqual([]);
    expect((await t.rows()).map((r) => [r.id, r.state, r.reason])).toEqual([
      ["a", "skipped", "not_needed"], ["b", "skipped", "not_needed"], ["c", "skipped", "missing"],
      ["d", "skipped", "nothing_to_read"],
    ]);
  });

  it("只重讀 Status = 待整理：待人工補充、不自動整理的頁面不列出也不重讀（#114）", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    t.notion.old.set("b", oldPage("b", { status: "待人工補充" }));
    t.notion.old.set("c", oldPage("c", { status: "不自動整理" }));
    await t.send("/backfill confirm");
    await t.drain();
    expect((await t.rows()).map((r) => r.id)).toEqual(["a"]);
    expect(t.notion.writes.map((w) => w.id)).toEqual(["a"]);
  });

  it("模型失敗退避重試，用完轉 blocked；/retry 重新排入", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    t.model.replies = Array.from({ length: CLASSIFY_MAX_ATTEMPTS }, () => new ApiError("overloaded", 529));
    await t.send("/backfill confirm");
    for (let i = 0; i < CLASSIFY_MAX_ATTEMPTS + 2; i++) {
      await t.drain();
      t.advance(7200);
    }
    expect(await t.rows()).toEqual([{ id: "a", state: "blocked", reason: "model:overloaded", attempts: CLASSIFY_MAX_ATTEMPTS }]);
    await t.send("/retry");
    await t.drain();
    expect(t.telegram.sent.at(-1)?.text).toContain("1 個補讀失敗的頁面");
    expect((await t.rows())[0].state).toBe("done");
  });

  it("列出頁面失敗也有上限，不無限重試", async () => {
    const t = await setup();
    t.notion.listError = new ApiError("remote_error", 500);
    await t.send("/backfill confirm");
    for (let i = 0; i < CLASSIFY_MAX_ATTEMPTS + 2; i++) {
      await t.drain();
      t.advance(7200);
    }
    expect(t.notion.listed).toHaveLength(CLASSIFY_MAX_ATTEMPTS);
    const listing = await runInDurableObject(t.stub, (instance) => instance.meta("backfill_listing"));
    expect(listing).toBe(0);
  });

  it("進行中再傳 /backfill 不重複開始；完成後再傳會重讀所有待整理的頁面（2026-11-30）", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    await t.send("/backfill confirm");
    await t.send("/backfill confirm");
    await t.drain();
    expect(t.telegram.sent.map((s) => s.text)).toEqual([expect.stringContaining("補讀"),
      expect.stringContaining("補讀已在進行中")]);
    expect(t.notion.writes).toHaveLength(1);
    t.notion.old.set("b", oldPage("b"));
    t.advance(60);
    await t.send("/backfill confirm");
    await t.drain();
    // 補過的 a 也重讀（例如改了讀取方式之後），新的 b 照常補讀；進度只算這一次的 2 頁。
    expect(t.notion.writes.map((w) => w.id)).toEqual(["a", "a", "b"]);
    expect(await runInDurableObject(t.stub, (instance) => instance.backfillProgress()))
      .toMatchObject({ listing: false, total: 2, remaining: 0, written: 2 });
  });

  it("重讀時沿用上次讀過的影片逐字稿，不重新下載、不重複寫進頁面", async () => {
    const t = await setup();
    const calls = { downloads: 0, transcribe: 0 };
    await runInDurableObject(t.stub, (instance) => {
      instance.reader = { transcribeName: "whisper", visionName: "gemma", canExtractFrames: false,
        frames: async () => [], describe: async () => "",
        transcribe: async () => { calls.transcribe++; return { text: "今天介紹一個把分享存進 Notion 的收件匣機器人，用 Cloudflare Workers 做。", seconds: 42 }; } };
      instance.downloadVideo = async () => { calls.downloads++; return new Uint8Array([1, 2, 3]); };
      instance.fetchMeta = async () => ({ kind: "instagram", title: "", description: "貼文說明", author: "@a", skipped: null,
        finalUrl: "", video: { url: "https://cdn.example/v.mp4", seconds: 42, gif: false } });
    });
    t.notion.old.set("a", oldPage("a", { url: "https://www.instagram.com/reel/X/", originalUrl: "https://www.instagram.com/reel/X/?s=1" }));
    await t.send("/backfill confirm");
    await t.drain();
    t.advance(60);
    await t.send("/backfill confirm");
    await t.drain();
    expect(t.notion.writes).toHaveLength(2);
    expect([calls.downloads, calls.transcribe, t.notion.blocks.length]).toEqual([1, 1, 2]);
    expect(t.model.calls[1].user).toContain("逐字稿");
  });

  it("DO 有來源的頁面重新排入一般分類：人工分類過的也重新判斷，人工補充一起交給模型", async () => {
    const t = await setup();
    await t.share("好用 https://example.com/new");
    await t.drain();
    expect(t.notion.writes).toHaveLength(1);
    Object.assign(t.notion.page("page-1"), { model: "", category: "學習資源", adoption: "觀察", supplement: "其實是 MCP 工具" });
    t.advance(60);
    await t.send("/backfill confirm");
    await t.drain();
    expect(t.notion.writes).toHaveLength(2);
    expect(t.notion.writes[1]).toMatchObject({ id: "page-1", scope: "網址＋分享備註＋人工補充＋網頁標題與簡介",
      result: { category: "自動化與MCP" } });
    expect(t.model.calls[1].user).toContain("人工補充：其實是 MCP 工具");
    expect((await t.rows())[0]).toMatchObject({ id: "page-1", state: "done", reason: "requeued" });
    const force = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql.exec("SELECT classify_force AS f, classify_state AS s FROM sources").one());
    expect(force).toEqual({ f: 0, s: "done" });
  });

  it("舊頁的 IG Reels／X 影片跟新分享一樣轉逐字稿、寫進頁面；模型失敗重試時不重新下載", async () => {
    const t = await setup();
    const calls = { downloads: 0, transcribe: 0 };
    await runInDurableObject(t.stub, (instance) => {
      instance.reader = { transcribeName: "whisper", visionName: "gemma", canExtractFrames: false,
        frames: async () => [], describe: async () => "",
        transcribe: async () => { calls.transcribe++; return { text: "今天介紹一個把分享存進 Notion 的收件匣機器人，用 Cloudflare Workers 做。", seconds: 42 }; } };
      instance.downloadVideo = async () => { calls.downloads++; return new Uint8Array([1, 2, 3]); };
      instance.fetchMeta = async () => ({ kind: "instagram", title: "", description: "貼文說明", author: "@a", skipped: null,
        finalUrl: "", video: { url: "https://cdn.example/v.mp4", seconds: 42, gif: false } });
    });
    t.notion.old.set("a", oldPage("a", { url: "https://www.instagram.com/reel/X/", originalUrl: "https://www.instagram.com/reel/X/?s=1" }));
    t.model.replies = [new ApiError("overloaded", 529)];
    await t.send("/backfill confirm");
    for (let i = 0; i < 3; i++) { await t.drain(); t.advance(7200); }
    // 逐字稿與網址讀到的貼文說明各一個收合區塊；重試時都不重複寫。
    expect([calls.downloads, calls.transcribe, t.notion.blocks.length]).toEqual([1, 1, 2]);
    expect(t.model.calls[1].user).toContain("逐字稿");
    expect(t.notion.writes[0]).toMatchObject({ model: "fake-model＋whisper",
      scope: "網址＋IG 貼文說明與作者＋影片逐字稿（42 秒）" });
  });
});

describe("Durable Object 讀取列數", () => {
  // 免費方案每天 500 萬列（2026-11-30 正式環境補讀時用完，Bot 整晚收不到訊息）。
  // 補讀期間 alarm 一直跑，每次 alarm 讀的列數不能跟「頁數 × 來源數」成正比。
  it("收件讀的列數不隨歷史回覆數成長（#38）：歷史多一倍，讀的列數不增加", async () => {
    const rowsOfOneShare = async (history: number) => {
      const t = await setup();
      await runInDurableObject(t.stub, (_i, state) => {
        for (let i = 0; i < history; i++) {
          state.storage.sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
            VALUES (?, ?, '', 'links', '', '', ?)`, `old-${i}`, OWNER, `old-${i}`);
          state.storage.sql.exec(`INSERT INTO replies (message_id, chat_id, state, last_at, started_at)
            VALUES (?, ?, 'done', 1000, 1000)`, `old-${i}`, OWNER);
        }
      });
      const read = () => runInDurableObject(t.stub, (_i, state) => Number(state.storage.sql.exec(
        "SELECT coalesce(sum(amount), 0) AS n FROM usage WHERE metric = 'do_rows_read'").one().n));
      await t.send("/help");
      const before = await read();
      await t.share("https://example.com/new");
      return (await read()) - before;
    };
    const small = await rowsOfOneShare(1500);
    const large = await rowsOfOneShare(3000);
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(small + 50);
  });

  it("補讀進行中，頁數與來源數多一倍，一次 alarm 讀的列數只多約一倍（不是四倍）", async () => {
    const readRows = (t: Awaited<ReturnType<typeof setup>>) => runInDurableObject(t.stub, (_i, state) => Number(state.storage.sql.exec(
      "SELECT coalesce(sum(amount), 0) AS n FROM usage WHERE metric = 'do_rows_read'").one().n));
    const rowsOfOneAlarm = async (pages: number) => {
      const t = await setup();
      // 一次列完所有頁面：兩種頁數在同一次 alarm 列完、之後處理的頁數相同，量到的是同一個階段（也少跑幾次 alarm）。
      t.notion.pageSize = pages;
      for (let i = 0; i < pages; i++) t.notion.old.set(`p${i}`, oldPage(`p${i}`));
      await runInDurableObject(t.stub, (_i, state) => {
        for (let i = 0; i < pages; i++) {
          state.storage.sql.exec(`INSERT INTO sources (key, canonical, notion_page_id, classify_state)
            VALUES (?, ?, ?, 'done')`, `k${i}`, `https://example.com/s${i}`, `src-${i}`);
        }
      });
      await t.send("/backfill confirm");
      await t.drain(4);
      const before = await readRows(t);
      await runInDurableObject(t.stub, (instance) => instance.alarm());
      expect(await t.rows().then((r) => r.filter((x) => x.state === "pending").length)).toBeGreaterThan(0);
      return (await readRows(t)) - before;
    };
    const small = await rowsOfOneAlarm(300);
    const large = await rowsOfOneAlarm(600);
    expect(small).toBeGreaterThan(0);
    // 掃一次補讀表本來就隨頁數線性成長（約 2 倍）；「頁數 × 來源數」的相乘讀法會變成 4 倍。
    expect(large).toBeLessThan(small * 2.5);
  });
});

describe("用量計量與熔斷（2026-11-30）", () => {
  const usage = (t: Awaited<ReturnType<typeof setup>>) => runInDurableObject(t.stub, (_i, state) => Object.fromEntries(
    state.storage.sql.exec("SELECT metric, amount FROM usage WHERE period = ?", periodId("day", t.clock.now)).toArray()
      .map((r) => [r.metric, r.amount])));
  const setUsage = (t: Awaited<ReturnType<typeof setup>>, metric: string, amount: number) => runInDurableObject(t.stub, (_i, state) => {
    state.storage.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, ?, ?)
      ON CONFLICT(period, metric) DO UPDATE SET amount = excluded.amount`, periodId("day", t.clock.now), metric, amount);
  });

  it("每次 alarm 記下讀寫列數、請求數與執行時間；每則 Telegram 更新算一次 Worker 請求", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    await t.send("/backfill confirm");
    await t.drain();
    const u = await usage(t);
    expect(u.do_rows_read).toBeGreaterThan(0);
    expect(u.do_rows_written).toBeGreaterThan(0);
    expect(u.do_requests).toBeGreaterThan(1);
    expect(u.worker_requests).toBe(1);
    expect(u.do_duration).toBeGreaterThanOrEqual(0);
  });

  it("到 80% 提醒一次，同一天不重複", async () => {
    const t = await setup();
    await setUsage(t, "do_rows_read", 4_100_000);
    await t.send("/help");
    await t.drain();
    t.advance(60);
    await t.send("/help");
    await t.drain();
    expect(t.telegram.notices).toHaveLength(1);
    expect(t.telegram.notices[0]).toMatch(/^Gleaner 用量提醒：資料庫讀取已用 82%/u);
  });

  it("到 95% 熔斷：通知一次、補讀暫停、收件照常；/status 與 /usage 寫明；隔天重置後恢復並通知", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    await setUsage(t, "do_rows_read", 4_800_000);
    await t.send("/backfill confirm");
    await t.drain();
    expect(t.telegram.notices).toEqual([expect.stringMatching(/^Gleaner 用量已達 96%（資料庫讀取）。接下來只收件與回覆/u)]);
    // 補讀暫停：模型沒被呼叫、沒寫回 Notion。
    expect(t.model.calls).toHaveLength(0);
    expect(t.notion.writes).toHaveLength(0);
    // 熔斷中不必一直醒來：下一次 alarm 排在重置時間（隔天 00:00 UTC）。
    const reset = resetAt("day", t.clock.now);
    expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toBe(reset * 1000);
    // 收件照常。
    await t.share("https://example.com/new");
    await t.drain();
    expect([...t.notion.old.values()].some((p) => p.url === "https://example.com/new")).toBe(true);
    await t.send("/status");
    await t.send("/usage");
    await t.drain();
    const texts = t.telegram.sent.map((s) => s.text);
    expect(texts.some((x) => x.includes("用量：緊急模式（資料庫讀取 96%）"))).toBe(true);
    // /usage 第一頁是摘要（#116）：熔斷的項目加進度條。
    expect(texts.some((x) => x.startsWith("Gleaner 用量摘要") && x.includes("資料庫讀取 █████████░ 96%（已熔斷）"))).toBe(true);
    // 隔天：用量歸零，恢復補讀並通知。
    t.clock.now = reset + 1;
    await t.drain();
    expect(t.telegram.notices.at(-1)).toBe("Gleaner 用量已重置：資料庫讀取恢復正常，暫停的工作已恢復。");
    expect(t.notion.writes.map((w) => w.id)).toContain("a");
  });

  describe("手動暫停（/pause、/resume）", () => {
    it("暫停後補讀與分類停下、收件與回覆照常，重啟後仍有效；重置時間到了自動恢復", async () => {
      const t = await setup();
      t.notion.old.set("a", oldPage("a"));
      const reset = resetAt("day", t.clock.now);
      await t.send("/pause");
      await t.send("/backfill confirm");
      await t.drain();
      expect(t.telegram.sent[0].text).toMatch(/^已手動暫停。接下來只收件與回覆，暫停：補讀、自動分類/u);
      expect(t.model.calls).toHaveLength(0);
      expect(t.notion.writes).toHaveLength(0);
      await t.share("https://example.com/new");
      await t.drain();
      expect([...t.notion.old.values()].some((p) => p.url === "https://example.com/new")).toBe(true);
      // 不空轉：下一次醒來是重置時間。
      expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toBe(reset * 1000);
      // 狀態存在資料庫，換一個 governor（等於重新部署）仍然暫停。
      await runInDurableObject(t.stub, (instance) => {
        const fresh = new Governor(instance as unknown as InboxHost);
        expect([fresh.paused("core"), fresh.aiPaused(), fresh.paused("media")]).toEqual([true, true, false]);
      });
      await t.send("/status");
      await t.send("/usage");
      await t.drain();
      const texts = t.telegram.sent.map((s) => s.text);
      expect(texts.some((x) => x.includes("用量：手動暫停中"))).toBe(true);
      expect(texts.some((x) => x.startsWith("Gleaner 用量摘要\n狀態：手動暫停中"))).toBe(true);
      t.clock.now = reset + 1;
      await t.drain();
      expect(t.notion.writes.map((w) => w.id)).toContain("a");
    });

    it("/resume 提早恢復，接著做完暫停的工作；沒有暫停時照實說明", async () => {
      const t = await setup();
      t.notion.old.set("a", oldPage("a"));
      await t.send("/resume");
      await t.send("/pause");
      await t.send("/pause");
      await t.send("/backfill confirm");
      await t.drain();
      expect(t.notion.writes).toHaveLength(0);
      await t.send("/resume");
      await t.drain();
      const texts = t.telegram.sent.map((s) => s.text);
      expect(texts[0]).toBe("目前沒有手動暫停，所有工作照常。");
      expect(texts[2]).toMatch(/^已經在手動暫停中/u);
      expect(texts).toContain("已解除手動暫停，暫停的工作會接著做。");
      expect(t.notion.writes.map((w) => w.id)).toContain("a");
    });

    it("自動熔斷時 /resume 只解除手動暫停，自動的繼續到重置（重啟後也說得對）", async () => {
      const t = await setup();
      t.notion.old.set("a", oldPage("a"));
      await setUsage(t, "do_rows_read", 4_800_000);
      await t.send("/pause");
      await t.send("/backfill confirm");
      await t.drain();
      await runInDurableObject(t.stub, (instance) => {
        Object.assign(instance, { governor: new Governor(instance as unknown as InboxHost) });
      });
      await t.send("/resume");
      await t.drain();
      expect(t.telegram.sent.at(-1)?.text).toMatch(/^已解除手動暫停，但用量已達 95%/u);
      expect(t.notion.writes).toHaveLength(0);
    });

    it("VaultDO 一起暫停匯出：下一次 alarm 不會誤解除，/resume 才送 0，叫不到時下次再送", async () => {
      const t = await setup();
      const calls: number[] = [];
      let down = true;
      await runInDurableObject(t.stub, async (instance) => {
        Object.assign(instance, { vault: { exchangeUsage: async () => ({}),
          setUsageBreak: async (until: number) => { if (down) throw new Error("down"); calls.push(until); } } });
        const reset = resetAt("day", t.clock.now);
        instance.governor.pause();
        await instance.governor.updateBreaks();
        expect(calls).toEqual([]);
        down = false;
        await instance.governor.updateBreaks();
        await instance.governor.updateBreaks();
        expect(calls).toEqual([reset]);
        instance.governor.resume();
        await instance.governor.updateBreaks();
        expect(calls).toEqual([reset, 0]);
        Object.assign(instance, { vault: null });
      });
    });

    it("alarm 跑到一半才按暫停或恢復：結束時馬上再排一次通知 VaultDO；叫不到時隔一分鐘再試，不空轉", async () => {
      const t = await setup();
      let down = false;
      await runInDurableObject(t.stub, async (instance) => {
        Object.assign(instance, { vault: { exchangeUsage: async () => ({}), setUsageBreak: async () => { if (down) throw new Error("down"); } } });
        const now = t.clock.now;
        const { governor } = instance;
        await governor.updateBreaks();
        expect(governor.wakeAt(now)).toEqual([]);
        governor.pause();
        expect(governor.wakeAt(now)).toContain(now);
        await governor.updateBreaks();
        expect(governor.wakeAt(now)).toEqual([resetAt("day", now)]);
        governor.resume();
        expect(governor.wakeAt(now)).toEqual([now]);
        down = true;
        await governor.updateBreaks();
        expect(governor.wakeAt(now)).toEqual([now + 60]);
        down = false;
        await governor.updateBreaks();
        expect(governor.wakeAt(now)).toEqual([]);
        Object.assign(instance, { vault: null });
      });
    });
  });

  it("通知送出結果不明時不重送；被明確拒絕才在一小時後重送（#44）", async () => {
    const t = await setup();
    await setUsage(t, "do_rows_read", 4_100_000);
    let calls = 0;
    t.telegram.notify = async () => { calls++; throw new ApiError("network", 0); };
    await t.send("/help");
    await t.drain();
    t.advance(60);
    await t.send("/help");
    await t.drain();
    expect(calls).toBe(1);
    // 明確拒絕（400）：還原「已通知」，等滿一小時再送。
    await setUsage(t, "ai_neurons", 8_500);
    t.telegram.notify = async () => { calls++; throw new ApiError("remote_error", 400); };
    t.advance(60);
    await t.send("/help");
    await t.drain();
    t.advance(60);
    await t.send("/help");
    await t.drain();
    expect(calls).toBe(2);
    t.telegram.notify = async (_c, text) => { calls++; t.telegram.notices.push(text); return 800; };
    t.advance(3600);
    await t.send("/help");
    await t.drain();
    expect(t.telegram.notices).toEqual([expect.stringMatching(/^Gleaner 用量提醒：Workers AI已用 85%/u)]);
  });

  it("VaultDO 回報 R2 暫停：InboxDO 用同一條通知路徑送一次，同一個月同一原因不重複（#51）", async () => {
    const t = await setup();
    await t.stub.reportVaultPause("2026-11:puts");
    await t.drain();
    expect(t.telegram.notices).toEqual([expect.stringMatching(/^Gleaner 已暫停匯出卡片到 Obsidian：本月 Worker 寫入 R2/u)]);
    await t.stub.reportVaultPause("2026-11:puts");
    await t.drain();
    expect(t.telegram.notices).toHaveLength(1);
    // 被明確拒絕：還原，之後重送。
    t.telegram.notify = async () => { throw new ApiError("remote_error", 400); };
    await t.stub.reportVaultPause("2026-11:storage");
    await t.drain();
    t.telegram.notify = async (_c, text) => { t.telegram.notices.push(text); return 800; };
    t.advance(3600);
    await t.send("/help");
    await t.drain();
    expect(t.telegram.notices.at(-1)).toMatch(/R2 上的檔案接近免費額度/u);
  });

  // 用量歷史（2026-12-02）：/usage 歷史 看摘要，/usage 年月或日期看明細，資料來自 usage 表。
  it("/usage 歷史 與 /usage 日期：讀 usage 表過去的列", async () => {
    const t = await setup();
    const yesterday = periodId("day", t.clock.now - 86_400);
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec("INSERT INTO usage (period, metric, amount) VALUES (?, 'do_rows_written', 50000)", yesterday);
    });
    await t.send("/usage 歷史");
    await t.send(`/usage ${yesterday}`);
    await t.drain();
    const texts = t.telegram.sent.map((s) => s.text);
    expect(texts.some((x) => x.startsWith("Gleaner 用量歷史") && x.includes(`${yesterday.slice(5, 7)}/${yesterday.slice(8)}：最高 資料庫寫入 50%`)))
      .toBe(true);
    expect(texts.some((x) => x.startsWith(`Gleaner 用量明細：${yesterday}`) && x.includes("█████░░░░░ 資料庫寫入 50%（5.0 萬／10.0 萬 列）")))
      .toBe(true);
  });

  it("/usage claude 列出 Claude 分類費用與自訂上限（#51）", async () => {
    const t = await setup();
    await t.send("/usage claude");
    await t.drain();
    expect(t.telegram.sent.at(-1)?.text).toContain("Claude 分類費用（Gleaner 自訂上限）：約 US$0.00／US$100（0%）");
  });

  it("Workers AI 熔斷時補讀不前進：不為了進度每 20 秒醒來（#40）", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    await setUsage(t, "ai_neurons", 9_600);
    await t.send("/backfill confirm");
    await t.drain();
    expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toBe(resetAt("day", t.clock.now) * 1000);
  });

  it("補讀進度 30 分鐘沒動就收尾回覆，補讀照常在背景繼續（#40）", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    t.model.replies = Array.from({ length: 10 }, () => new ApiError("overloaded", 529));
    await t.send("/backfill confirm");
    await t.drain();
    t.advance(20);
    await t.drain();
    t.advance(1801);
    await t.drain();
    expect(t.telegram.edits.at(-1)?.text).toContain("超過 30 分鐘沒有進展");
    expect(await runInDurableObject(t.stub, (instance) => instance.metaText("backfill_reply"))).toBe("");
  });

  it("只有收件、還沒跑 alarm 時，用量也已寫進 usage 表（#45）", async () => {
    const t = await setup();
    await t.send("/help");
    expect((await usage(t)).worker_requests).toBe(1);
    expect((await usage(t)).do_rows_written).toBeGreaterThan(0);
  });

  it("/usage 是指令，也列在說明與指令清單", () => {
    expect(messageKind("/usage", [])).toBe("usage");
    expect(BOT_COMMANDS.map(([c]) => c)).toContain("usage");
    expect(HELP_TEXT).toContain("/usage");
  });
});

describe("指令立刻回覆", () => {
  it("背景工作在等模型時，/status 照樣馬上回覆，不必等那一輪做完", async () => {
    const t = await setup();
    t.notion.old.set("a", oldPage("a"));
    let release: () => void = () => {};
    t.model.gate = new Promise<void>((resolve) => { release = resolve; });
    await t.send("/backfill confirm");
    await t.drain(1);
    // 這一輪卡在模型呼叫上（不 await）。
    const stuck = runInDurableObject(t.stub, (instance) => instance.alarm());
    for (let i = 0; i < 50 && t.model.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(t.model.calls).toHaveLength(1);
    await t.send("/status");
    for (let i = 0; i < 100 && !t.telegram.sent.some((m) => m.text.startsWith("Gleaner 狀態")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(t.telegram.sent.some((m) => m.text.startsWith("Gleaner 狀態"))).toBe(true);
    release();
    await stuck;
    await t.drain();
    // 狀態回覆只送一次。
    expect(t.telegram.sent.filter((m) => m.text.startsWith("Gleaner 狀態"))).toHaveLength(1);
  });
});

describe("進度條文字", () => {
  it("10 格、旁邊寫幾分之幾與百分比；總數 0 算完成", () => {
    expect(progressBar(1, 3)).toBe("███░░░░░░░ 1/3（33%）");
    expect(progressBar(0, 0)).toBe("██████████ 0/0（100%）");
    expect(backfillProgressText({ listing: false, total: 4, remaining: 3, written: 1, skipped: 0, blocked: 0 }))
      .toBe("補讀中：一頁一頁重新讀取並分類\n███░░░░░░░ 1/4（25%）\n已補 1・略過 0・失敗 0\n完成前會持續更新這則訊息。");
    // 上次 /export 回報之後的變動固定列三行，沒有的寫「無」（2026-12-04）。
    expect(exportProgressText({ scanned: true, done: 25, pendingCards: 0, summary: { added: 0, modified: 88, deleted: 0 } }))
      .toBe("匯出完成\n██████████ 25/25（100%）\n上次 /export 回報之後 Obsidian 的變動：\n新增：無\n修改：88 張\n刪除：無\n"
        + "Obsidian 開著時 Remotely Save 會同步下來。");
    // 這次沒東西要匯出、但定時匯出先做掉了變動：不說「都已經是最新的、沒有需要更新的檔案」。
    expect(exportProgressText({ scanned: true, done: 0, pendingCards: 0, summary: { added: 1, modified: 0, deleted: 2 } }))
      .toBe("匯出完成：這段時間的變動已由定時匯出同步好。\n上次 /export 回報之後 Obsidian 的變動：\n新增：1 張\n修改：無\n刪除：2 張\n"
        + "Obsidian 開著時 Remotely Save 會同步下來。");
    expect(exportProgressText({ scanned: true, done: 0, pendingCards: 0, summary: { added: 0, modified: 0, deleted: 0 } }))
      .toContain("卡片都已經是最新的");
    expect(exportProgressText({ scanned: true, done: 0, pendingCards: 0, summary: { added: 0, modified: 0, deleted: 0 } }))
      .toContain("新增：無\n修改：無\n刪除：無");
    expect(exportProgressText({ scanned: true, done: 0, pendingCards: 0 })).toContain("卡片都已經是最新的");
    expect(exportProgressText({ scanned: true, done: 0, pendingCards: 0 })).not.toContain("0/0");
    // 有失敗的卡片時不說「都已經是最新的」（#93）。
    expect(exportProgressText({ scanned: true, done: 0, pendingCards: 0, failed: 2 }))
      .toBe("匯出沒有完成：失敗 2 張卡片，可以再傳 /export 重試。");
    // VaultDO 熔斷或一直失敗：說明原因，不顯示「正在掃描」（#93）。
    expect(exportProgressText({ scanned: false, stalled: "usage" }))
      .toBe("用量緊急模式中：匯出暫停，每日額度重置後自動恢復（傳 /usage 查看）。");
    expect(exportProgressText({ scanned: false, stalled: "usage", extra: "用量緊急模式中：匯出暫停，08:00 自動恢復（傳 /usage 查看）。" }))
      .toBe("用量緊急模式中：匯出暫停，08:00 自動恢復（傳 /usage 查看）。");
    expect(exportProgressText({ scanned: true, done: 2, pendingCards: 3, stalled: "failing" }))
      .toBe("匯出到 Obsidian 暫停\n████░░░░░░ 2/5（40%）\n匯出暫時失敗，會在背景自動重試；可以傳 /status 查看。");
  });
});

describe("/status 的補讀進度", () => {
  it("有補讀資料才顯示", () => {
    const base = { events: {}, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: null,
      oldestWaitingSeconds: null, classify: { spendUsd: 0, budgetUsd: 100 } };
    expect(statusText(base)).not.toContain("補讀");
    expect(statusText({ ...base, backfill: { listing: true, total: 50, remaining: 50, written: 0, skipped: 0, blocked: 0 } }))
      .toContain("補讀：正在找待整理的頁面（已找到 50 頁）");
    // 補讀放在「自動分類」段落裡，有進度條。
    expect(statusText({ ...base, backfill: { listing: false, total: 10, remaining: 2, written: 5, skipped: 1, blocked: 2 } }))
      .toContain("本月費用：約 US$0.00（上限 US$100.00）\n補讀：████████░░ 8/10（80%）\n　已補 5・略過 1・失敗 2");
  });
});

describe("Notion 補讀查詢", () => {
  const client = (handler: (url: string) => unknown) => {
    const calls: { url: string; body: unknown }[] = [];
    const n = new Notion("t", "src", { wait: async () => {}, fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify(handler(url)), { status: 200 });
    } });
    return Object.assign(n, { calls });
  };

  it("查所有待整理的頁面，帶 cursor 分頁", async () => {
    const n = client(() => ({ results: [{ id: "p1" }, { id: "p2" }], has_more: true, next_cursor: "cur2" }));
    expect(await n.inboxPages("cur1")).toEqual({ ids: ["p1", "p2"], next: "cur2" });
    expect(n.calls[0].url).toContain("data_sources/src/query");
    expect(n.calls[0].body).toEqual({ start_cursor: "cur1", page_size: 50,
      filter: { property: "Status", select: { equals: "待整理" } } });
  });

  it("讀頁面欄位：網址、原始網址、人工補充、分類與狀態", async () => {
    const t = (s: string) => ({ rich_text: [{ plain_text: s }] });
    const n = client(() => ({ in_trash: false, properties: {
      URL: { url: "https://a.com/x" }, OriginalURL: t("https://a.com/x?s=1"), "人工補充（工具／Skill）": t("補充"),
      分類: { select: { name: "學習資源" } }, 建議: { select: null }, 分類模型: t(""), Status: { select: { name: "待整理" } },
      人工審查: { select: { name: "不自動整理" } } } }));
    expect(await n.pageFields("p1")).toEqual({ url: "https://a.com/x", originalUrl: "https://a.com/x?s=1",
      supplement: "補充", category: "學習資源", adoption: null, model: "", status: "待整理", gone: false });
  });
});

describe("progressRatio（管理畫面的圖形進度條）", () => {
  it("把文字進度條那一行換成數字，比例另外回傳；沒有進度條時比例是 null", () => {
    const text = `補讀中：一頁一頁重新讀取並分類\n${progressBar(3, 10)}\n已補 3・略過 0・失敗 0`;
    expect(progressRatio(text)).toEqual({ text: "補讀中：一頁一頁重新讀取並分類\n3/10（30%）\n已補 3・略過 0・失敗 0", ratio: 0.3 });
    expect(progressRatio(`補讀完成\n${progressBar(0, 0)}`).ratio).toBe(1);
    expect(progressRatio("正在套用稽核建議到 Notion：還有 3 筆")).toEqual({ text: "正在套用稽核建議到 Notion：還有 3 筆", ratio: null });
  });
});
