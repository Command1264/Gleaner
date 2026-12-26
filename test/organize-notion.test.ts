// 階段 (e) 第 4 步第 1 段：Worker 寫卡片資料庫的 Notion 呼叫（建立、讀回、依來源 Key 找卡片、移到垃圾桶）。
import { describe, expect, it } from "vitest";
import type { Card } from "../src/core/cards.ts";
import { cardBlocks } from "../src/core/card-blocks.ts";
import { ApiError } from "../src/http.ts";
import { Notion } from "../src/notion.ts";
import { NotionCards } from "../src/notion-cards.ts";

const card = (over: Partial<Card> = {}): Card => ({
  title: "測試卡片", category: "生活與其他", adoption: "觀察", summary: "摘要。", points: ["一", "二", "三"],
  sources: [{ key: "x:1", url: "https://x.com/a/status/1" }, { key: "media:2", url: "" }], tags: ["健康"],
  created: "2026-12-02", updated: "2026-12-02", linkStatus: "正常", ...over,
});

type Call = { path: string; method: string; body: unknown };
/** 只記錄呼叫、依路徑回應的假 Notion。 */
function fake<T extends Notion>(client: T, respond: (c: Call) => unknown): { client: T; calls: Call[] } {
  const calls: Call[] = [];
  client.call = (async (path: string, method = "GET", body?: unknown) => {
    const c = { path, method, body };
    calls.push(c);
    const r = respond(c);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof client.call;
  return { client, calls };
}

const rt = (s: string) => [{ plain_text: s }];
const pageProps = (c: Card) => ({
  Name: { title: rt(c.title) }, 分類: { select: { name: c.category } }, 建議: { select: { name: c.adoption } },
  標籤: { multi_select: (c.tags ?? []).map((name) => ({ name })) },
  來源網址: { rich_text: rt(c.sources.map((s) => s.url).filter(Boolean).join("\n")) },
  來源Key: { rich_text: rt(c.sources.map((s) => s.key).join("\n")) },
  建立日期: { date: { start: c.created } }, 更新日期: { date: { start: c.updated } }, 連結狀態: { select: { name: c.linkStatus } },
});

describe("NotionCards 寫卡片", () => {
  it("建立卡片頁：parent 是卡片 data source，欄位與內文一次送出", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ id: "card-1" }));
    expect(await client.createCard(card())).toBe("card-1");
    expect(calls).toHaveLength(1);
    const body = calls[0].body as { parent: unknown; properties: Record<string, unknown>; children: unknown[] };
    expect(calls[0]).toMatchObject({ path: "pages", method: "POST" });
    expect(body.parent).toEqual({ type: "data_source_id", data_source_id: "cards-ds" });
    expect(body.properties.Name).toEqual({ title: [{ type: "text", text: { content: "測試卡片" } }] });
    expect(body.children).toEqual(cardBlocks(card()));
  });

  it("超過 100 個區塊時，第一批跟著建立，其餘每 100 個追加一次", async () => {
    const many = card({ transcripts: Array.from({ length: 250 }, (_, i) => ({ label: `段 ${i}`, text: "x" })) });
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ id: "card-1" }));
    await client.createCard(many);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST pages", "PATCH blocks/card-1/children", "PATCH blocks/card-1/children"]);
    const sizes = calls.map((c) => ((c.body as { children: unknown[] }).children).length);
    expect(sizes[0]).toBe(100);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(cardBlocks(many).length);
  });

  it("沒有回傳 ID 時丟錯（結果不明，由呼叫端依來源 Key 查證）", async () => {
    const { client } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({}));
    await expect(client.createCard(card())).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("依來源 Key 找卡片：只算整行相同的 Key，不含垃圾桶", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ results: [
      { id: "c1", properties: { 來源Key: { rich_text: rt("x:10\nx:1") } } },
      { id: "c2", properties: { 來源Key: { rich_text: rt("x:12") } } },
      { id: "c3", in_trash: true, properties: { 來源Key: { rich_text: rt("x:1") } } },
    ], has_more: false }));
    expect(await client.findCardsByKey("x:1")).toEqual(["c1"]);
    expect(calls[0]).toMatchObject({ path: "data_sources/cards-ds/query", method: "POST",
      body: { filter: { property: "來源Key", rich_text: { contains: "x:1" } } } });
  });

  it("依來源網址找卡片：查影片 ID 或貼文代碼，逐行確認是同一個來源，不含垃圾桶", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ results: [
      { id: "c1", properties: { 來源網址: { rich_text: rt("https://example.com/\nhttps://www.threads.com/@a/post/Code1?xmt=old") } } },
      { id: "c2", properties: { 來源網址: { rich_text: rt("https://www.threads.com/@a/post/Code12") } } },
      { id: "c3", in_trash: true, properties: { 來源網址: { rich_text: rt("https://www.threads.com/@a/post/Code1") } } },
    ], has_more: false }));
    expect(await client.findCardsByUrl("https://www.threads.com/@a/post/Code1")).toEqual(["c1"]);
    expect(calls[0]).toMatchObject({ body: { filter: { property: "來源網址", rich_text: { contains: "Code1" } } } });
    expect(await client.findCardsByUrl("telegram-file:x")).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("讀回：欄位與內文段落都在才算通過；不符時列出哪裡不符", async () => {
    const c = card();
    const headings = [{ type: "heading_2", heading_2: { rich_text: rt("重點") } }, { type: "heading_2", heading_2: { rich_text: rt("來源") } }];
    const ok = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), ({ path }) => path.startsWith("pages/")
      ? { properties: pageProps(c), in_trash: false }
      : { results: [{ type: "paragraph" }, ...headings], has_more: false });
    expect(await ok.client.verifyCard("card-1", c)).toEqual([]);

    const bad = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), ({ path }) => path.startsWith("pages/")
      ? { properties: { ...pageProps(c), Name: { title: rt("別的標題") }, 來源Key: { rich_text: rt("x:1") } }, in_trash: false }
      : { results: [{ type: "paragraph" }, headings[0]], has_more: false });
    expect(await bad.client.verifyCard("card-1", c)).toEqual(["title", "keys", "content"]);

    const gone = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => new ApiError("not_found", 404));
    expect(await gone.client.verifyCard("card-1", c)).toEqual(["missing"]);
  });
});

