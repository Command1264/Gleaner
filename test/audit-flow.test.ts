// /audit 的整個流程（#14、#30，2026-12-04 使用者同意）：VaultDO 分段排名的候選 → Claude Sonnet 一批一批判斷（先準備好後面 2 批）→
// 稽核建議 → 使用者按「全部套用」或傳「/audit apply 1 3」→ 寫進 Notion、讀回確認 → 回覆。按鈕狀態反映在按鈕上；
// 「下一批」另發一則新訊息，和上一批的套用同時進行。假的 Notion、Telegram、VaultDO 與模型，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { messageKind, parseUpdate } from "../src/core/message.ts";
import type { Labels } from "../src/core/audit.ts";
import { DEFAULT_TAXONOMY } from "../src/core/taxonomy.ts";
import type { AuditCandidate } from "../src/core/vectors.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { BOT_COMMANDS, HELP_TEXT } from "../src/telegram.ts";
import { ApiError } from "../src/http.ts";

const OWNER = 42;
const START = 1800000000;

type Buttons = Array<{ text: string; data: string }>;

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  async probe() {}
}
class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ text: string; replyTo?: number; buttons?: Buttons }> = [];
  edits: Array<{ text: string; messageId: number; buttons?: Buttons }> = [];
  /** 送出與編輯的先後順序（訊息 ID）。 */
  log: Array<{ kind: "send" | "edit"; id: number; text: string }> = [];
  async send(_chat: number, text: string, replyTo?: number, buttons?: Buttons) {
    this.sent.push({ text, replyTo, buttons });
    const id = 900 + this.sent.length;
    this.log.push({ kind: "send", id, text });
    return id;
  }
  /** 接下來幾次編輯回 429（Telegram 要求稍後再試，同一個聊天連續送太快時會發生）。 */
  failEdits = 0;
  async edit(_chat: number, text: string, messageId: number, buttons?: Buttons) {
    if (this.failEdits > 0) {
      this.failEdits--;
      throw new ApiError("too_many_requests", 429, 1);
    }
    this.edits.push({ text, messageId, buttons });
    this.log.push({ kind: "edit", id: messageId, text });
    return messageId;
  }
  /** 不接在訊息下的通知（自動稽核的靜音通知）。 */
  notifies: Array<{ text: string; silent?: boolean; buttons?: Buttons }> = [];
  async notify(_chat: number, text: string, options: { silent?: boolean; buttons?: Buttons } = {}) {
    this.notifies.push({ text, ...options });
    return 800;
  }
  answers: string[] = [];
  async answer(_id: string, text: string) { this.answers.push(text); }
}
type Candidate = AuditCandidate & { hash: string };
const candidate = (n: number): Candidate => ({ id: `p${n}`, title: `卡片${n}`, category: "生活與其他", tags: ["娛樂"],
  text: `卡片${n}\n摘要`, suggestTags: ["多 Agent"], suggestCategories: ["AI開發／多Agent與Harness"], score: 1 - n / 1000,
  hash: `h${n}` });
