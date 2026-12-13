#!/usr/bin/env node
// 階段 (d) 整理流程的本機工具：由 /gleaner-organize Skill 呼叫。
// ADR 0004 起整理只寫 Notion 卡片資料庫，Obsidian 的檔案由 Worker 從 Notion 匯出到 R2，所以這裡不碰任何 vault。
// 不讀任何憑證；Notion 的讀寫由 Skill 透過 Notion 連接器進行。設計見 docs/ARCHITECTURE.md 3.5。
//
//   node tools/organize/cli.ts check-links  <url> [<url> ...]
//   node tools/organize/cli.ts proposal     --file proposal.json
//   node tools/organize/cli.ts notion-card  --card card.json [--taxonomy options.json]
//   node tools/organize/cli.ts topic-card   --card topic.json [--taxonomy options.json]（重整既有卡片：多個來源合成一張主題卡，ADR 0009 第 5 步）
//   node tools/organize/cli.ts rules        [--taxonomy options.json]（卡片寫法：標題、標籤、摘要、重點、來源；和 Worker 自動整理共用）
//
// --taxonomy：目前的分類樹。兩種格式（#133 第 4 步）：Gleaner MCP 的 get_taxonomy 結果（{"categories": [{name, hint}],
//   "tagGroups": [{name, tags: [{name, guide}]}]}，有說明與分組），或卡片資料庫「分類」「標籤」欄的選項名稱
//   {"categories": [...], "tags": [...]}（連不上 MCP 時，Skill 用 Notion 連接器讀到後存成檔案，說明沿用預設值）。
// 分類樹可以在管理畫面修改（#133），沒給時用程式裡的預設值，可能和 Notion 不一致。
//
// 成功時在 stdout 印一行 JSON（proposal 印提案文字）；失敗時在 stderr 印原因並以非 0 結束。

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { USER_AGENT } from "../../src/http.ts";
import { cleanCard, linkStatus, notionContent, notionProperties, renderProposal, topicNotionContent, validateCard, validateTopicCard } from "../../src/core/cards.ts";
import type { Card, Proposal, TopicCard } from "../../src/core/cards.ts";
import { cardRulesText } from "../../src/core/card-rules.ts";
import { DEFAULT_TAXONOMY, type Taxonomy, parseTaxonomy, taxonomyFromOptions } from "../../src/core/taxonomy.ts";

export { USER_AGENT };
const LINK_TIMEOUT_MS = 15_000;
const LINK_GAP_MS = 1_000;

export class CliError extends Error {}

export interface LinkResult { url: string; status: number | null; linkStatus: string; error?: string }
type Fetcher = (url: string, init: { headers: Record<string, string>; redirect: "follow"; signal: AbortSignal }) => Promise<{ status: number; body?: { cancel(): Promise<unknown> } | null }>;
interface Options { _: string[]; [key: string]: string | string[] }
/** notion-card 的輸入：卡片本身加上 notion-create-attachment 回傳的圖片 markdown。 */
type CardFile = Card & { notionImages?: string[] };
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * 依序讀每個網址一次（Gleaner 的 User-Agent、間隔 1 秒），只看 HTTP 狀態；不保存網頁內容。
 * 只有 404、410 算失效（架構 3.5「失效連結」）。
 */
export async function checkLinks(urls: string[], { fetcher = fetch as Fetcher, gapMs = LINK_GAP_MS, timeoutMs = LINK_TIMEOUT_MS }: { fetcher?: Fetcher; gapMs?: number; timeoutMs?: number } = {}): Promise<LinkResult[]> {
  const results: LinkResult[] = [];
  for (const [i, url] of urls.entries()) {
    if (i > 0 && gapMs) await new Promise((r) => setTimeout(r, gapMs));
    let status: number | null = null;
    let error: string | undefined;
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("unsupported protocol");
      const res = await fetcher(url, {
        headers: { "User-Agent": USER_AGENT }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      await res.body?.cancel();
    } catch (e) {
      error = e instanceof Error && e.name === "TimeoutError" ? "timeout" : errorMessage(e).slice(0, 120);
    }
    results.push({ url, status, linkStatus: linkStatus(status), ...(error ? { error } : {}) });
  }
  return results;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new CliError(`missing value for ${a}`);
      opts[a.slice(2)] = value;
      i++;
    } else opts._.push(a);
  }
  return opts;
}

