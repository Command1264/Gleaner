// 卡片的建立、更新與分享時間包含時、分、秒，用部署設定的時區（GLEANER_TIMEZONE）（2026-12-04 使用者要求）。
import { describe, expect, it } from "vitest";
import { localIso, localTimeText } from "../src/core/time.ts";
import { CARD_DIR, cardPath, linkLine, notionProperties, shareLine, validateCard } from "../src/core/cards.ts";
import type { Card } from "../src/core/cards.ts";
import { cardFromProperties } from "../src/core/vault-card.ts";

// 2026-12-04 07:30:12 UTC
const T = Date.UTC(2026, 11, 4, 7, 30, 12) / 1000;

describe("本地時間的 ISO 字串", () => {
  it("用設定的時區與當下的時差，精確到秒", () => {
    expect(localIso(T, "Asia/Taipei")).toBe("2026-12-04T15:30:12+08:00");
    expect(localIso(T, "Asia/Kolkata")).toBe("2026-12-04T13:00:12+05:30");
    expect(localIso(T, "America/New_York")).toBe("2026-12-04T02:30:12-05:00");
    // 夏令時間：7 月的紐約是 UTC-4。
    expect(localIso(Date.UTC(2026, 6, 1, 12, 0, 0) / 1000, "America/New_York")).toBe("2026-07-01T08:00:00-04:00");
    expect(localIso(T, "UTC")).toBe("2026-12-04T07:30:12+00:00");
  });

  it("顯示用的文字：日期時間轉成設定時區的「YYYY-MM-DD HH:mm:ss」，只有日期的照舊", () => {
    expect(localTimeText("2026-12-04T15:30:12+08:00", "Asia/Taipei")).toBe("2026-12-04 15:30:12");
    // Notion 讀回來可能換成 UTC：照設定的時區轉回本地時間。
    expect(localTimeText("2026-12-04T07:30:12.000Z", "Asia/Taipei")).toBe("2026-12-04 15:30:12");
    expect(localTimeText("2026-12-04", "Asia/Taipei")).toBe("2026-12-04");
    expect(localTimeText("", "Asia/Taipei")).toBe("");
  });
});

const card = (over: Partial<Card> = {}): Card => ({
  title: "測試卡片", category: "生活與其他", adoption: "不適用", summary: "摘要。", points: ["一", "二", "三"], tags: ["小工具"],
  sources: [{ url: "https://example.com", key: "k1", author: "", reposter: "", note: "", sharedAt: "2026-12-04T15:30:12+08:00" }],
  created: "2026-12-04T15:31:00+08:00", updated: "2026-12-04T15:31:00+08:00", linkStatus: "正常", ...over,
});

describe("卡片的日期欄位", () => {
  it("接受日期時間（含時差），也接受只有日期的舊值", () => {
    expect(validateCard(card())).toEqual([]);
    expect(validateCard(card({ created: "2026-12-04", updated: "2026-12-04" }))).toEqual([]);
    expect(validateCard(card({ created: "2026-12-04 15:31" }))).toContain("dates");
  });

  it("Notion 欄位：有時間時標成日期時間", () => {
    const props = notionProperties(card());
    expect(props["date:建立日期:start"]).toBe("2026-12-04T15:31:00+08:00");
    expect(props["date:建立日期:is_datetime"]).toBe(1);
    expect(notionProperties(card({ created: "2026-12-04", updated: "2026-12-04" }))["date:更新日期:is_datetime"]).toBe(0);
  });

  it("分享紀錄寫「分享時間」到秒；只有日期的舊紀錄照舊寫「分享日期」", () => {
    expect(shareLine({ sharedAt: "2026-12-04T15:30:12+08:00" })).toBe("分享時間：2026-12-04 15:30:12");
    expect(shareLine({ sharedAt: "2026-12-04T15:30:12+08:00", note: "好用" })).toBe("補充：好用（2026-12-04 15:30:12 分享）");
    expect(shareLine({ sharedAt: "2026-12-04" })).toBe("分享日期：2026-12-04");
  });

  it("同名卡片的檔名只加日期（時間的冒號不能當檔名）", () => {
    expect(cardPath("測試", [`${CARD_DIR}/測試.md`], "2026-12-04T15:31:00+08:00")).toBe(`${CARD_DIR}/測試 2026-12-04.md`);
  });

  it("連結狀態的說明只寫日期", () => {
    expect(linkLine(card({ linkStatus: "失效" }))).toBe("連結失效（2026-12-04）");
  });

  it("匯出到 Obsidian：frontmatter 用設定時區的「YYYY-MM-DDTHH:mm:ss」，只有日期的照舊", () => {
    const props = { 分類: { select: { name: "生活與其他" } }, 建議: { select: { name: "不適用" } },
      建立日期: { date: { start: "2026-12-04T07:30:12.000Z" } }, 更新日期: { date: { start: "2026-12-05" } } };
    const exported = cardFromProperties("p1", props, "Asia/Taipei")!;
    expect(exported.created).toBe("2026-12-04T15:30:12");
    expect(exported.updated).toBe("2026-12-05");
  });
});

describe("匯出到 Obsidian 的建立時間", () => {
  // Notion 日期欄位會把秒數捨去（2026-12-04 實測：寫入 17:24:5x+08:00，讀回 09:24:00.000Z），
  // 頁面自己的建立時間有秒數，同一天時改用它。
  const props = (created: string) => ({ 分類: { select: { name: "生活與其他" } }, 建議: { select: { name: "不適用" } },
    建立日期: { date: { start: created } }, 更新日期: { date: { start: "2026-12-04T09:24:00.000Z" } } });

  it("頁面建立時間和建立日期同一天：用頁面建立時間（有秒數）", () => {
    const card = cardFromProperties("p1", props("2026-12-04T09:24:00.000Z"), "Asia/Taipei", "2026-12-04T09:24:57.226Z")!;
    expect(card.created).toBe("2026-12-04T17:24:57");
    expect(card.updated).toBe("2026-12-04T17:24:00");
  });

  it("只有日期的舊卡片也用頁面建立時間", () => {
    expect(cardFromProperties("p1", props("2026-11-30"), "Asia/Taipei", "2026-11-30T07:53:04.000Z")!.created).toBe("2026-11-30T15:53:04");
  });

  it("不是同一天（手動改過建立日期）或沒有頁面建立時間：用欄位的值", () => {
    expect(cardFromProperties("p1", props("2026-11-01"), "Asia/Taipei", "2026-11-30T07:53:04.000Z")!.created).toBe("2026-11-01");
    expect(cardFromProperties("p1", props("2026-11-30"), "Asia/Taipei")!.created).toBe("2026-11-30");
  });
});