const candidates = (n: number): Candidate[] => Array.from({ length: n }, (_, i) => candidate(i + 1));
class FakeVault {
  candidates: Candidate[] = candidates(3);
  cards = 3;
  vectors = 3;
  judged = 0;
  jobs = 0;
  fail = false;
  /** 排名要呼叫幾步才排完（VaultDO 每步只做一小段）。 */
  steps = 1;
  rankCalls = 0;
  private done = 0;
  marked: Array<{ id: string; category: string; tags: string[]; applied?: boolean }> = [];
  async auditRank(job: string | null) {
    if (this.fail) throw new Error("vault_down");
    this.rankCalls++;
    if (job === null) {
      this.done = 0;
      return { job: `j${++this.jobs}`, finished: false };
    }
    if (job !== `j${this.jobs}`) return { job: `j${this.jobs}`, finished: true, stale: true };
    if (++this.done < this.steps) return { job, finished: false };
    return { job, finished: true, stats: { cards: this.cards, vectors: this.vectors, judged: this.judged, total: this.candidates.length } };
  }
  async auditPage(job: string, offset: number, limit: number) {
    return job === `j${this.jobs}` ? this.candidates.slice(offset, offset + limit) : null;
  }
  /** 記錄失敗幾次（模擬 VaultDO 逾時）。 */
  markFails = 0;
  async markAudited(marks: Array<{ id: string; category: string; tags: string[]; applied?: boolean }>) {
    if (this.markFails > 0) {
      this.markFails--;
      throw new Error("vault_timeout");
    }
    this.marked.push(...marks);
  }
  async stats() { return { ready: true }; }
}
const P1_TO: Labels = { category: "AI開發／多Agent與Harness", tags: ["多 Agent"] };
const P3_TO: Labels = { category: "生活與其他", tags: ["投資"] };
class FakeAuditor {
  name = "anthropic:claude-sonnet-5-5";
  calls = 0;
  fail = false;
  /** 呼叫模型前執行（測試用來檢查這時已經回覆了什麼）。 */
  before: () => void = () => {};
  /** 要改的卡片（依標題）；其餘的卡片判斷為標對了。 */
  changes = new Map<string, Labels>([["卡片1", P1_TO], ["卡片3", P3_TO]]);
  async write(prompt: { page: string }) {
    this.before();
    this.calls++;
    if (this.fail) throw new Error("model_down");
    const items = [...prompt.page.matchAll(/^C(\d+)｜(.+)$/gmu)].map(([, n, title]) => {
      const to = this.changes.get(title);
      return to ? { n: Number(n), change: true, ...to, reason: "內容不符" }
        : { n: Number(n), change: false, category: "生活與其他", tags: ["娛樂"], reason: "標對了" };
    });
    return { raw: JSON.stringify({ items }), costUsd: 0.05, cache: { read: 0, write: 100 } };
  }
  async shorten() { return { raw: "{}", costUsd: 0, cache: { read: 0, write: 0 } }; }
}
class FakeCards {
  labelsOf = new Map<string, Labels>();
  writes: Array<{ id: string; labels: Labels }> = [];
  /** 寫入後讀回時故意不符的卡片。 */
  broken = new Set<string>();
  /** 寫入前執行（測試用來在套用途中檢查畫面或按其他按鈕）。 */
  before: (id: string) => void = () => {};
  /** 每次寫入多等一下（模擬 Notion 很慢）。 */
  slow = 0;
  async labels(id: string) { return this.labelsOf.get(id) ?? { category: "生活與其他", tags: ["娛樂"] }; }
  async setLabels(id: string, labels: Labels) {
    this.before(id);
    if (this.slow) await new Promise((r) => setTimeout(r, this.slow));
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
  let inbox: InboxDO | null = null;
  await runInDurableObject(stub, (instance) => {
    inbox = instance;
    Object.assign(instance, { notion: new FakeNotion(), telegram, vault, auditor, auditCards: cards, owner: OWNER,
      clock: () => clock.now, budgetUsd: 100, classifier: classifier ? { name: "fake", classify: async () => ({}) } : null });
  });
  let n = 1;
  let callback = 1;
  const t = {
    telegram, vault, auditor, cards, clock, stub,
    inbox: () => inbox!,
    async share(text: string) {
      const id = n++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, START);
      await stub.ingest(id, share, new Date(START * 1000).toISOString());
      return id;
    },
    /** 等立刻回覆跑完（不跑 alarm）。 */
    settle() {
      return runInDurableObject(stub, async (instance) => {
        do {
          await instance.replying;
          await Promise.all([...instance.auditing]);
          await instance.replies.idle();
        } while (instance.auditing.size);
      });
    },
    async drain() {
      for (let i = 0; i < 40; i++) {
        await t.settle();
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) return;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
    },
    press(data: string) {
      return runInDurableObject(stub, (instance) => instance.pressButton(`cb-${callback++}`, data));
    },
    spend() {
      return runInDurableObject(stub, (instance) => ({ total: instance.governor.monthSpend(), audit: instance.governor.auditSpend() }));
    },
    /** 第 index 則送出的訊息目前的樣子（之後的編輯取最後一次）。 */
    message(index: number) {
      const sent = telegram.sent[index];
      if (!sent) return undefined;
      const edit = telegram.edits.filter((e) => e.messageId === 901 + index).at(-1);
      return edit ? { ...sent, text: edit.text, buttons: edit.buttons } : sent;
    },
    /** 回覆這則指令的第一則訊息目前的樣子。 */
    replyTo(id: number) {
      return t.message(telegram.sent.findIndex((s) => s.replyTo === id));
    },
    /** 訊息上某個按鈕的 callback_data。 */
    button(index: number, text: string) {
      const b = (t.message(index)?.buttons ?? []).find((x) => x.text === text);
      if (!b) throw new Error(`no_button_${text}`);
      return b.data;
    },
  };
  return t;
}
const texts = (buttons?: Buttons) => (buttons ?? []).map((b) => b.text);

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
    const reply = t.replyTo(id)!;
    expect(reply.text).toContain("1. 卡片1");
    expect(reply.text).toContain("2. 卡片3");
    expect(reply.text).not.toContain("卡片2");
    expect(texts(reply.buttons)).toEqual(["全部套用", "不套用"]);
    expect(t.cards.writes).toEqual([]);
    expect(await t.spend()).toEqual({ total: 0.05, audit: 0.05 });
  });

  it("指令一送出就先回覆「正在檢查」，Claude 判斷完再改同一則訊息", async () => {
    const t = await setup();
    let seen: string[] = [];
    t.auditor.before = () => { seen = t.telegram.sent.map((s) => s.text); };
    const id = await t.share("/audit");
    await t.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("正在檢查");
    expect(t.telegram.sent.filter((s) => s.replyTo === id)).toHaveLength(1);
    expect(t.telegram.sent[0].buttons ?? []).toEqual([]);
    expect(t.replyTo(id)!.text).toContain("1. 卡片1");
  });

  it("按「全部套用」：按鈕立刻變成「正在套用…」（不跳提示），完成後換成結果；連按兩次只寫一次", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    const apply = t.button(0, "全部套用");
    let during: Buttons | undefined;
    t.cards.before = () => { during ??= t.telegram.edits.at(-1)?.buttons; };
    await t.press(apply);
    await t.press(apply);
    await t.drain();
    expect(t.telegram.answers[0]).toBe("");
    expect(t.telegram.answers[1]).toMatch(/正在套用|已經套用/u);
    expect(texts(during)).toEqual(["正在套用…"]);
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    expect(t.cards.labelsOf.get("p1")).toEqual(P1_TO);
    const done = t.message(0)!;
    expect(done.text).toContain("已更新 2 張");
    expect(done.buttons ?? []).toEqual([]);
    await t.press(apply);
    await t.drain();
    expect(t.telegram.answers.at(-1)).toContain("已經套用");
    expect(t.cards.writes).toHaveLength(2);
  });

  it("連按兩次「全部套用」在同一瞬間：只有一次會寫入", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    const apply = t.button(0, "全部套用");
    await runInDurableObject(t.stub, (inbox) => Promise.all([inbox.pressButton("cb-a", apply), inbox.pressButton("cb-b", apply)]));
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    expect(t.telegram.answers.filter((a) => a.includes("正在套用") || a.includes("已經套用"))).toHaveLength(1);
  });

  it("按鈕還沒消失前再按：各種組合都不會重複寫入或重複發訊息", async () => {
    const t = await setup();
    t.vault.candidates = candidates(65);
    t.auditor.changes.set("卡片21", P1_TO);
    t.auditor.changes.set("卡片41", P3_TO);
    await t.share("/audit");
    await t.drain();
    // 第一批：「不套用」連按、同時按，之後按「全部套用」都不寫入。
    const cancel = t.button(0, "不套用");
    const apply0 = t.button(0, "全部套用");
    await runInDurableObject(t.stub, (inbox) => Promise.all([inbox.pressButton("c1", cancel), inbox.pressButton("c2", cancel)]));
    await t.press(cancel);
    await t.press(apply0);
    await t.drain();
    expect(t.cards.writes).toEqual([]);
    expect(t.message(0)!.text).toContain("不套用");
    // 「下一批」同時按兩次：只發一則新訊息。
    const next0 = t.button(0, "下一批");
    await runInDurableObject(t.stub, (inbox) => Promise.all([inbox.pressButton("n1", next0), inbox.pressButton("n2", next0)]));
    await t.drain();
    expect(t.telegram.sent).toHaveLength(2);
    // 第二批：套用中按「不套用」「正在套用…」「全部套用」都不影響，照樣套用完一次。
    const apply1 = t.button(1, "全部套用");
    const cancel1 = t.button(1, "不套用");
    let busy = "";
    t.cards.before = () => { busy ||= t.button(1, "正在套用…"); };
    await t.press(apply1);
    await t.press(cancel1);
    await t.settle();
    await t.press(busy);
    await t.press(apply1);
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p21"]);
    expect(t.message(1)!.text).toContain("已更新");
    // 第三批：先按「下一批」跳過，舊訊息上的「全部套用」再按也不寫入。
    const next1 = t.button(1, "下一批");
    await t.press(next1);
    await t.drain();
    const skipApply = t.button(2, "全部套用");
    const next2 = t.button(2, "下一批");
    await t.press(next2);
    await t.press(skipApply);
    await t.drain();
    expect(t.cards.writes).toHaveLength(1);
    expect(t.message(2)!.text).toContain("這批沒有套用");
    expect(t.telegram.sent).toHaveLength(4);
  });

  it("套用可以重做：Notion 上已經是建議的值就算已更新，不重寫（中斷後接著做不會出錯）", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    t.cards.labelsOf.set("p1", P1_TO);
    await t.press(t.button(0, "全部套用"));
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p3"]);
    expect(t.message(0)!.text).toContain("已更新 2 張");
  });

  it("「/audit apply 2」只套用最新那批的第 2 筆；稽核建議之後 Notion 上已經改過的略過；讀回不符算失敗", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    t.cards.labelsOf.set("p1", { category: "生活與其他", tags: ["健康"] });
    const one = await t.share("/audit apply 1");
    await t.drain();
    expect(t.replyTo(one)!.text).toContain("略過");
    expect(t.cards.writes).toEqual([]);
    t.cards.broken.add("p3");
    const two = await t.share("/audit apply 2");
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p3"]);
    expect(t.replyTo(two)!.text).toContain("失敗");
    // 兩筆都處理過：那批的訊息不再有套用按鈕。
    expect(texts(t.message(0)!.buttons)).toEqual([]);
  });

  it("「不套用」：那則改成不套用、拿掉按鈕；之後套用說明沒有稽核建議", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    await t.press(t.button(0, "不套用"));
    await t.drain();
    expect(t.message(0)!.text).toContain("不套用");
    expect(t.message(0)!.buttons ?? []).toEqual([]);
    const apply = await t.share("/audit apply");
    await t.drain();
    expect(t.replyTo(apply)!.text).toContain("沒有可以套用的稽核建議");
    expect(t.cards.writes).toEqual([]);
  });

  it("稽核建議超過 7 天不能套用", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    t.clock.now += 8 * 86_400;
    const apply = await t.share("/audit apply");
    await t.drain();
    expect(t.replyTo(apply)!.text).toContain("沒有可以套用的稽核建議");
  });

  it("預算用完時不呼叫 Claude，只列向量候選、沒有按鈕", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => { instance.budgetUsd = 0; });
    const id = await t.share("/audit");
    await t.drain();
    expect(t.auditor.calls).toBe(0);
    const reply = t.replyTo(id)!;
    expect(reply.text).toContain("預算");
    expect(reply.text).toContain("卡片1");
    expect(reply.buttons ?? []).toEqual([]);
  });

  it("Claude 失敗時也只列向量候選", async () => {
    const t = await setup();
    t.auditor.fail = true;
    const id = await t.share("/audit");
    await t.drain();
    expect(t.replyTo(id)!.text).toContain("向量找到的候選");
  });

  it("排名要很多步時分好幾次執行做完（每次執行的 CPU 都小），第一批照樣出來", async () => {
    const t = await setup();
    t.vault.steps = 150;
    const id = await t.share("/audit");
    await t.settle();
    expect(t.vault.rankCalls).toBeLessThan(150);
    await t.drain();
    expect(t.vault.rankCalls).toBe(151);
    expect(t.replyTo(id)!.text).toContain("1. 卡片1");
  });

  it("讀不到 VaultDO、還沒有向量時說明稍後再試", async () => {
    const t = await setup();
    t.vault.fail = true;
    const a = await t.share("/audit");
    await t.drain();
    expect(t.replyTo(a)!.text).toContain("暫時讀不到");
    const u = await setup();
    u.vault.candidates = [];
    u.vault.vectors = 0;
    const b = await u.share("/audit");
    await u.drain();
    expect(u.replyTo(b)!.text).toContain("還沒算好");
    expect(u.auditor.calls).toBe(0);
  });

  it("給使用者看過的卡片記成已看過（看的時候的標籤）；套用成功的另外記新標籤；只列候選時不記", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    expect(t.vault.marked.map((m) => m.id)).toEqual(["p1", "p2", "p3"]);
    expect(t.vault.marked[0]).toEqual({ id: "p1", category: "生活與其他", tags: ["娛樂"] });
    t.vault.marked = [];
    await t.press(t.button(0, "全部套用"));
    await t.drain();
    expect(t.vault.marked).toEqual([{ id: "p1", ...P1_TO, applied: true }, { id: "p3", ...P3_TO, applied: true }]);
    const u = await setup();
    await runInDurableObject(u.stub, (instance) => { instance.budgetUsd = 0; });
    await u.share("/audit");
    await u.drain();
    expect(u.vault.marked).toEqual([]);
  });

  it("記錄失敗（VaultDO 逾時）不算記過：1 分鐘後重試，看過與套用後的紀錄都不會遺失（不用再審一次）", async () => {
    const t = await setup();
    t.vault.markFails = 1;
    await t.share("/audit");
    await t.drain();
    expect(t.vault.marked).toEqual([]);
    t.clock.now += 61;
    await t.drain();
    expect(t.vault.marked.map((m) => m.id)).toEqual(["p1", "p2", "p3"]);
    t.vault.marked = [];
    t.vault.markFails = 1;
    await t.press(t.button(0, "全部套用"));
    await t.settle();
    await t.drain();
    expect(t.message(0)!.text).toContain("已更新 2 張");
    expect(t.vault.marked).toEqual([]);
    t.clock.now += 61;
    await t.drain();
    expect(t.vault.marked).toEqual([{ id: "p1", ...P1_TO, applied: true }, { id: "p3", ...P3_TO, applied: true }]);
    // 記過就不再重送。
    t.clock.now += 61;
    await t.drain();
    expect(t.vault.marked).toHaveLength(2);
  });

  it("事先準備後面 2 批：第一批出現後，第 2、3 批在背景請 Claude 判斷；按「下一批」再多準備一批", async () => {
    const t = await setup();
    t.vault.candidates = candidates(90);
    await t.share("/audit");
    await t.drain();
    expect(t.auditor.calls).toBe(3);
    // 還沒給使用者看的批次不算看過。
    expect(t.vault.marked).toHaveLength(20);
    await t.press(t.button(0, "下一批"));
    await t.drain();
    expect(t.auditor.calls).toBe(4);
  });

  it("「下一批」另發一則新訊息（已準備好就直接顯示）；舊的那則拿掉按鈕、註明沒有套用；舊按鈕不能再用", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    t.auditor.changes.set("卡片21", P1_TO);
    const id = await t.share("/audit");
    await t.drain();
    expect(texts(t.message(0)!.buttons)).toEqual(["全部套用", "不套用", "下一批"]);
    const next = t.button(0, "下一批");
    await t.press(next);
    expect(t.telegram.answers.at(-1)).toBe("");
    expect(t.telegram.sent).toHaveLength(2);
    expect(t.telegram.sent[1].replyTo).toBe(id);
    expect(t.telegram.sent[1].text).toContain("1. 卡片21");
    expect(texts(t.telegram.sent[1].buttons)).toEqual(["全部套用", "不套用", "下一批"]);
    await t.drain();
    expect(t.message(0)!.text).toContain("這批沒有套用");
    expect(t.message(0)!.buttons ?? []).toEqual([]);
    await t.press(next);
    expect(t.telegram.answers.at(-1)).toContain("不能用");
    expect(t.telegram.sent).toHaveLength(2);
    // 最後一批沒有「下一批」。
    await t.press(t.button(1, "下一批"));
    await t.drain();
    expect(t.telegram.sent).toHaveLength(3);
    expect(t.message(2)!.text).toContain("全部檢查完了");
    expect(texts(t.message(2)!.buttons)).not.toContain("下一批");
  });

  it("按「下一批」：先改舊訊息收起按鈕，再發新訊息", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    await t.share("/audit");
    await t.drain();
    const before = t.telegram.log.length;
    await t.press(t.button(0, "下一批"));
    const order = t.telegram.log.slice(before).map((e) => `${e.kind}:${e.id}`);
    expect(order.slice(0, 2)).toEqual(["edit:901", "send:902"]);
    expect(t.telegram.edits.at(-1)!.buttons ?? []).toEqual([]);
  });

  it("下一批還沒準備好：新訊息先顯示「正在準備下一批」，準備好再換上", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    await t.share("/audit");
    await t.settle();
    expect(t.auditor.calls).toBe(1);
    await t.press(t.button(0, "下一批"));
    expect(t.telegram.sent[1].text).toContain("正在準備下一批");
    expect(t.telegram.sent[1].buttons ?? []).toEqual([]);
    await t.drain();
    expect(t.message(1)!.text).toContain("沒有建議修改");
    expect(texts(t.message(1)!.buttons)).toEqual(["下一批"]);
  });

  it("套用和下一批同時進行：套用途中按「下一批」，新訊息立刻出來，舊的那則照樣套用完", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    t.auditor.changes.set("卡片21", P1_TO);
    await t.share("/audit");
    await t.drain();
    const next = t.button(0, "下一批");
    let pressed: Promise<void> | null = null;
    t.cards.slow = 20;
    t.cards.before = () => { pressed ??= t.inbox().pressButton("cb-next", next); };
    await t.press(t.button(0, "全部套用"));
    await pressed;
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    const sentNext = t.telegram.log.findIndex((e) => e.kind === "send" && e.id === 902);
    const applied = t.telegram.log.findIndex((e) => e.kind === "edit" && e.id === 901 && e.text.includes("已更新"));
    expect(sentNext).toBeGreaterThan(-1);
    expect(sentNext).toBeLessThan(applied);
    expect(t.message(0)!.text).toContain("已更新 2 張");
    expect(t.message(0)!.buttons ?? []).toEqual([]);
    expect(t.message(1)!.text).toContain("1. 卡片21");
    expect(texts(t.message(1)!.buttons)).toEqual(["全部套用", "不套用", "下一批"]);
  });

  it("按鈕不等套用完才回應（Telegram 等回應才送下一個按鈕）：套用中按「下一批」馬上出新訊息，舊訊息只剩「正在套用…」", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    t.auditor.changes.set("卡片21", P1_TO);
    await t.share("/audit");
    await t.drain();
    const next = t.button(0, "下一批");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    t.cards.before = () => {};
    const slowSet = t.cards.setLabels.bind(t.cards);
    t.cards.setLabels = async (id, labels) => { await gate; return slowSet(id, labels); };
    // 一個按鈕處理完（webhook 回應）才處理下一個：pressButton 必須在套用完成前就回來。
    await t.press(t.button(0, "全部套用"));
    expect(t.cards.writes).toEqual([]);
    expect(texts(t.message(0)!.buttons)).toEqual(["正在套用…", "下一批"]);
    await t.press(next);
    await runInDurableObject(t.stub, async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(t.cards.writes).toEqual([]);
    expect(t.message(1)!.text).toContain("1. 卡片21");
    expect(texts(t.message(0)!.buttons)).toEqual(["正在套用…"]);
    release();
    await t.settle();
    await t.drain();
    expect(t.message(0)!.text).toContain("已更新 2 張");
    expect(t.message(0)!.buttons ?? []).toEqual([]);
  });

  it("套用中按「下一批」、收起舊訊息按鈕的編輯被要求稍後再試：重試不等套用完，舊訊息很快只剩「正在套用…」", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    t.auditor.changes.set("卡片21", P1_TO);
    await t.share("/audit");
    await t.drain();
    const next = t.button(0, "下一批");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const setLabels = t.cards.setLabels.bind(t.cards);
    t.cards.setLabels = async (id, labels) => { await gate; return setLabels(id, labels); };
    await t.press(t.button(0, "全部套用"));
    await runInDurableObject(t.stub, async (instance) => { await instance.replying; });
    t.telegram.failEdits = 1;
    await t.press(next);
    await runInDurableObject(t.stub, async (instance) => { await instance.replying; });
    // 先改舊訊息（收起按鈕）被要求稍後再試：整個聊天暫停 1 秒，新訊息也一起等。
    expect(texts(t.message(0)!.buttons)).toEqual(["正在套用…", "下一批"]);
    expect(t.telegram.sent).toHaveLength(1);
    // 2 秒後的 alarm 重試：不能等到套用完（Notion 還卡著）；一樣先收起按鈕，再發新訊息。
    t.clock.now += 2;
    const before = t.telegram.log.length;
    await runInDurableObject(t.stub, (instance) => instance.alarm());
    expect(t.cards.writes).toEqual([]);
    expect(texts(t.message(0)!.buttons)).toEqual(["正在套用…"]);
    expect(t.message(1)!.text).toContain("1. 卡片21");
    expect(t.telegram.log.slice(before).map((e) => `${e.kind}:${e.id}`)).toEqual(["edit:901", "send:902"]);
    release();
    await t.settle();
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    expect(t.message(0)!.text).toContain("已更新 2 張");
    expect(t.message(0)!.buttons ?? []).toEqual([]);
  });

  it("再傳 /audit：舊訊息拿掉按鈕；已經請 Claude 判斷過、內容沒變的卡片不再花錢判斷", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    await t.share("/audit");
    await t.drain();
    expect(t.auditor.calls).toBe(3);
    // 第一批給使用者看過了（VaultDO 不再列出）；第 2、3 批判斷好還沒看。
    t.vault.candidates = candidates(45).slice(20);
    const again = await t.share("/audit");
    await t.drain();
    expect(t.auditor.calls).toBe(3);
    expect(t.replyTo(again)!.text).toContain("沒有建議修改");
    expect(t.message(0)!.buttons ?? []).toEqual([]);
    expect(t.message(0)!.text).toContain("這批沒有套用");
  });

  it("舊版的按鈕（#30 之前送出的）說明請重新傳 /audit", async () => {
    const t = await setup();
    const id = await t.share("/audit");
    await t.drain();
    await t.press(`audit:apply-all:${id}`);
    expect(t.telegram.answers.at(-1)).toContain("重新傳 /audit");
    expect(t.cards.writes).toEqual([]);
  });
});

