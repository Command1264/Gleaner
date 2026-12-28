// 階段 (d) 整理流程的純函式（src/core/cards.ts）：卡片檔名、Markdown、Notion 欄位、提案與需要補充的頁面。
import { describe, expect, it } from "vitest";
import {
  CARD_DIR, cardFileName, cardPath, linkStatus,
  cleanCard, needsInfo, notionContent, notionProperties, renderProposal, safeUrl,
  validateCard,
} from "../src/core/cards.ts";
import type { Card, CardShare } from "../src/core/cards.ts";
import { CATEGORIES, UNKNOWN_CATEGORY, readingScope } from "../src/core/classify.ts";
import { UNFINISHED_POST } from "../src/core/unfinished.ts";
import { topicSourceBlocks } from "../src/core/card-blocks.ts";

const card = (over: Partial<Card> = {}) => ({
  title: "Claude Code 的 hooks 用法",
  category: "AI開發／規則與Prompt",
  adoption: "試用",
  tags: ["Claude"],
  summary: "說明 hooks 可以在工具呼叫前後執行指令。",
  points: ["PreToolUse 可以擋下指令", "設定寫在 settings.json", "hook 輸出會回到對話"],
  sources: [{ url: "https://example.com/post", key: "k1", author: "某作者", reposter: "", note: "這篇講 hooks", sharedAt: "2026-11-30" }],
  images: [],
  transcripts: [],
  created: "2026-12-01",
  updated: "2026-12-01",
  notionId: "1f2e3d4c",
  linkStatus: "正常",
  ...over,
});

describe("cardFileName", () => {
  it("替換 Windows 與 Obsidian 不能用在檔名的字元", () => {
    expect(cardFileName('a/b\\c:d*e?f"g<h>i|j#k^l[m]n')).toBe("a b c d e f g h i j k l m n");
  });
  it("去掉控制字元、頭尾空白與結尾的點，並限制長度", () => {
    expect(cardFileName("  標題\n第二行.  ")).toBe("標題 第二行");
    expect([...cardFileName("長".repeat(200))].length).toBe(80);
  });
  it("空標題給預設名稱", () => {
    expect(cardFileName("///")).toBe("未命名卡片");
  });
  it("Windows 保留名稱加底線", () => {
    expect(cardFileName("CON")).toBe("CON_");
  });
});

describe("cardPath", () => {
  it("放在卡片資料夾；同名時加建立日期，仍同名再加序號", () => {
    expect(cardPath("標題", new Set(), "2026-12-01")).toBe(`${CARD_DIR}/標題.md`);
    const taken = new Set([`${CARD_DIR}/標題.md`]);
    expect(cardPath("標題", taken, "2026-12-01")).toBe(`${CARD_DIR}/標題 2026-12-01.md`);
    taken.add(`${CARD_DIR}/標題 2026-12-01.md`);
    expect(cardPath("標題", taken, "2026-12-01")).toBe(`${CARD_DIR}/標題 2026-12-01 2.md`);
  });
  it("比對同名時不分大小寫（Windows 檔案系統）", () => {
    expect(cardPath("abc", new Set([`${CARD_DIR}/ABC.md`]), "2026-12-01")).toBe(`${CARD_DIR}/abc 2026-12-01.md`);
  });
});

describe("validateCard", () => {
  it("缺欄位、分類不在分類樹、待補資料、來源沒有 Key 都擋下", () => {
    expect(validateCard(card())).toEqual([]);
    expect(validateCard(card({ title: "" }))).toContain("title");
    expect(validateCard(card({ category: "亂寫" }))).toContain("category");
    expect(validateCard(card({ category: UNKNOWN_CATEGORY }))).toContain("category");
    expect(validateCard(card({ sources: [] }))).toContain("sources");
    expect(validateCard(card({ sources: [{ url: "https://e.com", key: "" }] }))).toContain("sources");
    expect(validateCard(card({ adoption: "亂寫" }))).toContain("adoption");
    expect(validateCard(card({ points: [] }))).toContain("points");
    expect(validateCard(card({ images: [{ file: "../外面.png" }] }))).toContain("images");
    expect(validateCard(card({ sources: [{ url: "javascript:alert(1)", key: "k" }] }))).toContain("sources");
    expect(validateCard(card({ sources: [{ url: "", key: "k" }] }))).toEqual([]);
  });
});

