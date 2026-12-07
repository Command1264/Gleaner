// 匯出到 R2 的用量保護（2026-11-30 使用者要求「不要被扣到任何一分錢」）：Worker 自己記錄寫入次數與儲存量，
// 接近免費額度就暫停匯出並通知。假的 Notion、R2 與 Telegram，不連網。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PUT_LIMIT, STORAGE_LIMIT_BYTES } from "../src/vault-do.ts";
import type { VaultDO } from "../src/vault-do.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";
import { statusText } from "../src/core/status-text.ts";
import { usageCloudflareText, usageRows } from "../src/core/usage.ts";

const t = (text: string) => ({ plain_text: text, annotations: {} });
interface FakePage { id: string; edited: string; properties: Record<string, unknown>; blocks: unknown[] }
class FakeCards {
  token = "fake";
  pages = new Map<string, FakePage>();
  add(id: string, title: string) {
    this.pages.set(id, { id, edited: "2026-11-30T00:00:00.000Z", properties: {
      Name: { title: [t(title)] }, 分類: { select: { name: "生活與其他" } }, 建議: { select: { name: "不適用" } },
      標籤: { multi_select: [] }, 來源網址: { rich_text: [] }, 來源Key: { rich_text: [t(`k-${id}`)] },
      建立日期: { date: { start: "2026-11-30" } }, 更新日期: { date: { start: "2026-11-30" } },
      連結狀態: { select: { name: "正常" } }, Obsidian路徑: { rich_text: [] } },
    blocks: [{ id: `${id}-p`, type: "paragraph", paragraph: { rich_text: [t("摘要。")] }, children: [] }] });
  }
  async listCards() { return [...this.pages.values()].map((p) => ({ id: p.id, edited: p.edited })); }
  async page(id: string) { const p = this.pages.get(id); return p && { id, properties: p.properties, last_edited_time: p.edited }; }
  async blocks(id: string) { return { blocks: this.pages.get(id)!.blocks, truncated: false }; }
  async imageUrl() { return null; }
}
class FakeBucket {
  objects = new Map<string, number>();
  async put(key: string, bytes: Uint8Array) { this.objects.set(key, bytes.byteLength); }
  async delete(keys: string | string[]) { for (const k of ([] as string[]).concat(keys)) this.objects.delete(k); }
}
// 通知由 InboxDO 送（#51）：VaultDO 只回報「月份:原因」。
class FakeInbox {
  reports: string[] = [];
  async reportVaultPause(tag: string) { this.reports.push(tag); }
  progress = 0;
  async reportExportProgress() { this.progress++; }
}

let n = 0;
interface Ctx { vault: VaultDO; notion: FakeCards; bucket: FakeBucket; inbox: FakeInbox; clock: { now: number }; run: () => Promise<void> }
async function setup(fn: (ctx: Ctx) => Promise<void>) {
  const key = await deriveVaultKey("usage-test-not-real");
  const stub = env.VAULT.get(env.VAULT.idFromName(`usage-${n++}`));
  return runInDurableObject(stub, async (vault) => {
    const clock = { now: Date.UTC(2026, 10, 30) / 1000 };
    const notion = new FakeCards();
    const bucket = new FakeBucket();
    const inbox = new FakeInbox();
    // 假時鐘在過去（2026-11-30），排的 alarm 會被真的執行環境立刻觸發，在背景跑匯出、印 log，
    // 測試檔結束後還在印就變成 Vitest 的 unhandled error（CI 的 Ubuntu 上出現過）。這個檔案的測試都手動呼叫 work／step，
    // 所以讓真的 alarm 什麼都不做；setAlarmAt 照常執行，寫入次數的計算不變。
    Object.assign(vault, { missing: [], cipher: vaultCipher(key), base: "gleaner-test", bucket, notion, inbox, clock: () => clock.now,
      alarm: async () => {} });
    vault.setMeta("notes_done", 1);
    await vault.checkConfig();
    const run = async () => { for (let i = 0; i < 200; i++) if (!(await vault.step())) return; throw new Error("loop"); };
    return fn({ vault, notion, bucket, inbox, clock, run });
  });
}

