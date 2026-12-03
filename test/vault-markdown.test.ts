// 匯出到 R2（ADR 0004）：Notion 卡片頁 → Obsidian Markdown 的純函式。
import { describe, expect, it } from "vitest";
import { blocksToMarkdown, imagePlaceholder, richToMarkdown } from "../src/core/notion-markdown.ts";
import { cardMarkdown, cardFromProperties, fillImages } from "../src/core/vault-card.ts";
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
    });
  });
  it("缺分類時回 null（不匯出不完整的卡片）", () => {
    expect(cardFromProperties("p", { ...props, 分類: { select: null } })).toBeNull();
  });
});

describe("cardMarkdown 與 fillImages", () => {
  it("frontmatter 可讀回；內文有維護提示、Notion 內文與分類連結", () => {
    const card = cardFromProperties("page-1", props)!;
    const md = cardMarkdown(card, "摘要。\n\n## 重點\n\n- 一點");
    expect(parseFrontmatter(md)).toMatchObject({ 分類: "[[生活與其他]]", 標籤: ["NFL"], 來源Key: ["k1", "k2"],
      notion: "page-1", 連結狀態: "正常" });
    expect(md).toContain(`${MAINTAINED_NOTE}\n\n摘要。\n\n## 重點\n\n- 一點\n\n分類：[[生活與其他]]`);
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
