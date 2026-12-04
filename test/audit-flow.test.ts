// /audit 的整個流程（#14，2026-12-04 使用者同意）：VaultDO 的向量候選 → Claude Sonnet 判斷 → 稽核建議 →
// 使用者按「全部套用」或傳「/audit apply 1 3」→ 寫進 Notion、讀回確認 → 回覆。假的 Notion、Telegram、VaultDO 與模型，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { messageKind, parseUpdate } from "../src/core/message.ts";
import type { Labels } from "../src/core/audit.ts";
import type { AuditCandidate } from "../src/core/vectors.ts";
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
  sent: Array<{ text: string; replyTo?: number; buttons?: Array<{ text: string; data: string }> }> = [];
  edits: Array<{ text: string; messageId: number; buttons?: Array<{ text: string; data: string }> }> = [];
  async send(_chat: number, text: string, replyTo?: number, buttons?: Array<{ text: string; data: string }>) {
    this.sent.push({ text, replyTo, buttons });
    return 900 + this.sent.length;
  }
  async edit(_chat: number, text: string, messageId: number, buttons?: Array<{ text: string; data: string }>) {
    this.edits.push({ text, messageId, buttons });
    return messageId;
  }
  async notify() { return 800; }
  answers: string[] = [];
  async answer(_id: string, text: string) { this.answers.push(text); }
}
const candidate = (n: number): AuditCandidate => ({ id: `p${n}`, title: `卡片${n}`, category: "生活與其他", tags: ["娛樂"],
  text: `卡片${n}\n摘要`, suggestTags: ["多 Agent"], suggestCategories: ["AI開發／多Agent與Harness"], score: 0.3 });
class FakeVault {
  candidates: AuditCandidate[] = [candidate(1), candidate(2), candidate(3)];
  done = 3;
  judged = 0;
  remaining = 0;
  calls = 0;
  marked: Array<{ id: string; category: string; tags: string[] }> = [];
  async auditCandidates(limit: number) {
    this.calls++;
    return { cards: 3, done: this.done, judged: this.judged, remaining: this.remaining, candidates: this.candidates.slice(0, limit) };
  }
  async markAudited(marks: Array<{ id: string; category: string; tags: string[] }>) { this.marked.push(...marks); }
  async stats() { return { ready: true }; }
}
class FakeAuditor {
  name = "anthropic:claude-sonnet-5-5";
  calls = 0;
  fail = false;
  /** 呼叫模型前執行（測試用來檢查這時已經回覆了什麼）。 */
  before: () => void = () => {};
  items: unknown[] = [
    { n: 1, change: true, category: "AI開發／多Agent與Harness", tags: ["多 Agent"], reason: "談多 Agent" },
    { n: 2, change: false, category: "生活與其他", tags: ["娛樂"], reason: "標對了" },
    { n: 3, change: true, category: "生活與其他", tags: ["投資"], reason: "談投資" },
  ];
  async write() {
    this.before();
    this.calls++;
    if (this.fail) throw new Error("model_down");
    return { raw: JSON.stringify({ items: this.items }), costUsd: 0.05, cache: { read: 0, write: 100 } };
  }
  async shorten() { return { raw: "{}", costUsd: 0, cache: { read: 0, write: 0 } }; }
}
class FakeCards {
  labelsOf = new Map<string, Labels>([["p1", { category: "生活與其他", tags: ["娛樂"] }],
    ["p2", { category: "生活與其他", tags: ["娛樂"] }], ["p3", { category: "生活與其他", tags: ["娛樂"] }]]);
  writes: Array<{ id: string; labels: Labels }> = [];
  /** 寫入後讀回時故意不符的卡片。 */
  broken = new Set<string>();
  async labels(id: string) { return this.labelsOf.get(id) ?? null; }
  async setLabels(id: string, labels: Labels) {
    this.writes.push({ id, labels });
    if (!this.broken.has(id)) this.labelsOf.set(id, labels);
  }
}

async function setup({ classifier = true } = {}) {
  const telegram = new FakeTelegram();
  const vault = new FakeVault();
  const auditor = new FakeAuditor();
  const cards = new FakeCards();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion: new FakeNotion(), telegram, vault, auditor, auditCards: cards, owner: OWNER,
      clock: () => clock.now, budgetUsd: 100, classifier: classifier ? { name: "fake", classify: async () => ({}) } : null });
  });
  let n = 1;
  return {
    telegram, vault, auditor, cards, clock, stub,
    async share(text: string) {
      const id = n++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, START);
      await stub.ingest(id, share, new Date(START * 1000).toISOString());
      return id;
    },
    async drain() {
      for (let i = 0; i < 10; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    press(data: string) {
      return runInDurableObject(stub, (instance) => instance.pressButton("cb-1", data));
    },
    spend() {
      return runInDurableObject(stub, (instance) => ({ total: instance.governor.monthSpend(), audit: instance.governor.auditSpend() }));
    },
  };
}