describe("/export 進度通知（#86）", () => {
  it("/export 之後匯出做完就通知 InboxDO；平常的定時匯出不通知", async () => {
    await setup(async ({ vault, notion, inbox, clock }) => {
      notion.add("p1", "一");
      await vault.scan();
      for (let i = 0; i < 5; i++) await vault.work();
      expect(inbox.progress).toBe(0);
      await vault.exportNow();
      clock.now += 60;
      for (let i = 0; i < 5; i++) await vault.work();
      expect(inbox.progress).toBeGreaterThanOrEqual(1);
      const seen = inbox.progress;
      // 通知過完成的那一次後不再通知（直到下一次 /export）。
      await vault.scan();
      for (let i = 0; i < 5; i++) await vault.work();
      expect(inbox.progress).toBe(seen);
    });
  });

  it("用量熔斷中：/export 之後立刻回報 InboxDO 並標成暫停，不讓進度空轉 30 分鐘（#93）", async () => {
    await setup(async ({ vault, notion, inbox, clock }) => {
      notion.add("p1", "一");
      await vault.exportNow();
      vault.setMeta("usage_break_until", clock.now + 3600);
      await vault.work();
      expect(inbox.progress).toBe(1);
      expect(vault.exportProgress(clock.now - 10).stalled).toBe("usage");
    });
  });

  it("一直失敗在退避重試：第 3 次失敗後回報 InboxDO 並標成重試中（#93）", async () => {
    await setup(async ({ vault, notion, inbox, clock }) => {
      notion.listCards = async () => { throw new Error("notion down"); };
      await vault.exportNow();
      await vault.work();
      await vault.work();
      expect(inbox.progress).toBe(0);
      expect(vault.exportProgress(clock.now - 10).stalled).toBeNull();
      await vault.work();
      expect(inbox.progress).toBe(1);
      expect(vault.exportProgress(clock.now - 10).stalled).toBe("failing");
    });
  });

  it("記下最近一次有匯出東西的時間與數量，沒東西要更新時用來說明", async () => {
    await setup(async ({ vault, notion, clock }) => {
      notion.add("p1", "一");
      notion.add("p2", "二");
      await vault.scan();
      for (let i = 0; i < 10; i++) await vault.work();
      expect(vault.exportProgress(0).lastExport).toEqual({ at: clock.now, cards: 2, images: 0 });
      // 匯出那一分鐘內編輯過的卡片，下一次掃描會再匯出一次（既有規則），這一輪也算。
      clock.now += 900;
      await vault.scan();
      for (let i = 0; i < 10; i++) await vault.work();
      const at = clock.now;
      expect(vault.exportProgress(0).lastExport).toEqual({ at, cards: 2, images: 0 });
      // 沒東西要更新的一輪不覆寫。
      clock.now += 900;
      await vault.scan();
      for (let i = 0; i < 5; i++) await vault.work();
      expect(vault.exportProgress(0).lastExport).toEqual({ at, cards: 2, images: 0 });
    });
  });
});

describe("/export 回報上次回報之後的新增、修改、刪除（2026-12-04）", () => {
  it("包含定時匯出先做掉的變動；回報完成後下一次從這裡重新算", async () => {
    await setup(async ({ vault, notion, clock, run }) => {
      notion.add("p1", "一");
      notion.add("p2", "二");
      clock.now += 1;
      await vault.exportNow();
      await vault.work();
      await run();
      await vault.work();
      expect(vault.exportProgress(0).summary).toEqual({ added: 2, modified: 0, deleted: 0 });
      // 定時匯出（沒有 /export）先處理掉的變動：改 p1、加 p3、刪 p2。
      clock.now += 900;
      notion.pages.get("p1")!.edited = "2026-11-30T00:05:00.000Z";
      notion.add("p3", "三");
      notion.pages.delete("p2");
      await vault.scan();
      await run();
      clock.now += 900;
      await vault.exportNow();
      await vault.work();
      await run();
      await vault.work();
      expect(vault.exportProgress(0).summary).toEqual({ added: 1, modified: 1, deleted: 1 });
      // 上一次 /export 已經回報過：沒有新變動時三項都是 0。
      clock.now += 900;
      await vault.exportNow();
      await vault.work();
      await run();
      expect(vault.exportProgress(0).summary).toEqual({ added: 0, modified: 0, deleted: 0 });
    });
  });
});

describe("/export 的開始時間（#86）", () => {
  it("回傳 VaultDO 自己的開始時間；立刻跑完的掃描算在這次 /export 裡", async () => {
    await setup(async ({ vault, notion, clock }) => {
      notion.add("p1", "一");
      const { startedAt } = await vault.exportNow();
      expect(startedAt).toBe(clock.now);
      await vault.work();
      // InboxDO 收到回應時自己的時鐘可能已經晚了幾百毫秒；用 VaultDO 的時間才不會把這次掃描當成「還沒掃」。
      expect(vault.exportProgress(startedAt).scanned).toBe(true);
    });
  });
});

