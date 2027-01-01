// 階段 (b) 自動分類：純函式、網頁標題擷取、模型介面、Notion 寫入，以及 DO 的分類佇列。全部不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { NotionBlock } from "../src/core/notion-text.ts";
import { parseUpdate } from "../src/core/message.ts";
import {
  CATEGORIES, UNKNOWN_CATEGORY, buildPrompt, noteText, parseResult, readingScope, splitTags,
  linkReadingBlock, linkReadingMarker,
} from "../src/core/classify.ts";
import { statusText } from "../src/core/status-text.ts";
import { resetAt } from "../src/core/usage.ts";
import { ApiError } from "../src/http.ts";
import type { ClassifyResult } from "../src/core/classify.ts";
import { DEFAULT_TAXONOMY } from "../src/core/taxonomy.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import type { ClassifyPrompt } from "../src/llm.ts";
import { ALERT_INTERVAL_SECONDS, CLASSIFY_MAX_ATTEMPTS, MONTHLY_BUDGET_USD, budgetFromEnv } from "../src/inbox-do.ts";
import { ModelRouter, WORKERS_AI_MAX_USER, WorkersAiModel, classifierFromEnv, modelsFromSpec } from "../src/llm.ts";
import { MAX_READ_TEXT } from "../src/core/classify.ts";
import { blueskyPost, downloadLinkVideo, extractArticle, fetchMeta, INSTAGRAM_UNREAD, isoDurationSeconds, parseHtmlMeta,
  parseInstagramOg, parseThreadsOg, parseXPost, xStatusId, xSyndicationToken, youtubeChapters, youtubeVideoId } from "../src/metadata.ts";
import { MAX_ARTICLE_TEXT } from "../src/platforms/html.ts";
import { MAX_THREAD_POSTS } from "../src/platforms/thread.ts";
import { X_ARTICLE_INCOMPLETE, X_LONG_INCOMPLETE, articleText, parseFxPost, parseFxThread, parseFxTwitter } from "../src/platforms/x.ts";
import { CLASSIFY_FIELDS, Notion } from "../src/notion.ts";

const OWNER = 42;
const START = 1800000000;
/** 測試用的 env 替身：只有要測的欄位（例如 AI 只有 run），不是完整的 Env。 */
const fakeEnv = (values: Record<string, unknown>) => values as unknown as Partial<Env>;

type Toggle = { rich_text: { text: { content: string } }[]; children: { paragraph: { rich_text: { text: { content: string } }[] } }[] };
// NotionBlock 的內容欄位型別是 unknown，讀收合區塊時轉成需要的形狀。
const toggleOf = (block: NotionBlock | null) => (block as unknown as { toggle: Toggle }).toggle;

const good = (extra = {}) => ({ category: "自動化與MCP", adoption: "試用", summary: "一個 MCP server。",
  tags: ["MCP"], confidence: 0.9, ...extra });

describe("網址讀到的內容寫進頁面", () => {
  const text = (block: NotionBlock | null) => toggleOf(block).children.map((b) => b.paragraph.rich_text[0].text.content).join("");
  it("網頁：標題、作者、簡介與正文節錄寫成收合區塊，標記用來源 Key", () => {
    const block = linkReadingBlock({ kind: "html", title: "Craft Anything", author: "storytold", description: "Rust 寫的引擎",
      body: "正文".repeat(1500), skipped: null }, "k1");
    expect(toggleOf(block).rich_text[0].text.content).toBe(linkReadingMarker("k1"));
    expect(linkReadingMarker("k1")).toBe("inbox-reading:link:k1");
    const t = text(block);
    expect(t).toContain("網址讀到的內容（自動擷取）");
    expect(t).toContain("標題：Craft Anything");
    expect(t).toContain("作者：storytold");
    expect(t).toContain("簡介：Rust 寫的引擎");
    expect(t).toContain("網頁正文（節錄，自動擷取）：正文正文");
    // Notion 每段 2,000 字以內：長正文切成多段。
    expect(toggleOf(block).children.length).toBeGreaterThan(1);
  });

  it("YouTube：影片說明、章節、熱門留言；X 貼文：貼文內容與引用", () => {
    const yt = text(linkReadingBlock({ kind: "youtube", title: "T", description: "說明", seconds: 65,
      chapters: ["0:00 開場"], comments: ["好看"] }, "k"));
    expect(yt).toContain("影片長度：1 分 05 秒");
    expect(yt).toContain("影片說明：說明");
    expect(yt).toContain("章節：0:00 開場");
    expect(yt).toContain("熱門留言：「好看」");
    const x = text(linkReadingBlock({ kind: "x_post", title: "", author: "a", description: "全文", quoted: "被引用" }, "k"));
    expect(x).toContain("貼文內容：全文");
    expect(x).toContain("引用的貼文：被引用");
  });

  it("沒讀到內容（失敗、跳過、只有作者）時不寫", () => {
    expect(linkReadingBlock(null, "k")).toBeNull();
    expect(linkReadingBlock({ kind: null, skipped: "網頁回應 404" }, "k")).toBeNull();
    expect(linkReadingBlock({ kind: "oembed", title: "", author: "a", description: "" }, "k")).toBeNull();
  });
});

describe("分類純函式", () => {
  it("備註：去掉網址後的文字", () => {
    expect(noteText("好用 https://a.com/x 推薦\nhttps://b.com")).toBe("好用 推薦");
    expect(noteText("https://a.com/x")).toBe("");
  });

  it("閱讀範圍寫明讀到什麼，抓不到時附原因", () => {
    expect(readingScope({ note: "", meta: { kind: null, skipped: "Instagram 不抓" } })).toBe("網址（Instagram 不抓）");
    // 正文被截在上限時註明只讀前段（2026-12-13）。
    expect(readingScope({ note: "", meta: { kind: "html", title: "長文", body: `${"字".repeat(MAX_READ_TEXT - 1)}…` } }))
      .toBe("網址＋網頁標題、簡介與正文（正文超過 12,000 字，只讀前段）");
    expect(readingScope({ note: "", meta: { kind: "html", title: "短文", body: "字".repeat(100) } })).toBe("網址＋網頁標題、簡介與正文");
    expect(readingScope({ note: "x", meta: { kind: "html", title: "T", skipped: null } })).toBe("網址＋分享備註＋網頁標題與簡介");
    expect(readingScope({ note: "", meta: { kind: "oembed", title: "T", skipped: null } })).toBe("網址＋oEmbed 標題與作者");
    // X 的 oEmbed 沒有標題，讀到的是貼文本身
    expect(readingScope({ note: "", meta: { kind: "oembed", title: "", description: "貼文", skipped: null } }))
      .toBe("網址＋oEmbed 貼文內容與作者");
  });

  it("向 Exa 補讀的 YouTube 字幕與 Threads 全文寫進閱讀範圍，並交給模型（2026-12-07）", () => {
    expect(readingScope({ note: "", meta: { kind: "youtube", title: "T", description: "說明", transcript: "字幕" } }))
      .toBe("網址＋YouTube 標題、說明與字幕");
    expect(readingScope({ note: "", meta: { kind: "oembed", title: "T", transcript: "字幕" } })).toBe("網址＋oEmbed 標題與作者＋YouTube 字幕");
    expect(readingScope({ note: "", meta: { kind: "threads", description: "全文", fullText: true } })).toBe("網址＋Threads 貼文全文與作者");
    const block = linkReadingBlock({ kind: "youtube", title: "T", transcript: "大家好" }, "k");
    expect(JSON.stringify(block)).toContain("影片字幕（節錄，經 Exa 取得）：大家好");
    expect(buildPrompt({ url: "https://youtu.be/p5bC9gIP3hQ", notes: "", meta: { kind: "youtube", title: "T", transcript: "大家好" }, tags: [] })
      .user).toContain("影片字幕（節錄，經 Exa 取得）：大家好");
  });

  it("摘要要求 2～4 句、300 字以內", () => {
    expect(buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: [] }).system).toContain("2～4 句、300 字以內");
  });

  it("X 貼文：內文標成「貼文內容」；有內容時不准寫「只有網址」；HTML 符號轉成文字", () => {
    const { system, user } = buildPrompt({ url: "https://x.com/a/status/1", notes: "",
      meta: { kind: "oembed", title: "", author: "Matt", description: "2,000 commits later" }, tags: [] });
    expect(user).toContain("貼文內容：2,000 commits later");
    expect(user).not.toContain("簡介：");
    expect(system).toContain("有提供標題、內容、備註、逐字稿或圖片描述時");
    expect(parseHtmlMeta('<meta property="og:description" content="a &mdash; b &hellip; it&rsquo;s">').description)
      .toBe("a — b … it’s");
  });

  it("提示詞列出全部分類與既有標籤，沒有資料就不放那一行", () => {
    const { system, user } = buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: ["MCP", "測試"] });
    for (const [name] of CATEGORIES) expect(system).toContain(name);
    // 2026-12-04：ArtCraft（取代 Adobe 的創作套件）被分到生活與其他；創作軟體屬內容創作。
    expect(system).toContain("- 內容創作：寫作、影音製作、修圖剪輯與設計等創作軟體");
    expect(user).toBe("網址：https://a.com\n既有標籤：MCP、測試");
    // Claude 用的分段：既有標籤在前（可快取），這筆素材的內容在後。
    expect(buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: ["MCP", "測試"] }).userParts)
      .toEqual({ shared: "既有標籤：MCP、測試", page: "網址：https://a.com" });
  });

  // 既有標籤快照（2026-12-06 使用者同意）：快取還有效時沿用上次的清單，之後新增的標籤接在快取之後，
  // 模型看到的標籤與順序和 Notion 一樣，只是分成兩行。
  it("既有標籤分成快照與之後新增：順序照 Notion，完整文字不變", () => {
    const p = buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: ["MCP", "測試", "新標籤"], cachedTags: ["MCP", "測試"] });
    expect(p.userParts).toEqual({ shared: "既有標籤：MCP、測試", added: "既有標籤（續）：新標籤", page: "網址：https://a.com" });
    expect(p.user).toBe("網址：https://a.com\n既有標籤：MCP、測試、新標籤");
    // 快照和現在一樣時沒有續行；籠統的標籤兩邊都不給模型看。
    expect(buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: ["MCP", "AI"], cachedTags: ["MCP", "AI"] }).userParts)
      .toEqual({ shared: "既有標籤：MCP", page: "網址：https://a.com" });
  });

  it("splitTags：快照都還在才沿用，否則換成現在的清單", () => {
    expect(splitTags(["A", "B", "C"], ["A", "B"])).toEqual({ cached: ["A", "B"], added: ["C"] });
    // Notion 上調整了順序：沿用快照的順序，新增的照 Notion 的順序接在後面。
    expect(splitTags(["C", "B", "A", "D"], ["A", "B"])).toEqual({ cached: ["A", "B"], added: ["C", "D"] });
    // 快照裡的標籤被刪掉或改名：不沿用（模型不能看到已經不存在的標籤）。
    expect(splitTags(["A", "C"], ["A", "B"])).toEqual({ cached: ["A", "C"], added: [] });
    expect(splitTags(["A", "B"], null)).toEqual({ cached: ["A", "B"], added: [] });
  });

  it("輸出驗證：分類或建議不在清單就丟錯；可以處理包在文字裡的 JSON", () => {
    expect(() => parseResult(good({ category: "AI" }), [])).toThrow("model_output_bad_category");
    expect(() => parseResult(good({ adoption: "很好" }), [])).toThrow("model_output_bad_adoption");
    expect(() => parseResult("抱歉", [])).toThrow("model_output_not_json");
    expect(() => parseResult("{壞掉}", [])).toThrow("model_output_not_json");
    expect(parseResult(`結果：\n\`\`\`json\n${JSON.stringify(good())}\n\`\`\``, ["MCP"]).category).toBe("自動化與MCP");
  });

  it("信心低於 0.6 改成待補資料；標籤最多 5 個、新標籤最多 1 個、逗號換掉；摘要過長截斷", () => {
    const r = parseResult(good({ confidence: 0.4, tags: ["MCP", "新A", "新B", "MCP", "a,b", "x", "y", "z"],
      summary: "字".repeat(400) }), ["MCP", "x", "y", "z", "a b"]);
    expect(r.category).toBe(UNKNOWN_CATEGORY);
    expect(r.tags).toEqual(["MCP", "新A", "a b", "x", "y"]);
    expect(r.summary).toHaveLength(300);
    expect(r.confidence).toBe(0.4);
    expect(parseResult(good({ confidence: 7 }), []).confidence).toBe(1);
  });

  it("讀到內容但信心 0.3～0.6：保留模型的分類並標成待確認；沒讀到內容或低於 0.3 才改成待補資料（#107）", () => {
    expect(parseResult(good({ confidence: 0.5 }), [], { hasContent: true }))
      .toMatchObject({ category: "自動化與MCP", uncertain: true, confidence: 0.5 });
    expect(parseResult(good({ confidence: 0.3 }), [], { hasContent: true })).toMatchObject({ category: "自動化與MCP", uncertain: true });
    expect(parseResult(good({ confidence: 0.25 }), [], { hasContent: true })).toMatchObject({ category: UNKNOWN_CATEGORY });
    expect(parseResult(good({ confidence: 0.5 }), [], { hasContent: false })).toMatchObject({ category: UNKNOWN_CATEGORY });
    const sure = parseResult(good({ confidence: 0.8 }), [], { hasContent: true });
    expect(sure.category).toBe("自動化與MCP");
    expect(sure.uncertain).toBeFalsy();
  });

  it("籠統標籤（AI、工具、開源…）一律丟掉，也不佔新標籤名額；大小寫與空白不影響", () => {
    // 正式環境第一筆分類：收件匣還沒有標籤，模型給 ["AI", …]，新標籤只能 1 個，結果只剩「AI」。
    expect(parseResult(good({ tags: ["AI", "PDF轉Markdown", "開源"] }), []).tags).toEqual(["PDF轉Markdown"]);
    expect(parseResult(good({ tags: ["ai", "A I", "Open Source", "人工智慧", "LLM", "MCP"] }), ["AI", "MCP"]).tags)
      .toEqual(["MCP"]);
  });

  it("提示詞不把籠統的既有標籤給模型看，並明講不要用籠統詞", () => {
    const { system, user } = buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: ["AI", "MCP"] });
    expect(user).toBe("網址：https://a.com\n既有標籤：MCP");
    expect(system).toContain("不要用籠統的詞");
    expect(buildPrompt({ url: "https://a.com", notes: "", meta: null, tags: ["AI"] }).user).toContain("既有標籤：（還沒有）");
  });
});

