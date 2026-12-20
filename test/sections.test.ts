// 主題卡併入的小節（#267）：從匯出的內文找出小節與它的原文網址。內文由真正寫 Notion 區塊的函式產生，不手寫格式。
import { describe, expect, it } from "vitest";
import { cardBlocks, topicSectionBlocks, topicSourceBlocks } from "../src/core/card-blocks.ts";
import type { Card, CardSource } from "../src/core/cards.ts";
import { blocksToMarkdown, type MarkdownBlock } from "../src/core/notion-markdown.ts";
import { cardSections, sectionText } from "../src/core/sections.ts";
import { sectionHeading } from "../src/core/topic.ts";

const card = (title: string, sharedAt: string, url: string, over: Partial<Card> = {}, source: Partial<CardSource> = {}): Card => ({
  title, category: "AI開發／驗證與品質", adoption: "試用", summary: `${title}的摘要。`, points: [`${title}的重點`], details: [`${title}的細節`],
  tags: ["程式碼審查"], sources: [{ key: url || title, url, author: "作者", note: "", sharedAt, ...source }],
  created: sharedAt, updated: sharedAt, linkStatus: "正常", ...over,
});

/** 寫給 Notion API 的區塊 → 讀回來的區塊（文字在 plain_text、連結在 href、子區塊在 children）。 */
type Rich = { text: { content: string; link?: { url: string } | null }; annotations?: object };
function readBack(blocks: unknown[]): MarkdownBlock[] {
  return (blocks as Array<Record<string, any>>).map((b, i) => {
    const { children = [], rich_text = [], ...rest } = b[b.type] ?? {};
    return { id: `b${i}`, type: b.type, children: readBack(children), [b.type]: { ...rest,
      rich_text: (rich_text as Rich[]).map((r) => ({ plain_text: r.text.content, href: r.text.link?.url ?? null, annotations: r.annotations ?? {} })) } };
  });
}

/** 第一張卡片加上之後併入的幾個來源：來源接在清單最後，小節放在摘要下面（新的在上），和 topicMerge 相同。 */
function merged(first: Card, later: Card[]): string {
  const blocks = cardBlocks(first) as Array<{ type: string }>;
  const summary = blocks.findIndex((b) => b.type === "paragraph");
  return blocksToMarkdown(readBack([...blocks.slice(0, summary), ...later.flatMap(topicSourceBlocks), blocks[summary],
    ...[...later].reverse().flatMap((c) => topicSectionBlocks(sectionHeading(c), c)), ...blocks.slice(summary + 1)]));
}

const first = card("原本的卡片", "2026-12-10T09:00:00+08:00", "https://example.com/first");

describe("卡片的小節", () => {
  it("沒有併入過的卡片沒有小節", () => {
    expect(cardSections(merged(first, []))).toEqual([]);
  });

  it("標題、日期、內文（摘要、重點、細節）與原文網址；原本那個來源沒有小節，不會對錯", () => {
    const body = merged(first, [card("進階用法", "2026-12-10T12:00:00+08:00", "https://example.com/a_b(c)")]);
    expect(cardSections(body)).toEqual([{ title: "進階用法", date: "2026-12-10", url: "https://example.com/a_b%28c%29",
      text: "進階用法的摘要。\n進階用法的重點\n進階用法的細節" }]);
    expect(sectionText(cardSections(body)[0])).toBe("進階用法\n進階用法的摘要。\n進階用法的重點\n進階用法的細節");
  });

  it("同一天併入好幾個：照分享時間對上；來源有標題（連結文字是標題）也一樣", () => {
    const body = merged(first, [
      card("早上的", "2026-12-11T08:00:00+08:00", "https://example.com/morning", {}, { title: "原文標題" }),
      card("晚上的", "2026-12-11T20:00:00+08:00", "https://example.com/night"),
      card("隔天的", "2026-12-12T08:00:00+08:00", "https://example.com/next")]);
    expect(cardSections(body).map((s) => [s.title, s.url])).toEqual([
      ["隔天的", "https://example.com/next"], ["晚上的", "https://example.com/night"], ["早上的", "https://example.com/morning"]]);
  });

  it("媒體分享沒有網址：那個小節的網址是 null，其他小節照樣對上", () => {
    const body = merged(first, [card("截圖", "2026-12-11T08:00:00+08:00", ""), card("文章", "2026-12-11T09:00:00+08:00", "https://example.com/post")]);
    expect(cardSections(body).map((s) => [s.title, s.url])).toEqual([["文章", "https://example.com/post"], ["截圖", null]]);
  });

  it("對不準就不附網址：同一天的來源和小節數量不同，或分享時間分不出先後", () => {
    const extra = topicSourceBlocks(card("多的", "2026-12-11T10:00:00+08:00", "https://example.com/extra"));
    const later = [card("甲", "2026-12-11T08:00:00+08:00", "https://example.com/1"), card("乙", "2026-12-12T08:00:00+08:00", "https://example.com/2")];
    const lines = merged(first, later).split("\n");
    const at = lines.findIndex((l) => l.includes("example.com/2"));
    lines.splice(at, 0, ...blocksToMarkdown(readBack(extra)).split("\n"));
    expect(cardSections(lines.join("\n")).map((s) => [s.title, s.url])).toEqual([["乙", "https://example.com/2"], ["甲", null]]);
    const sameDay = merged(first, [card("丙", "2026-12-13", "https://example.com/3"), card("丁", "2026-12-13", "https://example.com/4")]);
    expect(cardSections(sameDay).map((s) => s.url)).toEqual([null, null]);
    // 後分享的先併入（同時處理、重試）：小節照併入的順序，用時間對會互換。
    const swapped = merged(first, [card("晚上的", "2026-12-14T20:00:00+08:00", "https://example.com/n"), card("早上的", "2026-12-14T08:00:00+08:00", "https://example.com/m")]);
    expect(cardSections(swapped).map((s) => s.url)).toEqual([null, null]);
  });
});
