// 階段 (e) 第 4 步第 1 段：InboxDO 的整理狀態欄位、organized 表與開關。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { autoAuditDays, autoOrganizeEnabled } from "../src/config.ts";

describe("InboxDO 整理狀態", () => {
  it("sources 多了整理狀態欄位（既有來源是 NULL：不自動整理舊頁）；organized 表可以寫入", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const result = await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO sources (key, canonical) VALUES ('k1', 'https://example.com/1')");
      const row = sql.exec("SELECT organize_state, organize_attempts, organize_next_at, organize_reason FROM sources WHERE key = 'k1'").one();
      sql.exec(`INSERT INTO organized (source_key, card_page_id, inbox_page_id, action, card, added_blocks, at)
        VALUES ('k1', 'card-1', 'page-1', 'new', '{}', '[]', 1)`);
      const organized = sql.exec("SELECT source_key, card_page_id, undone_at FROM organized").toArray();
      return { row, organized };
    });
    expect(result.row).toEqual({ organize_state: null, organize_attempts: 0, organize_next_at: 0, organize_reason: null });
    expect(result.organized).toEqual([{ source_key: "k1", card_page_id: "card-1", undone_at: null }]);
  });
});

describe("GLEANER_AUTO_ORGANIZE", () => {
  it("只有值是 1 才開啟；預設（0、空白、沒設定）關閉", () => {
    expect(autoOrganizeEnabled({ GLEANER_AUTO_ORGANIZE: "1" })).toBe(true);
    for (const value of ["0", "", "true", undefined]) expect(autoOrganizeEnabled({ GLEANER_AUTO_ORGANIZE: value })).toBe(false);
    expect(autoOrganizeEnabled(null)).toBe(false);
  });
});

describe("GLEANER_AUTO_AUDIT（ADR 0007 補充）", () => {
  it("預設關閉；開啟時預設每 7 天，間隔最短 1 天、最長 90 天", () => {
    for (const value of ["0", "", "true", undefined]) expect(autoAuditDays({ GLEANER_AUTO_AUDIT: value })).toBeNull();
    expect(autoAuditDays(null)).toBeNull();
    expect(autoAuditDays({ GLEANER_AUTO_AUDIT: "1" })).toBe(7);
    expect(autoAuditDays({ GLEANER_AUTO_AUDIT: "1", GLEANER_AUTO_AUDIT_DAYS: "1" })).toBe(1);
    expect(autoAuditDays({ GLEANER_AUTO_AUDIT: "1", GLEANER_AUTO_AUDIT_DAYS: "0" })).toBe(1);
    expect(autoAuditDays({ GLEANER_AUTO_AUDIT: "1", GLEANER_AUTO_AUDIT_DAYS: "365" })).toBe(90);
    expect(autoAuditDays({ GLEANER_AUTO_AUDIT: "1", GLEANER_AUTO_AUDIT_DAYS: "abc" })).toBe(7);
  });
});

describe("第 2 段：/usage 與驗收模式", () => {
  it("自動整理開著時，/usage 分開列出分類與整理的花費", async () => {
    const { usageClaudeText } = await import("../src/core/usage.ts");
    const at = { now: 1800000000, timeZone: "Asia/Taipei" };
    const text = usageClaudeText({ rows: [], vault: null, at,
      classify: { spendUsd: 3.5, budgetUsd: 100, hasFree: true, organizeUsd: 2.25 } });
    expect(text).toContain("Claude 費用（分類＋自動整理，Gleaner 自訂上限）：約 US$3.50／US$100（3%），其中分類 US$1.25、整理 US$2.25");
    const off = usageClaudeText({ rows: [], vault: null, at, classify: { spendUsd: 3.5, budgetUsd: 100, hasFree: true } });
    expect(off).toContain("Claude 分類費用（Gleaner 自訂上限）");
  });

  it("驗收模式只寫測試卡片資料庫；沒設定時不自動整理（卡片資料庫清空）", async () => {
    const { runtimeEnv } = await import("../src/config.ts");
    const base = { GLEANER_ACCEPTANCE: "1", GLEANER_DEV_ROUTES: "1", GLEANER_ACCEPTANCE_DATA_SOURCE_ID: "11111111-1111-4111-8111-111111111111",
      GLEANER_CARDS_DATA_SOURCE_ID: "44444444-4444-4444-8444-444444444444" };
    expect(runtimeEnv({ ...base }).GLEANER_CARDS_DATA_SOURCE_ID).toBe("");
    expect(runtimeEnv({ ...base, GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID: "22222222-2222-4222-8222-222222222222" })
      .GLEANER_CARDS_DATA_SOURCE_ID).toBe("22222222-2222-4222-8222-222222222222");
  });
});

describe("第 5 步：按鈕", () => {
  it("只接受擁有者在私人聊天按的按鈕", async () => {
    const { ownerCallback } = await import("../src/core/message.ts");
    const q = (over: Record<string, unknown> = {}) => ({ update_id: 1, callback_query: { id: "cb", data: "undo:3",
      from: { id: 42 }, message: { message_id: 9, chat: { id: 42 } }, ...over } });
    expect(ownerCallback(q(), 42)).toEqual({ id: "cb", data: "undo:3" });
    expect(ownerCallback(q({ from: { id: 7 } }), 42)).toBeNull();
    expect(ownerCallback(q({ message: { message_id: 9, chat: { id: -100 } } }), 42)).toBeNull();
    expect(ownerCallback(q({ data: "x".repeat(65) }), 42)).toBeNull();
    expect(ownerCallback({ update_id: 1 }, 42)).toBeNull();
  });
});

