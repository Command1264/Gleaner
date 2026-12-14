// 線上分類與整理時自動建議新增分類或標籤（#133 第 5 步，Q38～Q44）：模型輸出的檢查、相近名稱合併、門檻、
// 合併候選、Telegram 通知與按鈕、新增後背景移動頁面與全部復原、合併、取消、管理畫面的清單。
// 全部在本機 workerd 執行，Notion、Telegram 與模型用假的，不連外部服務。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildPrompt, parseResult } from "../src/core/classify.ts";
import { parseCommandPress, suggestButtons } from "../src/core/command-buttons.ts";
import { buildOrganizePrompt, ORGANIZE_SCHEMA, parseDraft } from "../src/core/organize.ts";
import { DEFAULT_SUGGEST_THRESHOLD, buildMergePrompt, parseMergePick, parseSuggestion, suggestFocus, suggestKey, suggestThreshold,
  suggestionText } from "../src/core/suggest.ts";
import { DEFAULT_TAXONOMY, OTHER_TAG, UNKNOWN_CATEGORY, adoptValues, applyTaxonomyUndo } from "../src/core/taxonomy.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { normalSetting, parseSetting } from "../src/inbox/settings.ts";
import type { PageLabels, TaxonomyDb } from "../src/inbox/taxonomy-jobs.ts";
import { ORIGIN_KEY } from "../src/inbox/taxonomy-suggest.ts";

const OWNER = 42;
const T = DEFAULT_TAXONOMY;

describe("模型的「建議新增」（Q38、Q39）", () => {
  it("名稱只差空白、全半形、大小寫的算同一個", () => {
    expect(suggestKey("ＡＩ 繪圖")).toBe(suggestKey("ai繪圖"));
    expect(suggestKey("Ａｉ　繪圖")).toBe("ai繪圖");
  });

  it("空白、太長、有逗號、和現有名稱只差格式時當成沒有建議；說明太長時截斷", () => {
    expect(parseSuggestion({ name: "", hint: "", reason: "" }, "category", T)).toBeNull();
    expect(parseSuggestion({ name: "長".repeat(41), hint: "", reason: "" }, "category", T)).toBeNull();
    expect(parseSuggestion({ name: "A,B", hint: "", reason: "" }, "category", T)).toBeNull();
    expect(parseSuggestion({ name: "ｖｔｕｂｅｒ", hint: "", reason: "" }, "category", T)).toBeNull();
    expect(parseSuggestion({ name: UNKNOWN_CATEGORY, hint: "", reason: "" }, "category", T)).toBeNull();
    expect(parseSuggestion({ name: OTHER_TAG, hint: "", reason: "" }, "tag", T)).toBeNull();
    const got = parseSuggestion({ name: " 寵物 ", hint: "說".repeat(300), reason: "沒有合適的" }, "category", T);
    expect(got).toMatchObject({ name: "寵物", reason: "沒有合適的" });
    expect(got!.hint).toHaveLength(200);
  });

  it("分類：schema 要求 suggest；提示有寬度原則與正在累積的名稱；資料不足時不採用建議", () => {
    const prompt = buildPrompt({ url: "https://example.com", notes: "", meta: null, tags: [], taxonomy: T, pending: ["寵物"] });
    expect((prompt.schema as { required: string[] }).required).toContain("suggest");
    expect(prompt.system).toContain("涵蓋範圍廣的概念");
    expect(prompt.userParts.page).toContain("正在累積的建議分類：寵物");
    const base = { category: "VTuber", adoption: "試用", summary: "s", tags: [], confidence: 0.9 };
    expect(parseResult({ ...base, suggest: { name: "寵物", hint: "貓狗", reason: "r" } }, [], { taxonomy: T }).suggest)
      .toEqual({ name: "寵物", hint: "貓狗", reason: "r" });
    expect(parseResult({ ...base, suggest: { name: "", hint: "", reason: "" } }, [], { taxonomy: T }).suggest).toBeUndefined();
    expect(parseResult({ ...base, confidence: 0.1, suggest: { name: "寵物", hint: "", reason: "" } }, [], { taxonomy: T }).suggest)
      .toBeUndefined();
  });

  it("標籤：整理的 schema 要求 suggest；缺漏時卡片照常（當成沒有建議）", () => {
    expect(ORGANIZE_SCHEMA.required).toContain("suggest");
    const prompt = buildOrganizePrompt({ input: { key: "k", url: null, note: "", category: "VTuber", adoption: "", summary: "", tags: [],
      confidence: 1, content: "", transcripts: [], sharedAt: "2026-12-11", today: "2026-12-11" } as never, taxonomy: T, pending: ["寵物用品"] });
    expect(prompt.page).toContain("正在累積的建議標籤：寵物用品");
    const draft = { title: "t", summary: "s", author: "", reposter: "", tags: ["Claude"], points: [], related: [] };
    expect(parseDraft(draft, T)).toMatchObject({ ok: true, draft: { title: "t" } });
    expect((parseDraft({ ...draft, suggest: { name: "寵物用品", hint: "h", reason: "r" } }, T) as { draft: { suggest?: unknown } }).draft.suggest)
      .toEqual({ name: "寵物用品", hint: "h", reason: "r" });
  });
});

