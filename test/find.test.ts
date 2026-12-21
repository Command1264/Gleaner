// /find：用一句模糊的話找回卡片（ADR 0008，2026-12-06 使用者同意）。假的 Notion、Telegram 與 VaultDO，不連網。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { FIND_KEEP, FIND_KEEP_MAX, FIND_LIMIT, FIND_QUERY_MAX, FIND_WEAK_SCORE, findButtons, findKeep, findQuery, findText, hybridRank,
  keywordTerms, normalizeNumbers, searchForm } from "../src/core/find.ts";
import { normalSetting, parseSetting } from "../src/inbox/settings.ts";
import { FIND_TERMS_MAX, findShortText, findTermsPrompt, parseFindTerms } from "../src/core/find-terms.ts";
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

  it("命中關鍵字的卡片標「含關鍵字」，沒命中的不標", () => {
    const text = findText("Discord", { kind: "cards", cards: [{ ...PEFT, score: 0.54, keyword: true },
      { id: "ffff0000ffff0000ffff0000ffff0000", title: "LoRA 原理", category: "AI／概念", tags: [], score: 0.6, keyword: false }] });
    expect(text).toContain("1. Hugging Face PEFT 參數高效微調（AI／工具，含關鍵字，相似度 0.54）");
    expect(text).toContain("2. LoRA 原理（AI／概念，相似度 0.60）");
  });

  it("最像的卡片相似度也低於門檻時，提醒可能沒有相關卡片，仍列出結果", () => {
    const weak = { ...PEFT, score: FIND_WEAK_SCORE - 0.01 };
    expect(findText("腳踏車鍊條掉了怎麼修", { kind: "cards", cards: [weak] })).toContain("可能還沒有相關的卡片");
    expect(findText("腳踏車鍊條掉了怎麼修", { kind: "cards", cards: [weak] })).toContain(weak.title);
    expect(findText("顯卡記憶體不夠", { kind: "cards", cards: [PEFT] })).not.toContain("可能還沒有相關的卡片");
  });

  it("沒有卡片、沒有開啟、暫時不能用與失敗時各自說明", () => {
    expect(findText("x", { kind: "cards", cards: [] })).toContain("還沒有可以搜尋的卡片");
    expect(findText("x", { kind: "cards", cards: [], keywordOnly: true })).toContain("沒有卡片含有「x」的關鍵字");
    const keywordOnly = findText("PEFT", { kind: "cards", keywordOnly: true, cards: [{ ...PEFT, score: null, keyword: true }] });
    expect(keywordOnly).toContain("含有「PEFT」關鍵字的 1 張卡片：\n（Workers AI 目前不能用");
    expect(keywordOnly).toContain("（AI／工具，含關鍵字）");
    // 剛存好、還沒有向量的卡片：沒有相似度，不說「相似度偏低」。
    expect(findText("PEFT", { kind: "cards", cards: [{ ...PEFT, score: null, keyword: true }] })).not.toContain("相似度");
    expect(findText("x", { kind: "no_vault" })).toContain("卡片匯出");
    expect(findText("x", { kind: "failed" })).toContain("稍後再傳一次");
  });

  it("額度用完時和其他指令一樣說明暫時無法執行", () => {
    expect(fallbackPlan("find", { now: START, timeZone: "Asia/Taipei" })?.text).toContain("暫時無法執行 /find");
  });
});

