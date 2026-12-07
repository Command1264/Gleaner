// tools/upgrade/link.ts 的測試：README 的「加入更新 Gleaner」連結（1.1.2）。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LINK_PREFIX, encodeValue, replaceWorkflowLink, workflowLink } from "./link.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const yml = readFileSync(join(root, ".github/workflows/update.yml"), "utf8").replace(/\r\n/gu, "\n");

test("內容編碼後解得回原文，且不含會截斷 Markdown 連結的括號與空白", () => {
  const text = "name: 更新 (Gleaner)\nrun: echo '*!~' && x=$(y)\n";
  const encoded = encodeValue(text);
  assert.doesNotMatch(encoded, /[()\s]/u);
  assert.equal(decodeURIComponent(encoded), text);
});

test("兩份 README 都有連結，內容等於目前的 update.yml（不一致時執行 node scripts/readme-link.ts）", () => {
  for (const name of ["README.md", "README.zh-TW.md"]) {
    const readme = readFileSync(join(root, name), "utf8");
    const start = readme.indexOf(`](${LINK_PREFIX}`);
    assert.ok(start >= 0, `${name} 沒有更新 workflow 連結`);
    const url = readme.slice(start + 2, readme.indexOf(")", start + 2));
    assert.equal(url, workflowLink(yml), `${name} 的連結和 update.yml 不一致，執行 node scripts/readme-link.ts`);
    const value = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("value");
    assert.equal(value, yml);
  }
});

test("CRLF 的檔案產生的連結和 LF 相同", () => {
  assert.equal(workflowLink("a\r\nb\r\n"), workflowLink("a\nb\n"));
});

test("換連結：只換舊連結，其他文字不變；沒有連結時報錯", () => {
  const readme = `前面\n[加入](${LINK_PREFIX}old%20text) 後面\n`;
  assert.equal(replaceWorkflowLink(readme, `${LINK_PREFIX}new`), `前面\n[加入](${LINK_PREFIX}new) 後面\n`);
  assert.throws(() => replaceWorkflowLink("沒有連結", "x"), /剛好有一個/u);
});
