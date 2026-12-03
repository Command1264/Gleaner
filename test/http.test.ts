// 對外請求的共用函式。真實驗收（2026-11-24）發現 workerd 不接受 redirect: "error"，
// 這裡用 workerd 真正的 Request 驗證請求設定，避免假 fetch 掩蓋這類錯誤。
import { describe, expect, it } from "vitest";
import { ApiError, request } from "../src/http.ts";
import { Notion } from "../src/notion.ts";
import { Telegram } from "../src/telegram.ts";

// 先用 workerd 的 Request 建立請求（設定不合法會在這裡丟錯），再回傳假回應。
const strict = (respond: (req: Request) => Response) => async (url: RequestInfo | URL, options?: RequestInit) => respond(new Request(url, options));
const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result, id: "page-id", results: [], in_trash: false }),
  { headers: { "content-type": "application/json" } });

describe("request", () => {
  it("請求設定能被 workerd 接受，且不跟隨轉址", async () => {
    let seen: Request | undefined;
    await request("https://api.notion.com/v1/users/me", { method: "POST", body: { a: 1 } },
      strict((req: Request) => { seen = req; return ok({}); }));
    expect(seen?.redirect).toBe("manual");
  });

  it("3xx 一律當錯誤，不跟隨", async () => {
    const error = await request("https://api.notion.com/v1/x", {},
      strict(() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }))).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "unexpected_redirect", status: 302 });
  });

  it("Notion 與 Telegram client 的每種請求都能被 workerd 接受", async () => {
    const notion = new Notion("t", "s", { fetcher: strict(() => ok({})), wait: async () => {} });
    await notion.find("k");
    await notion.pageState("p");
    await notion.hasEvent("p", "e");
    const event = { id: "1:1:1", source_key: "k", canonical: "https://example.com/", original_url: "https://example.com/",
      received_at: "2026-11-24T00:00:00.000Z", shared_at: "2026-11-24T00:00:00.000Z", raw_text: "x" };
    await notion.create(event);
    await notion.append("p", event);
    const tg = new Telegram("1:t", { fetcher: strict(() => ok({ message_id: 5, chat: { id: 7 } })), wait: async () => {} });
    await tg.send(7, "x", 1);
    await tg.notify(7, "x");
    await tg.edit(7, "x", 5);
  });
});