describe("網頁標題與簡介", () => {
  const html = (body: string, type = "text/html; charset=utf-8", status = 200) =>
    async () => new Response(body, { status, headers: { "content-type": type } });

  it("讀 og 標籤（屬性順序不固定），沒有時退回 <title>；解碼 HTML entity", () => {
    expect(parseHtmlMeta(`<meta content="簡介 &amp; 說明" property="og:description"><meta property="og:title" content="標題&#39;s">`))
      .toEqual({ title: "標題's", description: "簡介 & 說明" });
    expect(parseHtmlMeta("<title> 只有 title </title>")).toEqual({ title: "只有 title", description: "" });
  });

  it("content 跨行的 meta 也讀得到（Threads 的 og:description）", () => {
    expect(parseHtmlMeta(`<meta property="og:description" content="第一行
第二行" />`).description).toBe("第一行 第二行");
  });

  it("YouTube 與 X 走 oEmbed", async () => {
    const urls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      return new Response(JSON.stringify({ title: "影片", author_name: "作者", html: "<p>內文</p>" }));
    };
    expect(await fetchMeta("https://youtu.be/abc", { fetcher }))
      .toEqual({ kind: "oembed", title: "影片", author: "作者", description: "內文", skipped: null, finalUrl: "https://youtu.be/abc" });
    // X 貼文先試 syndication，再試 fxtwitter；回應裡都沒有貼文時退回 oEmbed。
    expect((await fetchMeta("https://x.com/a/status/1", { fetcher }))?.kind).toBe("oembed");
    expect(urls[0]).toMatch(/^https:\/\/www\.youtube\.com\/oembed\?/u);
    expect(urls[1]).toBe(`https://cdn.syndication.twimg.com/tweet-result?id=1&token=${xSyndicationToken("1")}`);
    expect(urls[2]).toBe("https://api.fxtwitter.com/status/1");
    expect(urls[3]).toMatch(/^https:\/\/publish\.twitter\.com\/oembed\?/u);
  });

  it("讀一般網頁送瀏覽器常見的 Accept，不混 application/json（techapple.com 對 text/html,application/json 回 502，2026-12-06 實測）", async () => {
    const accepts: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      accepts.push(new Headers(init?.headers).get("accept") ?? "");
      return new Response("<meta property='og:title' content='T'>", { headers: { "content-type": "text/html" } });
    };
    expect((await fetchMeta("https://techapple.com/archives/67333", { fetcher })).title).toBe("T");
    expect(accepts).toEqual(["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"]);
  });

  it("失敗都不丟錯：非 200、不是 HTML、逾時、沒有標題", async () => {
    expect((await fetchMeta("https://a.com", { fetcher: html("", "text/html", 404) })).skipped).toBe("網頁回應 404");
    expect((await fetchMeta("https://a.com/x.pdf", { fetcher: html("%PDF", "application/pdf") })).skipped).toBe("不是 HTML 網頁");
    expect((await fetchMeta("https://a.com", { fetcher: async () => { throw new Error("timeout"); } })).skipped)
      .toBe("讀取失敗或逾時");
    expect((await fetchMeta("https://a.com", { fetcher: html("<p>無</p>") })).skipped).toBe("網頁沒有標題或簡介");
    expect((await fetchMeta("https://a.com", { fetcher: html("<meta property='og:title' content='T'>") })).title).toBe("T");
  });

  it("讀取失敗時回報失敗種類與狀態碼（#115）：明確拒絕、頁面不存在、暫時性錯誤、其他 4xx", async () => {
    expect((await fetchMeta("https://a.com", { fetcher: html("", "text/html", 403) })).problem)
      .toEqual({ kind: "refused", status: 403 });
    expect((await fetchMeta("https://a.com", { fetcher: html("", "text/html", 404) })).problem)
      .toEqual({ kind: "gone", status: 404 });
    expect((await fetchMeta("https://a.com", { fetcher: html("", "text/html", 503) })).problem)
      .toEqual({ kind: "transient", status: 503 });
    expect((await fetchMeta("https://a.com", { fetcher: html("", "text/html", 400) })).problem)
      .toEqual({ kind: "other", status: 400 });
    // 讀成功、或只是頁面沒有標題：沒有 problem。
    expect((await fetchMeta("https://a.com", { fetcher: html("<p>無</p>") })).problem).toBeUndefined();
    expect((await fetchMeta("https://a.com", { fetcher: html("<meta property='og:title' content='T'>") })).problem).toBeUndefined();
  });

  it("Cloudflare 驗證頁（cf-mitigated: challenge）算明確拒絕，即使狀態碼是 503 或 200（#115）", async () => {
    const challenge = (status: number) => async () =>
      new Response("<title>Just a moment...</title>", { status, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } });
    expect((await fetchMeta("https://a.com", { fetcher: challenge(503) })).problem)
      .toEqual({ kind: "refused", status: 503, challenge: true });
    const ok = await fetchMeta("https://a.com", { fetcher: challenge(200) });
    expect(ok.problem).toEqual({ kind: "refused", status: 200, challenge: true });
    expect(ok.kind).toBeNull();
  });

  it("逾時與連不上是暫時性錯誤（沒有狀態碼）；其他例外不算網站的問題（#115）", async () => {
    const timeout = async () => { throw new DOMException("timed out", "TimeoutError"); };
    expect((await fetchMeta("https://a.com", { fetcher: timeout })).problem).toEqual({ kind: "transient", status: null });
    const network = async () => { throw new TypeError("fetch failed"); };
    expect((await fetchMeta("https://a.com", { fetcher: network })).problem).toEqual({ kind: "transient", status: null });
    const bug = async () => { throw new Error("parse"); };
    expect((await fetchMeta("https://a.com", { fetcher: bug })).problem).toBeUndefined();
  });

  it("YouTube Data API 失敗：改用 oEmbed，並帶出 Data API 的狀態碼（#140，給失效通知用）", async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://www.googleapis.com/")) return new Response("{}", { status: 400 });
      return new Response(JSON.stringify({ title: "影片", author_name: "頻道" }), { headers: { "content-type": "application/json" } });
    };
    const meta = await fetchMeta("https://youtu.be/abcdefghijk", { fetcher, youtubeKey: "bad" });
    expect(meta).toMatchObject({ kind: "oembed", title: "影片", youtubeStatus: 400 });
  });

  it("oEmbed 端點回錯誤也回報（#115）；標成單則內容的問題，不計入網域黑名單（#136）", async () => {
    expect((await fetchMeta("https://youtu.be/abc", { fetcher: html("", "application/json", 403) })).problem)
      .toEqual({ kind: "refused", status: 403, item: true });
  });
});

// 形狀照 2026-11-29 實際的 syndication 回應（欄位節錄）。
const X_VIDEO_POST = {
  text: "Entering Twitter HQ – let that sink in! https://t.co/D68z4K2wq7", display_text_range: [0, 39],
  entities: { urls: [] }, user: { name: "Elon Musk", screen_name: "elonmusk" },
  mediaDetails: [{ type: "video", video_info: { duration_millis: 9301, variants: [
    { content_type: "application/x-mpegURL", url: "https://video.twimg.com/a/pl/x.m3u8" },
    { bitrate: 832000, content_type: "video/mp4", url: "https://video.twimg.com/a/vid/640x360/b.mp4?tag=14" },
    { bitrate: 256000, content_type: "video/mp4", url: "https://video.twimg.com/a/vid/480x270/a.mp4?tag=14" },
    { bitrate: 1, content_type: "video/mp4", url: "https://evil.example/x.mp4" },
  ] } }],
};

