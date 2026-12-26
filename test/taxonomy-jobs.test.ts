// 分類樹的改名、合併、刪除（#133 第 2c 步）：背景逐頁改 Notion、再找一次、最後才移除舊選項、完成通知與全部復原。
// 也測跟上使用者在 Notion 畫面裡改的名稱（第 2d 步，src/inbox/taxonomy-sync.ts）。
// 全部在本機 workerd 執行，Notion 與 Telegram 用假的，不連外部服務。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEFAULT_TAXONOMY, OTHER_TAG, UNKNOWN_CATEGORY } from "../src/core/taxonomy.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { MAX_ROUNDS, type PageLabels, RETRY_SECONDS, type TaxonomyDb, UNDO_DAYS } from "../src/inbox/taxonomy-jobs.ts";

const OWNER = 42;

/** 假的 Notion 資料庫：記住選項與每頁的分類、標籤。查詢一次只回 2 頁（測 cursor）。 */
class FakeDb implements TaxonomyDb {
  options: Record<string, string[]> = { 分類: [], 標籤: [] };
  pages = new Map<string, PageLabels>();
  /** 移除選項時還有頁面在用（不該發生）。 */
  removedWhileUsed: string[] = [];
  /** 寫入時不生效的頁面（讀回確認會失敗）。 */
  stuck = new Set<string>();
  /** 改完某一頁之後要做的事（模擬改到一半時有新頁面進來）。 */
  afterWrite: ((id: string) => void) | null = null;
  /** 選項的 ID（欄位＋名稱 → ID）：第一次讀到時給一個，改名時不變（同 Notion）。 */
  private ids = new Map<string, string>();
  private nextId = 1;

  constructor(pages: Record<string, PageLabels>, options: Partial<Record<string, string[]>> = {}) {
    for (const [id, labels] of Object.entries(pages)) this.pages.set(id, structuredClone(labels));
    Object.assign(this.options, options);
  }

  async addOptions(property: string, names: readonly string[]) {
    const list = this.options[property];
    const added = names.filter((n) => !list.some((o) => o.toLowerCase() === n.toLowerCase()));
    list.push(...added);
    return added;
  }

  async removeOption(property: string, name: string) {
    const used = [...this.pages.values()].some((p) => property === "分類" ? p.category === name : p.tags.includes(name));
    if (used) this.removedWhileUsed.push(name);
    const before = this.options[property].length;
    this.options[property] = this.options[property].filter((o) => o !== name);
    this.ids.delete(`${property}:${name}`);
    return this.options[property].length < before;
  }

  async pagesWithOption(property: string, _type: string, name: string, cursor: string | null) {
    const ids = [...this.pages.entries()].filter(([, p]) => property === "分類" ? p.category === name : p.tags.includes(name))
      .map(([id]) => id);
    const start = cursor ? Number(cursor) : 0;
    const next = start + 2 < ids.length ? String(start + 2) : null;
    return { ids: ids.slice(start, start + 2), next };
  }

  async pageLabels(id: string) {
    const p = this.pages.get(id);
    return p ? structuredClone(p) : null;
  }

  async setPageLabels(id: string, labels: PageLabels, { withTags }: { withTags: boolean }) {
    const p = this.pages.get(id);
    if (!p || this.stuck.has(id)) return;
    p.category = labels.category;
    if (withTags) p.tags = [...labels.tags];
    this.afterWrite?.(id);
  }

  async optionList(properties: readonly string[]) {
    const out: Record<string, Array<{ id: string; name: string }>> = {};
    for (const property of properties) {
      if (!this.options[property]) continue;
      out[property] = this.options[property].map((name) => ({ id: this.idOf(property, name), name }));
    }
    return out;
  }

  private idOf(property: string, name: string): string {
    const k = `${property}:${name}`;
    if (!this.ids.has(k)) this.ids.set(k, `opt${this.nextId++}`);
    return this.ids.get(k)!;
  }

