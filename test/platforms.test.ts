// 階段 (c) 第 1、4、5、6 步與其他平台：文章正文、YouTube Data API、Bluesky、Vimeo、Reddit（架構第 3 節「平台內容」）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPrompt, readingScope } from "../src/core/classify.ts";
import { blueskyPost, extractArticle, fetchMeta, isoDurationSeconds, parseFacebookEmbed, youtubeChapters,
  youtubeVideoId, embedFlags, mayHaveLinkVideo } from "../src/metadata.ts";
import { YOUTUBE_POST_UNREAD, youtubePostId } from "../src/platforms/youtube.ts";

const page = (body: string, type = "text/html; charset=utf-8") => async () => new Response(body, { headers: { "content-type": type } });
// 假的 fetcher 只關心網址字串；包成完整的 typeof fetch，測試就不必轉型。
const fakeFetch = (fn: (url: string) => Response | Promise<Response>): typeof fetch =>
  async (input) => fn(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
const paragraph = (n: number) => `<p>${"這是一段文章正文，說明 Claude Code 的設定方式。".repeat(n)}</p>`;

describe("文章正文（第 1 步）", () => {
  it("取 <article>，去掉導覽、程式與側欄；保留標題、段落與清單", () => {
    const html = `<html><head><script>var x = "<p>不是正文</p>";</script></head><body>
      <nav><p>選單</p></nav><header><p>網站名稱</p></header>
      <article><h1>標題</h1>${paragraph(10)}<ul><li>重點一</li></ul><aside><p>相關文章</p></aside></article>
      <footer><p>版權</p></footer></body></html>`;
    const body = extractArticle(html);
    expect(body).toMatch(/^標題 這是一段文章正文/u);
    expect(body).toContain("重點一");
    for (const noise of ["不是正文", "選單", "網站名稱", "相關文章", "版權"]) expect(body).not.toContain(noise);
  });

  it("多個 <article> 取最長的；沒有 <article> 時取 <main>，再沒有時取 <body>", () => {
    expect(extractArticle(`<article><p>短卡片</p></article><article>${paragraph(10)}</article>`)).not.toContain("短卡片");
    expect(extractArticle(`<body><p>外面</p><main>${paragraph(10)}</main></body>`)).not.toContain("外面");
    expect(extractArticle(`<body>${paragraph(10)}</body>`)).toContain("這是一段文章正文");
  });

  it("太短（只有 JS 的空殼頁）不算正文；太長截到 12,000 字（2026-12-13 從 3,000 調大）", () => {
    expect(extractArticle("<body><div id=app></div><p>載入中</p></body>")).toBe("");
    expect(extractArticle(`<article>${paragraph(1000)}</article>`).length).toBe(12_000);
  });

  it("fetchMeta 帶上正文；閱讀範圍與提示詞標示正文", async () => {
    const meta = await fetchMeta("https://blog.example/a",
      { fetcher: page(`<title>文章</title><meta name="description" content="簡介"><article>${paragraph(10)}</article>`) });
    expect(meta).toMatchObject({ kind: "html", title: "文章", description: "簡介" });
    expect(meta.body).toContain("這是一段文章正文");
    expect(readingScope({ note: "", meta })).toBe("網址＋網頁標題、簡介與正文");
    expect(buildPrompt({ url: "https://blog.example/a", notes: "", meta, tags: [] }).user)
      .toContain("網頁正文（節錄，自動擷取）：這是一段文章正文");
    // 沒有標題與簡介、只有正文也算讀到。
    const bare = await fetchMeta("https://blog.example/b", { fetcher: page(`<body>${paragraph(10)}</body>`) });
    expect(readingScope({ note: "", meta: bare })).toBe("網址＋網頁正文");
    // 正文太短時沒有 body 欄位，維持原本的「標題與簡介」。
    const short = await fetchMeta("https://blog.example/c", { fetcher: page("<title>T</title><p>短</p>") });
    expect(short.body).toBeUndefined();
    expect(readingScope({ note: "", meta: short })).toBe("網址＋網頁標題與簡介");
  });
});

// 形狀照 YouTube Data API v3 的 videos.list、commentThreads.list 回應（欄位節錄）。
const VIDEO = { items: [{ snippet: { title: "Claude Code 教學", channelTitle: "頻道",
  description: "這集介紹 MCP。\n0:00 開場\n1:30 安裝\n10:05 設定 MCP\nhttps://example.com" },
contentDetails: { duration: "PT12M5S" } }] };
const COMMENTS = { items: [{ snippet: { topLevelComment: { snippet: { textDisplay: "很實用" } } } },
  { snippet: { topLevelComment: { snippet: { textDisplay: "請問 Windows 可以嗎" } } } }] };

describe("YouTube（第 5 步）", () => {
  it("辨認影片網址", () => {
    for (const url of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1", "https://youtu.be/dQw4w9WgXcQ?si=x",
      "https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/live/dQw4w9WgXcQ", "https://music.youtube.com/watch?v=dQw4w9WgXcQ"]) {
      expect(youtubeVideoId(url)).toBe("dQw4w9WgXcQ");
    }
    for (const url of ["https://www.youtube.com/@channel", "https://www.youtube.com/watch?v=short", "https://notyoutube.com/watch?v=dQw4w9WgXcQ"]) {
      expect(youtubeVideoId(url)).toBeNull();
    }
  });

  it("時長與章節", () => {
    expect(isoDurationSeconds("PT12M5S")).toBe(725);
    expect(isoDurationSeconds("PT1H2M3S")).toBe(3723);
    expect(isoDurationSeconds("P1DT1S")).toBe(86401);
    expect(isoDurationSeconds("bad")).toBeNull();
    expect(youtubeChapters(VIDEO.items[0].snippet.description)).toEqual(["0:00 開場", "1:30 安裝", "10:05 設定 MCP"]);
    // 只有一個時間戳不算章節。
    expect(youtubeChapters("3:00 重點")).toEqual([]);
  });

  it("有 API key：讀 videos 與 commentThreads，key 不出現在回傳值；提示詞帶上說明、章節、留言與長度", async () => {
    const urls: string[] = [];
    const fetcher = fakeFetch(async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(url.includes("/videos?") ? VIDEO : COMMENTS));
    });
    const meta = await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher, youtubeKey: "k&1" });
    expect(meta).toMatchObject({ kind: "youtube", title: "Claude Code 教學", author: "頻道", seconds: 725,
      chapters: ["0:00 開場", "1:30 安裝", "10:05 設定 MCP"], comments: ["很實用", "請問 Windows 可以嗎"] });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe("https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=dQw4w9WgXcQ&key=k%261");
    expect(urls[1]).toMatch(/^https:\/\/www\.googleapis\.com\/youtube\/v3\/commentThreads\?part=snippet&videoId=dQw4w9WgXcQ&order=relevance/u);
    expect(JSON.stringify(meta)).not.toContain("k&1");
    expect(readingScope({ note: "", meta })).toBe("網址＋YouTube 標題、說明、章節與熱門留言");
    const user = buildPrompt({ url: "https://youtu.be/dQw4w9WgXcQ", notes: "", meta, tags: [] }).user;
    expect(user).toContain("影片長度：12 分 05 秒");
    expect(user).toContain("影片說明：這集介紹 MCP。");
    expect(user).toContain("章節：0:00 開場；1:30 安裝；10:05 設定 MCP");
    expect(user).toContain("熱門留言：「很實用」、「請問 Windows 可以嗎」");
  });

  it("留言關閉（403）照樣回影片資料；影片不存在或 API 失敗退回 oEmbed；沒有 key 直接用 oEmbed", async () => {
    const noComments = fakeFetch(async (url) => url.includes("/videos?") ? new Response(JSON.stringify(VIDEO))
      : new Response("{}", { status: 403 }));
    const meta = await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher: noComments, youtubeKey: "k" });
    expect(meta).toMatchObject({ kind: "youtube", comments: [] });
    expect(readingScope({ note: "", meta })).toBe("網址＋YouTube 標題、說明與章節");

    const urls: string[] = [];
    const fallback = (videos: () => Response) => fakeFetch(async (url) => {
      urls.push(url);
      if (url.includes("googleapis.com")) return videos();
      return new Response(JSON.stringify({ title: "影片", author_name: "作者" }));
    });
    expect(await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher: fallback(() => new Response(JSON.stringify({ items: [] }))), youtubeKey: "k" }))
      .toMatchObject({ kind: "oembed", title: "影片" });
    expect(await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher: fallback(() => new Response("", { status: 403 })), youtubeKey: "k" }))
      .toMatchObject({ kind: "oembed" });
    expect(await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher: fallback(() => { throw new Error("timeout"); }), youtubeKey: "k" }))
      .toMatchObject({ kind: "oembed" });
    urls.length = 0;
    expect(await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher: fallback(() => new Response("{}")) })).toMatchObject({ kind: "oembed" });
    expect(urls.some((u) => u.includes("googleapis.com"))).toBe(false);
  });
});

