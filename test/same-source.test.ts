// 同一個來源的不同網址（短網址展開後、YouTube 的幾種寫法）：純函式。
import { describe, expect, it } from "vitest";
import { landedUrl, sameSource, sourceNeedle } from "../src/core/urls.ts";

describe("同一個來源的判斷", () => {
  it("YouTube 影片只看 ID，貼文照正規化網址，不同內容不相同", () => {
    const id = "AAAAAAAAAA1";
    for (const url of [`https://youtu.be/${id}?si=x`, `https://www.youtube.com/watch?v=${id}&t=30`, `https://youtube.com/shorts/${id}`,
      `https://m.youtube.com/live/${id}`]) {
      expect(sameSource(url, `https://www.youtube.com/watch?v=${id}`)).toBe(true);
      expect(sourceNeedle(url)).toBe(id);
    }
    expect(sameSource(`https://youtu.be/${id}`, "https://youtu.be/AAAAAAAAAA2")).toBe(false);
    expect(sameSource("https://www.threads.com/@a/post/Code1?xmt=x", "https://www.threads.net/@a/post/Code1")).toBe(true);
    expect(sameSource("not a url", "not a url")).toBe(false);
  });

  it("要查的字串：貼文用代碼，其他用去掉追蹤參數的網址；太長不查", () => {
    expect(sourceNeedle("https://www.threads.com/@a/post/Code1?xmt=x")).toBe("Code1");
    expect(sourceNeedle("https://x.com/a/status/123?s=20")).toBe("123");
    expect(sourceNeedle("https://www.instagram.com/reel/Code2/?igsh=x")).toBe("Code2");
    expect(sourceNeedle("https://example.com/a?utm_source=x")).toBe("https://example.com/a");
    expect(sourceNeedle(`https://example.com/${"a".repeat(3000)}`)).toBeNull();
    expect(sourceNeedle("telegram-file:x")).toBeNull();
  });

  it("展開後的網址能不能代表這個來源", () => {
    const short = "https://s.example/1";
    expect(landedUrl(short, "https://example.com/news/1", false)).toBe("https://example.com/news/1");
    // 沒讀成功：只有看得出是哪一篇的平台貼文可以用。
    expect(landedUrl(short, "https://example.com/news/1", true)).toBeNull();
    expect(landedUrl(short, "https://www.threads.com/@a/post/Code1", true)).toBe("https://www.threads.com/@a/post/Code1");
    for (const page of ["https://example.com/", "https://example.com/en", "https://example.com/zh-tw/", "https://example.com/accounts/login/?next=/a",
      "https://example.com/404", "https://example.com/not-found.html"]) expect(landedUrl(short, page, false)).toBeNull();
    // 沒有跳轉：分享的就是這個網址。
    expect(landedUrl("https://example.com/", "https://example.com/", true)).toBe("https://example.com/");
  });
});
