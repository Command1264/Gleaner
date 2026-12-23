// tools/vault 的測試：讀卡片走 Obsidian 檔案的專案檢查（2026-12-23 使用者決定）。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FRESH_COMMAND, FRESH_MS, type SyncStatus, blockReason, ensureFresh, findVault, obsidianConfigPath, parseStatus } from "./vault.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const CARDS = "00000000-1111-2222-3333-444444444444";
const query = (sql: string) => ({ tool_name: "mcp__notion__notion-query-data-sources", tool_input: { data: { mode: "sql", data_source_urls: [`collection://${CARDS}`], query: sql } } });

test("擋下 2026-12-23 被糾正的呼叫：用 Notion 統計卡片、用 Gleaner 連接器讀卡片", () => {
  for (const sql of [`SELECT "分類", COUNT(*) FROM "collection://${CARDS}" GROUP BY "分類"`, `SELECT "建議", COUNT(*) FROM "collection://${CARDS}" GROUP BY "建議"`]) {
    assert.match(blockReason(query(sql), CARDS) ?? "", /不查 Notion/u);
  }
  for (const tool of ["list_cards", "get_card", "find_cards"]) {
    for (const server of ["gleaner", "af83d1d3-e92e-4e4b-92df-1677697ba14f"]) {
      const reason = blockReason({ tool_name: `mcp__${server}__${tool}`, tool_input: {} }, null) ?? "";
      assert.ok(reason.includes(FRESH_COMMAND), "理由要寫出該用的指令");
    }
  }
});

test("放行整理流程、其他資料庫、測試伺服器與不讀卡片的工具", () => {
  assert.equal(blockReason(query(`SELECT "Name", "來源Key", url FROM "collection://${CARDS}"`), CARDS), null);
  assert.equal(blockReason(query("SELECT 1"), "99999999-1111-2222-3333-444444444444"), null);
  assert.equal(blockReason(query("SELECT 1"), null), null);
  for (const name of ["mcp__gleaner-test__get_card", "mcp__gleaner__get_status", "mcp__gleaner__get_taxonomy", "mcp__notion__notion-fetch", "Bash"]) {
    assert.equal(blockReason({ tool_name: name, tool_input: {} }, CARDS), null, name);
  }
});

/** 模擬 Remotely Save：每次 sleep 之後套用 after 的狀態。 */
function fake(before: Partial<SyncStatus>, after: (now: number) => Partial<SyncStatus>) {
  let now = 10_000_000;
  let status: SyncStatus = { path: "v", syncing: false, success: 0, failed: 0, ...before };
  const calls = { start: 0 };
  return { calls, deps: {
    status: async () => status, start: async () => { calls.start++; }, now: () => now,
    sleep: async (ms: number) => { now += ms; status = { ...status, ...after(now) }; },
  } };
}

test("剛同步過就不再觸發", async () => {
  const { calls, deps } = fake({ success: 10_000_000 - FRESH_MS }, () => ({}));
  assert.equal((await ensureFresh(deps)).synced, false);
  assert.equal(calls.start, 0);
});

test("過期時觸發一次，成功時間更新才算完成", async () => {
  const { calls, deps } = fake({ success: 1 }, (now) => (now >= 10_006_000 ? { success: now } : { syncing: false }));
  assert.deepEqual(await ensureFresh(deps), { success: 10_006_000, synced: true });
  assert.equal(calls.start, 1);
});

test("已經在同步就等它，不重複觸發", async () => {
  const { calls, deps } = fake({ success: 1, syncing: true }, (now) => ({ syncing: false, success: now }));
  await ensureFresh(deps);
  assert.equal(calls.start, 0);
});

test("同步失敗或逾時都要報錯，不能當成最新", async () => {
  await assert.rejects(ensureFresh(fake({ success: 1 }, (now) => ({ failed: now })).deps), /同步失敗/u);
  await assert.rejects(ensureFresh(fake({ success: 1 }, () => ({ syncing: false })).deps), /還沒同步完成/u);
});

test("讀 obsidian 指令列的輸出", () => {
  assert.equal(parseStatus('=> {"path":"v","syncing":false,"success":5,"failed":0}\r\n').success, 5);
  assert.throws(() => parseStatus("Error: x"), /沒有回傳/u);
  assert.throws(() => parseStatus('=> {"missing":true}'), /沒有啟用/u);
  assert.throws(() => parseStatus('=> {"path":"v"}'), /格式/u);
});

test("hook 實際執行：有 vault 就擋並回傳 deny，沒有 vault 就放行", (t) => {
  const home = mkdtempSync(join(tmpdir(), "gleaner-vault-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, APPDATA: home, HOME: home, XDG_CONFIG_HOME: home };
  const run = () => {
    const result = spawnSync(process.execPath, [join(here, "guard.ts")], { env, input: JSON.stringify({ tool_name: "mcp__gleaner__get_card", tool_input: {} }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(run(), "");
  const vault = join(home, "vault");
  mkdirSync(join(vault, "Gleaner", "卡片"), { recursive: true });
  const config = obsidianConfigPath(env, process.platform);
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ vaults: { a: { path: join(home, "other"), open: true }, b: { path: vault } } }));
  assert.equal(findVault(config)?.path, vault);
  const output = JSON.parse(run()) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(output.hookSpecificOutput.permissionDecision, "deny");
});

test("專案設定有登記 hook，而且比對得到每個要擋的工具", () => {
  const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ args: string[] }> }> } };
  const entry = settings.hooks.PreToolUse.find(({ hooks }) => hooks.some(({ args }) => args.some((arg) => arg.endsWith("tools/vault/guard.ts"))));
  assert.ok(entry);
  for (const name of ["mcp__gleaner__get_card", "mcp__af83d1d3-e92e__list_cards", "mcp__x__find_cards", query("").tool_name]) assert.match(name, new RegExp(entry.matcher, "u"));
});

test("找卡片的 Skill 先確認同步，再讀本機檔案", () => {
  const skill = readFileSync(join(root, ".claude/skills/gleaner-find/SKILL.md"), "utf8");
  assert.ok(skill.includes(FRESH_COMMAND));
  assert.ok(skill.indexOf(FRESH_COMMAND) < skill.indexOf("notion-query-data-sources"), "Notion 只能是沒有 vault 時的備援");
});