describe("掃描途中又收到 /export（審查 ④）", () => {
  it("這次掃描不清掉新的要求，下一步再掃一次，進度才算完成", async () => {
    await setup(async ({ vault, notion }) => {
      notion.add("p1", "一");
      let startedAt = 0;
      const list = notion.listCards.bind(notion);
      notion.listCards = async () => {
        notion.listCards = list;
        startedAt = (await vault.exportNow()).startedAt;
        return list();
      };
      await vault.scan();
      await vault.step();
      expect(vault.meta("scan_due")).toBe("1");
      await vault.step();
      expect(vault.exportProgress(startedAt).scanned).toBe(true);
    });
  });
});

describe("用量保護", () => {
  it("記錄本月寫入次數與儲存量，/status 看得到", async () => {
    await setup(async ({ vault, notion, run }) => {
      notion.add("p1", "一");
      notion.add("p2", "二");
      await vault.scan(); await run();
      const usage = vault.stats().usage;
      expect(usage.puts).toBe(2);
      expect(usage.storedBytes).toBeGreaterThan(0);
      expect(usage.paused).toBeNull();
    });
  });

  it("本月寫入次數到上限就暫停匯出、通知一次；下個月自動恢復", async () => {
    await setup(async ({ vault, notion, bucket, inbox, clock, run }) => {
      notion.add("p1", "一");
      vault.setMeta("usage_puts", PUT_LIMIT);
      vault.setMeta("usage_month", "202611");
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(0);
      expect(vault.stats().usage.paused).toBe("puts");
      expect(inbox.reports).toEqual(["202611:puts"]);
      await vault.scan(); await run();
      expect(inbox.reports).toHaveLength(1); // 同一個月只回報一次
      clock.now = Date.UTC(2026, 11, 1) / 1000; // 換月
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(1);
      expect(vault.stats().usage).toMatchObject({ puts: 1, paused: null });
    });
  });

  it("回報 InboxDO 失敗時不記下，下次暫停時再回報（#51）", async () => {
    await setup(async ({ vault, notion, inbox, run }) => {
      notion.add("p1", "一");
      vault.setMeta("usage_puts", PUT_LIMIT);
      vault.setMeta("usage_month", "202611");
      const ok = inbox.reportVaultPause.bind(inbox);
      inbox.reportVaultPause = async () => { throw new Error("rpc failed"); };
      await vault.scan(); await run();
      expect(inbox.reports).toEqual([]);
      inbox.reportVaultPause = ok;
      await vault.scan(); await run();
      expect(inbox.reports).toEqual(["202611:puts"]);
    });
  });

  it("儲存量到上限就暫停；刪掉卡片讓儲存量降下來後恢復（刪除不受暫停影響）", async () => {
    await setup(async ({ vault, notion, bucket, clock, run }) => {
      notion.add("p1", "一");
      await vault.scan(); await run();
      vault.sql.exec("UPDATE vault_cards SET bytes = ?", STORAGE_LIMIT_BYTES); // 假裝已經存了很多
      clock.now += 601; // 直接改資料庫繞過了已存大小的快取（每 10 分鐘重算）：等過了這段時間再掃描
      notion.add("p2", "二");
      await vault.scan(); await run();
      expect(bucket.objects.size).toBe(1);
      expect(vault.stats().usage.paused).toBe("storage");
      notion.pages.delete("p1");
      await vault.scan(); await run();
      expect(vault.stats().usage.paused).toBeNull();
      expect([...bucket.objects.keys()].length).toBe(1); // p1 刪掉、p2 寫進去
    });
  });

  it("R2 用量的數字在 /usage；/status 只在暫停時說原因（2026-11-30 搬家）", () => {
    const base = { events: {}, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: null, oldestWaitingSeconds: null };
    const vault = { ready: true, missing: [], cards: 7, pending: 0, degraded: 0, failed: 0, deleteBlocked: 0, lastScanAt: null,
      usage: { puts: 1234, putLimit: 100000, storedBytes: 5e6, storageLimit: 8e9, paused: null } };
    expect(statusText({ ...base, vault })).not.toContain("R2");
    const text = usageCloudflareText({ rows: usageRows({}), vault, at: { now: 0, timeZone: "Asia/Taipei" } });
    expect(text).toContain("░░░░░░░░░░ R2 寫入 1%（Gleaner 自訂上限：1,234／10.0 萬 次）");
    expect(text).toContain("░░░░░░░░░░ R2 儲存 0%（Gleaner 自訂上限：約 5.0 MB／8.0 GB）");
    expect(text).toContain("R2 讀取：Gleaner 看不到");
    expect(statusText({ ...base, vault: { ...vault, usage: { ...vault.usage, paused: "puts" } } }))
      .toContain("已暫停匯出：本月 Worker 寫入 R2 的次數到了上限");
  });
});
