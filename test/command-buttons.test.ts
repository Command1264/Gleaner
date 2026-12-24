// 指令回覆下方的按鈕（#117）：/usage 切換畫面、/export 的「確認刪除」；英文參數為主、中文別名。
// 假的 Telegram 與 VaultDO，不連網。/backfill 的「確認補讀」在 backfill.test.ts。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/core/message.ts";
import { commandArgs, commandData, isConfirmDelete, parseCommandPress } from "../src/core/command-buttons.ts";
import { usageQuery } from "../src/core/usage.ts";
import { BOT_COMMANDS, HELP_TEXT, Telegram } from "../src/telegram.ts";

const OWNER = 42;
const START = 1800000000; // 2027-01-15 08:00 UTC

type Button = { text: string; data: string; sameRow?: boolean };
class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ text: string; replyTo: number; buttons: Button[] }> = [];
  async send(_chat: number, text: string, replyTo: number, buttons: Button[] = []) {
    this.sent.push({ text, replyTo, buttons });
    return 900 + this.sent.length;
  }
  edits: Array<{ text: string; messageId: number; buttons: Button[] }> = [];
  async edit(_chat: number, text: string, messageId: number, buttons: Button[] = []) {
    this.edits.push({ text, messageId, buttons });
    return messageId;
  }
  answers: Array<{ id: string; text: string }> = [];
  async answer(id: string, text: string) { this.answers.push({ id, text }); }
  async notify() { return 800; }
}
class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  async probe() {}
}
class FakeVault {
  options: Array<{ confirmDelete?: boolean }> = [];
  async exportNow(options: { confirmDelete?: boolean }) {
    this.options.push(options);
    const confirmed = Boolean(options.confirmDelete);
    return { ready: true, missing: [], retriedImages: 0, deleteBlocked: confirmed ? 0 : 6, deleteConfirmed: confirmed ? 6 : 0,
      startedAt: START };
  }
  async exportProgress() {
    return { ready: true, scanned: false, done: 0, pendingCards: 0, pendingImages: 0, failed: 0, paused: null };
  }
  async stats() { return { ready: true, missing: [], cards: 0, pending: 0, degraded: 0, failed: 0, lastScanAt: null }; }
  async exchangeUsage() { return {}; }
  async usageHistory() { return []; }
}

async function setup({ vault = null as FakeVault | null } = {}) {
  const telegram = new FakeTelegram();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion: new FakeNotion(), telegram, vault, owner: OWNER, clock: () => clock.now });
  });
  let n = 1;
  return {
    telegram, clock, stub,
    async share(text: string) {
      const id = n++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, START);
      await stub.ingest(id, share, new Date(START * 1000).toISOString());
    },
    press(id: string, data: string) {
      return runInDurableObject(stub, (instance) => instance.pressButton(id, data));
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

describe("指令按鈕的資料格式", () => {
  it("callback_data 是「指令:動作:訊息編號」，不超過 Telegram 的 64 bytes；其他格式不認", () => {
    const longest = commandData("usage", "cloudflare", Number.MAX_SAFE_INTEGER);
    expect(new TextEncoder().encode(longest).length).toBeLessThanOrEqual(64);
    expect(parseCommandPress("usage:history:12")).toEqual({ kind: "usage", action: "history", messageNumber: 12 });
    expect(parseCommandPress("export:confirm-delete:3")).toEqual({ kind: "export", action: "confirm-delete", messageNumber: 3 });
    expect(parseCommandPress("taxonomy:undo:5")).toEqual({ kind: "taxonomy", action: "undo", messageNumber: 5 });
    for (const bad of ["usage:history", "status:now:1", "usage:x:0", "usage:HISTORY:1", "undo:1", "unblock:2"]) {
      expect(parseCommandPress(bad)).toBeNull();
    }
  });

  it("參數英文為主、大小寫不拘，中文是別名", () => {
    expect(commandArgs("/usage@GleanerBot History 2026-11")).toEqual(["history", "2026-11"]);
    expect(usageQuery("/usage HISTORY")).toEqual({ kind: "history" });
    expect(usageQuery("/usage 歷史")).toEqual({ kind: "history" });
    for (const text of ["/export confirm-delete", "/export Confirm-Delete", "/export 確認刪除"]) expect(isConfirmDelete(text)).toBe(true);
    expect(isConfirmDelete("/export")).toBe(false);
  });

  it("選單順序：/status、/usage、/pause、/resume、/block、/export、/audit、/find、/retry、/backfill、/help；說明先寫英文、中文別名在括號", () => {
    expect(BOT_COMMANDS.map(([c]) => c)).toEqual(["status", "usage", "pause", "resume", "block", "export", "audit", "find", "retry", "backfill", "help"]);
    expect(HELP_TEXT).toContain("「/audit apply 1 3」（套用）");
    expect(HELP_TEXT).toContain("「/usage history」（歷史）");
    expect(HELP_TEXT).toContain("「/export confirm-delete」（確認刪除）");
    expect(HELP_TEXT).toContain("「/backfill confirm」（確認）");
    expect(HELP_TEXT).toContain("「title: 你的名稱」");
  });

  it("Telegram：sameRow 的按鈕排在前一個按鈕的同一列", async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: { message_id: 5, chat: { id: 1 } } });
    }) as unknown as typeof fetch;
    const telegram = new Telegram("t", { fetcher, wait: async () => {} });
    await telegram.send(1, "x", 2, [{ text: "A", data: "a" }, { text: "B", data: "b", sameRow: true }, { text: "C", data: "c" }]);
    expect((bodies[0] as { reply_markup: unknown }).reply_markup).toEqual({ inline_keyboard: [
      [{ text: "A", callback_data: "a" }, { text: "B", callback_data: "b" }], [{ text: "C", callback_data: "c" }]] });
  });
});

