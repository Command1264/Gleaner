// 改分類樹（#133 第 2b 步）：新增分類或標籤時先在 Notion 加選項、成功才存；改說明不動 Notion；管理畫面的路由。
// 全部在本機 workerd 執行，Notion 用假的，不連外部服務。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEFAULT_TAXONOMY, countLabels } from "../src/core/taxonomy.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { type TaxonomyActionResult, TaxonomyStore, editTaxonomy } from "../src/inbox/taxonomy.ts";
import { INIT_DATA_HEADER, handleMiniApp } from "../src/miniapp/routes.ts";
import type { TaxonomyPage } from "../src/miniapp/types.ts";

/** 假的 Notion 欄位：記下加了哪些選項；fail 為 true 時丟錯。 */
class FakeOptions {
  added: Array<[string, string[]]> = [];
  fail = false;
  async addOptions(property: string, names: readonly string[]) {
    if (this.fail) throw Object.assign(new Error("notion"), { code: "notion_options_unverified" });
    this.added.push([property, [...names]]);
    return [...names];
  }
}

const inbox = <T>(fn: (i: InboxDO, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(env.INBOX.get(env.INBOX.newUniqueId()), fn);

describe("editTaxonomy", () => {
  it("新增分類：收件匣與卡片資料庫都加上選項，成功後存成新版本", async () => {
    await inbox(async (_i, state) => {
      const store = new TaxonomyStore(state.storage.sql, () => 1);
      const notion = { inbox: new FakeOptions(), cards: new FakeOptions() };
      const result = await editTaxonomy(store, notion, { kind: "addCategory", name: "寵物", hint: "貓狗", before: "生活與其他" }, "admin");
      expect(result).toMatchObject({ done: true, message: "新增了分類「寵物」。" });
      expect(notion.inbox.added).toEqual([["分類", ["寵物"]]]);
      expect(notion.cards.added).toEqual([["分類", ["寵物"]]]);
      expect(store.current().categories.slice(-2).map((c) => c.name)).toEqual(["寵物", "生活與其他"]);
      expect(result.view.usage).toEqual({ categoryOptions: DEFAULT_TAXONOMY.categories.length + 2, tagOptions: 33, limit: 100 });
      expect(store.history()[0].source).toBe("admin");
    });
  });

  it("新增標籤：只在卡片資料庫加；沒有設定卡片資料庫時直接存", async () => {
    await inbox(async (_i, state) => {
      const store = new TaxonomyStore(state.storage.sql, () => 1);
      const notion = { inbox: new FakeOptions(), cards: new FakeOptions() };
      await editTaxonomy(store, notion, { kind: "addTag", name: "Cursor", guide: "", group: "工具與平台" }, "admin");
      expect(notion.inbox.added).toEqual([]);
      expect(notion.cards.added).toEqual([["標籤", ["Cursor"]]]);
      const none = await editTaxonomy(store, { inbox: new FakeOptions(), cards: null }, { kind: "addTag", name: "寵物", guide: "", group: "生活" }, "admin");
      expect(none.done).toBe(true);
    });
  });

  it("Notion 失敗時不存，分類樹不變，回覆說明", async () => {
    await inbox(async (_i, state) => {
      const store = new TaxonomyStore(state.storage.sql, () => 1);
      const notion = { inbox: new FakeOptions(), cards: new FakeOptions() };
      notion.cards.fail = true;
      const result = await editTaxonomy(store, notion, { kind: "addCategory", name: "寵物", hint: "" }, "admin");
      expect(result).toMatchObject({ done: false, message: "Notion 的選項沒有改成功，分類樹沒有改；請稍後再試" });
      expect(store.currentVersion()).toBeNull();
    });
  });

  it("改說明不動 Notion；檢查沒過時不動 Notion 也不存", async () => {
    await inbox(async (_i, state) => {
      const store = new TaxonomyStore(state.storage.sql, () => 1);
      const notion = { inbox: new FakeOptions(), cards: new FakeOptions() };
      expect((await editTaxonomy(store, notion, { kind: "editCategory", name: "VTuber", hint: "新的說明" }, "admin")).done).toBe(true);
      const dup = await editTaxonomy(store, notion, { kind: "addCategory", name: "vtuber", hint: "" }, "admin");
      expect(dup).toMatchObject({ done: false, message: "已經有分類「vtuber」" });
      expect(notion.inbox.added).toEqual([]);
      expect(store.current().categories.find((c) => c.name === "VTuber")!.hint).toBe("新的說明");
    });
  });

  it("等 Notion 的期間分類樹被改過：存之前用最新的分類樹再套用，不蓋掉別的修改", async () => {
    await inbox(async (_i, state) => {
      const store = new TaxonomyStore(state.storage.sql, () => 1);
      const slow = new FakeOptions();
      const notion = { inbox: { addOptions: async (p: string, n: readonly string[]) => {
        // 這時另一個修改先存了
        await editTaxonomy(store, { inbox: new FakeOptions(), cards: null }, { kind: "editTag", name: "Claude", guide: "改過" }, "admin");
        return slow.addOptions(p, n);
      } }, cards: null };
      await editTaxonomy(store, notion, { kind: "addCategory", name: "寵物", hint: "" }, "admin");
      const now = store.current();
      expect(now.categories.at(-1)!.name).toBe("寵物");
      expect(now.tagGroups[0].tags[0].guide).toBe("改過");
    });
  });
});

const TOKEN = "123456:fake-token-for-taxonomy-test";
const OWNER = 42;
const encoder = new TextEncoder();
async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
}
async function initData(): Promise<string> {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: OWNER, first_name: "Owner" }) };
  const check = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = [...await hmac(await hmac("WebAppData", TOKEN), check)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new URLSearchParams({ ...fields, hash }).toString();
}

