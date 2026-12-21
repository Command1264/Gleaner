// 管理畫面「Worker 網址」的換行位置：只在「.」後面換行，不從單字中間斷開。
import { describe, expect, it } from "vitest";
import { hostSegments } from "../src/miniapp/ui/wrap.ts";

describe("網址的換行位置", () => {
  it("網域名稱在每個「.」後面切開，接回去和原本相同", () => {
    const parts = hostSegments("gleaner.command1264.workers.dev");
    expect(parts).toEqual(["gleaner.", "command1264.", "workers.", "dev"]);
    expect(parts.join("")).toBe("gleaner.command1264.workers.dev");
  });

  it("不是網域名稱的值不切：版本、時區、數字、一般文字", () => {
    for (const value of ["1.5.0", "Asia/Taipei", "a31d66c5（12/18 18:25 建立）", "已設定", "--", "20.55"]) {
      expect(hostSegments(value)).toEqual([value]);
    }
  });
});
