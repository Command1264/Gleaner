// #200：從原文挑出提到的資源（GitHub、官網、App 頁面等），放在卡片「來源」每個來源底下的收合區塊（2026-12-16 使用者決定）。
import { describe, expect, it } from "vitest";
import { cardBlocks } from "../src/core/card-blocks.ts";
import { type Card, notionContent, validateCard } from "../src/core/cards.ts";
import { metaLines } from "../src/core/classify.ts";
import { blocksToMarkdown, type MarkdownBlock } from "../src/core/notion-markdown.ts";
import { type OrganizeInput, ORGANIZE_SCHEMA, draftToCard, parseDraft } from "../src/core/organize.ts";
import { cardRulesText } from "../src/core/card-rules.ts";
import { embedText } from "../src/core/vectors.ts";
import { extractArticleLinks } from "../src/platforms/html.ts";

const card = (over: Partial<Card> = {}): Card => ({
  title: "介紹一個 CLI 工具", category: "AI開發／Skills與外掛", adoption: "試用", summary: "介紹工具。", points: ["可以檢查程式"],
  tags: ["Claude"], created: "2026-12-16", updated: "2026-12-16", linkStatus: "正常",
  sources: [{ key: "k1", url: "https://blog.example.com/post", title: "工具介紹", author: "某作者", reposter: "", note: "", sharedAt: "2026-12-16",
    resources: [
      { url: "https://github.com/owner/tool", name: "owner/tool", note: "工具的原始碼" },
      { url: "https://tool.dev", name: "Tool 官網", note: "" },
    ] }],
  ...over,
});

describe("讀網頁時收集文中連結", () => {
  const html = `<html><body><nav><a href="https://nav.example.com">選單</a></nav><article>
    <p>工具在 <a href="https://github.com/owner/tool">GitHub</a>，官網是 <a href='https://tool.dev/#top'>這裡</a>。</p>
    <p>再看一次 <a href="https://github.com/owner/tool">repo</a>、<a href="/about">站內</a>、<a href="https://www.blog.example.com/x">同站</a>、
    <a href="mailto:a@b.c">信箱</a>、<a href="javascript:void(0)">按鈕</a>。</p></article></body></html>`;
  it("只取正文裡的 http(s) 外部連結：去掉導覽列、站內、同一個網站、重複與 # 之後的部分", () => {
    expect(extractArticleLinks(html, "https://blog.example.com/post")).toEqual(["https://github.com/owner/tool", "https://tool.dev/"]);
  });
  it("連結裡的憑證參數去掉；太長的網址不收", () => {
    const html = `<article><p><a href="https://tool.dev/a?mcp_token=abc&x=1">a</a><a href="https://long.dev/${"x".repeat(2100)}">b</a></p></article>`;
    expect(extractArticleLinks(html, "https://blog.example.com/post")).toEqual(["https://tool.dev/a?x=1"]);
  });
  it("最多 30 筆", () => {
    const many = `<article>${Array.from({ length: 40 }, (_, i) => `<p><a href="https://site${i}.com/">${i}</a></p>`).join("")}</article>`;
    expect(extractArticleLinks(many, "https://blog.example.com/post")).toHaveLength(30);
  });
  it("文中連結寫進給模型的內容（收件匣閱讀區塊也是這幾行）", () => {
    const lines = metaLines({ kind: "html", title: "T", links: ["https://github.com/owner/tool", "https://tool.dev/"] });
    expect(lines.join("\n")).toContain("文中連結（原文裡的超連結）：\n- https://github.com/owner/tool\n- https://tool.dev/");
    expect(metaLines({ kind: "html", title: "T" }).join("\n")).not.toContain("文中連結");
  });
});

describe("卡片上的資源", () => {
  it("來源底下多一個「文中提到的資源」，每個資源一行：連結與一句說明", () => {
    const md = notionContent(card());
    expect(md).toContain([
      "- [工具介紹](https://blog.example.com/post) — 某作者・`blog.example.com`",
      "  - 分享日期：2026-12-16",
      "  - 文中提到的資源（2）",
      "    - [owner/tool](https://github.com/owner/tool)：工具的原始碼",
      "    - [Tool 官網](https://tool.dev)",
    ].join("\n"));
  });
  it("Worker 寫的區塊：資源放在來源項目底下的收合區塊（toggle）", () => {
    const [, source] = cardBlocks(card()) as unknown as Array<{ type: string; bulleted_list_item: { children: Array<Record<string, unknown>> } }>;
    const toggle = source.bulleted_list_item.children.at(-1) as { type: string; toggle: { rich_text: Array<{ text: { content: string } }>; children: unknown[] } };
    expect(toggle.type).toBe("toggle");
    expect(toggle.toggle.rich_text.map((r) => r.text.content).join("")).toBe("文中提到的資源（2）");
    expect(toggle.toggle.children).toHaveLength(2);
  });
  it("匯出到 Obsidian：收合區塊照清單寫出，和 Claude Code 備援寫的內文相同", () => {
    const asRead = (blocks: unknown[], prefix = "b"): MarkdownBlock[] => (blocks as Array<Record<string, unknown>>).map((b, i) => {
      const type = String(b.type);
      const body = { ...(b[type] as Record<string, unknown>) };
      const children = (body.children as unknown[] | undefined) ?? [];
      delete body.children;
      body.rich_text = ((body.rich_text as Array<Record<string, unknown>> | undefined) ?? []).map((r) => {
        const text = r.text as { content: string; link?: { url: string } };
        return { ...r, plain_text: text.content, href: text.link?.url ?? null };
      });
      return { id: `${prefix}${i}`, type, [type]: body, children: asRead(children, `${prefix}${i}-`) } as MarkdownBlock;
    });
    const md = blocksToMarkdown(asRead(cardBlocks(card()))).replace(/<(https?:\/\/[^>]+)>/gu, "[$1]($1)");
    expect(md).toBe(notionContent(card()));
  });
  it("最上層的收合區塊（逐字稿）照舊不匯出", () => {
    expect(blocksToMarkdown([{ id: "t", type: "toggle", toggle: { rich_text: [{ plain_text: "逐字稿" }] },
      children: [{ id: "p", type: "paragraph", paragraph: { rich_text: [{ plain_text: "大家好" }] } }] }])).toBe("");
  });
  it("資源的網址要是 http(s)、名稱要有字", () => {
    expect(validateCard(card())).toEqual([]);
    const bad = (r: unknown) => validateCard(card({ sources: [{ ...card().sources[0], resources: [r] as never }] }));
    expect(bad({ url: "javascript:alert(1)", name: "x" })).toContain("sources");
    expect(bad({ url: "https://a.com", name: "" })).toContain("sources");
  });
  it("/find 的關鍵字與向量文字含資源名稱", () => {
    const body = notionContent(card());
    expect(embedText("介紹一個 CLI 工具", body)).toContain("提到的資源：owner/tool、Tool 官網");
  });
});

