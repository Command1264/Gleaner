// 產生 /find 關鍵字比對用的簡轉繁字表：src/core/s2t.generated.ts（提交進 repo，Worker 直接 import）。
// 來源是 OpenCC（https://github.com/BYVoid/OpenCC，Apache-2.0）的 data/dictionary/STCharacters.txt 與 TWVariants.txt：
// 每個簡體字取第一個繁體字，再換成台灣常用的異體字（「里」→「裏」→「裡」）；台灣異體字表本身也加進去（「裏」→「裡」）。
// 只用在比對：查詢與卡片兩邊都轉，一對多的字（「后」→「後」）兩邊一致，比對結果不變。
// 更新字表：下載這兩個檔案後執行
//   node scripts/build-s2t.ts <STCharacters.txt> <TWVariants.txt> <OpenCC commit> <commit 日期>
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const [stPath, twPath, commit, date] = process.argv.slice(2);
if (!stPath || !twPath || !commit || !date) {
  console.error("用法：node scripts/build-s2t.ts <STCharacters.txt> <TWVariants.txt> <OpenCC commit> <commit 日期>");
  process.exit(1);
}

/** OpenCC 字典：每行「字<Tab>候選 候選…」，# 開頭是註解；只取單一字元的鍵與第一個候選。 */
async function dictionary(path: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const line of (await readFile(path, "utf8")).split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) continue;
    const [key, values] = line.split("\t");
    const first = values?.split(" ")[0];
    if ([...key].length === 1 && first && [...first].length === 1) map.set(key, first);
  }
  return map;
}

const st = await dictionary(stPath);
const tw = await dictionary(twPath);
const pairs = new Map<string, string>();
for (const [s, t] of st) pairs.set(s, tw.get(t) ?? t);
for (const [t, v] of tw) if (!pairs.has(t)) pairs.set(t, v);
const text = [...pairs].filter(([a, b]) => a !== b).sort(([a], [b]) => a.codePointAt(0)! - b.codePointAt(0)!)
  .map(([a, b]) => a + b).join("");

const output = join(dirname(import.meta.filename), "..", "src", "core", "s2t.generated.ts");
await writeFile(output, `// 由 scripts/build-s2t.ts 產生，不要手改。
// 來源：OpenCC（https://github.com/BYVoid/OpenCC，Apache-2.0）data/dictionary/STCharacters.txt 與 TWVariants.txt，
// commit ${commit}（${date}）。
/** 簡體字（與異體字）和對應的台灣繁體字，兩個字元一組接在一起。 */
export const S2T_PAIRS = ${JSON.stringify(text)};
`);
console.log(`${output}：${[...text].length / 2} 組`);
