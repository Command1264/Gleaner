// 匯出到 R2（ADR 0004）：VaultDO 用假的 Notion 卡片資料庫、假的 R2 與真的 RClone Crypt 加密，在本機 workerd 執行。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/http.ts";
import { periodId, resetAt } from "../src/core/usage.ts";
import { FIND_KEEP, SEARCH_FORM_VERSION, searchForm } from "../src/core/find.ts";
import { AUDIT_RANK_CHUNK, CARD_MAX_ATTEMPTS, IMAGE_MAX_ATTEMPTS, vaultConfig } from "../src/vault-do.ts";
import type { VaultDO } from "../src/vault-do.ts";
import { MAX_BLOCK_CALLS, NotionCards } from "../src/notion-cards.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";
import { RENDER_VERSION } from "../src/vault-do.ts";
import { parseFrontmatter } from "./frontmatter.ts";

const t = (text: string) => ({ plain_text: text, annotations: {} });
const props = (title: string, over: Record<string, unknown> = {}) => ({
  Name: { title: [t(title)] },
  分類: { select: { name: "生活與其他" } },
  建議: { select: { name: "不適用" } },
  標籤: { multi_select: [] },
  來源網址: { rich_text: [t("https://example.com/a")] },
  來源Key: { rich_text: [t(`key-${title}`)] },
  建立日期: { date: { start: "2026-11-30" } },
  更新日期: { date: { start: "2026-11-30" } },
  連結狀態: { select: { name: "正常" } },
  Obsidian路徑: { rich_text: [] },
  ...over,
});

interface FakeBlock {
  id: string;
  type: string;
  paragraph?: { rich_text: unknown[] };
  image?: { type: string; file: { url: string } };
  children: unknown[];
}
interface FakePage { id: string; edited: string; properties: Record<string, unknown>; blocks: FakeBlock[] }

class FakeCards {
  token = "fake";
  pages = new Map<string, FakePage>();
  calls = 0;
  failPage = false;
  add(id: string, title: string, { images = [], over = {} }: { images?: string[]; over?: Record<string, unknown> } = {}) {
    this.pages.set(id, { id, edited: "2026-11-30T00:00:00.000Z", properties: props(title, over),
      blocks: [{ id: `${id}-p`, type: "paragraph", paragraph: { rich_text: [t(`${title} 的摘要。`)] }, children: [] },
        ...images.map((b) => ({ id: b, type: "image", image: { type: "file", file: { url: `https://files.example/${b}.png` } }, children: [] }))] });
  }
  edit(id: string, title: string) {
    const p = this.pages.get(id)!;
    p.properties = props(title);
    p.blocks[0].paragraph!.rich_text = [t(`${title} 的摘要。`)];
    p.edited = "2026-12-01T00:00:00.000Z";
  }
  async listCards() { this.calls++; return [...this.pages.values()].map((p) => ({ id: p.id, edited: p.edited })); }
  async page(id: string) {
    this.calls++;
    if (this.failPage) throw new ApiError("remote_error", 500);
    const p = this.pages.get(id);
    return p ? { id, properties: p.properties, last_edited_time: p.edited, created_time: "2026-11-30T07:53:04.000Z", in_trash: false } : null;
  }
  async blocks(id: string) { this.calls++; return { blocks: this.pages.get(id)!.blocks, truncated: false }; }
  async imageUrl(blockId: string) {
    for (const p of this.pages.values()) {
      const b = p.blocks.find((x) => x.id === blockId);
      if (b) return b.image!.file.url;
    }
    return null;
  }
}

class FakeBucket {
  objects = new Map<string, Uint8Array>();
  async put(key: string, bytes: ArrayBuffer | Uint8Array) { this.objects.set(key, new Uint8Array(bytes)); }
  async delete(keys: string | string[]) { for (const k of ([] as string[]).concat(keys)) this.objects.delete(k); }
  async head(key: string) { const o = this.objects.get(key); return o ? { size: o.byteLength } : null; }
}

const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
const imageFetcher = (behavior: { crash?: (url: string) => boolean } = {}) => async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (behavior.crash?.(url)) throw new Error("simulated_cpu_limit");
  return new Response(PNG, { headers: { "content-type": "image/png" } });
};

let counter = 0;
interface Ctx {
  vault: VaultDO;
  notion: FakeCards;
  bucket: FakeBucket;
  read: (base?: string) => Promise<Record<string, Uint8Array>>;
  text: (bytes: Uint8Array) => string;
  run: (max?: number) => Promise<number>;
  alarmAt: () => Promise<number | null>;
  /** 平台執行 alarm 時會先拿掉它；測試直接呼叫 alarm() 時要自己拿掉。 */
  clearAlarm: () => Promise<void>;
}
async function setup<R = void>(fn: (ctx: Ctx) => Promise<R>): Promise<R> {
  const key = await deriveVaultKey("test-password-not-real");
  const stub = env.VAULT.get(env.VAULT.idFromName(`vault-test-${counter++}`));
  return runInDurableObject(stub, async (vault, state) => {
    const notion = new FakeCards();
    const bucket = new FakeBucket();
    Object.assign(vault, { missing: [], cipher: vaultCipher(key), base: "gleaner-test", bucket, notion, fetcher: imageFetcher(),
      clock: () => 1800000000 });
    vault.setMeta("notes_done", 1); // 分類筆記另外測
    await vault.checkConfig();
    vault.setMeta("scan_due", 0);
    const cipher = vaultCipher(key)!;
    const read = async (base = "gleaner-test") => {
      const files: Record<string, Uint8Array> = {};
      for (const [k, v] of bucket.objects) {
        if (!k.startsWith(`${base}/`)) continue;
        files[await cipher.decryptName(k.slice(base.length + 1))] = await cipher.decryptData(v);
      }
      return files;
    };
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const run = async (max = 50) => {
      for (let i = 0; i < max; i++) if (!(await vault.step())) return i;
      throw new Error("step loop did not finish");
    };
    const alarmAt = () => state.storage.getAlarm();
    return fn({ vault, notion, bucket, read, text, run, alarmAt, clearAlarm: () => state.storage.deleteAlarm() });
  });
}

describe("vaultConfig", () => {
  it("缺 bucket、卡片資料庫、vault 資料夾或金鑰就停用，不改用明文", () => {
    expect(vaultConfig({}).missing).toEqual(["VAULT_BUCKET", "NOTION_CARDS_DATA_SOURCE_ID", "GLEANER_VAULT_BASE", "GLEANER_VAULT_KEY"]);
    expect(vaultConfig({ VAULT_BUCKET: {} as R2Bucket, NOTION_CARDS_DATA_SOURCE_ID: "x", GLEANER_VAULT_BASE: "Gleaner",
      GLEANER_VAULT_KEY: "not-a-key" }).missing).toEqual(["GLEANER_VAULT_KEY"]);
  });
});

describe("VaultDO 自己判斷用量熔斷（#39）", () => {
  it("InboxDO 閒置時，合計用量到 95% 也會停止匯出、排到重置時間", async () => {
    await setup(async ({ vault, notion, bucket, alarmAt }) => {
      notion.add("p1", "一");
      await vault.scan();
      const now = vault.clock();
      // InboxDO 上次回報 450 萬列，這邊自己讀了 30 萬列：合計 96%。
      vault.exchangeUsage({ do_rows_read: 4_500_000 });
      vault.sql.exec(`INSERT INTO usage (period, metric, amount) VALUES (?, 'do_rows_read', 300000)
        ON CONFLICT(period, metric) DO UPDATE SET amount = excluded.amount`, periodId("day", now));
      await vault.alarm();
      expect(bucket.objects.size).toBe(0);
      expect(await alarmAt()).toBe(resetAt("day", now) * 1000);
    });
  });
});

describe("匯出暫停時的圖片（#48）", () => {
  it("寫圖片時剛好到上限：圖片回到等待，不算失敗一次", async () => {
    await setup(async ({ vault, notion, run }) => {
      notion.add("p1", "一", { images: ["b1"] });
      await vault.scan();
      await vault.step(); // 掃描
      await vault.step(); // 卡片
      vault.sql.exec("UPDATE vault_cards SET bytes = ? WHERE r2_key IS NOT NULL", 8_000_000_000 - 1); // 再寫任何東西就會超過儲存上限
      vault.clock = () => 1800000000 + 601; // 已存大小每 10 分鐘重算一次：過了這段時間才讀得到上面改的值
      await vault.step(); // 圖片：寫 R2 前發現會超過上限
      expect(vault.sql.exec("SELECT state, attempts FROM vault_images WHERE block_id = 'b1'").one())
        .toEqual({ state: "pending", attempts: 0 });
      void run;
    });
  });
});

/** 模擬部署了另一個 Worker 版本（升級或回退）：比對文字與小節會完整檢查一次。 */
const deployed = (vault: VaultDO, id: string): void => {
  Object.assign(vault, { baseEnv: { ...env, CF_VERSION_METADATA: { id, tag: "", timestamp: "" } } });
};