describe("管理畫面第五版：稽核套用", () => {
  it("畫面上列出每批、標出能不能套用；套用其中一筆時聊天室那批跟著更新，進度在套用中出現、完成後消失", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    const data = await t.stub.dashboard();
    const batch = data.audits[0].batches[0];
    expect(batch).toMatchObject({ canApply: true, applying: false });
    expect(batch.items.map((i) => [i.n, i.title, i.result])).toEqual([[1, "卡片1", "open"], [2, "卡片3", "open"]]);
    let during: string | null = null;
    t.cards.before = () => { during ??= t.inbox().audit.progressText(); };
    const started = await t.stub.auditAction("apply", batch.id, 2);
    expect(started).toMatchObject({ done: true });
    expect(started.message).toContain("開始套用 1 筆");
    expect(started.audits[0].batches[0]).toMatchObject({ canApply: false, applying: true });
    await t.drain();
    expect(during).toBe("正在套用稽核建議到 Notion：還有 1 筆");
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p3"]);
    expect((await t.stub.progress()).audit).toBeNull();
    const after = (await t.stub.dashboard()).audits[0].batches[0];
    expect(after).toMatchObject({ canApply: true, applying: false });
    expect(after.items.map((i) => i.result)).toEqual(["open", "applied"]);
    expect(t.message(0)!.text).toContain("已處理第 2 筆");
    // 已經套用的那筆再按不會重複寫入。
    expect(await t.stub.auditAction("apply", batch.id, 2)).toMatchObject({ done: false });
    expect(t.cards.writes).toHaveLength(1);
  });

  it("全部套用與不套用：和聊天室的按鈕共用認領，按過一次之後再按都不寫入", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    const id = (await t.stub.dashboard()).audits[0].batches[0].id;
    const [first, second] = await Promise.all([t.stub.auditAction("apply", id, null), t.stub.auditAction("apply", id, null)]);
    expect([first.done, second.done].sort()).toEqual([false, true]);
    await t.drain();
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    expect(t.message(0)!.text).toContain("已更新 2 張");
    expect(await t.stub.auditAction("cancel", id, null)).toMatchObject({ done: false });

    const u = await setup();
    await u.share("/audit");
    await u.drain();
    const other = (await u.stub.dashboard()).audits[0].batches[0].id;
    expect(await u.stub.auditAction("cancel", other, null)).toMatchObject({ done: true, message: "已取消這份稽核建議，不套用；Notion 沒有變更。" });
    await u.drain();
    expect(u.message(0)!.text).toContain("不套用");
    expect(await u.stub.auditAction("apply", other, null)).toMatchObject({ done: false });
    expect(await u.stub.auditAction("apply", 9999, null)).toMatchObject({ done: false });
    await u.drain();
    expect(u.cards.writes).toEqual([]);
  });
});