describe("/usage 的按鈕", () => {
  it("摘要附「Cloudflare 明細」「Claude 明細」「歷史」與最近 3 個月；明細頁可以回到摘要（#116）", async () => {
    const t = await setup();
    await t.share("/usage");
    await t.drain();
    const first = t.telegram.sent[0];
    expect(first.text.split("\n")[0]).toBe("Gleaner 用量摘要");
    // 一列最多 3 個按鈕，文字才不會被 Telegram 截掉：摘要與歷史、兩個明細、月份各一列。
    expect(first.buttons).toEqual([
      { text: "歷史", data: "usage:history:1" },
      { text: "Cloudflare 明細", data: "usage:cloudflare:1" }, { text: "Claude 明細", data: "usage:claude:1", sameRow: true },
      { text: "2027-01", data: "usage:2027-01:1" }, { text: "2026-12", data: "usage:2026-12:1", sameRow: true },
      { text: "2026-11", data: "usage:2026-11:1", sameRow: true },
    ]);
    await t.press("cb-1", "usage:cloudflare:1");
    expect(t.telegram.edits[0].text.split("\n")[0]).toBe("Cloudflare 用量明細");
    expect(t.telegram.edits[0].buttons.slice(0, 3)).toEqual([{ text: "摘要", data: "usage:now:1" },
      { text: "歷史", data: "usage:history:1", sameRow: true }, { text: "Claude 明細", data: "usage:claude:1" }]);
    await t.press("cb-2", "usage:claude:1");
    expect(t.telegram.edits[1].text.split("\n")[0]).toBe("Claude 用量明細");
    // 打字的寫法也能直接看明細。
    await t.share("/usage Cloudflare");
    await t.drain();
    expect(t.telegram.sent[1].text.split("\n")[0]).toBe("Cloudflare 用量明細");
  });

  it("本期的回覆附「歷史」與最近 3 個月的按鈕；按下就把同一則訊息改成那個畫面", async () => {
    const t = await setup();
    await t.share("/usage");
    await t.drain();
    expect(t.telegram.sent).toHaveLength(1);
    const first = t.telegram.sent[0];
    expect(first.text).toContain("Gleaner 用量");
    expect(first.buttons.map((b) => b.data)).toEqual(expect.arrayContaining(["usage:history:1", "usage:2027-01:1",
      "usage:2026-12:1", "usage:2026-11:1"]));
    expect(first.buttons.map((b) => b.data)).not.toContain("usage:now:1");

    await t.press("cb-1", "usage:history:1");
    expect(t.telegram.answers).toEqual([{ id: "cb-1", text: "" }]);
    expect(t.telegram.edits).toHaveLength(1);
    expect(t.telegram.edits[0].messageId).toBe(901);
    expect(t.telegram.edits[0].text).toContain("Gleaner 用量歷史");
    expect(t.telegram.edits[0].buttons.map((b) => b.data)).toEqual(expect.arrayContaining(["usage:now:1", "usage:2027-01:1"]));
    expect(t.telegram.edits[0].buttons.map((b) => b.data)).not.toContain("usage:history:1");

    await t.press("cb-2", "usage:2026-12:1");
    expect(t.telegram.edits[1].text).toContain("Gleaner 用量明細：2026-12（UTC）");

    await t.press("cb-3", "usage:now:1");
    expect(t.telegram.edits[2].text.split("\n")[0]).toBe("Gleaner 用量摘要");
    expect(t.telegram.edits[2].buttons).toEqual(first.buttons);
    // 只編輯，不另發新訊息。
    expect(t.telegram.sent).toHaveLength(1);
  });

  it("打字的寫法照常：「/usage history」「/usage 歷史」「/usage 2026-11」", async () => {
    const t = await setup();
    await t.share("/usage history");
    await t.share("/usage 歷史");
    await t.share("/usage 2026-11");
    await t.drain();
    expect(t.telegram.sent.map((s) => s.text.split("\n")[0])).toEqual(["Gleaner 用量歷史", "Gleaner 用量歷史",
      "Gleaner 用量明細：2026-11（UTC）"]);
    expect(t.telegram.sent[2].buttons.map((b) => b.data)).toEqual(expect.arrayContaining(["usage:now:3", "usage:history:3"]));
  });

  it("找不到原本的指令（太舊或不是這個指令）時說明，不改任何訊息", async () => {
    const t = await setup();
    await t.share("/status");
    await t.drain();
    await t.press("cb-1", "usage:history:1");
    await t.press("cb-2", "usage:history:99");
    expect(t.telegram.answers).toEqual([{ id: "cb-1", text: "這則回覆太舊了，請重新傳 /usage。" },
      { id: "cb-2", text: "這則回覆太舊了，請重新傳 /usage。" }]);
    expect(t.telegram.edits).toEqual([]);
  });
});