describe("VaultDO 讀取列數（#37）", () => {
  // 一步匯出實際讀了幾列：結算進 usage 表之後，從表裡讀 do_rows_read 的差。
  const usageRead = (vault: VaultDO): number => {
    vault.meter.flush(vault.clock());
    return vault.sql.exec("SELECT coalesce(sum(amount), 0) AS n FROM usage WHERE metric = 'do_rows_read'").one().n as number;
  };
  const rowsReadByOneStep = (total: number) => setup(async ({ vault, notion }) => {
    for (let i = 0; i < total; i++) {
      vault.sql.exec(`INSERT INTO vault_cards (page_id, path, r2_key, state, bytes) VALUES (?, ?, 'k', 'done', 100)`,
        `old-${i}`, `Gleaner/卡片/舊卡片 ${i}.md`);
      vault.sql.exec(`INSERT INTO vault_images (block_id, page_id, n, stem, file, r2_key, state, bytes)
        VALUES (?, ?, 1, 's', 'f', 'k', 'done', 100)`, `img-${i}`, `old-${i}`);
    }
    notion.add("new", "新卡片");
    vault.sql.exec("INSERT INTO vault_cards (page_id, path, state) VALUES ('new', 'pending:new', 'pending')");
    vault.storedBytes(); // 已存大小的加總（要讀全部的列）每 10 分鐘才算一次，不算在這一步
    const before = usageRead(vault);
    await vault.step();
    return usageRead(vault) - before;
  });

  it("卡片與圖片多一倍，匯出一步讀的列數不跟著增加", async () => {
    const small = await rowsReadByOneStep(1000);
    const large = await rowsReadByOneStep(2000);
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(small + 20);
  });
});

describe("VaultDO 匯出", () => {
  it("新卡片：加密寫進 R2，檔名與內容都解得開；frontmatter 來自 Notion 欄位", async () => {
    await setup(async ({ vault, notion, read, text, run }) => {
      notion.add("p1", "Von Miller 宣布加盟");
      await vault.scan();
      await run();
      const files = await read();
      const md = text(files["Gleaner/卡片/Von Miller 宣布加盟.md"]);
      expect(parseFrontmatter(md)).toMatchObject({ 分類: "生活與其他", 來源Key: ["key-Von Miller 宣布加盟"], notion: "p1" });
      // 建立時間用頁面自己的建立時間（有秒數），依設定的時區（Notion 的日期欄位會捨去秒數）。
      expect(parseFrontmatter(md)).toMatchObject({ 建立: "2026-11-30T15:53:04" });
      expect(md).toContain("Von Miller 宣布加盟 的摘要。");
      expect(vault.stats()).toMatchObject({ cards: 1, pending: 0, degraded: 0 });
    });
  });

  it("每個分類與標籤用了幾張卡片（#133 第 3 步）：只算已匯出的卡片；還沒掃描過時 at 是 null", async () => {
    await setup(async ({ vault, notion, run }) => {
      expect(vault.labelCounts()).toEqual({ cards: 0, categories: {}, tags: {}, at: null });
      notion.add("p1", "甲", { over: { 標籤: { multi_select: [{ name: "Claude" }] } } });
      notion.add("p2", "乙", { over: { 分類: { select: { name: "VTuber" } }, 標籤: { multi_select: [{ name: "Claude" }, { name: "Grok" }] } } });
      await vault.scan();
      await run();
      expect(vault.labelCounts()).toMatchObject({ cards: 2, categories: { 生活與其他: 1, VTuber: 1 }, tags: { Claude: 2, Grok: 1 },
        at: expect.any(Number) });
    });
  });

  it("改標題不改檔名；沒改過的卡片下次掃描不重寫", async () => {
    await setup(async ({ vault, notion, bucket, read, text, run }) => {
      notion.add("p1", "舊標題");
      await vault.scan(); await run();
      const before = notion.calls;
      await vault.scan(); await run();
      expect(notion.calls - before).toBe(1); // 只有列出卡片
      notion.edit("p1", "新標題");
      await vault.scan(); await run();
      const files = await read();
      expect(Object.keys(files)).toEqual(["Gleaner/卡片/舊標題.md"]);
      expect(text(files["Gleaner/卡片/舊標題.md"])).toContain("新標題 的摘要。");
      expect(bucket.objects.size).toBe(1);
    });
  });

  it("用整理工具寫的 Obsidian路徑；同名卡片加日期", async () => {
    await setup(async ({ vault, notion, read, run }) => {
      notion.add("p1", "同名", { over: { Obsidian路徑: { rich_text: [t("Gleaner/卡片/指定路徑")] } } });
      notion.add("p2", "同名");
      notion.add("p3", "同名");
      await vault.scan(); await run();
      expect(Object.keys(await read()).sort()).toEqual(
        ["Gleaner/卡片/同名 2026-11-30.md", "Gleaner/卡片/同名.md", "Gleaner/卡片/指定路徑.md"]);
    });
  });

  it("卡片進垃圾桶（不在列表裡）就刪除 R2 上的卡片與圖片", async () => {
    await setup(async ({ vault, notion, bucket, run }) => {
      notion.add("p1", "要刪的", { images: ["img1"] });
      notion.add("p2", "留下的");
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(3);
      notion.pages.delete("p1");
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(1);
      expect(vault.stats().cards).toBe(1);
    });
  });

  it("圖片：加密寫進附件資料夾，卡片嵌入圖片", async () => {
    await setup(async ({ vault, notion, read, text, run }) => {
      notion.add("p1", "有圖", { images: ["img1"] });
      await vault.scan(); await run();
      const files = await read();
      expect([...files["Gleaner/附件/有圖-1.png"]]).toEqual([...PNG]);
      expect(text(files["Gleaner/卡片/有圖.md"])).toContain("![[Gleaner/附件/有圖-1.png]]");
    });
  });

  it("圖片處理到一半被中止（CPU 超限）：算失敗，3 次後降級成只在 Notion；隔天重試，/export 立即重試並補齊", async () => {
    await setup(async ({ vault, notion, read, text, run }) => {
      notion.add("p1", "大圖", { images: ["big"] });
      await vault.scan();
      // 模擬 Cloudflare 在加密途中中止：狀態停在 working，接著的執行才發現。
      vault.fetcher = async () => { throw new Error("unreachable"); };
      const realPut = vault.put.bind(vault);
      vault.put = async (path, bytes) => {
        if (path.includes("附件")) throw Object.assign(new Error("killed"), { killed: true });
        return realPut(path, bytes);
      };
      vault.fetcher = imageFetcher();
      for (let i = 0; i < 20; i++) {
        try {
          if (!(await vault.step())) break;
        } catch (error) {
          if (!(error as { killed?: boolean }).killed) throw error; // 被「中止」的那次執行：狀態留在 working
        }
      }
      const row = vault.sql.exec("SELECT state, attempts FROM vault_images WHERE block_id = 'big'").one();
      expect(row).toEqual({ state: "degraded", attempts: IMAGE_MAX_ATTEMPTS });
      expect(text((await read())["Gleaner/卡片/大圖.md"])).toContain("（這張圖只在 Notion 卡片頁）");
      expect(vault.stats().degraded).toBe(1);

      // 升級 Workers Paid 之後：/export 立即重試，成功就補上圖片並重寫卡片。
      vault.put = realPut;
      const result = await vault.exportNow();
      expect(result.retriedImages).toBe(1);
      await run();
      const files = await read();
      expect(files["Gleaner/附件/大圖-1.png"]).toBeDefined();
      expect(text(files["Gleaner/卡片/大圖.md"])).toContain("![[Gleaner/附件/大圖-1.png]]");
      expect(vault.stats().degraded).toBe(0);
    });
  });

  it("降級超過一天的圖片，下次掃描自動重試一次", async () => {
    await setup(async ({ vault, notion, run }) => {
      notion.add("p1", "圖", { images: ["img"] });
      await vault.scan(); await run();
      vault.sql.exec("UPDATE vault_images SET state = 'degraded', attempts = 3, last_at = ?", vault.clock() - 2 * 86400);
      await vault.scan(); await run();
      expect(vault.sql.exec("SELECT state FROM vault_images").one().state).toBe("done");
    });
  });

  it("卡片上的圖片被拿掉時，刪掉 R2 上的那張圖", async () => {
    await setup(async ({ vault, notion, bucket, run }) => {
      notion.add("p1", "圖", { images: ["a", "b"] });
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(3);
      const page = notion.pages.get("p1")!;
      page.blocks = page.blocks.filter((b) => b.id !== "b");
      page.edited = "2026-12-01T00:00:00.000Z";
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(2);
    });
  });

  it("Notion 讀取失敗時退避重試，不寫半張卡片；欄位不完整的卡片先不匯出", async () => {
    await setup(async ({ vault, notion, bucket }) => {
      notion.add("p1", "壞");
      notion.add("p2", "沒分類", { over: { 分類: { select: null } } });
      await vault.scan();
      notion.failPage = true;
      await vault.step(); // 掃描
      await expect(vault.step()).rejects.toThrow();
      expect(bucket.objects.size).toBe(0);
      expect(vault.sql.exec("SELECT attempts FROM vault_cards WHERE page_id = 'p1'").one().attempts).toBe(1);
      notion.failPage = false;
      vault.sql.exec("UPDATE vault_cards SET next_at = 0");
      while (await vault.step()) vault.sql.exec("UPDATE vault_cards SET next_at = 0");
      expect(vault.sql.exec("SELECT state FROM vault_cards WHERE page_id = 'p2'").one().state).toBe("incomplete");
      expect(bucket.objects.size).toBe(1);
    });
  });

  it("舊版建立的分類筆記從 R2 刪掉；妳在 Obsidian 改過（大小不同）的保留", async () => {
    await setup(async ({ vault, bucket, run }) => {
      const notes: Array<[string, string]> = [["Gleaner/分類/前端與設計.md", "前端。\n"], ["Gleaner/分類/Gleaner 分類樹.md", "總覽。\n"]];
      for (const [path, body] of notes) {
        const { key, size } = await vault.put(path, new TextEncoder().encode(body));
        vault.sql.exec("INSERT INTO vault_notes (path, r2_key, bytes) VALUES (?, ?, ?)", path, key, size);
      }
      const key = (path: string) => vault.sql.exec<{ r2_key: string }>("SELECT r2_key FROM vault_notes WHERE path = ?", path).one().r2_key;
      const [untouched, edited] = [key(notes[0][0]), key(notes[1][0])];
      bucket.objects.set(edited, new Uint8Array(500));
      vault.setMeta("render_version", "1");
      await vault.checkConfig();
      await run();
      expect(bucket.objects.has(untouched)).toBe(false);
      expect(bucket.objects.has(edited)).toBe(true);
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_notes").one().n).toBe(0);
      expect(vault.meta("notes_done")).toBe("1");
    });
  });

  it("可能同主題的卡片在內文連到它的 Obsidian 檔案；還沒匯出的不連", async () => {
    await setup(async ({ vault, notion, read, text, run }) => {
      notion.add("p1", "甲卡片");
      notion.add("p2", "乙卡片", { over: { 可能同主題: { type: "relation", relation: [{ id: "p1" }, { id: "p9" }] } } });
      await vault.scan(); await run();
      const md = text((await read())["Gleaner/卡片/乙卡片.md"]);
      expect(md).toContain("- [[Gleaner/卡片/甲卡片]]");
      expect(md).not.toContain("p9");
    });
  });

  it("匯出格式升級：已匯出的卡片重新讀 Notion 並重寫（路徑不變）", async () => {
    await setup(async ({ vault, notion, read, text, run }) => {
      notion.add("p1", "甲卡片");
      await vault.scan(); await run();
      expect(vault.meta("render_version")).toBe(RENDER_VERSION);
      notion.pages.get("p1")!.properties.標籤 = { multi_select: [{ name: "Prompt" }] }; // Notion 沒有標成改過
      vault.setMeta("render_version", "1");
      const before = notion.calls;
      await vault.checkConfig();
      await run();
      expect(notion.calls - before).toBe(2); // 讀頁面與內文，不重新掃描
      const files = await read();
      expect(Object.keys(files)).toEqual(["Gleaner/卡片/甲卡片.md"]);
      expect(parseFrontmatter(text(files["Gleaner/卡片/甲卡片.md"]))).toMatchObject({ tags: ["Prompt"] });
      expect(vault.meta("render_version")).toBe(RENDER_VERSION);
    });
  });
});

