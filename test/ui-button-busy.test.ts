/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// 介面規則（使用者 2026-12-04、12-09、12-12 多次要求）：
// 按下會送出請求的按鈕，要在原地顯示處理中（busy 樣式與 aria-busy），處理中停用、連按也不會重複執行。
// 這支測試擋住「新增按鈕時忘了加」：會啟動非同步工作的按鈕都要有 aria-busy、disabled 與 busy 樣式。
// Telegram 按鈕的「⏳ …中」與不跳提示由 test/mcp.test.ts、test/organize-flow.test.ts 的行為測試負責。
// 測試在 workerd 執行，不能用 node:fs；用 Vite 的 import.meta.glob 在轉譯時帶進原始碼。
const SOURCES = import.meta.glob("../src/miniapp/ui/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

// onClick 直接傳函式名稱時，靜態看不出會不會送出請求；列在這裡代表已確認是立即完成的動作。
const INSTANT_HANDLERS = [
  // 「改名」等按鈕只打開編輯欄位，不送請求。
  "views.tsx: open",
];

interface Button { file: string; line: number; attrs: string; inDialogForm: boolean }

// 屬性值可能含一層巢狀的 {}（例如樣板字串裡的 ${…}）。
const BUTTON = /<button\b((?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*)>/g;
const ON_CLICK = /\bonClick=\{((?:[^{}]|\{[^{}]*\})*)\}/;

function buttons(file: string, source: string): Button[] {
  return [...source.matchAll(BUTTON)].map((match) => {
    const before = source.slice(0, match.index);
    const formStart = before.lastIndexOf("<form");
    const inDialogForm = formStart > before.lastIndexOf("</form>") && /^<form\b[^>]*method="dialog"/.test(source.slice(formStart));
    return { file, line: before.split("\n").length, attrs: match[1], inDialogForm };
  });
}

/** 按鈕會不會啟動非同步工作：true／false；只傳函式名稱時回傳 null（看不出來）。 */
function startsAsyncWork(button: Button): boolean | null {
  const handler = ON_CLICK.exec(button.attrs)?.[1].trim();
  if (handler === undefined) return /\btype="submit"/.test(button.attrs) && !button.inDialogForm;
  if (/\bvoid\b|\bawait\b|\basync\b/.test(handler)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(handler)) return null;
  return false;
}

/** 會送請求的按鈕缺了哪些處理中狀態。 */
function missingBusyState(button: Button): string[] {
  const missing: string[] = [];
  if (!/\baria-busy=/.test(button.attrs)) missing.push("aria-busy");
  if (!/\bdisabled=/.test(button.attrs)) missing.push("disabled");
  // busyClass 會加上 busy class（style.css 的轉圈圈）；taxonomy.tsx 的 style() 是包一層 busyClass。
  if (!/\bclass=\{[^}]*(?:busy|style\()/.test(button.attrs)) missing.push("busy 樣式");
  return missing;
}

function problems(list: Button[]): string[] {
  const found: string[] = [];
  for (const button of list) {
    const verdict = startsAsyncWork(button);
    if (verdict === null) {
      const name = ON_CLICK.exec(button.attrs)![1].trim();
      if (!/\baria-busy=/.test(button.attrs) && !INSTANT_HANDLERS.includes(`${button.file}: ${name}`)) {
        found.push(`${button.file}:${button.line} onClick={${name}} 看不出是否送出請求：加上處理中狀態，或列進 INSTANT_HANDLERS 並寫明理由`);
      }
      continue;
    }
    const missing = verdict ? missingBusyState(button) : [];
    if (missing.length) found.push(`${button.file}:${button.line} 會送出請求，但缺少 ${missing.join("、")}`);
  }
  return found;
}

const all = Object.entries(SOURCES).flatMap(([path, source]) => buttons(path.split("/").pop()!, source));

describe("按鈕處理中狀態", () => {
  it("讀得到管理畫面的按鈕", () => {
    expect(all.length).toBeGreaterThan(20);
  });

  it("會送出請求的按鈕都有處理中狀態", () => {
    expect(problems(all)).toEqual([]);
  });

  it("檢查規則本身：抓得到漏掉的按鈕，放過立即完成的動作", () => {
    const check = (markup: string) => problems(buttons("x.tsx", markup)).map((p) => p.replace(/^x\.tsx:\d+ /, ""));
    expect(check(`<button type="button" onClick={() => void save()}>儲存</button>`)).toEqual(["會送出請求，但缺少 aria-busy、disabled、busy 樣式"]);
    expect(check(`<button type="button" class={busyClass(busy)} aria-busy={busy} onClick={() => void save()}>儲存</button>`))
      .toEqual(["會送出請求，但缺少 disabled"]);
    expect(check(`<form onSubmit={submit}><button type="submit">送出</button></form>`)).toEqual(["會送出請求，但缺少 aria-busy、disabled、busy 樣式"]);
    expect(check(`<button type="button" class={busyClass(busy)} aria-busy={busy} disabled={busy} onClick={() => void save()}>儲存</button>`)).toEqual([]);
    expect(check(`<button type="button" onClick={() => setOpen(!open)}>展開</button>`)).toEqual([]);
    expect(check(`<form method="dialog"><button type="submit" disabled={pending}>好</button></form>`)).toEqual([]);
    expect(check(`<button type="button" onClick={onApply}>套用</button>`)).toEqual([
      "onClick={onApply} 看不出是否送出請求：加上處理中狀態，或列進 INSTANT_HANDLERS 並寫明理由"]);
  });
});