describe("門檻、按鈕與合併候選（Q40～Q42）", () => {
  it("門檻預設 10，範圍 2～100；設定值正規化", () => {
    expect(suggestThreshold(undefined)).toBe(DEFAULT_SUGGEST_THRESHOLD);
    expect(suggestThreshold("1")).toBe(2);
    expect(suggestThreshold("500")).toBe(100);
    expect(normalSetting("GLEANER_SUGGEST_THRESHOLD", "")).toBe("10");
    expect(parseSetting("GLEANER_SUGGEST_THRESHOLD", "5")).toEqual({ key: "GLEANER_SUGGEST_THRESHOLD", value: "5" });
    expect(parseSetting("GLEANER_SUGGEST_THRESHOLD", "1")).toBeNull();
  });

  it("用量 80% 改建議合併，100% 不能新增", () => {
    expect(suggestFocus(79, 100)).toEqual({ focus: "add", full: false });
    expect(suggestFocus(80, 100)).toEqual({ focus: "merge", full: false });
    expect(suggestFocus(100, 100)).toEqual({ focus: "merge", full: true });
  });

  it("按鈕：第一列固定三個、建議的加 👉；已滿與沒有候選時寫原因；知道網址時第二列打開分類分頁", () => {
    expect(suggestButtons(7, "main", { focus: "add", full: false, merge: true, appUrl: "https://w.example/app#taxonomy" })).toEqual([
      { text: "👉 建議新增", data: "suggest:add:7" },
      { text: "建議合併", data: "suggest:merge:7", sameRow: true },
      { text: "取消", data: "suggest:cancel:7", sameRow: true },
      { text: "打開分類分頁", data: "", url: "https://w.example/app#taxonomy" },
    ]);
    expect(suggestButtons(7, "main", { focus: "merge", full: true, merge: false, appUrl: null }).map((b) => b.text))
      .toEqual(["建議新增（已滿）", "建議合併（沒有候選）", "取消"]);
    expect(suggestButtons(7, "main", { focus: "merge", full: false, merge: true, appUrl: null }).map((b) => b.text))
      .toEqual(["建議新增", "👉 建議合併", "取消"]);
    expect(parseCommandPress("suggest:merge-ok:7")).toEqual({ kind: "suggest", action: "merge-ok", messageNumber: 7 });
  });

  it("合併候選：提示列出名稱、張數與說明；只收清單裡的兩個不同名稱，「其他」不能被併掉", () => {
    const prompt = buildMergePrompt("tag", T, { Grok: 2, Claude: 30 });
    expect(prompt.user).toContain("- Grok｜2 張｜");
    expect(prompt.user).not.toContain(`- ${OTHER_TAG}｜`);
    expect(parseMergePick('{"name":"Grok","into":"Claude"}', "tag", T)).toEqual({ name: "Grok", into: "Claude" });
    expect(parseMergePick({ name: "", into: "" }, "tag", T)).toBeNull();
    expect(parseMergePick({ name: "Grok", into: "Grok" }, "tag", T)).toBeNull();
    expect(parseMergePick({ name: "不存在", into: "Claude" }, "tag", T)).toBeNull();
    expect(parseMergePick({ name: OTHER_TAG, into: "Claude" }, "tag", T)).toBeNull();
  });

  it("通知文字：名稱、說明、理由、累積的標題、原本的分類、用量與合併候選", () => {
    const text = suggestionText({ field: "category", name: "寵物", hint: "貓狗與寵物用品", reason: "沒有合適的",
      items: [{ title: "貓咪影片", from: "娛樂與休閒" }, { title: "狗狗訓練", from: "生活與其他" }, { title: "貓砂比較", from: "娛樂與休閒" }],
      used: 85, limit: 100, merge: { name: "VTuber", into: "娛樂與休閒", count: 2, intoCount: 30 } });
    expect(text).toContain("建議新增分類「寵物」（累積 3 筆分享）");
    expect(text).toContain("適用內容：貓狗與寵物用品");
    expect(text).toContain("・貓咪影片");
    expect(text).toContain("原本的分類：娛樂與休閒 2、生活與其他 1");
    expect(text).toContain("目前分類 85／100 個（快滿了，建議先合併）");
    expect(text).toContain("合併候選：把「VTuber」（2 張）併入「娛樂與休閒」（30 張）");
  });

  it("採用時一頁怎麼改：分類只改還是建議時分類的頁面；標籤加上新標籤、只有「其他」時拿掉「其他」", () => {
    expect(adoptValues({ category: "生活與其他", tags: [] }, "category", "寵物", "生活與其他").category).toBe("寵物");
    expect(adoptValues({ category: "VTuber", tags: [] }, "category", "寵物", "生活與其他").category).toBe("VTuber");
    expect(adoptValues({ category: "x", tags: [OTHER_TAG] }, "tag", "寵物用品", null).tags).toEqual(["寵物用品"]);
    expect(adoptValues({ category: "x", tags: ["Claude"] }, "tag", "寵物用品", null).tags).toEqual(["Claude", "寵物用品"]);
    const withPet = { ...T, categories: [...T.categories, { name: "寵物", hint: "" }] };
    const back = applyTaxonomyUndo(withPet, { kind: "dropCategory", name: "寵物" });
    expect(back.ok && back.taxonomy.categories.some((c) => c.name === "寵物")).toBe(false);
  });
});

