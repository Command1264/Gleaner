// 卡片的完整副本（ADR 0011 第 2 步之 1，#308）：VaultDO 用假的 Notion 與 R2，在本機 workerd 執行。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/http.ts";
import { COPY_CALLS, COPY_KEEP_SECONDS, COPY_MAX_ATTEMPTS } from "../src/card-store.ts";
import { type CardCopy, copyBlock, copyProps } from "../src/core/card-copy.ts";
import { MASS_DELETE_MIN, type VaultDO } from "../src/vault-do.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";

const t = (text: string, more: Record<string, unknown> = {}) => ({ plain_text: text, annotations: { bold: false, color: "default" }, ...more });
const para = (id: string, text: string) => ({ id, type: "paragraph", has_children: false, paragraph: { rich_text: [t(text)], color: "default" } });
type Block = { id: string; type: string; has_children?: boolean; [k: string]: unknown };

/** 假的卡片資料庫：children 是「頁面或區塊 ID → 子區塊」，一頁最多 pageSize 個，和 Notion 一樣要用 cursor 接著讀。 */
class FakeNotion {
  token = "fake";
  pages = new Map<string, { edited: string; properties: Record<string, unknown> }>();
  children = new Map<string, Block[]>();
  calls: string[] = [];
  pageSize = 100;
  fail: ((path: string) => Error | null) | null = null;
  private hit(path: string): void {
    this.calls.push(path);
    const error = this.fail?.(path);
    if (error) throw error;
  }
  add(id: string, title: string, blocks: Block[] = [para(`${id}-p`, `${title} 的摘要`)]): void {
    this.pages.set(id, { edited: "2026-11-30T00:00:00.000Z", properties: {
      Name: { type: "title", title: [t(title)] }, 分類: { type: "select", select: { id: "x", name: "生活與其他", color: "red" } },
      建議: { type: "select", select: { name: "不適用" } }, 標籤: { type: "multi_select", multi_select: [{ name: "MCP" }, { name: "Prompt" }] },
      來源Key: { type: "rich_text", rich_text: [t(`key-${id}`)] }, 建立日期: { type: "date", date: { start: "2026-11-30" } } } });
    this.children.set(id, blocks);
  }
  async listCards() { return [...this.pages].map(([id, p]) => ({ id, edited: p.edited })); }
  async page(id: string) {
    this.hit(`page:${id}`);
    const p = this.pages.get(id);
    return p ? { properties: p.properties, last_edited_time: p.edited, created_time: "2026-11-30T07:53:04.000Z" } : null;
  }
  /** 匯出用：不讀收合區塊（和正式的 blocks 一樣）。 */
  async blocks(id: string) { return { blocks: (this.children.get(id) ?? []).map((b) => ({ ...b, children: [] })), truncated: false }; }
  async childrenPage(id: string, cursor: string | null) {
    this.hit(`children:${id}`);
    const all = this.children.get(id) ?? [];
    const from = Number(cursor ?? 0);
    const next = from + this.pageSize;
    return { blocks: all.slice(from, next), next: next < all.length ? String(next) : null };
  }
}

const NOW = 1_800_000_000;
interface Ctx { vault: VaultDO; notion: FakeNotion; tick: (seconds: number) => void; alarms: (max?: number) => Promise<number>;
  copy: (id: string) => CardCopy | null; row: (id: string) => { stored_at: number; deleted_at: number | null } | undefined; alarmAt: () => Promise<number | null> }