describe("管理畫面：稽核的下一批", () => {
  it("最新那批有「下一批」；按下後和聊天室一樣另發一則，畫面上接著列出下一批", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    t.auditor.changes.set("卡片21", P1_TO);
    await t.share("/audit");
    await t.drain();
    const first = (await t.stub.dashboard()).audits[0].batches;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ canApply: true, canNext: true, remaining: 25 });
    const res = await t.stub.auditAction("next", first[0].id, null);
    expect(res).toMatchObject({ done: true });
    expect(res.audits[0].batches[0]).toMatchObject({ canNext: false });
    await t.drain();
    expect(t.telegram.sent).toHaveLength(2);
    expect(t.message(1)!.text).toContain("卡片21");
    const after = (await t.stub.dashboard()).audits[0].batches;
    expect(after.map((b) => b.items.map((i) => i.result))).toEqual([["skipped", "skipped"], ["open"]]);
    expect(after[1]).toMatchObject({ canApply: true, canNext: true, remaining: 5 });
    expect(await t.stub.auditAction("next", first[0].id, null)).toMatchObject({ done: false });
    expect((await t.stub.progress()).audit).toBeNull();
  });

  it("每次稽核附聊天室訊息的統計（只一次），每批有編號與候選張數的標題", async () => {
    const t = await setup();
    t.vault.candidates = candidates(25);
    t.vault.cards = 30;
    t.vault.vectors = 28;
    t.auditor.changes.set("卡片22", P3_TO);
    await t.share("/audit");
    await t.drain();
    let [run] = (await t.stub.dashboard()).audits;
    expect(run).toMatchObject({ cards: 30, vectors: 28, checked: 20, remaining: 5 });
    expect(run.batches.map((b) => [b.seq, b.candidates])).toEqual([[1, 20]]);
    await t.stub.auditAction("next", run.batches[0].id, null);
    await t.drain();
    [run] = (await t.stub.dashboard()).audits;
    expect(run).toMatchObject({ checked: 25, remaining: 0 });
    expect(run.batches.map((b) => [b.seq, b.candidates])).toEqual([[1, 20], [2, 5]]);
  });

  it("全部標對的那批也列出來，才能按「下一批」", async () => {
    const t = await setup();
    t.vault.candidates = candidates(25);
    t.auditor.changes.clear();
    await t.share("/audit");
    await t.drain();
    const [b] = (await t.stub.dashboard()).audits[0].batches;
    expect(b).toMatchObject({ items: [], canApply: false, canNext: true, remaining: 5 });
  });
});

