import { describe, expect, it } from "vitest";
import { Notion } from "../src/notion.ts";
import { CARD_TAG_GROUPS, CARD_TAG_GUIDE, CARD_TAGS, OTHER_TAG } from "../src/core/card-rules.ts";
import { CATEGORIES, UNKNOWN_CATEGORY } from "../src/core/classify.ts";
import {
  DEFAULT_TAXONOMY, MAX_HINT, MAX_NOTION_OPTIONS, type Taxonomy, applyTaxonomyEdit, applyTaxonomyUndo, parseTaxonomyEdit, relabelValues, cardCategoryNames, taxonomyFromOptions, cardTagNames, checkTaxonomy, classifyCategories, parseTaxonomy,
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

describe("applyTaxonomyEdit：新增與修改說明（#133 第 2b 步）", () => {
  it("新增分類：預設加在最後，可以指定插在哪個分類前面；回報要在 Notion 加的選項", () => {
    const end = applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addCategory", name: " 新分類 ", hint: " 說明 " });
    expect(end).toMatchObject({ ok: true, addedCategory: "新分類" });
    if (!end.ok) throw new Error();
    expect(end.taxonomy.categories.at(-1)).toEqual({ name: "新分類", hint: "說明" });
    const before = applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addCategory", name: "新分類", hint: "", before: "生活與其他" });
    if (!before.ok) throw new Error();
    expect(before.taxonomy.categories.slice(-2).map((c) => c.name)).toEqual(["新分類", "生活與其他"]);
    expect(DEFAULT_TAXONOMY.categories.at(-1)!.name).toBe("生活與其他"); // 不改傳入的分類樹
  });

  it("新增標籤：加進既有分組；沒有這個分組時新增一組，放在「其他」的分組前面", () => {
    const inGroup = applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addTag", name: "Cursor", guide: "談 Cursor", group: "工具與平台" });
    if (!inGroup.ok) throw new Error();
    expect(inGroup.addedTag).toBe("Cursor");
    expect(inGroup.taxonomy.tagGroups[0].tags.at(-1)).toEqual({ name: "Cursor", guide: "談 Cursor" });
    const newGroup = applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addTag", name: "寵物", guide: "", group: "動物" });
    if (!newGroup.ok) throw new Error();
    expect(newGroup.taxonomy.tagGroups.slice(-2).map((g) => g.name)).toEqual(["動物", "無法分類"]);
  });

  it("名稱重複（不分大小寫）、逗號、空白分組或說明太長時不改，回傳錯誤", () => {
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addCategory", name: "vtuber", hint: "" }))
      .toEqual({ ok: false, errors: ["已經有分類「vtuber」"] });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addTag", name: "claude", guide: "", group: "工具與平台" }))
      .toEqual({ ok: false, errors: ["已經有標籤「claude」"] });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addTag", name: "A,B", guide: "", group: "工具與平台" }))
      .toEqual({ ok: false, errors: ["標籤「A,B」的名稱不能有逗號"] });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addTag", name: "新", guide: "", group: " " }))
      .toEqual({ ok: false, errors: ["標籤分組不能空白"] });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addCategory", name: "新", hint: "字".repeat(MAX_HINT + 1) }))
      .toEqual({ ok: false, errors: [`說明最多 ${MAX_HINT} 個字，現在是 ${MAX_HINT + 1} 個字`] });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "addCategory", name: UNKNOWN_CATEGORY, hint: "" }).ok).toBe(false);
  });

  it("修改說明：分類的適用內容與標籤的選用說明；沒有這個名稱時回傳錯誤；不需要改 Notion", () => {
    const cat = applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "editCategory", name: "VTuber", hint: "新的說明" });
    expect(cat).toMatchObject({ ok: true });
    if (!cat.ok) throw new Error();
    expect(cat.addedCategory).toBeUndefined();
    expect(cat.taxonomy.categories.find((c) => c.name === "VTuber")!.hint).toBe("新的說明");
    const tag = applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "editTag", name: "Claude", guide: "" });
    if (!tag.ok) throw new Error();
    expect(tag.taxonomy.tagGroups[0].tags[0]).toEqual({ name: "Claude", guide: "" });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "editTag", name: "不存在", guide: "" }))
      .toEqual({ ok: false, errors: ["沒有標籤「不存在」"] });
  });
});

