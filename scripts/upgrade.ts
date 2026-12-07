// 把部署按鈕使用者的 repo 換成這一版的檔案（#54），保留 Worker 名稱與 wrangler.jsonc 的設定值。
// 由 .github/workflows/update.yml 執行：先下載新版本，再用新版本裡的這支腳本更新使用者的 repo。不需要 npm ci。
//
// 用法：node <新版本資料夾>/scripts/upgrade.ts --to <使用者的 repo>
//   --from <資料夾>   新版本的檔案。預設是這支腳本所在的專案資料夾。
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseSimpleArgs } from "../tools/deploy/cli.ts";
import { projectRoot, runMain } from "../tools/deploy/runtime.ts";
import { syncFiles } from "../tools/upgrade/apply.ts";

runMain(async () => {
  const { values } = parseSimpleArgs(process.argv.slice(2), { "--from": "value", "--to": "value" });
  const to = values.get("--to");
  if (!to) throw new Error("要用 --to 指定要更新的 repo。");
  const from = resolve(values.get("--from") ?? projectRoot);
  const target = resolve(to);
  if (from === target) throw new Error("--from 與 --to 是同一個資料夾。");
  const tracked = execFileSync("git", ["-C", target, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const { removed, copied } = syncFiles({ from, to: target, tracked });
  for (const path of removed) process.stdout.write(`刪除：${path}\n`);
  process.stdout.write(`已換成新版的檔案（${copied} 個），保留 Worker 名稱與 wrangler.jsonc 的設定值。\n`);
  return 0;
});
