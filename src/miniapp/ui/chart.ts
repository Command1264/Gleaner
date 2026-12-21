// 長條圖的觸控換算：手指在圖上的位置對應到第幾根長條（#122）。

/**
 * clientX 是手指的水平位置，left、width 是圖在畫面上的位置與寬度；viewWidth、gutter 是 SVG 座標裡的總寬與左側縱軸的寬度。
 * 手指拖到縱軸上或圖的外面時，停在最靠近的那一根。沒有長條或圖還沒有寬度時回傳 null。
 */
export function barIndexAt(clientX: number, left: number, width: number, viewWidth: number, gutter: number, count: number): number | null {
  if (count < 1 || width <= 0) return null;
  const x = ((clientX - left) / width) * viewWidth;
  const i = Math.floor(((x - gutter) / (viewWidth - gutter)) * count);
  return Math.min(count - 1, Math.max(0, i));
}
