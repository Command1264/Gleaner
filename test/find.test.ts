// /find：用一句模糊的話找回卡片（ADR 0008，2026-12-06 使用者同意）。假的 Notion、Telegram 與 VaultDO，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { FIND_LIMIT, FIND_QUERY_MAX, FIND_WEAK_SCORE, findQuery, findText } from "../src/core/find.ts";
import { messageKind, parseUpdate } from "../src/core/message.ts";
import { fallbackPlan } from "../src/quota-fallback.ts";
import { BOT_COMMANDS, HELP_TEXT } from "../src/telegram.ts";

const OWNER = 42;
const START = 1800000000;
const PEFT = { id: "1234abcd-0000-0000-0000-00000000beef", title: "Hugging Face PEFT 參數高效微調", category: "AI／工具",
  tags: ["LLM", "微調"], score: 0.7134 };

describe("/find 的文字", () => {
  it("是指令，也列在說明與指令選單", () => {
    expect(messageKind("/find 顯卡記憶體", [])).toBe("find");
    expect(messageKind("/find@GleanerBot 顯卡記憶體", [])).toBe("find");
    expect(BOT_COMMANDS.map(([c]) => c)).toContain("find");
    expect(HELP_TEXT).toContain("/find");
  });

  it("查詢是指令後面的文字：去掉指令與 Bot 名稱、頭尾空白，太長時截斷", () => {
    expect(findQuery("/find  怎麼用很少的顯卡記憶體訓練大模型 ")).toBe("怎麼用很少的顯卡記憶體訓練大模型");
    expect(findQuery("/find@GleanerBot 微調\n大模型")).toBe("微調\n大模型");
    expect(findQuery("/find")).toBe("");
    expect(findQuery(`/find ${"字".repeat(FIND_QUERY_MAX + 10)}`)).toHaveLength(FIND_QUERY_MAX);
  });

  it("列出卡片的標題、分類、相似度與 Notion 連結，最像的在前", () => {
    const text = findText("顯卡記憶體不夠", { kind: "cards", cards: [PEFT,
      { id: "ffff0000ffff0000ffff0000ffff0000", title: "LoRA 原理", category: "AI／概念", tags: [], score: 0.6 }] });
    expect(text).toContain("「顯卡記憶體不夠」");
    expect(text).toContain("1. Hugging Face PEFT 參數高效微調（AI／工具，相似度 0.71）");
    expect(text).toContain("https://www.notion.so/1234abcd00000000000000000000beef");
    expect(text.indexOf("PEFT")).toBeLessThan(text.indexOf("LoRA"));
    expect(text).toContain("2. LoRA 原理（AI／概念，相似度 0.60）");
  });

  it("最像的卡片相似度也低於門檻時，提醒可能沒有相關卡片，仍列出結果", () => {
    const weak = { ...PEFT, score: FIND_WEAK_SCORE - 0.01 };
    expect(findText("腳踏車鍊條掉了怎麼修", { kind: "cards", cards: [weak] })).toContain("可能還沒有相關的卡片");
    expect(findText("腳踏車鍊條掉了怎麼修", { kind: "cards", cards: [weak] })).toContain(weak.title);
    expect(findText("顯卡記憶體不夠", { kind: "cards", cards: [PEFT] })).not.toContain("可能還沒有相關的卡片");
  });

  it("沒有卡片、沒有開啟、暫時不能用與失敗時各自說明", () => {
    expect(findText("x", { kind: "cards", cards: [] })).toContain("還沒有算好向量的卡片");
    expect(findText("x", { kind: "no_vault" })).toContain("卡片匯出");
    expect(findText("x", { kind: "unavailable" })).toContain("Workers AI");
    expect(findText("x", { kind: "failed" })).toContain("稍後再傳一次");
  });

  it("額度用完時和其他指令一樣說明暫時無法執行", () => {
    expect(fallbackPlan("find", { now: START, timeZone: "Asia/Taipei" })?.text).toContain("暫時無法執行 /find");
  });
});

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  async probe() {}
}
class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ chat: number; text: string; replyTo?: number }> = [];
  async send(chat: number, text: string, replyTo?: number) { this.sent.push({ chat, text, replyTo }); return 900 + this.sent.length; }
  async edit(_chat: number, _text: string, messageId: number) { return messageId; }
  async notify() { return 800; }
}
class FakeVault {
  queries: Array<{ text: string; limit: number }> = [];
  result: { cards: typeof PEFT[] } | null = { cards: [PEFT] };
  error: Error | null = null;
  async similarCards(text: string, limit: number) {
    this.queries.push({ text, limit });
    if (this.error) throw this.error;
    return this.result;
  }
  async exportNow() { return { ready: true, missing: [], retriedImages: 0 }; }
  async stats() { return { ready: true, missing: [], cards: 0, pending: 0, degraded: 0, failed: 0, lastScanAt: null }; }
  async exportProgress() { return null; }
}

async function setup({ vault = true } = {}) {
  const telegram = new FakeTelegram();
  const fake = new FakeVault();
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { notion: new FakeNotion(), telegram, vault: vault ? fake : null, owner: OWNER, clock: () => clock.now });
  });
  let n = 1;
  return {
    telegram, vault: fake,
    async share(text: string) {
      const id = n++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, START);
      await stub.ingest(id, share, new Date(START * 1000).toISOString());
      for (let i = 0; i < 10; i++) {
        const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
        if (at === null || at > clock.now * 1000) break;
        await runInDurableObject(stub, (instance) => instance.alarm());
      }
      return telegram.sent.find((s) => s.replyTo === id)?.text;
    },
  };
}

describe("/find", () => {
  it("把查詢交給 VaultDO 找最像的卡片，回覆列出卡片", async () => {
    const t = await setup();
    const text = await t.share("/find 怎麼用很少的顯卡記憶體訓練大模型");
    expect(t.vault.queries).toEqual([{ text: "怎麼用很少的顯卡記憶體訓練大模型", limit: FIND_LIMIT }]);
    expect(text).toContain("Hugging Face PEFT 參數高效微調");
    expect(text).toContain("https://www.notion.so/1234abcd00000000000000000000beef");
  });

  it("沒有查詢文字時說明用法，不呼叫 VaultDO", async () => {
    const t = await setup();
    const text = await t.share("/find");
    expect(t.vault.queries).toEqual([]);
    expect(text).toContain("/find 怎麼用很少的顯卡記憶體訓練大模型");
  });

  it("Workers AI 沒開或額度快用完（VaultDO 回 null）時說明暫時不能搜尋", async () => {
    const t = await setup();
    t.vault.result = null;
    expect(await t.share("/find 微調")).toContain("Workers AI");
  });

  it("VaultDO 失敗時回覆稍後再試，不卡住其他回覆", async () => {
    const t = await setup();
    t.vault.error = new Error("invalid_embedding");
    expect(await t.share("/find 微調")).toContain("稍後再傳一次");
    expect(await t.share("/help")).toContain("/find");
  });

  it("沒有開啟卡片匯出（沒有 VaultDO）時說明沒有卡片向量", async () => {
    const t = await setup({ vault: false });
    expect(await t.share("/find 微調")).toContain("卡片匯出");
  });
});
