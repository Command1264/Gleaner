// /find 評估（#256）：用本機 Obsidian 匯出的卡片，比較「只用卡片文字」和「加上聯想詞」（分層計分、部分重疊、
// 「標題＋聯想詞」短向量，和 VaultDO 相同）兩種做法的名次。
// 用法（repo 根目錄）：node tools/find-eval/eval.ts --cards <Obsidian 的「卡片」資料夾> [--limit N] [--no-terms]
// - 向量與聯想詞用 Workers AI（wrangler 的遠端 binding，用已登入的 wrangler 帳號），結果快取在 data/find-eval/，重跑不重算。
// - --show <查詢>：另外列出這個查詢兩種做法的前 FIND_LIMIT 名（要先在 queries.json 或已快取過向量）。
// - --only <標題片段,...>：只替標題含這些片段的卡片寫聯想詞（試提示詞用）。
// - --model <Workers AI 模型>：寫聯想詞的模型（預設 DEFAULT_WORKERS_AI_MODEL）。
// - --limit N：只替前 N 張卡片寫聯想詞（先量每張的 Neurons 再決定要不要全部寫）；--no-terms 只跑基準。
// - --sections（#267）：比較「不搜尋小節」「小節關鍵字」「小節關鍵字＋向量」；--queries <檔案> 另外加一組查詢（格式同 queries.json）。
// - 排名和 /find 相同（hybridRank、前 FIND_LIMIT 張）。查詢與「應該找到」的卡片在 queries.json。
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { getPlatformProxy } from "wrangler";
import { FIND_LIMIT, hybridRank, searchForm } from "../../src/core/find.ts";
import { findShortText, findTermsPrompt, parseFindTerms } from "../../src/core/find-terms.ts";
import { cardSections, sectionText } from "../../src/core/sections.ts";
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
const show = opt("--show");
const only = opt("--only")?.split(",");
const termsModel = opt("--model") ?? DEFAULT_WORKERS_AI_MODEL;
// 聯想詞的快取依提示詞分開：改了提示詞就重寫。
const promptKey = (text: string): string => `${termsModel}:${findTermsPrompt("").system.length}:${findTermsPrompt("").system.slice(-200)}\n${text}`;
const here = import.meta.dirname;
const cacheDir = join(here, "../../data/find-eval");
const cacheFile = join(cacheDir, "cache.json");
mkdirSync(cacheDir, { recursive: true });
const cache: Cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : { vectors: {}, terms: {} };
const save = (): void => writeFileSync(cacheFile, JSON.stringify(cache));

/** 匯出的卡片檔轉回 VaultDO 存的樣子：標題（檔名）與內文（去掉 frontmatter、維護說明與「可能同主題」）。 */
function readCard(file: string): { title: string; text: string; sections: Array<{ title: string; text: string }> } {
  const raw = readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/u, "").replace(MAINTAINED_NOTE, "").split("\n可能同主題：")[0].trim();
  const title = basename(file, ".md");
  return { title, text: embedText(title, body), sections: cardSections(body) };
}

const cards = readdirSync(cardsDir).filter((f) => f.endsWith(".md")).sort().map((f) => readCard(join(cardsDir, f)))
  .filter((c) => c.text);
const queries = JSON.parse(readFileSync(join(here, "queries.json"), "utf8")) as Query[];
// 小節評估（#267，--sections）：每個小節用自己的標題查、每張卡片用只出現在它標題的英文名稱查，再加上 --queries 檔的換句話說。
const withSections = args.includes("--sections");
const extra = opt("--queries");
const paraphrases = extra ? JSON.parse(readFileSync(extra, "utf8")) as Query[] : [];
const names = withSections ? nameQueries() : [];
/** 只出現在一張卡片標題裡的英文名稱，最多 150 組。 */
function nameQueries(): Query[] {
  const words = cards.map((c) => [...new Set(c.title.match(/[A-Za-z][A-Za-z0-9.-]{3,}/gu) ?? [])]);
  const count = new Map<string, number>();
  for (const w of words.flat()) count.set(w.toLowerCase(), (count.get(w.toLowerCase()) ?? 0) + 1);
  return cards.flatMap((c, i) => { const w = words[i].find((x) => count.get(x.toLowerCase()) === 1);
    return w ? [{ query: w, expect: [c.title], kind: "名稱" }] : []; }).slice(0, 150);
}
const titles: Query[] = withSections ? cards.flatMap((c) => c.sections.map((s) => ({ query: s.title, expect: [c.title], kind: "小節標題" }))) : [];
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

await embed([...cards.map((c) => c.text), ...queries.map((q) => q.query), ...(show ? [show] : []),
  ...(withSections ? [...names, ...titles, ...paraphrases].map((q) => q.query) : []),
  ...(withSections ? cards.flatMap((c) => c.sections.map(sectionText)) : [])]);