describe("管理畫面：稽核的背景進度", () => {
  it("剛傳 /audit、還在檢查時有進度；判斷完就沒有", async () => {
    const t = await setup();
    let during: string | null = null;
    t.auditor.before = () => { during ??= t.inbox().audit.progressText(); };
    await t.share("/audit");
    await t.drain();
    expect(during).toContain("正在檢查標籤與分類");
    expect(await runInDurableObject(t.stub, (inbox) => inbox.audit.progressText())).toBeNull();
  });
});

describe("自動稽核（ADR 0007 補充）", () => {
  const DAY = 86_400;
  const ORIGINAL: Labels = { category: "生活與其他", tags: ["娛樂"] };
  /** 開啟自動稽核（每 days 天）並排一次 alarm。 */
  async function enable(t: Awaited<ReturnType<typeof setup>>, days = 7) {
    await runInDurableObject(t.stub, async (inbox) => {
      Object.assign(inbox, { autoAudit: days });
      await inbox.schedule.scheduleAt(t.clock.now);
    });
  }

  it("預設關閉：不會自己開始稽核", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (inbox) => inbox.schedule.scheduleAt(t.clock.now));
    await t.drain();
    expect(t.auditor.calls).toBe(0);
    expect(t.vault.jobs).toBe(0);
    expect(t.telegram.notifies).toEqual([]);
  });

  it("開啟後：判斷所有候選、直接套用，不發聊天訊息；跑完發一則靜音通知，列出改了什麼並附「全部復原」", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    await enable(t);
    await t.drain();
    expect(t.auditor.calls).toBe(3);
    expect(t.cards.writes.map((w) => w.id)).toEqual(["p1", "p3"]);
    expect(t.cards.labelsOf.get("p1")).toEqual(P1_TO);
    expect(t.telegram.sent).toEqual([]);
    expect(t.telegram.notifies).toHaveLength(1);
    const notice = t.telegram.notifies[0];
    expect(notice.silent).toBe(true);
    expect(notice.text).toContain("自動稽核：已更新 2 張");
    expect(notice.text).toContain("1. 卡片1");
    expect(notice.text).toContain("2. 卡片3");
    expect(notice.text).not.toContain("理由");
    expect(texts(notice.buttons)).toEqual(["全部復原"]);
    expect((await t.spend()).audit).toBeCloseTo(0.15);
    // 判斷過的卡片都記到 VaultDO，下次不再列為候選（Claude 代替使用者看過）。
    expect(t.vault.marked.filter((m) => !m.applied)).toHaveLength(45);
    // 套用後的新標籤也記下（重送沒關係）。
    expect([...new Set(t.vault.marked.filter((m) => m.applied).map((m) => m.id))]).toEqual(["p1", "p3"]);
    const [run] = (await t.stub.dashboard()).audits;
    expect(run).toMatchObject({ auto: true, undone: false });
    expect(run.batches.flatMap((b) => b.items.map((i) => [i.title, i.result]))).toEqual([["卡片1", "applied"], ["卡片3", "applied"]]);
  });

  it("沒有要改的卡片時不發通知", async () => {
    const t = await setup();
    t.auditor.changes.clear();
    await enable(t);
    await t.drain();
    expect(t.auditor.calls).toBe(1);
    expect(t.telegram.notifies).toEqual([]);
  });

  it("依設定的間隔再跑：每 7 天一次，間隔到之前不會再開始", async () => {
    const t = await setup();
    await enable(t);
    await t.drain();
    expect(t.vault.jobs).toBe(1);
    t.clock.now += 6 * DAY;
    await runInDurableObject(t.stub, (inbox) => inbox.schedule.scheduleAt(t.clock.now));
    await t.drain();
    expect(t.vault.jobs).toBe(1);
    t.clock.now += DAY;
    await t.drain();
    expect(t.vault.jobs).toBe(2);
  });

  it("預算用完就停，通知說明剩下的下次再檢查", async () => {
    const t = await setup();
    t.vault.candidates = candidates(45);
    await runInDurableObject(t.stub, (inbox) => Object.assign(inbox, { budgetUsd: 0.06 }));
    await enable(t);
    await t.drain();
    expect(t.auditor.calls).toBe(2);
    // 另一則是預算用完的警示（alerts）。
    const notices = t.telegram.notifies.filter((n) => n.text.startsWith("自動稽核"));
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain("本期 Claude 預算已用完，剩下的卡片下次自動稽核再檢查。");
  });

  it("使用者的 /audit 還能套用時不換掉它，過期後才開始", async () => {
    const t = await setup();
    await t.share("/audit");
    await t.drain();
    await enable(t);
    await t.drain();
    expect(t.vault.jobs).toBe(1);
    expect(texts(t.message(0)!.buttons)).toEqual(["全部套用", "不套用"]);
    t.clock.now += 8 * DAY;
    await t.drain();
    expect(t.vault.jobs).toBe(2);
    expect(t.telegram.notifies).toHaveLength(1);
  });

  it("「全部復原」：改回原本的標籤與分類，之後又改過的不動；結果加在同一則通知上，再按一次不重做", async () => {
    const t = await setup();
    await enable(t);
    await t.drain();
    const undo = t.telegram.notifies[0].buttons![0].data;
    t.cards.labelsOf.set("p3", { category: "生活與其他", tags: ["旅遊"] });
    await t.press(undo);
    await t.press(undo);
    await t.drain();
    expect(t.telegram.answers[0]).toBe("正在復原…");
    expect(t.telegram.answers[1]).toMatch(/正在復原，請稍候|已經復原過了/u);
    expect(t.cards.writes.filter((w) => w.id === "p1")).toHaveLength(2);
    expect(t.cards.labelsOf.get("p1")).toEqual(ORIGINAL);
    expect(t.cards.labelsOf.get("p3")).toEqual({ category: "生活與其他", tags: ["旅遊"] });
    const edit = t.telegram.edits.find((e) => e.messageId === 800)!;
    expect(edit.text).toContain("已復原 1 張");
    expect(edit.text).toContain("略過 1 張");
    expect(edit.buttons ?? []).toEqual([]);
    await t.press(undo);
    expect(t.telegram.answers.at(-1)).toBe("已經復原過了。");
    expect((await t.stub.dashboard()).audits[0]).toMatchObject({ auto: true, undone: true });
  });

  it("復原失敗時按鈕留著，可以再按一次", async () => {
    const t = await setup();
    await enable(t);
    await t.drain();
    const undo = t.telegram.notifies[0].buttons![0].data;
    t.cards.broken.add("p1");
    await t.press(undo);
    await t.drain();
    const failed = t.telegram.edits.filter((e) => e.messageId === 800).at(-1)!;
    expect(failed.text).toContain("失敗 1 張");
    expect(texts(failed.buttons)).toEqual(["全部復原"]);
    t.cards.broken.clear();
    await t.press(undo);
    await t.drain();
    expect(t.cards.labelsOf.get("p1")).toEqual(ORIGINAL);
    expect(t.telegram.edits.filter((e) => e.messageId === 800).at(-1)!.text).toContain("已復原 2 張");
  });
});