describe("Notion 移到垃圾桶", () => {
  it("PATCH in_trash: true；已經讀不到（404）也算完成", async () => {
    const { client, calls } = fake(new Notion("t", "inbox-ds", { wait: async () => {} }), () => ({ id: "p1", in_trash: true }));
    await client.trashPage("p1");
    expect(calls[0]).toEqual({ path: "pages/p1", method: "PATCH", body: { in_trash: true } });
    const gone = fake(new Notion("t", "inbox-ds", { wait: async () => {} }), () => new ApiError("not_found", 404));
    await expect(gone.client.trashPage("p1")).resolves.toBeUndefined();
    const fail = fake(new Notion("t", "inbox-ds", { wait: async () => {} }), () => new ApiError("remote_error", 500));
    await expect(fail.client.trashPage("p1")).rejects.toMatchObject({ status: 500 });
  });
});

describe("第 2 段：併入與內容太少", () => {
  const link = (text: string, url: string) => ({ plain_text: text, href: url });
  const sourceSection = [
    { id: "h1", type: "heading_2", heading_2: { rich_text: rt("重點") } },
    { id: "p1", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("一") } },
    { id: "h2", type: "heading_2", heading_2: { rich_text: rt("來源") } },
    { id: "s1", type: "bulleted_list_item", bulleted_list_item: { rich_text: [link("Alice：https://x.com/a/status/1", "https://x.com/a/status/1")] } },
    { id: "s2", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("Telegram 分享的媒體") } },
    { id: "t1", type: "toggle", toggle: { rich_text: rt("逐字稿") } },
  ];

  it("併入：在對應來源底下加一行分享紀錄，回傳新區塊 ID", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), ({ method }) =>
      method === "GET" ? { results: sourceSection, has_more: false } : { results: [{ id: "new-1" }] });
    expect(await client.appendShare("card-1", ["https://other.example/", "https://x.com/a/status/1"], "分享日期：2026-12-02")).toBe("new-1");
    expect(calls[1]).toMatchObject({ path: "blocks/s1/children", method: "PATCH",
      body: { children: [{ type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ text: { content: "分享日期：2026-12-02" } }] } }] } });
    expect(await client.appendShare("card-1", null, "分享日期：2026-12-02")).toBe("new-1");
    expect(calls[3].path).toBe("blocks/s2/children");
  });

  it("併入：找不到對應的來源時不寫，丟出 card_source_not_found", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ results: sourceSection, has_more: false }));
    await expect(client.appendShare("card-1", ["https://other.example/"], "x")).rejects.toMatchObject({ code: "card_source_not_found" });
    expect(calls).toHaveLength(1);
  });

  it("主題卡併入（ADR 0009）：讀版面、插在指定區塊後面（position: after_block）、改摘要段落、改標題與來源欄位", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), ({ method, path }) =>
      method === "GET" && path.startsWith("blocks/") ? { results: [
        { id: "h", type: "heading_2", heading_2: { rich_text: rt("來源") } }, { id: "s1", type: "bulleted_list_item" },
        { id: "p", type: "paragraph", paragraph: { rich_text: rt("摘要") } }], has_more: false }
        : method === "GET" ? { properties: { Name: { title: rt("舊標題") }, 來源Key: { rich_text: rt("k1\nk2") },
          來源網址: { rich_text: rt("https://a.example") } } }
          // 回應除了新區塊，還列出插入位置後面原有的區塊（2026-12-13 實測）。
          : { results: [{ id: "n1", type: "paragraph" }, { id: "n2", type: "paragraph" }, { id: "p", type: "paragraph" }] });
    expect(await client.topicLayout("card-1")).toEqual({ lastSource: "s1", sources: 1, summaryId: "p", summary: "摘要" });
    expect(await client.topicProps("card-1")).toEqual({ title: "舊標題", keys: ["k1", "k2"], urls: ["https://a.example"] });
    const blocks = [{ object: "block" as const, type: "paragraph", paragraph: { rich_text: [] } }];
    expect(await client.insertAfter("card-1", "s1", [...blocks, ...blocks])).toEqual(["n1", "n2"]);
    expect(calls.at(-1)).toMatchObject({ path: "blocks/card-1/children", method: "PATCH",
      body: { position: { type: "after_block", after_block: { id: "s1" } } } });
    await expect(client.insertAfter("card-1", "s1", [{ object: "block" as const, type: "heading_3", heading_3: { rich_text: [] } }]))
      .rejects.toMatchObject({ code: "invalid_response" });
    expect(await client.blocksAfter("card-1", "h", 2)).toEqual([{ id: "s1", type: "bulleted_list_item", text: "" },
      { id: "p", type: "paragraph", text: "摘要" }]);
    expect(await client.blocksAfter("card-1", "missing", 1)).toEqual([]);
    await client.setParagraph("p", "新摘要", "card-1");
    expect(calls.at(-1)).toMatchObject({ path: "blocks/p", method: "PATCH",
      body: { paragraph: { rich_text: [{ text: { content: "新摘要" } }] } } });
    await client.setTopicProps("card-1", { title: "新標題", keys: ["k1", "k3"], urls: ["https://a.example", "https://b.example"],
      updated: "2026-12-13T10:00:00+08:00" });
    expect(calls.at(-1)).toEqual({ path: "pages/card-1", method: "PATCH", body: { properties: {
      Name: { title: [{ type: "text", text: { content: "新標題" } }] },
      來源Key: { rich_text: [{ type: "text", text: { content: "k1\nk3" } }] },
      來源網址: { rich_text: [{ type: "text", text: { content: "https://a.example\nhttps://b.example" } }] },
      更新日期: { date: { start: "2026-12-13T10:00:00+08:00" } } } } });
  });

  it("更新日期與標「待人工補充」（寫 Status，#114）", async () => {
    const cards = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({}));
    await cards.client.touchCard("card-1", "2026-12-02");
    expect(cards.calls[0]).toEqual({ path: "pages/card-1", method: "PATCH", body: { properties: { 更新日期: { date: { start: "2026-12-02" } } } } });
    const inbox = fake(new Notion("t", "inbox-ds", { wait: async () => {} }), () => ({}));
    await inbox.client.markNeedsInfo("p1");
    expect(inbox.calls[0]).toEqual({ path: "pages/p1", method: "PATCH", body: { properties: { Status: { select: { name: "待人工補充" } } } } });
  });

  it("復原時標「不自動整理」寫 Status（#114）", async () => {
    const inbox = fake(new Notion("t", "inbox-ds", { wait: async () => {} }), () => ({}));
    await inbox.client.markOptOut("p1");
    expect(inbox.calls[0]).toEqual({ path: "pages/p1", method: "PATCH", body: { properties: { Status: { select: { name: "不自動整理" } } } } });
    // 「重新整理」改回「待整理」（#215）。
    await inbox.client.markNew("p1");
    expect(inbox.calls[1]).toEqual({ path: "pages/p1", method: "PATCH", body: { properties: { Status: { select: { name: "待整理" } } } } });
  });

  it("X 長文或文章的原文（人工補充）加在卡片最後：「人工補充」標題加段落，回傳加上的區塊 ID（2026-12-06）", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }),
      () => ({ results: [{ id: "h1" }, { id: "p1" }, { id: "p2" }] }));
    expect(await client.appendSupplement("card-1", ` ${"字".repeat(2000)} `)).toEqual(["h1", "p1", "p2"]);
    expect(calls[0]).toMatchObject({ path: "blocks/card-1/children", method: "PATCH",
      body: { children: [{ type: "heading_2", heading_2: { rich_text: [{ text: { content: "人工補充" } }] } },
        { type: "paragraph", paragraph: { rich_text: [{ text: { content: "字".repeat(1800) } }] } },
        { type: "paragraph", paragraph: { rich_text: [{ text: { content: "字".repeat(200) } }] } }] } });
    // 回應的區塊數對不上：當成結果不明，丟錯（呼叫端重試前先看記下的區塊 ID）。
    const short = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ results: [{ id: "h1" }] }));
    await expect(short.client.appendSupplement("card-1", "原文")).rejects.toMatchObject({ code: "invalid_response" });
    // 原文超過一次請求的區塊上限：不截斷、不寫入，丟錯讓收件匣頁面留著（不會刪掉沒寫進卡片的原文）。
    const long = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ results: [] }));
    await expect(long.client.appendSupplement("card-1", "字".repeat(1800 * 100))).rejects.toMatchObject({ code: "supplement_too_long" });
    expect(long.calls).toEqual([]);
  });

  it("分類寫回時可以同一次改 Status（自動整理關閉、X 長文只讀到開頭時標「待人工補充」）；沒給時不動 Status", async () => {
    const inbox = fake(new Notion("t", "inbox-ds", { wait: async () => {} }), () => ({}));
    const result = { category: "生活與其他", adoption: "觀察", summary: "摘要", tags: [], confidence: 0.9 };
    await inbox.client.writeClassification("p1", { result, scope: "網址", model: "m", at: "2026-12-06T00:00:00Z", status: "待人工補充" });
    await inbox.client.writeClassification("p1", { result, scope: "網址", model: "m", at: "2026-12-06T00:00:00Z" });
    const props = inbox.calls.map((c) => (c.body as { properties: Record<string, unknown> }).properties);
    expect(props[0].Status).toEqual({ select: { name: "待人工補充" } });
    expect(props[1]).not.toHaveProperty("Status");
  });
});