  /** 使用者在 Notion 畫面裡改選項名稱：ID 不變，用到它的頁面自動顯示新名稱。 */
  renameInUi(property: string, from: string, to: string): void {
    const id = this.idOf(property, from);
    this.ids.delete(`${property}:${from}`);
    this.ids.set(`${property}:${to}`, id);
    this.options[property] = this.options[property].map((o) => o === from ? to : o);
    for (const p of this.pages.values()) {
      if (property === "分類" && p.category === from) p.category = to;
      if (property === "標籤") p.tags = p.tags.map((t) => t === from ? to : t);
    }
  }

  /** 使用者在 Notion 畫面裡刪掉選項（頁面上的值藏起來，這裡直接拿掉）。 */
  deleteInUi(property: string, name: string): void {
    this.options[property] = this.options[property].filter((o) => o !== name);
    this.ids.delete(`${property}:${name}`);
  }
}

/** 假的 Telegram：記下通知與編輯。 */
class FakeTelegram {
  token = "t";
  sent: Array<{ text: string; buttons: Array<{ text: string; data: string }> }> = [];
  edits: Array<{ text: string; id: number; buttons: Array<{ text: string; data: string }> }> = [];
  async send() {
    return 1;
  }
  async notify(_chat: number, text: string, { buttons = [] }: { buttons?: Array<{ text: string; data: string }> } = {}) {
    this.sent.push({ text, buttons });
    return 100 + this.sent.length;
  }
  async edit(_chat: number, text: string, id: number, buttons: Array<{ text: string; data: string }> = []) {
    this.edits.push({ text, id, buttons });
    return id;
  }
}

/** 在一個新的 InboxDO 裡換上假的 Notion 與 Telegram 再跑 fn。 */
async function withInbox(inbox: FakeDb, cards: FakeDb | null,
  fn: (i: InboxDO, t: FakeTelegram, now: { at: number }) => Promise<void>): Promise<void> {
  await runInDurableObject(env.INBOX.get(env.INBOX.newUniqueId()), async (i: InboxDO) => {
    const telegram = new FakeTelegram();
    const now = { at: 1_000_000 };
    Object.assign(i, { notion: inbox, auditCards: cards, telegram, owner: OWNER, clock: () => now.at });
    // 不排真的 alarm：背景工作由測試自己一步一步推進（alarm 在測試結束後才觸發會干擾其他測試）。
    Object.assign(i.schedule, { scheduleAt: async () => {} });
    await fn(i, telegram, now);
  });
}

/** 一直推進到工作做完（每次 step 是一次 alarm 的份量），再送通知。 */
async function runAll(i: InboxDO): Promise<number> {
  let steps = 0;
  while (i.taxonomyJobs.active() && steps < 100) {
    await i.taxonomyJobs.step();
    steps++;
  }
  await i.taxonomyJobs.step();
  return steps;
}

const cat = (category: string, tags: string[] = ["Claude"]): PageLabels => ({ category, tags });