describe("關鍵字混合排名（2026-12-08 使用者同意，ADR 0008 修訂）", () => {
  // 向量都已正規化；query 向量是 [1, 0]，內積越大越像。
  const vec = (x: number) => Float32Array.from([x, Math.sqrt(1 - x * x)]);
  const q = vec(1);
  const card = (id: string, title: string, text: string, x: number) => ({ id, title, text: `${title}
${text}`, vector: vec(x) });
  // RustCord 的向量排得比較後面（單字查詢時常見），但標題有查詢的字。相似度都在第一名的 KEYWORD_GAP（0.15）以內：
  // 真實卡片的相似度多在 0.4～0.7 之間（#263）。
  const cards = [
    card("a", "LoRA 原理", "低秩微調", 0.62),
    card("b", "PEFT 參數高效微調", "省顯卡記憶體", 0.6),
    card("c", "RustCord：Rust 寫的原生 Discord 用戶端", "不用 Electron", 0.5),
    card("d", "Codewhale Rust 編程代理", "開源程式代理", 0.52),
    card("e", "聊天軟體比較", "內文提到 discord 的語音頻道", 0.49),
  ];

  it("查詢拆成關鍵字：英文不分大小寫，標點與空白分開，一個字的不算", () => {
    expect(keywordTerms("Discord")).toEqual(["discord"]);
    expect(keywordTerms(" Rust，Discord  的 x ")).toEqual(["rust", "discord"]);
    expect(keywordTerms("怎麼用很少的顯卡記憶體訓練大模型")).toEqual(["怎麼用很少的顯卡記憶體訓練大模型"]);
    expect(keywordTerms("RUST rust")).toEqual(["rust"]);
  });

  it("標題或內文有關鍵字的卡片排到前面，標題比內文優先", () => {
    const found = hybridRank(q, "Discord", cards, 3);
    expect(found.map((c) => c.id)).toEqual(["c", "e", "a"]);
    expect(found[0].keyword).toBe(true);
    expect(found[2].keyword).toBe(false);
    // 顯示的仍是向量相似度。
    expect(found[0].score).toBeCloseTo(0.5, 5);
  });

  it("向量相似度比第一名低超過 0.15 的卡片，只命中內文不加分（#263：常見詞不把意思最接近的卡片擠下去）", () => {
    const pool = [card("target", "Presidio 送 AI 前遮蔽個資", "個資遮蔽", 0.72), card("near", "其他工具", "內容", 0.7),
      card("far", "零成本自架工具箱", "把檔案送給朋友", 0.5), card("far2", "滑鼠設定", "送給玩家", 0.37)];
    const found = hybridRank(q, "送給 AI 前先遮蔽個人資料", pool, 4);
    expect(found[0].id).toBe("target");
    expect(found.find((c) => c.id === "far")!.keyword).toBe(false);
    // 差距在 0.15 以內照常加分。
    const close = [card("top", "其他", "內容", 0.72), card("kw", "零成本自架工具箱", "把檔案送給朋友", 0.6)];
    expect(hybridRank(q, "送給 AI 前先遮蔽個人資料", close, 2)[0]).toMatchObject({ id: "kw", keyword: true });
    // 命中標題（產品名稱）時，差距再大也照常加分。
    const named = [card("top", "其他", "內容", 0.72), card("name", "RustCord：Discord 用戶端", "沒有", 0.3)];
    expect(hybridRank(q, "RustCord", named, 2)[0]).toMatchObject({ id: "name", keyword: true });
  });

  it("同時有兩個關鍵字的卡片排第一", () => {
    expect(hybridRank(q, "Rust Discord", cards, 5)[0].id).toBe("c");
    expect(hybridRank(q, "rust", cards, 5).slice(0, 2).map((c) => c.id).sort()).toEqual(["c", "d"]);
  });

  it("沒有卡片含關鍵字時（模糊的一句話），順序和只用向量相同", () => {
    expect(hybridRank(q, "怎麼用很少的顯卡記憶體訓練大模型", cards, 5).map((c) => c.id)).toEqual(["a", "b", "d", "c", "e"]);
  });

  it("數字寫法互通（#256）：中文數字、千分位、k、數字加單位都轉成阿拉伯數字", () => {
    expect(normalizeNumbers("三千 PR")).toBe("3000 PR");
    expect(normalizeNumbers("3,000 PR")).toBe("3000 PR");
    expect(normalizeNumbers("3k PR")).toBe("3000 PR");
    expect(normalizeNumbers("3K")).toBe("3000");
    expect(normalizeNumbers("3千")).toBe("3000");
    expect(normalizeNumbers("1.5萬")).toBe("15000");
    expect(normalizeNumbers("兩萬三千")).toBe("23000");
    expect(normalizeNumbers("十二")).toBe("12");
    expect(normalizeNumbers("二零二六年")).toBe("2026年");
    // 只有單位字（千萬別、百分之）不是數字，不轉。
    expect(normalizeNumbers("千萬別")).toBe("千萬別");
    // 一般詞裡的數字字兩邊都會轉，比對結果不變。
    expect(normalizeNumbers("統一")).toBe("統1");
    expect(searchForm("Lauren Tan 合進三千 PR")).toBe("lauren tan 合進3000 pr");
  });

  it("數字寫法互通（各國）：漢字大單位、韓文、大寫數字、英文縮寫、各種千分位與印度單位", () => {
    expect(normalizeNumbers("三億五千萬")).toBe("350000000");
    expect(normalizeNumbers("一萬零三")).toBe("10003");
    expect(normalizeNumbers("2兆")).toBe("2000000000000");
    expect(normalizeNumbers("3千萬")).toBe("30000000");
    expect(normalizeNumbers("35萬")).toBe("350000");
    expect(normalizeNumbers("壹仟貳佰")).toBe("1200");
    expect(normalizeNumbers("廿三")).toBe("23");
    // 韓文：只轉阿拉伯數字加單位；韓文字寫的數字也是一般詞（구조「結構」、천사「天使」），不轉。
    expect(normalizeNumbers("3천 PR")).toBe("3000 PR");
    expect(normalizeNumbers("3만원")).toBe("30000원");
    expect(normalizeNumbers("1.5억")).toBe("150000000");
    expect(normalizeNumbers("구조 구조만 천사 삼천 회사 만들다")).toBe("구조 구조만 천사 삼천 회사 만들다");
    // 英文縮寫：M 百萬、B 十億；後面接字母的不是單位（3MB、5ms、best）。
    expect(normalizeNumbers("3M")).toBe("3000000");
    expect(normalizeNumbers("7B model")).toBe("7000000000 model");
    expect(normalizeNumbers("3MB 5ms 2 best")).toBe("3MB 5ms 2 best");
    // 千分位：逗號、全形逗號、撇號、空白；印度的 2 位一組與 lakh、crore。小數點分隔（德文 3.000）和小數分不出來，不轉。
    expect(normalizeNumbers("3'000 3’000 3 000 1 234 567")).toBe("3000 3000 3000 1234567");
    expect(normalizeNumbers("3,00,000 ₹")).toBe("300000 ₹");
    expect(normalizeNumbers("3 lakh 1.5 crore 2lakhs")).toBe("300000 15000000 200000");
    expect(normalizeNumbers("3.000")).toBe("3.000");
  });

  it("阿拉伯數字只接千以上的單位：「2026 十大」「GPT-5 十個」的數字和後面的字不黏在一起", () => {
    expect(normalizeNumbers("2026 十大AI工具")).toBe("2026 十大AI工具");
    expect(normalizeNumbers("GPT-5 十個技巧")).toBe("GPT-5 十個技巧");
    expect(normalizeNumbers("Claude 4 百萬 token")).toBe("Claude 4 百萬 token");
    expect(normalizeNumbers("v2.0三大更新")).toBe("v2.03大更新");
    expect(normalizeNumbers("5三千")).toBe("53000");
    expect(normalizeNumbers("3 千")).toBe("3000");
    // 卡片和查詢各自轉完，關鍵字仍在卡片裡。
    for (const [text, query] of [["2026 十大AI工具", "十大"], ["GPT-5 十個技巧", "十個技巧"], ["v2.0三大更新", "三大更新"],
      ["Claude 4 百萬 token", "百萬"]]) {
      expect(searchForm(text)).toContain(searchForm(query));
    }
  });

  it("比對用的寫法：全形、各種文字的數字、簡體字都轉成同一種寫法", () => {
    expect(searchForm("３０００ ＰＲ ①")).toBe("3000 pr 1");
    // 阿拉伯文、波斯文、印地文、孟加拉文、泰文的數字。
    expect(searchForm("٣٠٠٠ ۳۰۰۰ ३००० ৩০০০ ๓๐๐๐")).toBe("3000 3000 3000 3000 3000");
    // 簡體字轉成台灣繁體字（逐字轉，不轉詞彙）；轉完再換數字：「两万」「3万」「1亿」。
    expect(searchForm("两万 3万 1亿")).toBe("20000 30000 100000000");
    expect(searchForm("网络抓包")).toBe("網絡抓包");
    expect(searchForm("里面")).toBe(searchForm("裡面"));
    // 日文的漢字數字和中文相同。
    expect(searchForm("三千円")).toBe("3000円");
  });

  it("查詢用簡體字、卡片用繁體字（或反過來）都算命中關鍵字", () => {
    const pool = [card("zh", "網路封包分析工具", "抓包", 0.8), card("x", "其他", "內容", 0.9),
      card("y", "又一張", "內容", 0.8), card("z", "第三張", "內容", 0.7)];
    for (const query of ["封包分析", "网路封包"]) {
      expect(hybridRank(q, query, pool, 1)[0]).toMatchObject({ id: "zh", keyword: true });
    }
    expect(keywordTerms("两万 PR")).toEqual(keywordTerms("兩萬 PR"));
  });

  it("查詢寫 3000、卡片寫三千（或反過來）都算命中關鍵字（#256）", () => {
    expect(keywordTerms("3000 PR")).toEqual(["3000", "pr"]);
    expect(keywordTerms("三千 PR")).toEqual(["3000", "pr"]);
    const pool = [card("pr", "一個月合進三千 PR 的三招", "SpaceX 工程師", 0.8), card("x", "其他", "內容", 0.9),
      card("y", "又一張", "內容", 0.8), card("z", "第三張", "內容", 0.7)];
    for (const query of ["3000 PR", "三千 PR", "3k PR"]) {
      expect(hybridRank(q, query, pool, 1)[0]).toMatchObject({ id: "pr", keyword: true });
    }
  });

  it("卡片可以先算好比對用的文字（search），就不必每次查詢再轉一次", () => {
    const pool = [{ ...card("p", "PixelPerch", "Dynamic Island", 0.8), search: { title: "pixelperch", text: "dynamic island 通知" } },
      card("x", "其他", "內容", 0.9), card("y", "又一張", "內容", 0.8), card("z", "第三張", "內容", 0.7)];
    expect(hybridRank(q, "通知", pool, 1)[0]).toMatchObject({ id: "p", keyword: true });
  });

  it("聯想詞（#256）：命中聯想詞比命中內文優先，標題仍最優先", () => {
    const pool = [card("body", "甲", "內文寫到通知", 0.9), { ...card("term", "乙", "沒有", 0.8), terms: ["通知中心", "動態島"] },
      card("title", "通知小幫手", "沒有", 0.78),
      ...Array.from({ length: 10 }, (_, k) => card(`f${k}`, `其他 ${k}`, "內容", 0.8 - k * 0.01))];
    expect(hybridRank(q, "通知", pool, 3).map((c) => c.id)).toEqual(["title", "term", "body"]);
  });

  it("聯想詞（#256）：中文查詢和聯想詞只有部分相同（「抓封包」對「網路封包分析」）也算命中，但比完整命中弱", () => {
    const pool = [{ ...card("part", "Sniffnet", "流量監控", 0.8), terms: ["網路封包分析"] }, card("x", "其他", "內容", 0.9),
      card("y", "又一張", "內容", 0.8), card("z", "第三張", "內容", 0.7), card("w", "第四張", "內容", 0.6)];
    expect(hybridRank(q, "抓封包", pool, 1)[0]).toMatchObject({ id: "part", keyword: true });
    // 兩個字的查詢詞不做部分比對（太容易碰巧對上）。
    expect(hybridRank(q, "封裝", pool, 1)[0].id).toBe("x");
  });

  it("聯想詞（#256）：有「標題＋聯想詞」的短向量時，相似度取兩個向量的較高者", () => {
    const pool = [{ ...card("s", "PixelPerch", "Dynamic Island", 0.1), short: vec(0.95) }, card("x", "其他", "內容", 0.9)];
    const found = hybridRank(q, "怎麼用很少的顯卡記憶體訓練大模型", pool, 2);
    expect(found[0].id).toBe("s");
    expect(found[0].score).toBeCloseTo(0.95, 5);
  });

  it("太常見的字（超過四分之一的卡片都有）不加分", () => {
    const many = Array.from({ length: 8 }, (_, i) => card(`m${i}`, `AI 工具 ${i}`, "", 0.5 - i * 0.01));
    const pool = [...many, card("top", "向量資料庫", "不用自己架", 0.9)];
    expect(hybridRank(q, "AI 向量", pool, 1)[0].id).toBe("top");
    expect(hybridRank(q, "AI", pool, 9)[0].id).toBe("top");
  });

  it("有關鍵字命中的第一名不提醒「可能沒有相關卡片」", () => {
    const weak = { ...PEFT, score: FIND_WEAK_SCORE - 0.1 };
    expect(findText("Discord", { kind: "cards", cards: [{ ...weak, keyword: true }] })).not.toContain("可能還沒有相關的卡片");
    expect(findText("Discord", { kind: "cards", cards: [weak] })).toContain("可能還沒有相關的卡片");
  });
});

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  async probe() {}
}
type Button = { text: string; data: string; sameRow?: boolean };
class FakeTelegram {
  token = "fake-telegram-token";
  sent: Array<{ chat: number; text: string; replyTo?: number; buttons?: Button[] }> = [];
  edits: Array<{ text: string; id: number; buttons?: Button[] }> = [];
  answers: string[] = [];
  async send(chat: number, text: string, replyTo?: number, buttons?: Button[]) {
    this.sent.push({ chat, text, replyTo, buttons });
    return 900 + this.sent.length;
  }
  async edit(_chat: number, text: string, messageId: number, buttons?: Button[]) {
    this.edits.push({ text, id: messageId, buttons });
    return messageId;
  }
  async answer(_id: string, text: string) { this.answers.push(text); }
  async notify() { return 800; }
}
class FakeVault {
  queries: Array<{ text: string; limit: number; keywords?: boolean }> = [];
  result: { cards: Array<Omit<typeof PEFT, "score"> & { score: number | null }>; keywordOnly?: boolean } | null = { cards: [PEFT] };
  error: Error | null = null;
  async similarCards(text: string, limit: number, options?: { keywords?: boolean }) {
    this.queries.push({ text, limit, keywords: options?.keywords });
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
  const settle = async () => {
    for (let i = 0; i < 10; i++) {
      const at = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
      if (at === null || at > clock.now * 1000) break;
      await runInDurableObject(stub, (instance) => instance.alarm());
    }
  };
  return {
    telegram, vault: fake, clock, stub,
    findRows: () => runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ message_id: string; page: number }>("SELECT message_id, page FROM find_results").toArray()),
    async press(data: string) {
      await runInDurableObject(stub, (instance) => instance.pressButton(`cb-${n++}`, data));
      await settle();
    },
    async share(text: string) {
      const id = n++;
      const update = { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
        chat: { id: OWNER, type: "private" }, text } };
      const { share } = await parseUpdate(update, OWNER, START);
      await stub.ingest(id, share, new Date(START * 1000).toISOString());
      await settle();
      return telegram.sent.find((s) => s.replyTo === id)?.text;
    },
  };
}