describe("YouTube 的後續放在說明後段或作者留言（#336）", () => {
  const AUTHOR = "UCauthor";
  const comment = (textDisplay: string, channel?: string) =>
    ({ snippet: { topLevelComment: { snippet: { textDisplay, ...(channel ? { authorChannelId: { value: channel } } : {}) } } } });
  const read = async (description: string, items: unknown[], channelId: string | undefined = AUTHOR) => {
    const urls: string[] = [];
    const fetcher = fakeFetch(async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(url.includes("/videos?")
        ? { items: [{ snippet: { title: "影片", channelTitle: "頻道", channelId, description }, contentDetails: { duration: "PT1M" } }] } : { items }));
    });
    return { meta: await fetchMeta("https://youtu.be/dQw4w9WgXcQ", { fetcher, youtubeKey: "k" }), urls };
  };

  it("說明讀到 YouTube 的上限 5,000 字，後段不截掉", async () => {
    const description = `${"說".repeat(4990)}結尾的下載連結`;
    expect((await read(description, [])).meta.description).toBe(description);
  });

  it("作者的留言排在很後面也讀得到，和觀眾留言分開；觀眾留言照舊最多 5 則", async () => {
    const viewers = Array.from({ length: 60 }, (_, i) => comment(`觀眾${i}`, `UCviewer${i}`));
    const long = `完整步驟：${"步".repeat(600)}`;
    const { meta, urls } = await read("教學連結在留言", [...viewers, comment(long, AUTHOR)]);
    expect(meta).toMatchObject({ authorComments: [long], comments: ["觀眾0", "觀眾1", "觀眾2", "觀眾3", "觀眾4"] });
    expect(new URL(urls[1]).searchParams.get("maxResults")).toBe("100");
    expect(urls).toHaveLength(2);
    expect(readingScope({ note: "", meta })).toBe("網址＋YouTube 標題、說明、作者留言與熱門留言");
    const { user } = buildPrompt({ url: "https://youtu.be/dQw4w9WgXcQ", notes: "", meta, tags: [] });
    expect(user).toContain(`作者自己的留言：「${long}」`);
    expect(user).toContain("熱門留言：「觀眾0」");
  });

  it("作者留言有則數與字數上限", async () => {
    const { meta } = await read("說明", Array.from({ length: 9 }, () => comment("長".repeat(9000), AUTHOR)));
    expect(meta.authorComments).toHaveLength(3);
    expect(meta.authorComments!.every((c) => c.length <= 1500)).toBe(true);
    expect(meta.comments).toEqual([]);
  });

  it("一百則很長的留言也讀得完", async () => {
    const { meta } = await read("說明", [...Array.from({ length: 99 }, () => comment("長".repeat(3000), "UCviewer")), comment("補充", AUTHOR)]);
    expect(meta).toMatchObject({ authorComments: ["補充"] });
    expect(meta.comments).toHaveLength(5);
  });

  it("沒有作者留言、或認不出作者：照原本只有熱門留言", async () => {
    for (const { meta } of [await read("講完了。", [comment("很實用", "UCviewer")]), await read("講完了。", [comment("很實用")]),
      await read("講完了。", [comment("很實用")], "")]) {
      expect(meta).toMatchObject({ comments: ["很實用"] });
      expect(meta).not.toHaveProperty("authorComments");
      expect(readingScope({ note: "", meta })).toBe("網址＋YouTube 標題、說明與熱門留言");
    }
  });
});

