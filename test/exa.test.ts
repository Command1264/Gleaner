// Exa 的 /contents（#140）：讀被網站擋下的文章。官方文件 https://docs.exa.ai/reference/get-contents（2026-12-03 查證）。
import { describe, expect, it } from "vitest";
import { fetchExa } from "../src/platforms/exa.ts";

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