describe("countLabels", () => {
  it("算每個分類與標籤的卡片張數；同一張卡片重複的標籤只算一次；沒有分類的不算", () => {
    expect(countLabels([{ category: "A", tags: ["x", "y"] }, { category: "A", tags: ["x", "x"] }, { category: "", tags: [] }], 9))
      .toEqual({ cards: 3, categories: { A: 2 }, tags: { x: 2, y: 1 }, at: 9 });
  });
});

describe("管理畫面：分類樹的路由", () => {
  const testEnv = () => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER) }) as typeof env;
  const url = "https://gleaner.test/app/api/taxonomy";
  const call = async (method: "GET" | "POST" | "PUT", body?: unknown, owner = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (owner) headers[INIT_DATA_HEADER] = await initData();
    return (await handleMiniApp(new Request(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      testEnv(), new URL(url)))!;
  };

  it("不是擁有者回 401；PUT 回 405；格式不對回 400", async () => {
    expect((await call("GET", undefined, false)).status).toBe(401);
    expect((await call("PUT", {})).status).toBe(405);
    for (const bad of [{ kind: "rename", name: "A" }, { kind: "addCategory", name: "A" }, { kind: "addTag", name: "A", guide: "" },
      { kind: "editTag", name: "", guide: "" }, { kind: "addCategory", name: "字".repeat(41), hint: "" }]) {
      expect((await call("POST", bad)).status).toBe(400);
    }
  });

  it("GET 回目前的分類樹與用量；POST 改說明後 GET 讀到新的", async () => {
    const before = await (await call("GET")).json() as { ok: boolean; page: TaxonomyPage };
    expect(before.ok).toBe(true);
    expect(before.page.view.usage.limit).toBe(100);
    // 還沒匯出過卡片：張數是 null（畫面顯示「—」）；沒有 Notion 不一致的事項。
    expect(before.page).toMatchObject({ counts: null, progress: null, notes: [] });
    const post = await (await call("POST", { kind: "editTag", name: "Claude", guide: "路由測試" })).json() as { result: TaxonomyActionResult };
    expect(post.result).toMatchObject({ done: true, message: "改了標籤的說明「Claude」。" });
    const after = await (await call("GET")).json() as { page: TaxonomyPage };
    expect(after.page.view.taxonomy.tagGroups[0].tags[0].guide).toBe("路由測試");
    expect(after.page.view.version).not.toBeNull();
  });

  it("全部復原（2c）：job 要是正整數；找不到時回原因；GET 附上改名、合併、刪除的紀錄", async () => {
    for (const bad of [{ kind: "undo" }, { kind: "undo", job: 0 }, { kind: "undo", job: "1" }]) {
      expect((await call("POST", bad)).status).toBe(400);
    }
    const undo = await (await call("POST", { kind: "undo", job: 999 })).json() as { result: TaxonomyActionResult };
    expect(undo.result).toMatchObject({ done: false, message: "找不到這個修改" });
    const got = await (await call("GET")).json() as { page: TaxonomyPage };
    expect(got.page).toMatchObject({ progress: null, recent: [] });
  });

  it("自動建議（第 5 步）：id 與動作要合格；找不到時回原因；GET 附上待處理與累積中的建議", async () => {
    for (const bad of [{ kind: "suggestion", id: 1 }, { kind: "suggestion", id: 0, action: "add" }, { kind: "suggestion", id: 1, action: "drop" },
      { kind: "suggestion", id: 1, action: "add", name: "字".repeat(41) }]) {
      expect((await call("POST", bad)).status).toBe(400);
    }
    const res = await (await call("POST", { kind: "suggestion", id: 999, action: "cancel" })).json() as { result: TaxonomyActionResult };
    expect(res.result).toMatchObject({ done: false, message: "找不到這個建議" });
    const got = await (await call("GET")).json() as { page: TaxonomyPage };
    expect(got.page.suggestions).toEqual({ ready: [], accumulating: [] });
  });
});