describe("applyTaxonomyEdit：改名、合併、刪除（#133 第 2c 步）", () => {
  const ok = (r: ReturnType<typeof applyTaxonomyEdit>) => {
    if (!r.ok) throw new Error(r.errors.join("；"));
    return r;
  };

  it("改名：位置與說明不變；要在 Notion 加新名稱的選項；每頁把舊名稱換成新名稱；復原是改回原本的名稱", () => {
    const r = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "renameCategory", name: "VTuber", to: " 虛擬主播 " }));
    const i = DEFAULT_TAXONOMY.categories.findIndex((c) => c.name === "VTuber");
    expect(r.taxonomy.categories[i]).toEqual({ name: "虛擬主播", hint: DEFAULT_TAXONOMY.categories[i].hint });
    expect(r).toMatchObject({ addedCategory: "虛擬主播", relabel: { field: "category", from: "VTuber", to: "虛擬主播" },
      undo: { kind: "renameCategory", name: "虛擬主播", to: "VTuber" } });
    const tag = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "renameTag", name: "投資", to: "理財" }));
    expect(tag).toMatchObject({ addedTag: "理財", relabel: { field: "tag", from: "投資", to: "理財" } });
    const back = ok(applyTaxonomyUndo(r.taxonomy, r.undo!));
    expect(back.taxonomy).toEqual(DEFAULT_TAXONOMY);
    expect(back.addedCategory).toBe("VTuber");
  });

  it("改名的錯誤：沒有這個名稱、新名稱空白、和別的重複（要用合併）、只改大小寫、「其他」不能改", () => {
    const err = (edit: Parameters<typeof applyTaxonomyEdit>[1]) => {
      const r = applyTaxonomyEdit(DEFAULT_TAXONOMY, edit);
      return r.ok ? null : r.errors[0];
    };
    expect(err({ kind: "renameCategory", name: "不存在", to: "新" })).toBe("沒有分類「不存在」");
    expect(err({ kind: "renameCategory", name: "VTuber", to: " " })).toBe("新的分類名稱不能空白");
    expect(err({ kind: "renameCategory", name: "VTuber", to: "前端與設計" })).toBe("已經有分類「前端與設計」；要把兩個合在一起請用合併");
    expect(err({ kind: "renameCategory", name: "VTuber", to: "vtuber" })).toContain("只改大小寫");
    expect(err({ kind: "renameCategory", name: "VTuber", to: UNKNOWN_CATEGORY })).not.toBeNull();
    expect(err({ kind: "renameTag", name: OTHER_TAG, to: "雜項" })).toContain("固定的標籤");
    expect(err({ kind: "renameTag", name: "投資", to: "其他" })).toContain("已經有標籤「其他」");
  });

  it("合併分類（也是刪除分類）：拿掉分類，每頁改成目標；復原時放回原本的位置與說明", () => {
    const r = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeCategory", name: "VTuber", into: "娛樂與休閒" }));
    expect(r.taxonomy.categories.map((c) => c.name)).not.toContain("VTuber");
    expect(r.addedCategory).toBeUndefined();
    expect(r.relabel).toEqual({ field: "category", from: "VTuber", to: "娛樂與休閒" });
    expect(ok(applyTaxonomyUndo(r.taxonomy, r.undo!)).taxonomy).toEqual(DEFAULT_TAXONOMY);
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeCategory", name: "VTuber", into: "VTuber" }))
      .toEqual({ ok: false, errors: ["不能合併到自己"] });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeCategory", name: "VTuber", into: "不存在" }))
      .toEqual({ ok: false, errors: ["沒有分類「不存在」"] });
  });

  it("合併、刪除標籤：分組空了就拿掉，復原時重新建立分組；「其他」不能合併或刪除，但可以把別的併進「其他」", () => {
    const merged = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeTag", name: "瑪格麗特·諾爾絲", into: "娛樂" }));
    expect(merged.taxonomy.tagGroups.map((g) => g.name)).not.toContain("VTuber");
    expect(merged.relabel).toEqual({ field: "tag", from: "瑪格麗特·諾爾絲", to: "娛樂" });
    expect(ok(applyTaxonomyUndo(merged.taxonomy, merged.undo!)).taxonomy).toEqual(DEFAULT_TAXONOMY);
    const deleted = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "deleteTag", name: "Grok" }));
    expect(deleted.relabel).toEqual({ field: "tag", from: "Grok", to: null });
    expect(ok(applyTaxonomyUndo(deleted.taxonomy, deleted.undo!)).taxonomy).toEqual(DEFAULT_TAXONOMY);
    expect(ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeTag", name: "Grok", into: OTHER_TAG })).relabel)
      .toEqual({ field: "tag", from: "Grok", to: OTHER_TAG });
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "deleteTag", name: OTHER_TAG }).ok).toBe(false);
    expect(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeTag", name: OTHER_TAG, into: "Grok" }).ok).toBe(false);
  });

  it("復原：之後又有同名的分類或標籤時不能復原", () => {
    const r = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "mergeCategory", name: "VTuber", into: "娛樂與休閒" }));
    const again = ok(applyTaxonomyEdit(r.taxonomy, { kind: "addCategory", name: "vtuber", hint: "" }));
    expect(applyTaxonomyUndo(again.taxonomy, r.undo!)).toEqual({ ok: false, errors: ["已經有分類「VTuber」，不能復原"] });
    const renamed = ok(applyTaxonomyEdit(DEFAULT_TAXONOMY, { kind: "renameTag", name: "Grok", to: "xAI" }));
    const merged = ok(applyTaxonomyEdit(renamed.taxonomy, { kind: "mergeTag", name: "xAI", into: "AI 模型" }));
    expect(applyTaxonomyUndo(merged.taxonomy, renamed.undo!)).toEqual({ ok: false, errors: ["沒有標籤「xAI」"] });
  });
});