describe("YouTube 貼文（#226）", () => {
  const POST = "https://www.youtube.com/post/Ugkx1LonSRBBUqASv-J8j9_FesxwlMAhT3_e";

  it("認得貼文網址，取出貼文 ID；影片與頻道網址不算", () => {
    expect(youtubePostId(POST)).toBe("Ugkx1LonSRBBUqASv-J8j9_FesxwlMAhT3_e");
    expect(youtubePostId("https://www.youtube.com/@MrBeast/community?lb=Ugkx1LonSRBBUqASv-J8j9_FesxwlMAhT3_e"))
      .toBe("Ugkx1LonSRBBUqASv-J8j9_FesxwlMAhT3_e");
    for (const url of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/@MrBeast/posts",
      "https://notyoutube.com/post/Ugkx1LonSRBBUqASv-J8j9_FesxwlMAhT3_e"]) {
      expect(youtubePostId(url), url).toBeNull();
    }
  });

  it("不問 oEmbed（只支援影片，貼文回 404 會被當成失效連結），直接說明讀不到、請在人工補充貼上文字", async () => {
    const urls: string[] = [];
    const fetcher = fakeFetch((url) => {
      urls.push(url);
      return new Response("", { status: 404 });
    });
    for (const youtubeKey of ["", "k"]) {
      const meta = await fetchMeta(POST, { fetcher, youtubeKey });
      expect(meta).toMatchObject({ kind: null, skipped: YOUTUBE_POST_UNREAD });
      expect(meta.problem).toBeUndefined();
    }
    expect(urls).toEqual([]);
  });
});

