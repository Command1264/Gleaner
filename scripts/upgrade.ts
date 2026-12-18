// 把部署按鈕使用者的 repo 換成這一版的檔案（#54），保留 Worker 名稱與 wrangler.jsonc 的設定值。
// 由 .github/workflows/update.yml 執行：先下載新版本，再用新版本裡的這支腳本更新使用者的 repo。不需要 npm ci。
//
// 用法：node <新版本資料夾>/scripts/upgrade.ts --to <使用者的 repo> [--variant <basic|full|obsidian>]
//   --from <資料夾>   新版本的檔案。預設是這支腳本所在的專案資料夾。
//   --variant <版本>  換成這個部署按鈕的版本（#194）。不給時保留複本 package.json 記的版本（沒有記號＝基本版）。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSimpleArgs } from "../tools/deploy/cli.ts";
import { projectRoot, runMain } from "../tools/deploy/runtime.ts";
import { syncFiles } from "../tools/upgrade/apply.ts";
import { VARIANTS, isVariant, readVariant } from "../tools/variants/variants.ts";

runMain(async () => {
  const { values } = parseSimpleArgs(process.argv.slice(2), { "--from": "value", "--to": "value", "--variant": "value" });
  const to = values.get("--to");
  if (!to) throw new Error("要用 --to 指定要更新的 repo。");
  const from = resolve(values.get("--from") ?? projectRoot);
  const target = resolve(to);
  if (from === target) throw new Error("--from 與 --to 是同一個資料夾。");
  const packageJson = join(target, "package.json");
  const current = existsSync(packageJson) ? readVariant(readFileSync(packageJson, "utf8")) : "basic";
  const wanted = values.get("--variant") || current;
  if (!isVariant(wanted)) throw new Error(`沒有「${wanted}」這個版本。可以用：${VARIANTS.join("、")}。`);
  const tracked = execFileSync("git", ["-C", target, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const { removed, copied } = syncFiles({ from, to: target, tracked, variant: wanted, switchFrom: current });
  for (const path of removed) process.stdout.write(`刪除：${path}\n`);
  process.stdout.write(`已換成新版的檔案（${copied} 個），保留 Worker 名稱與 wrangler.jsonc 的設定值。\n`);
  if (wanted !== current) process.stdout.write(`已從「${current}」換成「${wanted}」版本。新版本要的秘密（API key）請到 Cloudflare 後台新增。\n`);
  return 0;
});