const need = (opts: Options, key: string): string => {
  const value = opts[key];
  if (typeof value !== "string" || !value) throw new CliError(`missing --${key}`);
  return value;
};

async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); } catch (e) { throw new CliError(`cannot read JSON ${path}: ${errorMessage(e)}`); }
}

/** --taxonomy 檔案（MCP 的 get_taxonomy 結果，或 Notion 選項名稱）組出的分類樹；沒給時用預設值。 */
async function taxonomyOption(opts: Options): Promise<Taxonomy> {
  const path = opts.taxonomy;
  if (path === undefined) return DEFAULT_TAXONOMY;
  if (typeof path !== "string") throw new CliError("bad --taxonomy");
  const data = await readJson(path) as { categories?: unknown; tags?: unknown; tagGroups?: unknown } | null;
  if (data && Array.isArray(data.tagGroups)) {
    const full = parseTaxonomy(JSON.stringify(data));
    if (!full) throw new CliError(`invalid taxonomy ${path}: not a valid get_taxonomy result`);
    return full;
  }
  const list = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (!list(data?.categories) || !list(data?.tags)) throw new CliError(`invalid taxonomy ${path}: need {"categories": [...], "tags": [...]}`);
  const t = taxonomyFromOptions({ categories: data.categories, tags: data.tags });
  if ("errors" in t) throw new CliError(`invalid taxonomy ${path}: ${t.errors.join("; ")}`);
  return t;
}

export async function run(argv: string[]): Promise<{ results: LinkResult[] } | { text: string } | { properties: ReturnType<typeof notionProperties>; content: string }> {
  const [command, ...rest] = argv;
  const opts = parseArgs(rest);
  switch (command) {
    case "check-links":
      if (opts._.length === 0) throw new CliError("no urls");
      return { results: await checkLinks(opts._) };
    case "proposal": return { text: renderProposal(await readJson(need(opts, "file")) as Proposal) };
    // 卡片寫法只寫一份（src/core/card-rules.ts，ADR 0005），起草卡片的 Agent 讀這份。
    case "rules": return { text: cardRulesText(await taxonomyOption(opts)) };
    case "notion-card": {
      // Notion 卡片頁的 properties 與 content；card.notionImages 是 notion-create-attachment 回傳的 suggested_markdown（<image source="file-upload://…" />）。
      // 網址裡看起來是憑證的查詢參數（例如 mcp_token）先去掉，卡片才不會帶著它匯出到電腦與手機。
      const card = cleanCard(await readJson(need(opts, "card")) as CardFile) as CardFile;
      const bad = validateCard(card, await taxonomyOption(opts));
      if (bad.length) throw new CliError(`invalid card: ${bad.join(", ")}`);
      return { properties: notionProperties(card), content: notionContent(card, card.notionImages ?? []) };
    }
    case "topic-card": {
      // 重整既有卡片（ADR 0009 第 5 步）：同一個主題的幾張舊卡片合成一張，每個來源一個小節。
      const card = cleanCard(await readJson(need(opts, "card")) as TopicCard & CardFile);
      const bad = validateTopicCard(card, await taxonomyOption(opts));
      if (bad.length) throw new CliError(`invalid topic card: ${bad.join(", ")}`);
      return { properties: notionProperties(card), content: topicNotionContent(card, card.notionImages ?? []) };
    }
    default: throw new CliError(`unknown command: ${command ?? "(none)"}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).then((result) => {
    if ("text" in result) process.stdout.write(`${result.text}\n`);
    else process.stdout.write(`${JSON.stringify(result)}\n`);
  }, (e) => {
    process.stderr.write(`${e instanceof CliError ? e.message : e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
    process.exitCode = 2;
  });
}
