// /export 與 /status 的匯出狀態（ADR 0004：使用者要求的手動同步）。假的 Notion、Telegram 與 VaultDO，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { messageKind, parseUpdate } from "../src/core/message.ts";
import { statusText } from "../src/core/status-text.ts";
import { BOT_COMMANDS, HELP_TEXT } from "../src/telegram.ts";

const OWNER = 42;
const START = 1800000000;

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  async probe() {}
}
class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ chat: number; text: string; replyTo?: number }> = [];
  async send(chat: number, text: string, replyTo?: number) { this.sent.push({ chat, text, replyTo }); return 900 + this.sent.length; }
  edits: Array<{ text: string; messageId: number }> = [];
  async edit(chat: number, text: string, messageId: number) { this.edits.push({ text, messageId }); return messageId; }
  async notify() { return 800; }
}
interface ExportResult { ready: boolean; missing: string[]; retriedImages: number; deleteBlocked?: number; deleteConfirmed?: number;
  startedAt?: number }
interface ExportProgress { ready: boolean; scanned: boolean; done: number; pendingCards: number; pendingImages: number; failed: number; paused: string | null;
  stalled?: string | null;
  lastExport?: { at: number; cards: number; images: number } | null }
class FakeVault {
  calls = 0;
  result: ExportResult = { ready: true, missing: [], retriedImages: 0 };
  state = { ready: true, missing: [], cards: 12, pending: 3, degraded: 1, failed: 0, lastScanAt: START - 300 };
  progress: ExportProgress = { ready: true, scanned: true, done: 3, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
  since: number[] = [];
  async exportNow(_options?: { confirmDelete?: boolean }) { this.calls++; return this.result; }
  async stats() { return this.state; }
  async exportProgress(since: number) { this.since.push(since); return this.progress; }
}

async function setup() {
  const telegram = new FakeTelegram();
  const vault = new FakeVault();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion: new FakeNotion(), telegram, vault, owner: OWNER, clock: () => clock.now });
  });
  let n = 1;
  return {
    telegram, vault, clock, stub,
    async share(text: string) {
      const id = n++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, START);
      await stub.ingest(id, share, new Date(START * 1000).toISOString());
    },
    async drain() {
      for (let i = 0; i < 10; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
  };
}

