// 管理畫面第三版（#52）的動作按鈕：/retry、/export、/backfill 的結果回給管理畫面，不在聊天室回覆。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const OWNER = 42;
const START = 1800000000;

class FakeTelegram {
  sent: string[] = [];
  async send(_chat: number, text: string) { this.sent.push(text); return 900 + this.sent.length; }
  async edit(_chat: number, text: string, messageId: number) { this.sent.push(text); return messageId; }
  async notify() { return 800; }
}

async function setup(vault: unknown = null, classifier: unknown = null) {
  const telegram = new FakeTelegram();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { telegram, vault, classifier, owner: OWNER, clock: () => START });
  });
  return { telegram, stub };
}

describe("管理畫面第三版：動作按鈕", () => {
  it("立即匯出：大量刪除被擋下時回傳確認問題，確認後用 export-delete 再送一次", async () => {
    const calls: Array<{ confirmDelete?: boolean } | undefined> = [];
    const vault = { async exportNow(options?: { confirmDelete?: boolean }) {
      calls.push(options);
      return { ready: true, missing: [], retriedImages: 0, deleteBlocked: options?.confirmDelete ? 0 : 6,
        deleteConfirmed: options?.confirmDelete ? 6 : 0, usageBreak: false, startedAt: START };
    } };
    const t = await setup(vault);
    const first = await t.stub.commandAction("export");
    expect(first.message).toContain("已開始把卡片匯出到 Obsidian");
    expect(first.message).not.toContain("確認刪除");
    expect(first.confirm).toContain("有 6 張卡片從 Notion 卡片資料庫消失");
    const second = await t.stub.commandAction("export-delete");
    expect(first.progress).toBe("export");
    expect(second).toMatchObject({ confirm: null, progress: "export" });
    expect(second.message).toContain("會從 Obsidian 刪除 6 張");
    expect(calls).toEqual([{ confirmDelete: false }, { confirmDelete: true }]);
    expect(t.telegram.sent).toEqual([]);
  });

  it("立即匯出：沒有匯出服務、還沒設定好或用量緊急模式時照實說明", async () => {
    expect((await (await setup()).stub.commandAction("export")).message).toContain("卡片匯出目前無法啟動");
    const notReady = { async exportNow() {
      return { ready: false, missing: ["VAULT_BUCKET"], retriedImages: 0, deleteBlocked: 0, deleteConfirmed: 0, usageBreak: false, startedAt: START };
    } };
    expect((await (await setup(notReady)).stub.commandAction("export")).message).toContain("缺 VAULT_BUCKET");
    const paused = { async exportNow() {
      return { ready: true, missing: [], retriedImages: 0, deleteBlocked: 0, deleteConfirmed: 0, usageBreak: true, startedAt: START };
    } };
    expect((await (await setup(paused)).stub.commandAction("export")).message).toContain("用量緊急模式中");
    const broken = { async exportNow() { throw new Error("down"); } };
    expect((await (await setup(broken)).stub.commandAction("export")).message).toContain("卡片匯出目前無法啟動");
  });

  it("重試：和 /retry 同一件事，沒有要重試的時候照實說明，不在聊天室回覆", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => {
      instance.store.setMeta("notion_pause", 1);
    });
    expect(await t.stub.commandAction("retry")).toEqual({ message: "目前沒有需要人工檢查的網址。", confirm: null, progress: null });
    expect(await runInDurableObject(t.stub, (instance) => instance.store.meta("notion_pause"))).toBe(0);
    expect(t.telegram.sent).toEqual([]);
  });

  it("暫停與恢復：回傳新的狀態給按鈕用，不會誤開補讀，不在聊天室回覆", async () => {
    const t = await setup(null, {});
    const paused = await t.stub.commandAction("pause");
    expect(paused).toMatchObject({ confirm: null, progress: null, pause: { manual: true } });
    expect(paused.pause?.text).toContain("手動暫停到");
    const state = await runInDurableObject(t.stub, (instance) => ({
      listing: instance.store.meta("backfill_listing"), paused: instance.governor.aiPaused() }));
    expect(state).toEqual({ listing: 0, paused: true });
    expect((await t.stub.dashboard()).usage.pause.manual).toBe(true);
    expect((await t.stub.commandAction("resume")).pause).toEqual({ manual: false, text: "照常進行" });
    expect(await runInDurableObject(t.stub, (instance) => instance.governor.aiPaused())).toBe(false);
    expect(t.telegram.sent).toEqual([]);
  });

  it("補讀：沒開自動分類時說明；開了就開始，進度不綁聊天室訊息，進行中再按不重複開始", async () => {
    expect((await (await setup()).stub.commandAction("backfill")).message).toBe("自動分類沒有開啟，無法補讀舊頁。");
    const t = await setup(null, {});
    const started = await t.stub.commandAction("backfill");
    expect(started).toEqual({ message: "已開始補讀舊頁。", confirm: null, progress: "backfill" });
    const meta = await runInDurableObject(t.stub, (instance) => ({
      listing: instance.store.meta("backfill_listing"), reply: instance.store.metaText("backfill_reply") }));
    expect(meta).toEqual({ listing: 1, reply: "" });
    expect((await t.stub.commandAction("backfill")).message).toContain("補讀已在進行中");
    expect(t.telegram.sent).toEqual([]);
  });

  it("進度：從畫面按「匯出」後讀得到這次匯出的進度，完成時 final；沒按過或超過 30 分鐘就沒有", async () => {
    const since: number[] = [];
    const state = { pendingCards: 2, done: 1 };
    const vault = {
      async exportNow() {
        return { ready: true, missing: [], retriedImages: 0, deleteBlocked: 0, deleteConfirmed: 0, usageBreak: false, startedAt: START - 5 };
      },
      async exportProgress(from: number) {
        since.push(from);
        return { ready: true, scanned: true, done: state.done, pendingCards: state.pendingCards, pendingImages: 0, failed: 0, paused: null };
      },
    };
    const t = await setup(vault);
    expect(await t.stub.progress()).toEqual({ export: null, backfill: null, audit: null });
    await t.stub.commandAction("export");
    const running = await t.stub.progress();
    expect(running.export).toMatchObject({ final: false });
    expect(running.export?.text).toContain("匯出到 Obsidian 中");
    // 文字進度條換成畫面的圖形進度條：只留數字，比例另外給（1／3）。
    expect(running.export?.ratio).toBeCloseTo(1 / 3);
    expect(running.export?.text).toContain("1/3（33%）");
    expect(running.export?.text).not.toContain("░");
    expect(since).toEqual([START - 5]);
    Object.assign(state, { pendingCards: 0, done: 3 });
    expect((await t.stub.progress()).export).toMatchObject({ final: true });
    await runInDurableObject(t.stub, (instance) => {
      Object.assign(instance, { clock: () => START + 31 * 60 });
    });
    expect((await t.stub.progress()).export).toBeNull();
  });

  it("進度：補讀進行中才有，文字不含聊天室訊息用的那一行；dashboard 也帶著目前的進度", async () => {
    const t = await setup(null, {});
    await t.stub.commandAction("backfill");
    const p = await t.stub.progress();
    expect(p.backfill).toMatchObject({ final: false });
    expect(p.backfill?.text).toContain("補讀：正在找收件匣裡待整理的頁面");
    expect(p.backfill?.text).not.toContain("這則訊息");
    // 還在找頁面、不知道總數：沒有比例（畫面畫無限進度條）。
    expect(p.backfill?.ratio).toBeNull();
    await runInDurableObject(t.stub, (instance) => {
      instance.store.setMeta("backfill_listing", 0);
    });
    expect((await t.stub.progress()).backfill).toBeNull();
  });
});