let counter = 0;
async function setup(fn: (ctx: Ctx) => Promise<void>, on = true): Promise<void> {
  const cipher = vaultCipher(await deriveVaultKey("test-password-not-real"));
  const stub = env.VAULT.get(env.VAULT.idFromName(`card-store-${counter++}`));
  await runInDurableObject(stub, async (vault, state) => {
    let now = NOW;
    const notion = new FakeNotion();
    const objects = new Map<string, Uint8Array>();
    const bucket = { put: async (k: string, v: Uint8Array) => { objects.set(k, v); }, delete: async (k: string | string[]) => { for (const x of [k].flat()) objects.delete(x); } };
    Object.assign(vault, { missing: [], cipher, base: "gleaner-test", bucket, notion, clock: () => now, inbox: null });
    vault.setMeta("notes_done", 1);
    if (on) await vault.applySettings({ GLEANER_CARD_STORE: { value: "1", env: "" } });
    /** 一直執行 alarm 到沒有事做（沒有排下一次，或下一次在 60 秒以後）。 */
    const alarms = async (max = 400) => {
      for (let i = 0; i < max; i++) {
        await state.storage.deleteAlarm();
        await vault.alarm();
        const at = await state.storage.getAlarm();
        if (at === null || at / 1000 > now + 60) return i + 1;
        now = Math.max(now, at / 1000);
      }
      throw new Error("alarm loop did not finish");
    };
    const row = (id: string) => vault.sql.exec<{ data: string; stored_at: number; deleted_at: number | null }>("SELECT * FROM card_copies WHERE page_id = ?", id).toArray()[0];
    await fn({ vault, notion, alarms, row, tick: (s) => { now += s; }, alarmAt: () => state.storage.getAlarm(),
      copy: (id) => { const r = row(id); return r ? JSON.parse(r.data) as CardCopy : null; } });
    await state.storage.deleteAlarm();
  });
}

describe("完整副本的格式", () => {
  it("欄位只留值；文字保留連結與樣式", () => {
    expect(copyProps({
      Name: { id: "title", type: "title", title: [t("標題")] },
      分類: { type: "select", select: { id: "a", name: "前端", color: "red" } },
      標籤: { type: "multi_select", multi_select: [{ name: "MCP" }] },
      分類信心: { type: "number", number: 0.9 },
      空的: { type: "select", select: null },
      可能同主題: { type: "relation", relation: [{ id: "r1" }], has_more: false },
    })).toEqual({
      Name: { type: "title", value: [{ text: "標題" }] }, 分類: { type: "select", value: "前端" }, 標籤: { type: "multi_select", value: ["MCP"] },
      分類信心: { type: "number", value: 0.9 }, 空的: { type: "select", value: null }, 可能同主題: { type: "relation", value: [{ id: "r1" }] },
    });
    expect(copyBlock({ id: "b", type: "bulleted_list_item", bulleted_list_item: { color: "default",
      rich_text: [t("連結", { href: "https://example.com", annotations: { bold: true, code: false, color: "default" } })] } }))
      .toEqual({ id: "b", type: "bulleted_list_item", text: [{ text: "連結", href: "https://example.com", style: { bold: true } }] });
  });

  it("圖片不留會過期的下載網址；外部網址、說明與其他設定照留", () => {
    expect(copyBlock({ id: "i", type: "image", image: { type: "file", file: { url: "https://signed.example/secret", expiry_time: "x" }, caption: [t("說明")] } }))
      .toEqual({ id: "i", type: "image", caption: [{ text: "說明" }], data: { type: "file" } });
    expect(copyBlock({ id: "e", type: "image", image: { type: "external", external: { url: "https://example.com/a.png" } } }))
      .toEqual({ id: "e", type: "image", data: { type: "external", external: { url: "https://example.com/a.png" } } });
    expect(copyBlock({ id: "c", type: "code", code: { rich_text: [t("x")], language: "typescript" } }))
      .toEqual({ id: "c", type: "code", text: [{ text: "x" }], data: { language: "typescript" } });
  });
});