describe("分類改名：背景逐頁改，最後才移除舊選項", () => {
  it("收件匣與卡片的分類都改成新名稱；新選項先加、舊選項最後移除；分類樹馬上換成新名稱；做完發通知附「全部復原」", async () => {
    const inbox = new FakeDb({ i1: cat("VTuber"), i2: cat("VTuber"), i3: cat("待補資料") }, { 分類: ["VTuber", "待補資料"] });
    const cards = new FakeDb({ c1: cat("VTuber"), c2: cat("VTuber"), c3: cat("VTuber"), c4: cat("前端與設計") },
      { 分類: ["VTuber", "前端與設計"] });
    await withInbox(inbox, cards, async (i, telegram) => {
      const started = await i.taxonomyAction({ kind: "renameCategory", name: "VTuber", to: "虛擬主播" }, "admin");
      expect(started).toMatchObject({ done: true, message: expect.stringContaining("把分類「VTuber」改名為「虛擬主播」") });
      expect(i.taxonomy.current().categories.some((c) => c.name === "虛擬主播")).toBe(true);
      expect(inbox.options.分類).toContain("虛擬主播");
      expect(cards.options.分類).toContain("虛擬主播");
      // 改到一半時不接受新的改名、合併、刪除（Q21）；新增分類照常可以。
      const busy = await i.taxonomyAction({ kind: "deleteTag", name: "Grok" }, "admin");
      expect(busy).toMatchObject({ done: false, message: expect.stringContaining("還在處理上一個修改") });
      expect((await i.taxonomyAction({ kind: "addCategory", name: "寵物", hint: "" }, "admin")).done).toBe(true);

      await runAll(i);
      expect([...inbox.pages.values()].map((p) => p.category)).toEqual(["虛擬主播", "虛擬主播", "待補資料"]);
      expect([...cards.pages.values()].map((p) => p.category)).toEqual(["虛擬主播", "虛擬主播", "虛擬主播", "前端與設計"]);
      expect(inbox.options.分類).not.toContain("VTuber");
      expect(cards.options.分類).not.toContain("VTuber");
      expect([...inbox.removedWhileUsed, ...cards.removedWhileUsed]).toEqual([]);
      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0].text).toContain("Notion 改了 5 頁（收件匣 2 頁、卡片 3 張）");
      expect(telegram.sent[0].text).toContain("已移除舊選項「VTuber」");
      expect(telegram.sent[0].buttons).toEqual([{ text: "全部復原", data: "taxonomy:undo:1" }]);
      expect(i.taxonomyJobs.active()).toBeNull();
    });
  });

  it("改到一半有新頁面用舊名稱進來：再找一次時一起改，全部改完才移除舊選項", async () => {
    const inbox = new FakeDb({ i1: cat("VTuber") }, { 分類: ["VTuber"] });
    const cards = new FakeDb({ c1: cat("VTuber") }, { 分類: ["VTuber"] });
    inbox.afterWrite = (id) => {
      if (id === "i1") inbox.pages.set("i9", cat("VTuber"));
    };
    await withInbox(inbox, cards, async (i) => {
      await i.taxonomyAction({ kind: "renameCategory", name: "VTuber", to: "虛擬主播" }, "admin");
      await runAll(i);
      expect(inbox.pages.get("i9")!.category).toBe("虛擬主播");
      expect(inbox.options.分類).not.toContain("VTuber");
      expect(inbox.removedWhileUsed).toEqual([]);
    });
  });

  it(`一直改不成功的頁面：試 ${MAX_ROUNDS} 輪後停下來，舊選項留著，通知說明`, async () => {
    const cards = new FakeDb({ c1: cat("VTuber"), c2: cat("VTuber") }, { 分類: ["VTuber"] });
    cards.stuck.add("c2");
    await withInbox(new FakeDb({}), cards, async (i, telegram) => {
      await i.taxonomyAction({ kind: "renameCategory", name: "VTuber", to: "虛擬主播" }, "admin");
      await runAll(i);
      expect(cards.pages.get("c1")!.category).toBe("虛擬主播");
      expect(cards.options.分類).toContain("VTuber");
      expect(telegram.sent[0].text).toContain("1 頁沒有改成功");
      expect(telegram.sent[0].text).toContain("舊選項「VTuber」先留著");
    });
  });

  it(`Notion 暫時失敗：停在同一步，${RETRY_SECONDS} 秒後再試，接著做完`, async () => {
    const cards = new FakeDb({ c1: cat("VTuber") }, { 分類: ["VTuber"] });
    const query = cards.pagesWithOption.bind(cards);
    let fail = true;
    cards.pagesWithOption = async (...args) => {
      if (fail) throw new Error("notion_down");
      return query(...args);
    };
    await withInbox(new FakeDb({}), cards, async (i, _t, now) => {
      await i.taxonomyAction({ kind: "renameCategory", name: "VTuber", to: "虛擬主播" }, "admin");
      await i.taxonomyJobs.step(); // 收件匣沒有頁面
      await i.taxonomyJobs.step(); // 卡片資料庫查詢失敗
      expect(i.taxonomyJobs.wakeAt(now.at)).toEqual([now.at + RETRY_SECONDS]);
      fail = false;
      await i.taxonomyJobs.step(); // 還沒到時間，不做
      expect(cards.pages.get("c1")!.category).toBe("VTuber");
      now.at += RETRY_SECONDS;
      await runAll(i);
      expect(cards.pages.get("c1")!.category).toBe("虛擬主播");
    });
  });
});

