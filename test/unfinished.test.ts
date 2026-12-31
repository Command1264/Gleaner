import { describe, expect, it } from "vitest";
import { looksUnfinished } from "../src/core/unfinished.ts";

const post = (description: string, over: Record<string, unknown> = {}) => looksUnfinished({ kind: "threads", description, ...over });

describe("看起來沒講完的貼文（#336）", () => {
  it.each([
    "這篇整理功能、設定與費用邊界👇",
    "想知道怎麼做？這篇整理入門方式 👇🏻 #AI #工具",
    "read how to get 3x more below ↓",
    "歡迎大家用用看,下載連結在留言~",
    "提示詞放在留言第一則，先收藏，下次直接用 🔖",
    "Full guide is great. Link in the comments",
    "1/5 先從安裝講起",
    "先從安裝講起（2/n）",
    "先從安裝講起 3/12",
    "我把整個流程拆開講 🧵",
    "這裡先介紹原理，未完待續",
    "14 點 Claude Code 心得 1. 先規劃 2. 寫測試 3. 小步提交 4. 常清上下文",
  ])("算：%s", (text) => expect(post(text)).toBe(true));

  it.each([
    "一般貼文，講完了。",
    "你最想叫它先幫你查什麼？ 👇 #AI代理",
    "留言「Agent」，我私訊傳給你 👇 #AI工作流",
    "安裝連結整理好了，留言「技能包」我私訊給你 👇",
    "留言「細節」，連結傳給你。",
    "重點在這 👇 一次看完三個步驟，講完了",
    "聖誕快樂 12/25",
    "12/25 聖誕活動開跑",
    "活動時間 1/5",
    "1/5 14:00 開始報名",
    "資料來源（2026/10/1 到 10/31）",
    "5 點心得 1. 先規劃 2. 寫測試 3. 小步提交 4. 常清上下文 5. 留紀錄",
    "用了 12 個月的心得 1. 快 2. 穩 3. 便宜",
  ])("不算：%s", (text) => expect(post(text)).toBe(false));

  it.each(["x_post", "threads", "instagram", "facebook", "bluesky"])("%s：沒講完的算，已經講完的不算", (kind) => {
    expect(post("這篇整理入門方式👇", { kind })).toBe(true);
    expect(post("下載連結在留言", { kind })).toBe(true);
    expect(post("一般貼文，講完了。", { kind })).toBe(false);
    expect(post("留言「技能包」我私訊給你 👇", { kind })).toBe(false);
  });

  it("Facebook 的文字可能只在標題（說明和標題相同時也只留標題）：看標題；有說明時看說明", () => {
    expect(post("", { kind: "facebook", title: "這篇整理入門方式👇" })).toBe(true);
    expect(post("", { kind: "facebook", title: "一般貼文，講完了。" })).toBe(false);
    expect(post("講完了。", { kind: "facebook", title: "這篇整理入門方式👇" })).toBe(false);
  });

  it("YouTube 影片不走這套提醒：說明與作者留言直接讀", () => {
    expect(post("教學連結在留言", { kind: "youtube" })).toBe(false);
    expect(post("講完了。", { kind: "youtube" })).toBe(false);
  });

  it("只看貼文；已標不完整、X 已接到後續、附影片的 👇 都不算", () => {
    const text = "這篇整理入門方式👇";
    expect(post(text, { kind: "html" })).toBe(false);
    expect(post(text, { kind: "url_text" })).toBe(false);
    expect(post(text, { incomplete: "X 長文只讀到開頭" })).toBe(false);
    expect(post(text, { kind: "x_post", thread: { before: [], after: ["後續"], omitted: 0 } })).toBe(false);
    expect(post(text, { kind: "x_post", thread: { before: ["前一則"], after: [], omitted: 0 } })).toBe(true);
    expect(post(text, { video: { url: "v" } })).toBe(false);
    expect(looksUnfinished(null)).toBe(false);
  });

  it("很長的文字也很快判斷完", () => {
    for (const text of ["1. ".repeat(4000), "👇".repeat(6000) + "a", "#a ".repeat(4000) + "。", "連結".repeat(6000), " ".repeat(12000) + "x"]) post(text);
  }, 5000);
});
