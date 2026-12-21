// tools/deploy/config.ts 的測試：部署設定檔的合併、檢查，與產生給 wrangler 的設定。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deployPlan, devWrangler, parseJsonc, resolveConfig } from "./config.ts";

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
    GLEANER_AUTO_AUDIT: "0", GLEANER_AUTO_AUDIT_DAYS: "7", GLEANER_LANES: "3", GLEANER_BUDGET_RESET_DAY: "20", GLEANER_MONTHLY_BUDGET_USD: "100",
    GLEANER_VAULT_BASE: "Gleaner", GLEANER_AUTO_WEBHOOK: "0", GLEANER_UPDATE_CHECK: "1",
  });
  assert.equal((plan.wrangler as { vars: unknown }).vars, plan.vars);
});

test("自動稽核：預設關閉；開啟要 Obsidian 同步，間隔 1～90 天", () => {
  assert.equal(resolveConfig({ notionDataSource: ID }, {}).autoAudit, false);
  assert.throws(() => resolveConfig({ notionDataSource: ID, autoAudit: true }, {}), /autoAudit.*obsidianSync/u);
  const sync = { notionDataSource: ID, cardsDataSource: CARDS, obsidianSync: true, vaultBase: "Gleaner" };
  for (const days of [0, 91, 1.5]) {
    assert.throws(() => resolveConfig({ ...sync, autoAudit: true, autoAuditDays: days }, {}), /autoAuditDays/u);
  }
  const plan = deployPlan(resolveConfig({ ...sync, autoAudit: true, autoAuditDays: 1 }, {}), WRANGLER);
  assert.equal(plan.vars.GLEANER_AUTO_AUDIT, "1");
  assert.equal(plan.vars.GLEANER_AUTO_AUDIT_DAYS, "1");
  assert.ok(plan.lines.some((line) => line.includes("自動稽核：開啟（每 1 天")));
});

test("只開自動整理、不同步：仍帶卡片資料庫（整理寫進這個資料庫）", () => {
  const config = resolveConfig({ notionDataSource: ID, classify: true, autoOrganize: true, cardsDataSource: CARDS }, {});
  const plan = deployPlan(config, WRANGLER);
  // 卡片資料庫是 secret（#223），由 scripts/deploy.ts 上傳，不放在 vars。
  assert.ok(!("NOTION_CARDS_DATA_SOURCE_ID" in plan.vars));
  assert.ok(plan.lines.some((line) => line.includes(CARDS)));
  assert.equal(plan.vars.GLEANER_VAULT_BASE, "");
});

// 部署按鈕（#54）直接讀 repo 的 wrangler.jsonc：預設不綁 R2、不要求匯出金鑰，設定值不留空白（按鈕頁面不能留空）。
const REPO_WRANGLER = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../wrangler.jsonc"), "utf8");

test("repo 的 wrangler.jsonc 給部署按鈕用：不綁 R2、不要求 GLEANER_VAULT_KEY、沒有空白的設定值", () => {
  const wrangler = parseJsonc(REPO_WRANGLER) as { r2_buckets?: unknown; secrets: { required: string[] }; vars: Record<string, string> };
  assert.equal(wrangler.r2_buckets, undefined);
  assert.ok(!wrangler.secrets.required.includes("GLEANER_VAULT_KEY"));
  for (const [name, value] of Object.entries(wrangler.vars)) assert.notEqual(value, "", `${name} 是空白`);
});

test("開啟 Obsidian 同步時，部署腳本把 R2 綁定與匯出金鑰加回 repo 的 wrangler.jsonc", () => {
  const config = resolveConfig({ notionDataSource: ID, cardsDataSource: CARDS, obsidianSync: true, vaultBase: "Gleaner",
    r2Bucket: "my-vault" }, {});
  const plan = deployPlan(config, REPO_WRANGLER);
  const wrangler = plan.wrangler as { r2_buckets: { binding: string; bucket_name: string }[]; secrets: { required: string[] } };
  assert.deepEqual(wrangler.r2_buckets, [{ binding: "VAULT_BUCKET", bucket_name: "my-vault" }]);
  assert.equal(wrangler.secrets.required.filter((name) => name === "GLEANER_VAULT_KEY").length, 1);
  assert.equal(plan.vars.GLEANER_VAULT_BASE, "Gleaner");
});