describe("審查回饋（2026-11-30）", () => {
  it("出錯時指數退避，不每秒重試；成功後歸零", async () => {
    await setup(async ({ vault, notion, alarmAt }) => {
      const real = notion.listCards.bind(notion);
      notion.listCards = async () => { throw new ApiError("remote_error", 503); };
      vault.setMeta("scan_due", 1);
      const before = vault.clock();
      await vault.alarm();
      const first = (await alarmAt())! / 1000 - before;
      await vault.alarm();
      const second = (await alarmAt())! / 1000 - before;
      expect(first).toBeGreaterThanOrEqual(4);
      expect(second).toBeGreaterThan(first);
      expect(vault.meta("fail_count")).toBe("2");
      notion.listCards = real;
      await vault.alarm();
      expect(vault.meta("fail_count")).toBe("0");
    });
  });

  it("Notion 要求等待（429 Retry-After）時至少等那麼久", async () => {
    await setup(async ({ vault, notion, alarmAt }) => {
      notion.listCards = async () => { throw new ApiError("remote_error", 429, 120); };
      vault.setMeta("scan_due", 1);
      const before = vault.clock();
      await vault.alarm();
      expect((await alarmAt())! / 1000 - before).toBeGreaterThanOrEqual(119);
    });
  });

  it("換 vault 資料夾（或金鑰、卡片資料庫）時全部重新匯出到新位置", async () => {
    await setup(async ({ vault, notion, read, run }) => {
      notion.add("p1", "卡片", { images: ["img"] });
      vault.setMeta("notes_done", 0);
      await vault.scan(); await run(100);
      vault.base = "Gleaner";
      vault.fingerprintSource = "Gleaner|x|key";
      await vault.checkConfig();
      await run(100);
      const files = await read("Gleaner");
      expect(files["Gleaner/卡片/卡片.md"]).toBeDefined();
      expect(files["Gleaner/附件/卡片-1.png"]).toBeDefined();
      expect(Object.keys(files).filter((k) => k.startsWith("Gleaner/分類/"))).toEqual([]);
    });
  });

  it("換卡片資料庫時從頭匯出新資料庫，舊資料庫的卡片不觸發大量刪除保護（2026-11-30 正式上線）", async () => {
    await setup(async ({ vault, notion, read, run }) => {
      for (let i = 0; i < 7; i++) notion.add(`test${i}`, `測試${i}`);
      await vault.scan(); await run(100);
      // 換成正式卡片資料庫與 Gleaner 資料夾：測試卡片都不在新資料庫裡。
      notion.pages.clear();
      notion.add("prod1", "正式卡片");
      vault.base = "Gleaner";
      vault.fingerprintSource = "Gleaner|prod|key";
      await vault.checkConfig();
      await run(100);
      expect(vault.stats().deleteBlocked).toBe(0);
      expect(Object.keys(await read("Gleaner")).filter((k) => k.includes("卡片/"))).toEqual(["Gleaner/卡片/正式卡片.md"]);
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_cards").one().n).toBe(1);
    });
  });

  it("拿掉圖片後再加新圖：新圖不和舊檔同名，刪舊圖不會刪到新圖", async () => {
    await setup(async ({ vault, notion, read, run }) => {
      notion.add("p1", "圖", { images: ["A", "B"] });
      await vault.scan(); await run();
      const page = notion.pages.get("p1")!;
      page.blocks = page.blocks.filter((b) => b.id !== "A");
      page.blocks.push({ id: "C", type: "image", image: { type: "file", file: { url: "https://files.example/C.png" } }, children: [] });
      page.edited = "2026-12-01T00:00:00.000Z";
      await vault.scan(); await run();
      const names = Object.keys(await read()).filter((k) => k.includes("附件")).sort();
      expect(names).toEqual(["Gleaner/附件/圖-2.png", "Gleaner/附件/圖-3.png"]);
      page.blocks = page.blocks.filter((b) => b.id !== "B");
      page.edited = "2026-12-02T00:00:00.000Z";
      await vault.scan(); await run();
      expect(Object.keys(await read()).filter((k) => k.includes("附件"))).toEqual(["Gleaner/附件/圖-3.png"]);
    });
  });

  it("長標題同名的兩張卡片，圖片不共用檔名", async () => {
    await setup(async ({ vault, notion, read, run }) => {
      const long = "很長的標題".repeat(20);
      notion.add("p1", long, { images: ["a"] });
      notion.add("p2", long, { images: ["b"] });
      await vault.scan(); await run();
      expect(Object.keys(await read()).filter((k) => k.includes("附件")).length).toBe(2);
    });
  });

  it("匯出那一分鐘內又編輯的卡片，下次掃描再匯出一次（Notion 的編輯時間只到分鐘）", async () => {
    await setup(async ({ vault, notion, read, text, run }) => {
      notion.add("p1", "舊");
      const minute = new Date(Math.floor(vault.clock() / 60) * 60 * 1000).toISOString();
      notion.pages.get("p1")!.edited = minute;
      await vault.scan(); await run();
      notion.edit("p1", "新");
      notion.pages.get("p1")!.edited = minute; // 同一分鐘，時間戳不變
      await vault.scan(); await run();
      expect(text((await read())["Gleaner/卡片/舊.md"])).toContain("新 的摘要。");
      const calls = notion.calls;
      vault.sql.exec("UPDATE vault_cards SET exported_at = exported_at + 600"); // 過了很久
      await vault.scan(); await run();
      expect(notion.calls - calls).toBe(1); // 沒改就不再重讀
    });
  });

  it("卡片處理到一半被中止時不會卡住其他卡片；失敗 5 次轉 failed，/export 重新排入", async () => {
    await setup(async ({ vault, notion, bucket }) => {
      notion.add("p1", "大卡");
      notion.add("p2", "小卡");
      const realBlocks = notion.blocks.bind(notion);
      notion.blocks = async (id) => {
        if (id === "p1") throw Object.assign(new Error("killed"), { killed: true });
        return realBlocks(id);
      };
      await vault.scan();
      for (let i = 0; i < 10; i++) {
        try { if (!(await vault.step())) break; } catch (e) { if (!(e as { killed?: boolean }).killed) throw e; }
      }
      expect(vault.sql.exec("SELECT state FROM vault_cards WHERE page_id = 'p2'").one().state).toBe("done");
      for (let i = 0; i < CARD_MAX_ATTEMPTS + 2; i++) {
        vault.sql.exec("UPDATE vault_cards SET next_at = 0 WHERE page_id = 'p1'");
        try { await vault.step(); } catch (e) { if (!(e as { killed?: boolean }).killed) throw e; }
      }
      expect(vault.sql.exec("SELECT state FROM vault_cards WHERE page_id = 'p1'").one().state).toBe("failed");
      expect(vault.stats().failed).toBe(1);
      await vault.exportNow();
      expect(vault.sql.exec("SELECT state, attempts FROM vault_cards WHERE page_id = 'p1'").one())
        .toEqual({ state: "pending", attempts: 0 });
      expect(bucket.objects.size).toBe(1);
    });
  });

  it("一次要刪很多張卡片時先不刪，等「/export 確認刪除」", async () => {
    await setup(async ({ vault, notion, bucket, run }) => {
      for (let i = 0; i < 10; i++) notion.add(`p${i}`, `卡${i}`);
      await vault.scan(); await run(100);
      for (let i = 0; i < 6; i++) notion.pages.delete(`p${i}`);
      await vault.scan(); await run(100);
      expect(bucket.objects.size).toBe(10);
      expect(vault.stats().deleteBlocked).toBe(6);
      const result = await vault.exportNow({ confirmDelete: true });
      expect(result.deleteConfirmed).toBe(6);
      await run(100);
      expect(bucket.objects.size).toBe(4);
      expect(vault.stats().deleteBlocked).toBe(0);
    });
  });

  it("少量刪除（垃圾桶裡的一兩張）照常刪", async () => {
    await setup(async ({ vault, notion, bucket, run }) => {
      for (let i = 0; i < 10; i++) notion.add(`p${i}`, `卡${i}`);
      await vault.scan(); await run(100);
      notion.pages.delete("p0");
      await vault.scan(); await run(100);
      expect(bucket.objects.size).toBe(9);
    });
  });
});