describe("第 3 段：卡片圖片的讀回", () => {
  it("圖片區塊少於上傳的張數時讀回不通過", async () => {
    const c = card();
    const headings = [{ type: "heading_2", heading_2: { rich_text: rt("重點") } }, { type: "heading_2", heading_2: { rich_text: rt("來源") } }];
    const respond = (images: number) => ({ path }: Call) => path.startsWith("pages/")
      ? { properties: pageProps(c), in_trash: false }
      : { results: [{ type: "paragraph" }, ...headings, ...Array.from({ length: images }, () => ({ type: "image" }))], has_more: false };
    expect(await fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), respond(2)).client.verifyCard("card-1", c, { images: 2 })).toEqual([]);
    expect(await fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), respond(1)).client.verifyCard("card-1", c, { images: 2 })).toEqual(["images"]);
  });

  it("建立卡片時把圖片區塊一起送出", async () => {
    const { client, calls } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ id: "card-1" }));
    await client.createCard(card(), { uploads: ["up-1"], imageNote: null });
    const children = (calls[0].body as { children: Array<{ type: string }> }).children;
    expect(children.filter((b) => b.type === "image")).toHaveLength(1);
  });
});

describe("第 4 段：欄位檢查", () => {
  it("columns：卡片資料庫有「可能同主題」關聯欄位、「分類信心」數字欄位才算（一次查詢）", async () => {
    const yes = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }),
      () => ({ properties: { 可能同主題: { type: "relation" }, 分類信心: { type: "number" } } }));
    expect(await yes.client.columns()).toEqual({ related: true, confidence: true });
    const no = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ properties: { Name: { type: "title" }, 分類信心: { type: "rich_text" } } }));
    expect(await no.client.columns()).toEqual({ related: false, confidence: false });
  });
});