/** 回覆這則指令的訊息目前的樣子：先送出的「正在檢查…」，之後被編輯成結果（取最後一次編輯）。 */
const replyTo = (t: Awaited<ReturnType<typeof setup>>, id: number) => {
  const index = t.telegram.sent.findIndex((s) => s.replyTo === id);
  if (index < 0) return undefined;
  const messageId = 901 + index;
  const edit = t.telegram.edits.filter((e) => e.messageId === messageId).at(-1);
  return edit ? { ...t.telegram.sent[index], text: edit.text, buttons: edit.buttons } : t.telegram.sent[index];
};

describe("/audit", () => {
  it("是指令，也列在說明與指令選單", () => {
    expect(messageKind("/audit", [])).toBe("audit");
    expect(messageKind("/audit@GleanerBot apply 1", [])).toBe("audit");
    expect(BOT_COMMANDS.map(([c]) => c)).toContain("audit");
    expect(HELP_TEXT).toContain("/audit");
  });

  it("向量候選交給 Claude 判斷，只列要改的；附「全部套用」「不套用」按鈕；花費記在稽核", async () => {
    const t = await setup();
    const id = await t.share("/audit");
    await t.drain();
    expect(t.auditor.calls).toBe(1);
    const reply = replyTo(t, id)!;
    expect(reply.text).toContain("1. 卡片1");
    expect(reply.text).toContain("2. 卡片3");
    expect(reply.text).not.toContain("卡片2");
    expect(reply.buttons?.map((b) => b.text)).toEqual(["全部套用", "不套用"]);
    expect(t.cards.writes).toEqual([]);
    expect(await t.spend()).toEqual({ total: 0.05, audit: 0.05 });
  });

  it("按「全部套用」：寫進 Notion、讀回確認，原訊息改成套用結果、拿掉按鈕；再按一次不會重寫", async () => {
    const t = await setup();
    const id = await t.share("/audit");
    await t.drain();
    await t.press(`audit:apply-all:${id}`);
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    expect(t.cards.labelsOf.get("p1")).toEqual({ category: "AI開發／多Agent與Harness", tags: ["多 Agent"] });
    const edit = t.telegram.edits.at(-1)!;
    expect(edit.text).toContain("已更新 2 張");
    expect(edit.buttons ?? []).toEqual([]);
    await t.press(`audit:apply-all:${id}`);
    await t.drain();
    expect(t.cards.writes).toHaveLength(2);
  });

  it("「/audit apply 2」只套用第 2 筆；稽核建議之後 Notion 上已經改過的略過；讀回不符算失敗", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    t.cards.labelsOf.set("p1", { category: "生活與其他", tags: ["健康"] });
    const one = await t.share("/audit apply 1");
    await t.drain();
    expect(replyTo(t, one)!.text).toContain("略過");
    expect(t.cards.writes).toEqual([]);
    t.cards.broken.add("p3");
    const two = await t.share("/audit apply 2");
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p3"]);
    expect(replyTo(t, two)!.text).toContain("失敗");
  });

  it("「不套用」清掉稽核建議；之後套用說明沒有稽核建議", async () => {
    const t = await setup();
    const id = await t.share("/audit");
    await t.drain();
    await t.press(`audit:cancel:${id}`);
    await t.drain();
    expect(t.telegram.edits.at(-1)!.text).toContain("不套用");
    const apply = await t.share("/audit apply");
    await t.drain();
    expect(replyTo(t, apply)!.text).toContain("沒有可以套用的稽核建議");
    expect(t.cards.writes).toEqual([]);
  });

  it("稽核建議超過 7 天不能套用", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    t.clock.now += 8 * 86_400;
    const apply = await t.share("/audit apply");
    await t.drain();
    expect(replyTo(t, apply)!.text).toContain("沒有可以套用的稽核建議");
  });

  it("預算用完時不呼叫 Claude，只列向量候選、沒有按鈕", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => { instance.budgetUsd = 0; });
    const id = await t.share("/audit");
    await t.drain();
    expect(t.auditor.calls).toBe(0);
    const reply = replyTo(t, id)!;
    expect(reply.text).toContain("預算");
    expect(reply.text).toContain("卡片1");
    expect(reply.buttons ?? []).toEqual([]);
  });

  it("Claude 失敗時也只列向量候選", async () => {
    const t = await setup();
    t.auditor.fail = true;
    const id = await t.share("/audit");
    await t.drain();
    expect(replyTo(t, id)!.text).toContain("向量找到的候選");
  });

  it("Claude 判斷過的候選都記成已判斷（目前的標籤）；只列候選時不記", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    expect(t.vault.marked.map((m) => m.id)).toEqual(["p1", "p2", "p3"]);
    expect(t.vault.marked[0]).toEqual({ id: "p1", category: "生活與其他", tags: ["娛樂"] });
    const u = await setup();
    await runInDurableObject(u.stub, (instance) => { instance.budgetUsd = 0; });
    await u.share("/audit");
    await u.drain();
    expect(u.vault.marked).toEqual([]);
  });

  it("還有沒判斷的卡片時附「下一批」；按下去在同一則訊息判斷下一批", async () => {
    const t = await setup();
    t.vault.remaining = 5;
    const id = await t.share("/audit");
    await t.drain();
    expect(replyTo(t, id)!.buttons?.map((b) => b.text)).toEqual(["全部套用", "不套用", "下一批"]);
    t.vault.judged = 3;
    t.vault.remaining = 0;
    await t.press(`audit:next:${id}`);
    await t.drain();
    expect(t.auditor.calls).toBe(2);
    const edit = t.telegram.edits.at(-1)!;
    expect(edit.text).toContain("全部判斷完了");
    expect(edit.buttons?.map((b) => b.text)).toEqual(["全部套用", "不套用"]);
  });

  it("全部套用後：套用成功的卡片記成新標籤；還有沒判斷的卡片時結果也附「下一批」", async () => {
    const t = await setup();
    t.vault.remaining = 5;
    const id = await t.share("/audit");
    await t.drain();
    t.vault.marked = [];
    await t.press(`audit:apply-all:${id}`);
    await t.drain();
    expect(t.vault.marked).toEqual([
      { id: "p1", category: "AI開發／多Agent與Harness", tags: ["多 Agent"] },
      { id: "p3", category: "生活與其他", tags: ["投資"] },
    ]);
    const edit = t.telegram.edits.at(-1)!;
    expect(edit.text).toContain("已更新 2 張");
    expect(edit.buttons?.map((b) => b.text)).toEqual(["下一批"]);
  });

  it("「下一批」只對最新的那則有效", async () => {
    const t = await setup();
    t.vault.remaining = 5;
    const first = await t.share("/audit");
    await t.drain();
    await t.share("/audit");
    await t.drain();
    await t.press(`audit:next:${first}`);
    expect(t.telegram.answers.at(-1)).toContain("不能用");
    expect(t.auditor.calls).toBe(2);
  });

  it("指令一送出就先回覆「正在檢查」，Claude 判斷完再改同一則訊息（#30 之後，2026-12-04 使用者要求）", async () => {
    const t = await setup();
    let seen: string[] = [];
    t.auditor.before = () => { seen = t.telegram.sent.map((s) => s.text); };
    const id = await t.share("/audit");
    await t.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("正在檢查");
    expect(t.telegram.sent.filter((s) => s.replyTo === id)).toHaveLength(1);
    expect(t.telegram.sent[0].buttons ?? []).toEqual([]);
    expect(replyTo(t, id)!.text).toContain("1. 卡片1");
  });

  it("按「下一批」「全部套用」：先把同一則改成「正在…」、拿掉按鈕，完成後再改成結果", async () => {
    const t = await setup();
    t.vault.remaining = 5;
    const id = await t.share("/audit");
    await t.drain();
    let edits: Array<{ text: string; buttons?: unknown[] }> = [];
    t.auditor.before = () => { edits = [...t.telegram.edits]; };
    await t.press(`audit:next:${id}`);
    await t.drain();
    expect(edits.at(-1)!.text).toContain("正在檢查");
    expect(edits.at(-1)!.buttons ?? []).toEqual([]);
    const before = t.telegram.edits.length;
    await t.press(`audit:apply-all:${id}`);
    await t.drain();
    const after = t.telegram.edits.slice(before);
    expect(after[0].text).toContain("正在套用");
    expect(after.at(-1)!.text).toContain("已更新");
    expect(t.telegram.sent).toHaveLength(1);
  });

  it("還沒有向量時說明稍後再試", async () => {
    const t = await setup();
    t.vault.candidates = [];
    t.vault.done = 0;
    const id = await t.share("/audit");
    await t.drain();
    expect(replyTo(t, id)!.text).toContain("還沒算好");
    expect(t.auditor.calls).toBe(0);
  });
});
