// Exa 的 /contents（#140）：讀被網站擋下的文章。官方文件 https://docs.exa.ai/reference/get-contents（2026-12-03 查證）。
import { describe, expect, it } from "vitest";
import { MAX_EXA_EXTRA, exaExtraTarget, fetchExa, withExaText } from "../src/platforms/exa.ts";

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("fetchExa", () => {
  it("送出網址與內文上限，用 x-api-key；回傳標題、內文與作者", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await fetchExa("https://www.hkepc.com/27358", "test-key", async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return ok({ results: [{ url: "https://www.hkepc.com/27358", title: "Tiny 2.1", text: "內文", author: "HKEPC" }],
        statuses: [{ id: "https://www.hkepc.com/27358", status: "success", source: "cached" }], costDollars: { total: 0.001 } });
    });
    expect(calls[0].url).toBe("https://api.exa.ai/contents");
    expect(new Headers(calls[0].init.headers).get("x-api-key")).toBe("test-key");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ urls: ["https://www.hkepc.com/27358"], text: { maxCharacters: expect.any(Number) } });
    expect(result).toMatchObject({ ok: true, meta: { kind: "exa", title: "Tiny 2.1", body: "內文", author: "HKEPC",
      finalUrl: "https://www.hkepc.com/27358" } });
  });

  it("HTTP 錯誤（key 失效、額度用完、限流）回傳狀態碼，不丟例外", async () => {
    for (const status of [401, 402, 403, 429, 503]) {
      expect(await fetchExa("https://a.com/x", "k", async () => ok({ error: "x", tag: "y" }, status))).toEqual({ ok: false, status });
    }
  });

  it("單一網址讀不到（statuses 是 error）或沒有內文：當成沒有內容（狀態 404）", async () => {
    expect(await fetchExa("https://a.com/x", "k", async () => ok({ results: [],
      statuses: [{ id: "https://a.com/x", status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } }] })))
      .toEqual({ ok: false, status: 404 });
    expect(await fetchExa("https://a.com/x", "k", async () => ok({ results: [{ url: "https://a.com/x", title: "", text: "" }] })))
      .toEqual({ ok: false, status: 404 });
  });

  it("連線失敗或逾時：狀態 0（暫時性）", async () => {
    expect(await fetchExa("https://a.com/x", "k", async () => { throw new TypeError("network"); })).toEqual({ ok: false, status: 0 });
  });
});

// 2026-12-07 使用者同意：YouTube 影片向 Exa 補讀字幕、Threads 貼文向 Exa 補讀全文（查證文件 G8、G13）。
describe("exaExtraTarget：哪些網址要向 Exa 補讀", () => {
  it("YouTube 影片（Data API 或 oEmbed 讀到的）：用標準的 watch 網址問 Exa（Shorts、youtu.be 都換成同一個網址）", () => {
    for (const url of ["https://youtu.be/p5bC9gIP3hQ", "https://youtube.com/shorts/p5bC9gIP3hQ", "https://www.youtube.com/watch?v=p5bC9gIP3hQ&t=3"]) {
      expect(exaExtraTarget(url, { kind: "youtube", title: "T", finalUrl: url })).toEqual({ kind: "youtube", url: "https://www.youtube.com/watch?v=p5bC9gIP3hQ" });
      expect(exaExtraTarget(url, { kind: "oembed", title: "T", finalUrl: url })?.kind).toBe("youtube");
    }
  });

  it("Threads 貼文（og 標籤、網址文字或什麼都沒讀到）：用最後停下的貼文網址問 Exa", () => {
    const post = "https://www.threads.com/@akiraxtwo/post/DgmCdxHkuhp";
    for (const kind of ["threads", "url_text", null]) {
      expect(exaExtraTarget("https://www.threads.com/share/BAU0CxBBkt", { kind, finalUrl: `${post}?xmt=abc` }))
        .toEqual({ kind: "threads", url: post });
    }
  });

  it("其他網址、讀取失敗或已經是 Exa 讀到的內容：不補讀", () => {
    expect(exaExtraTarget("https://example.com/a", { kind: "html", title: "T" })).toBeNull();
    expect(exaExtraTarget("https://x.com/jack/status/20", { kind: "x_post", description: "t" })).toBeNull();
    expect(exaExtraTarget("https://youtu.be/p5bC9gIP3hQ", { kind: "exa", body: "t" })).toBeNull();
    expect(exaExtraTarget("https://www.threads.com/@a/post/B", { kind: null, problem: { kind: "refused", status: 403 } })).toBeNull();
    expect(exaExtraTarget("https://youtu.be/p5bC9gIP3hQ", null)).toBeNull();
  });
});

describe("withExaText：把 Exa 讀到的內容併進原本的結果", () => {
  const exa = (body: string, title = "", author = "") => ({ kind: "exa", title, description: "", author, body, skipped: null, finalUrl: "u" });

  it("YouTube：保留標題、說明與留言，加上字幕（最多 MAX_EXA_EXTRA 字）", () => {
    const meta = { kind: "youtube", title: "影片", author: "頻道", description: "說明", comments: ["讚"] };
    const merged = withExaText(meta, exa("大家好，今天介紹 MCP。".repeat(400)), "youtube");
    expect(merged).toMatchObject({ kind: "youtube", title: "影片", author: "頻道", description: "說明", comments: ["讚"] });
    expect(merged.transcript?.startsWith("大家好，今天介紹 MCP。")).toBe(true);
    expect(merged.transcript!.length).toBeLessThanOrEqual(MAX_EXA_EXTRA);
  });

  it("YouTube：Exa 給的內容只是說明欄（影片沒有字幕）時不當成字幕", () => {
    const description = "這支影片介紹 Claude Code 的 hooks，連結在下方。 https://example.com";
    const meta = { kind: "youtube", title: "影片", description };
    expect(withExaText(meta, exa(description), "youtube")).toEqual(meta);
  });

  it("Threads：Exa 的全文比原本長時換成全文並標記 fullText；作者沿用原本的，沒有就用網址裡的帳號", () => {
    const og = { kind: "threads", title: "", author: "Zuck (@zuck)", description: "開頭…", finalUrl: "https://www.threads.com/@zuck/post/A" };
    expect(withExaText(og, exa("開頭與完整的長文內容"), "threads"))
      .toMatchObject({ kind: "threads", author: "Zuck (@zuck)", description: "開頭與完整的長文內容", fullText: true });
    const fromUrl = { kind: "url_text", title: "開頭", author: "@zuck", description: "", finalUrl: "https://www.threads.com/@zuck/post/A" };
    expect(withExaText(fromUrl, exa("完整的貼文內容"), "threads"))
      .toMatchObject({ kind: "threads", title: "", author: "@zuck", description: "完整的貼文內容", fullText: true });
    expect(withExaText(og, exa("短"), "threads")).toEqual(og);
  });
});