// ── InboxDO 裡的整個流程 ─────────────────────────────────────────────

class FakeDb implements TaxonomyDb {
  options: Record<string, string[]> = { 分類: [], 標籤: [] };
  pages = new Map<string, PageLabels>();
  constructor(pages: Record<string, PageLabels>) {
    for (const [id, labels] of Object.entries(pages)) this.pages.set(id, structuredClone(labels));
  }
  async addOptions(property: string, names: readonly string[]) {
    const added = names.filter((n) => !this.options[property].includes(n));
    this.options[property].push(...added);
    return added;
  }
  async removeOption(property: string, name: string) {
    this.options[property] = this.options[property].filter((o) => o !== name);
    return true;
  }
  async pagesWithOption(property: string, _type: string, name: string) {
    return { ids: [...this.pages].filter(([, p]) => (property === "分類" ? p.category === name : p.tags.includes(name))).map(([id]) => id),
      next: null };
  }
  async pageLabels(id: string) {
    const p = this.pages.get(id);
    return p ? structuredClone(p) : null;
  }
  async setPageLabels(id: string, labels: PageLabels, { withTags }: { withTags: boolean }) {
    const p = this.pages.get(id);
    if (!p) return;
    p.category = labels.category;
    if (withTags) p.tags = [...labels.tags];
  }
  async optionList() {
    return {};
  }
}

type Button = { text: string; data: string; url?: string };
class FakeTelegram {
  token = "t";
  sent: Array<{ text: string; buttons: Button[] }> = [];
  edits: Array<{ text: string; id: number; buttons: Button[] }> = [];
  async send() {
    return 1;
  }
  async notify(_chat: number, text: string, { buttons = [] }: { buttons?: Button[] } = {}) {
    this.sent.push({ text, buttons });
    return 100 + this.sent.length;
  }
  async edit(_chat: number, text: string, id: number, buttons: Button[] = []) {
    this.edits.push({ text, id, buttons });
    return id;
  }
}

