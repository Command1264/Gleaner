// reread_card（ADR 0009）：重抓卡片原文的流程。網站、Exa 都用假的，不連外部服務。
import { describe, expect, it } from "vitest";
import { MAX_REREAD_TEXT, MAX_REREAD_URLS } from "../src/core/card-reread.ts";
import { type RereadDeps, rereadCard, rereadLink } from "../src/inbox/card-reread.ts";
import type { LinkMeta } from "../src/inbox/host.ts";
import type { PageMeta } from "../src/metadata.ts";
import type { DomainRule } from "../src/platforms/domains.ts";
import { MAX_ARTICLE_TEXT } from "../src/platforms/html.ts";

const page = (over: Partial<PageMeta> = {}): PageMeta => ({ kind: "html", title: "標題", description: "簡介", author: "",
  skipped: null, finalUrl: "https://example.com/a", ...over });

function deps(over: Partial<RereadDeps> = {}) {
  const log = { exa: [] as string[], meter: 0, status: [] as number[] };
  const d: RereadDeps = {
    card: async () => ({ title: "卡片", category: "AI 工具", tags: ["Claude"], urls: ["https://example.com/a"], body: "## 來源",
      toggles: [{ label: "逐字稿", text: "全文" }] }),
    fetchMeta: async (url) => page({ finalUrl: url }),
    exa: async (url) => { log.exa.push(url); return { ok: true, meta: page({ kind: "exa", body: "Exa 讀到的正文" }) }; },
    rule: (): DomainRule => ({ kind: "fetch" }),
    exaPaused: () => false,
    exaStatus: (s) => { log.status.push(s); },
    meter: (_m, n) => { log.meter += n; },
    clock: () => 1_000,
    ...over,
  };
  return { d, log };
}

describe("重抓一個網址", () => {
  it("網站讀得到就不問 Exa", async () => {
    const { d, log } = deps();
    expect(await rereadLink(d, "https://example.com/a")).toEqual({ url: "https://example.com/a", via: "site",
      text: "標題：標題\n簡介：簡介" });
    expect(log.exa).toEqual([]);
  });

  it("網站拒絕或在黑名單：改向 Exa 拿，記進用量", async () => {
    const refused = deps({ fetchMeta: async () => page({ problem: { kind: "refused", status: 403 } } as Partial<PageMeta>) });
    expect((await rereadLink(refused.d, "https://example.com/a")).via).toBe("exa");
    expect(refused.log.meter).toBe(1);
    const blocked = deps({ rule: () => ({ kind: "blocked", status: 403 }) });
    const got = await rereadLink(blocked.d, "https://example.com/a");
    expect(got.via).toBe("exa");
    expect(got.text).toContain("Exa 讀到的正文");
  });

  it("Exa 失敗或暫停中：回 none 和原因；失敗的狀態照收件時一樣記下（金鑰失效會暫停）", async () => {
    const failed = deps({ fetchMeta: async () => null as LinkMeta | null, rule: () => ({ kind: "blocked", status: 403 }),
      exa: async () => ({ ok: false, status: 402 }) });
    expect(await rereadLink(failed.d, "https://example.com/a")).toEqual({ url: "https://example.com/a", via: "none", text: "",
      problem: "blocked 403" });
    expect(failed.log.status).toEqual([402]);
    const paused = deps({ rule: () => ({ kind: "blocked", status: null }), exaPaused: () => true });
    expect((await rereadLink(paused.d, "https://example.com/a")).problem).toBe("blocked");
    expect(paused.log.exa).toEqual([]);
  });

  it("YouTube 向 Exa 補讀字幕；太長時截斷", async () => {
    const yt = deps({
      fetchMeta: async () => page({ kind: "youtube", title: "Mia", finalUrl: "https://www.youtube.com/watch?v=abcdefghijk" }),
      exa: async () => ({ ok: true, meta: page({ kind: "exa", body: "字".repeat(MAX_REREAD_TEXT + 10) }) }),
    });
    const got = await rereadLink(yt.d, "https://www.youtube.com/watch?v=abcdefghijk");
    expect(got.extra).toBe("youtube");
    expect(got.text).toContain("影片字幕");
    expect(got.text.length).toBe(MAX_REREAD_TEXT);
    expect(got.truncated).toBe(true);
  });
});

describe("完整原文（收件時只取前 3000 字）", () => {
  it("向 Exa 要 MAX_REREAD_TEXT 字；網頁正文被截斷的長文章也向 Exa 要全文", async () => {
    const asked: Array<number | undefined> = [];
    const long = deps({
      fetchMeta: async () => page({ body: "開".repeat(MAX_ARTICLE_TEXT) }),
      exa: async (_url, max) => { asked.push(max); return { ok: true, meta: page({ kind: "exa", body: "全".repeat(15000) }) }; },
    });
    const got = await rereadLink(long.d, "https://example.com/a");
    expect(asked).toEqual([MAX_REREAD_TEXT]);
    expect(got.extra).toBe("article");
    expect(got.text).toContain("全".repeat(15000));
    const short = deps({ fetchMeta: async () => page({ body: "短文" }) });
    expect((await rereadLink(short.d, "https://example.com/a")).extra).toBeUndefined();
    expect(short.log.exa).toEqual([]);
  });
});

describe("重抓一張卡片", () => {
  it("回卡片內容、逐字稿與每個網址讀到的內容；卡片不存在時 null", async () => {
    const { d } = deps();
    const got = await rereadCard(d, "id");
    expect(got).toMatchObject({ title: "卡片", category: "AI 工具", tags: ["Claude"], body: "## 來源",
      transcripts: [{ label: "逐字稿", text: "全文" }], skipped: [] });
    expect(got?.sources).toHaveLength(1);
    expect(await rereadCard(deps({ card: async () => null }).d, "id")).toBeNull();
  });

  it(`網址太多時一次只抓 ${MAX_REREAD_URLS} 個，其餘用 nextFrom 再抓；不是網址的行不抓`, async () => {
    const urls = ["not a url", ...Array.from({ length: MAX_REREAD_URLS + 2 }, (_, i) => `https://example.com/${i}`)];
    const { d } = deps({ card: async () => ({ title: "t", category: "c", tags: [], urls, body: "", toggles: [] }) });
    const first = await rereadCard(d, "id");
    expect(first?.sources.map((s) => s.url)).toEqual(urls.slice(1, MAX_REREAD_URLS + 1));
    expect(first?.nextFrom).toBe(MAX_REREAD_URLS);
    const rest = await rereadCard(d, "id", first!.nextFrom);
    expect(rest?.sources).toHaveLength(2);
    expect(rest?.nextFrom).toBeUndefined();
  });
});
