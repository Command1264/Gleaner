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