/** 假的分類模型：挑合併候選時回 pick；記下呼叫次數。 */
const fakeClassifier = (pick: { name: string; into: string }) => {
  const calls: string[] = [];
  return { calls, model: { name: "fake", classify: async (prompt: { user: string }) => {
    calls.push(prompt.user);
    return { raw: JSON.stringify(pick), costUsd: 0 };
  } } };
};

async function withInbox(inbox: FakeDb, cards: FakeDb,
  fn: (i: InboxDO, t: FakeTelegram) => Promise<void>, { threshold = 3, pick = { name: "VTuber", into: "娛樂與休閒" } } = {}): Promise<void> {
  await runInDurableObject(env.INBOX.get(env.INBOX.newUniqueId()), async (i: InboxDO) => {
    const telegram = new FakeTelegram();
    const classifier = fakeClassifier(pick);
    Object.assign(i, { notion: inbox, auditCards: cards, telegram, owner: OWNER, clock: () => 1_000_000, classifier: classifier.model,
      vault: { labelCounts: async () => ({ cards: 40, categories: { VTuber: 2, 娛樂與休閒: 30 }, tags: { Grok: 1, Claude: 20 }, at: 1 }) } });
    Object.assign(i.schedule, { scheduleAt: async () => {} });
    Object.assign(i.taxonomySuggest, { threshold: () => threshold });
    await fn(i, telegram);
  });
}

/** 推進到背景工作與建議都處理完。 */
async function settle(i: InboxDO): Promise<void> {
  for (let n = 0; n < 50; n++) {
    await i.taxonomySuggest.step();
    if (!i.taxonomyJobs.active()) {
      await i.taxonomyJobs.step();
      if (!i.taxonomySuggest.wakeAt(0).length) return;
      continue;
    }
    await i.taxonomyJobs.step();
  }
}

const pet = { name: "寵物", hint: "貓狗與寵物用品", reason: "清單裡沒有寵物" };
const press = (i: InboxDO, data: string) => i.taxonomySuggest.press(parseCommandPress(data)!);

