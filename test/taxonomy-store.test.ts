// 分類樹的儲存（#133 第 2 步）：InboxDO 的 taxonomy_versions 表。本機 workerd 執行，不連外部服務。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEFAULT_TAXONOMY, type Taxonomy } from "../src/core/taxonomy.ts";
import type { InboxDO } from "../src/inbox-do.ts";

const withNew = (name: string): Taxonomy => ({ ...DEFAULT_TAXONOMY, categories: [...DEFAULT_TAXONOMY.categories, { name, hint: "" }] });
const inbox = <T>(fn: (i: InboxDO, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(env.INBOX.get(env.INBOX.newUniqueId()), fn);

describe("分類樹的儲存", () => {
  it("還沒存過時用預設值，版本是 null、歷史是空的", async () => {
    await inbox((i) => {
      expect(i.taxonomy.current()).toEqual(DEFAULT_TAXONOMY);
      expect(i.taxonomy.currentVersion()).toBeNull();
      expect(i.taxonomy.history()).toEqual([]);
    });
  });

  it("每存一次多一個版本，最新的就是目前使用的；舊版本可以讀回", async () => {
    await inbox((i) => {
      const a = i.taxonomy.save(withNew("新A"), "admin");
      const b = i.taxonomy.save(withNew("新B"), "agent");
      if (!a.ok || !b.ok) throw new Error("save failed");
      expect(i.taxonomy.currentVersion()).toBe(b.id);
      expect(i.taxonomy.current().categories.at(-1)!.name).toBe("新B");
      expect(i.taxonomy.history().map((v) => [v.id, v.source])).toEqual([[b.id, "agent"], [a.id, "admin"]]);
      expect(i.taxonomy.version(a.id)!.categories.at(-1)!.name).toBe("新A");
      expect(i.taxonomy.version(9999)).toBeNull();
    });
  });

  it("沒通過檢查時不存，回傳錯誤；目前的分類樹不變", async () => {
    await inbox((i) => {
      const result = i.taxonomy.save(withNew("壞,名稱"), "admin");
      expect(result).toEqual({ ok: false, errors: ["分類「壞,名稱」的名稱不能有逗號"] });
      expect(i.taxonomy.currentVersion()).toBeNull();
    });
  });

  it("只存需要的欄位", async () => {
    await inbox((i, state) => {
      const extra = { ...withNew("新A"), note: "多的" } as Taxonomy;
      i.taxonomy.save(extra, "admin");
      const [row] = state.storage.sql.exec<{ data: string }>("SELECT data FROM taxonomy_versions").toArray();
      expect(Object.keys(JSON.parse(row.data))).toEqual(["categories", "tagGroups"]);
    });
  });

  it("重新載入後（換一個 TaxonomyStore）仍讀到最新版本；最新一份讀不懂時改用上一份", async () => {
    await inbox(async (i, state) => {
      i.taxonomy.save(withNew("新A"), "admin");
      state.storage.sql.exec("INSERT INTO taxonomy_versions (data, source, at) VALUES ('壞掉', 'admin', 0)");
      const { TaxonomyStore } = await import("../src/inbox/taxonomy.ts");
      const fresh = new TaxonomyStore(state.storage.sql, () => 0);
      expect(fresh.current().categories.at(-1)!.name).toBe("新A");
    });
  });
});