describe("/export", () => {
  it("是指令，也列在說明與指令選單", () => {
    expect(messageKind("/export", [])).toBe("export");
    expect(messageKind("/export@GleanerBot", [])).toBe("export");
    expect(BOT_COMMANDS.map(([c]) => c)).toContain("export");
    expect(HELP_TEXT).toContain("/export");
  });

  it("立即匯出一次，回覆開始匯出與重試的圖片數", async () => {
    const t = await setup();
    t.vault.result = { ready: true, missing: [], retriedImages: 2 };
    await t.share("/export");
    await t.drain();
    expect(t.vault.calls).toBe(1);
    const text = t.telegram.sent.find((s) => s.replyTo === 1)?.text;
    expect(text).toContain("重試 2 張只在 Notion 的圖片");
  });

  it("回覆變成進度條，持續編輯同一則訊息到匯出完成；最多每 20 秒編輯一次", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: false, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    expect(t.telegram.sent).toHaveLength(1);
    Object.assign(t.vault.progress, { scanned: true, done: 2, pendingCards: 8 });
    t.clock.now += 5;
    await runInDurableObject(t.stub, (instance) => instance.alarm());
    // 還沒到編輯時間：不重算進度、不編輯（2026-11-30 起進度只在要編輯時才算）。
    expect(t.telegram.edits).toEqual([]);
    expect(t.vault.since).toEqual([]);
    t.clock.now += 20;
    await t.drain();
    expect(t.vault.since).toContain(START);
    expect(t.telegram.edits.at(-1)?.text).toContain("██░░░░░░░░ 2/10（20%）");
    Object.assign(t.vault.progress, { done: 10, pendingCards: 0 });
    // 下一次排定的更新（最多 20 秒後）就收尾。
    t.clock.now += 20;
    await t.drain();
    expect(t.telegram.edits.at(-1)?.text).toContain("匯出完成\n██████████ 10/10（100%）");
    const edits = t.telegram.edits.length;
    t.clock.now += 60;
    await t.drain();
    expect(t.telegram.edits).toHaveLength(edits);
    expect(await runInDurableObject(t.stub, (instance) => instance.metaText("export_reply"))).toBe("");
  });

  it("進度從 VaultDO 開始匯出的時間算，不用 InboxDO 收到回應的時間（#86：掃描比收到回應早完成時卡到下一次定時掃描）", async () => {
    const t = await setup();
    t.vault.result = { ready: true, missing: [], retriedImages: 0, startedAt: START - 3 };
    await t.share("/export");
    await t.drain();
    t.clock.now += 20;
    await t.drain();
    expect(t.vault.since).toContain(START - 3);
    expect(t.vault.since).not.toContain(START);
  });

  it("一直讀不到匯出進度：30 分鐘後照樣收尾，不再每 20 秒醒來（審查 ②）", async () => {
    const t = await setup();
    t.vault.exportProgress = async () => { throw new Error("rpc failed"); };
    await t.share("/export");
    await t.drain();
    t.clock.now += 31 * 60;
    await t.drain();
    expect(t.telegram.edits.at(-1)?.text).toContain("讀不到匯出進度");
    expect(await runInDurableObject(t.stub, (instance) => instance.metaText("export_reply"))).toBe("");
  });

  it("連傳兩次 /export：前一則改成「改由後面那則顯示」並收尾（審查 ⑤）", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: true, done: 1, pendingCards: 4, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    const first = t.telegram.sent[0];
    t.clock.now += 5;
    await t.share("/export");
    await t.drain();
    const edit = t.telegram.edits.filter((e) => e.messageId === 901).at(-1);
    expect(edit?.text).toContain("改由後面那則 /export 顯示");
    expect(first.replyTo).toBe(1);
    const states = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql.exec("SELECT message_id, state FROM replies ORDER BY rowid").toArray());
    expect(states[0]).toMatchObject({ state: "done" });
  });

  it("30 分鐘還沒完成就收尾，留在背景處理", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: true, done: 1, pendingCards: 4, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    t.clock.now += 31 * 60;
    await t.drain();
    expect(t.telegram.edits.at(-1)?.text).toContain("超過 30 分鐘還沒完成");
    expect(await runInDurableObject(t.stub, (instance) => instance.metaText("export_reply"))).toBe("");
  });

  it("VaultDO 回報進度時立刻編輯，不等下一次 alarm（#86）", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: false, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    Object.assign(t.vault.progress, { scanned: true, done: 4, pendingCards: 0 });
    // 剛送出 1 秒：完成的那一版不受 20 秒間隔限制，立刻編輯。
    t.clock.now += 1;
    await t.stub.reportExportProgress();
    expect(t.telegram.edits.at(-1)?.text).toContain("匯出完成\n██████████ 4/4（100%）");
    expect(await runInDurableObject(t.stub, (instance) => instance.metaText("export_reply"))).toBe("");
    // 沒有在追蹤的 /export 時什麼都不做。
    const edits = t.telegram.edits.length;
    await t.stub.reportExportProgress();
    expect(t.telegram.edits).toHaveLength(edits);
  });

  it("還沒完成的進度仍然最多每 20 秒編輯一次", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: false, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    Object.assign(t.vault.progress, { scanned: true, done: 1, pendingCards: 5 });
    t.clock.now += 1;
    await t.stub.reportExportProgress();
    expect(t.telegram.edits).toEqual([]);
    t.clock.now += 20;
    await t.stub.reportExportProgress();
    expect(t.telegram.edits.at(-1)?.text).toContain("1/6");
  });

  it("alarm 正在重算進度時 VaultDO 回報完成：不略過，等 alarm 那次結束後立刻再算並編輯（#93）", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: false, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    // alarm 的進度重算卡在讀 VaultDO（還是舊進度），途中 VaultDO 回報完成。
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const real = t.vault.exportProgress.bind(t.vault);
    let waiting = false;
    t.vault.exportProgress = async (since: number) => {
      const p = { ...t.vault.progress };
      waiting = true;
      await gate;
      t.vault.exportProgress = real;
      return { ...p, since } as unknown as ExportProgress;
    };
    t.clock.now += 21;
    // alarm 的重算已經讀到舊進度、正在等；這時 VaultDO 回報完成（回報排進「做完再跑一次」）。
    const alarm = runInDurableObject(t.stub, (instance) => instance.replies.refreshProgressReplies());
    await vi.waitFor(() => expect(waiting).toBe(true));
    Object.assign(t.vault.progress, { scanned: true, done: 4, pendingCards: 0 });
    const report = t.stub.reportExportProgress();
    const replies = (i: unknown) => (i as { replies: { again: Map<string, unknown> } }).replies;
    await vi.waitFor(async () => expect(await runInDurableObject(t.stub, (i) => replies(i).again.has("progress"))).toBe(true));
    open();
    await alarm;
    await report;
    // 不等下一次 alarm：回報那邊在 alarm 的重算結束後再算一次，立刻送出完成的那一版。
    expect(t.telegram.edits.at(-1)?.text).toContain("匯出完成\n██████████ 4/4（100%）");
  });

  it("VaultDO 熔斷或一直失敗時立刻收尾並說明，不空轉 30 分鐘（#93）", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: false, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
    await t.share("/export");
    await t.drain();
    Object.assign(t.vault.progress, { stalled: "failing" });
    t.clock.now += 1;
    await t.stub.reportExportProgress();
    expect(t.telegram.edits.at(-1)?.text).toBe("匯出暫時失敗，會在背景自動重試；可以傳 /status 查看。");
    expect(await runInDurableObject(t.stub, (instance) => instance.metaText("export_reply"))).toBe("");
  });

  it("沒有要更新的卡片時說明上次匯出的時間與數量，不只顯示 0/0（#86）", async () => {
    const t = await setup();
    t.vault.progress = { ready: true, scanned: true, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null,
      lastExport: { at: START - 900, cards: 41, images: 26 } };
    await t.share("/export");
    await t.drain();
    t.clock.now += 1;
    await t.stub.reportExportProgress();
    const text = t.telegram.edits.at(-1)?.text ?? "";
    expect(text).toContain("卡片都已經是最新的");
    expect(text).toMatch(/上次匯出是 \d{2}\/\d{2} \d{2}:\d{2}，匯出了 41 張卡片、26 張圖片/u);
    expect(text).not.toContain("0/0");
  });

  it("匯出還沒設定好時說缺哪些設定（只列名稱，不列值）", async () => {
    const t = await setup();
    t.vault.result = { ready: false, missing: ["GLEANER_VAULT_KEY"], retriedImages: 0 };
    await t.share("/export");
    await t.drain();
    const text = t.telegram.sent.find((s) => s.replyTo === 1)?.text;
    expect(text).toContain("還沒設定好");
    expect(text).toContain("GLEANER_VAULT_KEY");
  });
});

