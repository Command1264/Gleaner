// src/core/notion-schema.ts 的測試（設定精靈 #51 與 Worker 共用的欄位定義）。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { CARD_FIELDS, CLASSIFY_FIELDS, INBOX_FIELDS, fieldProblems } from "../../src/core/notion-schema.ts";

test("欄位比對：缺少的欄位與型別不同的欄位分開列出", () => {
  const props = { Name: { type: "title" }, Key: { type: "rich_text" }, OriginalURL: { type: "rich_text" }, URL: { type: "rich_text" },
    ReceivedAt: { type: "date" } };
  assert.deepEqual(fieldProblems(props, INBOX_FIELDS), [
    { name: "URL", expected: "url", actual: "rich_text" },
    { name: "Status", expected: "select", actual: null },
  ]);
});

test("欄位都對時沒有問題；多出來的欄位不影響", () => {
  const props = Object.fromEntries(Object.entries({ ...CARD_FIELDS, 其他: "checkbox" }).map(([k, type]) => [k, { type }]));
  assert.deepEqual(fieldProblems(props, CARD_FIELDS), []);
  assert.equal(Object.keys(CLASSIFY_FIELDS).length, 9);
});
