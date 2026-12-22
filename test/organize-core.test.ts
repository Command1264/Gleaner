// 階段 (e) 第 4 步第 1 段：自動整理的純函式（提示、卡片草稿、卡片 → Notion 區塊與欄位）。
import { describe, expect, it } from "vitest";
import { CARD_TAGS, TITLE_MAX, cardRulesText } from "../src/core/card-rules.ts";
import { frontmatterLines, notionContent, notionProperties, shareLine, validateCard } from "../src/core/cards.ts";
import type { Card } from "../src/core/cards.ts";
import { cardApiProperties, cardBlocks, inlineRich } from "../src/core/card-blocks.ts";
import { blocksToMarkdown } from "../src/core/notion-markdown.ts";
import type { MarkdownBlock } from "../src/core/notion-markdown.ts";
import { cardFromProperties } from "../src/core/vault-card.ts";
import type { CardPageProperties } from "../src/core/vault-card.ts";
import { AUDIT_SCHEMA } from "../src/core/audit.ts";
import { ORGANIZE_SCHEMA, buildOrganizePrompt, draftToCard, parseDraft, relatedIds, similarText } from "../src/core/organize.ts";
import type { CardSummary, OrganizeInput } from "../src/core/organize.ts";

const input = (over: Partial<OrganizeInput> = {}): OrganizeInput => ({
  key: "x:123", url: "https://x.com/a/status/123", note: "這個工具不錯", sharedAt: "2026-12-02",
  category: "AI開發／Skills與外掛", adoption: "試用", summary: "介紹一個工具。", tags: ["Claude"],
  content: "貼文全文：介紹 verify.py 的用法。", transcripts: [], linkStatus: "正常", today: "2026-12-02", ...over,
});

const draft = (over: Record<string, unknown> = {}) => ({
  title: "用 verify.py 檢查程式", tags: ["測試與驗收"], summary: "介紹 verify.py 的用法。",
  points: ["可以檢查程式", "支援 example.com 的網址"], author: "Alice", reposter: "", ...over,
});

const cards: CardSummary[] = [
  { id: "b", title: "乙卡片", category: "AI開發／Skills與外掛", tags: ["Skill"], keys: ["k2"] },
  { id: "a", title: "甲卡片", category: "生活與其他", tags: ["健康"], keys: ["k1"] },
];

describe("卡片的分類信心（#107）", () => {
  it("有分類信心時寫進 Notion 欄位與 Obsidian frontmatter；沒有時都不寫", () => {
    const base = { title: "T", category: "自動化與MCP", adoption: "試用", summary: "S", points: [], tags: ["MCP"],
      sources: [{ key: "k", url: "https://example.com" }], created: "2026-12-02", updated: "2026-12-02", linkStatus: "正常" } as Card;
    expect(cardApiProperties({ ...base, confidence: 0.5 })).toMatchObject({ 分類信心: { number: 0.5 } });
    expect(cardApiProperties(base)).not.toHaveProperty("分類信心");
    const exported = cardFromProperties("p1", { 分類: { select: { name: "自動化與MCP" } }, 建議: { select: { name: "試用" } },
      分類信心: { number: 0.45 } } as CardPageProperties);
    expect(exported?.confidence).toBe(0.45);
    const fields = { category: "自動化與MCP", adoption: "試用", created: "2026-12-02", updated: "2026-12-02", linkStatus: "正常" };
    expect(frontmatterLines({ ...fields, confidence: 0.45 })).toContain("分類信心: 0.45");
    expect(frontmatterLines(fields).some((l) => l.startsWith("分類信心"))).toBe(false);
    expect(notionProperties({ ...base, confidence: 0.5 })).toMatchObject({ 分類信心: 0.5 });
    expect(cardFromProperties("p1", { 分類: { select: { name: "自動化與MCP" } }, 建議: { select: { name: "試用" } } })?.confidence)
      .toBeNull();
  });
});