describe("標籤：合併、刪除只改卡片資料庫", () => {
  it("刪除標籤：只剩這個標籤的卡片改成「其他」；收件匣不動", async () => {
    const inbox = new FakeDb({ i1: cat("A", ["Grok"]) }, { 標籤: ["Grok"] });
    const cards = new FakeDb({ c1: cat("A", ["Grok"]), c2: cat("A", ["Grok", "Claude"]), c3: cat("A", ["Claude"]) },
      { 標籤: ["Grok", "Claude", OTHER_TAG] });
    await withInbox(inbox, cards, async (i) => {
      expect((await i.taxonomyAction({ kind: "deleteTag", name: "Grok" }, "admin")).done).toBe(true);
      await runAll(i);
      expect([...cards.pages.values()].map((p) => p.tags)).toEqual([[OTHER_TAG], ["Claude"], ["Claude"]]);
      expect(inbox.pages.get("i1")!.tags).toEqual(["Grok"]);
      expect(cards.options.標籤).not.toContain("Grok");
      expect(inbox.options.標籤).toContain("Grok");
    });
  });

  it("沒有設定卡片資料庫時不能改標籤", async () => {
    await withInbox(new FakeDb({}), null, async (i) => {
      expect(await i.taxonomyAction({ kind: "mergeTag", name: "Grok", into: "AI 模型" }, "admin"))
        .toMatchObject({ done: false, message: "沒有設定卡片資料庫，不能改標籤" });
    });
  });
});

describe("全部復原", () => {
  it("合併分類後復原：分類放回原位、頁面改回去；之後又改過的頁面不動；通知改成復原的結果", async () => {
    const cards = new FakeDb({ c1: cat("VTuber"), c2: cat("VTuber"), c3: cat("娛樂與休閒") }, { 分類: ["VTuber", "娛樂與休閒"] });
    await withInbox(new FakeDb({}), cards, async (i, telegram) => {
      const before = structuredClone(i.taxonomy.current());
      await i.taxonomyAction({ kind: "mergeCategory", name: "VTuber", into: "娛樂與休閒" }, "admin");
      await runAll(i);
      expect([...cards.pages.values()].every((p) => p.category === "娛樂與休閒")).toBe(true);
      cards.pages.get("c2")!.category = "前端與設計"; // 使用者之後自己改了

      expect(await i.replies.pressCommand({ kind: "taxonomy", action: "undo", messageNumber: 1 })).toBe("正在復原…");
      expect(await i.replies.pressCommand({ kind: "taxonomy", action: "undo", messageNumber: 1 })).toBe("正在復原，請稍候");
      await runAll(i);
      expect(i.taxonomy.current()).toEqual(before);
      expect(cards.options.分類).toContain("VTuber");
      expect([...cards.pages.values()].map((p) => p.category)).toEqual(["VTuber", "前端與設計", "娛樂與休閒"]);
      expect(telegram.edits).toHaveLength(1);
      expect(telegram.edits[0].text).toContain("已復原：把分類「VTuber」併入「娛樂與休閒」");
      expect(telegram.edits[0].text).toContain("Notion 改回 1 頁");
      expect(telegram.edits[0].text).toContain("1 頁之後又改過或已刪除，沒有動");
      expect(telegram.edits[0].buttons).toEqual([]);
      expect(i.taxonomyJobs.claimUndo(1)).toEqual({ done: false, message: "已經復原過了" });
    });
  });

  it("改名後復原：改名新增的選項沒有頁面在用時移除", async () => {
    const cards = new FakeDb({ c1: cat("A", ["Grok"]) }, { 標籤: ["Grok"] });
    await withInbox(new FakeDb({}), cards, async (i) => {
      await i.taxonomyAction({ kind: "renameTag", name: "Grok", to: "xAI" }, "admin");
      await runAll(i);
      expect(cards.options.標籤).toEqual(["xAI"]);
      expect((await i.taxonomyUndo(1)).done).toBe(true);
      await runAll(i);
      expect(cards.pages.get("c1")!.tags).toEqual(["Grok"]);
      expect(cards.options.標籤).toEqual(["Grok"]);
    });
  });

  it(`超過 ${UNDO_DAYS} 天、或之後又改過同一個名稱時不能復原`, async () => {
    const cards = new FakeDb({ c1: cat("A", ["Grok"]) }, { 標籤: ["Grok"] });
    await withInbox(new FakeDb({}), cards, async (i, _t, now) => {
      await i.taxonomyAction({ kind: "renameTag", name: "Grok", to: "xAI" }, "admin");
      await runAll(i);
      await i.taxonomyAction({ kind: "mergeTag", name: "xAI", into: "AI 模型" }, "admin");
      await runAll(i);
      expect(i.taxonomyJobs.claimUndo(1)).toEqual({ done: false, message: "之後又把標籤「xAI」併入「AI 模型」，不能復原" });
      now.at += UNDO_DAYS * 86_400 + 1;
      expect(i.taxonomyJobs.claimUndo(2)).toEqual({ done: false, message: `已經超過 ${UNDO_DAYS} 天，不能復原` });
    });
  });
});