test("關閉同步時，repo 的 wrangler.jsonc 照樣不綁 R2，匯出變數由部署腳本補成空白", () => {
  const plan = deployPlan(resolveConfig({ notionDataSource: ID }, {}), REPO_WRANGLER);
  const wrangler = plan.wrangler as { r2_buckets?: unknown; secrets: { required: string[] } };
  assert.equal(wrangler.r2_buckets, undefined);
  assert.ok(!wrangler.secrets.required.includes("GLEANER_VAULT_KEY"));
  assert.equal(plan.vars.GLEANER_VAULT_BASE, "");
});

test("部署按鈕會問的每一項（.env.example 與 wrangler.jsonc 的 vars）都在 package.json 寫了顯示得出來的說明（#194）", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const names = readFileSync(join(root, ".env.example"), "utf8").split(/\r?\n/u)
    .filter((line) => /^[A-Z][A-Z0-9_]*=/u.test(line)).map((line) => line.split("=")[0]);
  const vars = (parseJsonc(REPO_WRANGLER) as { vars: Record<string, string> }).vars;
  const bindings = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as
    { cloudflare?: { bindings?: Record<string, { description?: string }> } }).cloudflare?.bindings ?? {};
  for (const name of [...names, ...Object.keys(vars)]) assert.ok(bindings[name]?.description, `${name} 沒有說明`);
  const docs = { zh: readFileSync(join(root, "docs/runbooks/install.zh-TW.md"), "utf8"),
    en: readFileSync(join(root, "docs/runbooks/install.md"), "utf8") };
  for (const [name, { description = "" }] of Object.entries(bindings)) {
    // 按鈕頁顯示的字數（連結只算連結文字）超過約 200 字時，整段說明不顯示（2026-12-15 實測，#194）；留一點餘裕。
    const shown = description.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1");
    assert.ok(shown.length <= 190, `${name} 的說明顯示 ${shown.length} 字，超過 190 字會整段不顯示`);
    assert.match(shown, /\p{Script=Han}/u, `${name} 沒有中文說明`);
    // 細節放在安裝文件「按鈕頁的欄位」：中英文各一個連結，標題就是欄位名稱。
    const anchor = name.toLowerCase();
    assert.ok(description.includes(`docs/runbooks/install.zh-TW.md#${anchor})`), `${name} 沒有連到中文安裝文件`);
    assert.ok(description.includes(`docs/runbooks/install.md#${anchor})`), `${name} 沒有連到英文安裝文件`);
    for (const [lang, text] of Object.entries(docs)) {
      assert.match(text, new RegExp(`^#### ${name}$`, "mu"), `${lang} 安裝文件沒有「#### ${name}」段落`);
    }
  }
});

test("本機 wrangler dev：憑證檔有填的選用 secret 加進 secrets.required，Worker 才拿得到（#54）", () => {
  const config = devWrangler(REPO_WRANGLER, ["ANTHROPIC_API_KEY", "EXA_API_KEY"]) as { secrets: { required: string[] } };
  assert.ok(config.secrets.required.includes("ANTHROPIC_API_KEY"));
  assert.ok(config.secrets.required.includes("EXA_API_KEY"));
  assert.ok(!config.secrets.required.includes("YOUTUBE_API_KEY"));
  assert.ok(config.secrets.required.includes("TELEGRAM_BOT_TOKEN"));
  const twice = devWrangler(REPO_WRANGLER, ["TELEGRAM_BOT_TOKEN"]) as { secrets: { required: string[] } };
  assert.equal(twice.secrets.required.filter((n) => n === "TELEGRAM_BOT_TOKEN").length, 1);
});

test("repo 的 wrangler.jsonc 不要求 Anthropic 與 YouTube key（新手模式，#54）", () => {
  const wrangler = parseJsonc(REPO_WRANGLER) as { secrets: { required: string[] } };
  assert.ok(!wrangler.secrets.required.includes("ANTHROPIC_API_KEY"));
  assert.ok(!wrangler.secrets.required.includes("YOUTUBE_API_KEY"));
});