let gemmaNeurons = 0;
let gemmaCalls = 0;
if (!noTerms) {
  const model = new WorkersAiModel(ai, termsModel);
  for (const c of cards.filter((x) => !only || only.some((o) => x.title.includes(o))).slice(0, limit)) {
    if (cache.terms[promptKey(c.text)]) continue;
    const raw = (await model.classify(findTermsPrompt(c.text))).raw;
    const neurons = model.takeNeurons();
    cache.terms[promptKey(c.text)] = { terms: parseFindTerms(raw), neurons };
    gemmaNeurons += neurons;
    gemmaCalls += 1;
    save();
  }
  await embed(cards.filter((c) => cache.terms[promptKey(c.text)]?.terms.length)
    .map((c) => findShortText(c.title, cache.terms[promptKey(c.text)].terms)));
}
await proxy.dispose();

const vec = (t: string): Float32Array => normalize(cache.vectors[t]);
const base = cards.map((c) => ({ id: c.title, title: c.title, text: c.text, vector: vec(c.text) }));
const withTerms = cards.map((c) => {
  const terms = cache.terms[promptKey(c.text)]?.terms ?? [];
  return { id: c.title, title: c.title, text: c.text, vector: vec(c.text), terms: terms.map(searchForm),
    ...(terms.length ? { short: vec(findShortText(c.title, terms)) } : {}) };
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
const keywordSections = withTerms.map((c, i) => ({ ...c, sections: cards[i].sections.map((s) => ({ title: searchForm(s.title), text: searchForm(s.text) })) }));
const vectorSections = withSections ? withTerms.map((c, i) => ({ ...c, sections: cards[i].sections
  .map((s) => ({ title: searchForm(s.title), text: searchForm(s.text), vector: vec(sectionText(s)) })) })) : [];
const summary = (r: number[]): string => `第 1 名 ${r.filter((x) => x === 1).length}／${r.length}，前 3 名 ${r.filter((x) => x && x <= 3).length}，`
  + `前 8 名 ${r.filter((x) => x).length}，MRR ${(r.reduce((s, x) => s + (x ? 1 / x : 0), 0) / r.length).toFixed(2)}`;
if (show) {
  for (const [name, rows] of [["只用卡片文字", base], ["加上聯想詞", withTerms]] as const) {
    console.log(`\n「${show}」${name}：`);
    hybridRank(vec(show), show, rows, FIND_LIMIT).forEach((c, i) =>
      console.log(`${i + 1}. ${c.title}（${(c.score ?? 0).toFixed(3)}${c.keyword ? "，含關鍵字" : ""}）`));
  }
}
if (only) {
  for (const c of cards.filter((x) => only.some((o) => x.title.includes(o)))) {
    console.log(`\n${c.title}：${(cache.terms[promptKey(c.text)]?.terms ?? []).join("、")}`);
  }
}
if (withSections) {
  for (const [name, set] of [["原本的查詢", queries], ["名稱", names], ["小節標題", titles], ["換句話說", paraphrases]] as const) {
    if (!set.length) continue;
    const before = set.map((q) => rank(withTerms, q));
    for (const [label, rows] of [["小節關鍵字", keywordSections], ["小節關鍵字＋向量", vectorSections]] as const) {
      const after = set.map((q) => rank(rows, q));
      const of = (r: number): number => r || 99;
      console.log(`${name}｜不搜尋小節 ${summary(before)}\n${name}｜${label} ${summary(after)}；變好 ${after.filter((r, i) => of(r) < of(before[i])).length}、變差 ${after.filter((r, i) => of(r) > of(before[i])).length}`);
      if (set !== titles) set.forEach((q, i) => { if (after[i] !== before[i]) console.log(`    ${q.query}：${before[i] || "-"} → ${after[i] || "-"}`); });
    }
  }
}
const termed = cards.map((c) => cache.terms[promptKey(c.text)]).filter(Boolean);
console.log(lines.join("\n"));
console.log(`\n卡片 ${cards.length} 張；有聯想詞 ${termed.filter((t) => t.terms.length).length} 張`);
console.log(`只用卡片文字：${summary(stats.base)}`);
console.log(`加上聯想詞：${summary(stats.terms)}`);
const perCard = termed.length ? termed.reduce((s, t) => s + t.neurons, 0) / termed.length : 0;
console.log(`這次：Gemma ${gemmaCalls} 次、${gemmaNeurons.toFixed(0)} Neurons；向量約 ${embedChars} 字。聯想詞平均每張 ${perCard.toFixed(1)} Neurons`);