describe("/export 的「確認刪除」按鈕", () => {
  it("照常立即匯出；刪除保護擋下時才附按鈕，按下就確認刪除並更新同一則訊息", async () => {
    const vault = new FakeVault();
    const t = await setup({ vault });
    await t.share("/export");
    await t.drain();
    expect(vault.options).toEqual([{ confirmDelete: false }]);
    const first = t.telegram.sent[0];
    expect(first.text).toContain("有 6 張卡片從 Notion 卡片資料庫消失");
    expect(first.text).toContain("按下面的「確認刪除」（或傳「/export confirm-delete」）");
    expect(first.buttons).toEqual([{ text: "確認刪除", data: "export:confirm-delete:1" }]);

    await t.press("cb-1", "export:confirm-delete:1");
    expect(vault.options).toEqual([{ confirmDelete: false }, { confirmDelete: true }]);
    expect(t.telegram.answers).toEqual([{ id: "cb-1", text: "已確認，開始刪除。" }]);
    expect(t.telegram.edits[0]).toMatchObject({ messageId: 901, buttons: [] });
    expect(t.telegram.edits[0].text).toContain("已確認：會從 Obsidian 刪除 6 張");
    // 按過之後按鈕已經拿掉；舊畫面再按一次不重複確認。
    await t.press("cb-2", "export:confirm-delete:1");
    expect(t.telegram.answers.at(-1)).toEqual({ id: "cb-2", text: "這個按鈕已經用過了，或這次沒有要確認的刪除。" });
    expect(vault.options).toHaveLength(2);
  });

  it("沒有被擋下的刪除時不附按鈕；打字「/export confirm-delete」（大小寫不拘、別名「確認刪除」）照常確認", async () => {
    const vault = new FakeVault();
    const t = await setup({ vault });
    await t.share("/export CONFIRM-DELETE");
    await t.share("/export 確認刪除");
    await t.drain();
    expect(vault.options.every((o) => o.confirmDelete)).toBe(true);
    expect(t.telegram.sent.every((s) => s.buttons.length === 0)).toBe(true);
  });
});