describe("來源標題（#199）", () => {
  const titled = (over: Record<string, unknown> = {}) => card({ sources: [{ url: "https://www.example.com/post", key: "k1",
    author: "某作者", reposter: "", note: "", sharedAt: "2026-11-30", title: "Hooks 入門", ...over }] });
  it("有標題時連結文字是標題，作者與網域放在後面", () => {
    expect(notionContent(titled())).toContain("- [Hooks 入門](https://www.example.com/post) — 某作者・`example.com`");
  });
  it("沒有作者時只放網域", () => {
    expect(notionContent(titled({ author: "" }))).toContain("- [Hooks 入門](https://www.example.com/post) — `example.com`");
  });
  it("標題超過 60 字截斷加「…」，方括號拿掉", () => {
    const long = "長".repeat(70);
    expect(notionContent(titled({ title: `[${long}]` }))).toContain(`- [${"長".repeat(60)}…](https://www.example.com/post)`);
  });
  it("沒有標題時維持「作者：網址」；媒體分享照舊寫 Telegram 分享的媒體", () => {
    expect(notionContent(titled({ title: "" }))).toContain("- [某作者：https://www.example.com/post](https://www.example.com/post)");
    expect(notionContent(titled({ url: "" }))).toContain("- 某作者：Telegram 分享的媒體");
  });
  it("Worker 的區塊：連結文字是標題，後面的作者與網域是一般文字（網域是行內程式碼）", () => {
    const [item] = topicSourceBlocks(titled()) as unknown as Array<{ bulleted_list_item: { rich_text: Array<{ text: { content: string; link?: { url: string } }; annotations?: unknown }> } }>;
    const rich = item.bulleted_list_item.rich_text;
    expect(rich[0]).toMatchObject({ text: { content: "Hooks 入門", link: { url: "https://www.example.com/post" } } });
    expect(rich.map((r) => r.text.content).join("")).toBe("Hooks 入門 — 某作者・example.com");
    expect(rich.at(-1)).toMatchObject({ text: { content: "example.com" }, annotations: { code: true } });
  });
  it("顯示的網址與網域是看得懂的字（中文網域、編碼過的中文），連結仍是原本的網址（2026-12-21）", () => {
    const raw = "https://xn--pssy23gqgbz2d718b.com/%E8%A1%A8%E6%83%85";
    expect(notionContent(titled({ url: raw }))).toContain(`- [Hooks 入門](${raw}) — 某作者・蓝色大肥鱼.com`);
    expect(notionContent(titled({ url: raw, title: "" }))).toContain(`- [某作者：https://蓝色大肥鱼.com/表情](${raw})`);
  });
  it("來源標題不是字串時卡片不合格", () => {
    expect(validateCard(titled({ title: 3 }))).toContain("sources");
    expect(validateCard(titled())).toEqual([]);
  });
});

describe("媒體分享的來源", () => {
  it("沒有網址時寫成 Telegram 分享的媒體，frontmatter 與 Notion 欄位不放空網址", () => {
    const media = card({ sources: [{ url: "", key: "m1", author: "", reposter: "", note: "截圖備註", sharedAt: "2026-11-28" }] });
    expect(notionContent(media)).toContain("- Telegram 分享的媒體\n  - 補充：截圖備註（2026-11-28 分享）");
    expect(notionProperties(media, "p").來源網址).toBe("");
  });
});