describe("X 貼文（階段 (c) 第 3 步）", () => {
  it("辨認貼文網址", () => {
    expect(xStatusId("https://x.com/jack/status/20")).toBe("20");
    expect(xStatusId("https://twitter.com/jack/status/20?s=46")).toBe("20");
    expect(xStatusId("https://mobile.twitter.com/i/web/status/123/photo/1")).toBe("123");
    expect(xStatusId("https://x.com/jack")).toBeNull();
    expect(xStatusId("https://x.com/i/spaces/1")).toBeNull();
    expect(xStatusId("https://notx.com/a/status/1")).toBeNull();
  });

  it("解析 syndication：去掉媒體短網址、展開 t.co、取最小的 mp4、只接受 video.twimg.com", () => {
    expect(parseXPost(X_VIDEO_POST)).toEqual({ text: "Entering Twitter HQ – let that sink in!", author: "Elon Musk @elonmusk",
      quoted: "", video: { url: "https://video.twimg.com/a/vid/480x270/a.mp4?tag=14", seconds: 9.301, gif: false } });
    expect(parseXPost({ text: "看這個 https://t.co/abc", display_text_range: [0, 20],
      entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://example.com/a" }] }, user: {} }))
      .toMatchObject({ text: "看這個 https://example.com/a", video: null });
    expect(parseXPost({ text: "短", note_tweet: { text: "長文全文" }, display_text_range: [0, 1] })?.text).toBe("長文全文");
    expect(parseXPost({ text: "", user: {} })).toBeNull();
    expect(parseXPost({ text: "x", mediaDetails: [{ type: "video", video_info: { variants: [
      { content_type: "video/mp4", url: "https://evil.example/x.mp4" }] } }] })?.video).toBeNull();
  });

  it("長貼文：note_tweet 只有 id、沒有全文時，完整保留 text 給的那段（套用 display_text_range、展開 t.co），標成只讀到開頭", () => {
    // 2026-12-06 實測：長貼文的 note_tweet 只有 { id }，text 只有前約 275 字。
    const head = "很長的開頭 https://t.co/abc";
    expect(parseXPost({ text: `${head} https://t.co/media`, display_text_range: [0, [...head].length],
      note_tweet: { id: "Tm90ZVR3ZWV0OjE=" },
      entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://example.com/a" }] }, user: { name: "P", screen_name: "p" } }))
      .toEqual({ text: "很長的開頭 https://example.com/a", author: "P @p", video: null, quoted: "", incomplete: X_LONG_INCOMPLETE });
    // 有全文時照舊用全文，不算不完整。
    expect(parseXPost({ text: "短", note_tweet: { id: "1", text: "長文全文" }, display_text_range: [0, 1] })).not.toHaveProperty("incomplete");
  });

  it("X 文章：article 的標題與 preview_text 寫進內容，只有 t.co 的 text 不留，標成只讀到標題與開頭", () => {
    // 2026-12-06 實測：文章的 text 只有一個 t.co 短網址，article 有 title、preview_text，沒有正文。
    expect(parseXPost({ text: "https://t.co/art", display_text_range: [0, 16],
      entities: { urls: [{ url: "https://t.co/art", expanded_url: "http://x.com/i/article/2114696368883429580" }] },
      article: { title: "文章標題", preview_text: "文章開頭約三十八個字", id: "1", rest_id: "2114696368883429580" },
      user: { name: "R", screen_name: "r" } }))
      .toEqual({ text: "文章開頭約三十八個字", title: "文章標題", author: "R @r", video: null, quoted: "", incomplete: X_ARTICLE_INCOMPLETE });
    // 只有標題也算讀到（不退回 oEmbed）。
    expect(parseXPost({ text: "", article: { title: "只有標題" } })).toMatchObject({ title: "只有標題", text: "" });
  });

  it("fetchMeta：X 文章寫成標題與開頭，閱讀範圍與提示詞註明原文不完整", async () => {
    const fetcher: typeof fetch = async () => new Response(JSON.stringify({ text: "https://t.co/art",
      article: { title: "文章標題", preview_text: "文章開頭" }, user: { name: "R", screen_name: "r" } }));
    const meta = await fetchMeta("https://x.com/r/status/2114696368883429580", { fetcher });
    expect(meta).toMatchObject({ kind: "x_post", title: "文章標題", description: "文章開頭", incomplete: X_ARTICLE_INCOMPLETE });
    expect(readingScope({ note: "", meta })).toBe(`網址＋X 貼文與作者（${X_ARTICLE_INCOMPLETE}）`);
    const user = buildPrompt({ url: "https://x.com/r/status/1", notes: "", meta, tags: [] }).user;
    expect(user).toContain("標題：文章標題");
    expect(user).toContain(`原文不完整：${X_ARTICLE_INCOMPLETE}`);
  });

  it("fxtwitter：長文回全文，文章正文轉成文字（清單加符號、圖片與分隔線略過），其他回 null", () => {
    // 2026-12-13 實測：長文 is_note_tweet 為 true、text 是全文；文章的 article.content.blocks 是 Draft.js 段落。
    expect(parseFxTwitter({ tweet: { is_note_tweet: true, text: "長文全文" } })).toEqual({ text: "長文全文" });
    expect(parseFxTwitter({ tweet: { is_note_tweet: false, text: "短貼文" } })).toBeNull();
    expect(articleText([{ type: "header-one", text: "小標" }, { type: "unstyled", text: "第一段" }, { type: "atomic", text: " " },
      { type: "unordered-list-item", text: "甲" }, { type: "ordered-list-item", text: "一" }, { type: "ordered-list-item", text: "二" },
      { type: "unstyled", text: "" }, null, { type: "ordered-list-item", text: "重新編號" }]))
      .toBe("小標\n第一段\n・甲\n1. 一\n2. 二\n1. 重新編號");
    expect(parseFxTwitter({ tweet: { article: { title: "文章標題", content: { blocks: [{ type: "unstyled", text: "正文" }] } } } }))
      .toEqual({ title: "文章標題", body: "正文" });
    expect(parseFxTwitter({ tweet: { article: { title: "只有圖", content: { blocks: [{ type: "atomic", text: " " }] } } } })).toBeNull();
    expect(parseFxTwitter({ code: 404 })).toBeNull();
    expect(parseFxTwitter(null)).toBeNull();
  });

  it("fetchMeta：長文只讀到開頭時向 fxtwitter 補讀全文，補到就不算不完整（#169）", async () => {
    const urls: { url: string; ua: string }[] = [];
    const fetcher: typeof fetch = async (url, options) => {
      urls.push({ url: String(url), ua: (options?.headers as Record<string, string>)["User-Agent"] });
      return String(url).startsWith("https://api.fxtwitter.com/") ? new Response(JSON.stringify({ code: 200, tweet: { is_note_tweet: true, text: "長文的全文" } }))
        : new Response(JSON.stringify({ text: "長文的", note_tweet: { id: "1" }, user: { name: "P", screen_name: "p" } }));
    };
    const meta = await fetchMeta("https://x.com/p/status/2131383369913274398", { fetcher });
    expect(meta).toMatchObject({ kind: "x_post", description: "長文的全文" });
    expect(meta).not.toHaveProperty("incomplete");
    expect(urls.map((u) => u.url)[1]).toBe("https://api.fxtwitter.com/status/2131383369913274398");
    expect(urls[1]!.ua).toBe("Mozilla/5.0 (compatible; GleanerBot/1.0)");
    expect(readingScope({ note: "", meta })).toBe("網址＋X 貼文全文與作者");
  });

  it("fetchMeta：X 文章向 fxtwitter 補讀正文，閱讀範圍寫文章全文、提示詞有正文；fxtwitter 失敗時照原本標不完整", async () => {
    const synd = JSON.stringify({ text: "https://t.co/art", article: { title: "文章標題", preview_text: "文章開頭" }, user: { name: "R", screen_name: "r" } });
    const ok: typeof fetch = async (url) => String(url).startsWith("https://api.fxtwitter.com/")
      ? new Response(JSON.stringify({ tweet: { article: { title: "文章標題", content: { blocks: [{ type: "unstyled", text: "完整的正文" }] } } } }))
      : new Response(synd);
    const meta = await fetchMeta("https://x.com/r/status/2124586834072330269", { fetcher: ok });
    expect(meta).toMatchObject({ kind: "x_post", title: "文章標題", description: "文章開頭", body: "完整的正文" });
    expect(meta).not.toHaveProperty("incomplete");
    expect(readingScope({ note: "", meta })).toBe("網址＋X 文章全文與作者");
    expect(buildPrompt({ url: "https://x.com/r/status/1", notes: "", meta, tags: [] }).user).toContain("X 文章正文（節錄，經 fxtwitter 取得）：完整的正文");
    const down: typeof fetch = async (url) => String(url).startsWith("https://api.fxtwitter.com/") ? new Response("busy", { status: 503 }) : new Response(synd);
    expect(await fetchMeta("https://x.com/r/status/2124586834072330269", { fetcher: down }))
      .toMatchObject({ kind: "x_post", incomplete: X_ARTICLE_INCOMPLETE });
  });

  // 2026-12-27 實測：syndication 全部回 403；fxtwitter 的影片在 media.videos，各畫質在 formats。
  const FX_VIDEO_POST = { code: 200, tweet: { text: "貼文 <b> 全文", is_note_tweet: false, author: { name: "作者", screen_name: "a" },
    quote: { text: "被引用的貼文" }, media: { videos: [{ type: "video", duration: 37.433, url: "https://video.twimg.com/a/big.mp4", formats: [
      { container: "m3u8", url: "https://video.twimg.com/a/x.m3u8" },
      { container: "mp4", bitrate: 950000, url: "https://video.twimg.com/a/mid.mp4" },
      { container: "mp4", bitrate: 632000, url: "https://video.twimg.com/a/small.mp4" },
      { container: "mp4", bitrate: 1, url: "https://evil.example/x.mp4" }] }] } } };

  it("解析 fxtwitter 的整則貼文：作者、文字、引用與最小的 mp4；GIF、長文與文章；沒有內容回 null", () => {
    expect(parseFxPost(FX_VIDEO_POST)).toEqual({ text: "貼文 全文", author: "作者 @a", quoted: "被引用的貼文",
      video: { url: "https://video.twimg.com/a/small.mp4", seconds: 37.433, gif: false } });
    expect(parseFxPost({ tweet: { text: "", media: { videos: [{ type: "gif", duration: 0, url: "https://video.twimg.com/g.mp4", formats: [] }] } } }))
      .toMatchObject({ text: "", video: { url: "https://video.twimg.com/g.mp4", seconds: null, gif: true } });
    expect(parseFxPost({ tweet: { text: "x", media: { videos: [{ type: "video", url: "https://evil.example/x.mp4" }] } } })?.video).toBeNull();
    const long = "長".repeat(3000);
    expect(parseFxPost({ tweet: { text: long, is_note_tweet: true } })?.text).toBe(long);
    expect(parseFxPost({ tweet: { text: "https://x.com/i/article/1", article: { title: "文章標題", preview_text: "開頭",
      content: { blocks: [{ type: "unstyled", text: "正文" }] } } } })).toMatchObject({ title: "文章標題", text: "開頭", body: "正文" });
    // 文章沒有正文時照樣標不完整，不當成讀完。
    expect(parseFxPost({ tweet: { article: { title: "文章標題", preview_text: "開頭" } } }))
      .toMatchObject({ title: "文章標題", text: "開頭", incomplete: X_ARTICLE_INCOMPLETE });
    expect(parseFxPost({ code: 404, tweet: null })).toBeNull();
    expect(parseFxPost({ tweet: { text: "" } })).toBeNull();
    expect(parseFxPost(null)).toBeNull();
  });

  it("fetchMeta：syndication 被擋或連不上時改問 fxtwitter，影片也讀得到，不問 oEmbed", async () => {
    for (const blocked of [() => new Response('{"error":"Forbidden."}', { status: 403 }), () => { throw new TypeError("network"); }]) {
      const urls: string[] = [];
      const fetcher: typeof fetch = async (url) => {
        urls.push(String(url));
        return String(url).includes("syndication") ? blocked() : new Response(JSON.stringify(FX_VIDEO_POST));
      };
      expect(await fetchMeta("https://x.com/a/status/20/video/1?s=35", { fetcher })).toMatchObject({ kind: "x_post", author: "作者 @a",
        description: "貼文 全文", quoted: "被引用的貼文", video: { url: "https://video.twimg.com/a/small.mp4" }, skipped: null });
      // 第三次是問同一串的其他貼文（#336），不是 oEmbed。
      expect(urls.slice(2)).toEqual(["https://api.fxtwitter.com/2/thread/20"]);
      expect(urls[1]).toBe("https://api.fxtwitter.com/status/20");
    }
  });

  it("fetchMeta：退回 oEmbed 時只送貼文本身的網址（/video/1、/photo/1、/i/web/status 會回 404，2026-12-27 實測）", async () => {
    for (const url of ["https://x.com/a/status/20/video/1?WB=x&s=35", "https://twitter.com/a/status/20/photo/2", "https://x.com/i/web/status/20"]) {
      const asked: Array<string | null> = [];
      const fetcher: typeof fetch = async (input) => {
        const target = new URL(String(input));
        if (target.hostname !== "publish.twitter.com") return new Response("busy", { status: 503 });
        asked.push(target.searchParams.get("url"));
        return new Response(JSON.stringify({ author_name: "作者", html: "<p>內文</p>" }));
      };
      // finalUrl 維持使用者分享的網址。
      expect(await fetchMeta(url, { fetcher })).toMatchObject({ kind: "oembed", description: "內文", finalUrl: url });
      expect(asked).toEqual(["https://x.com/i/status/20"]);
    }
  });

  // 形狀照 2026-12-27 實際的 /2/thread 回應（欄位節錄）。
  const status = (id: string, text: string, author = "1") => ({ type: "status", id, text, author: { id: author } });
  const threadOf = (id: string, thread: unknown) => ({ code: 200, status: status(id, "第二則"), thread });

  it("整串（#336）：只接緊鄰的同作者貼文；其他人的、佔位與隔開的不接；只有一則、拿不到或格式不對回 null", () => {
    const posts = [status("1", "隔著別人的前文"), status("2", "別人的貼文", "9"), status("3", "第一則"), status("4", "第二則"),
      status("5", "第三則 &amp; 結尾"), { type: "tombstone" }, status("7", "隔著佔位的後文")];
    expect(parseFxThread(threadOf("4", posts), "4")).toEqual({ before: ["第一則"], after: ["第三則 & 結尾"], omitted: 0 });
    expect(parseFxThread(threadOf("4", [status("4", "第二則")]), "4")).toBeNull();
    for (const bad of [threadOf("4", null), threadOf("4", [status("8", "沒有分享的那則")]), { code: 404 }, null, "x"]) {
      expect(parseFxThread(bad, "4")).toBeNull();
    }
    expect(parseFxThread({ status: { id: "4", text: "x" }, thread: [{ id: "4", text: "x" }, { id: "5", text: "y" }] }, "4")).toBeNull();
  });

  it("整串有上限：太多則或太多字時從離分享那則近的開始留，並記下少了幾則", () => {
    const many = Array.from({ length: 60 }, (_, i) => status(String(i), `第${i}則`));
    const cut = parseFxThread(threadOf("30", many), "30")!;
    expect(cut.before.length + cut.after.length).toBe(MAX_THREAD_POSTS);
    expect(cut.omitted).toBe(59 - MAX_THREAD_POSTS);
    expect(cut.before.at(-1)).toBe("第29則");
    expect(cut.after[0]).toBe("第31則");
    const long = parseFxThread(threadOf("0", Array.from({ length: 6 }, (_, i) => status(String(i), "長".repeat(3000)))), "0")!;
    expect(long.after.join("").length).toBeLessThanOrEqual(MAX_ARTICLE_TEXT);
    expect(long.omitted).toBeGreaterThan(0);
  });

  it("fetchMeta：整串一起交給模型並寫進閱讀範圍；整串讀不到或太慢時照原本只讀單則", async () => {
    const answer = (thread: () => Response | Promise<Response>): typeof fetch => async (url) => {
      const at = String(url);
      return at.includes("/2/thread/") ? thread() : at.includes("syndication") ? new Response("no", { status: 403 }) : new Response(JSON.stringify(FX_VIDEO_POST));
    };
    const ok = answer(() => new Response(JSON.stringify(threadOf("20", [status("19", "前一則"), status("20", "貼文"), status("21", "後一則")]))));
    const meta = await fetchMeta("https://x.com/a/status/20", { fetcher: ok });
    expect(meta.thread).toEqual({ before: ["前一則"], after: ["後一則"], omitted: 0 });
    expect(readingScope({ meta })).toBe("網址＋X 貼文全文與作者＋同一串的其他 2 則");
    const { user } = buildPrompt({ url: "https://x.com/a/status/20", notes: "", meta, tags: [] });
    expect(user).toContain("同一串的其他貼文（同作者，經 fxtwitter 取得；上面的貼文內容是第 2 則）：\n第 1 則：前一則\n第 3 則：後一則");
    for (const bad of [() => new Response("busy", { status: 503 }), () => { throw new TypeError("network"); }, () => new Response("not json")]) {
      const single = await fetchMeta("https://x.com/a/status/20", { fetcher: answer(bad) });
      expect(single).toMatchObject({ kind: "x_post", description: "貼文 全文", skipped: null });
      expect(single.thread).toBeUndefined();
    }
  });

  it("fetchMeta：讀到貼文時寫成 X 貼文全文，提示詞標成貼文內容", async () => {
    const urls: { url: string; ua: string }[] = [];
    const fetcher: typeof fetch = async (url, options) => { urls.push({ url: String(url), ua: (options?.headers as Record<string, string>)["User-Agent"] });
      return new Response(JSON.stringify(X_VIDEO_POST)); };
    const meta = await fetchMeta("https://x.com/elonmusk/status/1585341984679469056", { fetcher });
    expect(meta).toMatchObject({ kind: "x_post", author: "Elon Musk @elonmusk", description: "Entering Twitter HQ – let that sink in!",
      video: { seconds: 9.301 } });
    expect(xSyndicationToken("1585341984679469056")).toBe("3uchycv2wqc"); // 2026-11-29 實測可用的值
    expect(urls).toEqual([{ url: "https://cdn.syndication.twimg.com/tweet-result?id=1585341984679469056&token=3uchycv2wqc",
      ua: "Mozilla/5.0 (compatible; GleanerBot/1.0)" }, { url: "https://api.fxtwitter.com/2/thread/1585341984679469056",
      ua: "Mozilla/5.0 (compatible; GleanerBot/1.0)" }]);
    expect(readingScope({ note: "", meta })).toBe("網址＋X 貼文全文與作者");
    expect(buildPrompt({ url: "https://x.com/a/status/1", notes: "", meta: { ...meta, quoted: "被引用" }, tags: [] }).user)
      .toContain("貼文內容：Entering Twitter HQ");
    expect(buildPrompt({ url: "https://x.com/a/status/1", notes: "", meta: { ...meta, quoted: "被引用" }, tags: [] }).user)
      .toContain("引用的貼文：被引用");
  });

  it("下載影片：只接受 video.twimg.com；HTTP 錯誤帶狀態碼；超過上限是 413", async () => {
    const ok = async () => new Response(new Uint8Array([1, 2, 3]));
    expect(await downloadLinkVideo("https://video.twimg.com/a.mp4", 10, { fetcher: ok })).toEqual(new Uint8Array([1, 2, 3]));
    await expect(downloadLinkVideo("https://evil.example/a.mp4", 10, { fetcher: ok })).rejects.toMatchObject({ status: 400 });
    await expect(downloadLinkVideo("http://video.twimg.com/a.mp4", 10, { fetcher: ok })).rejects.toMatchObject({ status: 400 });
    await expect(downloadLinkVideo("https://video.twimg.com/a.mp4", 10, { fetcher: async () => new Response("", { status: 404 }) }))
      .rejects.toMatchObject({ status: 404 });
    await expect(downloadLinkVideo("https://video.twimg.com/a.mp4", 2, { fetcher: ok })).rejects.toMatchObject({ status: 413 });
    await expect(downloadLinkVideo("https://video.twimg.com/a.mp4", 10, { fetcher: async () => { throw new Error("timeout"); } }))
      .rejects.toMatchObject({ status: 503 });
  });
});

describe("跳轉與實際網址", () => {
  const THREADS = "https://www.threads.com/@aiposthub/post/DgDEmflDyLb/%E7%B3%BB%E7%B5%B1%E8%A8%AD%E8%A8%88-github-%E5%85%8D%E8%B2%BB%E6%95%99%E6%9D%90/?shem=x";
  // 依網址回應：值是字串時當成跳轉目標，物件時當成最終回應。
  type Hit = string | { body: string; status?: number; type?: string };
  type Call = { url: string; redirect?: string };
  const routes = (map: Record<string, Hit>, calls: Call[] = []): typeof fetch => async (input, options) => {
    const url = String(input);
    calls.push({ url, redirect: options?.redirect });
    const hit = map[url];
    if (typeof hit === "string") return new Response(null, { status: 302, headers: { location: hit } });
    if (hit) return new Response(hit.body, { status: hit.status ?? 200, headers: { "content-type": hit.type ?? "text/html" } });
    return new Response("", { status: 404 });
  };

  it("share.google 跳到 Threads：讀公開頁的 og 標籤；讀不到時退回網址裡的貼文文字", async () => {
    const calls: Call[] = [];
    const page = { body: `<meta property="og:title" content="AI 貼文 (&#064;aiposthub) on Threads" />`
      + `<meta property="og:description" content="系統設計的免費教材
GitHub 上的整理" />` };
    const map: Record<string, Hit> = { "https://share.google/abc": "https://www.google.com/share.google?q=abc",
      "https://www.google.com/share.google?q=abc": THREADS, [THREADS]: page };
    const meta = await fetchMeta("https://share.google/abc", { fetcher: routes(map, calls) });
    expect(meta).toMatchObject({ kind: "threads", author: "AI 貼文 (@aiposthub)", description: "系統設計的免費教材 GitHub 上的整理",
      skipped: null, finalUrl: THREADS });
    expect(calls.map((c) => c.url)).toEqual(["https://share.google/abc", "https://www.google.com/share.google?q=abc", THREADS]);
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
    expect(readingScope({ note: "", meta })).toBe("網址＋Threads 貼文開頭與作者");

    map[THREADS] = { body: "<title>Threads</title>" };
    expect(await fetchMeta("https://share.google/abc", { fetcher: routes(map) }))
      .toMatchObject({ kind: "url_text", title: "系統設計 github 免費教材", author: "@aiposthub", skipped: null });
    map[THREADS] = { body: "", status: 500 };
    expect(await fetchMeta("https://share.google/abc", { fetcher: routes(map) })).toMatchObject({ kind: "url_text" });
    expect(await fetchMeta("https://www.threads.com/@a", { fetcher: routes({}) })).toMatchObject({ skipped: "Threads 讀不到內容" });
  });

  it("跳到一般網頁：讀最後那一頁，回報實際網址；相對路徑的 Location 也能解析", async () => {
    const fetcher = routes({ "https://s.co/1": "/n/2", "https://s.co/n/2": "https://news.example/a",
      "https://news.example/a": { body: "<meta property='og:title' content='新聞'>" } });
    expect(await fetchMeta("https://s.co/1", { fetcher }))
      .toMatchObject({ kind: "html", title: "新聞", finalUrl: "https://news.example/a" });
  });

  it("跳到 YouTube 走 oEmbed；跳到 Instagram 讀 og 標籤，讀不到或被導到登入頁時提示改轉傳影片檔", async () => {
    const IG = "https://www.instagram.com/reel/x/";
    const map: Record<string, Hit> = { "https://s.co/yt": "https://youtu.be/v", "https://s.co/ig": IG,
      "https://youtu.be/v": "unused", [IG]: { body: "<html><body><script>app()</script></body></html>" } };
    const fetcher: typeof fetch = async (url, options) => {
      if (String(url).startsWith("https://www.youtube.com/oembed")) return new Response(JSON.stringify({ title: "影片" }));
      return routes(map)(url, options);
    };
    expect(await fetchMeta("https://s.co/yt", { fetcher })).toMatchObject({ kind: "oembed", finalUrl: "https://youtu.be/v" });
    expect(await fetchMeta("https://s.co/ig", { fetcher })).toMatchObject({ skipped: INSTAGRAM_UNREAD, finalUrl: IG });
    map[IG] = "https://www.instagram.com/accounts/login/?next=%2Freel%2Fx%2F";
    expect(await fetchMeta("https://s.co/ig", { fetcher })).toMatchObject({ kind: null, skipped: INSTAGRAM_UNREAD });
    map[IG] = { body: `<meta property="og:title" content="小明 on Instagram: &quot;今天的 Claude Code 技巧&quot;" />`
      + `<meta property="og:description" content="12 likes, 3 comments - xiaoming.dev on November 28, 2026: &quot;今天的 Claude Code 技巧
#AI&quot;. " />` };
    const meta = await fetchMeta("https://s.co/ig", { fetcher });
    expect(meta).toMatchObject({ kind: "instagram", author: "小明 @xiaoming.dev", description: "今天的 Claude Code 技巧 #AI" });
    expect(readingScope({ note: "", meta })).toBe("網址＋IG 貼文說明與作者");
  });

  it("Threads、Instagram 的 og 解析", () => {
    expect(parseThreadsOg("<title>x</title>")).toBeNull();
    expect(parseInstagramOg("<title>x</title>")).toBeNull();
    // 格式不符時用整段 description。
    expect(parseInstagramOg(`<meta property="og:description" content="一段說明" />`)).toEqual({ author: "", text: "一段說明" });
  });

  it("最多跟 5 次跳轉；第 6 次不跟，也不跟到非網頁網址", async () => {
    const map: Record<string, Hit> = {};
    for (let i = 0; i < 5; i++) map[`https://r.co/${i}`] = `https://r.co/${i + 1}`;
    map["https://r.co/5"] = { body: "<title>到了</title>" };
    expect(await fetchMeta("https://r.co/0", { fetcher: routes(map) })).toMatchObject({ title: "到了", finalUrl: "https://r.co/5" });
    map["https://r.co/5"] = "https://r.co/6";
    expect(await fetchMeta("https://r.co/0", { fetcher: routes(map) })).toMatchObject({ skipped: "跳轉超過 5 次" });
    const bad = routes({ "https://r.co/x": "javascript:alert(1)" });
    expect(await fetchMeta("https://r.co/x", { fetcher: bad })).toMatchObject({ skipped: "跳轉到非網頁網址" });
  });

  it("閱讀範圍標示網址內的文字；prompt 帶上解碼後的實際網址", () => {
    expect(readingScope({ note: "", meta: { kind: "url_text", title: "T" } })).toBe("網址＋網址內的貼文文字");
    const { user } = buildPrompt({ url: "https://share.google/abc", notes: "", meta: { kind: "url_text", title: "T", finalUrl: THREADS }, tags: [] });
    expect(user).toContain("實際網址：https://www.threads.com/@aiposthub/post/DgDEmflDyLb/系統設計-github-免費教材/");
    expect(buildPrompt({ url: "https://a.com", notes: "", meta: { finalUrl: "https://a.com" }, tags: [] }).user).not.toContain("實際網址");
  });
});

const LLAMA = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

describe("模型介面", () => {
  it("Workers AI：送出 JSON schema；錯誤不帶內容", async () => {
    const calls: { name: string; input: Record<string, unknown> & { response_format: { type: string }; messages: unknown[] } }[] = [];
    const model = new WorkersAiModel({ run: async (name, input) => {
      calls.push({ name, input: input as (typeof calls)[number]["input"] }); return { response: good() }; } }, LLAMA);
    expect(await model.classify({ system: "s", user: "u" }))
      .toEqual({ raw: good(), costUsd: 0, name: "workers-ai:meta/llama-3.3-70b-instruct-fp8-fast" });
    expect(calls[0].input.response_format.type).toBe("json_schema");
    expect(calls[0].input.messages).toEqual([{ role: "system", content: "s" }, { role: "user", content: "u" }]);
    const broken = new WorkersAiModel({ run: async () => { throw new Error("prompt 原文"); } });
    await expect(broken.classify({ system: "s", user: "u" })).rejects.toMatchObject({ code: "model_error", message: "model_error" });
    // 一直不回應：逾時轉成暫時性錯誤（#42）。
    const stuck = new WorkersAiModel({ run: () => new Promise(() => {}) }, undefined, { timeoutMs: 20 });
    await expect(stuck.classify({ system: "s", user: "u" })).rejects.toMatchObject({ code: "model_error", status: 503 });
  });

  it("Workers AI：分享內容超過 10,000 字時只給前段（Llama 3.3 一次最多 24,000 tokens）", async () => {
    const seen: string[] = [];
    const model = new WorkersAiModel({ run: async (_name, input) => {
      seen.push(((input as { messages: Array<{ content: string }> }).messages[1]!).content); return { response: good() }; } }, LLAMA);
    await model.classify({ system: "s", user: "長".repeat(MAX_READ_TEXT) });
    expect(seen[0]).toBe(`${"長".repeat(WORKERS_AI_MAX_USER)}…（後段省略）`);
  });

  it("Workers AI：Gemma 4 關掉思考、Qwen3.8 用 low；讀 OpenAI 相容格式與回應的 Neurons；長文不截（2026-12-13）", async () => {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const run = async (name: string, input: Record<string, unknown>) => {
      calls.push({ name, input });
      return { choices: [{ message: { content: good() } }], usage: { prompt_tokens: 1600, completion_tokens: 140, neurons: 18.3 } };
    };
    const gemma = new WorkersAiModel({ run });
    expect(gemma.name).toBe("workers-ai:google/gemma-4-26b-a4b-it");
    expect(await gemma.classify({ system: "s", user: "長".repeat(MAX_READ_TEXT) })).toMatchObject({ raw: good(), costUsd: 0 });
    expect(calls[0]!.input).toMatchObject({ max_completion_tokens: 400, chat_template_kwargs: { enable_thinking: false } });
    expect((calls[0]!.input.messages as Array<{ content: string }>)[1]!.content).toHaveLength(MAX_READ_TEXT);
    expect(gemma.takeNeurons()).toBe(18.3);
    await new WorkersAiModel({ run }, "@cf/qwen/qwen3.8-27b").classify({ system: "s", user: "u" });
    expect(calls[1]!.input).toMatchObject({ max_completion_tokens: 4000, reasoning_effort: "low" });
    expect(calls[1]!.input).not.toHaveProperty("max_tokens");
  });

  it("Gemma 4 失敗或沒回用量時，依提示詞長度估 Neurons，不固定記 150（#332）", async () => {
    const fail = async () => { throw new Error("timeout"); };
    const neurons = async (run: () => Promise<unknown>, user: string, name?: string) => {
      const model = new WorkersAiModel({ run }, name);
      await model.classify({ system: "s", user }).catch(() => {});
      return model.takeNeurons();
    };
    // 聯想詞這種短提示詞，官方一次約 5～6 Neurons；失敗時不能比實際多太多。
    const short = await neurons(fail, "卡片文字".repeat(100));
    expect(short).toBeGreaterThan(3);
    expect(short).toBeLessThan(12);
    // 長文照長度增加，不會少記。
    expect(await neurons(fail, "長".repeat(MAX_READ_TEXT))).toBeGreaterThan(short * 5);
    expect(await neurons(async () => ({ choices: [{ message: { content: good() } }] }), "卡片文字".repeat(100))).toBe(short);
    // 其他模型沒有實測的估法，維持 150。
    expect(await neurons(fail, "短", "@cf/qwen/qwen3.8-27b")).toBe(150);
  });

  it("沒有開啟分類或沒有 binding：不建立模型", () => {
    expect(classifierFromEnv(fakeEnv({ AI: { run() {} } }))).toBeNull();
    expect(classifierFromEnv({ GLEANER_CLASSIFY: "1" })).toBeNull();
    // 預設順序是 Claude Sonnet 5.5 → Workers AI（2026-12-01 使用者決定）；沒有 API key 時跳過 Claude。
    // Workers AI 是 Gemma 4 → Qwen3.8（2026-12-13 使用者決定）。
    expect(classifierFromEnv(fakeEnv({ GLEANER_CLASSIFY: "1", AI: { run() {} } }))?.name)
      .toBe("workers-ai:google/gemma-4-26b-a4b-it");
    const both = classifierFromEnv(fakeEnv({ GLEANER_CLASSIFY: "1", AI: { run() {} }, ANTHROPIC_API_KEY: "test-key" }));
    expect(both?.models.map((m) => m.name)).toEqual(["anthropic:claude-sonnet-5-5", "workers-ai:google/gemma-4-26b-a4b-it",
      "workers-ai:qwen/qwen3.8-27b"]);
    expect(both?.hasFree).toBe(true);
  });
});

/** 假的 Anthropic API：記下請求，回傳指定的 Messages 回應（或 HTTP 錯誤）。 */
function fakeAnthropic(replies: (number | Record<string, unknown>)[]) {
  const calls: { url: string; headers: Headers; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const next = replies.shift();
    if (typeof next === "number") {
      return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "提示詞原文" } }),
        { status: next, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
      stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(good()) }],
      usage: { input_tokens: 3000, output_tokens: 600 }, ...next }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
const KEY_ENV = fakeEnv({ ANTHROPIC_API_KEY: "test-key", AI: { run: async () => ({ response: good({ summary: "Llama 回答" }) }) } });

describe("Claude 與模型順序", () => {
  it("Claude：送出結構化輸出與低 effort，依官方單價計費", async () => {
    const api = fakeAnthropic([{}]);
    const [claude] = modelsFromSpec("anthropic:claude-opus-5-5", KEY_ENV, { fetch: api.fetch });
    const out = await claude.classify({ system: "s", user: "u" });
    expect(out).toEqual({ raw: JSON.stringify(good()), costUsd: (3000 * 4 + 600 * 20) / 1e6, name: "anthropic:claude-opus-5-5",
      cache: { read: 0, write: 0, savedUsd: 0 } });
    expect(parseResult(out.raw, ["MCP"]).category).toBe("自動化與MCP");
    expect(api.calls[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(api.calls[0].headers.get("authorization")).toBe("Bearer test-key"); // SDK 1.x 以 Bearer 送 API key
    expect(api.calls[0].body).toMatchObject({ model: "claude-opus-5-5",
      system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }], messages: [{ role: "user", content: "u" }],
      output_config: { effort: "low", format: { type: "json_schema", schema: { additionalProperties: false } } } });
    expect(api.calls[0].body).not.toHaveProperty("temperature");
  });

  // 階段 (e) 第 3 步（ADR 0005）：固定的系統提示與既有標籤放在前面並標 5 分鐘快取；網址內容放最後。
  it("Claude：系統提示與既有標籤標成快取，費用分開算快取寫入與命中", async () => {
    const api = fakeAnthropic([{ usage: { input_tokens: 500, cache_creation_input_tokens: 2000, cache_read_input_tokens: 1000,
      output_tokens: 600 } }]);
    const [claude] = modelsFromSpec("anthropic:claude-sonnet-5-5", KEY_ENV, { fetch: api.fetch });
    const out = await claude.classify({ system: "s", user: "網頁\n既有標籤：MCP", userParts: { shared: "既有標籤：MCP", page: "網頁" } });
    expect(api.calls[0].body).toMatchObject({ messages: [{ role: "user", content: [
      { type: "text", text: "既有標籤：MCP", cache_control: { type: "ephemeral", ttl: "1h" } }, { type: "text", text: "網頁" }] }] });
    // Sonnet 5.5：輸入 2、1 小時快取寫入 4（2 倍）、命中 0.1、輸出 10（每百萬 tokens，2026-12-01 定價頁）。
    expect(out.costUsd).toBeCloseTo((500 * 2 + 2000 * 4 + 1000 * 0.1 + 600 * 10) / 1e6, 10);
    // 省下的金額（用量歷史）：命中省「輸入 − 命中」，1 小時快取寫入多付 1 倍輸入。
    expect(out.cache).toEqual({ read: 1000, write: 2000, savedUsd: expect.closeTo((1000 * (2 - 0.1) - 2000 * 2) / 1e6, 10) });
  });

  it("Claude：快照之後新增的標籤放在快取點之後、這筆素材之前，不標快取", async () => {
    const api = fakeAnthropic([{}]);
    const [claude] = modelsFromSpec("anthropic:claude-sonnet-5-5", KEY_ENV, { fetch: api.fetch });
    await claude.classify({ system: "s", user: "網頁\n既有標籤：MCP、新",
      userParts: { shared: "既有標籤：MCP", added: "既有標籤（續）：新", page: "網頁" } });
    expect(api.calls[0].body).toMatchObject({ messages: [{ role: "user", content: [
      { type: "text", text: "既有標籤：MCP", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "既有標籤（續）：新" }, { type: "text", text: "網頁" }] }] });
  });

  it("Workers AI 收到完整的 user 文字（不分段、沒有快取）", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const llama = new WorkersAiModel({ run: async (_model, inputs) => { calls.push(inputs); return { response: good() }; } });
    const out = await llama.classify({ system: "s", user: "網頁\n既有標籤：MCP", userParts: { shared: "既有標籤：MCP", page: "網頁" } });
    expect(calls[0]).toMatchObject({ messages: [{ role: "system", content: "s" }, { role: "user", content: "網頁\n既有標籤：MCP" }] });
    expect(out.cache).toBeUndefined();
  });

  it("Claude 失敗或拒答就改用下一個模型；分類模型寫實際回答的那個，費用照算", async () => {
    const api = fakeAnthropic([529, { stop_reason: "refusal", content: [] }]);
    const router = new ModelRouter(modelsFromSpec(
      "anthropic:claude-opus-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast", KEY_ENV, { fetch: api.fetch }));
    const first = await router.classify({ system: "s", user: "u" });
    expect(first).toMatchObject({ name: "workers-ai:meta/llama-3.3-70b-instruct-fp8-fast", costUsd: 0 });
    expect(first.failedCaches).toBeUndefined(); // 529：沒有計費，也沒有快取用量
    const second = await router.classify({ system: "s", user: "u" });
    expect(second.name).toBe("workers-ai:meta/llama-3.3-70b-instruct-fp8-fast");
    expect(second.costUsd).toBeCloseTo((3000 * 4 + 600 * 20) / 1e6);
    // 拒答已計費：快取用量也帶出來，用量歷史照樣記下這次 Claude 呼叫（2026-12-02）。
    expect(second.failedCaches).toEqual([{ read: 0, write: 0, savedUsd: 0 }]);
    expect(api.calls).toHaveLength(2); // SDK 不自己重試，失敗直接換模型
  });

  it("Opus 5.6 與 Sonnet 5.6：可以選用，單價和 5.5 相同（2026-12-22 定價頁）", async () => {
    const api = fakeAnthropic([{}, {}]);
    const models = modelsFromSpec("anthropic:claude-opus-5-6,anthropic:claude-sonnet-5-6", KEY_ENV, { fetch: api.fetch });
    expect(models.map((m) => m.name)).toEqual(["anthropic:claude-opus-5-6", "anthropic:claude-sonnet-5-6"]);
    expect((await models[0]!.classify({ system: "s", user: "u" })).costUsd).toBeCloseTo((3000 * 4 + 600 * 20) / 1e6, 10);
    expect((await models[1]!.classify({ system: "s", user: "u" })).costUsd).toBeCloseTo((3000 * 2 + 600 * 10) / 1e6, 10);
  });

  it("輸出不符合指定格式（schema_enforcement_failed）：丟掉內容、改用下一個模型，費用與快取用量照算", async () => {
    // 內容看起來是完整的 JSON 也不能用：這個停止原因代表格式沒有保證。
    const api = fakeAnthropic([{ stop_reason: "schema_enforcement_failed" }, { stop_reason: "schema_enforcement_failed" }]);
    const spec = "anthropic:claude-sonnet-5-6,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const [claude] = modelsFromSpec(spec, KEY_ENV, { fetch: api.fetch });
    await expect(claude!.classify({ system: "s", user: "u" })).rejects.toMatchObject({ code: "model_schema_failed", status: 502 });
    const out = await new ModelRouter(modelsFromSpec(spec, KEY_ENV, { fetch: api.fetch })).classify({ system: "s", user: "u" });
    expect(out.name).toBe("workers-ai:meta/llama-3.3-70b-instruct-fp8-fast");
    expect(out.costUsd).toBeCloseTo((3000 * 2 + 600 * 10) / 1e6, 10);
    expect(out.failedCaches).toEqual([{ read: 0, write: 0, savedUsd: 0 }]);
  });

  it("全部失敗：丟出 503（不當成限流），錯誤不帶內容", async () => {
    const api = fakeAnthropic([429]);
    const broken = fakeEnv({ ...KEY_ENV, AI: { run: async () => { throw new Error("提示詞原文"); } } });
    const router = new ModelRouter(modelsFromSpec(
      "anthropic:claude-sonnet-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast", broken, { fetch: api.fetch }));
    const error = await router.classify({ system: "s", user: "u" }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, code: "model_error", costUsd: 0 });
    expect(error.message).not.toContain("提示詞");
  });

  it("記下 Claude 金鑰是否被拒：401／403 記狀態碼，之後成功就清掉，其他錯誤不算", async () => {
    const api = fakeAnthropic([401, 529, {}, 403]);
    const router = new ModelRouter(modelsFromSpec(
      "anthropic:claude-opus-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast", KEY_ENV, { fetch: api.fetch }));
    expect(router.authStatus).toBeNull();
    await router.classify({ system: "s", user: "u" });
    expect(router.authStatus).toBe(401);
    await router.classify({ system: "s", user: "u" });
    expect(router.authStatus).toBe(401); // 529 是暫時性錯誤，不改變金鑰狀態
    await router.classify({ system: "s", user: "u" });
    expect(router.authStatus).toBe(0);
    await router.classify({ system: "s", user: "u" });
    expect(router.authStatus).toBe(403);
    await router.classify({ system: "s", user: "u" }, { allowPaid: false });
    expect(router.authStatus).toBe(403); // 沒呼叫 Claude 時不改變
  });

  it("Claude API 額度用完（402，或訊息寫 credit balance is too low）：記成 402、改用下一個模型；其他 400 不算（#151）", async () => {
    const replies: Array<[number, string, string]> = [
      [402, "billing_error", "There's an issue with your billing"],
      [400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API."],
      [400, "invalid_request_error", "prompt is too long"],
    ];
    const fetch: typeof globalThis.fetch = async () => {
      const [status, type, message] = replies.shift()!;
      return new Response(JSON.stringify({ type: "error", error: { type, message } }),
        { status, headers: { "content-type": "application/json" } });
    };
    const router = new ModelRouter(modelsFromSpec(
      "anthropic:claude-opus-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast", KEY_ENV, { fetch }));
    expect((await router.classify({ system: "s", user: "u" })).name).toBe("workers-ai:meta/llama-3.3-70b-instruct-fp8-fast");
    expect(router.authStatus).toBe(402);
    router.authStatus = 0;
    await router.classify({ system: "s", user: "u" });
    expect(router.authStatus).toBe(402);
    router.authStatus = 0;
    await router.classify({ system: "s", user: "u" });
    expect(router.authStatus).toBe(0);
  });

  it("超過每月上限（allowPaid: false）時跳過 Claude", async () => {
    const api = fakeAnthropic([{}]);
    const router = new ModelRouter(modelsFromSpec(
      "anthropic:claude-haiku-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast", KEY_ENV, { fetch: api.fetch }));
    expect((await router.classify({ system: "s", user: "u" }, { allowPaid: false })).name)
      .toBe("workers-ai:meta/llama-3.3-70b-instruct-fp8-fast");
    expect(api.calls).toHaveLength(0);
  });

  it("設定字串：照順序；不認得的模型、缺 API key 或 binding 的項目略過", () => {
    const names = (spec: string, e: Partial<Env> = KEY_ENV) => modelsFromSpec(spec, e).map((m) => m.name);
    expect(names(" workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast , anthropic:claude-sonnet-5-5 "))
      .toEqual(["workers-ai:meta/llama-3.3-70b-instruct-fp8-fast", "anthropic:claude-sonnet-5-5"]);
    expect(names("anthropic:claude-unknown,openai:gpt,workers-ai:llama,anthropic:claude-haiku-5-5"))
      .toEqual(["anthropic:claude-haiku-5-5"]);
    expect(names("anthropic:claude-opus-5-5,workers-ai:@cf/x", {})).toEqual([]);
    expect(classifierFromEnv({ GLEANER_CLASSIFY: "1", GLEANER_CLASSIFY_MODELS: "anthropic:claude-opus-5-5" })).toBeNull();
  });
});

describe("Notion 分類欄位", () => {
  const client = (fetcher: typeof fetch) => new Notion("t", "source-id", { fetcher, wait: async () => {} });
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

  it("讀收件匣設定：既有標籤與缺少的欄位", async () => {
    const props: Record<string, unknown> = Object.fromEntries(Object.entries(CLASSIFY_FIELDS).map(([name, type]) => [name, { type }]));
    props["標籤"] = { type: "multi_select", multi_select: { options: [{ name: "MCP" }] } };
    expect(await client(async () => ok({ properties: props })).classificationSchema()).toEqual({ tags: ["MCP"], missing: [] });
    delete props["摘要"];
    expect((await client(async () => ok({ properties: props })).classificationSchema()).missing).toEqual(["摘要"]);
  });

  it("寫入分類結果的欄位格式", async () => {
    const calls: { url: string; method?: string; body: { properties: Record<string, unknown> } }[] = [];
    const n = client(async (url, options) => { calls.push({ url: String(url), method: options?.method, body: JSON.parse(String(options?.body)) }); return ok({}); });
    await n.writeClassification("page-1", { result: parseResult(good(), ["MCP"]), scope: "網址", model: "m", at: "2026-11-25T00:00:00.000Z" });
    expect(calls[0].url).toBe("https://api.notion.com/v1/pages/page-1");
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].body.properties).toMatchObject({ "分類": { select: { name: "自動化與MCP" } },
      "標籤": { multi_select: [{ name: "MCP" }] }, "信心": { number: 0.9 }, "分類時間": { date: { start: "2026-11-25T00:00:00.000Z" } },
      "實際網址": { url: null } });
    await n.writeClassification("page-1", { result: parseResult(good(), []), scope: "網址", model: "m",
      at: "2026-11-25T00:00:00.000Z", finalUrl: "https://news.example/a" });
    expect(calls[1].body.properties["實際網址"]).toEqual({ url: "https://news.example/a" });
    await n.writeClassification("page-1", { result: parseResult(good(), []), scope: "網址", model: "m",
      at: "2026-11-25T00:00:00.000Z", finalUrl: `https://a.com/${"x".repeat(2000)}` });
    expect(calls[2].body.properties["實際網址"]).toEqual({ url: null });
  });
});

type Write = { result: ClassifyResult; scope: string; model: string; at: string; finalUrl?: string | null };

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  pages = new Map<string, { id: string; key: string; markers: Set<string>;
    props: { category: string | null; adoption: string | null; model: string } }>();
  missing: string[] = [];
  writes: ({ id: string } & Write)[] = [];
  async find(key: string) { return [...this.pages.values()].find((p) => p.key === key)?.id ?? null; }
  async pageState() { return "live"; }
  async hasEvent(id: string, eventId: string) { return this.pages.get(id)!.markers.has(eventId); }
  async create(event: { id: string; source_key: string }) {
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]), props: { category: null, adoption: null, model: "" } });
    return id;
  }
  async append(id: string, event: { id: string }) { this.pages.get(id)!.markers.add(event.id); }
  blocks: { page: string; blocks: NotionBlock[] }[] = [];
  async appendBlocks(page: string, blocks: NotionBlock[]) { this.blocks.push({ page, blocks }); }
  async hasToggle() { return false; }
  async probe() {}
  async classificationSchema() { return { tags: ["MCP"], missing: this.missing }; }
  async pageFields(id: string) { return this.pages.get(id)!.props; }
  async writeClassification(id: string, data: Write) {
    this.writes.push({ id, ...data });
    this.pages.get(id)!.props = { category: data.result.category, adoption: data.result.adoption, model: data.model };
  }
}

