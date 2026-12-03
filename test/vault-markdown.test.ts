// 匯出到 R2（ADR 0004）：Notion 卡片頁 → Obsidian Markdown 的純函式。
import { describe, expect, it } from "vitest";
import { blocksToMarkdown, imagePlaceholder, richToMarkdown } from "../src/core/notion-markdown.ts";
import { cardMarkdown, cardFromProperties, fillImages, obsidianTags } from "../src/core/vault-card.ts";
import { MAINTAINED_NOTE } from "../src/core/cards.ts";
import type { MarkdownBlock, RichTextPart } from "../src/core/notion-markdown.ts";
import { parseFrontmatter } from "./frontmatter.ts";

const t = (text: string, extra: Partial<RichTextPart> = {}): RichTextPart => ({ plain_text: text, href: null, annotations: {}, ...extra });
const block = (type: string, payload: unknown, children: MarkdownBlock[] = []): MarkdownBlock => ({ id: `${type}-${Math.random()}`, type, [type]: payload, children });

describe("richToMarkdown", () => {
  it("保留連結、粗體、斜體與程式碼，跳脫 Markdown 特殊字元", () => {
    expect(richToMarkdown([t("看 "), t("這篇", { href: "https://example.com/a(b)" }), t(" 與 "),
      t("重點", { annotations: { bold: true } }), t("、"), t("x*y", { annotations: { code: true } })]))
      .toBe("看 [這篇](https://example.com/a%28b%29) 與 **重點**、`x*y`");
    expect(richToMarkdown([t("a*b_c [d]")])).toBe("a\\*b\\_c \\[d\\]");
  });
  it("連結文字就是網址時照原樣寫，不重複", () => {
    expect(richToMarkdown([t("https://x.com/a", { href: "https://x.com/a" })])).toBe("<https://x.com/a>");
  });
});

describe("blocksToMarkdown", () => {
  it("段落、標題、巢狀清單、引用、分隔線；收合區塊（逐字稿）不放進 Obsidian", () => {
    const md = blocksToMarkdown([
      block("paragraph", { rich_text: [t("摘要一句。")] }),
      block("heading_2", { rich_text: [t("重點")] }),
      block("bulleted_list_item", { rich_text: [t("第一點")] }, [
        block("bulleted_list_item", { rich_text: [t("補充：備註（2026-11-30 分享）")] }),
      ]),
      block("numbered_list_item", { rich_text: [t("步驟")] }),
      block("quote", { rich_text: [t("引用")] }),
      block("divider", {}),
      block("toggle", { rich_text: [t("影片逐字稿")] }, [block("paragraph", { rich_text: [t("逐字稿內容")] })]),
    ]);
    expect(md).toBe("摘要一句。\n\n## 重點\n\n- 第一點\n  - 補充：備註（2026-11-30 分享）\n1. 步驟\n\n> 引用\n\n---");
    expect(md).not.toContain("逐字稿");
  });
  it("圖片換成佔位字串，之後再填入嵌入或降級說明", () => {
    const md = blocksToMarkdown([block("image", { type: "file", file: { url: "https://s3/x.png" } })]);
    expect(md).toMatch(/^<!--gleaner-image:image-/u);
    expect(imagePlaceholder("abc")).toBe("<!--gleaner-image:abc-->");
  });
});

const props = {
  Name: { type: "title", title: [t("Von Miller 宣布加盟")] },
  分類: { type: "select", select: { name: "生活與其他" } },
  建議: { type: "select", select: { name: "不適用" } },
  標籤: { type: "multi_select", multi_select: [{ name: "NFL" }] },
  來源網址: { type: "rich_text", rich_text: [t("https://www.instagram.com/reel/CbLrODBlxCE/")] },
  來源Key: { type: "rich_text", rich_text: [t("k1\nk2")] },
  建立日期: { type: "date", date: { start: "2026-11-30" } },
  更新日期: { type: "date", date: { start: "2026-12-01" } },
  連結狀態: { type: "select", select: { name: "正常" } },
  Obsidian路徑: { type: "rich_text", rich_text: [t("Gleaner/卡片/Von Miller 宣布加盟")] },
};