describe("網址分享可能帶影片（#53）", () => {
  it("X 貼文與 IG 貼文、Reels 算；其他網址不算", () => {
    expect(mayHaveLinkVideo("https://x.com/a/status/123")).toBe(true);
    expect(mayHaveLinkVideo("https://www.instagram.com/reel/AbCdE12345/")).toBe(true);
    expect(mayHaveLinkVideo("https://www.instagram.com/p/AbCdE12345/")).toBe(true);
    expect(mayHaveLinkVideo("https://www.youtube.com/watch?v=jNQXAC9IVRw")).toBe(false);
    expect(mayHaveLinkVideo("https://example.com/")).toBe(false);
  });
});

describe("Facebook 讀取失敗的診斷（#61）", () => {
  it("記下嵌入碼有沒有 blockquote、iframe、fb-video、fb-post（標籤後面接空白或 > 都算）", () => {
    expect(embedFlags('<div class="fb-video"><blockquote cite="x">a</blockquote></div>')).toBe("bq1_if0_fv1_fp0");
    expect(embedFlags('<iframe src="x"></iframe>')).toBe("bq0_if1_fv0_fp0");
    expect(embedFlags('<div class="fb-post"><blockquote>a</blockquote></div>')).toBe("bq1_if0_fv0_fp1");
    // 只是開頭相同的其他標籤不算。
    expect(embedFlags("<blockquotes></blockquotes><iframes>")).toBe("bq0_if0_fv0_fp0");
    expect(embedFlags("")).toBe("bq0_if0_fv0_fp0");
  });
});

// 形狀照 2026-11-29 實際的 Facebook oEmbed 回應。
const FB_VIDEO_HTML = `<div id="fb-root"></div><script async src="https://connect.facebook.net/zh_TW/sdk.js"></script>`
  + `<div class="fb-video"><blockquote cite="https://www.facebook.com/facebook/videos/1/" class="fb-xfbml-parse-ignore">`
  + `<a href="https://www.facebook.com/facebook/videos/1/">How to Share With Just Friends</a><p>How to share with just friends.</p>`
  + `Posted by <a href="https://www.facebook.com/facebook">Facebook</a> on Friday, December 5, 2014</blockquote></div>`;