describe("NotionCards.content（reread_card，ADR 0009）", () => {
  it("讀欄位、內文與收合區塊的文字；卡片在垃圾桶時 null", async () => {
    const props = {
      Name: { title: rt("Mia 的遊戲") }, 分類: { select: { name: "AI 工具" } }, 標籤: { multi_select: [{ name: "Claude" }] },
      來源網址: { rich_text: rt("https://youtu.be/x\nhttps://example.com") },
    };
    const { client } = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), ({ path }) => {
      if (path === "pages/card-1") return { properties: props };
      if (path.startsWith("blocks/card-1/children")) {
        return { results: [
          { id: "b1", type: "paragraph", paragraph: { rich_text: rt("摘要") } },
          { id: "t1", type: "toggle", has_children: true, toggle: { rich_text: rt("逐字稿（影片）") } },
        ] };
      }
      if (path.startsWith("blocks/t1/children")) {
        return { results: [{ type: "paragraph", paragraph: { rich_text: rt("第一段") } },
          { type: "paragraph", paragraph: { rich_text: rt("第二段") } }] };
      }
      return new ApiError("not_found", 404);
    });
    expect(await client.content("card-1")).toEqual({ title: "Mia 的遊戲", category: "AI 工具", tags: ["Claude"],
      urls: ["https://youtu.be/x", "https://example.com"], body: "摘要", toggles: [{ label: "逐字稿（影片）", text: "第一段\n第二段" }] });
    const trashed = fake(new NotionCards("t", "cards-ds", { wait: async () => {} }), () => ({ properties: props, in_trash: true }));
    expect(await trashed.client.content("card-1")).toBeNull();
  });
});
