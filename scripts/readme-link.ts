// 用目前的 .github/workflows/update.yml 重新產生 README.md 與 README.zh-TW.md 裡的「加入更新 Gleaner」連結。
// 改了 update.yml 之後執行：node scripts/readme-link.ts（tools/upgrade/link.test.ts 會檢查兩邊一致）。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceWorkflowLink, workflowLink } from "../tools/upgrade/link.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const link = workflowLink(readFileSync(join(root, ".github/workflows/update.yml"), "utf8"));
for (const name of ["README.md", "README.zh-TW.md"]) {
  const path = join(root, name);
  writeFileSync(path, replaceWorkflowLink(readFileSync(path, "utf8"), link));
  console.log(`已更新 ${name}`);
}
