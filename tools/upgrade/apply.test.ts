// tools/upgrade/apply.ts 的測試：部署按鈕使用者的 repo 更新到新版本（#54）。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../deploy/config.ts";
import { mergeWrangler, syncFiles } from "./apply.ts";

const NEXT = `{
  // 新版的註解
  "name": "gleaner",
  "durable_objects": { "bindings": [{ "name": "INBOX", "class_name": "InboxDO" }] },
  "vars": {
    "GLEANER_CLASSIFY": "0",
    // GLEANER_CLASSIFY_MODELS 的說明
    "GLEANER_CLASSIFY_MODELS": "anthropic:claude-sonnet-5-5",
    "GLEANER_NEW": "1"
  }
}`;

type Wrangler = { name: string; vars: Record<string, unknown>; durable_objects: unknown };

test("保留使用者的 Worker 名稱與設定值，新版新增的設定用預設值，註解照新版", () => {
  const current = `{ "name": "my-gleaner", "vars": { "GLEANER_CLASSIFY": "1", "GLEANER_CLASSIFY_MODELS": "workers-ai:@cf/x" } }`;
  const merged = mergeWrangler(current, NEXT);
  const parsed = parseJsonc(merged) as Wrangler;
  assert.equal(parsed.name, "my-gleaner");
  assert.deepEqual(parsed.vars, { GLEANER_CLASSIFY: "1", GLEANER_CLASSIFY_MODELS: "workers-ai:@cf/x", GLEANER_NEW: "1" });
  assert.deepEqual(parsed.durable_objects, { bindings: [{ name: "INBOX", class_name: "InboxDO" }] });
  assert.match(merged, /新版的註解/u);
});

test("新版沒有的設定值也保留（分不出是新版拿掉的還是使用者自己加的）", () => {
  const current = `{ "name": "gleaner", "vars": { "GLEANER_OLD": "x", "MY_VAR": "a \\"quoted\\" value" } }`;
  // Worker 不讀的設定沒有影響，留著比刪掉使用者自己的設定安全。
  const parsed = parseJsonc(mergeWrangler(current, NEXT)) as Wrangler;
  assert.deepEqual(parsed.vars, {
    GLEANER_OLD: "x", MY_VAR: 'a "quoted" value',
    GLEANER_CLASSIFY: "0", GLEANER_CLASSIFY_MODELS: "anthropic:claude-sonnet-5-5", GLEANER_NEW: "1",
  });
});

test("名稱與設定值都和新版相同時，結果就是新版原文", () => {
  const current = `{ "name": "gleaner", "vars": { "GLEANER_CLASSIFY": "0" } }`;
  assert.equal(mergeWrangler(current, NEXT), NEXT);
});

test("設定值不是字串時停下來，不猜", () => {
  const current = `{ "name": "gleaner", "vars": { "GLEANER_CLASSIFY": 1 } }`;
  assert.throws(() => mergeWrangler(current, NEXT), /GLEANER_CLASSIFY/u);
});