class FakeModel {
  name = "fake-model";
  calls: ClassifyPrompt[] = [];
  replies: unknown[] = [];
  cost = 0;
  async classify(prompt: ClassifyPrompt) {
    this.calls.push(prompt);
    const next = this.replies.length ? this.replies.shift() : good();
    if (next instanceof Error) throw next;
    return { raw: next, costUsd: this.cost };
  }
}

class FakeTelegram {
  token = "fake-telegram-token";
  sent: { chat: number; text: string; replyTo: number }[] = [];
  alerts: { chat: number; text: string }[] = [];
  async send(chat: number, text: string, replyTo: number) { this.sent.push({ chat, text, replyTo }); return 900 + this.sent.length; }
  async edit(_chat: number, _text: string, messageId: number) { return messageId; }
  async notify(chat: number, text: string) { this.alerts.push({ chat, text }); return 800 + this.alerts.length; }
}

async function setup({ classify = true } = {}) {
  const notion = new FakeNotion();
  const model = new FakeModel();
  const telegram = new FakeTelegram();
  const metaCalls: string[] = [];
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion, telegram, owner: OWNER, clock: () => clock.now,
      classifier: classify ? model : null,
      fetchMeta: async (url: string) => { metaCalls.push(url); return { kind: "html", title: "標題", description: "簡介", author: "", skipped: null }; } });
  });
  let nextUpdate = 1;
  return {
    stub, notion, model, telegram, clock, metaCalls,
    share(text: string) {
      const id = nextUpdate++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      return parseUpdate(update, OWNER, clock.now).then(({ share }) =>
        stub.ingest(id, share, new Date(clock.now * 1000).toISOString()));
    },
    async drain(limit = 40) {
      for (let i = 0; i < limit; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    sources: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT classify_state AS state, classify_reason AS reason, classify_attempts AS attempts FROM sources ORDER BY rowid").toArray()),
    sql: (query: string) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query).toArray()),
    advance(seconds: number) { clock.now += seconds; },
  };
}