describe("同時的指令（審查 ⑥）", () => {
  it("同名的準備工作正在跑時，後到的不會被略過：等前一次結束後再跑一次", async () => {
    const t = await setup();
    const runs = await runInDurableObject(t.stub, async (instance) => {
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const replies = (instance as unknown as { replies: { exclusive(n: string, w: () => Promise<void>): Promise<void> } }).replies;
      const a = replies.exclusive("status", async () => { order.push("a"); await gate; });
      const b = replies.exclusive("status", async () => { order.push("b"); });
      release();
      await Promise.all([a, b]);
      return order;
    });
    expect(runs).toEqual(["a", "b"]);
  });
});

describe("/export 確認刪除", () => {
  it("大量刪除被擋下時回覆提示；傳「/export 確認刪除」才確認", async () => {
    const t = await setup();
    const calls: Array<{ confirmDelete?: boolean } | undefined> = [];
    t.vault.exportNow = async (options) => { calls.push(options); return { ready: true, missing: [], retriedImages: 0,
      deleteBlocked: options?.confirmDelete ? 0 : 6, deleteConfirmed: options?.confirmDelete ? 6 : 0 }; };
    await t.share("/export");
    await t.drain();
    expect(t.telegram.sent.find((s) => s.replyTo === 1)?.text).toContain("有 6 張卡片從 Notion 卡片資料庫消失");
    await t.share("/export 確認刪除");
    await t.drain();
    expect(calls).toEqual([{ confirmDelete: false }, { confirmDelete: true }]);
    expect(t.telegram.sent.find((s) => s.replyTo === 2)?.text).toContain("會從 Obsidian 刪除 6 張");
  });
});

describe("/status 的匯出狀態", () => {
  it("列出已匯出、處理中、只在 Notion 的圖片與上次掃描時間", async () => {
    const t = await setup();
    await t.share("/status");
    await t.drain();
    expect(t.telegram.sent.find((s) => s.replyTo === 1)?.text)
      .toContain("匯出到 Obsidian\n已匯出 12 張・處理中 3・只在 Notion 的圖片 1・失敗 0\n上次掃描：5 分鐘前");
  });

  it("打開「卡片完整副本」時列出存了幾張；關著時不列（#308）", () => {
    const base = { events: {}, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: null, oldestWaitingSeconds: null };
    const vault = { ready: true, cards: 3, pending: 0, degraded: 0, failed: 0 };
    expect(statusText({ ...base, vault: { ...vault, copies: { cards: 2, waiting: 1, failed: 0 } } })).toContain("完整副本：已存 2 張・等待中 1・失敗 0");
    expect(statusText({ ...base, vault: { ...vault, copies: null } })).not.toContain("完整副本");
    const checks = { cards: 5, different: 1, unsure: 0, edited: 2, last: null };
    expect(statusText({ ...base, vault: { ...vault, copies: { cards: 2, waiting: 1, failed: 0, checks } } }))
      .toContain("和 Notion 比對：比過 5 張・不一樣 1・原因不明 0・在 Notion 改過 2\n上次比對：還沒比對過");
  });

  it("沒設定時說還沒設定；沒有 VaultDO 時不顯示", () => {
    const base = { events: {}, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: null, oldestWaitingSeconds: null };
    expect(statusText({ ...base, vault: { ready: false, missing: ["VAULT_BUCKET", "GLEANER_VAULT_KEY"] } }))
      .toContain("匯出到 Obsidian\n還沒設定好（缺 VAULT_BUCKET、GLEANER_VAULT_KEY）；加密密碼可以在管理畫面「設定」分頁輸入");
    expect(statusText({ ...base, vault: { ready: false, missing: ["VAULT_BUCKET"] } })).not.toContain("加密密碼");
    expect(statusText(base)).not.toContain("匯出到 Obsidian");
  });
});
