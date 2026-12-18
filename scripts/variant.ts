// 產生部署按鈕某個版本（#194）的 wrangler.jsonc、.env.example、package.json，寫進指定的資料夾。
// 發版時由 GitHub Actions 用它更新各版本的分支；規則在 tools/variants/variants.ts，升級（scripts/upgrade.ts）用同一份。
//
// 用法：node scripts/variant.ts --variant <basic|full|obsidian> --to <資料夾>
//   --from <資料夾>   main 的檔案。預設是這支腳本所在的專案資料夾。
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSimpleArgs } from "../tools/deploy/cli.ts";
import { projectRoot, runMain } from "../tools/deploy/runtime.ts";
import { VARIANTS, isVariant, variantFiles } from "../tools/variants/variants.ts";

runMain(async () => {
  const { values } = parseSimpleArgs(process.argv.slice(2), { "--from": "value", "--to": "value", "--variant": "value" });
  const variant = values.get("--variant");
  const to = values.get("--to");
  if (!isVariant(variant)) throw new Error(`要用 --variant 指定版本：${VARIANTS.join("、")}。`);
  if (!to) throw new Error("要用 --to 指定寫入的資料夾。");
  const from = resolve(values.get("--from") ?? projectRoot);
  const read = (name: string): string => readFileSync(join(from, name), "utf8");
  const files = variantFiles({ wrangler: read("wrangler.jsonc"), envExample: read(".env.example"), packageJson: read("package.json") }, variant);
  const target = resolve(to);
  writeFileSync(join(target, "wrangler.jsonc"), files.wrangler);
  writeFileSync(join(target, ".env.example"), files.envExample);
  writeFileSync(join(target, "package.json"), files.packageJson);
  process.stdout.write(`已寫入「${variant}」版本的 wrangler.jsonc、.env.example、package.json 到 ${target}。\n`);
  return 0;
});