describe("DO 分類佇列", () => {
  it("新頁面寫入後分類一次，寫回 Notion；回覆不等分類", async () => {
    const t = await setup();
    await t.share("好用的工具 https://example.com/tool");
    await t.drain();
    expect(t.notion.writes).toHaveLength(1);
    expect(t.notion.writes[0]).toMatchObject({ id: "page-1", model: "fake-model", scope: "網址＋分享備註＋網頁標題與簡介",
      result: { category: "自動化與MCP", tags: ["MCP"] } });
    expect(t.model.calls[0].user).toContain("使用者備註：好用的工具");
    expect(t.model.calls[0].user).toContain("標題：標題");
    expect(await t.sources()).toEqual([{ state: "done", reason: null, attempts: 1 }]);
    expect(t.telegram.sent[0].text).toBe("已存入 Notion 收件匣。");
    expect(t.notion.writes[0].finalUrl).toBeNull();
    // 網址讀到的標題與簡介也寫進頁面（整理卡片時才讀得到，2026-11-30）。
    expect(t.notion.blocks).toHaveLength(1);
    expect(t.notion.blocks[0].page).toBe("page-1");
    expect(toggleOf(t.notion.blocks[0].blocks[0]).rich_text[0].text.content).toMatch(/^inbox-reading:link:/u);
  });

  it("既有標籤快照：快取還有效時沿用上次的清單，冷掉後才換成最新清單", async () => {
    const t = await setup();
    let tags = ["MCP", "測試"];
    t.notion.classificationSchema = async () => ({ tags, missing: [] });
    // Claude 有回應（有快取用量）才算用到快取；只有 Workers AI 回答時沒有快取用量，不刷新快照的時間。
    let cache: { read: number; write: number } | undefined = { read: 0, write: 100 };
    const classify = t.model.classify.bind(t.model);
    t.model.classify = async (prompt) => ({ ...(await classify(prompt)), ...(cache ? { cache } : {}) });
    const parts = () => t.model.calls.at(-1)!.userParts;

    await t.share("https://example.com/1");
    await t.drain();
    expect(parts()).toEqual(expect.objectContaining({ shared: "既有標籤：MCP、測試" }));
    expect(parts()).not.toHaveProperty("added");

    // 分類新增了一個標籤；50 分鐘後（1 小時快取還有效）：快照照舊，新標籤接在後面。
    tags = ["MCP", "測試", "新標籤"];
    t.advance(50 * 60);
    await t.share("https://example.com/2");
    await t.drain();
    expect(parts()).toEqual(expect.objectContaining({ shared: "既有標籤：MCP、測試", added: "既有標籤（續）：新標籤" }));

    // 30 分鐘後只有 Workers AI 回答：仍在上次 Claude 呼叫的 55 分鐘內，照樣沿用；但不刷新時間。
    cache = undefined;
    t.advance(30 * 60);
    await t.share("https://example.com/3");
    await t.drain();
    expect(parts()).toEqual(expect.objectContaining({ shared: "既有標籤：MCP、測試" }));

    // 再 30 分鐘（距上次 Claude 呼叫 60 分鐘，快取已過期）：換成最新清單。
    cache = { read: 100, write: 0 };
    t.advance(30 * 60);
    await t.share("https://example.com/4");
    await t.drain();
    expect(parts()).toEqual(expect.objectContaining({ shared: "既有標籤：MCP、測試、新標籤" }));
    expect(parts()).not.toHaveProperty("added");

    // 快照裡的標籤在 Notion 上被刪掉：不沿用快照。
    tags = ["MCP", "新標籤"];
    await t.share("https://example.com/5");
    await t.drain();
    expect(parts()).toEqual(expect.objectContaining({ shared: "既有標籤：MCP、新標籤" }));
    expect(parts()).not.toHaveProperty("added");
  });

  it("回覆送出途中同一批併入沒有網址的訊息：回覆不收尾，之後再編輯（#46）", async () => {
    const t = await setup({ classify: false });
    let inbox!: InboxDO;
    await runInDurableObject(t.stub, (instance) => { inbox = instance; });
    t.telegram.send = async (chat, text, replyTo) => {
      t.telegram.sent.push({ chat, text, replyTo });
      // 送出等 Telegram 回應的時候，同一批又進來一則沒有網址的訊息。
      inbox.sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
        SELECT 'late', chat_id, '', 'no_url', shared_at, received_at, batch_id FROM messages LIMIT 1`);
      return 900 + t.telegram.sent.length;
    };
    await t.share("https://example.com/tool");
    await t.drain();
    const [reply] = await t.sql("SELECT state, text FROM replies");
    expect(reply.text).toContain("沒有網址：1 則");
  });

  it("有失敗項目的批次回覆會收尾，/retry 後重新追蹤（#47）", async () => {
    const t = await setup({ classify: false });
    await t.share("https://example.com/tool");
    await t.drain();
    await t.sql("UPDATE events SET state = 'blocked'");
    await t.sql("UPDATE replies SET state = 'sent'");
    await t.share("/help");
    await t.drain();
    const first = (await t.sql("SELECT state, text FROM replies ORDER BY rowid"))[0];
    expect(first).toMatchObject({ state: "done", text: expect.stringContaining("需要人工檢查") });
    await t.share("/retry");
    await t.drain();
    const again = (await t.sql("SELECT state, text FROM replies ORDER BY rowid"))[0];
    expect(again).toMatchObject({ state: "done", text: "已存入 Notion 收件匣。" });
  });

  it("「已存入」在同一次 alarm、分類之前送出，不等模型（#41）", async () => {
    const t = await setup();
    let sentBeforeModel = null;
    t.model.classify = async () => { sentBeforeModel = t.telegram.sent.length; return { raw: good(), costUsd: 0 }; };
    await t.share("https://example.com/tool");
    await t.drain();
    expect(sentBeforeModel).toBe(1);
    expect(t.telegram.sent[0].text).toBe("已存入 Notion 收件匣。");
  });

  it("分類遇到程式錯誤：照退避重試、用完才轉 blocked；alarm 照常收尾、不中止（#43）", async () => {
    const t = await setup();
    // 只有 tool 這個網址會讓分類丟出程式錯誤。
    t.model.classify = async (prompt) => {
      if (prompt.user.includes("example.com/tool")) throw new TypeError("程式錯誤");
      return { raw: good(), costUsd: 0 };
    };
    await t.share("https://example.com/tool");
    await t.drain();
    expect(await t.sources()).toEqual([{ state: "pending", reason: "model:internal", attempts: 1 }]);
    expect(t.telegram.sent.map((s) => s.text)).toEqual(["已存入 Notion 收件匣。"]);
    // 下一則分享照常處理（不會一直選到壞掉的那一筆）。
    await t.share("https://example.com/other");
    await t.drain();
    expect((await t.sources())[1]).toMatchObject({ state: "done" });
    for (let i = 0; i < CLASSIFY_MAX_ATTEMPTS; i++) { t.advance(86_400); await t.drain(); }
    expect((await t.sources())[0]).toMatchObject({ state: "blocked", reason: "model:internal" });
  });

  it("其他未知錯誤（例如平台綁定丟出的一般 Error）記為暫時性錯誤，同樣退避重試（#50）", async () => {
    const t = await setup();
    let calls = 0;
    t.model.classify = async () => {
      if (++calls === 1) throw new Error("AI binding hiccup");
      return { raw: good(), costUsd: 0 };
    };
    await t.share("https://example.com/tool");
    await t.drain();
    expect(await t.sources()).toEqual([{ state: "pending", reason: "model:transient", attempts: 1 }]);
    t.advance(86_400);
    await t.drain();
    expect((await t.sources())[0]).toMatchObject({ state: "done" });
  });

  it("/retry 也重新打開因同一個來源被擋而等待的批次回覆（#47）", async () => {
    const t = await setup({ classify: false });
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(3600); // 超過批次窗口：第二則是另一批、另一則回覆
    await t.share("https://example.com/tool 再分享一次");
    await t.drain();
    // 第一則失敗；第二則同一個來源，等它（依賴受阻）。兩則回覆都收尾。
    await t.sql("UPDATE events SET state = 'blocked' WHERE seq = 1");
    await t.sql("UPDATE events SET state = 'pending', next_at = 9e12 WHERE seq = 2");
    await t.sql("UPDATE replies SET state = 'sent'");
    await t.share("/help");
    await t.drain();
    expect((await t.sql("SELECT state FROM replies ORDER BY rowid")).slice(0, 2)).toEqual([{ state: "done" }, { state: "done" }]);
    await t.sql("UPDATE events SET next_at = 0 WHERE seq = 2");
    await t.share("/retry");
    await t.drain();
    const texts = (await t.sql("SELECT state, text FROM replies ORDER BY rowid")).slice(0, 2);
    expect(texts.every((r) => r.state === "done" && typeof r.text === "string" && r.text.startsWith("已存入"))).toBe(true);
  });

  it("有跳轉時把實際網址寫回 Notion", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => {
      instance.fetchMeta = async () => ({ kind: "url_text", title: "貼文", description: "", author: "@a", skipped: null,
        finalUrl: "https://www.threads.com/@a/post/1/x" });
    });
    await t.share("https://share.google/abc");
    await t.drain();
    expect(t.notion.writes[0]).toMatchObject({ finalUrl: "https://www.threads.com/@a/post/1/x", scope: "網址＋網址內的貼文文字" });
  });

  it("單純再轉傳不重新分類；附上新備註才重新分類", async () => {
    const t = await setup();
    await t.share("https://example.com/tool");
    await t.drain();
    t.advance(60);
    await t.share("https://example.com/tool");
    await t.drain();
    expect(t.notion.writes).toHaveLength(1);
    t.advance(60);
    await t.share("其實是資安工具 https://example.com/tool");
    await t.drain();
    expect(t.notion.writes).toHaveLength(2);
    expect(t.model.calls[1].user).toContain("其實是資安工具");
  });

  it("人工分類過的頁面（分類模型空白、但分類有值）不動", async () => {
    const t = await setup();
    await t.share("https://example.com/old");
    await runInDurableObject(t.stub, (instance) => { instance.classifier = null; });
    await t.drain();
    t.notion.pages.get("page-1")!.props = { category: "學習資源", adoption: null, model: "" };
    await runInDurableObject(t.stub, (instance) => { instance.classifier = t.model; });
    t.advance(60);
    await t.share("補充備註 https://example.com/old");
    await t.drain();
    expect(t.notion.writes).toHaveLength(0);
    expect(await t.sources()).toEqual([{ state: "skipped", reason: "human_classified", attempts: 1 }]);
  });

  it("讀取內容已依保留期清掉（pruned）的來源：重新分享時不重新分類，Notion 上的分類不動（#56、egm 審查）", async () => {
    const t = await setup();
    await t.share("https://example.com/old");
    await t.drain();
    expect(t.notion.writes).toHaveLength(1);
    await runInDurableObject(t.stub, (_i, state) => {
      state.storage.sql.exec("UPDATE events SET understand_state = 'pruned', reading_written = 1");
    });
    t.advance(60);
    await t.share("補充備註 https://example.com/old");
    await t.drain();
    expect(t.notion.writes).toHaveLength(1);
    expect(await t.sources()).toEqual([{ state: "skipped", reason: "reading_pruned", attempts: 1 }]);
  });

  it("模型輸出不合格或模型錯誤：退避重試，用完轉 blocked，收件不受影響", async () => {
    const t = await setup();
    t.model.replies = Array.from({ length: CLASSIFY_MAX_ATTEMPTS }, (_, i) =>
      (i % 2 ? new ApiError("model_error", 503) : good({ category: "亂寫" })));
    await t.share("https://example.com/x");
    for (let i = 0; i < CLASSIFY_MAX_ATTEMPTS; i++) {
      await t.drain();
      t.advance(3600);
    }
    expect(await t.sources()).toEqual([{ state: "blocked", reason: "model:model_output_invalid", attempts: CLASSIFY_MAX_ATTEMPTS }]);
    expect((await t.sql("SELECT state FROM events"))[0].state).toBe("done");
    expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toBeNull();
  });

  it("收件匣缺少分類欄位：不呼叫模型，轉 blocked", async () => {
    const t = await setup();
    t.notion.missing = ["摘要"];
    await t.share("https://example.com/x");
    await t.drain();
    expect(t.model.calls).toHaveLength(0);
    expect(await t.sources()).toEqual([{ state: "blocked", reason: "notion_fields_missing", attempts: 1 }]);
  });

  it("沒有開啟分類：不排分類、不抓網頁", async () => {
    const t = await setup({ classify: false });
    await t.share("https://example.com/x");
    await t.drain();
    expect(t.metaCalls).toHaveLength(0);
    expect(await t.sources()).toEqual([{ state: null, reason: null, attempts: 0 }]);
  });
});

describe("Claude 金鑰失效提醒", () => {
  it("401 時用 Telegram 提醒一次並照常分類；恢復後再失效會再提醒", async () => {
    const t = await setup();
    const claude = { paid: true, name: "anthropic:claude-opus-5-5", fail: 401,
      async classify() {
        if (this.fail) throw new ApiError("model_error", this.fail);
        return { raw: good(), costUsd: 0.01, name: this.name };
      } };
    const free = { paid: false, name: "free-model", async classify() { return { raw: good(), costUsd: 0, name: this.name }; } };
    await runInDurableObject(t.stub, (instance) => { instance.classifier = new ModelRouter([claude, free]); });

    await t.share("https://example.com/a");
    await t.drain();
    expect(t.notion.writes.map((w) => w.model)).toEqual(["free-model"]);
    expect(t.telegram.alerts).toHaveLength(1);
    expect(t.telegram.alerts[0].text).toContain("Claude API key 失效或已過期");
    expect(t.telegram.alerts[0].text).toContain("free-model");

    t.advance(ALERT_INTERVAL_SECONDS);
    await t.share("https://example.com/b");
    await t.drain();
    expect(t.telegram.alerts).toHaveLength(1); // 同一個問題不重複提醒

    // key 失效後暫停付費模型 6 小時（#140），到期才再試；這時 key 已換好。
    claude.fail = 0;
    t.advance(6 * 3600);
    await t.share("https://example.com/c");
    await t.drain();
    expect(t.notion.writes.at(-1)?.model).toBe("anthropic:claude-opus-5-5");

    claude.fail = 403;
    t.advance(ALERT_INTERVAL_SECONDS);
    await t.share("https://example.com/d");
    await t.drain();
    expect(t.telegram.alerts).toHaveLength(2);
    expect(t.telegram.alerts[1].text).toContain("沒有權限");
  });
});

describe("分類費用上限", () => {
  it("有免費模型時，到上限後只用免費模型照常分類，提醒寫明改用免費模型", async () => {
    const t = await setup();
    const paid = { paid: true, name: "paid-model", calls: 0,
      async classify() { this.calls++; return { raw: good(), costUsd: MONTHLY_BUDGET_USD, name: this.name }; } };
    const free = { paid: false, name: "free-model", calls: 0,
      async classify() { this.calls++; return { raw: good(), costUsd: 0, name: this.name }; } };
    await runInDurableObject(t.stub, (instance) => { instance.classifier = new ModelRouter([paid, free]); });
    await t.share("https://example.com/a");
    await t.drain();
    t.advance(ALERT_INTERVAL_SECONDS);
    await t.share("https://example.com/b");
    await t.drain();
    expect([paid.calls, free.calls]).toEqual([1, 1]);
    expect(t.notion.writes.map((w) => w.model)).toEqual(["paid-model", "free-model"]);
    expect(t.telegram.alerts.at(-1)?.text).toContain("改用免費模型分類");
    expect((await t.sources()).map((s) => s.state)).toEqual(["done", "done"]);
  });

  it("GLEANER_MONTHLY_BUDGET_USD 可以改上限；不是正數時用預設", () => {
    expect(budgetFromEnv({ GLEANER_MONTHLY_BUDGET_USD: "30" })).toBe(30);
    expect(budgetFromEnv({ GLEANER_MONTHLY_BUDGET_USD: "abc" })).toBe(MONTHLY_BUDGET_USD);
    expect(budgetFromEnv({})).toBe(100);
  });

  it("用到 80% 提醒一次；到上限停止分類、收件照常；下個月自動恢復", async () => {
    const t = await setup();
    t.model.cost = MONTHLY_BUDGET_USD * 0.85;
    await t.share("https://example.com/a");
    await t.drain();
    expect(t.telegram.alerts.map((a) => a.text)).toEqual([expect.stringContaining("80%")]);

    t.advance(ALERT_INTERVAL_SECONDS);
    await t.share("https://example.com/b");
    await t.drain();
    t.advance(ALERT_INTERVAL_SECONDS);
    await t.share("https://example.com/c");
    await t.drain();
    expect(t.telegram.alerts.at(-1)?.text).toContain("已達上限");
    expect((await t.sources()).map((s) => s.state)).toEqual(["done", "done", "pending"]);
    expect((await t.sql("SELECT state FROM events")).every((e) => e.state === "done")).toBe(true);

    t.model.cost = 0;
    t.advance(31 * 86400);
    await t.share("https://example.com/d");
    await t.drain();
    expect((await t.sources()).map((s) => s.state)).toEqual(["done", "done", "done", "done"]);
  });

  it("/status 顯示分類計數與本月費用", () => {
    const text = statusText({ events: {}, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: null,
      oldestWaitingSeconds: null, classify: { done: 3, pending: 1, spendUsd: 0.5, budgetUsd: MONTHLY_BUDGET_USD } });
    expect(text).toContain("自動分類\n已分類 3・等待中 1・失敗 0・人工略過 0\n本月費用：約 US$0.50（上限 US$100.00）");
  });
});

describe("抽畫面熔斷時等額度重置再分類（#58）", () => {
  it("IG Reels 讀不了音訊、抽畫面又熔斷：不分類、不計失敗，等到下個月 1 日再讀再分類", async () => {
    const t = await setup();
    let paused = true;
    await runInDurableObject(t.stub, (instance) => {
      instance.reader = { transcribeName: "whisper", visionName: "gemma", canExtractFrames: !paused, mediaPaused: paused,
        frames: async () => [], describe: async () => "",
        transcribe: async () => {
          if (paused) throw new ApiError("media_paused", 503);
          return { text: "今天介紹一個把分享存進 Notion 的收件匣機器人，用 Cloudflare Workers 做。", seconds: 42 };
        } };
      instance.downloadVideo = async () => new Uint8Array([1, 2, 3]);
      instance.fetchMeta = async () => ({ kind: "instagram", title: "", description: "貼文說明", author: "@a", skipped: null,
        finalUrl: "", video: { url: "https://cdn.example/v.mp4", seconds: 42, gif: false } });
    });
    await t.share("https://www.instagram.com/reel/X/");
    await t.drain();
    expect(await t.sources()).toEqual([{ state: "pending", reason: "read:media_paused", attempts: 0 }]);
    expect(await t.sql("SELECT classify_next_at AS at FROM sources")).toEqual([{ at: resetAt("month", t.clock.now) }]);
    expect(await t.sql("SELECT understand_state FROM events")).toEqual([{ understand_state: null }]);
    expect(t.model.calls).toHaveLength(0);
    // 額度重置後：讀到逐字稿再分類。
    t.clock.now = resetAt("month", t.clock.now);
    paused = false;
    await runInDurableObject(t.stub, (instance) => { Object.assign(instance.reader!, { canExtractFrames: true, mediaPaused: false }); });
    await t.drain();
    expect((await t.sources())[0]).toMatchObject({ state: "done" });
    expect(t.model.calls[0].user).toContain("逐字稿");
  });
});

describe("/retry 也重試分類", () => {
  it("分類失敗（blocked）的來源重新排入分類，完成後寫回 Notion", async () => {
    const t = await setup();
    t.notion.missing = ["摘要"];
    await t.share("https://example.com/x");
    await t.drain();
    expect((await t.sources())[0].state).toBe("blocked");
    t.notion.missing = [];
    t.advance(60);
    await t.share("/retry");
    await t.drain();
    expect(t.telegram.sent.find((s) => s.replyTo === 2)?.text).toBe("已把 1 個分類失敗的網址重新排入分類。");
    expect((await t.sources())[0].state).toBe("done");
    expect(t.notion.writes).toHaveLength(1);
  });

  it("失敗時記下是哪一步出錯", async () => {
    const t = await setup();
    t.notion.writeClassification = async () => { throw new ApiError("remote_error", 403); };
    await t.share("https://example.com/x");
    await t.drain();
    expect((await t.sources())[0]).toMatchObject({ state: "pending", reason: "notion_write:remote_error" });
  });
});

describe("分類樹（#133 第 2 步）：分類模型用 InboxDO 存的分類樹", () => {
  it("存了新的分類後，提示詞、schema 與輸出檢查都用新的清單；預設清單沒有的分類也能寫回", async () => {
    const t = await setup();
    const saved = await runInDurableObject(t.stub, (instance) => instance.taxonomy.save({
      ...DEFAULT_TAXONOMY, categories: [...DEFAULT_TAXONOMY.categories, { name: "測試新分類", hint: "只在測試裡用的分類" }],
    }, "test"));
    expect(saved.ok).toBe(true);
    t.model.replies.push(good({ category: "測試新分類" }));
    await t.share("https://example.com/tool");
    await t.drain();
    const prompt = t.model.calls[0];
    expect(prompt.system).toContain("- 測試新分類：只在測試裡用的分類");
    expect((prompt.schema as { properties: { category: { enum: string[] } } }).properties.category.enum.at(-2)).toBe("測試新分類");
    expect(t.notion.writes[0].result.category).toBe("測試新分類");
  });

  it("沒存過分類樹時用預設值：預設清單沒有的分類當成模型輸出錯誤", async () => {
    const t = await setup();
    expect(await runInDurableObject(t.stub, (instance) => instance.taxonomy.currentVersion())).toBeNull();
    t.model.replies.push(good({ category: "測試新分類" }), good());
    await t.share("https://example.com/tool");
    await t.drain();
    // 第一次的分類不在清單裡：不寫回，等下次重試。
    expect(t.notion.writes).toHaveLength(0);
    expect((await t.sources())[0]).toMatchObject({ state: "pending", attempts: 1 });
    t.advance(86_400);
    await t.drain();
    expect(t.notion.writes[0].result.category).toBe("自動化與MCP");
  });
});
