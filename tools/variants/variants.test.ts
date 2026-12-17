// tools/variants/variants.ts 的測試：部署按鈕的各版本（#194）由 main 的檔案產生。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../deploy/config.ts";
import { VARIANTS, readVariant, variantFiles, variantWrangler } from "./variants.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const repo = {
  wrangler: readFileSync(join(root, "wrangler.jsonc"), "utf8"),
  envExample: readFileSync(join(root, ".env.example"), "utf8"),
  packageJson: readFileSync(join(root, "package.json"), "utf8"),
};

type Wrangler = { vars: Record<string, string>; secrets: { required: string[] }; r2_buckets?: { binding: string; bucket_name?: string }[] };
type Package = { gleaner?: { variant?: string }; cloudflare: { bindings: Record<string, { description?: string }> } };
const envNames = (text: string): string[] =>
  text.split(/\r?\n/u).filter((line) => /^[A-Z][A-Z0-9_]*=/u.test(line)).map((line) => line.split("=")[0]);
const OPTIONAL_KEYS = ["ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY", "GEMINI_API_KEY"];

test("基本版：收件＋自動分類；不問卡片、自動整理與稽核", () => {
  const files = variantFiles(repo, "basic");
  const wrangler = parseJsonc(files.wrangler) as Wrangler;
  assert.equal(wrangler.vars.GLEANER_CLASSIFY, "1");
  for (const name of ["GLEANER_AUTO_ORGANIZE", "GLEANER_AUTO_AUDIT", "GLEANER_AUTO_AUDIT_DAYS", "NOTION_CARDS_DATA_SOURCE_ID"]) {
    assert.ok(!(name in wrangler.vars), `基本版不應該有 ${name}`);
  }
  assert.deepEqual(wrangler.secrets.required, (parseJsonc(repo.wrangler) as Wrangler).secrets.required);
  assert.deepEqual(envNames(files.envExample), envNames(repo.envExample));
  assert.equal((JSON.parse(files.packageJson) as Package).gleaner?.variant, "basic");
});

test("完整版：卡片資料庫是 secret、接在收件匣後面並且要填；自動整理預設開；選用的 key 填 - 就不用", () => {
  const files = variantFiles(repo, "full");
  const wrangler = parseJsonc(files.wrangler) as Wrangler;
  // 按鈕頁依 secrets.required 的順序列出：收件匣與卡片相鄰（#223）。
  const required = wrangler.secrets.required;
  assert.equal(required[required.indexOf("NOTION_INBOX_DATA_SOURCE_ID") + 1], "NOTION_CARDS_DATA_SOURCE_ID");
  assert.ok(envNames(files.envExample).includes("NOTION_CARDS_DATA_SOURCE_ID"));
  assert.ok(!("NOTION_CARDS_DATA_SOURCE_ID" in wrangler.vars));
  assert.equal(wrangler.vars.GLEANER_CLASSIFY, "1");
  assert.equal(wrangler.vars.GLEANER_AUTO_ORGANIZE, "1");
  // 自動稽核要 Obsidian 同步，完整版沒有。
  assert.ok(!("GLEANER_AUTO_AUDIT" in wrangler.vars));
  assert.equal(wrangler.r2_buckets, undefined);
  for (const name of OPTIONAL_KEYS) {
    assert.ok(wrangler.secrets.required.includes(name), `${name} 要列在 secrets.required，Worker 才拿得到`);
    assert.ok(envNames(files.envExample).includes(name), `${name} 要列在 .env.example，按鈕頁才會問`);
  }
  // .env.example 只列名稱，不帶值（AGENTS.md）。
  assert.ok(files.envExample.split(/\r?\n/u).filter((line) => /^[A-Z]/u.test(line)).every((line) => line.endsWith("=")));
  assert.equal((JSON.parse(files.packageJson) as Package).gleaner?.variant, "full");
});

