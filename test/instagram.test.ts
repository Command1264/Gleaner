// IG Reels 的影片（2026-11-29 使用者同意讀嵌入頁的 video_url，查證文件 G8、G12）。
import { describe, expect, it } from "vitest";
import { downloadLinkVideo, fetchMeta, INSTAGRAM_UNREAD, instagramShortcode, isVideoHost, parseInstagramEmbed }
  from "../src/metadata.ts";

// 形狀照 2026-11-29 實際的嵌入頁：影片資料在 JS 字串裡的 JSON（引號與斜線跳脫），caption 在 <div class="Caption">。
const VIDEO = "https://instagram.frmq9-1.fna.fbcdn.net/o1/v/t2/f2/m86/AQOd.mp4?efg=eyJ9%3D&oh=y";
// 實際頁面的 & 與 % 都是 \uXXXX 跳脫（2026-11-29 實測抓到 % 沒解開，下載失敗）。
const escaped = (url: string) => url.replace(/%/g, "\\\\u0025").replace(/\//g, "\\\\\\/").replace(/&/g, "\\\\u0026");
const EMBED = `<html><script>s.handle(\\"{\\"shortcode_media\\":{\\"video_url\\":\\"${escaped(VIDEO)}\\",`
  + `\\"video_duration\\":20.133}}\\")</script><div class="Caption"><a class="CaptionUsername" href="/uofwyoming/">uofwyoming</a>`
  + `<br/><br/>An experience like no other 💫 <a href="/explore/tags/UwyoBound/">#UwyoBound</a><div class="CaptionComments">`
  + `<a href="x">View all comments</a></div></div></html>`;
const OG = `<meta property="og:title" content="UW on Instagram: &quot;An experience like no other&quot;" />`
  + `<meta property="og:description" content="1 likes, 0 comments - uofwyoming on April 26, 2022: &quot;An experience like no other&quot;" />`;

describe("IG Reels 的影片", () => {
  it("辨認貼文、Reels、IGTV 網址", () => {
    expect(instagramShortcode("https://www.instagram.com/reel/Cc6Rir3lIvB/?igsh=x")).toEqual({ type: "reel", code: "Cc6Rir3lIvB" });
    expect(instagramShortcode("https://instagram.com/reels/Cc6Rir3lIvB/")).toEqual({ type: "reel", code: "Cc6Rir3lIvB" });
    expect(instagramShortcode("https://www.instagram.com/p/CoLINANJtMV/")).toEqual({ type: "p", code: "CoLINANJtMV" });
    expect(instagramShortcode("https://www.instagram.com/nasa/p/CoLINANJtMV/")).toEqual({ type: "p", code: "CoLINANJtMV" });
    expect(instagramShortcode("https://www.instagram.com/tv/Cc6Rir3lIvB")).toEqual({ type: "tv", code: "Cc6Rir3lIvB" });
    expect(instagramShortcode("https://www.instagram.com/nasa/")).toBeNull();
    expect(instagramShortcode("https://notinstagram.com/p/CoLINANJtMV/")).toBeNull();
  });

  it("解析嵌入頁：影片網址（解開跳脫）、長度、caption 與帳號", () => {
    expect(parseInstagramEmbed(EMBED)).toEqual({ author: "@uofwyoming", text: "An experience like no other 💫 #UwyoBound",
      video: { url: VIDEO, seconds: 20.133, gif: false } });
    // 影片主機不是 Meta 的就不收。
    expect(parseInstagramEmbed(EMBED.replace("instagram.frmq9-1.fna.fbcdn.net", "evil.example"))?.video).toBeNull();
    expect(parseInstagramEmbed("<html>login</html>")).toBeNull();
  });

  it("只下載平台自己的影片主機", async () => {
    for (const host of ["video.twimg.com", "instagram.frmq9-1.fna.fbcdn.net", "scontent.cdninstagram.com"]) {
      expect(isVideoHost(host)).toBe(true);
    }
    for (const host of ["fbcdn.net.evil.example", "evilfbcdn.net", "example.com"]) expect(isVideoHost(host)).toBe(false);
    const ok = async () => new Response(new Uint8Array([1]));
    expect(await downloadLinkVideo(VIDEO, 10, { fetcher: ok })).toEqual(new Uint8Array([1]));
    await expect(downloadLinkVideo("https://evilfbcdn.net/a.mp4", 10, { fetcher: ok })).rejects.toMatchObject({ status: 400 });
  });

  it("fetchMeta：讀公開頁 og 與嵌入頁；og 讀不到時用嵌入頁的 caption；都讀不到時提示改轉傳影片檔", async () => {
    const pages = (og: string | null, embed: string | null) => {
      const urls: { url: string; redirect?: string }[] = [];
      const fetcher: typeof fetch = async (input, options) => {
        const url = String(input);
        urls.push({ url, redirect: options?.redirect });
        const body = url.endsWith("/embed/captioned/") ? embed : og;
        return body === null ? new Response(null, { status: 302, headers: { location: "https://www.instagram.com/accounts/login/" } })
          : new Response(body, { headers: { "content-type": "text/html" } });
      };
      return { urls, fetcher };
    };
    const both = pages(OG, EMBED);
    const meta = await fetchMeta("https://www.instagram.com/reel/Cc6Rir3lIvB/?igsh=x", { fetcher: both.fetcher });
    expect(meta).toMatchObject({ kind: "instagram", author: "UW @uofwyoming", description: "An experience like no other",
      video: { url: VIDEO, seconds: 20.133 } });
    expect(both.urls).toEqual([
      { url: "https://www.instagram.com/reel/Cc6Rir3lIvB/", redirect: "manual" },
      { url: "https://www.instagram.com/reel/Cc6Rir3lIvB/embed/captioned/", redirect: "manual" }]);

    // 公開頁被導到登入頁：caption 與作者改用嵌入頁的。
    expect(await fetchMeta("https://www.instagram.com/reel/Cc6Rir3lIvB/", { fetcher: pages(null, EMBED).fetcher }))
      .toMatchObject({ kind: "instagram", author: "@uofwyoming", description: "An experience like no other 💫 #UwyoBound" });
    // 嵌入頁沒有影片：只有 caption，沒有 video。
    expect((await fetchMeta("https://www.instagram.com/p/CoLINANJtMV/", { fetcher: pages(OG, "<html></html>").fetcher })).video)
      .toBeNull();
    expect(await fetchMeta("https://www.instagram.com/reel/Cc6Rir3lIvB/", { fetcher: pages(null, null).fetcher }))
      .toMatchObject({ kind: null, skipped: INSTAGRAM_UNREAD });
    expect(await fetchMeta("https://www.instagram.com/reel/Cc6Rir3lIvB/", { fetcher: async () => { throw new Error("timeout"); } }))
      .toMatchObject({ kind: null, skipped: INSTAGRAM_UNREAD });
  });
});