/** 和分類樹一致的資料庫：收件匣的「分類」是全部分類加「待補資料」，卡片資料庫的「分類」「標籤」是全部分類與標籤。 */
const categoryNames = DEFAULT_TAXONOMY.categories.map((c) => c.name);
const tagNames = DEFAULT_TAXONOMY.tagGroups.flatMap((g) => g.tags.map((t) => t.name));
const syncedInbox = (pages: Record<string, PageLabels> = {}) => new FakeDb(pages, { 分類: [...categoryNames, UNKNOWN_CATEGORY] });
const syncedCards = (pages: Record<string, PageLabels> = {}) => new FakeDb(pages, { 分類: [...categoryNames], 標籤: [...tagNames] });

describe("跟上 Notion 畫面裡的改名（第 2d 步）", () => {
  it("第一次檢查：用名稱對上選項、記下 ID，不改分類樹、不通知（Q30）", async () => {
    await withInbox(syncedInbox(), syncedCards(), async (i, telegram) => {
      const before = structuredClone(i.taxonomy.current());
      expect(await i.syncTaxonomy()).toMatchObject({ checked: true, renames: 0, jobs: [], notes: [] });
      expect(i.taxonomy.current()).toEqual(before);
      expect(telegram.sent).toEqual([]);
    });
  });

  it("選項和上次一樣時不寫資料庫（每 15 分鐘檢查一次，整張表重寫會白白用掉寫入額度）", async () => {
    await withInbox(syncedInbox(), syncedCards(), async (i) => {
      const written = () => i.meter.totals(i.clock()).do_rows_written;
      await i.taxonomySync.check();
      const before = written();
      expect(await i.taxonomySync.check()).toMatchObject({ checked: true });
      expect(written() - before).toBeLessThan(20);
    });
  });

  it("只在卡片資料庫改了分類名稱：分類樹跟著改（說明不變），收件匣在背景改成新名稱、移除舊選項；只發一則改名通知，沒有復原按鈕", async () => {
    const inbox = syncedInbox({ i1: cat("VTuber"), i2: cat("前端與設計") });
    const cards = syncedCards({ c1: cat("VTuber") });
    await withInbox(inbox, cards, async (i, telegram) => {
      await i.syncTaxonomy();
      const hint = i.taxonomy.current().categories.find((c) => c.name === "VTuber")!.hint;
      cards.renameInUi("分類", "VTuber", "虛擬主播");
      const result = await i.syncTaxonomy();
      expect(result).toMatchObject({ checked: true, renames: 1, jobs: [1], notified: true });
      expect(i.taxonomy.current().categories.find((c) => c.name === "虛擬主播")?.hint).toBe(hint);
      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0].text).toContain("偵測到妳在 Notion 把分類「VTuber」改名為「虛擬主播」，分類樹已經跟著改。");
      expect(telegram.sent[0].buttons).toEqual([]);

      await runAll(i);
      expect(inbox.pages.get("i1")!.category).toBe("虛擬主播");
      expect(inbox.pages.get("i2")!.category).toBe("前端與設計");
      expect(inbox.options.分類).not.toContain("VTuber");
      expect(cards.pages.get("c1")!.category).toBe("虛擬主播");
      expect(telegram.sent).toHaveLength(1); // 背景工作做完不再通知
      expect(i.taxonomyJobs.claimUndo(1).message).toContain("要改回去請直接在 Notion 再改一次名稱");

      // 下一次檢查：兩邊都是新名稱，沒有要做的事。
      expect(await i.syncTaxonomy()).toMatchObject({ renames: 0, jobs: [], notes: [], notified: false });
    });
  });

  it("兩個資料庫改成不同的名稱：以卡片資料庫為準，收件匣改成卡片資料庫的名稱", async () => {
    const inbox = syncedInbox({ i1: cat("VTuber") });
    const cards = syncedCards();
    await withInbox(inbox, cards, async (i) => {
      await i.syncTaxonomy();
      cards.renameInUi("分類", "VTuber", "虛擬主播");
      inbox.renameInUi("分類", "VTuber", "Vtuber 直播");
      await i.syncTaxonomy();
      expect(i.taxonomy.current().categories.some((c) => c.name === "虛擬主播")).toBe(true);
      await runAll(i);
      expect(inbox.pages.get("i1")!.category).toBe("虛擬主播");
      expect(inbox.options.分類).not.toContain("Vtuber 直播");
    });
  });

  it("改了標籤名稱：分類樹的標籤跟著改（說明不變），不用排背景工作", async () => {
    const cards = syncedCards({ c1: cat("前端與設計", ["Grok"]) });
    await withInbox(syncedInbox(), cards, async (i) => {
      await i.syncTaxonomy();
      cards.renameInUi("標籤", "Grok", "xAI");
      expect(await i.syncTaxonomy()).toMatchObject({ renames: 1, jobs: [] });
      const tags = i.taxonomy.current().tagGroups.flatMap((g) => g.tags.map((t) => t.name));
      expect(tags).toContain("xAI");
      expect(tags).not.toContain("Grok");
    });
  });

  it("改成分類樹已經有的名稱、或改了固定的「其他」：不跟著改，通知請妳在 Notion 處理；同樣的事不重複通知", async () => {
    const cards = syncedCards({ c1: cat("VTuber") });
    await withInbox(syncedInbox(), cards, async (i, telegram) => {
      await i.syncTaxonomy();
      const before = structuredClone(i.taxonomy.current());
      cards.renameInUi("分類", "VTuber", "前端與設計 ");
      cards.renameInUi("標籤", OTHER_TAG, "雜項");
      const result = await i.syncTaxonomy();
      expect(result).toMatchObject({ renames: 0, jobs: [], notified: true });
      expect(i.taxonomy.current()).toEqual(before);
      expect(cards.pages.get("c1")!.category).toBe("前端與設計 ");
      expect(telegram.sent[0].text).toContain("已經有同名的分類");
      expect(telegram.sent[0].text).toContain("「其他」是固定的標籤");
      expect((await i.syncTaxonomy()).notified).toBe(false);
      expect(telegram.sent).toHaveLength(1);
    });
  });

  it("Notion 刪掉了分類樹裡的選項、或多了分類樹沒有的選項：只通知，不自動改分類樹（Q26、Q27）", async () => {
    const cards = syncedCards();
    await withInbox(syncedInbox(), cards, async (i, telegram) => {
      await i.syncTaxonomy();
      const before = structuredClone(i.taxonomy.current());
      cards.deleteInUi("分類", "VTuber");
      cards.options.標籤.push("寵物");
      await i.syncTaxonomy();
      expect(i.taxonomy.current()).toEqual(before);
      expect(telegram.sent).toHaveLength(1);
      expect(telegram.sent[0].text).toContain("卡片資料庫的「分類」沒有「VTuber」了");
      expect(telegram.sent[0].text).toContain("卡片資料庫的「標籤」有「寵物」，分類樹沒有");
      // 管理畫面的「分類」分頁也列出還沒解決的事項（第 3 步 Q37）；解決後就不列。
      expect((await i.taxonomyPage()).notes).toEqual([
        expect.stringContaining("卡片資料庫的「分類」沒有「VTuber」了"),
        expect.stringContaining("卡片資料庫的「標籤」有「寵物」"),
      ]);
      cards.options.分類.push("VTuber");
      cards.options.標籤 = cards.options.標籤.filter((t) => t !== "寵物");
      await i.syncTaxonomy();
      expect((await i.taxonomyPage()).notes).toEqual([]);
    });
  });

  it("收件匣從來沒有某個分類的選項：不算被刪掉，不通知", async () => {
    const inbox = new FakeDb({}, { 分類: categoryNames.filter((n) => n !== "VTuber") });
    await withInbox(inbox, syncedCards(), async (i, telegram) => {
      await i.syncTaxonomy();
      await i.syncTaxonomy();
      expect(telegram.sent).toEqual([]);
    });
  });

  it("改名、合併、刪除的工作在跑時不檢查（Q29），跑完再檢查時把工作加的新選項當成分類樹的選項", async () => {
    const cards = syncedCards({ c1: cat("VTuber") });
    const inbox = syncedInbox();
    await withInbox(inbox, cards, async (i, telegram) => {
      await i.syncTaxonomy();
      await i.taxonomyAction({ kind: "renameCategory", name: "VTuber", to: "虛擬主播" }, "admin");
      expect((await i.syncTaxonomy()).checked).toBe(false);
      await runAll(i);
      telegram.sent.length = 0;
      expect(await i.syncTaxonomy()).toMatchObject({ checked: true, renames: 0, notes: [], notified: false });
    });
  });

  it("Notion 讀不到時什麼都不改，下次再試", async () => {
    const cards = syncedCards();
    await withInbox(syncedInbox(), cards, async (i) => {
      cards.optionList = async () => {
        throw new Error("notion_down");
      };
      expect((await i.syncTaxonomy()).checked).toBe(false);
    });
  });
});