describe("自動整理挑資源", () => {
  const input = (over: Partial<OrganizeInput> = {}): OrganizeInput => ({
    key: "k1", url: "https://blog.example.com/post", note: "看 https://npmjs.com/package/tool", sharedAt: "2026-12-16",
    category: "AI開發／Skills與外掛", adoption: "試用", summary: "介紹工具。", tags: ["Claude"],
    content: "標題：工具介紹\n文中連結（原文裡的超連結）：\n- https://github.com/owner/tool\n- https://tool.dev/",
    transcripts: [], linkStatus: "正常", today: "2026-12-16", ...over,
  });
  const draft = (resources: unknown) => ({ title: "介紹一個 CLI 工具", source_title: "工具介紹", tags: ["測試與驗收"], summary: "介紹工具。",
    points: ["可以檢查程式"], author: "某作者", reposter: "", resources });
  it("模型輸出 resources；只留內容或分享文字裡真的出現的網址，同網站、重複與不是 http(s) 的拿掉", () => {
    const parsed = parseDraft(draft([
      { url: "https://github.com/owner/tool", name: "owner/tool", note: "原始碼" },
      { url: "https://github.com/owner/tool", name: "重複", note: "" },
      { url: "https://tool.dev/", name: "Tool 官網", note: "" },
      { url: "https://npmjs.com/package/tool", name: "npm 套件", note: "" },
      { url: "https://made-up.example.com", name: "模型編的", note: "" },
      { url: "https://blog.example.com/other", name: "同網站", note: "" },
      { url: "ftp://tool.dev", name: "不是 http", note: "" },
    ]));
    if (!parsed.ok) throw new Error("parse failed");
    expect(draftToCard(parsed.draft, input()).sources[0].resources).toEqual([
      { url: "https://github.com/owner/tool", name: "owner/tool", note: "原始碼" },
      { url: "https://tool.dev/", name: "Tool 官網", note: "" },
      { url: "https://npmjs.com/package/tool", name: "npm 套件", note: "" },
    ]);
  });
  it("寫進 Notion 前去掉資源與來源標題裡網址的憑證參數", () => {
    const parsed = parseDraft({ ...draft([{ url: "https://tool.dev/a?mcp_token=abc", name: "看 https://tool.dev/?token=x", note: "" }]),
      source_title: "https://blog.example.com/p?secret=1" });
    if (!parsed.ok) throw new Error("parse failed");
    const source = draftToCard(parsed.draft, input({ content: "- https://tool.dev/a?mcp_token=abc" })).sources[0];
    expect(source.resources).toEqual([{ url: "https://tool.dev/a", name: "看 https://tool.dev/", note: "" }]);
    expect(source.title).toBe("https://blog.example.com/p");
  });
  it("中文緊接在網址後面時，網址到中文前結束", () => {
    const parsed = parseDraft(draft([{ url: "https://tool.dev/", name: "Tool", note: "" }]));
    if (!parsed.ok) throw new Error("parse failed");
    expect(draftToCard(parsed.draft, input({ content: "官網https://tool.dev/是這個", note: "" })).sources[0].resources).toHaveLength(1);
  });
  it("最多 8 個；沒有資源、舊的輸出沒有這個欄位或媒體分享時不放", () => {
    const urls = Array.from({ length: 10 }, (_, i) => `https://site${i}.com/`);
    const parsed = parseDraft(draft(urls.map((url) => ({ url, name: url, note: "" }))));
    if (!parsed.ok) throw new Error("parse failed");
    expect(draftToCard(parsed.draft, input({ content: urls.join("\n") })).sources[0].resources).toHaveLength(8);
    const none = parseDraft(draft([]));
    if (!none.ok) throw new Error("parse failed");
    expect(draftToCard(none.draft, input()).sources[0]).not.toHaveProperty("resources");
    const old = parseDraft({ ...draft([]), resources: undefined });
    if (!old.ok) throw new Error("parse failed");
    expect(draftToCard(old.draft, input()).sources[0]).not.toHaveProperty("resources");
    expect(draftToCard(parsed.draft, input({ url: null, content: urls.join("\n") })).sources[0]).not.toHaveProperty("resources");
  });
  it("結構化輸出與卡片寫法都有 resources 的規則", () => {
    expect(ORGANIZE_SCHEMA.required).toContain("resources");
    expect(cardRulesText()).toMatch(/提到的資源/u);
  });
});
