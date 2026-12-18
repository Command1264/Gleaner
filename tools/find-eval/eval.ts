// /find 評估（#256）：用本機 Obsidian 匯出的卡片，比較「只用卡片文字」和「加上聯想詞」兩種做法的名次。
// 用法（repo 根目錄）：node tools/find-eval/eval.ts --cards <Obsidian 的「卡片」資料夾> [--limit N] [--no-terms]
// - 向量與聯想詞用 Workers AI（wrangler 的遠端 binding，用已登入的 wrangler 帳號），結果快取在 data/find-eval/，重跑不重算。
// - --limit N：只替前 N 張卡片寫聯想詞（先量每張的 Neurons 再決定要不要全部寫）；--no-terms 只跑基準。
// - 排名和 /find 相同（hybridRank、前 FIND_LIMIT 張）。查詢與「應該找到」的卡片在 queries.json。
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { getPlatformProxy } from "wrangler";
import { FIND_LIMIT, hybridRank, searchForm } from "../../src/core/find.ts";
import { findTermsPrompt, findVectorText, parseFindTerms } from "../../src/core/find-terms.ts";
import { MAINTAINED_NOTE } from "../../src/core/cards.ts";
import { EMBED_BATCH, EMBED_MODEL, embedText, normalize } from "../../src/core/vectors.ts";
import { DEFAULT_WORKERS_AI_MODEL, WorkersAiModel, type AiBinding } from "../../src/llm.ts";

type Query = { query: string; expect: string[]; kind: string };
type Cache = { vectors: Record<string, number[]>; terms: Record<string, { terms: string[]; neurons: number }> };

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const cardsDir = opt("--cards");
if (!cardsDir) throw new Error("要給 --cards <Obsidian 的「卡片」資料夾>");
const limit = Number(opt("--limit") ?? Infinity);
const noTerms = args.includes("--no-terms");
const here = import.meta.dirname;
const cacheDir = join(here, "../../data/find-eval");
const cacheFile = join(cacheDir, "cache.json");
mkdirSync(cacheDir, { recursive: true });
const cache: Cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : { vectors: {}, terms: {} };
const save = (): void => writeFileSync(cacheFile, JSON.stringify(cache));

/** 匯出的卡片檔轉回 VaultDO 存的樣子：標題（檔名）與內文（去掉 frontmatter、維護說明與「可能同主題」）。 */
function readCard(file: string): { title: string; text: string } {
  const raw = readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/u, "").replace(MAINTAINED_NOTE, "").split("\n可能同主題：")[0].trim();
  const title = basename(file, ".md");
  return { title, text: embedText(title, body) };
}

const cards = readdirSync(cardsDir).filter((f) => f.endsWith(".md")).sort().map((f) => readCard(join(cardsDir, f)))
  .filter((c) => c.text);
const queries = JSON.parse(readFileSync(join(here, "queries.json"), "utf8")) as Query[];
const proxy = await getPlatformProxy<{ AI: AiBinding }>({ configPath: join(here, "wrangler.jsonc"), remoteBindings: true });
const ai = proxy.env.AI;
let embedChars = 0;

async function embed(texts: string[]): Promise<void> {
  const todo = [...new Set(texts)].filter((t) => !cache.vectors[t]);
  for (let i = 0; i < todo.length; i += EMBED_BATCH) {
    const batch = todo.slice(i, i + EMBED_BATCH);
    embedChars += batch.reduce((n, t) => n + t.length, 0);
    const result = await ai.run(EMBED_MODEL, { text: batch }) as { data: number[][] };
    batch.forEach((t, j) => { cache.vectors[t] = result.data[j]; });
    save();
  }
}

await embed([...cards.map((c) => c.text), ...queries.map((q) => q.query)]);
let gemmaNeurons = 0;
let gemmaCalls = 0;
if (!noTerms) {
  const model = new WorkersAiModel(ai, DEFAULT_WORKERS_AI_MODEL);
  for (const c of cards.slice(0, limit)) {
    if (cache.terms[c.text]) continue;
    const raw = (await model.classify(findTermsPrompt(c.text))).raw;
    const neurons = model.takeNeurons();
    cache.terms[c.text] = { terms: parseFindTerms(raw), neurons };
    gemmaNeurons += neurons;
    gemmaCalls += 1;
    save();
  }
  await embed(cards.filter((c) => cache.terms[c.text]?.terms.length).map((c) => findVectorText(c.text, cache.terms[c.text].terms)));
}
await proxy.dispose();

const vec = (t: string): Float32Array => normalize(cache.vectors[t]);
const base = cards.map((c) => ({ id: c.title, title: c.title, text: c.text, vector: vec(c.text) }));
const withTerms = cards.map((c) => {
  const terms = cache.terms[c.text]?.terms ?? [];
  const text = findVectorText(c.text, terms);
  return { id: c.title, title: c.title, text, vector: vec(terms.length ? text : c.text),
    search: { title: searchForm(c.title), text: searchForm(text) } };
});

/** 「應該找到」的卡片（標題包含 expect 的任一字串）在前 FIND_LIMIT 名的最好名次；沒有是 0。 */
function rank(rows: typeof base, q: Query): number {
  const found = hybridRank(vec(q.query), q.query, rows, FIND_LIMIT);
  const i = found.findIndex((c) => q.expect.some((e) => c.title.includes(e)));
  return i + 1;
}

const lines = ["| 類型 | 查詢 | 只用卡片文字 | 加上聯想詞 |", "|---|---|---|---|"];
const stats = { base: [] as number[], terms: [] as number[] };
for (const q of queries) {
  const a = rank(base, q);
  const b = rank(withTerms, q);
  stats.base.push(a);
  stats.terms.push(b);
  lines.push(`| ${q.kind} | ${q.query} | ${a || "前 8 名沒有"} | ${b || "前 8 名沒有"} |`);
}
const summary = (r: number[]): string => `第 1 名 ${r.filter((x) => x === 1).length}／${r.length}，前 3 名 ${r.filter((x) => x && x <= 3).length}，`
  + `前 8 名 ${r.filter((x) => x).length}，MRR ${(r.reduce((s, x) => s + (x ? 1 / x : 0), 0) / r.length).toFixed(2)}`;
const termed = Object.values(cache.terms);
console.log(lines.join("\n"));
console.log(`\n卡片 ${cards.length} 張；有聯想詞 ${termed.filter((t) => t.terms.length).length} 張`);
console.log(`只用卡片文字：${summary(stats.base)}`);
console.log(`加上聯想詞：${summary(stats.terms)}`);
const perCard = termed.length ? termed.reduce((s, t) => s + t.neurons, 0) / termed.length : 0;
console.log(`這次：Gemma ${gemmaCalls} 次、${gemmaNeurons.toFixed(0)} Neurons；向量約 ${embedChars} 字。聯想詞平均每張 ${perCard.toFixed(1)} Neurons`);