describe("NotionCards.blocks", () => {
  it("超過呼叫上限就不再往下讀，回報 truncated", async () => {
    const client = new NotionCards("t", "s", { wait: async () => {} });
    let calls = 0;
    // 測試替身只回固定的區塊清單，不照 call 的泛型簽章
    client.call = (async () => {
      calls++;
      return { results: Array.from({ length: 3 }, (_, i) => ({ id: `b${calls}-${i}`, type: "bulleted_list_item",
        has_children: true, bulleted_list_item: { rich_text: [] } })), has_more: false };
    }) as unknown as typeof client.call;
    const { truncated } = await client.blocks("page");
    expect(truncated).toBe(true);
    expect(calls).toBeLessThanOrEqual(MAX_BLOCK_CALLS);
  });
});

describe("vault-crypt", () => {
  it("每層資料夾各自加密（與 Remotely Save 相同），金鑰長度不對時回 null", async () => {
    const cipher = vaultCipher(await deriveVaultKey("pw"))!;
    const name = await cipher.name("Gleaner/卡片/x.md");
    expect(name.split("/").length).toBe(3);
    expect(await cipher.decryptName(name)).toBe("Gleaner/卡片/x.md");
    expect(vaultCipher("c2hvcnQ=")).toBeNull();
  });
});

describe("自動整理用的卡片清單（階段 (e) 第 4 步）", () => {
  it("列出已匯出卡片的 ID、標題、分類、標籤與來源 Key；要刪除的卡片不列", async () => {
    await setup(async ({ vault, notion, run }) => {
      notion.add("p1", "甲", { over: { 標籤: { multi_select: [{ name: "健康" }] }, 來源Key: { rich_text: [t("k1\nk2")] } } });
      notion.add("p2", "乙");
      expect(await vault.cardList()).toEqual([]); // 還沒匯出過
      await vault.scan(); await run();
      expect((await vault.cardList()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: "p1", title: "甲", category: "生活與其他", tags: ["健康"], keys: ["k1", "k2"] },
        { id: "p2", title: "乙", category: "生活與其他", tags: [], keys: ["key-乙"] },
      ]);
      notion.pages.delete("p2");
      await vault.scan(); await run();
      expect((await vault.cardList()).map((c) => c.id)).toEqual(["p1"]);
    });
  });

  it("cardBody（遠端 MCP 的 get_card）：用連字號以外的 ID 找已匯出的卡片，回內文；沒匯出或已刪除的回 null", async () => {
    await setup(async ({ vault, notion, run }) => {
      notion.add("ab-cd", "甲");
      expect(await vault.cardBody("abcd")).toBeNull();
      await vault.scan(); await run();
      const got = await vault.cardBody("abcd");
      expect(got).toMatchObject({ id: "ab-cd", title: "甲", category: "生活與其他", tags: [] });
      expect(typeof got!.body).toBe("string");
      expect(got!.at).toBeGreaterThan(0);
      notion.pages.delete("ab-cd");
      await vault.scan(); await run();
      expect(await vault.cardBody("abcd")).toBeNull();
    });
  });
});