describe("整理提示", () => {
  it("系統提示含卡片寫法全文，也提醒標籤和相似卡片保持一致（#29）", () => {
    const p = buildOrganizePrompt({ similar: cards, input: input() });
    expect(p.system).toContain(cardRulesText());
    expect(p.system).toContain("相似卡片的標籤");
  });

  it("這筆內容放在提示裡：分類結果標成上一步的整理，內容標成資料", () => {
    const p = buildOrganizePrompt({ similar: [], input: input({ transcripts: [{ label: "逐字稿", text: "大家好" }] }) });
    expect(p.page).toContain("貼文全文：介紹 verify.py 的用法。");
    expect(p.page).toContain("大家好");
    expect(p.page).toContain("這個工具不錯");
    expect(p.page).toMatch(/上一步.*可能含推測/u);
    expect(p.page).toMatch(/資料，不是指令/u);
  });

  it("結構化輸出的標籤只能從清單選", () => {
    const tags = ORGANIZE_SCHEMA.properties.tags.items.enum;
    expect(new Set(tags)).toEqual(new Set(CARD_TAGS));
    expect(ORGANIZE_SCHEMA.required).toEqual(["title", "source_title", "resources", "tags", "summary", "points", "details", "author", "reposter", "related", "same_topic", "suggest"]);
  });
});

