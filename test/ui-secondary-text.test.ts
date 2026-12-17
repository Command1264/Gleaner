/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// 介面規則（使用者 2026-11-22 在 InstanceHarbor、2026-12-09 在 Gleaner 都要求過）：
// 不放說明用的副標題與小字，只留使用者做決定或操作時需要的文字。
// 這支測試把規則變成檢查：一直顯示的說明文字要列進下方清單，並寫明為什麼必須留著；
// 依條件才出現的提示（錯誤、空狀態）和資料（時間、數量）不算。
// 測試在 workerd 執行，不能用 node:fs；用 Vite 的 import.meta.glob 在轉譯時帶進原始碼。
const SOURCES = import.meta.glob("../src/miniapp/ui/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const ALLOWED_ALWAYS_VISIBLE = [
  // 卡片張數不是即時資料；沒有這行會以為統計算錯。
  "taxonomy.tsx: ＊卡片張數用匯出到 Obsidian 的資料算，最多晚 15 分鐘",
  // 以下三則是 2026-12-08（dcfb0c0）把卡片標題縮短時，刻意移到卡片底部的＊註解，說明按下去之後的結果。
  "views.tsx: ＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試",
  "views.tsx: ＊被拒絕幾次都不會列入讀不到的網站",
  "views.tsx: ＊套用前會確認卡片沒被改過；聊天室裡那則稽核訊息也會跟著更新",
];

const SECONDARY_CLASS = /\bclass(?:Name)?="[^"]*\b(?:note|muted|hint|help|subtitle|sub)\b[^"]*"/;
// 元素前面接的是 ?、:、&&、||、=>、( 時，代表依條件或資料才出現。
const CONDITIONAL_BEFORE = /(?:\?|:|&&|\|\||=>|\()\s*$/;

/** 拿掉 {運算式}（含巢狀）與標籤，只留寫死的文字。 */
function literalText(markup: string): string {
  let text = markup;
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(/\{[^{}]*\}/g, "");
  }
  return text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

/** 找出一直顯示、而且含有文字（不是只有 {運算式}）的次要說明元素。 */
function alwaysVisibleSecondaryText(name: string, source: string): string[] {
  const found: string[] = [];
  const element = /<(p|span|small|div)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  for (const match of source.matchAll(element)) {
    if (!SECONDARY_CLASS.test(match[2])) continue;
    if (CONDITIONAL_BEFORE.test(source.slice(Math.max(0, match.index - 40), match.index))) continue;
    const literal = literalText(match[3]);
    if (/[\p{Script=Han}A-Za-z]/u.test(literal)) found.push(`${name}: ${literal}`);
  }
  return found;
}

/** 標題後面緊接著的副標題段落。 */
function headingSubtitles(name: string, source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/<\/h[1-3]>\s*<p\b[^>]*>([\s\S]*?)<\/p>/g)) {
    const literal = literalText(match[1]);
    if (/[\p{Script=Han}A-Za-z]/u.test(literal)) found.push(`${name}: ${literal}`);
  }
  return found;
}

const files = Object.entries(SOURCES).map(([path, source]) => ({ name: path.split("/").pop()!, source }));

describe("介面次要文字", () => {
  it("讀得到管理畫面的原始碼", () => {
    expect(files.map((f) => f.name)).toEqual(expect.arrayContaining(["main.tsx", "views.tsx", "taxonomy.tsx", "components.tsx"]));
  });

  it("標題下方沒有副標題", () => {
    expect(files.flatMap((f) => headingSubtitles(f.name, f.source))).toEqual([]);
  });

  it("一直顯示的說明文字都是刻意決定的", () => {
    const found = files.flatMap((f) => alwaysVisibleSecondaryText(f.name, f.source));
    expect(found.sort()).toEqual([...ALLOWED_ALWAYS_VISIBLE].sort());
  });

  it("檢查規則本身：抓得到新的副標題，放過條件提示與資料", () => {
    expect(headingSubtitles("x.tsx", `<h1>設定</h1>\n  <p class="muted">在這裡調整 Gleaner 的行為</p>`)).toEqual(["x.tsx: 在這裡調整 Gleaner 的行為"]);
    expect(headingSubtitles("x.tsx", `<h1>Gleaner</h1><p class="muted">{data ? \`更新於 \${data.at}\` : "--"}</p>`)).toEqual([]);
    expect(alwaysVisibleSecondaryText("x.tsx", `<div>\n  <p class="note">按下按鈕後會開始整理</p>`)).toEqual(["x.tsx: 按下按鈕後會開始整理"]);
    expect(alwaysVisibleSecondaryText("x.tsx", `{s.reason ? <p class="note">理由：{s.reason}</p> : null}`)).toEqual([]);
    expect(alwaysVisibleSecondaryText("x.tsx", `) : <p class="muted">目前沒有建議。</p>}`)).toEqual([]);
    expect(alwaysVisibleSecondaryText("x.tsx", `<span class="muted">{detail}</span>`)).toEqual([]);
  });
});