describe("relabelValues：每頁的分類與標籤怎麼改（#133 第 2c 步）", () => {
  it("分類：只改用到舊名稱的頁面；標籤不動", () => {
    expect(relabelValues({ category: "A", tags: ["x"] }, { field: "category", from: "A", to: "B" })).toEqual({ category: "B", tags: ["x"] });
    expect(relabelValues({ category: "C", tags: [] }, { field: "category", from: "A", to: "B" })).toEqual({ category: "C", tags: [] });
  });

  it("標籤：換名稱並去掉重複；刪除後一個都不剩補「其他」；併進「其他」但還有別的標籤時拿掉「其他」", () => {
    const tag = (tags: string[], to: string | null) => relabelValues({ category: "A", tags }, { field: "tag", from: "x", to }).tags;
    expect(tag(["x", "y"], "z")).toEqual(["z", "y"]);
    expect(tag(["x", "y"], "y")).toEqual(["y"]);
    expect(tag(["x"], null)).toEqual([OTHER_TAG]);
    expect(tag(["x", "y"], null)).toEqual(["y"]);
    expect(tag(["x", "y"], OTHER_TAG)).toEqual(["y"]);
    expect(tag(["x"], OTHER_TAG)).toEqual([OTHER_TAG]);
    expect(tag(["y"], "z")).toEqual(["y"]);
  });
});

describe("parseTaxonomyEdit：改名、合併、刪除的格式", () => {
  it("接受 to、into；格式不對回 null", () => {
    expect(parseTaxonomyEdit({ kind: "renameTag", name: "A", to: "B" })).toEqual({ kind: "renameTag", name: "A", to: "B" });
    expect(parseTaxonomyEdit({ kind: "mergeCategory", name: "A", into: "B" })).toEqual({ kind: "mergeCategory", name: "A", into: "B" });
    expect(parseTaxonomyEdit({ kind: "deleteTag", name: "A" })).toEqual({ kind: "deleteTag", name: "A" });
    expect(parseTaxonomyEdit({ kind: "renameTag", name: "A" })).toBeNull();
    expect(parseTaxonomyEdit({ kind: "mergeTag", name: "A", into: 1 })).toBeNull();
    expect(parseTaxonomyEdit({ kind: "deleteCategory", name: "A" })).toBeNull();
  });
});