describe("管理畫面「分類」分頁的資料（第 3 步）", () => {
  it("進度有完成比例；最近的修改附時間與能不能復原；跟著 Notion 改名的工作標成 notion", async () => {
    const inbox = new FakeDb({ i1: cat("VTuber") }, { 分類: ["VTuber"] });
    const cards = new FakeDb({ c1: cat("VTuber"), c2: cat("VTuber") }, { 分類: ["VTuber"] });
    await withInbox(inbox, cards, async (i) => {
      await i.taxonomyAction({ kind: "renameCategory", name: "VTuber", to: "虛擬主播" }, "admin");
      const first = await i.taxonomyPage();
      expect(first.progress).toEqual({ text: expect.stringContaining("正在找要改的頁面"), ratio: null, final: false });
      // 找到要改的頁面之後，進度有完成比例（0～1）。
      const ratios: number[] = [];
      for (let n = 0; n < 20 && i.taxonomyJobs.active(); n++) {
        await i.taxonomyJobs.step();
        const ratio = (await i.taxonomyPage()).progress?.ratio;
        if (typeof ratio === "number") ratios.push(ratio);
      }
      expect(ratios.length).toBeGreaterThan(0);
      expect(ratios.every((r) => r >= 0 && r <= 1)).toBe(true);
      await runAll(i);
      const page = await i.taxonomyPage();
      expect(page.progress).toBeNull();
      expect(page.recent).toEqual([{ id: 1, what: expect.stringContaining("VTuber"), phase: "done",
        when: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u), undo: null, notion: false }]);
    });
  });

  it("卡片張數從匯出服務讀；還沒匯出過或讀不到時是 null，其他照常", async () => {
    await withInbox(new FakeDb({}, { 分類: [] }), null, async (i) => {
      const counts = { cards: 3, categories: { VTuber: 2 }, tags: { Claude: 3 }, at: 5 };
      Object.assign(i, { vault: { labelCounts: async () => counts } });
      expect((await i.taxonomyPage()).counts).toEqual({ categories: { VTuber: 2 }, tags: { Claude: 3 } });
      Object.assign(i, { vault: { labelCounts: async () => ({ ...counts, at: null }) } });
      expect((await i.taxonomyPage()).counts).toBeNull();
      Object.assign(i, { vault: { labelCounts: async () => { throw new Error("vault_timeout"); } } });
      const page = await i.taxonomyPage();
      expect(page.counts).toBeNull();
      expect(page.view.taxonomy.categories.length).toBeGreaterThan(0);
    });
  });
});
