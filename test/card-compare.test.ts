// 直接寫入和 Notion 的比對規則（ADR 0011 第 2 步之 3，#308）。
import { describe, expect, it } from "vitest";
import { cardDifferences } from "../src/core/card-compare.ts";
import type { CardCopy } from "../src/core/card-copy.ts";

const direct = (): CardCopy => ({
  edited: "", created: "2026-12-22T09:43:00.000Z",
  props: {
    Name: { type: "title", value: [{ text: "測試卡片" }] },
    標籤: { type: "multi_select", value: ["MCP", "UI"] },
    建立日期: { type: "date", value: { start: "2026-12-22T17:43:37+08:00", end: null, time_zone: null } },
  },
  blocks: [
    { id: "a", type: "paragraph", text: [{ text: "看 " }, { text: "網站", href: "https://example.com" }, { text: " 的" }, { text: "說明" }] },
    { id: "b", type: "toggle", text: [{ text: "逐字稿" }], children: [{ id: "", type: "paragraph", text: [{ text: "內容", style: { bold: true, code: true } }] }] },
  ],
});
/** 同一張卡片從 Notion 讀回來的樣子。 */
const copy = (): CardCopy => ({
  edited: "2026-12-22T09:43:00.000Z", created: "2026-12-22T09:43:00.000Z",
  props: {
    標籤: { type: "multi_select", value: ["UI", "MCP"] },
    Name: { type: "title", value: [{ text: "測試卡片" }] },
    建立日期: { type: "date", value: { start: "2026-12-22T17:43:00.000+08:00", end: null, time_zone: null } },
    Obsidian路徑: { type: "rich_text", value: [] },
    可能同主題: { type: "relation", value: [] },
    最後編輯: { type: "last_edited_time", value: "2026-12-22T09:43:00.000Z" },
  },
  blocks: [
    { id: "a", type: "paragraph", text: [{ text: "看 " }, { text: "網站", href: "https://example.com/" }, { text: " 的說明" }] },
    { id: "b", type: "toggle", text: [{ text: "逐字稿" }], children: [{ id: "c", type: "paragraph", text: [{ text: "內容", style: { code: true, bold: true } }] }] },
  ],
});

describe("直接寫入和 Notion 的比對", () => {
  it("Notion 自己改寫的值、沒填的欄位與還不知道的 ID 不算不同", () => {
    expect(cardDifferences(direct(), copy())).toEqual([]);
  });

  it("時差寫法不同、同一分鐘的同一個時刻不算不同；差一分鐘就算", () => {
    const c = copy();
    c.props.建立日期.value = { start: "2026-12-22T09:43:00.000Z", end: null, time_zone: null };
    expect(cardDifferences(direct(), c)).toEqual([]);
    c.props.建立日期.value = { start: "2026-12-22T09:44:00.000Z", end: null, time_zone: null };
    expect(cardDifferences(direct(), c)).toEqual(["建立日期"]);
  });

  it("Notion 整欄刪掉的不算；沒寫過卻有值的算", () => {
    const c = copy();
    delete c.props.標籤;
    c.props.Obsidian路徑.value = [{ text: "x" }];
    expect(cardDifferences(direct(), c)).toEqual(["Obsidian路徑"]);
  });

  const edits: Array<[string, (c: CardCopy) => void, string[]]> = [
    ["標題", (c) => { c.props.Name.value = [{ text: "別的" }]; }, ["標題"]],
    ["標籤", (c) => { c.props.標籤.value = ["UI"]; }, ["標籤"]],
    ["文字", (c) => { c.blocks[0].text![0].text = "讀 "; }, ["內文"]],
    ["連結", (c) => { c.blocks[0].text![1].href = "https://example.com/other"; }, ["內文"]],
    ["樣式", (c) => { delete c.blocks[1].children![0].text![0].style; }, ["內文"]],
    ["下層少一段", (c) => { c.blocks[1].children = []; }, ["內文"]],
    ["多一段", (c) => { c.blocks.push({ id: "z", type: "divider" }); }, ["內文"]],
    ["順序", (c) => { c.blocks.reverse(); }, ["內文"]],
    ["第一層的 ID", (c) => { c.blocks[0].id = "x"; }, ["內文"]],
  ];
  it.each(edits)("%s不同時找得出來", (_name, edit, parts) => {
    const c = copy();
    edit(c);
    expect(cardDifferences(direct(), c)).toEqual(parts);
  });
});