describe("Notion.addOptions：新增選項時保留所有既有選項", () => {
  /** 假的 Notion：記住欄位的選項，PATCH 時照 Notion 的規則（沒列到的移除、沒有 ID 的新增）。 */
  function fakeNotion(type: "select" | "multi_select", names: string[], { dropOnPatch = false } = {}) {
    let options = names.map((name, i) => ({ id: `id-${i}`, name, color: "blue" }));
    const patches: unknown[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        const sent = body.properties.分類?.[type]?.options ?? body.properties.標籤?.[type]?.options;
        options = sent.map((o: { id?: string; name: string }, i: number) =>
          o.id ? options.find((x) => x.id === o.id)! : { id: `new-${i}`, name: o.name, color: "default" });
        if (dropOnPatch) options = options.slice(1);
      }
      const prop = { type, [type]: { options } };
      return new Response(JSON.stringify({ properties: { 分類: prop, 標籤: prop } }), { status: 200 });
    }) as typeof fetch;
    return { client: new Notion("t", "source-id", { fetcher, wait: async () => {} }), patches, options: () => options };
  }

  it("既有選項用 ID 列回去、只加缺的（不分大小寫）；讀回確認後回傳加上的名稱", async () => {
    const n = fakeNotion("select", ["A", "B"]);
    expect(await n.client.addOptions("分類", ["C", "a"])).toEqual(["C"]);
    expect(n.patches).toEqual([{ properties: { 分類: { select: { options: [{ id: "id-0", name: "A" }, { id: "id-1", name: "B" }, { name: "C" }] } } } }]);
    expect(n.options().map((o) => [o.name, o.color])).toEqual([["A", "blue"], ["B", "blue"], ["C", "default"]]);
  });

  it("都已經有了就不改 Notion", async () => {
    const n = fakeNotion("multi_select", ["Claude"]);
    expect(await n.client.addOptions("標籤", ["Claude"])).toEqual([]);
    expect(n.patches).toEqual([]);
  });

  it("讀回時少了選項（不該發生）就丟錯，讓呼叫端不存分類樹", async () => {
    const n = fakeNotion("select", ["A", "B"], { dropOnPatch: true });
    await expect(n.client.addOptions("分類", ["C"])).rejects.toThrow("notion_options_unverified");
  });
});

