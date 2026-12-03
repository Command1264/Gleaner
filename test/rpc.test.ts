// RPC 回傳的物件都附有釋放函式，用完要釋放，否則 workerd 會警告「An RPC stub was not disposed properly」
// （官方 RPC lifecycle 文件；2026-12-01 正式環境 InboxDO 的 alarm 出現這個警告）。
import { describe, expect, it } from "vitest";
import { released } from "../src/rpc.ts";

describe("released：讀出 RPC 結果並釋放", () => {
  it("有釋放函式的物件：呼叫一次，回傳一份內容相同的資料", () => {
    let disposed = 0;
    const result = { status: "accepted", events: 2, nested: { a: [1, 2] }, [Symbol.dispose]: () => { disposed++; } };
    const copy = released(result);
    expect(disposed).toBe(1);
    expect(copy).toEqual({ status: "accepted", events: 2, nested: { a: [1, 2] } });
  });

  it("基本型別、null 與沒有釋放函式的物件：原樣回傳", () => {
    expect(released(undefined)).toBeUndefined();
    expect(released(null)).toBeNull();
    expect(released(3)).toBe(3);
    const plain = { a: 1 };
    expect(released(plain)).toBe(plain);
  });

  it("真的 Durable Object RPC 結果也能讀出並釋放", async () => {
    const { env } = await import("cloudflare:workers");
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const result = released(await stub.ingest(1, null, new Date().toISOString()));
    expect(result).toMatchObject({ status: "ignored" });
  }, 20_000);
});