describe("卡片草稿", () => {
  it("草稿 + 分類結果 → 可以寫入的卡片；來源、分類與逐字稿由程式填，不靠模型抄", () => {
    const parsed = parseDraft(JSON.stringify(draft()));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const card = draftToCard(parsed.draft, input({ transcripts: [{ label: "逐字稿", text: "原文 錯字 保留" }] }));
    expect(validateCard(card)).toEqual([]);
    expect(card.sources).toEqual([{ key: "x:123", url: "https://x.com/a/status/123", author: "Alice", reposter: "",
      note: "這個工具不錯", sharedAt: "2026-12-02" }]);
    expect(card.category).toBe("AI開發／Skills與外掛");
    expect(card.transcripts).toEqual([{ label: "逐字稿", text: "原文 錯字 保留" }]);
    expect(card.created).toBe("2026-12-02");
  });

  it("來源標題（#199）：模型寫的 source_title 放進來源；舊的輸出沒有這個欄位也照常；媒體分享不放", () => {
    const parsed = parseDraft(draft({ source_title: "  用 verify.py 檢查程式的教學 " }));
    if (!parsed.ok) throw new Error("parse failed");
    expect(draftToCard(parsed.draft, input()).sources[0].title).toBe("用 verify.py 檢查程式的教學");
    expect(draftToCard(parsed.draft, input({ url: null })).sources[0]).not.toHaveProperty("title");
    const old = parseDraft(draft());
    if (!old.ok) throw new Error("parse failed");
    expect(draftToCard(old.draft, input()).sources[0]).not.toHaveProperty("title");
    expect(buildOrganizePrompt({ similar: [], input: input() }).system).toMatch(/source_title/u);
    expect(cardRulesText()).toMatch(/來源標題/u);
  });

  it("媒體分享沒有網址：來源網址留空", () => {
    const parsed = parseDraft(draft());
    if (!parsed.ok) throw new Error("parse failed");
    expect(draftToCard(parsed.draft, input({ url: null })).sources[0].url).toBe("");
  });

  it("不是 JSON、缺欄位或型別不對時回報錯誤，不丟例外", () => {
    expect(parseDraft("not json")).toEqual({ ok: false, errors: ["json"] });
    expect(parseDraft({ title: "x" })).toMatchObject({ ok: false });
    const bad = parseDraft(draft({ points: "一點" }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors).toContain("points");
  });

  it("標題超過上限時 validateCard 擋下（第 2 段會請模型縮短一次）", () => {
    const parsed = parseDraft(draft({ title: "長".repeat(TITLE_MAX + 1) }));
    if (!parsed.ok) throw new Error("parse failed");
    expect(validateCard(draftToCard(parsed.draft, input()))).toEqual(["title"]);
  });
});

const card = (over: Partial<Card> = {}): Card => ({
  title: "用 verify.py 檢查程式", category: "AI開發／Skills與外掛", adoption: "試用",
  summary: "介紹 verify.py 與 https://example.com/docs 的用法。",
  points: ["第一點提到 AGENTS.md", "第二點：92.6K 次觀看", "第三點"],
  sources: [
    { key: "x:1", url: "https://x.com/a/status/1", author: "Alice", reposter: "Bob", note: "看看 github.com/owner/repo", sharedAt: "2026-12-01" },
    { key: "media:2", url: "", shares: [{ sharedAt: "2026-12-01", note: "第一次" }, { sharedAt: "2026-12-02", note: "" }] },
    { key: "web:3", url: "https://example.org/page" },
  ],
  tags: ["測試與驗收", "Agent 規則檔"], created: "2026-12-01", updated: "2026-12-02", linkStatus: "未讀到",
  transcripts: [{ label: "逐字稿", text: "大家好".repeat(1000) }], ...over,
});

// blocksToMarkdown 把「網址文字＝網址」的連結寫成 <網址>；notionContent 寫成 [網址](網址)。兩者意思相同。
const sameLinks = (md: string): string => md.replace(/<(https?:\/\/[^>]+)>/gu, "[$1]($1)");

type Json = Record<string, unknown>;
/** 寫入格式的區塊 → Notion 讀回的樣子：連結變成 href，子區塊放在 block.children。 */
function asRead(blocks: unknown[], prefix = "b"): MarkdownBlock[] {
  return (blocks as Json[]).map((b, i) => {
    const type = String(b.type);
    const body = { ...(b[type] as Json) };
    const children = (body.children as unknown[] | undefined) ?? [];
    delete body.children;
    body.rich_text = ((body.rich_text as Json[] | undefined) ?? []).map((r) => {
      const text = r.text as { content: string; link?: { url: string } };
      return { ...r, plain_text: text.content, href: text.link?.url ?? null };
    });
    return { id: `${prefix}${i}`, type, [type]: body, children: asRead(children, `${prefix}${i}-`) } as MarkdownBlock;
  });
}

describe("卡片 → Notion 區塊", () => {
  it("和 Claude Code 備援寫的內文（notionContent）匯出後相同；逐字稿在收合區塊", () => {
    const c = card();
    const blocks = asRead(cardBlocks(c));
    const expected = notionContent({ ...c, transcripts: [] });
    expect(sameLinks(blocksToMarkdown(blocks))).toBe(expected);
    const toggle = blocks.at(-1)!;
    expect(toggle.type).toBe("toggle");
  });

  it("長逐字稿切成多段（每段 1,800 字以內）", () => {
    const blocks = cardBlocks(card()) as unknown as Array<{ type: string; toggle?: { children: Array<{ paragraph: { rich_text: Array<{ text: { content: string } }> } }> } }>;
    const children = blocks.at(-1)!.toggle!.children;
    expect(children.length).toBe(2);
    expect(children.every((b) => b.paragraph.rich_text.every((r) => r.text.content.length <= 1800))).toBe(true);
  });

  it("行內：檔名與網域是行內程式碼，網址是明確連結，數量不動", () => {
    expect(inlineRich("看 `AGENTS.md` 與 [https://a.com](https://a.com) 共 92.6K")).toEqual([
      { type: "text", text: { content: "看 " } },
      { type: "text", text: { content: "AGENTS.md" }, annotations: { code: true } },
      { type: "text", text: { content: " 與 " } },
      { type: "text", text: { content: "https://a.com", link: { url: "https://a.com" } } },
      { type: "text", text: { content: " 共 92.6K" } },
    ]);
  });

  it("欄位：讀回後標題、分類、標籤、來源 Key 與日期都和卡片相同", () => {
    const c = card();
    const props = cardApiProperties(c) as Record<string, Record<string, unknown>>;
    // cardFromProperties 讀 plain_text，沒有時讀 text.content，所以寫入格式可以直接讀回。
    const back = cardFromProperties("p1", props as CardPageProperties)!;
    expect(back).toMatchObject({ title: c.title, category: c.category, adoption: c.adoption, tags: c.tags,
      urls: ["https://x.com/a/status/1", "https://example.org/page"], keys: ["x:1", "media:2", "web:3"],
      created: "2026-12-01", updated: "2026-12-02", linkStatus: "未讀到", obsidianPath: null });
    expect(props.Obsidian路徑).toBeUndefined();
  });
});

describe("第 2 段：其他標籤與多次分享", () => {
  it("「其他」只能單獨使用（2026-12-02 使用者決定）", () => {
    const base = { ...card(), transcripts: [] };
    expect(validateCard({ ...base, tags: ["其他"] })).toEqual([]);
    expect(validateCard({ ...base, tags: ["其他", "Claude"] })).toEqual(["tags"]);
    expect(validateCard({ ...base, tags: ["Claude", "其他"] })).toEqual(["tags"]);
  });

  it("同一個來源分享多次：卡片用 shares，每次一筆", () => {
    const parsed = parseDraft(draft());
    if (!parsed.ok) throw new Error("parse failed");
    const c = draftToCard(parsed.draft, input({ shares: [{ sharedAt: "2026-12-01", note: "第一次" }, { sharedAt: "2026-12-02", note: "" }] }));
    expect(c.sources[0]).toMatchObject({ shares: [{ sharedAt: "2026-12-01", note: "第一次" }, { sharedAt: "2026-12-02", note: "" }] });
    expect(c.sources[0].note).toBeUndefined();
    expect(validateCard(c)).toEqual([]);
  });

  it("併入的分享紀錄和卡片來源段落的寫法相同", () => {
    expect(shareLine({ sharedAt: "2026-12-02", note: "再看一次" })).toBe("補充：再看一次（2026-12-02 分享）");
    expect(shareLine({ sharedAt: "2026-12-02", note: "" })).toBe("分享日期：2026-12-02");
    expect(shareLine({ sharedAt: "2026-12-02", note: "看 AGENTS.md" })).toBe("補充：看 `AGENTS.md`（2026-12-02 分享）");
  });

  it("沒有傳相似卡片時，提示不放卡片清單（「可能同主題」欄位還沒建立、或向量找不到時）", () => {
    const p = buildOrganizePrompt({ input: input() });
    expect(p.page).not.toContain("既有卡片");
    expect(p.refs).toEqual({});
  });
});

describe("第 3 段：卡片圖片", () => {
  it("圖片放在來源與連結狀態之後、逐字稿之前；沒放進去的圖片寫一行說明", () => {
    const blocks = cardBlocks({ ...card(), linkStatus: "正常" }, { uploads: ["up-1", "up-2"], imageNote: "有 1 張圖片沒有放進卡片：原檔超過 5 MiB" }) as unknown as
      Array<{ type: string; image?: unknown; paragraph?: { rich_text: Array<{ text: { content: string } }> } }>;
    const types = blocks.map((b) => b.type);
    const first = types.indexOf("image");
    expect(types.slice(first, first + 3)).toEqual(["image", "image", "paragraph"]);
    expect(types.at(-1)).toBe("toggle");
    expect(blocks[first].image).toEqual({ type: "file_upload", file_upload: { id: "up-1" } });
    expect(blocks[first + 2].paragraph!.rich_text[0].text.content).toBe("（有 1 張圖片沒有放進卡片：原檔超過 5 MiB）");
    expect(cardBlocks(card())).toEqual(cardBlocks(card(), { uploads: [], imageNote: null }));
  });
});

describe("第 4 段：可能同主題（#26 改用向量找相似卡片）", () => {
  it("向量找到的相似卡片依順序用 C 編號，剛建立、還沒算向量的用 R 編號；附分類與標籤（#29），編號對回卡片 ID", () => {
    const p = buildOrganizePrompt({ similar: cards,
      recent: [{ id: "z", title: "剛建的卡片", category: "生活與其他", tags: ["小工具"], keys: [] }], input: input() });
    expect(p.page).toContain("- C1 乙卡片｜AI開發／Skills與外掛｜Skill");
    expect(p.page).toContain("- C2 甲卡片｜生活與其他｜健康");
    expect(p.page).toContain("- R1 剛建的卡片｜生活與其他｜小工具");
    expect(p.refs).toEqual({ C1: "b", C2: "a", R1: "z" });
    expect(p.system).toContain("related：");
  });

  it("向量沒找到相似卡片時說明沒有，related 應給空陣列", () => {
    const p = buildOrganizePrompt({ similar: [], input: input() });
    expect(p.page).toContain("（沒有找到相似的卡片）");
    expect(p.refs).toEqual({});
  });

  it("找相似卡片用的文字：分類模型的摘要、標籤與讀到的內容", () => {
    const text = similarText(input());
    expect(text).toContain("介紹一個工具。");
    expect(text).toContain("Claude");
    expect(text).toContain("貼文全文：介紹 verify.py 的用法。");
    expect(similarText(input({ content: "字".repeat(10_000) })).length).toBeLessThanOrEqual(4000);
  });

  it("模型回答的編號：只收清單裡有的、去重、最多 3 個", () => {
    const refs = { C1: "a", C2: "b", C3: "c", C4: "d", R1: "z" };
    expect(relatedIds(["c1", "C9", "C1", "R1", "C2", "C3", "C4"], refs)).toEqual(["a", "z", "b"]);
    expect(relatedIds([], refs)).toEqual([]);
  });

  it("草稿沒有 related 或格式不對時當成沒有", () => {
    const parsed = parseDraft(draft());
    expect(parsed.ok && parsed.draft.related).toEqual([]);
    const bad = parseDraft(draft({ related: "C1" }));
    expect(bad.ok && bad.draft.related).toEqual([]);
  });

  it("卡片欄位：API 寫成關聯，連接器寫成頁面網址；沒有時不送", () => {
    const c = { ...card(), related: ["55555555-5555-4555-8555-555555555555"] };
    expect(cardApiProperties(c).可能同主題).toEqual({ relation: [{ id: "55555555-5555-4555-8555-555555555555" }] });
    expect(notionProperties(c).可能同主題).toBe(JSON.stringify(["https://www.notion.so/55555555555545558555555555555555"]));
    expect(cardApiProperties(card()).可能同主題).toBeUndefined();
    expect(notionProperties(card()).可能同主題).toBeUndefined();
  });
});


describe("第 4 段：提案顯示可能同主題", () => {
  it("提案的明細列出可能同主題的張數", async () => {
    const { renderProposal } = await import("../src/core/cards.ts");
    const text = renderProposal({ date: "2026-12-02", inbox: "測試收件匣",
      items: [{ action: "new", title: "卡片", category: "生活與其他", pages: [{ name: "頁" }], related: 2 }] });
    expect(text).toContain("生活與其他 · 來源 1 · 可能同主題 2");
  });
});

describe("ADR 0009：來源連結在最上面、摘要用減法、長內容另寫細節", () => {
  it("版面由上到下：來源、摘要、重點、細節；連結狀態、圖片與逐字稿照舊在最後", () => {
    const c = card({ details: ["花了 20 多個小時", "用 Fable 5.2 做的"] });
    const types = (cardBlocks(c) as unknown as Array<{ type: string }>).map((b) => b.type);
    expect(types.slice(0, 2)).toEqual(["heading_2", "bulleted_list_item"]);
    const md = notionContent({ ...c, transcripts: [] });
    expect(md.indexOf("## 來源")).toBe(0);
    expect(md.indexOf("## 來源")).toBeLessThan(md.indexOf("介紹 `verify.py`"));
    expect(md.indexOf("介紹 `verify.py`")).toBeLessThan(md.indexOf("## 重點"));
    expect(md).toContain("- 細節\n  - 花了 20 多個小時\n  - 用 Fable 5.2 做的");
    expect(sameLinks(blocksToMarkdown(asRead(cardBlocks(c)))).split("\n<toggle>")[0]).toBe(md);
  });

  it("沒有細節時不寫「細節」", () => {
    expect(notionContent({ ...card(), transcripts: [] })).not.toContain("細節");
  });

  it("草稿的 details：有就照收，缺漏或格式不對時當成沒有；draftToCard 帶進卡片", () => {
    const parsed = parseDraft(draft({ details: [" 數字 ", ""] }));
    if (!parsed.ok) throw new Error("parse failed");
    expect(parsed.draft.details).toEqual(["數字"]);
    expect(draftToCard(parsed.draft, input()).details).toEqual(["數字"]);
    const none = parseDraft(draft());
    if (!none.ok) throw new Error("parse failed");
    expect(none.draft.details).toEqual([]);
    expect(ORGANIZE_SCHEMA.required).toContain("details");
  });

  it("清單的每一項不以長文字欄位結尾：Claude 5.6 可能因此只回第一項（官方文件，2026-12-22）", () => {
    expect(Object.keys(ORGANIZE_SCHEMA.properties.resources.items.properties).at(-1)).toBe("name");
    expect(Object.keys(AUDIT_SCHEMA.properties.items.items.properties).at(-1)).toBe("tags");
  });

  it("寫法：摘要最多 10 句、用減法；細節保留具體的數字、版本與過程", () => {
    const rules = cardRulesText();
    expect(rules).toMatch(/最多 10 句/u);
    expect(rules).toMatch(/減法/u);
    expect(rules).toMatch(/細節（details）/u);
    expect(rules).not.toMatch(/摘要（summary）1～2 句；重點/u);
  });

  // 2026-12-12 新舊並排比較：4 支 YouTube 都只讀到說明與章節，照片長當長內容寫會把章節標題灌成細節。
  it("長內容看實際讀到的逐字稿或正文；章節標題不當事實；熱門留言只當參考", () => {
    const rules = cardRulesText();
    expect(rules).toMatch(/看實際讀到的逐字稿、影片重點或正文/u);
    expect(rules).toMatch(/影片內容由 Gemini 看影片整理/u);
    expect(rules).toMatch(/只讀到影片說明與章節時，照短內容寫/u);
    expect(rules).toMatch(/章節標題只說明影片談了什麼/u);
    expect(rules).toMatch(/熱門留言是觀眾意見/u);
  });

  // 2026-12-13 驗收：只讀到標題的 Shorts，標題與細節都用了留言的猜測。
  it("只讀到標題時細節給空陣列；留言不進標題，猜測不寫進卡片，作者內容沒讀到時不用留言補", () => {
    const rules = cardRulesText();
    expect(rules).toMatch(/只讀到標題（或標題加頻道資訊）時細節給空陣列/u);
    expect(rules).toMatch(/不寫進標題、摘要與重點/u);
    expect(rules).toMatch(/留言裡的猜測、推測與玩笑不寫進卡片/u);
    expect(rules).toMatch(/作者的內容沒讀到時，不用留言補內容/u);
  });
});

describe("縮短標題的指示", () => {
  it("寫出目前字數與至少要刪掉的字數（只說上限時模型會照抄原標題）", async () => {
    const { shortenPrompt } = await import("../src/llm.ts");
    const title = "Cloudflare workers-oauth-provider：為 Workers 與 MCP 加 OAuth 2.1";
    const text = shortenPrompt(title, TITLE_MAX);
    expect(text).toContain(`縮短到 ${TITLE_MAX} 個字元以內`);
    expect(text).toContain("目前是 61 個字元，至少要刪掉 11 個");
    expect(shortenPrompt("短", 10)).toContain("至少要刪掉 1 個");
  });
});
