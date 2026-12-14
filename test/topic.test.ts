// 主題卡自動併入（ADR 0009，2026-12-13 使用者同意 Q68～Q73）的純函式。
import { describe, expect, it } from "vitest";
import { buildTopicPrompt, isInserted, parseTopic, sectionHeading, topicLayout } from "../src/core/topic.ts";
import { topicSectionBlocks, topicSourceBlocks } from "../src/core/card-blocks.ts";
import { parseDraft, sameTopicId } from "../src/core/organize.ts";
import type { Card } from "../src/core/cards.ts";

const rich = (text: string) => ({ rich_text: [{ plain_text: text }] });
const source: Card = {
  title: "pstack 的 interrogate", category: "AI開發／驗證與品質", adoption: "試用", summary: "用不同模型實際執行來弄壞改動。",
  points: ["只留有執行證據的問題"], details: ["v2 加了 Codex"], tags: ["程式碼審查"],
  sources: [{ key: "k2", url: "https://x.com/poteto/status/2", author: "poteto", note: "", sharedAt: "2026-12-13T10:24:43+08:00" }],
  created: "2026-12-13T10:30:00+08:00", updated: "2026-12-13T10:30:00+08:00", linkStatus: "正常",
};

describe("認出新版面的卡片（Q68）", () => {
  it("來源標題、來源清單、摘要段落：回傳最後一個來源、來源數與摘要", () => {
    expect(topicLayout([
      { id: "h", type: "heading_2", heading_2: rich("來源") },
      { id: "s1", type: "bulleted_list_item" },
      { id: "s2", type: "bulleted_list_item" },
      { id: "p", type: "paragraph", paragraph: rich("主題摘要。") },
      { id: "h2", type: "heading_2", heading_2: rich("重點") },
    ])).toEqual({ lastSource: "s2", sources: 2, summaryId: "p", summary: "主題摘要。" });
  });

  it("舊版面（摘要在最上面）、沒有來源、來源後面不是段落：回 null", () => {
    expect(topicLayout([{ id: "p", type: "paragraph", paragraph: rich("摘要") }, { id: "h", type: "heading_2", heading_2: rich("重點") }]))
      .toBeNull();
    expect(topicLayout([{ id: "h", type: "heading_2", heading_2: rich("來源") }, { id: "p", type: "paragraph", paragraph: rich("x") }]))
      .toBeNull();
    expect(topicLayout([{ id: "h", type: "heading_2", heading_2: rich("來源") }, { id: "s1", type: "bulleted_list_item" },
      { id: "h2", type: "heading_2", heading_2: rich("重點") }])).toBeNull();
    expect(topicLayout([])).toBeNull();
  });
});

describe("重寫主題摘要", () => {
  it("第一次併入要主題名稱；之後照抄標題；提示附舊摘要與新來源的重點；細節留在小節，不給模型", () => {
    const first = buildTopicPrompt({ title: "蒸餾 @poteto 經驗", summary: "舊摘要。", source, first: true });
    expect(first.system).toContain("主題名稱");
    expect(first.system).toContain("最多 10 句");
    expect(first.page).toContain("目前的主題摘要：舊摘要。");
    expect(first.page).toContain("- 只留有執行證據的問題");
    expect(first.page).not.toContain("- v2 加了 Codex");
    expect(first.system).toContain("不寫進摘要");
    expect(buildTopicPrompt({ title: "t", summary: "s", source, first: false }).system).toContain("照抄目前的標題");
  });

  it("解析回答：格式不對或摘要空白時回 null", () => {
    expect(parseTopic('{"title":" poteto 與 pstack ","summary":" 摘要。 "}')).toEqual({ title: "poteto 與 pstack", summary: "摘要。" });
    expect(parseTopic('{"title":"x","summary":"  "}')).toBeNull();
    expect(parseTopic("not json")).toBeNull();
    expect(parseTopic({ title: 1, summary: "s" })).toBeNull();
  });
});

describe("併入的區塊（Q70）", () => {
  it("小節標題是分享日期｜來源標題，接著摘要、重點，細節是子項目", () => {
    expect(sectionHeading(source)).toBe("2026-12-13｜pstack 的 interrogate");
    const blocks = topicSectionBlocks(sectionHeading(source), source) as Array<Record<string, any>>;
    expect(blocks.map((b) => b.type)).toEqual(["heading_3", "paragraph", "bulleted_list_item", "bulleted_list_item"]);
    expect(blocks[3].bulleted_list_item.children).toHaveLength(1);
  });

  it("來源清單的項目和建立卡片時同一種寫法（帶連結，再分享時找得到）", () => {
    const [item] = topicSourceBlocks(source) as Array<Record<string, any>>;
    expect(item.type).toBe("bulleted_list_item");
    expect(item.bulleted_list_item.rich_text.some((r: { text: { link?: { url: string } } }) =>
      r.text.link?.url === "https://x.com/poteto/status/2")).toBe(true);
  });
});

describe("模型回答的同主題卡片（Q69）", () => {
  it("編號換成卡片 ID；空字串或不在清單裡回 null；舊的輸出沒有 same_topic 時當成沒把握", () => {
    const refs = { C1: "card-a", R1: "card-b" };
    expect(sameTopicId("c1", refs)).toBe("card-a");
    expect(sameTopicId("", refs)).toBeNull();
    expect(sameTopicId("C9", refs)).toBeNull();
    const old = parseDraft({ title: "t", tags: ["Claude"], summary: "s", points: ["p"], author: "", reposter: "" });
    expect(old.ok && old.draft.sameTopic).toBe("");
  });
});

describe("插入結果不明時查證", () => {
  const block = (type: string, text: string) => ({ object: "block" as const, type, [type]: { rich_text: [{ type: "text", text: { content: text } }] } });
  it("類型依序相同、第一個區塊文字相同才算已經插入", () => {
    const blocks = [block("heading_3", "2026-12-13｜進階"), block("paragraph", "摘要")];
    expect(isInserted([{ id: "a", type: "heading_3", text: "2026-12-13｜進階" }, { id: "b", type: "paragraph", text: "摘要" }], blocks)).toBe(true);
    expect(isInserted([{ id: "a", type: "heading_3", text: "2026-12-12｜別的" }, { id: "b", type: "paragraph", text: "" }], blocks)).toBe(false);
    expect(isInserted([{ id: "a", type: "heading_2", text: "重點" }], blocks)).toBe(false);
  });
});
