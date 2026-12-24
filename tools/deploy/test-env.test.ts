// tools/deploy/test-env.ts 的測試。執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homeText, singleDataSource, testSecrets, testWorkerUrl, testWrangler, type Production } from "./test-env.ts";

const ACCOUNT = "a".repeat(32);
const INBOX = "11111111-2222-3333-4444-555555555555";
const CARDS = "66666666-7777-8888-9999-000000000000";
const values = { TELEGRAM_BOT_TOKEN: "111:test_token", TELEGRAM_ALLOWED_USER_ID: "42", NOTION_TOKEN: "ntn_test",
  NOTION_INBOX_DATA_SOURCE_ID: INBOX, NOTION_CARDS_DATA_SOURCE_ID: CARDS };
const production: Production = { botToken: "999:live", dataSources: ["f".repeat(32)], accountId: "b".repeat(32) };

test("測試憑證齊全時，付費與選用的 key 一律停用", () => {
  const upload = testSecrets({ ...values, ANTHROPIC_API_KEY: "real" }, ACCOUNT, production);
  assert.equal(upload.TELEGRAM_BOT_TOKEN, values.TELEGRAM_BOT_TOKEN);
  assert.equal(upload.ANTHROPIC_API_KEY, "-");
  assert.equal(upload.GEMINI_API_KEY, "-");
});

test("碰到正式環境的 Bot、資料庫或帳戶就停止，訊息不含值", () => {
  const cases: [Record<string, string>, string, Production, RegExp][] = [
    [values, ACCOUNT, { ...production, botToken: "111:rotated" }, /正式 Bot/u],
    [values, ACCOUNT, { ...production, dataSources: [INBOX.replaceAll("-", "").toUpperCase()] }, /INBOX.*正式資料庫/u],
    [values, ACCOUNT, { ...production, dataSources: [CARDS] }, /CARDS.*正式資料庫/u],
    [values, production.accountId, production, /正式帳戶/u],
  ];
  for (const [v, account, live, expected] of cases) {
    assert.throws(() => testSecrets(v, account, live), (e: Error) => {
      assert.match(e.message, expected);
      for (const secret of Object.values(v)) assert.ok(!e.message.includes(secret));
      return true;
    });
  }
});

test("無法和正式環境比對、缺值或格式不對時停止", () => {
  for (const live of [{ ...production, botToken: "" }, { ...production, dataSources: [] }, { ...production, accountId: "" }]) {
    assert.throws(() => testSecrets(values, ACCOUNT, live), /無法確認/u);
  }
  assert.throws(() => testSecrets({ ...values, NOTION_TOKEN: "" }, ACCOUNT, production), /缺少：NOTION_TOKEN/u);
  assert.throws(() => testSecrets(values, "", production), /--account/u);
  assert.throws(() => testSecrets({ ...values, NOTION_CARDS_DATA_SOURCE_ID: "https://notion.so/x" }, ACCOUNT, production), /不是 data source ID/u);
});

test("wrangler 設定是 Obsidian 版，名稱與帳戶固定成測試用", () => {
  const w = testWrangler(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../wrangler.jsonc"), "utf8"), ACCOUNT) as {
    name: string; account_id: string; vars: Record<string, string>; r2_buckets: { binding: string }[]; triggers: { crons: string[] } };
  assert.equal(w.name, "gleaner-test");
  assert.equal(w.account_id, ACCOUNT);
  assert.equal(w.vars.GLEANER_AUTO_WEBHOOK, "1");
  assert.equal(w.vars.GLEANER_VAULT_BASE, "Gleaner-test");
  assert.equal(w.r2_buckets[0].binding, "VAULT_BUCKET");
  assert.ok(w.triggers.crons.length > 0);
});

test("找出測試 Worker 的網址，不認得別的 Worker；首頁轉成純文字", () => {
  assert.equal(testWorkerUrl("Deployed\n  https://gleaner-test.sub-1.workers.dev\n"), "https://gleaner-test.sub-1.workers.dev");
  assert.equal(testWorkerUrl("https://gleaner.sub.workers.dev"), "");
  assert.equal(homeText("<head><title>x</title></head><body><h2>A</h2><ul><li>b：<strong>c</strong></li></ul></body>"), "A\nb：c");
});

test("資料庫剛好有一個 data source 時才採用", () => {
  assert.equal(singleDataSource({ data_sources: [{ id: INBOX }] }), INBOX);
  assert.equal(singleDataSource({ data_sources: [{ id: INBOX }, { id: CARDS }] }), null);
  assert.equal(singleDataSource({ data_sources: [] }), null);
  assert.equal(singleDataSource(null), null);
});