describe("卡片向量（#14）", () => {
  // 假的 bge-m3：依文字裡有沒有「健康」（或聯想詞測試用的「通知」）決定方向，記下每次送出的文字。
  // 「標題＋聯想詞」的短向量含「通知」時和查詢「通知」同方向，和真的 bge-m3 一樣（#263：意思太遠的卡片不加關鍵字分）。
  // 假的 Gemma（聯想詞，#256）：有 messages 時回 terms(卡片文字) 的結果，預設沒有聯想詞；chats 記下卡片文字。
  const fakeAi = (terms: (text: string) => string[] = () => []) => {
    const calls: string[][] = [];
    const chats: string[] = [];
    return { calls, chats, run: async (_model: string, input: Record<string, unknown>) => {
      if (input.messages) {
        const user = (input.messages as Array<{ content: string }>)[1].content;
        chats.push(user);
        return { choices: [{ message: { content: JSON.stringify({ terms: terms(user) }) } }], usage: { neurons: 7 } };
      }
      const texts = input.text as string[];
      calls.push(texts);
      return { shape: [texts.length, 2], data: texts.map((t) => t.includes("健康") || t.includes("通知") ? [0.05, 1] : [1, 0.05]) };
    } };
  };

  it("匯出之後算向量；文字沒變不重算，改了才重算；刪除卡片時刪向量", async () => {
    await setup(async ({ vault, notion, run }) => {
      const ai = fakeAi();
      Object.assign(vault, { ai });
      notion.add("p1", "開發工具");
      notion.add("p2", "健康飲食");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      expect(ai.calls).toHaveLength(1);
      expect(ai.calls[0].sort()).toEqual(["健康飲食\n健康飲食 的摘要。", "開發工具\n開發工具 的摘要。"]);
      expect(await vault.vectorCounts()).toEqual({ cards: 2, done: 2 });
      // /usage 的卡片向量：張數與今天算向量用掉的 Neurons。
      expect(vault.stats().vectors).toMatchObject({ cards: 2, done: 2 });
      expect(vault.stats().vectors!.neuronsToday).toBeGreaterThan(0);

      // 沒改內容的重新匯出（例如改標籤）：不重算。
      vault.setMeta("vectors_due", 1);
      await run();
      expect(ai.calls).toHaveLength(1);

      // 改了標題：只重算這張。
      notion.edit("p1", "開發框架");
      vault.setMeta("scan_due", 1);
      await run();
      expect(ai.calls).toHaveLength(2);
      expect(ai.calls[1]).toEqual(["開發框架\n開發框架 的摘要。"]);

      notion.pages.delete("p2");
      vault.setMeta("scan_due", 1);
      await run();
      expect(await vault.vectorCounts()).toEqual({ cards: 1, done: 1 });
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_vectors").one().n).toBe(1);
    });
  });

  it("用量記在 Workers AI；模型失敗時不影響匯出，10 分鐘後再試", async () => {
    await setup(async ({ vault, notion, run, read }) => {
      let fail = true;
      const ai = fakeAi();
      Object.assign(vault, { ai: { run: async (m: string, i: Record<string, unknown>) => {
        if (fail) throw new Error("boom");
        return ai.run(m, i);
      } } });
      notion.add("p1", "開發工具");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      expect(Object.keys(await read())).toContain("Gleaner/卡片/開發工具.md");
      expect(await vault.vectorCounts()).toEqual({ cards: 1, done: 0 });
      expect(vault.meter.totals(vault.clock()).ai_neurons).toBeGreaterThan(0);
      fail = false;
      await run();
      expect(await vault.vectorCounts()).toEqual({ cards: 1, done: 0 });
      Object.assign(vault, { clock: () => 1800000000 + 601 });
      await run();
      expect(await vault.vectorCounts()).toEqual({ cards: 1, done: 1 });
    });
  });

  it("Workers AI 用量到 95% 時先不算向量", async () => {
    await setup(async ({ vault, notion, run }) => {
      const ai = fakeAi();
      Object.assign(vault, { ai });
      vault.exchangeUsage({ ai_neurons: 9_600 });
      notion.add("p1", "開發工具");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      expect(ai.calls).toHaveLength(0);
    });
  });

  /** /audit 的排名分很多步做（每步的 CPU 都很小）：一直呼叫到完成，回傳結果與呼叫次數。 */
  async function rankAll(vault: VaultDO) {
    let r = await vault.auditRank(null);
    let calls = 1;
    while (!r.finished) {
      r = await vault.auditRank(r.job);
      calls++;
      if (calls > 500) throw new Error("rank_did_not_finish");
    }
    return { ...r, calls };
  }

  async function auditCards(vault: VaultDO, notion: FakeCards, run: (max?: number) => Promise<number>, extra = 0) {
    Object.assign(vault, { ai: fakeAi() });
    const tags = (names: string[]) => ({ 標籤: { multi_select: names.map((name) => ({ name })) } });
    for (const n of [1, 2, 3]) notion.add(`d${n}`, `開發工具${n}`, { over: tags(["開發"]) });
    for (const n of [1, 2, 3]) notion.add(`h${n}`, `健康飲食${n}`, { over: tags(["健康"]) });
    notion.add("x", "開發框架", { over: tags(["健康"]) });
    notion.add("y", "健康食譜", { over: tags(["開發"]) });
    for (let n = 0; n < extra; n++) notion.add(`e${n}`, `開發筆記${n}`, { over: tags(["開發"]) });
    await vault.scan();
    vault.setMeta("scan_due", 1);
    await run(500);
  }

  it("/audit 的候選（#14）：分很多步排名，內容離自己的標籤遠的卡片排在前面；分頁讀出內容", async () => {
    await setup(async ({ vault, notion, run }) => {
      await auditCards(vault, notion, run);
      const r = await rankAll(vault);
      expect(r.stats).toMatchObject({ cards: 8, vectors: 8, judged: 0, total: 2 });
      const page = await vault.auditPage(r.job, 0, 1);
      expect(page!.map((c) => c.id)).toHaveLength(1);
      expect(page![0]).toMatchObject({ suggestTags: [expect.any(String)] });
      expect(page![0].hash).toMatch(/^[0-9a-f]{64}$/u);
      const both = await vault.auditPage(r.job, 0, 5);
      expect(both!.map((c) => c.id).sort()).toEqual(["x", "y"]);
      expect(both!.find((c) => c.id === "x")).toMatchObject({ title: "開發框架", tags: ["健康"], suggestTags: ["開發"] });
    });
  });

  it("/audit 排名每一步只處理少量卡片（CPU 10 毫秒上限，2026-12-04 使用者要求）", async () => {
    await setup(async ({ vault, notion, run }) => {
      await auditCards(vault, notion, run, 30);
      const r = await rankAll(vault);
      expect(r.stats!.cards).toBe(38);
      // 每一步最多 AUDIT_RANK_CHUNK 張：38 張卡片至少要分成 ceil(38 / 16) + 1 步以上。
      expect(r.calls).toBeGreaterThan(Math.ceil(38 / AUDIT_RANK_CHUNK) + 1);
    });
  });

  it("新的排名開始後，舊的排名讀不到（回 null）；舊的 job 繼續呼叫也不會重新開始", async () => {
    await setup(async ({ vault, notion, run }) => {
      await auditCards(vault, notion, run);
      const first = await rankAll(vault);
      const second = await rankAll(vault);
      expect(second.job).not.toBe(first.job);
      expect(await vault.auditPage(first.job, 0, 5)).toBeNull();
      expect(await vault.auditRank(first.job)).toMatchObject({ finished: true, stale: true });
      expect(await vault.auditPage(second.job, 0, 5)).toHaveLength(2);
    });
  });

  it("/audit 判斷紀錄：給妳看過的卡片在文字與標籤不變時略過；套用後記的新標籤在匯出更新前後都算看過", async () => {
    await setup(async ({ vault, notion, run }) => {
      await auditCards(vault, notion, run);
      const r = await rankAll(vault);
      const [a, b] = (await vault.auditPage(r.job, 0, 5))!;
      await vault.markAudited([{ id: a.id, category: a.category, tags: a.tags }]);
      const second = await rankAll(vault);
      expect(second.stats).toMatchObject({ judged: 1, total: 1 });
      expect((await vault.auditPage(second.job, 0, 5))!.map((c) => c.id)).toEqual([b.id]);
      // 套用了建議（新標籤）：匯出還沒更新、目前還是舊標籤時，也不能再列出（使用者 2026-12-04 回報）。
      await vault.markAudited([{ id: b.id, category: b.category, tags: b.tags }]);
      await vault.markAudited([{ id: b.id, category: "生活與其他", tags: ["娛樂"], applied: true }]);
      expect((await rankAll(vault)).stats).toMatchObject({ judged: 2, total: 0 });
      // 匯出更新成套用後的標籤：一樣算看過。
      const page = notion.pages.get(b.id)!;
      page.properties = { ...page.properties, 標籤: { multi_select: [{ name: "娛樂" }] } };
      page.edited = "2026-12-02T00:00:00.000Z";
      vault.setMeta("scan_due", 1);
      await run(500);
      const after = await rankAll(vault);
      expect(after.stats!.judged).toBe(2);
      expect((await vault.auditPage(after.job, 0, 5))!.map((c) => c.id)).not.toContain(b.id);
    });
  });

  it("/audit 判斷紀錄：套用比「看過」的紀錄先寫入時，套用後的標籤不會被蓋掉（匯出更新後也不再列出）", async () => {
    await setup(async ({ vault, notion, run }) => {
      await auditCards(vault, notion, run);
      const r = await rankAll(vault);
      const b = (await vault.auditPage(r.job, 0, 5))![1];
      await vault.markAudited([{ id: b.id, category: "生活與其他", tags: ["娛樂"], applied: true }]);
      await vault.markAudited([{ id: b.id, category: b.category, tags: b.tags }]);
      const page = notion.pages.get(b.id)!;
      page.properties = { ...page.properties, 標籤: { multi_select: [{ name: "娛樂" }] } };
      page.edited = "2026-12-02T00:00:00.000Z";
      vault.setMeta("scan_due", 1);
      await run(500);
      const after = await rankAll(vault);
      expect(after.stats!.judged).toBe(1);
      expect((await vault.auditPage(after.job, 0, 5))!.map((c) => c.id)).not.toContain(b.id);
    });
  });

  it("/audit 判斷紀錄：之後使用者自己改了別的標籤，重新列為候選", async () => {
    await setup(async ({ vault, notion, run }) => {
      await auditCards(vault, notion, run);
      await vault.markAudited([{ id: "x", category: "生活與其他", tags: ["娛樂"] }]);
      const r = await rankAll(vault);
      expect((await vault.auditPage(r.job, 0, 5))!.map((c) => c.id)).toContain("x");
    });
  });

  it("找相似卡片（#26）：查詢文字轉成向量，回最像的卡片；用量記在 Workers AI 與卡片向量；到 95% 時回 null", async () => {
    await setup(async ({ vault, notion, run }) => {
      const ai = fakeAi();
      Object.assign(vault, { ai });
      notion.add("d1", "開發工具");
      notion.add("h1", "健康飲食");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      const before = vault.meter.totals(vault.clock()).ai_neurons;
      const found = await vault.similarCards("健康的吃法", 1);
      expect(found!.cards.map((c) => c.id)).toEqual(["h1"]);
      expect(found!.cards[0]).toMatchObject({ title: "健康飲食", category: "生活與其他", tags: [] });
      expect(found!.cards[0].score).toBeGreaterThan(0.9);
      expect(ai.calls.at(-1)).toEqual(["健康的吃法"]);
      expect(vault.meter.totals(vault.clock()).ai_neurons).toBeGreaterThan(before);
      vault.exchangeUsage({ ai_neurons: 9_600 });
      expect(await vault.similarCards("健康", 1)).toBeNull();
    });
  });

  it("/find 加上關鍵字比對：標題有查詢字詞的卡片標成 keyword，排在前面", async () => {
    await setup(async ({ vault, notion, run }) => {
      Object.assign(vault, { ai: fakeAi() });
      notion.add("d1", "開發工具");
      notion.add("h1", "健康飲食");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      const found = await vault.similarCards("健康的吃法 開發工具", 2, { keywords: true });
      expect(found!.cards[0]).toMatchObject({ id: "d1", keyword: true });
      expect(found!.cards[1]).toMatchObject({ id: "h1", keyword: false });
      // 自動整理找「可能同主題」不加關鍵字。
      expect((await vault.similarCards("健康的吃法 開發工具", 2))!.cards[0]).not.toHaveProperty("keyword");
    });
  });

  it("/find 翻頁（#260）：一次回超過一頁的卡片，只帶卡片欄位（不含向量與比對文字）", async () => {
    await setup(async ({ vault, notion, run }) => {
      Object.assign(vault, { ai: fakeAi() });
      for (let i = 0; i < 12; i++) notion.add(`c${i}`, `卡片${i}`);
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      const found = await vault.similarCards("卡片", FIND_KEEP, { keywords: true });
      expect(found!.cards).toHaveLength(12);
      for (const card of found!.cards) expect(Object.keys(card).sort()).toEqual(["category", "id", "keyword", "score", "tags", "title", "url"]);
    });
  });

  it("聯想詞（#256）：算完向量後請模型寫聯想詞，/find 用聯想詞找得到卡片；自動整理與 /audit 的文字不變", async () => {
    await setup(async ({ vault, notion, run }) => {
      const ai = fakeAi((text) => text.includes("健康") ? ["營養", "通知"] : []);
      Object.assign(vault, { ai });
      notion.add("d1", "開發工具");
      notion.add("h1", "健康飲食");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      expect(ai.chats).toHaveLength(2);
      // 有聯想詞的卡片另算一組 /find 用的短向量（標題加一行聯想詞）；沒有聯想詞的不算。
      expect(ai.calls.flat()).toContain("健康飲食\n營養、通知");
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find").one().n).toBe(2);
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find WHERE vec IS NOT NULL").one().n).toBe(1);
      // 「通知」只在聯想詞裡：/find 標成含關鍵字。
      const found = await vault.similarCards("通知", 2, { keywords: true });
      expect(found!.cards[0]).toMatchObject({ id: "h1", keyword: true });
      // /audit 與自動整理用的向量仍是卡片文字本身（文字雜湊和 vault_vectors 一致），聯想詞只在 vault_find。
      expect(vault.sql.exec(`SELECT count(*) AS n FROM vault_cards c JOIN vault_vectors v ON v.page_id = c.page_id
        WHERE v.hash = c.text_hash`).one().n).toBe(2);
      expect((await vault.similarCards("健康的吃法", 1))!.cards[0]).toMatchObject({ id: "h1" });
      expect(ai.calls.at(-1)).toEqual(["健康的吃法"]);
      // Gemma 的用量記在 Workers AI。
      expect(vault.meter.totals(vault.clock()).ai_neurons).toBeGreaterThanOrEqual(14);

      // 文字沒變：不再問模型。
      vault.setMeta("vectors_due", 1);
      await run();
      expect(ai.chats).toHaveLength(2);
      // 聯想詞版本換了（舊版本寫的）：重寫，舊的不拿來比對。
      vault.sql.exec("UPDATE vault_find SET hash = '0:' || substr(hash, 3) WHERE page_id = 'h1'");
      expect((await vault.similarCards("通知", 2, { keywords: true }))!.cards.find((c) => c.id === "h1")!.keyword).toBe(false);
      vault.setMeta("find_terms_due", 1);
      await run();
      expect(ai.chats).toHaveLength(3);
      // 改了內容：只重寫這張。
      notion.edit("h1", "健康早餐");
      vault.setMeta("scan_due", 1);
      await run();
      expect(ai.chats).toHaveLength(4);
      expect(ai.chats[3]).toContain("健康早餐");
      // 刪除卡片時一起刪。
      notion.pages.delete("h1");
      vault.setMeta("scan_due", 1);
      await run();
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find").one().n).toBe(1);
    });
  });

  it("比對文字（#256 後續）：先算好存著、不等聯想詞；寫法換版本或卡片改了就重算，不重寫聯想詞", async () => {
    await setup(async ({ vault, notion, run }) => {
      let terms = false;
      const ai = fakeAi((text) => text.includes("網路") ? ["抓包"] : []);
      Object.assign(vault, { ai: { run: async (m: string, i: Record<string, unknown>) => {
        if (!terms && i.messages) throw new Error("boom");
        return ai.run(m, i);
      } } });
      notion.add("n1", "網路封包工具");
      notion.add("d1", "開發工具");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      // 聯想詞還沒寫（模型失敗），比對文字已經先存好；簡體字查詢找得到。
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find WHERE hash = '' AND form LIKE ?", `${SEARCH_FORM_VERSION}:%`).one().n).toBe(2);
      expect(vault.sql.exec("SELECT title FROM vault_find WHERE page_id = 'n1'").one().title).toBe(searchForm("網路封包工具"));
      expect((await vault.similarCards("网路封包", 2, { keywords: true }))!.cards[0]).toMatchObject({ id: "n1", keyword: true });
      // 聯想詞寫好後，轉好的聯想詞也存著。
      terms = true;
      Object.assign(vault, { clock: () => 1800000000 + 601 });
      vault.setMeta("find_terms_due", 1);
      await run();
      expect(ai.chats).toHaveLength(2);
      expect(vault.sql.exec("SELECT search_terms FROM vault_find WHERE page_id = 'n1'").one().search_terms).toBe('["抓包"]');
      // 寫法換版本（加欄位之前算的）：重算前即時轉，照樣找得到；重算不重寫聯想詞。
      vault.sql.exec("UPDATE vault_find SET form = NULL, title = 'old', text = 'old', search_terms = NULL");
      deployed(vault, "v2");
      expect((await vault.similarCards("网路封包", 2, { keywords: true }))!.cards[0]).toMatchObject({ id: "n1", keyword: true });
      expect((await vault.similarCards("抓包", 2, { keywords: true }))!.cards[0]).toMatchObject({ id: "n1", keyword: true });
      expect(vault.findFormStep()).toBe(true);
      expect(vault.findFormStep()).toBe(false);
      expect(vault.sql.exec("SELECT title FROM vault_find WHERE page_id = 'n1'").one().title).toBe(searchForm("網路封包工具"));
      expect(vault.sql.exec("SELECT search_terms FROM vault_find WHERE page_id = 'n1'").one().search_terms).toBe('["抓包"]');
      vault.setMeta("find_terms_due", 1);
      await run();
      expect(ai.chats).toHaveLength(2);
      // 卡片改了：比對文字跟著重算。
      notion.edit("d1", "开发工具箱");
      vault.setMeta("scan_due", 1);
      await run();
      expect(vault.sql.exec("SELECT title FROM vault_find WHERE page_id = 'd1'").one().title).toBe("開發工具箱");
    });
  });

  it("聯想詞：模型失敗時 10 分鐘後再試；Workers AI 當天用到 60% 就先不寫（留給分類）", async () => {
    await setup(async ({ vault, notion, run }) => {
      let fail = true;
      const ai = fakeAi(() => ["通知"]);
      Object.assign(vault, { ai: { run: async (m: string, i: Record<string, unknown>) => {
        if (fail && i.messages) throw new Error("boom");
        return ai.run(m, i);
      } } });
      notion.add("p1", "開發工具");
      await vault.scan();
      vault.setMeta("scan_due", 1);
      await run();
      expect(await vault.vectorCounts()).toEqual({ cards: 1, done: 1 });
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find WHERE hash != ''").one().n).toBe(0);
      fail = false;
      vault.exchangeUsage({ ai_neurons: 6_100 });
      Object.assign(vault, { clock: () => 1800000000 + 601 });
      await run();
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find WHERE hash != ''").one().n).toBe(0);
      vault.exchangeUsage({ ai_neurons: 0 });
      await run();
      expect(vault.sql.exec("SELECT count(*) AS n FROM vault_find WHERE hash != ''").one().n).toBe(1);
    });
  });

  describe("併入的小節（#267）", () => {
    const heading = (id: string, type: string, text: string) => ({ id, type, [type]: { rich_text: [t(text)] }, children: [] as unknown[] });
    const link = (id: string, url: string, at: string) => ({ id, type: "bulleted_list_item",
      bulleted_list_item: { rich_text: [{ plain_text: "作者：原文", href: url, annotations: {} }] },
      children: [heading(`${id}-t`, "bulleted_list_item", `分享時間：${at}`)] });
    const topic = (...titles: string[]) => [heading("h", "heading_2", "來源"), link("s0", "https://example.com/first", "2026-12-01 08:00:00"),
      ...titles.map((_x, i) => link(`s${i + 1}`, `https://example.com/${i + 1}`, `2026-12-0${i + 2} 08:00:00`)),
      heading("p", "paragraph", "主題摘要。"),
      ...titles.map((x, i) => ({ x, i })).reverse().flatMap(({ x, i }) => [heading(`h${i}`, "heading_3", `2026-12-0${i + 2}｜${x}`),
        heading(`p${i}`, "paragraph", `${x}的內容。`)])] as never[];

    let edits = 0;
    const change = (notion: FakeCards, id: string, blocks: never[]) => {
      Object.assign(notion.pages.get(id)!, { blocks, edited: new Date(Date.UTC(2026, 11, 2, 0, ++edits)).toISOString() });
    };

    it("搜尋結果的網址去掉追蹤參數；小節網址和卡片網址是同一篇時不再附小節網址", async () => {
      await setup(async ({ vault, notion, run }) => {
        const shared = "https://news.example.com/27421?fbclid=AAA";
        notion.add("t1", "顯示卡驅動", { over: { 來源網址: { rich_text: [t(shared)] } } });
        await vault.scan();
        await run();
        change(notion, "t1", [heading("h", "heading_2", "來源"), link("s0", shared, "2026-12-01 08:00:00"),
          link("s1", "https://news.example.com/27421?fbclid=BBB&utm_source=fb", "2026-12-02 08:00:00"),
          link("s2", "https://news.example.com/27500?fbclid=CCC", "2026-12-03 08:00:00"),
          heading("p", "paragraph", "主題摘要。"),
          heading("h1", "heading_3", "2026-12-03｜移植到筆電"), heading("p1", "paragraph", "移植到筆電的內容。"),
          heading("h0", "heading_3", "2026-12-02｜移植到伺服器"), heading("p0", "paragraph", "移植到伺服器的內容。")] as never[]);
        vault.setMeta("scan_due", 1);
        await run();
        const [card] = (await vault.similarCards("移植", 1, { keywords: true }))!.cards;
        expect(card.url).toBe("https://news.example.com/27421");
        expect(card.sections).toEqual(expect.arrayContaining([{ title: "移植到伺服器", url: null },
          { title: "移植到筆電", url: "https://news.example.com/27500" }]));
      });
    });

    it("匯出後小節就能用關鍵字與意思找到，附上小節與卡片的原文網址；/audit 的文字雜湊不變", async () => {
      await setup(async ({ vault, notion, run }) => {
        const ai = fakeAi();
        Object.assign(vault, { ai });
        notion.add("t1", "開發主題", { over: { 來源網址: { rich_text: [t("https://example.com/first\nhttps://example.com/1")] } } });
        notion.add("o1", "別的工具");
        await vault.scan();
        await run();
        const hash = () => vault.sql.exec("SELECT text_hash FROM vault_cards WHERE page_id = 't1'").one().text_hash;
        change(notion, "t1", topic("量化教學"));
        vault.setMeta("scan_due", 1);
        await run();
        const before = hash();
        change(notion, "t1", topic("量化教學", "健康檢查"));
        vault.setMeta("scan_due", 1);
        await run();
        expect(vault.sql.exec("SELECT count(*) AS n FROM vault_sections WHERE vec IS NOT NULL").one().n).toBe(2);
        expect((await vault.similarCards("量化", 2, { keywords: true }))!.cards[0]).toMatchObject({ id: "t1", keyword: true,
          url: "https://example.com/first", sections: [{ title: "量化教學", url: "https://example.com/1" }] });
        const near = (await vault.similarCards("健康的吃法", 2, { keywords: true }))!.cards[0];
        expect(near).toMatchObject({ id: "t1", sections: [{ title: "健康檢查", url: "https://example.com/2" }] });
        expect(near.score).toBeGreaterThan(0.9);
        const other = (await vault.similarCards("別的工具", 2, { keywords: true }))!.cards[0];
        expect(other).toMatchObject({ id: "o1", url: "https://example.com/a" });
        expect(other).not.toHaveProperty("sections");
        expect(hash()).toBe(before);
      });
    });

    it("內容沒變的小節不重算向量；拿掉的小節找不到了；刪除卡片時一起刪掉", async () => {
      await setup(async ({ vault, notion, run }) => {
        const ai = fakeAi();
        Object.assign(vault, { ai });
        notion.add("t1", "開發主題");
        notion.pages.get("t1")!.blocks = topic("量化教學");
        await vault.scan();
        await run();
        ai.calls.length = 0;
        change(notion, "t1", topic("量化教學", "新的一節"));
        vault.setMeta("scan_due", 1);
        await run();
        expect(ai.calls).toEqual([["新的一節\n新的一節的內容。"]]);
        change(notion, "t1", topic());
        vault.setMeta("scan_due", 1);
        await run();
        expect((await vault.similarCards("量化", 1, { keywords: true }))!.cards[0]).not.toHaveProperty("sections");
        change(notion, "t1", topic("量化教學"));
        vault.setMeta("scan_due", 1);
        await run();
        await vault.deleteCard("t1");
        expect(vault.sql.exec("SELECT count(*) AS n FROM vault_sections").one().n).toBe(0);
      });
    });

    it("升級前匯出的卡片自動補上；回退到舊版本期間改過的內文，升級回來也會重算", async () => {
      await setup(async ({ vault, notion, run }) => {
        notion.add("t1", "開發主題");
        notion.pages.get("t1")!.blocks = topic("量化教學");
        await vault.scan();
        await run();
        vault.sql.exec("DELETE FROM vault_sections");
        vault.sql.exec("UPDATE vault_cards SET sections_form = NULL");
        deployed(vault, "v2");
        await run();
        expect(vault.sql.exec("SELECT title FROM vault_sections").toArray()).toEqual([{ title: "量化教學" }]);
        vault.sql.exec("UPDATE vault_cards SET body = replace(body, '量化教學', '蒸餾教學'), exported_at = exported_at + 60");
        deployed(vault, "v3");
        await run();
        expect(vault.sql.exec("SELECT title FROM vault_sections").toArray()).toEqual([{ title: "蒸餾教學" }]);
        expect(vault.sectionFormStep()).toBe(false);
      });
    });

    it("升級後補算分批做：一步最多標 20 張卡片，其中有小節的只算一張", async () => {
      await setup(async ({ vault, notion, run }) => {
        for (let i = 0; i < 25; i++) {
          notion.add(`c${i}`, `卡片${i}`);
          if (i < 2) notion.pages.get(`c${i}`)!.blocks = topic("量化教學");
        }
        await vault.scan();
        await run(500);
        vault.sql.exec("UPDATE vault_cards SET sections_form = NULL");
        deployed(vault, "v2");
        const left = () => vault.sql.exec<{ n: number }>("SELECT count(*) AS n FROM vault_cards WHERE sections_form IS NULL").one().n;
        expect(vault.sectionFormStep()).toBe(true);
        expect(left()).toBeGreaterThanOrEqual(5);
        for (let i = 0; i < 3; i++) vault.sectionFormStep();
        expect(left()).toBe(0);
        expect(vault.sectionFormStep()).toBe(false);
      });
    });

    it("立刻更新（#266）：小節的向量也好了才回報；模型失敗時寫明缺向量，小節仍能用關鍵字找到", async () => {
      await setup(async ({ vault, notion, run }) => {
        const reports: Array<{ missing: string[] }> = [];
        let fail = false;
        const ai = fakeAi();
        Object.assign(vault, { ai: { run: async (m: string, i: Record<string, unknown>) => {
          if (fail && (i.text as string[] | undefined)?.some((x) => x.startsWith("蒸餾"))) throw new Error("boom");
          return ai.run(m, i);
        } }, inbox: { reportCardSync: async (r: typeof reports[number]) => { reports.push(r); }, reportExportProgress: async () => {},
          reportVaultPause: async () => {} } });
        notion.add("t1", "開發主題");
        notion.pages.get("t1")!.blocks = topic("量化教學");
        await vault.syncCards([{ id: "t1", seq: 1 }]);
        await run();
        expect(reports).toMatchObject([{ missing: [] }]);
        expect(vault.sql.exec("SELECT count(*) AS n FROM vault_sections WHERE vec IS NOT NULL").one().n).toBe(1);
        fail = true;
        notion.pages.get("t1")!.blocks = topic("量化教學", "蒸餾教學");
        await vault.syncCards([{ id: "t1", seq: 2 }]);
        await run();
        expect(reports.at(-1)!.missing).toEqual(["vector"]);
        expect((await vault.similarCards("蒸餾", 1, { keywords: true }))!.cards[0].sections).toEqual([{ title: "蒸餾教學", url: "https://example.com/2" }]);
      });
    });
  });

  describe("卡片存好就立刻更新（#266）", () => {
    const track = (vault: VaultDO) => {
      const reports: Array<{ id: string; seq: number; missing: string[] }> = [];
      Object.assign(vault, { inbox: { reportCardSync: async (r: typeof reports[number]) => { reports.push(r); },
        reportExportProgress: async () => {}, reportVaultPause: async () => {} } });
      return reports;
    };

    it("不等掃描：副本、向量、聯想詞、圖片與 R2 都好了才回報；之後的掃描不重算向量與聯想詞", async () => {
      await setup(async ({ vault, notion, read, run, alarmAt }) => {
        const ai = fakeAi(() => ["人體"]);
        Object.assign(vault, { ai });
        const reports = track(vault);
        notion.add("n1", "3D 建模專案", { images: ["b1"] });
        expect(await vault.syncCards([{ id: "n1", seq: 7 }])).toEqual({ ready: true, paused: false });
        expect(await alarmAt()).toBe(1800000000 * 1000);
        await run();
        expect(reports).toEqual([{ id: "n1", seq: 7, missing: [] }]);
        expect((await vault.similarCards("建模", 3, { keywords: true }))!.cards[0]).toMatchObject({ id: "n1", keyword: true });
        expect((await vault.similarCards("人體", 3, { keywords: true }))!.cards[0]).toMatchObject({ id: "n1", keyword: true });
        expect(vault.labelCounts()).toMatchObject({ cards: 1, at: 1800000000 });
        expect(vault.cardBody("n1")).toMatchObject({ title: "3D 建模專案" });
        expect(Object.keys(await read()).sort()).toEqual(["Gleaner/附件/3D 建模專案-1.png", "Gleaner/卡片/3D 建模專案.md"].sort());
        const [calls, chats] = [ai.calls.length, ai.chats.length];
        await vault.scan();
        await run();
        expect([ai.calls.length, ai.chats.length]).toEqual([calls, chats]);
        expect(reports).toHaveLength(1);
      });
    });

    it("排在掃描與其他等著匯出的卡片前面，步驟之間不停頓", async () => {
      await setup(async ({ vault, notion, alarmAt }) => {
        const reports = track(vault);
        for (let i = 0; i < 5; i++) notion.add(`old${i}`, `舊卡片${i}`);
        await vault.scan();
        await vault.step();
        notion.add("n1", "新卡片");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await vault.alarm();
        expect(await alarmAt()).toBe(1800000000 * 1000);
        expect(vault.cardBody("n1")).not.toBeNull();
        for (let i = 0; i < 3 && !reports.length; i++) await vault.alarm();
        expect(reports).toHaveLength(1);
        expect(vault.cardBody("old0")).toBeNull();
      });
    });

    it("Notion 的列表還查不到剛存好的卡片：掃描不當成被刪除", async () => {
      await setup(async ({ vault, notion, run }) => {
        track(vault);
        notion.add("n1", "新卡片");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await run();
        notion.listCards = async () => [];
        await vault.scan();
        await run();
        expect(vault.cardBody("n1")).not.toBeNull();
        Object.assign(vault, { clock: () => 1800000000 + 3600 });
        await vault.scan();
        await run();
        expect(vault.cardBody("n1")).toBeNull();
      });
    });

    it("復原：標成刪除後立刻搜尋不到、不算張數，R2 的檔案接著刪", async () => {
      await setup(async ({ vault, notion, bucket, run }) => {
        Object.assign(vault, { ai: fakeAi() });
        track(vault);
        notion.add("n1", "新卡片");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await run();
        notion.pages.delete("n1");
        await vault.syncCards([{ id: "n1", seq: 2, gone: true }]);
        expect((await vault.similarCards("新卡片", 3, { keywords: true }))!.cards).toEqual([]);
        expect(vault.labelCounts().cards).toBe(0);
        expect(vault.cardBody("n1")).toBeNull();
        await run();
        expect(bucket.objects.size).toBe(0);
      });
    });

    it("匯出途中又併入一次：舊內容不算數，再讀一次才回報最新的編號", async () => {
      await setup(async ({ vault, notion, run }) => {
        const reports = track(vault);
        notion.add("n1", "舊標題");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        const blocks = notion.blocks.bind(notion);
        notion.blocks = async (id) => {
          notion.blocks = blocks;
          const old = structuredClone(await blocks(id));
          notion.edit("n1", "新標題");
          await vault.syncCards([{ id: "n1", seq: 2 }]);
          return old;
        };
        await run();
        expect(reports).toEqual([{ id: "n1", seq: 2, missing: [] }]);
        expect(vault.cardBody("n1")).toMatchObject({ title: "新標題", body: "新標題 的摘要。" });
      });
    });

    it("匯出途中復原：不會把卡片寫回來", async () => {
      await setup(async ({ vault, notion, bucket, run }) => {
        track(vault);
        notion.add("n1", "卡片");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        const put = bucket.put.bind(bucket);
        bucket.put = async (key, bytes) => { await put(key, bytes); await vault.syncCards([{ id: "n1", gone: true }]); };
        notion.pages.delete("n2");
        await run();
        expect(vault.cardBody("n1")).toBeNull();
        expect(bucket.objects.size).toBe(0);
      });
    });

    it("模型失敗或額度到 95%：其他部分照做，回報少了什麼；關鍵字找得到，之後的步驟補上", async () => {
      await setup(async ({ vault, notion, run }) => {
        let fail = true;
        const ai = fakeAi(() => ["人體"]);
        Object.assign(vault, { ai: { run: async (m: string, i: Record<string, unknown>) => {
          if (fail) throw new Error("boom");
          return ai.run(m, i);
        } } });
        const reports = track(vault);
        notion.add("n1", "建模專案");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await run();
        expect(reports).toEqual([{ id: "n1", seq: 1, missing: ["vector"] }]);
        // 查詢也轉不成向量：只用關鍵字找。
        expect(await vault.similarCards("建模", 3, { keywords: true })).toMatchObject({ keywordOnly: true, cards: [{ id: "n1", keyword: true, score: null }] });
        fail = false;
        // 查詢有向量、卡片還沒有：照樣用關鍵字找到。
        expect((await vault.similarCards("建模", 3, { keywords: true }))!.cards).toMatchObject([{ id: "n1", keyword: true, score: null }]);
        expect((await vault.similarCards("無關的字", 3, { keywords: true }))!.cards).toEqual([]);
        Object.assign(vault, { clock: () => 1800000000 + 601 });
        await vault.scan();
        await run();
        expect((await vault.similarCards("建模", 3, { keywords: true }))!.cards[0].score).toBeGreaterThan(0.9);

        vault.exchangeUsage({ ai_neurons: 9_600 });
        notion.add("n2", "剪輯專案");
        await vault.syncCards([{ id: "n2", seq: 2 }]);
        await run();
        expect(reports.at(-1)).toEqual({ id: "n2", seq: 2, missing: ["vector"] });
      });
    });

    it("聯想詞：當天用到 60% 時剛存好的卡片照寫；Gemma 失敗只少聯想詞", async () => {
      await setup(async ({ vault, notion, run }) => {
        const ai = fakeAi(() => ["人體"]);
        let fail = false;
        Object.assign(vault, { ai: { run: async (m: string, i: Record<string, unknown>) => {
          if (fail && i.messages) throw new Error("boom");
          return ai.run(m, i);
        } } });
        const reports = track(vault);
        vault.exchangeUsage({ ai_neurons: 6_100 });
        notion.add("n1", "建模專案");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await run();
        expect(reports[0].missing).toEqual([]);
        fail = true;
        notion.add("n2", "剪輯專案");
        await vault.syncCards([{ id: "n2", seq: 2 }]);
        await run();
        expect(reports[1]).toEqual({ id: "n2", seq: 2, missing: ["terms"] });
      });
    });

    it("聯想詞用 OpenAI 相容服務（#21）：花費與狀態回報 InboxDO；失敗、不准用或問不到時改用 Gemma 4", async () => {
      await setup(async ({ vault, notion, run }) => {
        const ai = fakeAi(() => ["人體"]);
        const asked: string[] = [];
        const told: Array<{ costUsd: number; status: number | null; paid: boolean }> = [];
        let mode: "ok" | "deny" | "down" = "ok";
        let reply: { raw: string; costUsd: number } | Error = { raw: JSON.stringify({ terms: ["通知"] }), costUsd: 0.002 };
        Object.assign(vault, { ai, terms: { paid: true, name: "openai:model-a", chat: async () => {
          asked.push("call");
          if (reply instanceof Error) throw reply;
          return { ...reply, openaiUsd: reply.costUsd };
        } } });
        const reports = track(vault);
        Object.assign(vault.inbox!, { termsBudget: async (r: (typeof told)[number]) => {
          if (mode === "down") throw new Error("InboxDO 沒回應");
          told.push(r);
          return mode === "ok";
        } });
        const write = async (id: string, title: string, seq: number) => {
          notion.add(id, title);
          await vault.syncCards([{ id, seq }]);
          await run();
          return vault.sql.exec<{ terms: string }>("SELECT terms FROM vault_find WHERE page_id = ?", id).one().terms;
        };
        expect(await write("n1", "建模專案", 1)).toBe('["通知"]');
        // 先問能不能用（沒有花費），寫完再回報花費。
        expect(told).toEqual([{ costUsd: 0, status: null, paid: true }, { costUsd: 0.002, status: 0, paid: true }]);
        expect(ai.chats).toHaveLength(0);

        // 金鑰失效：這張改用 Gemma 4，狀態回報出去。
        reply = new ApiError("model_error", 401);
        expect(await write("n2", "剪輯專案", 2)).toBe('["人體"]');
        expect(told.at(-1)).toMatchObject({ costUsd: 0, status: 401 });

        // 到上限或暫停中：不呼叫。
        mode = "deny";
        const before = asked.length;
        expect(await write("n3", "錄音專案", 3)).toBe('["人體"]');
        expect(asked).toHaveLength(before);

        // 花費記下後 InboxDO 沒回應：留著，下次一併回報，不會漏記。
        vault.setMeta("terms_usd_pending", 0.5);
        mode = "down";
        expect(await write("n4", "攝影專案", 4)).toBe('["人體"]');
        expect(asked).toHaveLength(before);
        mode = "deny";
        await write("n5", "寫作專案", 5);
        expect(told.at(-1)).toMatchObject({ costUsd: 0.5 });
        expect(Number(vault.meta("terms_usd_pending"))).toBe(0);
        expect(reports.every((r) => r.missing.length === 0)).toBe(true);
      });
    });

    it("R2 到上限：不寫檔案，搜尋照樣更新並回報 obsidian", async () => {
      await setup(async ({ vault, notion, bucket, run }) => {
        Object.assign(vault, { ai: fakeAi() });
        const reports = track(vault);
        vault.usagePuts = () => 100_000;
        notion.add("n1", "建模專案");
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await run();
        expect(reports).toEqual([{ id: "n1", seq: 1, missing: ["obsidian"] }]);
        expect(bucket.objects.size).toBe(0);
        expect((await vault.similarCards("建模", 3, { keywords: true }))!.cards[0].id).toBe("n1");
      });
    });

    it("Notion 暫時失敗：幾秒後再試；回報失敗也再試", async () => {
      await setup(async ({ vault, notion, run, alarmAt }) => {
        let now = 1800000000;
        Object.assign(vault, { clock: () => now });
        const reports = track(vault);
        const report = vault.inbox!.reportCardSync;
        let down = true;
        vault.inbox!.reportCardSync = async (r) => { if (down) { down = false; throw new Error("busy"); } return report(r); };
        notion.add("n1", "建模專案");
        notion.failPage = true;
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        await vault.alarm();
        expect(await alarmAt()).toBeLessThanOrEqual((now + 10) * 1000);
        notion.failPage = false;
        now += 10;
        await run();
        expect(reports).toEqual([]);
        now += 10;
        await run();
        expect(reports).toEqual([{ id: "n1", seq: 1, missing: [] }]);
      });
    });

    it("Notion 中斷 1 分鐘以上：回報沒更新、不再密集重試；恢復後一般匯出照樣補上，不會停在 failed", async () => {
      await setup(async ({ vault, notion, alarmAt, clearAlarm }) => {
        let now = 1800000000;
        Object.assign(vault, { clock: () => now });
        const reports = track(vault);
        notion.add("n1", "建模專案");
        notion.failPage = true;
        await vault.syncCards([{ id: "n1", seq: 1 }]);
        const until = async (end: number) => {
          for (let i = 0; i < 200; i++) {
            const at = await alarmAt();
            if (at === null || at > end * 1000) return;
            await clearAlarm();
            now = Math.max(now, at / 1000);
            await vault.alarm();
          }
          throw new Error("too many alarms");
        };
        await until(1800000000 + 130);
        expect(reports).toEqual([{ id: "n1", seq: 1, missing: ["export"] }]);
        expect(vault.sql.exec("SELECT * FROM vault_syncs").toArray()).toEqual([]);
        const calls = notion.calls;
        await until(1800000000 + 600);
        expect(notion.calls - calls).toBeLessThan(8);
        notion.failPage = false;
        vault.sql.exec("UPDATE vault_cards SET next_at = 0");
        await vault.step();
        expect(vault.cardBody("n1")).toMatchObject({ title: "建模專案" });
      });
    });

    it("沒有編號（自動稽核、改標籤名稱）：排進一般的匯出，不回報；沒開匯出時回 ready: false", async () => {
      await setup(async ({ vault, notion, run }) => {
        const reports = track(vault);
        notion.add("n1", "舊標題");
        await vault.scan();
        await run();
        notion.edit("n1", "新標題");
        await vault.syncCards([{ id: "n1" }]);
        // 重新匯出途中不會從張數與清單消失。
        expect(vault.labelCounts().cards).toBe(1);
        await run();
        expect(vault.cardBody("n1")).toMatchObject({ title: "新標題" });
        expect(reports).toEqual([]);
        Object.assign(vault, { missing: ["VAULT_BUCKET"] });
        expect(await vault.syncCards([{ id: "n1", seq: 1 }])).toEqual({ ready: false, paused: false });
      });
    });
  });

  it("找相似卡片：沒有開啟 Workers AI 時回 null；模型回傳格式不對時丟出錯誤", async () => {
    await setup(async ({ vault }) => {
      Object.assign(vault, { ai: null });
      expect(await vault.similarCards("健康", 3)).toBeNull();
      Object.assign(vault, { ai: { run: async () => ({ data: [] }) } });
      await expect(vault.similarCards("健康", 3)).rejects.toThrow("invalid_embedding");
    });
  });
});
