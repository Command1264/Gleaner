// 管理畫面長條圖：手指位置換算成第幾根長條（#122）。
import { describe, expect, it } from "vitest";
import { barIndexAt } from "../src/miniapp/ui/chart.ts";

// 圖在畫面上從 20px 開始、寬 640px（SVG 寬 320 的兩倍），左側縱軸 34。
const at = (svgX: number, count: number) => barIndexAt(20 + svgX * 2, 20, 640, 320, 34, count);
const center = (i: number, count: number) => 34 + ((320 - 34) / count) * (i + 0.5);

describe("barIndexAt", () => {
  it("30 天與 12 個月：每一根的中央都對到自己", () => {
    for (const count of [30, 12]) {
      for (let i = 0; i < count; i++) expect(at(center(i, count), count)).toBe(i);
    }
  });

  it("拖到縱軸或圖的外面時，停在頭尾那一根", () => {
    expect(at(10, 30)).toBe(0);
    expect(at(-50, 30)).toBe(0);
    expect(at(320, 30)).toBe(29);
    expect(at(400, 30)).toBe(29);
  });

  it("沒有長條或圖還沒有寬度時是 null", () => {
    expect(at(100, 0)).toBeNull();
    expect(barIndexAt(100, 0, 0, 320, 34, 30)).toBeNull();
  });
});