describe("分類樹（#133 第 2 步）：稽核用 InboxDO 存的分類樹", () => {
  const toNew: Labels = { category: "測試新分類", tags: ["多 Agent"] };

  it("存了新的分類後，稽核可以建議改成新分類，提示裡也列出它", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => instance.taxonomy.save({
      ...DEFAULT_TAXONOMY, categories: [...DEFAULT_TAXONOMY.categories, { name: "測試新分類", hint: "只在測試裡用的分類" }],
    }, "test"));
    let system = "";
    const write = t.auditor.write.bind(t.auditor);
    t.auditor.write = async (prompt: { page: string; system?: string }) => { system = prompt.system ?? ""; return write(prompt); };
    t.auditor.changes = new Map([["卡片1", toNew]]);
    const id = await t.share("/audit");
    await t.drain();
    expect(system).toContain("- 測試新分類：只在測試裡用的分類");
    expect(t.replyTo(id)!.text).toContain("測試新分類");
  });

  it("沒存過分類樹時，預設清單沒有的分類不列成建議", async () => {
    const t = await setup();
    t.auditor.changes = new Map([["卡片1", toNew]]);
    const id = await t.share("/audit");
    await t.drain();
    expect(t.replyTo(id)!.text).not.toContain("測試新分類");
  });
});
