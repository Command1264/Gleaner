// 網頁讀取失敗的分類與網域規則（#115）：哪些失敗轉人工、哪些重試、哪些計入網域黑名單。
import { describe, expect, it } from "vitest";
import {
  BLOCK_SECONDS, REFUSAL_LIMIT, SITE_RETRY_DELAYS, domainHost, problemOf, problemText, siteWaitText,
} from "../src/core/fetch-problem.ts";
import { DOMAIN_HANDLERS, domainRule } from "../src/platforms/domains.ts";

const headers = (h: Record<string, string> = {}): Headers => new Headers(h);

describe("problemOf：依 HTTP 回應判斷讀取失敗的種類", () => {
  it("401、403、451 是明確拒絕（轉人工、計入黑名單）", () => {
    for (const status of [401, 403, 451]) expect(problemOf(status, headers())).toBe("refused");
  });

  it("404、410 是頁面不存在（轉人工、連結失效、不計入黑名單）", () => {
    expect(problemOf(404, headers())).toBe("gone");
    expect(problemOf(410, headers())).toBe("gone");
  });

  it("429 與 5xx 是暫時性錯誤（先重試）", () => {
    for (const status of [429, 500, 502, 503, 504]) expect(problemOf(status, headers())).toBe("transient");
  });

  it("其他 4xx 轉人工但不計入黑名單", () => {
    for (const status of [400, 405, 406, 418]) expect(problemOf(status, headers())).toBe("other");
  });

  it("Cloudflare 驗證頁（cf-mitigated: challenge）不論狀態碼都算明確拒絕", () => {
    expect(problemOf(503, headers({ "cf-mitigated": "challenge" }))).toBe("refused");
    expect(problemOf(403, headers({ "CF-Mitigated": "challenge" }))).toBe("refused");
    expect(problemOf(200, headers({ "cf-mitigated": "challenge" }))).toBe("refused");
  });

  it("2xx 與 3xx 不是失敗", () => {
    expect(problemOf(200, headers())).toBeNull();
    expect(problemOf(301, headers())).toBeNull();
  });
});

describe("domainHost：網域黑名單用的主機名稱", () => {
  it("轉小寫、去掉開頭的 www.", () => {
    expect(domainHost("https://WWW.HKEPC.com/27358?fbclid=x")).toBe("hkepc.com");
    expect(domainHost("https://m.example.com/a")).toBe("m.example.com");
    // 結尾帶點的寫法是同一個網域（#136）。
    expect(domainHost("https://www.hkepc.com./27358")).toBe("hkepc.com");
  });

  it("不是 http／https 網址時回傳 null", () => {
    expect(domainHost("")).toBeNull();
    expect(domainHost("ftp://example.com/a")).toBeNull();
    expect(domainHost("not a url")).toBeNull();
  });
});

describe("門檻與重試間隔（使用者 2026-12-03 同意）", () => {
  it("連續 3 次明確拒絕列入黑名單，30 天後再試讀；暫時性錯誤重試 3 次（約 10 分鐘、1 小時、6 小時）", () => {
    expect(REFUSAL_LIMIT).toBe(3);
    expect(BLOCK_SECONDS).toBe(30 * 86400);
    expect(SITE_RETRY_DELAYS).toEqual([600, 3600, 21600]);
  });
});

describe("problemText：寫進摘要與回覆的原因", () => {
  it("明確拒絕：網站擋掉讀取，附網域與狀態碼", () => {
    expect(problemText({ kind: "refused", status: 403, host: "hkepc.com" })).toBe("網站擋掉讀取（hkepc.com 回應 HTTP 403）");
  });

  it("黑名單中的網域：說明這個網站之前一直擋掉讀取，這次沒有再讀", () => {
    expect(problemText({ kind: "refused", status: 403, host: "hkepc.com", listed: true }))
      .toBe("這個網站一直擋掉讀取（hkepc.com，最近一次 HTTP 403），這次沒有再讀");
  });

  it("Cloudflare 驗證頁", () => {
    expect(problemText({ kind: "refused", status: 503, host: "a.com", challenge: true }))
      .toBe("網站要求通過機器人驗證（a.com 回應 HTTP 503）");
  });

  it("頁面不存在、其他錯誤、一直連不上、逾時", () => {
    expect(problemText({ kind: "gone", status: 404, host: "a.com" })).toBe("網頁不存在或已刪除（a.com 回應 HTTP 404）");
    expect(problemText({ kind: "other", status: 400, host: "a.com" })).toBe("網站拒絕這個請求（a.com 回應 HTTP 400）");
    expect(problemText({ kind: "transient", status: 503, host: "a.com" })).toBe("網站一直連不上（a.com 最近一次回應 HTTP 503）");
    expect(problemText({ kind: "transient", status: null, host: "a.com" })).toBe("網站一直連不上（a.com 最近一次連線逾時或中斷）");
  });
});

describe("siteWaitText：暫時連不上、等重試時的回覆", () => {
  it("說明發生什麼事、第幾次、什麼時候再讀", () => {
    expect(siteWaitText({ kind: "transient", status: 503, host: "a.com" }, 1, "12/03 14:20"))
      .toBe("網站暫時連不上（a.com 回應 HTTP 503，伺服器錯誤），12/03 14:20 再讀一次（第 1／3 次重試）。");
    expect(siteWaitText({ kind: "transient", status: 429, host: "a.com" }, 2, "12/03 15:30"))
      .toBe("網站暫時限制讀取（a.com 回應 HTTP 429，讀太頻繁），12/03 15:30 再讀一次（第 2／3 次重試）。");
    expect(siteWaitText({ kind: "transient", status: null, host: "a.com" }, 3, "12/03 21:30"))
      .toBe("網站暫時連不上（a.com 連線逾時或中斷），12/03 21:30 再讀一次（第 3／3 次重試）。");
  });
});

describe("domainRule：網域的處理方式（一般讀取、黑名單、指定處理器）", () => {
  const now = 2_000_000_000;

  it("沒有紀錄、還沒達門檻：一般讀取", () => {
    expect(domainRule("a.com", null, now)).toEqual({ kind: "fetch" });
    expect(domainRule("a.com", { refusals: 2, blocked_at: null, last_status: 403 }, now)).toEqual({ kind: "fetch" });
  });

  it("列入黑名單 30 天內：不讀；超過 30 天：試讀一次", () => {
    const row = { refusals: 3, blocked_at: now - 86400, last_status: 403 };
    expect(domainRule("a.com", row, now)).toEqual({ kind: "blocked", status: 403 });
    expect(domainRule("a.com", { ...row, blocked_at: now - BLOCK_SECONDS - 1 }, now)).toEqual({ kind: "fetch", probe: true });
  });

  it("目前沒有任何網域的專門處理器（之後新增要先查證並取得使用者同意，寫進 G8）", () => {
    expect(DOMAIN_HANDLERS.size).toBe(0);
  });
});