describe("指令按鈕的邊界情況（#139）", () => {
  it("回覆正在送出（sending）時按按鈕：請使用者稍後再按，不改指令也不編輯訊息", async () => {
    const t = await setup();
    await t.share("/usage");
    await t.drain();
    await runInDurableObject(t.stub, (instance) => {
      instance.sql.exec("UPDATE replies SET state = 'sending' WHERE message_id = ?", `${OWNER}:1`);
    });
    await t.press("cb-1", "usage:history:1");
    expect(t.telegram.answers).toEqual([{ id: "cb-1", text: "正在更新這則訊息，請稍後再按一次。" }]);
    expect(t.telegram.edits).toEqual([]);
    const row = await runInDurableObject(t.stub, (instance) => instance.sql.exec<{ raw_text: string; state: string }>(
      "SELECT m.raw_text, r.state FROM messages m JOIN replies r ON r.message_id = m.id WHERE m.id = ?", `${OWNER}:1`).one());
    expect(row).toEqual({ raw_text: "/usage", state: "sending" });
  });

  it("按鈕指向別種指令的訊息（/usage 的按鈕指到 /export 的回覆，反之亦然）：說太舊了，不動那則訊息", async () => {
    const vault = new FakeVault();
    const t = await setup({ vault });
    await t.share("/export"); // 訊息 1
    await t.share("/usage"); // 訊息 2
    await t.drain();
    const exportsBefore = vault.options.length;
    const sentBefore = t.telegram.sent.length;
    await t.press("cb-1", "usage:history:1");
    await t.press("cb-2", "export:confirm-delete:2");
    await t.press("cb-3", "backfill:confirm:1");
    expect(t.telegram.answers).toEqual([
      { id: "cb-1", text: "這則回覆太舊了，請重新傳 /usage。" },
      { id: "cb-2", text: "這則回覆太舊了，請重新傳 /export。" },
      { id: "cb-3", text: "這則回覆太舊了，請重新傳 /backfill。" }]);
    expect(t.telegram.edits).toEqual([]);
    expect(t.telegram.sent).toHaveLength(sentBefore);
    expect(vault.options).toHaveLength(exportsBefore); // 沒有重新匯出，也沒有確認刪除
    const raws = await runInDurableObject(t.stub, (instance) => instance.sql.exec<{ id: string; raw_text: string }>(
      "SELECT id, raw_text FROM messages ORDER BY id").toArray());
    expect(raws).toEqual([{ id: `${OWNER}:1`, raw_text: "/export" }, { id: `${OWNER}:2`, raw_text: "/usage" }]);
  });
});

describe("/usage 沒有匯出服務的用量（#139）", () => {
  class BrokenVault extends FakeVault {
    override async stats(): Promise<never> { throw new Error("vault unreachable"); }
    override async usageHistory(): Promise<never> { throw new Error("vault unreachable"); }
  }

  it("歷史頁加上「數字可能偏少」；VaultDO 正常時不加；月份明細沒有任何紀錄時只回「沒有紀錄」", async () => {
    const t = await setup({ vault: new BrokenVault() });
    await t.share("/usage history");
    await t.share("/usage 2026-11");
    await t.drain();
    expect(t.telegram.sent).toHaveLength(2);
    expect(t.telegram.sent[0].text).toContain("（這次沒取到匯出服務的用量，數字可能偏少）");
    // 明細頁沒有任何紀錄時只說沒有紀錄（有紀錄時的提示由 usageDetailText 負責，見下一個測試）。
    expect(t.telegram.sent[1].text).toContain("沒有這段期間的紀錄");

    const ok = await setup({ vault: new FakeVault() });
    await ok.share("/usage history");
    await ok.drain();
    expect(ok.telegram.sent[0].text).not.toContain("數字可能偏少");
  });

  it("有紀錄的明細頁：vaultMissing 時加上「數字可能偏少」", async () => {
    const { usageDetailText } = await import("../src/core/usage.ts");
    const row = { period: "2026-11-05", metric: "worker_requests", amount: 10 };
    const text = (vaultMissing: boolean) => usageDetailText({ rows: [row], period: "2026-11", vaultMissing });
    expect(text(true)).toContain("（這次沒取到匯出服務的用量，數字可能偏少）");
    expect(text(false)).not.toContain("數字可能偏少");
  });

  it("摘要頁與 Cloudflare 明細在取不到匯出服務時照常回覆，說明暫時取不到（#148，和「沒有開啟匯出」分開）", async () => {
    const t = await setup({ vault: new BrokenVault() });
    await t.share("/usage");
    await t.share("/usage cloudflare");
    await t.drain();
    expect(t.telegram.sent).toHaveLength(2);
    expect(t.telegram.sent[0].text.split("\n")[0]).toBe("Gleaner 用量摘要");
    expect(t.telegram.sent[0].text).toContain("（這次沒取到匯出服務的用量，R2 沒有列入）");
    expect(t.telegram.sent[1].text).toContain("R2：暫時取不到匯出服務的用量");
    expect(t.telegram.sent[1].text).not.toContain("沒有開啟匯出");
  });
});
