#!/usr/bin/env node
// Claude Code 的專案 hook（.claude/settings.json 的 PreToolUse）：讀卡片時擋下 Notion 與 Gleaner 連接器，改讀 Obsidian 檔案。
// 判斷規則在 vault.ts 的 blockReason。這台電腦沒有放卡片的 vault 時不擋；hook 自己出錯時 Claude Code 會放行。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { type ToolCall, blockReason, findVault, obsidianConfigPath } from "./vault.ts";

/** 卡片資料庫的 ID：部署設定只在主要 checkout，工作樹裡沒有。 */
function cardsDataSource(): string | null {
  const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: import.meta.dirname, encoding: "utf8" }).trim();
  const file = join(dirname(gitDir), "gleaner.config.json");
  if (!existsSync(file)) return null;
  return (JSON.parse(readFileSync(file, "utf8")) as { cardsDataSource?: string }).cardsDataSource || null;
}

const call = JSON.parse(await text(process.stdin)) as ToolCall;
if (findVault(obsidianConfigPath(process.env, process.platform))) {
  const reason = blockReason(call, cardsDataSource());
  if (reason) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
}