describe("/find", () => {
  it("把查詢交給 VaultDO 找最像的卡片，回覆列出卡片", async () => {
    const t = await setup();
    const text = await t.share("/find 怎麼用很少的顯卡記憶體訓練大模型");
    expect(t.vault.queries).toEqual([{ text: "怎麼用很少的顯卡記憶體訓練大模型", limit: FIND_KEEP, keywords: true }]);
    expect(text).toContain("Hugging Face PEFT 參數高效微調");
    expect(text).toContain("https://www.notion.so/1234abcd00000000000000000000beef");
  });

  it("沒有查詢文字時說明用法，不呼叫 VaultDO", async () => {
    const t = await setup();
    const text = await t.share("/find");
    expect(t.vault.queries).toEqual([]);
    expect(text).toContain("/find 怎麼用很少的顯卡記憶體訓練大模型");
  });

  it("Workers AI 沒開或額度快用完（VaultDO 回 keywordOnly）：只用關鍵字找並說明；翻頁後仍是同一種結果（#266）", async () => {
    const t = await setup();
    t.vault.result = { keywordOnly: true, cards: Array.from({ length: 9 }, (_, n) => ({ ...PEFT, title: `微調 ${n}`, score: null, keyword: true })) };
    const text = await t.share("/find 微調");
    expect(text).toContain("含有「微調」關鍵字的 9 張卡片（第 1／2 頁）");
    expect(text).toContain("Workers AI 目前不能用");
    expect(await runInDurableObject(t.stub, (i) => i.replies.findResult(`${OWNER}:1`)?.outcome.keywordOnly)).toBe(true);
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

const many = (n: number) => Array.from({ length: n }, (_, i) =>
  ({ ...PEFT, id: `1234abcd-0000-0000-0000-${String(i).padStart(12, "0")}`, title: `卡片${i + 1}` }));

describe("原文網址與併入的小節（#267）", () => {
  const url = "https://example.com/original";
  it("標題下面先列原文網址、再列 Notion 網址，最後縮排列出符合的小節與它的網址", () => {
    const sections = [{ title: "小節甲", url: "https://example.com/a" }, { title: "小節乙", url: null }];
    const lines = findText("微調", { kind: "cards", cards: [{ ...PEFT, url, sections }] }).split("\n").slice(3);
    expect(lines).toEqual([url, expect.stringContaining("notion.so"), "    • 小節甲", "       https://example.com/a", "    • 小節乙"]);
  });

  it("不顯示 Notion 網址時只留原文網址；沒有原文網址（只有截圖）或網址太長的卡片仍附 Notion 網址", () => {
    const text = (c: object) => findText("微調", { kind: "cards", hideNotion: true, cards: [{ ...PEFT, ...c }] });
    expect(text({ url })).toContain(url);
    expect(text({ url })).not.toContain("notion.so");
    expect(text({})).toContain("notion.so");
    expect(text({ url: `${url}?x=${"a".repeat(300)}` })).toContain("notion.so");
  });

  it("超過 Telegram 4096 字時每張少列小節；8 張都有很長的網址也放得下", () => {
    const long = (n: number) => `https://example.com/${"a".repeat(n - 20)}`;
    const cards = (n: number) => many(8).map((c) => ({ ...c, title: "標".repeat(50), url: long(n),
      sections: [1, 2, 3].map((i) => ({ title: `小節${i}${"題".repeat(45)}`, url: long(n) })) }));
    const fits = findText("微調", { kind: "cards", cards: cards(100) });
    expect(fits.length).toBeLessThanOrEqual(4096);
    expect(fits).toContain("小節1");
    expect(fits).not.toContain("小節3");
    const longest = findText("問".repeat(FIND_QUERY_MAX), { kind: "cards", cards: cards(300) });
    expect(longest.length).toBeLessThanOrEqual(4096);
    expect(longest).toContain("8. ");
  });

  const v = (...xs: number[]) => Float32Array.from(xs);
  const base = { text: "摘要", vector: v(1, 0) };
  const topic = { id: "t", title: "主題", ...base, vector: v(0.6, 0.8), sections: [
    { title: "模型量化", text: "省顯存的作法", vector: v(0.8, 0.6) }, { title: "其他", text: "無關", vector: v(0, 1) }] };
  const other = { id: "o", title: "別張", ...base, vector: v(0.7, 0.71) };

  it("關鍵字只在小節裡也找得到卡片，並指出是哪個小節；小節意思夠接近也算", () => {
    const [hit] = hybridRank(v(0, 1), "量化", [other, topic], 2);
    expect(hit).toMatchObject({ id: "t", keyword: true });
    expect(hit.hits[0]).toBe(0);
    const [near] = hybridRank(v(1, 0), "沒有這個字", [other, topic], 2);
    expect(near).toMatchObject({ id: "t", keyword: false, hits: [0] });
    expect(near.score).toBeCloseTo(0.8);
  });

  it("只用關鍵字找（沒有向量）時，小節一樣能命中", () => {
    expect(hybridRank(null, "量化", [other, topic], 2)).toMatchObject([{ id: "t", score: null, keyword: true, hits: [0] }]);
  });
});

describe("/find 翻頁（#260）", () => {
  it("一次保留 24 張、每頁 8 張", () => {
    expect(FIND_KEEP).toBe(24);
    expect(FIND_LIMIT).toBe(8);
  });

  it("最多找幾張可以設定：8～80 張，沒設定或看不懂時 24 張，超出範圍取最接近的值", () => {
    expect(FIND_KEEP_MAX).toBe(80);
    expect(findKeep(undefined)).toBe(24);
    expect(findKeep("")).toBe(24);
    expect(findKeep("abc")).toBe(24);
    expect(findKeep("40")).toBe(40);
    expect(findKeep("5")).toBe(8);
    expect(findKeep("200")).toBe(80);
    expect(normalSetting("GLEANER_FIND_KEEP", "")).toBe("24");
    expect(parseSetting("GLEANER_FIND_KEEP", "80")).toEqual({ key: "GLEANER_FIND_KEEP", value: "80" });
    expect(parseSetting("GLEANER_FIND_KEEP", "7")).toBeNull();
    expect(parseSetting("GLEANER_FIND_KEEP", "81")).toBeNull();
    expect(parseSetting("GLEANER_FIND_KEEP", "8.5")).toBeNull();
  });

  it("管理畫面改了張數，下一次 /find 就照新的張數找", async () => {
    const t = await setup();
    const result = await t.stub.settingAction("GLEANER_FIND_KEEP", "80");
    expect(result.done).toBe(true);
    t.vault.result = { cards: many(80) };
    await t.share("/find 微調");
    expect(t.vault.queries.at(-1)!.limit).toBe(80);
    expect(t.telegram.sent.at(-1)!.text).toContain("（第 1／10 頁）");
    await t.press("find:p9:1");
    expect(t.telegram.edits.at(-1)!.text).toContain("80. 卡片80（");
  });

  it("每頁列 8 張，編號接續前一頁，標題寫第幾頁；只有一頁時不寫頁數", () => {
    const cards = many(20);
    const p1 = findText("微調", { kind: "cards", cards }, 1);
    expect(p1).toContain("和「微調」最像的 20 張卡片（第 2／3 頁）：");
    expect(p1).toContain("9. 卡片9（");
    expect(p1).toContain("16. 卡片16（");
    expect(p1).not.toContain("卡片8（");
    expect(p1).not.toContain("卡片17（");
    expect(findText("微調", { kind: "cards", cards }, 2)).toContain("20. 卡片20（");
    expect(findText("微調", { kind: "cards", cards: many(3) })).toContain("和「微調」最像的 3 張卡片：");
  });

  it("「可能還沒有相關的卡片」只在第一頁", () => {
    const cards = many(10).map((c) => ({ ...c, score: FIND_WEAK_SCORE - 0.1 }));
    expect(findText("x", { kind: "cards", cards }, 0)).toContain("可能還沒有相關的卡片");
    expect(findText("x", { kind: "cards", cards }, 1)).not.toContain("可能還沒有相關的卡片");
  });

  it("按鈕：第一頁只有「下一頁」、最後一頁只有「上一頁」，各自一行；中間兩個同一行；只有一頁時沒有按鈕", () => {
    expect(findButtons(0, 1, 7)).toEqual([]);
    expect(findButtons(0, 3, 7)).toEqual([{ text: "下一頁", data: "find:p1:7" }]);
    expect(findButtons(2, 3, 7)).toEqual([{ text: "上一頁", data: "find:p1:7" }]);
    expect(findButtons(1, 3, 7)).toEqual([{ text: "上一頁", data: "find:p0:7" },
      { text: "下一頁", data: "find:p2:7", sameRow: true }]);
  });

  it("按下一頁、上一頁在原訊息換頁，不再呼叫 VaultDO", async () => {
    const t = await setup();
    t.vault.result = { cards: many(20) };
    const first = t.telegram.sent.length;
    await t.share("/find 微調");
    const reply = t.telegram.sent[first];
    expect(reply.text).toContain("（第 1／3 頁）");
    expect(reply.buttons).toEqual([{ text: "下一頁", data: "find:p1:1" }]);

    await t.press("find:p1:1");
    let edit = t.telegram.edits.at(-1)!;
    expect(edit.id).toBe(901);
    expect(edit.text).toContain("（第 2／3 頁）");
    expect(edit.text).toContain("9. 卡片9（");
    expect(edit.buttons).toEqual([{ text: "上一頁", data: "find:p0:1" }, { text: "下一頁", data: "find:p2:1", sameRow: true }]);

    await t.press("find:p2:1");
    edit = t.telegram.edits.at(-1)!;
    expect(edit.text).toContain("20. 卡片20（");
    expect(edit.buttons).toEqual([{ text: "上一頁", data: "find:p1:1" }]);

    await t.press("find:p0:1");
    expect(t.telegram.edits.at(-1)!.text).toBe(reply.text);
    expect(t.vault.queries).toHaveLength(1);
    expect(t.telegram.sent).toHaveLength(first + 1);
  });

  it("設定「/find 顯示 Notion 網址」關掉後只列原文網址；之後改設定，舊的結果照原本的寫法翻頁（#267）", async () => {
    const t = await setup();
    t.vault.result = { cards: many(20).map((c) => ({ ...c, url: `https://example.com/${c.id}` })) };
    await t.stub.settingAction("GLEANER_FIND_NOTION_URL", "0");
    await t.share("/find 微調");
    expect(t.telegram.sent.at(-1)!.text).toContain("https://example.com/");
    expect(t.telegram.sent.at(-1)!.text).not.toContain("notion.so");
    expect(t.telegram.sent.at(-1)!.buttons).toHaveLength(1);
    await t.stub.settingAction("GLEANER_FIND_NOTION_URL", "1");
    await t.press("find:p1:1");
    expect(t.telegram.edits.at(-1)!.text).not.toContain("notion.so");
    expect(t.telegram.edits.at(-1)!.buttons).toHaveLength(2);
    await t.share("/find 微調");
    expect(t.telegram.sent.at(-1)!.text).toContain("notion.so");
  });

  it("同一個按鈕連按兩次停在同一頁；超出範圍的頁數不換頁", async () => {
    const t = await setup();
    t.vault.result = { cards: many(20) };
    await t.share("/find 微調");
    await t.press("find:p1:1");
    await t.press("find:p1:1");
    expect(t.telegram.edits.at(-1)!.text).toContain("（第 2／3 頁）");
    const edits = t.telegram.edits.length;
    await t.press("find:p5:1");
    expect(t.telegram.edits).toHaveLength(edits);
    expect(t.telegram.answers.at(-1)).toContain("不能用");
  });

  it("結果過了保留期就請使用者重新搜尋", async () => {
    const t = await setup();
    t.vault.result = { cards: many(20) };
    await t.share("/find 微調");
    expect(await t.findRows()).toEqual([{ message_id: `${OWNER}:1`, page: 0 }]);
    t.clock.now += 31 * 86400;
    await t.share("/help");
    expect(await t.findRows()).toEqual([]);
    await t.press("find:p1:1");
    expect(t.telegram.answers.at(-1)).toContain("/find");
  });
});

describe("聯想詞（#256）", () => {
  it("提示詞包含卡片文字，要求寫卡片沒寫出、但找卡片時會想到的詞", () => {
    const p = findTermsPrompt("PixelPerch\nWindows 上的 Dynamic Island");
    expect(p.user).toContain("Dynamic Island");
    expect(p.system).toContain("聯想");
    expect(p.schema).toMatchObject({ type: "object", required: ["terms"] });
  });

  it("解析模型回應：物件或 JSON 字串都可以；去掉空白、重複、太長與非字串，最多 FIND_TERMS_MAX 個", () => {
    expect(parseFindTerms({ terms: [" 通知 ", "動態島", "通知", "", 3, "x".repeat(41)] })).toEqual(["通知", "動態島"]);
    expect(parseFindTerms(JSON.stringify({ terms: ["提醒"] }))).toEqual(["提醒"]);
    expect(parseFindTerms({ terms: Array.from({ length: 30 }, (_, i) => `詞${i}`) }))
      .toHaveLength(FIND_TERMS_MAX);
    expect(parseFindTerms("不是 JSON")).toEqual([]);
    expect(parseFindTerms(null)).toEqual([]);
  });

  it("短向量的文字：標題加一行聯想詞", () => {
    expect(findShortText("PixelPerch", ["通知", "動態島"])).toBe("PixelPerch\n通知、動態島");
  });
});