describe("VaultDO 存完整的卡片（#308）", () => {
  it("存下欄位、內文、逐字稿與每一層子區塊；匯出的副本不變", async () => {
    await setup(async ({ vault, notion, alarms, copy }) => {
      notion.add("p1", "一", [para("a", "摘要"), { id: "tg", type: "toggle", has_children: true, toggle: { rich_text: [t("逐字稿")] } }]);
      notion.children.set("tg", [para("tg1", "第一句"), { ...para("d1", "第一層"), has_children: true }]);
      // 匯出最多讀 3 層；完整副本不限。
      for (let i = 1; i <= 5; i++) notion.children.set(`d${i}`, [{ ...para(`d${i + 1}`, `第 ${i + 1} 層`), has_children: i < 5 }]);
      await vault.scan();
      await alarms();
      const saved = copy("p1")!;
      expect(saved.props.標籤).toEqual({ type: "multi_select", value: ["MCP", "Prompt"] });
      expect(saved.blocks.map((b) => b.id)).toEqual(["a", "tg"]);
      expect(saved.blocks[1].children!.map((b) => b.id)).toEqual(["tg1", "d1"]);
      expect(JSON.stringify(saved)).toContain("第 6 層");
      expect(vault.cardBody("p1")!.body).not.toContain("第一句");
      expect(vault.stats().copies).toMatchObject({ cards: 1, waiting: 0, failed: 0 });
    });
  });

  it("很長的卡片分好幾步讀完：每步最多讀 COPY_CALLS 次，順序不亂、不截斷", async () => {
    await setup(async ({ vault, notion, alarms, copy }) => {
      notion.pageSize = 2;
      const n = COPY_CALLS * 2 * 3;
      notion.add("p1", "長", Array.from({ length: n }, (_, i) => ({ ...para(`b${i}`, `第 ${i} 段`), has_children: i % 10 === 0 })));
      for (let i = 0; i < n; i += 10) notion.children.set(`b${i}`, [para(`c${i}`, "子")]);
      await vault.scan();
      await alarms();
      expect(copy("p1")!.blocks.map((b) => b.id)).toEqual(Array.from({ length: n }, (_, i) => `b${i}`));
      expect(copy("p1")!.blocks[20].children!.map((b) => b.id)).toEqual(["c20"]);
    });
    await setup(async ({ vault, notion, alarms }) => {
      notion.pageSize = 1;
      notion.add("p1", "長", Array.from({ length: 40 }, (_, i) => para(`b${i}`, "段")));
      await vault.scan();
      let most = 0;
      const step = vault.store.step.bind(vault.store);
      vault.store.step = async (now) => { const before = notion.calls.length; const more = await step(now); most = Math.max(most, notion.calls.length - before); return more; };
      await alarms();
      expect(most).toBe(COPY_CALLS);
    });
  });

  it("預設關著：不讀也不存。打開後補存已經匯出的卡片；關掉就停，重開再補期間改過與刪掉的", async () => {
    await setup(async ({ vault, notion, alarms, copy, row, tick, alarmAt }) => {
      for (const id of ["p1", "p2", "p3"]) notion.add(id, id);
      await vault.scan();
      await alarms();
      expect(copy("p1")).toBeNull();
      expect(vault.stats().copies).toBeNull();

      const on = { GLEANER_CARD_STORE: { value: "1", env: "" } };
      await vault.applySettings(on);
      expect(await alarmAt()).not.toBeNull(); // 不等下一次定時掃描
      await alarms();
      expect(vault.stats().copies).toMatchObject({ cards: 3, waiting: 0, failed: 0 });

      await vault.applySettings({ GLEANER_CARD_STORE: { value: "0", env: "" } });
      notion.pages.get("p1")!.edited = "2027-01-20T00:00:00.000Z";
      notion.children.set("p1", [para("new", "改過")]);
      notion.pages.delete("p2");
      tick(3600);
      await vault.scan();
      await alarms();
      expect(copy("p1")!.blocks[0].id).toBe("p1-p");

      await vault.applySettings(on);
      await alarms();
      expect(copy("p1")!.blocks[0].id).toBe("new");
      expect(row("p2")!.deleted_at).not.toBeNull();
    }, false);
  });

  it("回退到沒有這個功能的版本期間改過或刪掉的卡片，升級回來後一天內補上；沒改的不重讀", async () => {
    await setup(async ({ vault, notion, alarms, copy, row, tick }) => {
      for (const id of ["p1", "p2", "p3"]) notion.add(id, id);
      await vault.scan();
      await alarms();
      // 舊版本照常匯出，但不會排入副本、也不會記刪除。
      const { enqueue, markDeleted, step } = vault.store;
      Object.assign(vault.store, { enqueue: () => {}, markDeleted: () => {}, step: async () => false });
      // 編輯時間要早於現在（2027-01-15）：不然匯出會自己重讀這張，測不到核對。
      notion.pages.get("p1")!.edited = "2027-01-10T00:00:00.000Z";
      notion.children.set("p1", [para("new", "改過")]);
      notion.pages.delete("p2");
      tick(3600);
      await vault.scan();
      await alarms();
      Object.assign(vault.store, { enqueue, markDeleted, step });
      tick(86400);
      const before = notion.calls.length;
      await vault.scan();
      await alarms();
      expect(copy("p1")!.blocks[0].id).toBe("new");
      expect(row("p2")!.deleted_at).not.toBeNull();
      expect(notion.calls.slice(before)).toEqual(["page:p1", "children:p1"]);
    });
  });

  it("換卡片資料庫後一直掃描不到卡片：副本過了 30 天也不清除", async () => {
    await setup(async ({ vault, notion, alarms, row, tick }) => {
      notion.add("p1", "一");
      await vault.scan();
      await alarms();
      vault.fingerprintSource = "changed";
      notion.pages.clear();
      await vault.scan();
      await alarms();
      tick(COPY_KEEP_SECONDS + 2 * 86400);
      await vault.scan();
      await alarms();
      expect(row("p1")).toBeDefined();
    });
  });

  it("設定重送（值沒變）不會重新補存", async () => {
    await setup(async ({ vault, notion, alarms }) => {
      notion.add("p1", "一");
      await vault.scan();
      await alarms();
      const before = notion.calls.length;
      await vault.applySettings({ GLEANER_CARD_STORE: { value: "1", env: "" }, GLEANER_CLASSIFY: { value: "0", env: "" } });
      await alarms();
      expect(notion.calls.length).toBe(before);
    });
  });

  it("卡片改過就重新存；讀到一半又改時從頭讀，不會混到舊內容", async () => {
    await setup(async ({ vault, notion, alarms, copy, tick }) => {
      notion.pageSize = 1;
      notion.add("p1", "一", Array.from({ length: COPY_CALLS * 2 }, (_, i) => para(`old${i}`, "舊")));
      await vault.scan();
      await alarms();
      // 重新排入，讀第一步後就換內容。
      vault.store.enqueue("p1");
      expect(await vault.store.step(vault.clock())).toBe(true);
      notion.children.set("p1", [para("new0", "新"), para("new1", "新")]);
      notion.pages.get("p1")!.edited = "2027-01-20T00:00:00.000Z";
      tick(3600);
      await vault.scan();
      await alarms();
      expect(copy("p1")!.blocks.map((b) => b.id)).toEqual(["new0", "new1"]);
      expect(copy("p1")!.edited).toBe("2027-01-20T00:00:00.000Z");
    });
  });

  it("讀到一半時還沒讀的子區塊被刪掉：從頭重讀，不會拿舊進度一直失敗", async () => {
    await setup(async ({ notion, vault, alarms, copy, tick }) => {
      const n = COPY_CALLS * 2;
      notion.add("p1", "一", Array.from({ length: n }, (_, i) => ({ ...para(`b${i}`, "段"), has_children: true })));
      for (let i = 0; i < n; i++) notion.children.set(`b${i}`, [para(`c${i}`, "子")]);
      await vault.scan();
      const last = `b${n - 1}`;
      notion.fail = (path) => {
        // 讀到第二步時最後一塊被刪掉：頁面上沒有了，單獨讀它是 404。
        if (path === `children:b${COPY_CALLS}`) notion.children.set("p1", notion.children.get("p1")!.filter((b) => b.id !== last));
        return path === `children:${last}` ? new ApiError("remote_error", 404) : null;
      };
      for (let i = 0; i < 3; i++) { await alarms(); tick(3600); }
      expect(copy("p1")!.blocks.length).toBe(n - 1);
      expect(vault.stats().copies).toMatchObject({ cards: 1, waiting: 0, failed: 0 });
    });
  });

  it("長卡片每次都在後面的段落失敗：一樣試 COPY_MAX_ATTEMPTS 次後停下", async () => {
    await setup(async ({ notion, vault, alarms, tick }) => {
      notion.pageSize = 1;
      notion.add("p1", "一", [...Array.from({ length: COPY_CALLS * 2 }, (_, i) => para(`b${i}`, "段")), { ...para("bad", "壞"), has_children: true }]);
      notion.fail = (path) => (path === "children:bad" ? new ApiError("remote_error", 400) : null);
      await vault.scan();
      for (let i = 0; i < 12; i++) { await alarms(); tick(3600); }
      expect(notion.calls.filter((c) => c === "children:bad").length).toBe(COPY_MAX_ATTEMPTS);
      expect(vault.stats().copies).toMatchObject({ cards: 0, waiting: 0, failed: 1 });
    });
  });

  it("Notion 刪掉的卡片保留 30 天才清除；期間還原的照常更新", async () => {
    await setup(async ({ vault, notion, alarms, copy, row, tick }) => {
      notion.add("p1", "一");
      notion.add("p2", "二");
      await vault.scan();
      await alarms();
      const gone = notion.pages.get("p1")!;
      notion.pages.delete("p1");
      tick(3600);
      await vault.scan();
      await alarms();
      expect(vault.cardBody("p1")).toBeNull();
      expect(copy("p1")).not.toBeNull();
      expect(vault.stats().copies).toMatchObject({ cards: 1, waiting: 0, failed: 0 });

      tick(COPY_KEEP_SECONDS - 7200);
      await alarms();
      expect(row("p1")).toBeDefined();
      notion.pages.set("p1", gone);
      await vault.scan();
      await alarms();
      expect(row("p1")!.deleted_at).toBeNull();

      notion.pages.delete("p2");
      tick(3600);
      await vault.scan();
      await alarms();
      tick(COPY_KEEP_SECONDS + 86400);
      await vault.scan();
      await alarms();
      expect(row("p2")).toBeUndefined();
      expect(row("p1")).toBeDefined();
    });
  });

  it("一次少了很多張（大量刪除保護擋下）時，副本不標成刪除", async () => {
    await setup(async ({ vault, notion, alarms, row, tick }) => {
      for (let i = 0; i < MASS_DELETE_MIN + 1; i++) notion.add(`p${i}`, `${i}`);
      await vault.scan();
      await alarms();
      notion.pages.clear();
      tick(3600);
      await vault.scan();
      await alarms();
      expect(row("p0")!.deleted_at).toBeNull();
    });
  });

  it("換金鑰或 vault 資料夾要重新匯出時，副本不會被清空", async () => {
    await setup(async ({ vault, notion, alarms, row }) => {
      notion.add("p1", "一");
      await vault.scan();
      await alarms();
      vault.fingerprintSource = "changed";
      await vault.checkConfig();
      expect(row("p1")).toBeDefined();
      await vault.scan();
      await alarms();
      expect(row("p1")!.deleted_at).toBeNull();
      expect(vault.stats().copies).toMatchObject({ cards: 1, waiting: 0, failed: 0 });
    });
  });

  it("Notion 暫時不能用：全部一起等，不算卡片失敗、不擋匯出；恢復後補完", async () => {
    await setup(async ({ vault, notion, alarms, tick }) => {
      for (const id of ["p1", "p2", "p3"]) notion.add(id, id);
      notion.fail = (path) => (path.startsWith("children:") ? new ApiError("remote_error", 429, 120) : null);
      await vault.scan();
      await alarms();
      expect(vault.stats()).toMatchObject({ cards: 3, failed: 0, copies: { cards: 0, waiting: 3, failed: 0 } });
      expect(notion.calls.filter((c) => c.startsWith("children:")).length).toBe(1);
      expect(vault.meta("fail_count") ?? "0").toBe("0");
      notion.fail = null;
      tick(130);
      await alarms();
      expect(vault.stats().copies).toMatchObject({ cards: 3, waiting: 0, failed: 0 });
    });
  });

  it("單張卡片一直讀不到：試 COPY_MAX_ATTEMPTS 次後停下、算失敗，其他卡片照常存；卡片改過就再試", async () => {
    await setup(async ({ vault, notion, alarms, tick }) => {
      notion.add("p1", "一");
      notion.add("p2", "二");
      notion.fail = (path) => (path === "children:p1" ? new ApiError("remote_error", 400) : null);
      await vault.scan();
      for (let i = 0; i < 20; i++) { await alarms(); tick(3600); }
      expect(vault.stats().copies).toMatchObject({ cards: 1, waiting: 0, failed: 1 });
      expect(notion.calls.filter((c) => c === "children:p1").length).toBe(COPY_MAX_ATTEMPTS);
      notion.fail = null;
      notion.pages.get("p1")!.edited = "2027-01-20T00:00:00.000Z";
      await vault.scan();
      await alarms();
      expect(vault.stats().copies).toMatchObject({ cards: 2, waiting: 0, failed: 0 });
    });
  });

  it("R2 用量到上限、匯出暫停時，已經匯出的卡片照樣補存", async () => {
    await setup(async ({ vault, notion, alarms }) => {
      notion.add("p1", "一");
      await vault.scan();
      await alarms();
      vault.usagePuts = () => 100_000;
      await vault.applySettings({ GLEANER_CARD_STORE: { value: "1", env: "" } });
      await alarms();
      expect(vault.stats().usage.paused).not.toBeNull();
      expect(vault.stats().copies).toMatchObject({ cards: 1, waiting: 0, failed: 0 });
    }, false);
  });

  it("補存期間不重複回報 /export 的進度", async () => {
    await setup(async ({ vault, notion, alarms }) => {
      let reports = 0;
      vault.inbox = { reportExportProgress: async () => { reports++; } } as unknown as VaultDO["inbox"];
      for (let i = 0; i < 30; i++) notion.add(`p${i}`, `${i}`);
      await vault.scan();
      await alarms();
      await vault.exportNow();
      await alarms();
      const before = reports;
      expect(before).toBeGreaterThan(0);
      await vault.applySettings({ GLEANER_CARD_STORE: { value: "1", env: "" } });
      await alarms();
      expect(vault.stats().copies!.cards).toBe(30);
      expect(reports).toBe(before);
    }, false);
  });

  it("補存舊卡片的資料庫用量：每張寫入固定幾列；750 張時一天的讀取遠低於免費額度", async () => {
    // 照 card-blocks.ts 的一般卡片：來源（有子項目）、摘要、重點、「細節」（有子項目）、收合的逐字稿。
    const nested = (id: string, type: string): Block => ({ id, type, has_children: true, [type]: { rich_text: [t(id)] } });
    const cost = async (n: number): Promise<{ read: number; written: number; calls: number; wakes: number }> => {
      let out = { read: 0, written: 0, calls: 0, wakes: 0 };
      await setup(async ({ vault, notion, alarms }) => {
        for (let i = 0; i < n; i++) {
          const parents = [nested(`s${i}`, "bulleted_list_item"), nested(`d${i}`, "bulleted_list_item"), nested(`t${i}`, "toggle")];
          notion.add(`p${i}`, `${i}`, [parents[0], para(`a${i}`, "摘要"), parents[1], parents[2]]);
          for (const p of parents) notion.children.set(p.id, [para(`${p.id}-1`, "內容"), para(`${p.id}-2`, "內容")]);
        }
        await vault.scan();
        await alarms(2000);
        const before = vault.meter.totals(vault.clock());
        const calls = notion.calls.length;
        await vault.applySettings({ GLEANER_CARD_STORE: { value: "1", env: "" } });
        const wakes = await alarms(2000);
        expect(vault.stats().copies!.cards).toBe(n);
        const after = vault.meter.totals(vault.clock());
        const diff = (key: string) => ((after[key] ?? 0) - (before[key] ?? 0)) / n;
        out = { read: diff("do_rows_read"), written: diff("do_rows_written"), calls: (notion.calls.length - calls) / n, wakes: wakes / n };
      }, false);
      return out;
    };
    const small = await cost(20);
    const large = await cost(80);
    expect(large.calls).toBe(5);
    expect(large.written).toBeLessThan(20);
    // 每次喚醒檢查匯出工作的讀取列數隨卡片總數增加，每張的讀取是線性的：用兩個大小推估 750 張的總量（免費方案每天 500 萬列）。
    const slope = (large.read - small.read) / 60;
    expect((small.read + slope * 730) * 750).toBeLessThan(2_500_000);
  });
});