describe("notionProperties 與 notionContent", () => {
  it("欄位與卡片資料庫一致", () => {
    const props = notionProperties(card({ sources: [
      { url: "https://a.com", key: "k1", author: "", reposter: "", note: "", sharedAt: "2026-11-30" },
      { url: "https://b.com", key: "k2", author: "", reposter: "", note: "", sharedAt: "2026-11-30" },
    ] }), `${CARD_DIR}/標題.md`);
    expect(props).toEqual({
      Name: "Claude Code 的 hooks 用法", 分類: "AI開發／規則與Prompt", 建議: "試用", 標籤: ["Claude"],
      來源網址: "https://a.com\nhttps://b.com", 來源Key: "k1\nk2",
      "date:建立日期:start": "2026-12-01", "date:建立日期:is_datetime": 0,
      "date:更新日期:start": "2026-12-01", "date:更新日期:is_datetime": 0,
      Obsidian路徑: `${CARD_DIR}/標題`, 連結狀態: "正常",
    });
  });
  it("沒有 Obsidian 路徑時不送這個欄位（ADR 0004：路徑由 Worker 匯出時決定，更新卡片不會把它清空）", () => {
    expect(notionProperties(card())).not.toHaveProperty("Obsidian路徑");
  });
  it("內文有摘要、重點、來源、圖片與收合的逐字稿", () => {
    const md = notionContent(card({ transcripts: [{ label: "影片逐字稿（15 秒）", text: "內容 <b>" }] }), ['<image source="file-upload://abc" />']);
    expect(md).toContain("說明 hooks");
    expect(md).toContain("## 重點");
    expect(md).toContain("- PreToolUse 可以擋下指令");
    expect(md).toContain("[某作者：https://example.com/post](https://example.com/post)");
    expect(md).toContain('<image source="file-upload://abc" />');
    expect(md).toContain("<toggle>影片逐字稿（15 秒）\n\n內容 \\<b>\n</toggle>");
  });
  // Notion 會把「名稱.副檔名」與裸網址自動轉成連結，網址後緊接全形標點或中文時連那些字一起包進去（2026-12-01 第 3、4 輪實測）。
  it("檔名與網域包成行內程式碼，不讓 Notion 自動轉成 http:// 連結", () => {
    const md = notionContent(card({
      summary: "把規則寫進 AGENTS.md，網站在 themodernsoftware.dev。",
      points: ["用 verify.py 檢查", "Character.AI 的故事", "版本 v0.15.46 與 Claude 5.5、92.6K 星、1.9k 不變", "已經是 `CLAUDE.md` 的不重包"],
      transcripts: [{ label: "逐字稿", text: "官方開放了schema.unmap.org來測試" }],
    }));
    expect(md).toContain("把規則寫進 `AGENTS.md`，網站在 `themodernsoftware.dev`。");
    expect(md).toContain("- 用 `verify.py` 檢查");
    expect(md).toContain("- `Character.AI` 的故事");
    expect(md).toContain("- 版本 v0.15.46 與 Claude 5.5、92.6K 星、1.9k 不變");
    expect(md).toContain("- 已經是 `CLAUDE.md` 的不重包");
    expect(md).toContain("官方開放了`schema.unmap.org`來測試");
  });
  // 「資料夾/檔名.副檔名」的路徑：以前只看到檔名、又因前面是 / 而跳過，Notion 把 install-ime.sh 轉成 http://install-ime.sh（2026-12-14 重整試跑）。
  it("路徑整段包成行內程式碼，檔名不會被 Notion 轉成連結", () => {
    const md = notionContent(card({
      summary: "執行 scripts/install-ime.sh 安裝，設定寫在 ~/.claude/rules/pstack-models.md。",
      points: ["見 ./docs/a.md、src/core/cards.ts。", "資料夾 tools/organize 沒有副檔名不包"],
    }));
    expect(md).toContain("執行 `scripts/install-ime.sh` 安裝，設定寫在 `~/.claude/rules/pstack-models.md`。");
    expect(md).toContain("- 見 `./docs/a.md`、`src/core/cards.ts`。");
    expect(md).toContain("- 資料夾 tools/organize 沒有副檔名不包");
  });
  // IG 帳號「@名稱.tld」：以前 @ 開頭的整段跳過，Notion 把 brewbytes.ai 轉成 http://brewbytes.ai（#277 改既有卡片時發現）。
  it("@ 開頭、像網域的帳號名整段包起來，電子郵件不動", () => {
    const md = notionContent(card({
      sources: [{ key: "k", url: "https://www.instagram.com/reel/x/", author: "BrewBytes AI @brewbytes.ai", title: "標題" }],
      points: ["作者 (@your.engineer.ben) 說", "寄到 someone@example.com 詢問", "帳號 @jiangwenyi.com.c 與 @chihua.wang.3"],
    }));
    expect(md).toContain("— BrewBytes AI `@brewbytes.ai`・`instagram.com`");
    expect(md).toContain("- 作者 (`@your.engineer.ben`) 說");
    expect(md).toContain("- 寄到 someone@example.com 詢問");
    expect(md).toContain("- 帳號 `@jiangwenyi.com.c` 與 `@chihua.wang.3`");
  });
  it("斜線開頭的根目錄檔案也整段包起來，網址裡的路徑不動", () => {
    const md = notionContent(card({
      summary: "攻擊者讓 Agent 讀 /index.md 的指示。",
      points: ["官網 https://example.com/docs/a.md 照常是連結"],
    }));
    expect(md).toContain("讀 `/index.md` 的指示");
    expect(md).not.toContain("`/docs/a.md`");
  });
  it("裸網址轉成明確的連結，結尾的全形標點與中文不算進網址", () => {
    const md = notionContent(card({
      summary: "專案在 https://github.com/H-mmer/pentest-agents（貼文以英文寫成）。",
      points: ["網址 https://example.com/a，網域花了錢", "結尾句點 https://example.com/b."],
    }));
    expect(md).toContain("專案在 [https://github.com/H-mmer/pentest-agents](https://github.com/H-mmer/pentest-agents)（貼文以英文寫成）。");
    expect(md).toContain("- 網址 [https://example.com/a](https://example.com/a)，網域花了錢");
    expect(md).toContain("- 結尾句點 [https://example.com/b](https://example.com/b).");
  });
  it("沒有 https:// 的網域加路徑也整段包起來，結尾的全形標點與句點不算進去", () => {
    const md = notionContent(card({
      summary: "GitHub：github.com/H-mmer/pentest-agents（貼文以英文寫成）",
      points: ["專案在 github.com/rullerzhou-afk/clawd-on-desk。", "見 example.com/a/b."],
    }));
    expect(md).toContain("GitHub：`github.com/H-mmer/pentest-agents`（貼文以英文寫成）");
    expect(md).toContain("- 專案在 `github.com/rullerzhou-afk/clawd-on-desk`。");
    expect(md).toContain("- 見 `example.com/a/b`.");
  });
  it("來源的備註也套用，來源連結本身不變", () => {
    const md = notionContent(card({ sources: [{ url: "https://example.com/post", key: "k1", author: "a.dev", reposter: "",
      note: "看 README.md", sharedAt: "2026-11-30" }] }));
    expect(md).toContain("[a.dev：https://example.com/post](https://example.com/post)");
    expect(md).toContain("  - 補充：看 `README.md`（2026-11-30 分享）");
  });
});