describe("累積、通知與按鈕（InboxDO）", () => {
  it("同一個名稱累積到門檻才通知；通知附合併候選與按鈕；新增後累積到的頁面與它們的卡片移到新分類，可以全部復原", async () => {
    const inbox = new FakeDb({ i1: { category: "生活與其他", tags: [] }, i2: { category: "娛樂與休閒", tags: [] },
      i3: { category: "生活與其他", tags: [] } });
    const cards = new FakeDb({ c1: { category: "生活與其他", tags: ["小工具"] }, c3: { category: "生活與其他", tags: ["小工具"] } });
    await withInbox(inbox, cards, async (i, telegram) => {
      i.rememberOrigin("https://gleaner.example.workers.dev");
      expect(i.store.metaText(ORIGIN_KEY)).toBe("https://gleaner.example.workers.dev");
      i.taxonomySuggest.record("category", pet, { page: "i1", sourceKey: "k1", title: "貓咪影片", from: "生活與其他" });
      i.taxonomySuggest.record("category", { ...pet, name: "寵 物" }, { page: "i2", sourceKey: "k2", title: "狗狗訓練", from: "娛樂與休閒" });
      expect(i.taxonomySuggest.pending("category")).toEqual(["寵物"]);
      await settle(i);
      expect(telegram.sent).toHaveLength(0); // 還沒到門檻
      expect((await i.taxonomyPage()).suggestions.accumulating.map((s) => s.count)).toEqual([2]);
      expect(press(i, "suggest:add:1")).toContain("還在累積");

      i.taxonomySuggest.record("category", pet, { page: "i3", sourceKey: "k3", title: "貓砂比較", from: "生活與其他" });
      i.sql.exec("INSERT INTO sources (key, canonical) VALUES ('k1', 'https://example.com/1'), ('k3', 'https://example.com/3')");
      i.sql.exec(`INSERT INTO organized (source_key, card_page_id, inbox_page_id, action, card, added_blocks, at)
        VALUES ('k1', 'c1', 'i1', 'new', ?, '[]', 1), ('k3', 'c3', 'i3', 'new', ?, '[]', 1)`,
      JSON.stringify({ title: "貓咪影片", category: "生活與其他" }), JSON.stringify({ title: "貓砂比較", category: "生活與其他" }));
      cards.pages.get("c3")!.category = "實用軟體"; // 使用者之後自己改過：不動
      await settle(i);
      expect(telegram.sent).toHaveLength(1);
      const notice = telegram.sent[0];
      expect(notice.text).toContain("建議新增分類「寵物」（累積 3 筆分享）");
      expect(notice.text).toContain("合併候選：把「VTuber」（2 張）併入「娛樂與休閒」（30 張）");
      expect(notice.buttons.map((b) => b.text)).toEqual(["👉 建議新增", "建議合併", "取消", "打開分類分頁"]);
      expect(notice.buttons[3].url).toBe("https://gleaner.example.workers.dev/app#taxonomy");
      expect((await i.taxonomyPage()).suggestions.ready).toMatchObject([{ name: "寵物", count: 3, focus: "add", full: false }]);

      expect(press(i, "suggest:add:1")).toBe("正在新增…");
      expect(press(i, "suggest:add:1")).toBe("正在新增，請稍候"); // 連按只有一次
      await settle(i);
      expect(i.taxonomy.current().categories.some((c) => c.name === "寵物")).toBe(true);
      expect(inbox.options.分類).toContain("寵物");
      expect([...inbox.pages.values()].map((p) => p.category)).toEqual(["寵物", "寵物", "寵物"]);
      expect(cards.pages.get("c1")!.category).toBe("寵物");
      expect(cards.pages.get("c3")!.category).toBe("實用軟體");
      expect(telegram.edits.some((e) => e.id === 101 && e.text.startsWith("✅") && e.buttons.length === 0)).toBe(true);
      expect(telegram.sent.at(-1)!.text).toContain("分類樹已經新增分類「寵物」");
      expect((await i.taxonomyPage()).suggestions.ready).toEqual([]);
      // 之後模型再建議「寵物」：已經在分類樹裡，不記。
      i.taxonomySuggest.record("category", pet, { page: "i9", sourceKey: "k9", title: "x", from: "生活與其他" });
      expect(i.taxonomySuggest.pending("category")).toEqual([]);

      // 全部復原：頁面改回原本的值，分類樹拿掉「寵物」，沒有頁面在用的選項移除。
      const job = i.taxonomyJobs.recent()[0];
      expect(job.what).toBe("新增分類「寵物」");
      expect(i.taxonomyJobs.claimUndo(job.id).done).toBe(true);
      await settle(i);
      expect([...inbox.pages.values()].map((p) => p.category)).toEqual(["生活與其他", "娛樂與休閒", "生活與其他"]);
      expect(cards.pages.get("c1")!.category).toBe("生活與其他");
      expect(i.taxonomy.current().categories.some((c) => c.name === "寵物")).toBe(false);
      expect(inbox.options.分類).not.toContain("寵物");
    });
  });

  it("標籤：新增後累積到的卡片加上標籤，只有「其他」的拿掉「其他」；可以在管理畫面改名稱", async () => {
    const cards = new FakeDb({ c1: { category: "生活與其他", tags: [OTHER_TAG] }, c2: { category: "生活與其他", tags: ["小工具"] } });
    await withInbox(new FakeDb({}), cards, async (i) => {
      for (const id of ["c1", "c2"]) {
        i.taxonomySuggest.record("tag", { name: "寵物用品", hint: "", reason: "" }, { page: id, sourceKey: null, title: id, from: "生活與其他" });
      }
      await settle(i);
      const result = await i.suggestionAction(1, "add", { name: "寵物", hint: "貓狗用品" });
      expect(result.done).toBe(true);
      await settle(i);
      expect(cards.pages.get("c1")!.tags).toEqual(["寵物"]);
      expect(cards.pages.get("c2")!.tags).toEqual(["小工具", "寵物"]);
      const group = i.taxonomy.current().tagGroups.find((g) => g.tags.some((t) => t.name === "寵物"));
      expect(group?.name).toBe("自動建議");
      expect(group?.tags.find((t) => t.name === "寵物")?.guide).toBe("貓狗用品");
    }, { threshold: 2 });
  });

  it("合併：先確認（顯示張數），確認後走既有的合併；建議留著、重新挑候選", async () => {
    const inbox = new FakeDb({ i1: { category: "VTuber", tags: [] } });
    const cards = new FakeDb({ c1: { category: "VTuber", tags: [] } });
    await withInbox(inbox, cards, async (i, telegram) => {
      for (const id of ["a", "b"]) i.taxonomySuggest.record("category", pet, { page: id, sourceKey: null, title: id, from: "生活與其他" });
      await settle(i);
      expect(press(i, "suggest:merge:1")).toBe("請確認要不要合併");
      await settle(i);
      const confirm = telegram.edits.at(-1)!;
      expect(confirm.text).toContain("確定要把「VTuber」（2 張）併入「娛樂與休閒」（30 張）嗎？");
      expect(confirm.buttons.map((b) => b.text)).toEqual(["確認合併", "返回"]);
      expect(press(i, "suggest:merge-ok:1")).toBe("正在合併…");
      await settle(i);
      expect(inbox.pages.get("i1")!.category).toBe("娛樂與休閒");
      expect(cards.pages.get("c1")!.category).toBe("娛樂與休閒");
      expect(i.taxonomy.current().categories.some((c) => c.name === "VTuber")).toBe(false);
      const left = (await i.taxonomyPage()).suggestions.ready;
      expect(left).toMatchObject([{ name: "寵物", state: "notified" }]);
      expect(left[0].message).toContain("把分類「VTuber」併入「娛樂與休閒」");
    }, { threshold: 2 });
  });

  it("取消：建議結束，同樣的名稱之後從 0 開始累積；沒有合併候選時「建議合併」只說明", async () => {
    await withInbox(new FakeDb({}), new FakeDb({}), async (i, telegram) => {
      for (const id of ["a", "b"]) i.taxonomySuggest.record("category", pet, { page: id, sourceKey: null, title: id, from: "生活與其他" });
      await settle(i);
      expect(telegram.sent[0].buttons.map((b) => b.text)).toContain("建議合併（沒有候選）");
      expect(press(i, "suggest:merge:1")).toContain("沒有合適的合併候選");
      expect(press(i, "suggest:cancel:1")).toContain("已取消建議「寵物」");
      await settle(i);
      expect(telegram.edits.at(-1)!.text).toBe("已取消建議新增分類「寵物」。");
      expect(press(i, "suggest:add:1")).toBe("這個建議已經取消了");
      i.taxonomySuggest.record("category", pet, { page: "c", sourceKey: null, title: "c", from: "生活與其他" });
      expect((await i.taxonomyPage()).suggestions.accumulating).toMatchObject([{ name: "寵物", count: 1 }]);
    }, { threshold: 2, pick: { name: "", into: "" } });
  });

  it("用量到上限時不能新增，說明原因", async () => {
    await withInbox(new FakeDb({}), new FakeDb({}), async (i, telegram) => {
      const full = { ...T, categories: Array.from({ length: 99 }, (_, n) => ({ name: `分類${n}`, hint: "" })) };
      expect(i.taxonomy.save(full, "admin").ok).toBe(true);
      for (const id of ["a", "b"]) i.taxonomySuggest.record("category", pet, { page: id, sourceKey: null, title: id, from: "分類1" });
      await settle(i);
      expect(telegram.sent[0].buttons[0].text).toBe("建議新增（已滿）");
      expect(press(i, "suggest:add:1")).toContain("要先合併或刪除一些才能新增");
      expect((await i.taxonomyPage()).suggestions.ready[0]).toMatchObject({ full: true, focus: "merge" });
    }, { threshold: 2, pick: { name: "", into: "" } });
  });
});
