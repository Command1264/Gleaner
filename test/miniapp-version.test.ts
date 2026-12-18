// 管理畫面的舊畫面判斷（#234）。
import { describe, expect, it } from "vitest";
import { isStalePage, pageVersion } from "../src/miniapp/ui/version.ts";

describe("管理畫面的版本比對（#234）", () => {
  it("畫面和 Worker 的版本不同才算舊畫面；任一邊沒有版本時不判斷", () => {
    expect(isStalePage("v-old", "v-new")).toBe(true);
    expect(isStalePage("v-new", "v-new")).toBe(false);
    expect(isStalePage("", "v-new")).toBe(false);
    expect(isStalePage("v-old", undefined)).toBe(false);
    expect(isStalePage("v-old", "")).toBe(false);
  });

  it("從畫面的 meta gleaner-version 讀版本；沒有時是空字串", () => {
    const doc = (content: string | null) => ({
      querySelector: () => (content === null ? null : { content }),
    });
    expect(pageVersion(doc("be690eb8-0171"))).toBe("be690eb8-0171");
    expect(pageVersion(doc(null))).toBe("");
  });
});