describe("cardFromProperties", () => {
  it("從 Notion 卡片欄位取出 frontmatter 需要的值", () => {
    expect(cardFromProperties("page-1", props)).toEqual({
      notionId: "page-1", title: "Von Miller 宣布加盟", category: "生活與其他", adoption: "不適用", tags: ["NFL"],
      urls: ["https://www.instagram.com/reel/CbLrODBlxCE/"], keys: ["k1", "k2"], created: "2026-11-30",
      updated: "2026-12-01", linkStatus: "正常", confidence: null, obsidianPath: "Gleaner/卡片/Von Miller 宣布加盟.md",
      related: [],
    });
  });
  it("讀出「可能同主題」關聯的卡片頁 ID", () => {
    expect(cardFromProperties("p", { ...props, 可能同主題: { relation: [{ id: "a-1" }, { id: "b-2" }] } })?.related)
      .toEqual(["a-1", "b-2"]);
  });
  it("缺分類時回 null（不匯出不完整的卡片）", () => {
    expect(cardFromProperties("p", { ...props, 分類: { select: null } })).toBeNull();
  });
});

describe("cardMarkdown 與 fillImages", () => {
  it("frontmatter 可讀回：分類是純文字，分類與標籤都寫進 tags；內文有維護提示與 Notion 內文，不連分類筆記", () => {
    const card = cardFromProperties("page-1", props)!;
    const md = cardMarkdown(card, "摘要。\n\n## 重點\n\n- 一點");
    const fm = parseFrontmatter(md)!;
    expect(fm).toMatchObject({ 分類: "生活與其他", tags: ["分類/生活與其他", "NFL"], 來源Key: ["k1", "k2"],
      notion: "page-1", 連結狀態: "正常" });
    expect(fm).not.toHaveProperty("標籤");
    expect(md).toContain(`${MAINTAINED_NOTE}\n\n摘要。\n\n## 重點\n\n- 一點\n`);
    expect(md).not.toContain("[[生活與其他]]");
    expect(md).not.toContain("同主題");
  });
  it("可能同主題的卡片寫成內文最後的連結", () => {
    const md = cardMarkdown(cardFromProperties("page-1", props)!, "摘要。", ["Gleaner/卡片/甲", "Gleaner/卡片/乙 2026-12-01"]);
    expect(md.trimEnd().endsWith("可能同主題：\n\n- [[Gleaner/卡片/甲]]\n- [[Gleaner/卡片/乙 2026-12-01]]")).toBe(true);
  });
  it("tags：分類用「分類/」開頭的巢狀標籤，子分類的全形斜線變成下一層；空白換成底線、去掉 Obsidian 標籤不能用的字元", () => {
    expect(obsidianTags("AI開發／規則與Prompt", ["Agent 規則檔", "Computer Use", "C#", "Prompt"]))
      .toEqual(["分類/AI開發/規則與Prompt", "Agent_規則檔", "Computer_Use", "C", "Prompt"]);
    expect(obsidianTags("生活與其他", ["其他", "其他", "!!"])).toEqual(["分類/生活與其他", "其他"]);
  });
  it("圖片完成時嵌入，降級時寫只在 Notion，還在處理時暫時不顯示", () => {
    const body = `a\n\n${imagePlaceholder("b1")}\n\n${imagePlaceholder("b2")}\n\n${imagePlaceholder("b3")}`;
    const out = fillImages(body, {
      b1: { state: "done", file: "Gleaner/附件/x-1.png" },
      b2: { state: "degraded" },
      b3: { state: "pending" },
    });
    expect(out).toContain("![[Gleaner/附件/x-1.png]]");
    expect(out).toContain("（這張圖只在 Notion 卡片頁）");
    expect(out).toContain("（圖片同步中）");
    expect(out).not.toContain("gleaner-image");
  });
});