const FB_POST_HTML = `<div id="fb-root"></div><div class="fb-post" data-href="https://www.facebook.com/facebook/posts/1"></div>`;

describe("Facebook（官方 oEmbed，2026-11-29 使用者決定）", () => {
  it("解析影片的嵌入 HTML；一般貼文只有嵌入框時回 null", () => {
    expect(parseFacebookEmbed(FB_VIDEO_HTML)).toEqual({ title: "How to Share With Just Friends", author: "Facebook",
      description: "How to share with just friends." });
    expect(parseFacebookEmbed(FB_POST_HTML)).toBeNull();
  });

  it("影片走 oembed_video、貼文走 oembed_post；分享短網址先展開；沒有文字時當書籤", async () => {
    const urls: string[] = [];
    const fetcher = fakeFetch(async (url) => {
      urls.push(url);
      if (url === "https://fb.watch/abc/") return new Response(null, { status: 302, headers: { location: "https://www.facebook.com/facebook/videos/1/" } });
      if (url === "https://www.facebook.com/share/p/xyz/") return new Response(null, { status: 302, headers: { location: "https://www.facebook.com/login/?next=x" } });
      if (url.includes("/oembed_video?")) return new Response(JSON.stringify({ html: FB_VIDEO_HTML }));
      if (url.includes("/oembed_post?")) return new Response(JSON.stringify({ html: FB_POST_HTML }));
      return new Response("", { status: 404 });
    });
    const video = await fetchMeta("https://fb.watch/abc/", { fetcher });
    expect(video).toMatchObject({ kind: "facebook", title: "How to Share With Just Friends", author: "Facebook",
      finalUrl: "https://www.facebook.com/facebook/videos/1/" });
    expect(urls[1]).toBe(`https://graph.facebook.com/v27.0/oembed_video?url=${encodeURIComponent("https://www.facebook.com/facebook/videos/1/")}`);
    expect(readingScope({ note: "", meta: video })).toBe("網址＋Facebook 影片標題、說明與發佈者");
    expect(buildPrompt({ url: "https://fb.watch/abc/", notes: "", meta: video, tags: [] }).user)
      .toContain("影片說明：How to share with just friends.");

    urls.length = 0;
    expect(await fetchMeta("https://www.facebook.com/reel/123", { fetcher })).toMatchObject({ kind: "facebook" });
    expect(urls[0]).toContain("/oembed_video?");
    urls.length = 0;
    // 跳到登入頁不跟，直接用原分享網址問 oEmbed；貼文沒有文字就當書籤。
    expect(await fetchMeta("https://www.facebook.com/share/p/xyz/", { fetcher }))
      .toMatchObject({ kind: null, skipped: "Facebook 沒有提供文字（只有嵌入框，或貼文不公開）" });
    expect(urls.filter((u) => u.includes("login"))).toEqual([]);
    expect(urls[1]).toContain("/oembed_post?");
    expect(await fetchMeta("https://www.facebook.com/x/posts/1", { fetcher: async () => new Response("{}", { status: 400 }) }))
      .toMatchObject({ kind: null });
  });

  describe("讀不到時記下原因（2026-11-30：Cloudflare 上讀不到、本機讀得到）", () => {
    afterEach(() => vi.restoreAllMocks());
    let spies: Array<ReturnType<typeof vi.spyOn>> = [];
    const logged = () => spies.flatMap((s) => s.mock.calls).map((c) => String(c[0]));
    const spy = () => {
      spies = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
    };

    it("HTTP 錯誤記狀態碼與 Meta 的錯誤代碼，不記網址", async () => {
      spy();
      const body = JSON.stringify({ error: { code: 4, error_subcode: 1349210, message: "Application request limit reached" } });
      await fetchMeta("https://www.facebook.com/facebook/videos/1/", { fetcher: async () => new Response(body, { status: 403 }) });
      const lines = logged().filter((l) => l.includes("facebook_oembed_failed"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/\[WARN\] facebook_oembed_failed status=403 state=video_meta_4_1349210$/u);
      expect(lines[0]).not.toContain("facebook.com");
    });

    it("回應不是 JSON、回 200 但沒有文字、連線失敗，各記一種 state", async () => {
      spy();
      const url = "https://www.facebook.com/facebook/videos/1/";
      await fetchMeta(url, { fetcher: async () => new Response("<html>blocked</html>", { status: 429 }) });
      await fetchMeta(url, { fetcher: async () => new Response(JSON.stringify({ html: FB_POST_HTML })) });
      await fetchMeta(url, { fetcher: async () => { throw new TypeError("network"); } });
      const lines = logged().filter((l) => l.includes("facebook_oembed_failed"));
      expect(lines.map((l) => l.replace(/^.*facebook_oembed_failed ?/u, ""))).toEqual([
        "status=429 state=video_not_json", `status=200 state=video_no_text_bq0_if0_fv0_fp1 count=${FB_POST_HTML.length}`,
        "state=video_fetch_error"]);
    });
  });
});

describe("Bluesky、Vimeo、Reddit（官方免 token 端點）", () => {
  it("Bluesky：帳號名稱換成 DID 後讀貼文，連結卡片一起讀；讀不到時回報", async () => {
    expect(blueskyPost("https://bsky.app/profile/bsky.app/post/3n3fbpqxoj227")).toEqual({ actor: "bsky.app", rkey: "3n3fbpqxoj227" });
    expect(blueskyPost("https://bsky.app/profile/bsky.app")).toBeNull();
    const urls: string[] = [];
    const fetcher = fakeFetch(async (url) => {
      urls.push(url);
      if (url.includes("resolveHandle")) return new Response(JSON.stringify({ did: "did:plc:abc" }));
      return new Response(JSON.stringify({ posts: [{ author: { handle: "bsky.app", displayName: "Bluesky" },
        record: { text: "新功能上線" }, embed: { external: { title: "部落格", description: "說明" } } }] }));
    });
    const meta = await fetchMeta("https://bsky.app/profile/bsky.app/post/3n3fbpqxoj227", { fetcher });
    expect(meta).toMatchObject({ kind: "bluesky", author: "Bluesky @bsky.app", description: "新功能上線 連結卡片：部落格—說明" });
    expect(urls[0]).toBe("https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=bsky.app");
    expect(urls[1]).toBe(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent("at://did:plc:abc/app.bsky.feed.post/3n3fbpqxoj227")}`);
    expect(readingScope({ note: "", meta })).toBe("網址＋Bluesky 貼文全文與作者");
    expect(buildPrompt({ url: "https://bsky.app/x", notes: "", meta, tags: [] }).user).toContain("貼文內容：新功能上線");
    expect(await fetchMeta("https://bsky.app/profile/x/post/abc", { fetcher: async () => new Response("", { status: 400 }) }))
      .toMatchObject({ kind: null, skipped: "Bluesky 讀不到貼文" });
  });

  describe("Bluesky：同一位作者的整串（#336）", () => {
    const node = (text: string, did = "did:plc:me", createdAt = "2026-01-01T00:00:00Z", over: Record<string, unknown> = {}) =>
      ({ post: { author: { did, handle: "me" }, record: { text, createdAt } }, ...over });
    const URL_ = "https://bsky.app/profile/did:plc:me/post/3abc";
    const read = (thread: () => Response) => {
      const urls: string[] = [];
      const fetcher = fakeFetch(async (url) => {
        urls.push(url);
        return url.includes("getPostThread") ? thread() : new Response(JSON.stringify({ posts: [node("第二則").post] }));
      });
      return fetchMeta(URL_, { fetcher }).then((meta) => ({ meta, urls }));
    };

    it("前後都接同一位作者的連續貼文，別人的留言不混進來；岔開時取最早的那則", async () => {
      const other = "did:plc:other";
      const { meta, urls } = await read(() => new Response(JSON.stringify({ thread: node("第二則", undefined, undefined, {
        parent: node("第一則", undefined, undefined, { parent: node("別人的貼文", other, undefined, { parent: node("更早的不接") }) }),
        replies: [node("別人的留言", other, "2025-01-01T00:00:00Z", { replies: [node("回別人的話")] }), node("後來的補充", undefined, "2026-01-02T00:00:00Z"),
          { $type: "app.bsky.feed.defs#notFoundPost" }, null,
          node("第三則", undefined, "2026-01-01T00:01:00Z", { replies: [node("第四則", undefined, undefined, { replies: [node("謝謝", other)] })] })],
      }) })));
      expect(meta).toMatchObject({ kind: "bluesky", description: "第二則", thread: { before: ["第一則"], after: ["第三則", "第四則"], omitted: 0 } });
      expect(urls.at(-1)).toBe(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${
        encodeURIComponent("at://did:plc:me/app.bsky.feed.post/3abc")}&depth=25&parentHeight=25`);
      expect(readingScope({ note: "", meta })).toBe("網址＋Bluesky 貼文全文與作者＋同一串的其他 3 則");
      expect(buildPrompt({ url: URL_, notes: "", meta, tags: [] }).user)
        .toContain("同一串的其他貼文（同作者；上面的貼文內容是第 2 則）：\n第 1 則：第一則\n第 3 則：第三則\n第 4 則：第四則");
    });

    it.each([
      ["沒有後續", () => new Response(JSON.stringify({ thread: node("第二則", undefined, undefined, { replies: [node("別人", "did:plc:other")] }) }))],
      ["格式不對", () => new Response(JSON.stringify({ thread: { replies: "x" } }))],
      ["不是 JSON", () => new Response("壞掉")],
      ["回應錯誤", () => new Response("", { status: 500 })],
      ["連不上", () => { throw new TypeError("network"); }],
    ])("%s：照原本只用單則", async (_name, thread) => {
      const { meta } = await read(thread);
      expect(meta).toMatchObject({ kind: "bluesky", description: "第二則", skipped: null });
      expect(meta).not.toHaveProperty("thread");
    });
  });

  describe("Threads：同一位作者的整串（#336）", () => {
    const node = (text: string | null, pk = "1", link: unknown = null) =>
      ({ user: { pk }, caption: text === null ? null : { text }, text_post_app_info: { link_preview_attachment: link } });
    const posts = (...nodes: unknown[]) => ({ posts: { edges: nodes.map((n) => ({ node: n })) } });
    const block = (media: unknown) => `<script type="application/json" nonce="x" data-sjs>${
      JSON.stringify({ require: [["a", [{ __bbox: { result: { data: { media } } } }]]] }).replace(/</gu, "\\u003C")}</script>`;
    const up = (...nodes: unknown[]) => block({ user: { pk: "1" }, text_post_app_info: { containing_thread: posts(...nodes) } });
    const down = (...nodes: unknown[]) => block({ text_post_app_info: { self_thread: posts(...nodes),
      direct_replies: { edges: [{ node: posts(node("別人的留言", "9"), node("作者回留言")) }] } } });
    const og = `<meta property="og:title" content="A (&#064;a) on Threads" /><meta property="og:description" content="第二則" />`;
    const read = (body: string) => fetchMeta("https://www.threads.com/@a/post/B", {
      fetcher: fakeFetch(async () => new Response(`<html>${og}${body}</html>`, { headers: { "content-type": "text/html" } })) });

    it("前後都接同一位作者的貼文，附連結卡片；別人的留言、推薦貼文不讀；資料在 512 KB 之後也讀得到", async () => {
      const link = { title: "專案首頁", raw_url: "https://example.com/p" };
      const meta = await read(`${"<i></i>".repeat(100_000)}${up(node("更早的不接"), node("別人的貼文", "9"), node("第一則"))}${
        block({ thread_items: [{ post: node("推薦貼文") }] })}${down(node("第三則 a<b"), node(null), node("連結", "1", link), node("https://example.com/p", "1", link))}`);
      expect(meta).toMatchObject({ kind: "threads", description: "第二則", thread: { before: ["第一則"], omitted: 0,
        after: ["第三則 a<b", "連結 連結卡片：專案首頁 https://example.com/p", "https://example.com/p 連結卡片：專案首頁"] } });
      expect(readingScope({ note: "", meta })).toBe("網址＋Threads 貼文開頭與作者＋同一串的其他 4 則");
      expect(buildPrompt({ url: "https://www.threads.com/@a/post/B", notes: "", meta, tags: [] }).user)
        .toContain("同一串的其他貼文（同作者；上面的貼文內容是第 2 則）：");
    });

    it("讀到一半逾時或斷線：用已經讀到的開頭；一開始就斷線時當成讀不到", async () => {
      const broken = (first: string) => {
        let sent = false;
        return fetchMeta("https://www.threads.com/@a/post/B", { fetcher: fakeFetch(async () => new Response(new ReadableStream({
          pull(controller) {
            if (sent || !first) return controller.error(new DOMException("The operation timed out", "TimeoutError"));
            sent = true;
            controller.enqueue(new TextEncoder().encode(first));
          },
        }), { headers: { "content-type": "text/html" } })) });
      };
      const meta = await broken(`<html>${og}<script type="application/json">{"self_thread":`);
      expect(meta).toMatchObject({ kind: "threads", description: "第二則", skipped: null });
      expect(meta).not.toHaveProperty("thread");
      expect(await broken("")).toMatchObject({ kind: null });
    });

    it.each([
      ["沒有後續", up() + down()],
      ["格式改了", block({ something: 1 })],
      ["欄位不是預期的形狀", block({ user: null, text_post_app_info: { self_thread: { posts: { edges: "x" } }, containing_thread: {} } })],
      ["不是 JSON", `<script type="application/json">{"self_thread": 壞掉</script>`],
      ["不知道本則作者時，不接前面的", block({ text_post_app_info: { containing_thread: posts(node("可能是別人的", "9")) } })],
    ])("%s：照原本只用單則", async (_name, body) => {
      const meta = await read(body);
      expect(meta).toMatchObject({ kind: "threads", description: "第二則", skipped: null });
      expect(meta).not.toHaveProperty("thread");
    });
  });

  it("Vimeo oEmbed 帶說明與長度；Reddit 貼文走 oEmbed，其他 Reddit 頁面照一般網頁", async () => {
    const urls: string[] = [];
    const fetcher = fakeFetch(async (url) => {
      urls.push(url);
      if (url.startsWith("https://vimeo.com/api/oembed.json")) {
        return new Response(JSON.stringify({ title: "短片", author_name: "導演", description: "關於 AI 的短片", duration: 95 }));
      }
      if (url.startsWith("https://www.reddit.com/oembed")) return new Response(JSON.stringify({ title: "討論串", author_name: "u1" }));
      return new Response("<title>子版</title>", { headers: { "content-type": "text/html" } });
    });
    const vimeo = await fetchMeta("https://vimeo.com/76979871", { fetcher });
    expect(vimeo).toMatchObject({ kind: "oembed", title: "短片", description: "關於 AI 的短片", seconds: 95 });
    expect(buildPrompt({ url: "https://vimeo.com/76979871", notes: "", meta: vimeo, tags: [] }).user).toContain("影片長度：1 分 35 秒");
    expect(await fetchMeta("https://www.reddit.com/r/ClaudeAI/comments/abc/title/", { fetcher }))
      .toMatchObject({ kind: "oembed", title: "討論串", author: "u1" });
    expect(await fetchMeta("https://www.reddit.com/r/ClaudeAI/", { fetcher })).toMatchObject({ kind: "html", title: "子版" });
    expect(urls[0]).toBe(`https://vimeo.com/api/oembed.json?url=${encodeURIComponent("https://vimeo.com/76979871")}`);
  });
});
