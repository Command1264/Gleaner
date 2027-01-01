// Worker 請求數（用量）與對外請求的期限（執行時間），2026-12-23 對照官方數字後修正。
import { afterEach, describe, expect, it, vi } from "vitest";
import { request, withDeadline } from "../src/http.ts";
import { MediaReader } from "../src/reader.ts";
import { countRequest } from "../src/worker-requests.ts";

const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
afterEach(() => { vi.restoreAllMocks(); });

describe("對外請求做完就取消計時器（否則 Durable Object 要等到期限才能休眠，照樣計費）", () => {
  it("原始碼不用不能取消的 AbortSignal.timeout", () => {
    const used = Object.entries(sources).filter(([, text]) => /AbortSignal\.timeout\(/u.test(text)).map(([path]) => path);
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(used).toEqual([]);
  });

  it("成功與失敗都取消，讀內容時期限還有效", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    let during: boolean | undefined;
    let signal: AbortSignal | null | undefined;
    const fetcher = (async (_url: string, init: RequestInit) => {
      signal = init.signal;
      return { ok: true, status: 200, headers: new Headers(), json: async () => { during = signal!.aborted; return { ok: true }; } };
    }) as unknown as typeof fetch;
    await request("https://example.com/", {}, fetcher);
    expect(during).toBe(false);
    expect(signal!.aborted).toBe(true);
    await expect(withDeadline(5_000, async () => { throw new Error("x"); })).rejects.toThrow("x");
    const timers = set.mock.results.map((r) => r.value as unknown);
    expect(timers.length).toBe(2);
    expect(clear.mock.calls.map(([id]) => id as unknown)).toEqual(timers);
  });

  it("超過期限時中止，錯誤是 TimeoutError", async () => {
    const hang = (signal: AbortSignal) => new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason as Error));
    });
    await expect(withDeadline(20, hang)).rejects.toMatchObject({ name: "TimeoutError" });
  });
});

describe("Worker 請求數", () => {
  const setup = () => {
    const sent: number[] = [];
    const work: Array<Promise<unknown>> = [];
    let broken = false;
    return { sent, work, fail: (on: boolean) => { broken = on; },
      hit: (path: string, status = 200) => countRequest(path, status,
        () => ({ countWorkerRequests: async (n: number) => { if (broken) throw new Error("quota"); sent.push(n); } }), (w) => work.push(w)) };
  };

  it("通過驗證的請求馬上交，連同之前累計的；webhook 由 InboxDO 自己記", async () => {
    const t = setup();
    t.hit("/app");
    t.hit("/deployed", 409);
    t.hit("/telegram/webhook");
    expect(t.work).toHaveLength(0);
    t.hit("/app/api/dashboard");
    t.hit("/mcp");
    await Promise.all(t.work);
    expect(t.sent).toEqual([3, 1]);
  });

  it("沒通過驗證的請求累計 20 次才交一次；交不出去時留到下一次", async () => {
    const t = setup();
    for (let i = 0; i < 19; i++) t.hit("/mcp", 401);
    expect(t.work).toHaveLength(0);
    t.fail(true);
    t.hit("/x", 404);
    await Promise.all(t.work);
    expect(t.sent).toEqual([]);
    t.fail(false);
    t.hit("/mcp");
    await Promise.all(t.work);
    expect(t.sent).toEqual([21]);
  });
});

describe("Workers AI", () => {
  it("語音轉文字照實際秒數計，沒有最低一分鐘（官方：49.0893125 秒 38.15 Neurons）", async () => {
    const run = vi.fn(async () => ({ text: "內容", transcription_info: { duration: 49.0893125 } }));
    const reader = new MediaReader({ run } as unknown as ConstructorParameters<typeof MediaReader>[0]);
    await reader.transcribe(new Uint8Array([1]));
    expect(reader.takeUsage().neurons).toBeCloseTo(38.151, 2);
  });

  it("看圖失敗時估 10 Neurons，接近 3 張畫面實測的 9.6（#332）", async () => {
    const run = vi.fn(async () => { throw new Error("timeout"); });
    const reader = new MediaReader({ run } as unknown as ConstructorParameters<typeof MediaReader>[0]);
    await expect(reader.describe([new Uint8Array([1])])).rejects.toThrow();
    expect(reader.takeUsage().neurons).toBe(10);
  });
});
