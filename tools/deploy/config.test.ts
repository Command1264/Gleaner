// tools/deploy/config.ts 的測試：部署設定檔的合併、檢查，與產生給 wrangler 的設定。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deployPlan, parseJsonc, resolveConfig } from "./config.ts";

const ID = "33333333-3333-4333-8333-333333333333";
const CARDS = "44444444-4444-4444-8444-444444444444";

const WRANGLER = `{
  // 註解
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "gleaner",
  "secrets": { "required": ["TELEGRAM_BOT_TOKEN", /* 匯出用 */ "GLEANER_VAULT_KEY"] },
  "r2_buckets": [{ "binding": "VAULT_BUCKET", "bucket_name": "gleaner-vault" }],
  "vars": { "GLEANER_TIMEZONE": "Asia/Taipei", "URL": "https://a.example//b" }
}`;

test("讀得懂 wrangler.jsonc：去掉註解，字串裡的 // 不受影響", () => {
  const parsed = parseJsonc(WRANGLER) as { vars: Record<string, string>; secrets: { required: string[] } };
  assert.equal(parsed.vars.URL, "https://a.example//b");
  assert.deepEqual(parsed.secrets.required, ["TELEGRAM_BOT_TOKEN", "GLEANER_VAULT_KEY"]);
});

test("只有必填的收件匣：其他用預設值，Obsidian 同步關閉", () => {
  const config = resolveConfig({ notionDataSource: ID }, {});
  assert.equal(config.classify, false);
  assert.equal(config.autoOrganize, false);
  assert.equal(config.obsidianSync, false);
  assert.equal(config.lanes, 3);
  assert.equal(config.budgetResetDay, 1);
  assert.equal(config.monthlyBudgetUsd, 100);
  assert.equal(config.timezone, "Asia/Taipei");
  assert.equal(config.r2Bucket, "gleaner-vault");
});

test("命令列參數蓋過設定檔；給 vaultBase 等於開啟同步（舊的部署指令照常能用）", () => {
  const config = resolveConfig({ notionDataSource: ID, classify: false, budgetResetDay: 5 },
    { classify: "true", budgetResetDay: "20", cardsDataSource: CARDS, vaultBase: "Gleaner" });
  assert.equal(config.classify, true);
  assert.equal(config.budgetResetDay, 20);
  assert.equal(config.obsidianSync, true);
});

test("設定錯誤時說明哪一項、該怎麼改", () => {
  assert.throws(() => resolveConfig({}, {}), /notionDataSource/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, autoOrganize: true }, {}), /autoOrganize.*classify.*cardsDataSource/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, obsidianSync: true }, {}), /obsidianSync.*cardsDataSource.*vaultBase/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, lanes: 4 }, {}), /lanes/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, budgetResetDay: 29 }, {}), /budgetResetDay/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, timezone: "Mars/Base" }, {}), /timezone/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, workerUrl: "http://x.example" }, {}), /workerUrl/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, r2Bucket: "Bad_Name" }, {}), /r2Bucket/u);
  assert.throws(() => resolveConfig({ notionDataSource: ID, unknownKey: 1 }, {}), /unknownKey/u);
});

test("關閉 Obsidian 同步：wrangler 設定拿掉 R2 與匯出金鑰，匯出變數留空", () => {
  const plan = deployPlan(resolveConfig({ notionDataSource: ID, classify: true }, {}), WRANGLER);
  const wrangler = plan.wrangler as { r2_buckets?: unknown; secrets: { required: string[] } };
  assert.equal(wrangler.r2_buckets, undefined);
  assert.deepEqual(wrangler.secrets.required, ["TELEGRAM_BOT_TOKEN"]);
  assert.equal(plan.vars.GLEANER_VAULT_BASE, "");
  assert.equal(plan.vars.GLEANER_CLASSIFY, "1");
  assert.ok(plan.lines.some((line) => line.includes("Obsidian 同步：關閉")));
});

test("開啟 Obsidian 同步：用設定的 bucket，帶上卡片資料庫與 vault 資料夾", () => {
  const config = resolveConfig({ notionDataSource: ID, classify: true, autoOrganize: true, cardsDataSource: CARDS,
    obsidianSync: true, vaultBase: "Gleaner", r2Bucket: "my-vault", budgetResetDay: 20, timezone: "Asia/Tokyo" }, {});
  const plan = deployPlan(config, WRANGLER);
  const wrangler = plan.wrangler as { r2_buckets: { bucket_name: string }[]; secrets: { required: string[] } };
  assert.equal(wrangler.r2_buckets[0].bucket_name, "my-vault");
  assert.ok(wrangler.secrets.required.includes("GLEANER_VAULT_KEY"));
  assert.deepEqual(plan.vars, {
    GLEANER_TIMEZONE: "Asia/Tokyo", URL: "https://a.example//b", GLEANER_CLASSIFY: "1", GLEANER_AUTO_ORGANIZE: "1",
    GLEANER_LANES: "3", GLEANER_BUDGET_RESET_DAY: "20", GLEANER_MONTHLY_BUDGET_USD: "100",
    GLEANER_CARDS_DATA_SOURCE_ID: CARDS, GLEANER_VAULT_BASE: "Gleaner",
  });
  assert.equal((plan.wrangler as { vars: unknown }).vars, plan.vars);
});

test("只開自動整理、不同步：仍帶卡片資料庫（整理寫進這個資料庫）", () => {
  const config = resolveConfig({ notionDataSource: ID, classify: true, autoOrganize: true, cardsDataSource: CARDS }, {});
  const plan = deployPlan(config, WRANGLER);
  assert.equal(plan.vars.GLEANER_CARDS_DATA_SOURCE_ID, CARDS);
  assert.equal(plan.vars.GLEANER_VAULT_BASE, "");
});

test("範本 gleaner.config.example.json 換掉預留位置後就能用", () => {
  const example = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../gleaner.config.example.json"), "utf8")) as Record<string, unknown>;
  assert.throws(() => resolveConfig(example, {}), /notionDataSource/u);
  const config = resolveConfig({ ...example, notionDataSource: ID, workerUrl: "https://gleaner.example.workers.dev" }, {});
  assert.equal(config.obsidianSync, false);
  assert.equal(config.secretsFile, "../secrets/gleaner.env");
});
