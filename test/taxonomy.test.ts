import { describe, expect, it } from "vitest";
import { CARD_TAG_GROUPS, CARD_TAG_GUIDE, CARD_TAGS, OTHER_TAG } from "../src/core/card-rules.ts";
import { CATEGORIES, UNKNOWN_CATEGORY } from "../src/core/classify.ts";
import {
  DEFAULT_TAXONOMY, MAX_NOTION_OPTIONS, type Taxonomy, cardCategoryNames, cardTagNames, checkTaxonomy, classifyCategories, parseTaxonomy,
} from "../src/core/taxonomy.ts";

const copy = (t: Taxonomy): Taxonomy => JSON.parse(JSON.stringify(t));

describe("分類樹的預設值（#133 第 2 步）", () => {
  it("和程式裡的清單完全一樣：分類（不含待補資料）、標籤分組與選用說明", () => {
    expect(DEFAULT_TAXONOMY.categories.map((c) => [c.name, c.hint]))
      .toEqual(CATEGORIES.filter(([name]) => name !== UNKNOWN_CATEGORY));
    expect(DEFAULT_TAXONOMY.tagGroups.map((g) => [g.name, g.tags.map((t) => t.name)])).toEqual(CARD_TAG_GROUPS.map(([n, tags]) => [n, [...tags]]));
    for (const group of DEFAULT_TAXONOMY.tagGroups) {
      for (const tag of group.tags) expect(tag.guide).toBe(CARD_TAG_GUIDE[tag.name]);
    }
    expect(checkTaxonomy(DEFAULT_TAXONOMY)).toEqual([]);
  });

  it("分類模型的清單最後一定是「待補資料」；卡片的分類與標籤不含它", () => {
    expect(classifyCategories(DEFAULT_TAXONOMY)).toEqual(CATEGORIES);
    expect(cardCategoryNames(DEFAULT_TAXONOMY).has(UNKNOWN_CATEGORY)).toBe(false);
    expect([...cardTagNames(DEFAULT_TAXONOMY)]).toEqual([...CARD_TAGS]);
  });
});

describe("checkTaxonomy：存進去之前的檢查", () => {
  it("名稱不能空白、不能有逗號、不能重複（不分大小寫，和 Notion 一樣）", () => {
    const t = copy(DEFAULT_TAXONOMY);
    t.categories.push({ name: "a,b", hint: "" }, { name: " ", hint: "" }, { name: "vtuber", hint: "" });
    t.tagGroups[0].tags.push({ name: "claude", guide: "" });
    const errors = checkTaxonomy(t);
    expect(errors).toContain("分類「a,b」的名稱不能有逗號");
    expect(errors).toContain("分類名稱不能空白");
    expect(errors).toContain("分類「vtuber」重複");
    expect(errors).toContain("標籤「claude」重複");
  });

  it("「待補資料」是固定的，不能當一般分類；「其他」標籤一定要在", () => {
    const t = copy(DEFAULT_TAXONOMY);
    t.categories.push({ name: UNKNOWN_CATEGORY, hint: "" });
    t.tagGroups = t.tagGroups.map((g) => ({ ...g, tags: g.tags.filter((tag) => tag.name !== OTHER_TAG) }));
    const errors = checkTaxonomy(t);
    expect(errors).toContain(`「${UNKNOWN_CATEGORY}」是固定的分類，不能加進清單`);
    expect(errors).toContain(`標籤清單一定要有「${OTHER_TAG}」`);
  });

  it("選項數不能超過 Notion 的上限（每個欄位 100 個；收件匣的分類多一個待補資料）", () => {
    const t = copy(DEFAULT_TAXONOMY);
    while (t.categories.length < MAX_NOTION_OPTIONS) t.categories.push({ name: `分類${t.categories.length}`, hint: "" });
    expect(checkTaxonomy(t)).toContain(`分類加上「${UNKNOWN_CATEGORY}」共 ${MAX_NOTION_OPTIONS + 1} 個，超過 Notion 的上限 ${MAX_NOTION_OPTIONS} 個`);
    const tags = copy(DEFAULT_TAXONOMY);
    while (cardTagNames(tags).size <= MAX_NOTION_OPTIONS) tags.tagGroups[0].tags.push({ name: `標籤${cardTagNames(tags).size}`, guide: "" });
    expect(checkTaxonomy(tags).some((e) => e.startsWith("標籤共 101 個"))).toBe(true);
  });

  it("至少要有一個分類；空的標籤分組不算錯", () => {
    expect(checkTaxonomy({ categories: [], tagGroups: copy(DEFAULT_TAXONOMY).tagGroups })).toContain("至少要有一個分類");
    const t = copy(DEFAULT_TAXONOMY);
    t.tagGroups.push({ name: "空的", tags: [] });
    expect(checkTaxonomy(t)).toEqual([]);
  });
});

describe("parseTaxonomy：讀存起來的 JSON", () => {
  it("讀得懂就回傳分類樹（多餘的欄位丟掉）", () => {
    const parsed = parseTaxonomy(JSON.stringify({ ...DEFAULT_TAXONOMY, extra: 1 }));
    expect(parsed).toEqual(DEFAULT_TAXONOMY);
  });

  it("格式不對或沒通過檢查時回 null，不猜", () => {
    expect(parseTaxonomy("不是 JSON")).toBeNull();
    expect(parseTaxonomy(JSON.stringify({ categories: "x", tagGroups: [] }))).toBeNull();
    expect(parseTaxonomy(JSON.stringify({ categories: [{ name: 1 }], tagGroups: [] }))).toBeNull();
    expect(parseTaxonomy(JSON.stringify({ categories: [{ name: "A", hint: "" }], tagGroups: [] }))).toBeNull(); // 沒有「其他」
  });
});