test("用新版的真正 wrangler.jsonc 合併：每個設定值與名稱都換得到", () => {
  const real = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../wrangler.jsonc"), "utf8");
  const vars = (parseJsonc(real) as Wrangler).vars;
  const custom = Object.fromEntries(Object.keys(vars).map((key) => [key, `custom-${key}`]));
  const merged = parseJsonc(mergeWrangler(JSON.stringify({ name: "someone-else", vars: custom }), real)) as Wrangler;
  assert.equal(merged.name, "someone-else");
  assert.deepEqual(merged.vars, custom);
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "gleaner-upgrade-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("檔案換成新版：舊檔刪掉、新檔複製過來，.github 與 wrangler.jsonc 另外處理", () => {
  const from = tree({
    "src/a.ts": "new a", "src/new.ts": "new file", "wrangler.jsonc": NEXT,
    ".github/workflows/ci.yml": "upstream ci",
  });
  const to = tree({
    "src/a.ts": "old a", "src/removed.ts": "old file", "wrangler.jsonc": `{ "name": "mine", "vars": {} }`,
    ".github/workflows/update.yml": "user workflow", "untracked.txt": "not in git",
  });
  try {
    const result = syncFiles({ from, to, tracked: ["src/a.ts", "src/removed.ts", "wrangler.jsonc", ".github/workflows/update.yml"] });
    assert.equal(readFileSync(join(to, "src/a.ts"), "utf8"), "new a");
    assert.equal(readFileSync(join(to, "src/new.ts"), "utf8"), "new file");
    assert.equal(existsSync(join(to, "src/removed.ts")), false);
    assert.deepEqual(result.removed, ["src/removed.ts"]);
    // GITHUB_TOKEN 不能推送 workflow 檔：使用者 repo 的 .github 不動，也不加入新版的。
    assert.equal(readFileSync(join(to, ".github/workflows/update.yml"), "utf8"), "user workflow");
    assert.equal(existsSync(join(to, ".github/workflows/ci.yml")), false);
    assert.equal((parseJsonc(readFileSync(join(to, "wrangler.jsonc"), "utf8")) as Wrangler).name, "mine");
    assert.equal(readFileSync(join(to, "untracked.txt"), "utf8"), "not in git");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("新版沒有 wrangler.jsonc 時停下來，什麼都不改", () => {
  const from = tree({ "src/a.ts": "new a" });
  const to = tree({ "src/a.ts": "old a", "wrangler.jsonc": "{}" });
  try {
    assert.throws(() => syncFiles({ from, to, tracked: ["src/a.ts", "wrangler.jsonc"] }), /wrangler\.jsonc/u);
    assert.equal(readFileSync(join(to, "src/a.ts"), "utf8"), "old a");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

// 部署按鈕的各版本（#194）：升級時保留複本的版本，也可以換版本。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const upstream = (): Record<string, string> => ({
  "wrangler.jsonc": readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"),
  ".env.example": readFileSync(join(ROOT, ".env.example"), "utf8"),
  "package.json": readFileSync(join(ROOT, "package.json"), "utf8"),
});
type Vars = { vars: Record<string, string>; secrets: { required: string[] } };
const readVars = (dir: string): Vars => parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as Vars;
const variantOf = (dir: string): unknown => (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { gleaner?: { variant?: unknown } }).gleaner?.variant;
const TRACKED = ["wrangler.jsonc", ".env.example", "package.json"];

test("完整版的複本升級後還是完整版：開關保留，卡片資料庫是接在收件匣後面的 secret", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "full" }); // 先做出一份完整版的複本
    const wrangler = readFileSync(join(to, "wrangler.jsonc"), "utf8").replace(/("GLEANER_AUTO_ORGANIZE"\s*:\s*)"1"/u, `$1"0"`);
    writeFileSync(join(to, "wrangler.jsonc"), wrangler);
    syncFiles({ from, to, tracked: TRACKED, variant: "full" });
    const vars = readVars(to).vars;
    assert.equal(vars.GLEANER_AUTO_ORGANIZE, "0");
    const required = readVars(to).secrets.required;
    assert.equal(required[required.indexOf("NOTION_INBOX_DATA_SOURCE_ID") + 1], "NOTION_CARDS_DATA_SOURCE_ID");
    assert.equal(variantOf(to), "full");
    assert.match(readFileSync(join(to, ".env.example"), "utf8"), /^ANTHROPIC_API_KEY=$/mu);
    assert.ok(readVars(to).secrets.required.includes("ANTHROPIC_API_KEY"));
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("基本版換成完整版：功能開關換成完整版的，多出要填的卡片資料庫", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "basic" });
    assert.equal(variantOf(to), "basic");
    syncFiles({ from, to, tracked: TRACKED, variant: "full", switchFrom: "basic" });
    const vars = readVars(to).vars;
    assert.equal(variantOf(to), "full");
    assert.ok(readVars(to).secrets.required.includes("NOTION_CARDS_DATA_SOURCE_ID"));
    assert.equal(vars.GLEANER_AUTO_ORGANIZE, "1");
    assert.equal(vars.GLEANER_CLASSIFY, "1");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("完整版換成基本版：拿掉卡片資料庫與自動整理的設定", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "full" });
    syncFiles({ from, to, tracked: TRACKED, variant: "basic", switchFrom: "full" });
    const vars = readVars(to).vars;
    assert.equal(variantOf(to), "basic");
    assert.ok(!readVars(to).secrets.required.includes("NOTION_CARDS_DATA_SOURCE_ID"));
    assert.ok(!("GLEANER_AUTO_ORGANIZE" in vars));
    assert.doesNotMatch(readFileSync(join(to, ".env.example"), "utf8"), /^ANTHROPIC_API_KEY=/mu);
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("Obsidian 版升級：保留使用者的 R2 bucket 名稱（按鈕頁可以改名，改綁到空的 bucket 會像資料不見）", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "obsidian" });
    const renamed = readFileSync(join(to, "wrangler.jsonc"), "utf8").replace(/("bucket_name"\s*:\s*)"gleaner-vault"/u, `$1"my-vault"`);
    writeFileSync(join(to, "wrangler.jsonc"), renamed);
    syncFiles({ from, to, tracked: TRACKED, variant: "obsidian" });
    const wrangler = readVars(to) as Vars & { r2_buckets?: unknown };
    assert.deepEqual(wrangler.r2_buckets, [{ binding: "VAULT_BUCKET", bucket_name: "my-vault" }]);
    assert.equal(variantOf(to), "obsidian");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("Obsidian 版換成完整版再換回來：R2 綁定拿掉又加回，使用者的設定值保留", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "obsidian" });
    const edited = readFileSync(join(to, "wrangler.jsonc"), "utf8")
      .replace(/("bucket_name"\s*:\s*)"gleaner-vault"/u, `$1"my-vault"`)
      .replace(/("GLEANER_VAULT_BASE"\s*:\s*)"Gleaner"/u, `$1"MyVault"`)
      .replace(/("GLEANER_AUTO_AUDIT"\s*:\s*)"0"/u, `$1"1"`);
    writeFileSync(join(to, "wrangler.jsonc"), edited);

    syncFiles({ from, to, tracked: TRACKED, variant: "full", switchFrom: "obsidian" });
    const full = readVars(to) as Vars & { r2_buckets?: unknown };
    assert.equal(variantOf(to), "full");
    assert.equal(full.r2_buckets, undefined);
    assert.ok(!("GLEANER_VAULT_BASE" in full.vars));
    assert.ok(!("GLEANER_AUTO_AUDIT" in full.vars));

    syncFiles({ from, to, tracked: TRACKED, variant: "obsidian", switchFrom: "full" });
    const back = readVars(to) as Vars & { r2_buckets?: unknown };
    assert.equal(variantOf(to), "obsidian");
    // 完整版沒有 bucket，換回來是預設名稱（文件請使用者先建立 gleaner-vault）；vault 資料夾與稽核回到預設值。
    assert.deepEqual(back.r2_buckets, [{ binding: "VAULT_BUCKET", bucket_name: "gleaner-vault" }]);
    assert.equal(back.vars.GLEANER_VAULT_BASE, "Gleaner");
    assert.equal(back.vars.GLEANER_AUTO_AUDIT, "0");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("沒有版本記號的舊複本（1.3.0 以前）照基本版升級：原本的設定值都保留", () => {
  const from = tree(upstream());
  const to = tree(upstream()); // 舊複本 = 現在 main 的檔案，沒有 gleaner.variant
  try {
    const before = readVars(to).vars;
    syncFiles({ from, to, tracked: TRACKED, variant: "basic" });
    const after = readVars(to).vars;
    for (const [name, value] of Object.entries(before)) assert.equal(after[name], value, `${name} 被改掉了`);
    assert.equal(variantOf(to), "basic");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("1.4.0 以前的複本（收件匣 secret 叫 NOTION_DATA_SOURCE_ID）：升級後必填的 secret 沿用舊名稱，Cloudflare 重新部署不會缺 secret（#223）", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    const old = readFileSync(join(to, "wrangler.jsonc"), "utf8").replace('"NOTION_INBOX_DATA_SOURCE_ID"', '"NOTION_DATA_SOURCE_ID"');
    writeFileSync(join(to, "wrangler.jsonc"), old);
    syncFiles({ from, to, tracked: TRACKED, variant: "basic" });
    const required = readVars(to).secrets.required;
    assert.ok(required.includes("NOTION_DATA_SOURCE_ID"));
    assert.ok(!required.includes("NOTION_INBOX_DATA_SOURCE_ID"));
    // 再換成完整版：卡片資料庫接在舊名稱的收件匣後面。
    syncFiles({ from, to, tracked: TRACKED, variant: "full", switchFrom: "basic" });
    const full = readVars(to).secrets.required;
    assert.equal(full[full.indexOf("NOTION_DATA_SOURCE_ID") + 1], "NOTION_CARDS_DATA_SOURCE_ID");
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("新名稱的複本升級：照新版，不換回舊名稱（#223）", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "basic" });
    assert.ok(readVars(to).secrets.required.includes("NOTION_INBOX_DATA_SOURCE_ID"));
    assert.ok(!readVars(to).secrets.required.includes("NOTION_DATA_SOURCE_ID"));
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test("卡片資料庫還是 var 的完整版複本（1.4.0 開發中部署）：升級後保留 var、不要求新的卡片 secret（#223）", () => {
  const from = tree(upstream());
  const to = tree(upstream());
  const cards = "https://www.notion.so/me/Cards-1a2b3c4d5e6f4a1b8c2d3e4f5a6b7c8d";
  try {
    syncFiles({ from, to, tracked: TRACKED, variant: "full" });
    // 做出舊的樣子：卡片資料庫是 var，secrets.required 沒有卡片。
    const old = readFileSync(join(to, "wrangler.jsonc"), "utf8")
      .replace(/,(\s*)"NOTION_CARDS_DATA_SOURCE_ID"/u, "")
      .replace(/("vars"\s*:\s*\{)/u, `$1\n    "GLEANER_CARDS_DATA_SOURCE_ID": ${JSON.stringify(cards)},`);
    writeFileSync(join(to, "wrangler.jsonc"), old);
    assert.ok(!readVars(to).secrets.required.includes("NOTION_CARDS_DATA_SOURCE_ID"));

    syncFiles({ from, to, tracked: TRACKED, variant: "full" });
    assert.equal(readVars(to).vars.GLEANER_CARDS_DATA_SOURCE_ID, cards);
    assert.ok(!readVars(to).secrets.required.includes("NOTION_CARDS_DATA_SOURCE_ID"));
    assert.ok(readVars(to).secrets.required.includes("ANTHROPIC_API_KEY"));

    // 換成 Obsidian 版也一樣；換成基本版時拿掉舊的 var。
    syncFiles({ from, to, tracked: TRACKED, variant: "obsidian", switchFrom: "full" });
    assert.equal(readVars(to).vars.GLEANER_CARDS_DATA_SOURCE_ID, cards);
    assert.ok(!readVars(to).secrets.required.includes("NOTION_CARDS_DATA_SOURCE_ID"));
    syncFiles({ from, to, tracked: TRACKED, variant: "basic", switchFrom: "obsidian" });
    assert.ok(!("GLEANER_CARDS_DATA_SOURCE_ID" in readVars(to).vars));
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});