test("範本 gleaner.config.example.json 換掉預留位置後就能用", () => {
  const example = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../gleaner.config.example.json"), "utf8")) as Record<string, unknown>;
  assert.throws(() => resolveConfig(example, {}), /notionDataSource/u);
  const config = resolveConfig({ ...example, notionDataSource: ID, workerUrl: "https://gleaner.example.workers.dev" }, {});
  assert.equal(config.obsidianSync, false);
  assert.equal(config.secretsFile, "../secrets/gleaner.env");
});

test("自動設定 webhook（#54）：repo 的 wrangler.jsonc 預設開啟；npm run deploy 與本機開發一律關閉", () => {
  const repo = parseJsonc(REPO_WRANGLER) as { vars: Record<string, string>; secrets: { required: string[] } };
  assert.equal(repo.vars.GLEANER_AUTO_WEBHOOK, "1");
  const config = resolveConfig({ notionDataSource: ID }, {});
  assert.equal(deployPlan(config, REPO_WRANGLER).vars.GLEANER_AUTO_WEBHOOK, "0");
  const dev = devWrangler(REPO_WRANGLER, []) as { vars: Record<string, string> };
  assert.equal(dev.vars.GLEANER_AUTO_WEBHOOK, "0");
});

test("TELEGRAM_WEBHOOK_SECRET 改成選用（沒填時由 Bot token 推導，#54）", () => {
  const repo = parseJsonc(REPO_WRANGLER) as { secrets: { required: string[] } };
  assert.ok(!repo.secrets.required.includes("TELEGRAM_WEBHOOK_SECRET"));
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  assert.ok(!/^TELEGRAM_WEBHOOK_SECRET=/mu.test(readFileSync(join(root, ".env.example"), "utf8")));
});

test("新版本提醒（#54）：repo 的 wrangler.jsonc 預設開啟；設定檔 updateCheck: false 時部署成關閉", () => {
  const repo = parseJsonc(REPO_WRANGLER) as { vars: Record<string, string> };
  assert.equal(repo.vars.GLEANER_UPDATE_CHECK, "1");
  assert.equal(deployPlan(resolveConfig({ notionDataSource: ID }, {}), REPO_WRANGLER).vars.GLEANER_UPDATE_CHECK, "1");
  const off = resolveConfig({ notionDataSource: ID, updateCheck: false }, {});
  assert.equal(deployPlan(off, REPO_WRANGLER).vars.GLEANER_UPDATE_CHECK, "0");
  assert.equal(resolveConfig({ notionDataSource: ID }, { updateCheck: "0" }).updateCheck, false);
});

test("OpenAI 相容服務（#21）：位址與價格寫進 vars；沒設定時不出現；不合格的值說明怎麼改", () => {
  const base = { notionDataSource: ID };
  assert.equal("OPENAI_BASE_URL" in deployPlan(resolveConfig(base, {}), REPO_WRANGLER).vars, false);
  const plan = deployPlan(resolveConfig({ ...base, openaiBaseUrl: "https://llm.example/v1/", openaiPrices: { "model-a": [0.5, 1.5], free: [0, 0] } }, {}),
    REPO_WRANGLER);
  assert.equal(plan.vars.OPENAI_BASE_URL, "https://llm.example/v1");
  assert.equal(plan.vars.OPENAI_PRICES, '{"model-a":[0.5,1.5],"free":[0,0]}');
  assert.ok(plan.lines.some((l) => l.includes("OpenAI 相容服務：https://llm.example/v1") && l.includes("model-a、free")));
  assert.throws(() => resolveConfig({ ...base, openaiBaseUrl: "http://localhost:11434/v1" }, {}), /openaiBaseUrl 要是 https 網址/u);
  assert.throws(() => resolveConfig({ ...base, openaiPrices: { a: [1] } }, {}), /openaiPrices 每個模型/u);
  assert.throws(() => resolveConfig({ ...base, openaiPrices: "x" }, {}), /openaiPrices 要是 JSON 物件/u);
  assert.deepEqual(resolveConfig(base, { openaiPrices: '{"a":[1,2]}' }).openaiPrices, { a: [1, 2] });
});