describe("linkStatus", () => {
  it("只有 404 與 410 算失效", () => {
    expect(linkStatus(200)).toBe("正常");
    expect(linkStatus(301)).toBe("正常");
    expect(linkStatus(404)).toBe("失效");
    expect(linkStatus(410)).toBe("失效");
    expect(linkStatus(403)).toBe("未讀到");
    expect(linkStatus(500)).toBe("未讀到");
    expect(linkStatus(null)).toBe("未讀到");
  });
});

describe("needsInfo", () => {
  const page = (over: Record<string, unknown>) => ({ 分類: "學習資源", Status: "待整理", 閱讀範圍: "網址＋網頁標題、簡介與正文", ...over });
  it("分類完成的頁面不需要補充", () => {
    expect(needsInfo(page({}))).toBeNull();
  });
  it("分類還沒完成", () => {
    expect(needsInfo(page({ 分類: null }))).toMatch(/分類還沒完成/);
  });
  it("X 長文或文章只讀到開頭、已標待人工補充：請使用者貼上原文；補了就可以整理（併進既有卡片，2026-12-06）", () => {
    const scope = "網址＋X 貼文與作者（X 長文只讀到開頭）";
    expect(needsInfo(page({ Status: "待人工補充", 閱讀範圍: scope }))).toMatch(/只讀到開頭.*貼上原文/u);
    expect(needsInfo(page({ Status: "待人工補充", 閱讀範圍: "網址＋X 貼文與作者（X 文章只讀到標題與開頭）" }))).toMatch(/貼上原文/u);
    expect(needsInfo(page({ Status: "待人工補充", 閱讀範圍: scope, "人工補充（工具／Skill）": "原文全文" }))).toBeNull();
  });
  it("貼文看起來沒講完、已標待人工補充：請使用者貼上後續；補了就可以整理（#336）", () => {
    const scope = readingScope({ note: null, meta: { kind: "threads", description: "內文", fullText: true, incomplete: UNFINISHED_POST } });
    expect(scope).toBe(`網址＋Threads 貼文全文與作者（${UNFINISHED_POST}）`);
    expect(needsInfo(page({ Status: "待人工補充", 閱讀範圍: scope }))).toMatch(/沒講完.*貼上後續內容/u);
    expect(needsInfo(page({ Status: "待人工補充", 閱讀範圍: scope, "人工補充（工具／Skill）": "後續" }))).toBeNull();
  });
  it("待補資料依閱讀範圍說明缺什麼", () => {
    expect(needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址（Instagram 不抓）" }))).toMatch(/轉傳影片檔或截圖/);
    expect(needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址＋分享備註（oEmbed 回應 404）" }))).toMatch(/讀不到內容/);
    expect(needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址" }))).toMatch(/資料不足/);
  });
  it("IG 讀到影片畫面或逐字稿時，不說「讀不到」而是資料不足（2026-11-30 驗收）", () => {
    expect(needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址＋IG 貼文說明與作者＋影片畫面（3 張）" }))).toMatch(/^資料不足/);
    expect(needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址＋IG 貼文說明與作者＋影片逐字稿（14 秒）" }))).toMatch(/^資料不足/);
  });
  it("IG 只讀到貼文說明、影片讀取失敗時，說明影片沒讀到", () => {
    const reason = needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址＋IG 貼文說明與作者（1 個附件讀取失敗）" }));
    expect(reason).toMatch(/^IG 影片沒讀到/);
    expect(reason).toMatch(/轉傳影片檔/);
  });
  it("標成待人工補充的頁面", () => {
    expect(needsInfo(page({ Status: "待人工補充" }))).toMatch(/待人工補充/);
  });
  it("Status 是「待人工補充」的頁面（#114 合併欄位後）", () => {
    expect(needsInfo(page({ Status: "待人工補充" }))).toMatch(/待人工補充/);
    expect(needsInfo(page({ Status: "待人工補充", "人工補充（工具／Skill）": "一個 CLI 工具" }))).toBeNull();
    expect(needsInfo(page({ Status: "待整理" }))).toBeNull();
  });
  it("只看 Status：舊欄位「人工審查」不再影響判斷（#114）", () => {
    expect(needsInfo(page({ 人工審查: "待人工補充" }))).toBeNull();
  });
  it("已經寫了人工補充就可以整理，不必把 Status 改回待整理", () => {
    expect(needsInfo(page({ Status: "待人工補充", "人工補充（工具／Skill）": "一個 CLI 工具" }))).toBeNull();
    expect(needsInfo(page({ Status: "待人工補充", "人工補充（工具／Skill）": "  " }))).toMatch(/待人工補充/);
    // 待補資料但使用者已補充：整理時直接讀人工補充。
    expect(needsInfo(page({ 分類: UNKNOWN_CATEGORY, 閱讀範圍: "網址", "人工補充（工具／Skill）": "這是 MCP 工具" }))).toBeNull();
  });
  it("Gleaner 沒讀過的舊頁（分類模型空白）先補讀", () => {
    expect(needsInfo(page({ 分類模型: "" }))).toMatch(/\/backfill/u);
    expect(needsInfo(page({ 分類模型: null, Status: "待人工補充", "人工補充（工具／Skill）": "x" }))).toMatch(/\/backfill/u);
    expect(needsInfo(page({ 分類模型: "workers-ai:@cf/x" }))).toBeNull();
  });
});

describe("去掉網址裡的權杖", () => {
  it("刪掉看起來是憑證的查詢參數，其他參數與沒有參數的網址不變", () => {
    expect(safeUrl("https://meetnuva.com/x?mcp_token=abc&ref=1")).toBe("https://meetnuva.com/x?ref=1");
    expect(safeUrl("https://a.com/p?access_token=1&api_key=2&sig=3")).toBe("https://a.com/p");
    expect(safeUrl("https://a.com/p?author=me&s=35")).toBe("https://a.com/p?author=me&s=35");
    expect(safeUrl("https://a.com/%E4%B8%AD?x=1")).toBe("https://a.com/%E4%B8%AD?x=1");
    expect(safeUrl("not a url")).toBe("not a url");
  });
  it("卡片的來源網址、備註、摘要與重點都清掉", () => {
    const cleaned = cleanCard(card({ summary: "見 https://a.com/?token=t1", points: ["登入 https://a.com/?session=s"],
      sources: [{ url: "https://a.com/x?mcp_token=t2", key: "k", author: "", reposter: "", note: "https://b.com/?secret=s3 好用",
        shares: [{ sharedAt: "2026-11-01", note: "https://c.com/?password=p" }] }] }));
    expect(JSON.stringify(cleaned)).not.toMatch(/t1|t2|s3|session=|password=/u);
    expect(cleaned.sources[0].url).toBe("https://a.com/x");
    expect(cleaned.sources[0].note).toBe("https://b.com/ 好用");
  });
  it("來源網址照判斷同一個來源的規則去掉追蹤參數（#225），影片 v 等內容參數保留；資源網址不動", () => {
    const src = (url: string) => ({ url, key: "k", author: "", reposter: "" });
    const cleaned = cleanCard(card({ sources: [
      src("https://x.com/bunjavascript/status/2133421196863750396?a=OMXolymrLIleUrWN1Hw&s=20"),
      src("https://www.threads.com/@a.b/post/DgtYvcmkvMH?xmt=AQG0&slof=1"),
      src("https://www.instagram.com/reel/Dg82g1np2Z7/?avpt=MjR6bnBidzd1eWc0"),
      src("https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=abc"),
      src("https://www.hkepc.com/26000?fbclid=PAdGRz&utm_source=fb"),
      { ...src("https://a.com/p"), resources: [{ url: "https://r.com/?utm_source=x", name: "r", note: "" }] },
      src(""),
    ] }));
    expect(cleaned.sources.map((s) => s.url)).toEqual([
      "https://x.com/bunjavascript/status/2133421196863750396",
      "https://www.threads.com/@a.b/post/DgtYvcmkvMH",
      "https://www.instagram.com/reel/Dg82g1np2Z7/",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.hkepc.com/26000",
      "https://a.com/p",
      "",
    ]);
    expect(cleaned.sources[5]!.resources![0]!.url).toBe("https://r.com/?utm_source=x");
  });
});

describe("renderProposal", () => {
  it("列出編號、動作、卡片、刪除清單與需要補充的頁面", () => {
    const text = renderProposal({
      date: "2026-12-01", inbox: "測試收件匣",
      items: [
        { action: "new", title: "A", category: "學習資源", pages: [{ name: "頁 1" }], images: 1, linkStatus: "正常" },
        { action: "merge", title: "B", category: "前端與設計", pages: [{ name: "頁 2" }], changes: ["重點", "來源"], linkStatus: "失效" },
      ],
      needsInfo: [{ name: "頁 3", reason: "IG 讀不到內容" }],
    });
    expect(text).toContain("整理提案 2026-12-01（測試收件匣，2 筆）");
    expect(text).toContain("1. 新卡片：A");
    expect(text).toContain("2. 併入卡片：B（更新 重點、來源）");
    expect(text).toContain("連結失效");
    expect(text).toContain("同意後會刪除的收件匣頁面：頁 1、頁 2");
    expect(text).toContain("需要妳補充（不整理、不刪除）");
    expect(text).toContain("- 頁 3：IG 讀不到內容");
    expect(text).not.toContain("還有");
  });
  it("標題本身有「」時不會和提案的引號疊在一起（2026-11-30 驗收）", () => {
    const text = renderProposal({ date: "2026-12-01", inbox: "測試收件匣", needsInfo: [],
      items: [{ action: "new", title: "第一則貼文「just setting up」", category: "生活與其他", pages: [{ name: "頁 1" }] }] });
    expect(text).toContain("1. 新卡片：第一則貼文「just setting up」");
    expect(text).not.toContain("「第一則");
  });
  it("這次沒排進來的頁面數寫在提案裡", () => {
    const text = renderProposal({ date: "2026-12-01", inbox: "正式收件匣", needsInfo: [], remaining: 15,
      items: [{ action: "new", title: "A", category: "學習資源", pages: [{ name: "頁 1" }] }] });
    expect(text).toContain("還有 15 頁可以整理，這次沒排進來（每次最多 50 筆），下次再處理");
  });
});

describe("同一個來源分享多次", () => {
  const shared = (shares: CardShare[]) => card({ sources: [{ url: "https://example.com/post", key: "k1", author: "某作者", reposter: "", shares }] });
  it("每次分享各寫一行，日期不會疊在一起（2026-11-30 驗收）", () => {
    const c = shared([{ sharedAt: "2026-11-29", note: "" }, { sharedAt: "2026-11-30", note: "Rickroll 迷因" }]);
    expect(validateCard(c)).toEqual([]);
    expect(notionContent(c)).toContain("  - 分享日期：2026-11-29\n  - 補充：Rickroll 迷因（2026-11-30 分享）");
    expect(notionContent(c)).not.toMatch(/分享）（/u);
    expect(notionContent(c)).toContain("  - 補充：Rickroll 迷因（2026-11-30 分享）");
  });
  it("shares 的日期格式錯誤時擋下", () => {
    expect(validateCard(shared([{ sharedAt: "11/30", note: "" }]))).toContain("sources");
  });
});
