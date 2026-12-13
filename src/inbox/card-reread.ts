/**
 * 遠端 MCP 的 reread_card（ADR 0009，2026-12-12 使用者決定 Q65）：重新整理舊卡片前，Worker 重抓卡片的原始網址，
 * 連同卡片上存的內文與逐字稿一起交給本機的 Claude Code。重抓走和收件時同一條路（網站、專門處理器、Exa 備援與補讀），
 * Exa 的金鑰留在 Worker；用到 Exa 一樣記進 /usage。只讀：不改卡片、不改網域的拒絕紀錄。
 */
import { metaLines } from "../core/classify.ts";
import { domainHost } from "../core/fetch-problem.ts";
import type { DomainRule } from "../platforms/domains.ts";
import { type ExaOutcome, exaExtraTarget, parseExaThreads, withExaText } from "../platforms/exa.ts";
import { MAX_ARTICLE_TEXT } from "../platforms/html.ts";
import { type CardContent, type CardReread, MAX_REREAD_TEXT, MAX_REREAD_URLS, type RereadSource } from "../core/card-reread.ts";
import type { LinkMeta } from "./host.ts";

export interface RereadDeps {
  card(id: string): Promise<CardContent | null>;
  fetchMeta(url: string): Promise<LinkMeta | null>;
  /** 向 Exa 要內文，最多 maxCharacters 字。 */
  exa: ((url: string, maxCharacters?: number) => Promise<ExaOutcome>) | null;
  rule(domain: string, now: number): DomainRule;
  exaPaused(now: number): boolean;
  /** 記下 Exa 的狀態（0 正常；金鑰失效或額度用完時暫停），和收件時相同。 */
  exaStatus(status: number): void;
  meter(metric: string, n: number): void;
  clock(): number;
}

const clip = (text: string): { text: string; truncated?: true } =>
  text.length > MAX_REREAD_TEXT ? { text: text.slice(0, MAX_REREAD_TEXT), truncated: true } : { text };

const problemText = (p: NonNullable<LinkMeta["problem"]> | { kind: string; status?: number | null }): string =>
  [p.kind, p.status ? String(p.status) : ""].filter(Boolean).join(" ");

/** 重抓一個網址：網站 → 讀不到時 Exa → YouTube 字幕、Threads 全文向 Exa 補讀。 */
export async function rereadLink(deps: RereadDeps, url: string): Promise<RereadSource> {
  const now = deps.clock();
  const site = domainHost(url);
  const rule = site ? deps.rule(site, now) : { kind: "fetch" as const };
  let meta: LinkMeta | null = null;
  let problem: string | null = null;
  let via: RereadSource["via"] = "site";
  if (rule.kind === "blocked") {
    problem = `blocked ${rule.status ?? ""}`.trim();
  } else {
    meta = rule.kind === "handler" ? await rule.handler(url) : await deps.fetchMeta(url);
    if (meta?.problem) problem = problemText(meta.problem);
  }
  const canExa = (): boolean => Boolean(deps.exa) && !deps.exaPaused(now);
  if (problem && !meta?.problem?.item && canExa()) {
    const exa = await deps.exa!(url, MAX_REREAD_TEXT);
    deps.meter("exa_pages", 1);
    if (exa.ok) {
      meta = exa.meta;
      problem = null;
      via = "exa";
      deps.exaStatus(0);
    } else {
      deps.exaStatus(exa.status);
    }
  }
  // 補讀：YouTube 字幕、Threads 全文（和收件時相同的判斷），以及網頁正文被截在 MAX_ARTICLE_TEXT 的長文章。
  // 收件時這些只取前 12,000 字（MAX_READ_TEXT）給分類模型；這裡要的是完整原文，所以向 Exa 要 MAX_REREAD_TEXT 字。
  let extra: RereadSource["extra"];
  const target = !problem && canExa() ? exaExtraTarget(url, meta) : null;
  const longArticle = !target && !problem && via === "site" && String(meta?.body ?? "").length >= MAX_ARTICLE_TEXT - 100 && canExa();
  if (meta && (target || longArticle)) {
    const exa = await deps.exa!(target?.url ?? url, MAX_REREAD_TEXT);
    deps.meter("exa_pages", 1);
    if (exa.ok) {
      const full = String(exa.meta.body ?? "").trim();
      if (target) {
        const merged = withExaText(meta, exa.meta, target.kind);
        if (merged !== meta) {
          meta = target.kind === "youtube" ? { ...merged, transcript: full }
            : { ...merged, description: parseExaThreads(full).body || merged.description };
          extra = target.kind;
        }
      } else if (full.length > String(meta.body ?? "").length) {
        meta = { ...meta, body: full };
        extra = "article";
      }
      deps.exaStatus(0);
    } else {
      deps.exaStatus(exa.status);
    }
  }
  const text = metaLines(meta).join("\n");
  if (!text) return { url, via: "none", text: "", problem: problem ?? "no_content" };
  return { url, via, ...(extra ? { extra } : {}), ...clip(text), ...(problem ? { problem } : {}) };
}

/** 讀卡片並重抓它的網址；卡片不存在或在垃圾桶時回 null。網址一個一個抓（Workers 的 subrequest 有上限）。 */
export async function rereadCard(deps: RereadDeps, id: string, from = 0): Promise<CardReread | null> {
  const card = await deps.card(id);
  if (!card) return null;
  const { toggles, ...rest } = card;
  const urls = card.urls.filter((u) => /^https?:\/\//iu.test(u));
  const sources: RereadSource[] = [];
  const end = from + MAX_REREAD_URLS;
  for (const url of urls.slice(from, end)) sources.push(await rereadLink(deps, url));
  const skipped = urls.slice(end);
  return { ...rest, transcripts: toggles, sources, skipped, ...(skipped.length ? { nextFrom: end } : {}) };
}
