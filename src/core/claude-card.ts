// 管理畫面「用量」分頁的「Claude 本月花費」與「其他服務」卡片：把用量整理成要顯示的列（#123）。
// 數字和 /usage 的「Claude 明細」同一份（ClassifyUsage），這裡只決定怎麼排；總額由畫面的進度條顯示，不重複寫。
import { PROVIDER_LABEL } from "./openai-config.ts";
import { aiSpend, amount, CLAUDE_KINDS, type ClassifyUsage, EXA_FREE_USD, EXA_PAGE_USD, KIND_LABEL, percent } from "./usage.ts";

/** 一種用途的花費：share 是占本月總花費的百分比（橫條長度，0～100）。 */
export interface ClaudeSpendRow { label: string; value: string; share: number }
/** 提示快取明細的一列；沒有紀錄的欄位是「--」。 */
export interface ClaudeCacheRow { label: string; calls: string; hit: string; read: string; write: string; saved: string }

export interface ClaudeCard {
  /** 平常是「Claude」；有用 OpenAI 相容服務時是「AI」（#21），多列看圖、聯想詞與兩家的小計。 */
  name: string;
  providers: Array<{ label: string; value: string }>;
  /** 分類、整理、稽核三列固定都有，版面不因有沒有開功能而變。 */
  spend: ClaudeSpendRow[];
  /** 收合時看到的快取摘要，例如「命中 80%・省下 US$2.60」。 */
  cacheSummary: string;
  cacheRows: ClaudeCacheRow[];
  /** 到上限或沒開自動分類時的說明；平常是空字串。 */
  note: string;
  services: Array<{ label: string; value: string }>;
}

const NONE = "--";
const usd = (n: number): string => `US$${n.toFixed(2)}`;
const signed = (n: number): string => (n <= -0.005 ? `-$${Math.abs(n).toFixed(2)}` : `$${Math.max(n, 0).toFixed(2)}`);
const hitText = (hits: number, calls: number): string => (calls ? `${percent(hits, calls)}%` : NONE);

/** loaded 是 false 時（資料還沒載入）全部顯示「--」；classify 是 null 表示沒有開自動分類。 */
export function claudeCard(classify: ClassifyUsage | null, loaded = true): ClaudeCard {
  const kinds = CLAUDE_KINDS.map((k) => ({ key: k, label: KIND_LABEL[k] }));
  if (!classify) {
    return {
      name: "Claude", providers: [],
      spend: kinds.map(({ label }) => ({ label, value: NONE, share: 0 })),
      cacheSummary: NONE,
      cacheRows: [...kinds.map(({ label }) => label), "合計"].map((label) => ({ label, calls: NONE, hit: NONE, read: NONE, write: NONE, saved: NONE })),
      note: loaded ? "自動分類沒有開啟，沒有 Claude 費用。" : "",
      services: [{ label: "Exa 讀取網頁", value: NONE }, { label: "Gemini 看影片", value: NONE }],
    };
  }
  const { spendUsd, budgetUsd, hasFree, organizeUsd, auditUsd = 0, cache, cacheByKind, exaPages, geminiVideos } = classify;
  const amounts = { classify: Math.max(0, spendUsd - (organizeUsd ?? 0) - auditUsd), organize: organizeUsd, audit: auditUsd };
  const ai = aiSpend(classify);
  const rows = ai?.kinds ?? kinds.map(({ key, label }) => ({ label, usd: amounts[key] }));
  const byKind = kinds.map(({ key, label }) => ({ label, c: cacheByKind?.[key] }));
  const saved = cacheByKind ? byKind.reduce((sum, { c }) => sum + (c?.savedUsd ?? 0), 0) : null;
  const savedPart = saved === null || Math.abs(saved) < 0.005 ? "" : `・${saved > 0 ? "省下" : "多花"} ${usd(Math.abs(saved))}`;
  return {
    name: ai ? "AI" : "Claude",
    providers: ai ? [{ label: PROVIDER_LABEL.anthropic, value: usd(ai.claude) }, { label: PROVIDER_LABEL.openai, value: usd(ai.openai) }] : [],
    spend: rows.map(({ label, usd: value }) => {
      return value === undefined ? { label, value: "未開啟", share: 0 }
        : { label, value: usd(value), share: spendUsd > 0 ? Math.min(100, (value / spendUsd) * 100) : 0 };
    }),
    cacheSummary: !cache ? NONE : cache.calls ? `命中 ${hitText(cache.hits, cache.calls)}${savedPart}` : "本月還沒有呼叫",
    cacheRows: [
      ...byKind.map(({ label, c }) => (c
        ? { label, calls: String(c.calls), hit: hitText(c.hits, c.calls), read: amount(c.readTokens), write: amount(c.writeTokens), saved: signed(c.savedUsd) }
        : { label, calls: NONE, hit: NONE, read: NONE, write: NONE, saved: NONE })),
      { label: "合計", calls: cache ? String(cache.calls) : NONE, hit: cache ? hitText(cache.hits, cache.calls) : NONE,
        read: cache ? amount(cache.readTokens) : NONE,
        write: cacheByKind ? amount(byKind.reduce((sum, { c }) => sum + (c?.writeTokens ?? 0), 0)) : NONE,
        saved: saved === null ? NONE : signed(saved) },
    ],
    note: spendUsd < budgetUsd ? "" : hasFree ? "已到上限，本月改用免費模型分類" : "已到上限，本月停止自動分類",
    services: [
      { label: "Exa 讀取網頁", value: exaPages === undefined ? "未設定" : `${exaPages} 篇・${usd(exaPages * EXA_PAGE_USD)} / ${usd(EXA_FREE_USD)}` },
      { label: "Gemini 看影片", value: geminiVideos === undefined ? "未設定" : `${geminiVideos} 支・免費` },
    ],
  };
}