describe("Notion：改名、合併、刪除用到的操作（#133 第 2c 步）", () => {
  /** 假的 Notion：記下每個請求，回傳設定好的回應。 */
  function recorder(respond: (path: string, method: string, body: unknown) => unknown) {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace("https://api.notion.com/v1/", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, method, body });
      const out = respond(path, method, body);
      return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
    }) as typeof fetch;
    return { client: new Notion("t", "src", { fetcher, wait: async () => {} }), calls };
  }

  it("removeOption：其他選項用 ID 列回去、讀回確認；沒有這個選項時不改 Notion", async () => {
    let options = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
    const n = recorder((_p, method, body) => {
      if (method === "PATCH") options = (body as { properties: { 分類: { select: { options: typeof options } } } }).properties.分類.select.options;
      return { properties: { 分類: { type: "select", select: { options } } } };
    });
    expect(await n.client.removeOption("分類", "A")).toBe(true);
    expect(n.calls[1].body).toEqual({ properties: { 分類: { select: { options: [{ id: "b", name: "B" }] } } } });
    expect(await n.client.removeOption("分類", "A")).toBe(false);
    expect(n.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("optionList（第 2d 步）：一次讀 data source，回傳單選、多選欄位的選項 ID 與名稱；沒有的欄位不放", async () => {
    const n = recorder(() => ({ properties: {
      分類: { type: "select", select: { options: [{ id: "a", name: "A" }, null, { id: 3, name: "壞的" }] } },
      標籤: { type: "multi_select", multi_select: { options: [{ id: "t", name: "T" }] } },
      Name: { type: "title" },
    } }));
    expect(await n.client.optionList(["分類", "標籤", "Name", "不存在"]))
      .toEqual({ 分類: [{ id: "a", name: "A" }], 標籤: [{ id: "t", name: "T" }] });
    expect(n.calls).toEqual([{ path: "data_sources/src", method: "GET", body: undefined }]);
  });

  it("removeOption：讀回時還在（不該發生）就丟錯", async () => {
    const n = recorder(() => ({ properties: { 分類: { type: "select", select: { options: [{ id: "a", name: "A" }] } } } }));
    await expect(n.client.removeOption("分類", "A")).rejects.toThrow("notion_options_unverified");
  });

  it("pagesWithOption：分類用 equals、標籤用 contains；回傳 cursor", async () => {
    const n = recorder(() => ({ results: [{ id: "p1" }, { id: "p2" }], has_more: true, next_cursor: "c2" }));
    expect(await n.client.pagesWithOption("分類", "select", "A", null)).toEqual({ ids: ["p1", "p2"], next: "c2" });
    await n.client.pagesWithOption("標籤", "multi_select", "B", "c2");
    expect(n.calls.map((c) => c.body)).toEqual([
      { filter: { property: "分類", select: { equals: "A" } }, page_size: 100 },
      { filter: { property: "標籤", multi_select: { contains: "B" } }, page_size: 100, start_cursor: "c2" },
    ]);
  });

  it("pageLabels：讀分類與標籤；在垃圾桶或 404 時是 null。setPageLabels：收件匣只改分類", async () => {
    const page = { properties: { 分類: { type: "select", select: { name: "A" } }, 標籤: { type: "multi_select", multi_select: [{ name: "x" }] } } };
    const n = recorder((path) => path === "pages/gone" ? new Response("{}", { status: 404 }) : path === "pages/trash" ? { ...page, in_trash: true } : page);
    expect(await n.client.pageLabels("p")).toEqual({ category: "A", tags: ["x"] });
    expect(await n.client.pageLabels("trash")).toBeNull();
    expect(await n.client.pageLabels("gone")).toBeNull();
    await n.client.setPageLabels("p", { category: "B", tags: ["y"] }, { withTags: false });
    await n.client.setPageLabels("p", { category: "B", tags: ["y"] }, { withTags: true });
    expect(n.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { properties: { 分類: { select: { name: "B" } } } },
      { properties: { 分類: { select: { name: "B" } }, 標籤: { multi_select: [{ name: "y" }] } } },
    ]);
  });
});

describe("taxonomyFromOptions：本機用 Notion 的選項組出分類樹（Q15）", () => {
  const names = (t: Taxonomy) => ({ categories: t.categories.map((c) => c.name), tags: [...cardTagNames(t)] });

  it("選項和預設值一樣時，就是預設的分類樹", () => {
    const t = taxonomyFromOptions({ categories: [...DEFAULT_TAXONOMY.categories.map((c) => c.name), UNKNOWN_CATEGORY], tags: [...CARD_TAGS] });
    expect(t).toEqual(DEFAULT_TAXONOMY);
  });

  it("新的分類沒有說明；新的標籤放在「新增的標籤」分組；Notion 已經沒有的不列", () => {
    const t = taxonomyFromOptions({ categories: ["VTuber", "寵物"], tags: ["Claude", "寵物", OTHER_TAG] }) as Taxonomy;
    expect(t.categories).toEqual([{ name: "VTuber", hint: DEFAULT_TAXONOMY.categories.find((c) => c.name === "VTuber")!.hint }, { name: "寵物", hint: "" }]);
    expect(t.tagGroups.map((g) => g.name)).toEqual(["工具與平台", "新增的標籤", "無法分類"]);
    expect(names(t).tags).toEqual(["Claude", "寵物", OTHER_TAG]);
  });

  it("沒有「其他」標籤時回傳錯誤", () => {
    expect(taxonomyFromOptions({ categories: ["VTuber"], tags: ["Claude"] })).toEqual({ errors: [`標籤清單一定要有「${OTHER_TAG}」`] });
  });
});