test("Obsidian 版：完整版加上 R2 綁定與 vault 資料夾；自動稽核可以選但預設關；不問加密密碼（管理畫面輸入）", () => {
  const files = variantFiles(repo, "obsidian");
  const wrangler = parseJsonc(files.wrangler) as Wrangler;
  const full = parseJsonc(variantFiles(repo, "full").wrangler) as Wrangler;
  assert.deepEqual(wrangler.r2_buckets, [{ binding: "VAULT_BUCKET", bucket_name: "gleaner-vault" }]);
  assert.equal(wrangler.vars.GLEANER_VAULT_BASE, "Gleaner");
  assert.equal(wrangler.vars.GLEANER_AUTO_ORGANIZE, "1");
  assert.equal(wrangler.vars.GLEANER_AUTO_AUDIT, "0");
  assert.equal(wrangler.vars.GLEANER_AUTO_AUDIT_DAYS, "7");
  assert.deepEqual(wrangler.secrets.required, full.secrets.required);
  assert.ok(!wrangler.secrets.required.includes("GLEANER_VAULT_KEY"), "按鈕頁不問密碼，部署後在管理畫面輸入（#194 Q2）");
  assert.deepEqual(envNames(files.envExample), envNames(variantFiles(repo, "full").envExample));
  assert.equal((JSON.parse(files.packageJson) as Package).gleaner?.variant, "obsidian");
});

test("換版本時 R2 綁定跟著加上或拿掉（variantWrangler）", () => {
  const obsidian = variantFiles(repo, "obsidian").wrangler;
  const toFull = parseJsonc(variantWrangler(obsidian, "full")) as Wrangler;
  assert.equal(toFull.r2_buckets, undefined);
  assert.ok(!("GLEANER_VAULT_BASE" in toFull.vars));
  const back = parseJsonc(variantWrangler(variantFiles(repo, "full").wrangler, "obsidian")) as Wrangler;
  assert.deepEqual(back.r2_buckets, [{ binding: "VAULT_BUCKET", bucket_name: "gleaner-vault" }]);
  assert.equal(back.vars.GLEANER_AUTO_AUDIT, "0");
});

test("每個版本按鈕頁會問的欄位都有說明（說明與安裝文件的段落由 config.test.ts 檢查）", () => {
  for (const variant of VARIANTS) {
    const files = variantFiles(repo, variant);
    const bindings = (JSON.parse(files.packageJson) as Package).cloudflare.bindings;
    const vars = Object.keys((parseJsonc(files.wrangler) as Wrangler).vars);
    for (const name of [...envNames(files.envExample), ...vars]) {
      assert.ok(bindings[name]?.description, `${variant} 的 ${name} 沒有說明`);
    }
  }
});

test("版本預設開啟的功能，說明不能叫使用者保持 0（2026-12-15 完整版按鈕實測）", () => {
  for (const variant of VARIANTS) {
    const files = variantFiles(repo, variant);
    const bindings = (JSON.parse(files.packageJson) as Package).cloudflare.bindings;
    const vars = (parseJsonc(files.wrangler) as Wrangler).vars;
    for (const [name, value] of Object.entries(vars).filter(([, v]) => v === "1")) {
      assert.doesNotMatch(bindings[name]?.description ?? "", /保持 `?0`?/u, `${variant} 的 ${name} 預設是 1，說明卻叫人保持 0`);
    }
  }
});

test("只改需要的地方：註解、換行與其他欄位照原樣", () => {
  for (const variant of VARIANTS) {
    const files = variantFiles(repo, variant);
    assert.match(files.wrangler, /Workers Free 只能使用 SQLite 型的 Durable Object/u);
    assert.equal(files.packageJson.includes("\r\n"), repo.packageJson.includes("\r\n"));
    const { gleaner: _gleaner, ...rest } = JSON.parse(files.packageJson) as Record<string, unknown>;
    assert.deepEqual(rest, JSON.parse(repo.packageJson));
  }
});

test("同一份檔案產生兩次結果相同；已經是某個版本的檔案再產生一次也不變", () => {
  for (const variant of VARIANTS) {
    const once = variantFiles(repo, variant);
    assert.deepEqual(variantFiles(repo, variant), once);
    assert.deepEqual(variantFiles(once, variant), once);
  }
});

test("readVariant：沒有記號的舊複本當成基本版；看不懂的版本名稱就停下來", () => {
  assert.equal(readVariant(repo.packageJson), "basic");
  assert.equal(readVariant(variantFiles(repo, "full").packageJson), "full");
  assert.throws(() => readVariant(JSON.stringify({ gleaner: { variant: "obsidian-x" } })), /obsidian-x/u);
});
