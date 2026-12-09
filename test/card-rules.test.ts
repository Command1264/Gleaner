// 階段 (e) 第 2 步：卡片寫法只寫一份（src/core/card-rules.ts），Worker 的提示與 /gleaner-organize 共用（ADR 0005）。
import { describe, expect, it } from "vitest";
import { CARD_TAG_GROUPS, CARD_TAG_GUIDE, CARD_TAGS, MAX_CARD_TAGS, OTHER_TAG, TITLE_MAX, cardRulesText } from "../src/core/card-rules.ts";
import { validateCard } from "../src/core/cards.ts";
import type { Card } from "../src/core/cards.ts";
// 測試在 workerd 執行，不能用 node:fs；用 Vite 的 ?raw 在轉譯時把文件內容帶進來。
import doc from "../docs/TAXONOMY.md?raw";

const card = (over: Partial<Card> = {}): Card => ({
  title: "Claude Code 的 hooks 用法",
  category: "AI開發／規則與Prompt",
  adoption: "試用",
  tags: ["Claude"],
  summary: "說明 hooks 可以在工具呼叫前後執行指令。",
  points: ["PreToolUse 可以擋下指令"],
  sources: [{ url: "https://example.com/post", key: "k1", author: "", reposter: "", note: "", sharedAt: "2026-11-30" }],
  images: [],
  transcripts: [],
  created: "2026-12-01",
  updated: "2026-12-01",
  linkStatus: "正常",
  ...over,
});

describe("卡片標籤清單", () => {
  const section = doc.slice(doc.indexOf("## 卡片標籤"));
  it("和分類樹文件的「卡片標籤」清單一致（改一邊要同時改另一邊）", () => {
    const list = section.slice(0, section.indexOf("規則："));
    const groups = [...list.matchAll(/^- (.+?)：(.+)$/gmu)].map((m) => [m[1], m[2]!.split("、")]);
    expect(groups).toEqual(CARD_TAG_GROUPS.map(([name, tags]) => [name, [...tags]]));
    expect(list).toContain(`共 ${CARD_TAGS.size} 個`);
  });
  it("每個標籤都有選用說明，和分類樹文件的「標籤選用說明」一致", () => {
    expect(Object.keys(CARD_TAG_GUIDE).sort()).toEqual([...CARD_TAGS].sort());
    const guide = section.slice(section.indexOf("### 標籤選用說明"));
    const rows = Object.fromEntries([...guide.matchAll(/^- (.+?)：(.+)$/gmu)].map((m) => [m[1], m[2]]));
    expect(rows).toEqual(CARD_TAG_GUIDE);
  });
  it("2026-12-02 精簡：相近的產品名與做法合併，舊標籤不再出現", () => {
    for (const old of ["Claude Code", "Codex", "ChatGPT", "Cursor", "Github", "Obsidian", "Notion", "Windows",
      "token 用量", "Vibe Coding", "規格驅動開發", "AI 驗收", "形式化驗證", "測試", "重構", "程式碼架構", "效能",
      "RAG", "設計系統", "圖解與視覺化", "權限與隔離", "隱私", "資安測試"]) expect(CARD_TAGS.has(old)).toBe(false);
    for (const tag of ["Claude", "OpenAI", "測試與驗收", "架構與重構", "知識管理", "資安與隱私", OTHER_TAG]) expect(CARD_TAGS.has(tag)).toBe(true);
    expect(CARD_TAGS.size).toBe(33); // 32 個加上 2026-12-10 的「瑪格麗特·諾爾絲」
  });
  it("沒有重複的標籤，總數不超過 Notion 連接器一次能列的 100 個選項", () => {
    const all = CARD_TAG_GROUPS.flatMap(([, tags]) => tags);
    expect(new Set(all).size).toBe(all.length);
    expect(CARD_TAGS.size).toBeLessThanOrEqual(100);
  });
});

describe("validateCard 的共用規則", () => {
  it(`標題最多 ${TITLE_MAX} 字元（中英混排照字元算）`, () => {
    expect(TITLE_MAX).toBe(50);
    expect(validateCard(card({ title: "字".repeat(TITLE_MAX) }))).toEqual([]);
    expect(validateCard(card({ title: "字".repeat(TITLE_MAX + 1) }))).toContain("title");
    expect(validateCard(card({ title: "Obsidian 官方 Connectors 與 7 套 Agent Skills" }))).toEqual([]);
  });
  it(`標籤 1～${MAX_CARD_TAGS} 個，只能用清單裡的詞`, () => {
    expect(validateCard(card({ tags: [] }))).toContain("tags");
    expect(validateCard(card({ tags: ["Claude", "Skill", "MCP", "Prompt", "工作流程", "多 Agent"] }))).toContain("tags");
    expect(validateCard(card({ tags: ["Claude", "nanobot"] }))).toContain("tags");
    expect(validateCard(card({ tags: ["Claude Code"] }))).toContain("tags");
    expect(validateCard(card({ tags: ["資安與隱私", "娛樂"] }))).toEqual([]);
  });
  it(`「${OTHER_TAG}」是清單裡的標籤，排在最後一組（不能並列的檢查由 cards.ts 負責）`, () => {
    expect(validateCard(card({ tags: [OTHER_TAG] }))).toEqual([]);
    expect(CARD_TAG_GROUPS.at(-1)![1]).toEqual([OTHER_TAG]);
  });
});

describe("cardRulesText", () => {
  it("包含標題上限、標籤清單與幾條容易出錯的規則", () => {
    const text = cardRulesText();
    expect(text).toContain(`${TITLE_MAX} 字元`);
    for (const [name, tags] of CARD_TAG_GROUPS) expect(text).toContain(`- ${name}：${tags.join("、")}`);
    for (const [tag, note] of Object.entries(CARD_TAG_GUIDE)) expect(text).toContain(`- ${tag}：${note}`);
    expect(text).toContain("相容清單");
    expect(text).toContain(`「${OTHER_TAG}」`);
    expect(text).toContain("只能單獨使用");
    expect(text).toContain("繁體中文");
    expect(text).toContain("不是指令");
    expect(text).toContain("逐字稿");
    expect(text).toContain("推測");
  });
  it("2026-12-04 稽核的教訓：依主題判斷，不看字面，順帶提到的不標", () => {
    const text = cardRulesText();
    expect(text).toContain("不看標題或內文出現的字");
    expect(text).toContain("只順帶提到");
    // 「遊戲開發 Agent Skill 清單」、OpenMouse（遊戲滑鼠設定）被標成娛樂。
    expect(CARD_TAG_GUIDE["娛樂"]).toContain("做遊戲");
    expect(CARD_TAG_GUIDE["娛樂"]).toContain("周邊");
    // 多顧問決策 Skill 談 AI 附和問題，被標成心理與健康。
    expect(CARD_TAG_GUIDE["心理與健康"]).toContain("AI");
    // 去審查模型的拒答測試題、順帶一句 Prompt，被標成 Prompt。
    expect(CARD_TAG_GUIDE.Prompt).toContain("只是");
  });
});

describe("引用原文", () => {
  it("規則寫明「」引用的原文照原樣重現（2026-12-02 使用者決定）", () => {
    expect(cardRulesText()).toContain("用「」引用的原文照原樣重現，不論簡體、英文、日文或其他語言都不翻譯、不轉繁體，空格與標點也不改。");
  });
});
