// Cloudflare 免費方案用量：項目、上限、週期、80% 提醒與 95% 熔斷的文字（架構第 3 節「用量與熔斷」）。
// 上限查證：docs/research/platform-capabilities.md B1、B2、B6、B9（2026-11-30）。

import { type CommandButton, commandArgs, commandData } from "./command-buttons.ts";
import { formatLocal, offsetLabel, resetLabel, type TimeContext } from "./time.ts";
import { PROVIDER_LABEL } from "./openai-config.ts";

export type UsageGroup = "core" | "ai" | "media";
export type UsagePeriod = "day" | "month";
export type UsageLevel = "ok" | "warn" | "break";

/** 一個計量項目。 */
export interface UsageMetric {
  key: string;
  label: string;
  unit: string;
  limit: number;
  period: UsagePeriod;
  group: UsageGroup;
  estimated?: boolean;
  /** 用完只會讓那項服務暫停、不影響 Gleaner 的功能（例如 Log）：最多到「注意」，不熔斷、不暫停工作。 */
  warnOnly?: boolean;
}

/** 計量項目加上目前狀態。 */
export interface UsageRow extends UsageMetric {
  used: number;
  percent: number;
  level: UsageLevel;
  /** 這一列的數字是 Cloudflare 官方的（#332）：官方已到門檻、Gleaner 自己算的還沒到時才用。 */
  official?: true;
}

/** R2 的用量（VaultDO 計算）。 */
/** 卡片向量（#14，VaultDO.stats）：卡片數、已算向量的張數、今天（UTC）算向量用掉的 Neurons。 */
export interface VectorStats { cards: number; done: number; neuronsToday: number }

export interface R2Usage {
  puts: number;
  putLimit: number;
  storedBytes: number;
  storageLimit: number;
  paused?: string | null;
}

/** Claude 分類費用狀態。 */
/** 本月 Claude 呼叫的 prompt caching：呼叫次數、命中次數（有讀到快取）、從快取讀取的 tokens。 */
export interface CacheStats { calls: number; hits: number; readTokens: number }
/** 分類或整理其中一種 Claude 呼叫的快取（用量歷史）：寫入的 tokens 與省下的金額（負數是多花）。 */
export interface CacheKindStats { calls: number; hits: number; readTokens: number; writeTokens: number; savedUsd: number }
/**
 * organizeUsd：本月自動整理的花費（包含在 spendUsd 裡）；自動整理沒開時不給。
 * cacheByKind：本期各用途的快取，和花費同樣從換月日算起（從用量歷史算，2026-12-02 起記錄）。
 */
export interface ClassifyUsage {
  spendUsd: number; budgetUsd: number; hasFree: boolean; cache?: CacheStats; organizeUsd?: number;
  /** 本月 /audit 的花費（#14，包含在 spendUsd 裡）。 */
  auditUsd?: number;
  /** 下一次預算換月日「MM/DD」（#151 的換月日，#148 顯示在進度條旁）。 */
  resetLabel?: string;
  /** 本月向 Exa 讀了幾頁（被擋的網站 #140、YouTube 字幕與 Threads 全文 2026-12-07）；沒有設定 Exa 時沒有這個欄位。 */
  exaPages?: number;
  /** 本月 Gemini 看了幾支沒有字幕的 YouTube 影片（ADR 0009 Q53，只算成功的）；沒有設定 Gemini 時沒有這個欄位。 */
  geminiVideos?: number;
  cacheByKind?: Record<ClaudeKind, CacheKindStats>;
  /** 本月 OpenAI 相容服務各用途的花費（#21，包含在 spendUsd 裡）；沒有設定也沒花過時沒有這個欄位。 */
  openai?: Record<AiKind, number>;
}

/** Claude 呼叫的用途：分類、自動整理、標籤與分類稽核（/audit，#14）。 */
export type ClaudeKind = "classify" | "organize" | "audit";
export const CLAUDE_KINDS: readonly ClaudeKind[] = ["classify", "organize", "audit"];
export const KIND_LABEL: Record<ClaudeKind, string> = { classify: "分類", organize: "整理", audit: "稽核" };
/** 所有會花模型費用的用途（#21）：看圖與聯想詞只有 OpenAI 相容服務會花錢，預設的 Gemma 4 用免費額度。 */
export type AiKind = ClaudeKind | "vision" | "terms";
export const AI_KINDS: readonly AiKind[] = [...CLAUDE_KINDS, "vision", "terms"];
export const AI_KIND_LABEL: Record<AiKind, string> = { ...KIND_LABEL, vision: "看圖", terms: "聯想詞" };
export const isClaudeKind = (k: AiKind): k is ClaudeKind => (CLAUDE_KINDS as readonly string[]).includes(k);

/**
 * 只為用量歷史記錄的項目（2026-12-02 使用者要求）：每天一列，和 USAGE_METRICS 存在同一張 usage 表，不參與熔斷。
 * r2StoredMb 是快照（寫最後的值），其他累加。
 */
export const HISTORY_KEYS = {
  spend: (k: ClaudeKind) => `claude_${k}_usd`,
  openaiSpend: (k: AiKind) => `openai_${k}_usd`,
  calls: (k: ClaudeKind) => `cache_${k}_calls`,
  hits: (k: ClaudeKind) => `cache_${k}_hits`,
  read: (k: ClaudeKind) => `cache_${k}_read_tokens`,
  write: (k: ClaudeKind) => `cache_${k}_write_tokens`,
  saved: (k: ClaudeKind) => `cache_${k}_saved_usd`,
  r2Puts: "r2_puts",
  r2StoredMb: "r2_stored_mb",
  // 卡片向量（#14）用掉的 Neurons（也算在 ai_neurons 裡）。
  embedNeurons: "ai_embed_neurons",
  // setAlarm 的次數：定價頁說每次算 1 列寫入，官方用量的寫入列數看起來沒算（查證文件 B2），所以不加進 do_rows_written。
  alarms: "do_alarms_set",
} as const;
/**
 * 資料庫讀取依查詢分項（2026-12-08 使用者同意）：usage 表的項目名稱是這個前綴加上查詢文字（sqlFingerprint）。
 * 每種查詢在記憶體累積滿 SQL_READ_FLUSH 列才記一次，寫入量才不會跟著查詢次數變多；沒滿的部分在 Durable Object
 * 被回收時遺失，所以數字偏少，只用來找出讀最多的查詢。
 */
export const SQL_READ_PREFIX = "sql_read:";
export const SQL_READ_FLUSH = 2_000;
/** 查詢文字的上限（字元）：夠認出是哪個查詢就好。 */
const SQL_TEXT_MAX = 120;

/** 查詢文字正規化：空白合成一個、去掉頭尾，太長時截斷。參數不在文字裡，同一個查詢會合在一起。 */
export function sqlFingerprint(query: string): string {
  return query.replace(/\s+/gu, " ").trim().slice(0, SQL_TEXT_MAX);
}

/** usage 表保留的天數（約 13 個月，2026-12-02 使用者同意；之前是 62 天）。 */
export const HISTORY_RETENTION_DAYS = 400;
/** usage 表的一列：period 是 UTC 日期（YYYY-MM-DD）或年月（YYYY-MM，每月的項目）。 */
export interface UsageHistoryRow { period: string; metric: string; amount: number }

export const WARN_RATIO = 0.8;
export const BREAK_RATIO = 0.95;

/**
 * 計量的項目。group 決定到 95% 時暫停哪些工作：
 * core：資料庫與請求類，暫停補讀、自動分類、讀附件、進度條與匯出；ai：Workers AI，暫停補讀、自動分類與讀附件；
 * media：影片抽畫面，只停抽畫面。estimated：Gleaner 只能估算（例如執行時間、Neurons），文字標「約」。
 */
export const USAGE_METRICS: UsageMetric[] = [
  { key: "do_rows_read", label: "資料庫讀取", unit: "列", limit: 5_000_000, period: "day", group: "core" },
  { key: "do_rows_written", label: "資料庫寫入", unit: "列", limit: 100_000, period: "day", group: "core" },
  { key: "do_requests", label: "Durable Object 請求", unit: "次", limit: 100_000, period: "day", group: "core", estimated: true },
  { key: "do_duration", label: "Durable Object 執行時間", unit: "GB-s", limit: 13_000, period: "day", group: "core",
    estimated: true },
  { key: "worker_requests", label: "Worker 請求", unit: "次", limit: 100_000, period: "day", group: "core", estimated: true },
  // Workers Logs：2026-12-01 起免費方案每天 0.5 GB（依資料量；超過只暫停記錄、不收費、不影響 Worker），用 500 MB 估。
  // 舊的「每天 20 萬筆」項目（key: logs）不再使用；新項目換 key，避免同一天的筆數被當成 MB。
  { key: "log_mb", label: "Log 資料量", unit: "MB", limit: 500, period: "day", group: "core", estimated: true, warnOnly: true },
  { key: "ai_neurons", label: "Workers AI", unit: "Neurons", limit: 10_000, period: "day", group: "ai", estimated: true },
  { key: "media", label: "影片抽畫面", unit: "次", limit: 5_000, period: "month", group: "media", estimated: true },
];

/** 每組熔斷時暫停的工作（給通知與 /usage 用）。 */
export const PAUSED_WORK: Record<UsageGroup, string> = {
  core: "補讀、自動分類（含讀影片與圖片）、進度條更新、匯出到 Obsidian",
  ai: "補讀、自動分類（含讀影片與圖片）",
  media: "影片抽畫面（影片照常轉逐字稿）",
};

const DAY = 86_400;

/** 週期代號：每日用 UTC 日期，每月用 UTC 年月。 */
export function periodId(period: UsagePeriod, nowSeconds: number): string {
  const iso = new Date(nowSeconds * 1000).toISOString();
  return period === "month" ? iso.slice(0, 7) : iso.slice(0, 10);
}

/** 下一次重置的時間（秒）：每日是隔天 00:00 UTC，每月是下個月 1 日 00:00 UTC。 */
export function resetAt(period: UsagePeriod, nowSeconds: number): number {
  const d = new Date(nowSeconds * 1000);
  if (period === "month") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
  return (Math.floor(nowSeconds / DAY) + 1) * DAY;
}

/** 下一次重置時間的說明，依使用者的時區，例如「12/01 08:00（UTC+8）」。 */
export function resetText(period: UsagePeriod, at: TimeContext): string {
  return resetLabel(resetAt(period, at.now), at.timeZone);
}

export function usageLevel(used: number, limit: number): UsageLevel {
  if (used >= limit * BREAK_RATIO) return "break";
  if (used >= limit * WARN_RATIO) return "warn";
  return "ok";
}

const LEVEL_RANK: Record<string, number> = { ok: 0, warn: 1, break: 2 };
export const levelRank = (level: string): number => LEVEL_RANK[level] ?? 0;

export const percent = (used: number, limit: number): number => Math.floor((used / limit) * 100);

/** Exa 每頁的價格與免費方案每月的額度（官方價目，查證文件 G8）。 */
export const EXA_PAGE_USD = 0.001;
export const EXA_FREE_USD = 10;

export function amount(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(n >= 1_000_000 ? 0 : 1)} 萬`;
  return Math.round(n).toLocaleString("en-US");
}

/**
 * 每個項目的目前狀態。totals：{ key: 本週期用量 }；official：Cloudflare 官方當天的用量（#332）。
 * 任一邊到門檻就算到；平常顯示 Gleaner 自己的數字，只有官方的等級比較高時才換成官方的，畫面才說得出為什麼暫停。
 */
export function usageRows(totals: Record<string, number>, official: Partial<Record<string, number>> = {}): UsageRow[] {
  return USAGE_METRICS.map((m) => {
    const row = (used: number): UsageRow => {
      const level = usageLevel(used, m.limit);
      return { ...m, used, percent: percent(used, m.limit), level: m.warnOnly && level === "break" ? "warn" : level };
    };
    const own = row(totals[m.key] ?? 0);
    const theirs = row(official[m.key] ?? 0);
    return levelRank(theirs.level) > levelRank(own.level) ? { ...theirs, estimated: false, official: true } : own;
  });
}

/** 一邊的用量：占額度的百分比與等級。 */
export interface UsageShare { percent: number; level: UsageLevel }
/** 管理畫面並排的 Gleaner 估算與 Cloudflare 官方用量（#332）。at 是官方數字的讀取時間（當地），還沒讀到時為 null。 */
export interface OfficialView { at: string | null; items: Record<string, { own: UsageShare; official: UsageShare | null }> }

/** 項目名稱；官方的數字寫明來源，才不會和 Gleaner 自己的混在一起。 */
const OFFICIAL_LABEL = "Cloudflare 官方數字";
export const rowLabel = (row: Pick<UsageRow, "label" | "official">): string =>
  (row.official ? `${row.label}（${OFFICIAL_LABEL}）` : row.label);

/** 正在熔斷的組別。 */
export function breakGroups(rows: UsageRow[]): UsageGroup[] {
  return [...new Set(rows.filter((r) => r.level === "break").map((r) => r.group))];
}

/**
 * 熔斷狀態（InboxDO 與 VaultDO 共用，#51）。totals：兩個 Durable Object 本週期的用量合計。
 * coreUntil：資料庫類熔斷時暫停匯出到下一次每日重置（秒），沒有熔斷時為 0。
 */
export function breakState(totals: Record<string, number>, nowSeconds: number, official: Partial<Record<string, number>> = {}):
  { rows: UsageRow[]; groups: UsageGroup[]; coreUntil: number } {
  const rows = usageRows(totals, official);
  const groups = breakGroups(rows);
  return { rows, groups, coreUntil: groups.includes("core") ? resetAt("day", nowSeconds) : 0 };
}

/** VaultDO 暫停匯出的原因與恢復方式（通知、/status 與 /export 共用這一份，#51）；不認得的原因當成 storage。 */
export const R2_PAUSE: Record<string, { reason: string; resume: string }> = {
  puts: { reason: "本月 Worker 寫入 R2 的次數到了上限（10 萬次，免費額度的 10%）", resume: "下個月會自動恢復" },
  storage: { reason: "R2 上的檔案接近免費額度（8 GB，免費額度的 80%）", resume: "刪掉一些卡片或圖片後會自動恢復" },
};
const r2Pause = (reason: string): { reason: string; resume: string } => R2_PAUSE[reason] ?? R2_PAUSE.storage;

/** R2 到 Gleaner 自訂上限、暫停匯出的通知（由 InboxDO 送，#51）。 */
export function r2PauseNotice(reason: string): string {
  const p = r2Pause(reason);
  return `Gleaner 已暫停匯出卡片到 Obsidian：${p.reason}，避免超過 R2 免費額度。${p.resume}。傳 /usage 查看用量。`;
}

/** /status 與 /export 回覆裡的一行暫停說明。 */
export function r2PausedLine(reason: string): string {
  const p = r2Pause(reason);
  return `已暫停匯出：${p.reason}，${p.resume}。`;
}

/** 80% 提醒。 */
export function warnNotice(row: UsageRow, at: TimeContext): string {
  return `Gleaner 用量提醒：${rowLabel(row)}已用 ${row.percent}%（${row.estimated ? "約 " : ""}${amount(row.used)}／` +
    `${amount(row.limit)} ${row.unit}），${resetText(row.period, at)} 重置。傳 /usage 查看。`;
}

/** 95% 熔斷。 */
export function breakNotice(row: UsageRow, at: TimeContext): string {
  return `Gleaner 用量已達 ${row.percent}%（${row.label}${row.official ? `，${OFFICIAL_LABEL}` : ""}）。接下來只收件與回覆，暫停：${PAUSED_WORK[row.group]}。` +
    `${resetText(row.period, at)} 自動恢復。傳 /usage 查看。`;
}

/** 週期重置、熔斷解除。 */
export function recoverNotice(row: Pick<UsageRow, "label">): string {
  return `Gleaner 用量已重置：${row.label}恢復正常，暫停的工作已恢復。`;
}

/** /pause 的回覆；again：本來就在手動暫停中。 */
export function pauseText(at: TimeContext, again: boolean): string {
  return `${again ? "已經在手動暫停中" : "已手動暫停"}。接下來只收件與回覆，暫停：${PAUSED_WORK.core}。` +
    `正在處理的那幾筆會先做完。${resetText("day", at)} 自動恢復，傳 /resume 可以提早恢復。`;
}

/** /resume 的回覆。manual：原本有手動暫停；auto：用量到 95% 的自動暫停還在（手動解除不影響它）。 */
export function resumeText(at: TimeContext, { manual, auto }: { manual: boolean; auto: boolean }): string {
  if (auto) {
    return `${manual ? "已解除手動暫停，但" : "目前沒有手動暫停；"}用量已達 95%，自動暫停會繼續到 ${resetText("day", at)}。傳 /usage 查看。`;
  }
  return manual ? "已解除手動暫停，暫停的工作會接著做。" : "目前沒有手動暫停，所有工作照常。";
}

/** 手動暫停中的說明（/status、/usage）；資料庫類也自動熔斷時回 null，以自動熔斷的說明為準（/resume 解不開）。 */
function manualLine(rows: UsageRow[], at: TimeContext, manual: boolean): string | null {
  if (!manual || breakGroups(rows).includes("core")) return null;
  return `手動暫停中，暫停${PAUSED_WORK.core}，${resetText("day", at)} 恢復（傳 /resume 提早恢復）`;
}

/** 管理畫面「背景工作」那一列：manual 決定按鈕是「暫停」還是「恢復」。 */
export interface PauseView { manual: boolean; text: string }
export function pauseView(rows: UsageRow[], at: TimeContext, manual: boolean): PauseView {
  if (manual) return { manual, text: `手動暫停到 ${resetText("day", at)}` };
  const breaking = rows.filter((r) => r.level === "break");
  if (!breaking.length) return { manual, text: "照常進行" };
  const source = breaking.every((r) => r.official) ? OFFICIAL_LABEL : "用量";
  return { manual, text: `${source}到 95%，部分工作自動暫停中` };
}

/**
 * /status 最後的一行摘要：正常時寫最高的一項；熔斷或手動暫停時寫暫停了什麼。
 */
export function usageSummaryLine(rows: UsageRow[], at: TimeContext, manualPause = false): string {
  const manual = manualLine(rows, at, manualPause);
  if (manual) return `用量：${manual}・詳細：/usage`;
  const breaking = rows.filter((r) => r.level === "break").sort((a, b) => b.percent - a.percent);
  if (breaking.length) {
    const top = breaking[0];
    const groups = breakGroups(rows);
    return `用量：緊急模式（${top.label} ${top.percent}%${top.official ? `，${OFFICIAL_LABEL}` : ""}），暫停${groups.map((g) => PAUSED_WORK[g]).join("；")}，` +
      `${resetText(top.period, at)} 恢復・詳細：/usage`;
  }
  const top = [...rows].sort((a, b) => b.percent - a.percent)[0];
  const state = top.level === "warn" ? "注意" : "正常";
  return `用量：${state}（最高 ${rowLabel(top)} ${top.percent}%）・詳細：/usage`;
}

const MARK: Record<UsageLevel, string> = { ok: "", warn: "（注意）", break: "（已熔斷）" };

/** 明細的一項：行首一條進度條，再寫百分比與用量（#148：手機上一行放得下，數字用「萬」縮短）。 */
function metricLine(r: UsageRow): string {
  return `${barCells(r.percent)} ${rowLabel(r)} ${r.percent}%（${r.estimated ? "約 " : ""}${amount(r.used)}／${amount(r.limit)} ${r.unit}）`
    + MARK[r.level];
}

/** R2：Gleaner 自訂的上限（寫入次數、儲存空間），由 VaultDO 計算；讀取次數在電腦與手機端，Gleaner 看不到。 */
function r2Lines(vault: { usage?: R2Usage | null } | null, vaultMissing = false): string[] {
  // 取不到匯出服務（VaultDO 沒回應）和沒有開啟匯出分開說（#148）。
  if (!vault?.usage) return [vaultMissing ? "R2：暫時取不到匯出服務的用量" : "R2：沒有開啟匯出"];
  const u = vault.usage;
  const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
  const puts = percent(u.puts, u.putLimit);
  const stored = percent(u.storedBytes, u.storageLimit);
  const lines = [
    `${barCells(puts)} R2 寫入 ${puts}%（Gleaner 自訂上限：${amount(u.puts)}／${amount(u.putLimit)} 次）`,
    `${barCells(stored)} R2 儲存 ${stored}%（Gleaner 自訂上限：約 ${size(u.storedBytes)}／${size(u.storageLimit)}）`,
    "R2 讀取：Gleaner 看不到（電腦與手機同步時讀取，免費額度每月 1,000 萬次）",
  ];
  if (u.paused) lines.push("R2：已暫停匯出（到了 Gleaner 自訂上限）");
  return lines;
}

/** 卡片向量（#14）：已算向量的卡片數與今天算向量用掉的 Neurons（已算在 Workers AI 裡）。 */
function vectorLines(vault: { vectors?: VectorStats | null } | null): string[] {
  const v = vault?.vectors;
  if (!v) return [];
  const neurons = v.neuronsToday > 0 ? `；今天約 ${amount(v.neuronsToday)} Neurons（已算在 Workers AI 裡）` : "";
  return [`卡片向量：已算 ${amount(v.done)}／${amount(v.cards)} 張${neurons}`];
}

/** 各用途的花費與兩家的小計（#21）；沒有用 OpenAI 相容服務時為 null，畫面照只有 Claude 時的樣子。 */
export function aiSpend(classify: ClassifyUsage): { kinds: Array<{ key: AiKind; label: string; usd: number | undefined }>;
  claude: number; openai: number } | null {
  const { openai, spendUsd, organizeUsd, auditUsd = 0 } = classify;
  if (!openai) return null;
  // organizeUsd 是 undefined 表示沒開自動整理；分類是總額扣掉其他用途。
  const usd: Record<AiKind, number | undefined> = { organize: organizeUsd, audit: auditUsd, vision: openai.vision, terms: openai.terms,
    classify: Math.max(0, spendUsd - (organizeUsd ?? 0) - auditUsd - openai.vision - openai.terms) };
  const total = AI_KINDS.reduce((n, k) => n + openai[k], 0);
  return { kinds: AI_KINDS.map((key) => ({ key, label: AI_KIND_LABEL[key], usd: usd[key] })), claude: Math.max(0, spendUsd - total), openai: total };
}

/** Claude 分類費用：Gleaner 自訂的每月上限（GLEANER_MONTHLY_BUDGET_USD），到上限後改用免費模型或停止分類。 */
function classifyLines(classify: ClassifyUsage | null): string[] {
  if (!classify) return [];
  const { spendUsd, budgetUsd, hasFree } = classify;
  const ai = aiSpend(classify);
  if (ai) {
    const kinds = ai.kinds.filter((k) => k.usd !== undefined).map((k) => `${k.label} US$${k.usd!.toFixed(2)}`).join("、");
    return [`AI 費用（Gleaner 自訂上限）：約 US$${spendUsd.toFixed(2)}／US$${budgetUsd}（${percent(spendUsd, budgetUsd)}%），其中${kinds}`,
      `Claude US$${ai.claude.toFixed(2)}、${PROVIDER_LABEL.openai} US$${ai.openai.toFixed(2)}`,
      ...cacheLines(classify.cache, classify.cacheByKind),
      ...(spendUsd < budgetUsd ? [] : [hasFree ? "AI 預算：已到上限，本月改用免費模型分類" : "AI 預算：已到上限，本月停止自動分類"])];
  }
  const organize = classify.organizeUsd;
  const audit = classify.auditUsd ?? 0;
  const total = `約 US$${spendUsd.toFixed(2)}／US$${budgetUsd}（${percent(spendUsd, budgetUsd)}%）`;
  // 自動整理、/audit 和分類共用每月上限（ADR 0005、#14），分開列出各花多少。
  const parts = [`分類 US$${(spendUsd - (organize ?? 0) - audit).toFixed(2)}`,
    ...(organize === undefined ? [] : [`整理 US$${organize.toFixed(2)}`]), ...(audit > 0 ? [`稽核 US$${audit.toFixed(2)}`] : [])];
  const line = parts.length === 1
    ? `Claude 分類費用（Gleaner 自訂上限）：${total}`
    : `Claude 費用（${organize === undefined ? "" : "分類＋自動整理，"}Gleaner 自訂上限）：${total}，其中${parts.join("、")}`;
  const lines = [line, ...cacheLines(classify.cache, classify.cacheByKind)];
  if (spendUsd < budgetUsd) return lines;
  return [...lines, hasFree ? "Claude：已到上限，本月改用免費模型分類" : "Claude：已到上限，本月停止自動分類"];
}

/** Claude 呼叫的 1 小時 prompt caching 命中情況（階段 e 第 3 步，ADR 0005）：本月合計，再分開列出分類與整理。 */
function cacheLines(cache: CacheStats | undefined, byKind: Record<ClaudeKind, CacheKindStats> | undefined): string[] {
  if (!cache) return [];
  if (!cache.calls) return ["Claude 提示快取：本月還沒有 Claude 呼叫"];
  const kinds = CLAUDE_KINDS.filter((k) => byKind?.[k].calls).map((k) => `・${KIND_LABEL[k]}：${cacheKindText(byKind![k])}`);
  return [`Claude 提示快取：本月 ${cache.calls} 次呼叫，命中 ${cache.hits} 次（${percent(cache.hits, cache.calls)}%），讀取 ${amount(cache.readTokens)} tokens`,
    ...kinds];
}

/** 省下（負數是多花）的金額；不到半美分不寫。 */
function savedText(usd: number): string {
  return Math.abs(usd) < 0.005 ? "" : `${usd > 0 ? "省下" : "多花"}約 US$${Math.abs(usd).toFixed(2)}`;
}

/** 一種用途的快取：呼叫、命中、讀取與寫入的 tokens、省下（或多花）的金額。 */
function cacheKindText(c: CacheKindStats): string {
  const saved = savedText(c.savedUsd);
  return `${c.calls} 次呼叫，命中 ${c.hits} 次（${percent(c.hits, c.calls)}%），讀取 ${amount(c.readTokens)}、寫入 ${amount(c.writeTokens)} tokens` +
    (saved ? `，${saved}` : "");
}

/** /usage 各畫面的輸入：Cloudflare 各項、R2（VaultDO）、Claude 費用（沒開自動分類時為 null）與時區。 */
export interface UsageInput {
  rows: UsageRow[];
  vault: { usage?: R2Usage | null; vectors?: VectorStats | null } | null;
  /** 有開匯出、但這次沒取到 VaultDO 的用量（#148）。 */
  vaultMissing?: boolean;
  classify?: ClassifyUsage | null;
  /** 使用者手動暫停中（/pause）。 */
  manualPause?: boolean;
  at: TimeContext;
}

/** 摘要永遠列出用量最高的幾項（#148，2026-12-03 使用者決定；之前只列 50% 以上，平常看不到進度條）。 */
export const SUMMARY_TOP = 3;

/** 進度條的格子：10 格，每 10% 一格，和 /backfill、/export 一樣用 █（#148 統一）。 */
function barCells(pct: number): string {
  const filled = Math.min(10, Math.max(0, Math.floor(pct / 10)));
  return `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
}

/** 文字進度條加百分比，例如「████░░░░░░ 41%」。 */
export function usageBar(pct: number): string {
  return `${barCells(pct)} ${pct}%`;
}

/** 「本月 Claude ██░░… 12%（$12.3／$100，12/20 換月）」：摘要與 Claude 明細共用（#148）。money 是金額的寫法。 */
function claudeBudgetLine(classify: ClassifyUsage, money: (usd: number) => string): string {
  const { spendUsd, budgetUsd, resetLabel } = classify;
  return `本月 ${classify.openai ? "AI" : "Claude"} ${usageBar(percent(spendUsd, budgetUsd))}（$${money(spendUsd)}／$${budgetUsd}${resetLabel ? `，${resetLabel} 換月` : ""}）`;
}

/** 摘要裡的金額：10 美元以下寫到分，以上寫到 0.1，整數不寫小數。 */
function dollars(usd: number): string {
  if (usd < 10) return usd.toFixed(2);
  return usd.toFixed(1).replace(/\.0$/u, "");
}

/** 整體狀態一行：正常、注意（有額度到 80%）、手動暫停或緊急模式（暫停了什麼、何時恢復）。 */
function stateLine(rows: UsageRow[], at: TimeContext, manualPause: boolean): string {
  const manual = manualLine(rows, at, manualPause);
  if (manual) return `狀態：${manual}`;
  const breaking = rows.filter((r) => r.level === "break").sort((a, b) => b.percent - a.percent);
  if (breaking.length) {
    return `狀態：緊急模式，只收件與回覆；暫停${breakGroups(rows).map((g) => PAUSED_WORK[g]).join("；")}，` +
      `${resetText(breaking[0].period, at)} 恢復`;
  }
  if (rows.some((r) => r.level === "warn")) return "狀態：注意，有額度用到 80% 以上（到 95% 會自動暫停非必要工作）";
  return "狀態：正常，所有工作照常";
}

/**
 * /usage 第一頁：摘要（#116）。一行整體狀態；永遠列出用量最高的 SUMMARY_TOP 項（加進度條，高的在前，含 R2 的自訂上限，#148），
 * 其餘收成一行；一行本月 Claude（進度條與換月日）。明細與歷史放在回覆下方的按鈕。
 */
export function usageSummaryText({ rows, vault, vaultMissing = false, classify = null, manualPause = false, at }: UsageInput): string {
  const items = rows.map((r) => ({ label: rowLabel(r), percent: r.percent, mark: MARK[r.level] }));
  const r2 = vault?.usage;
  if (r2) {
    items.push({ label: "R2 寫入", percent: percent(r2.puts, r2.putLimit), mark: "" },
      { label: "R2 儲存", percent: percent(r2.storedBytes, r2.storageLimit), mark: "" });
  }
  const sorted = [...items].sort((a, b) => b.percent - a.percent);
  const top = sorted.slice(0, SUMMARY_TOP);
  const rest = sorted.slice(SUMMARY_TOP);
  const lines = ["Gleaner 用量摘要", stateLine(rows, at, manualPause)];
  if (r2?.paused) lines.push("已暫停匯出到 Obsidian（R2 到了 Gleaner 自訂上限）");
  if (vaultMissing) lines.push("（這次沒取到匯出服務的用量，R2 沒有列入）");
  lines.push("", ...top.map((i) => `${i.label} ${usageBar(i.percent)}${i.mark}`));
  if (rest.length) lines.push(`其餘 ${rest.length} 項最高 ${rest[0].percent}%`);
  if (classify) {
    const { spendUsd, budgetUsd, hasFree } = classify;
    const over = spendUsd >= budgetUsd ? `（已到上限，${hasFree ? "本月改用免費模型分類" : "本月停止自動分類"}）` : "";
    lines.push("", `${claudeBudgetLine(classify, dollars)}${over}`);
  }
  lines.push("", "明細與歷史：按下面的按鈕");
  return lines.join("\n");
}

/** /usage 的「Cloudflare 明細」：每日與每月的每一項、R2 與整體狀態（#116 之前的 /usage 第一頁，去掉 Claude）。 */
export function usageCloudflareText({ rows, vault, vaultMissing = false, manualPause = false, at }: UsageInput): string {
  const daily = rows.filter((r) => r.period === "day").map(metricLine);
  const monthly = rows.filter((r) => r.period === "month").map(metricLine);
  const groups = breakGroups(rows);
  const state = manualLine(rows, at, manualPause) ?? (groups.length
    ? `緊急模式：只收件與回覆，暫停${groups.map((g) => PAUSED_WORK[g]).join("；")}`
    : "正常：所有工作照常");
  return [
    "Cloudflare 用量明細",
    "（Cloudflare 免費方案；標「約」的是估算，用到 80% 提醒、95% 自動暫停非必要工作）",
    "",
    `每日（下次重置：${resetText("day", at)}）`,
    ...daily,
    "",
    `每月（下次重置：${resetText("month", at)}）`,
    ...monthly,
    ...r2Lines(vault, vaultMissing),
    ...vectorLines(vault),
    "",
    `狀態：${state}`,
  ].join("\n");
}

/** /usage 的「Claude 明細」：本月費用（分類與自動整理）、自訂上限與提示快取（#116）。 */
export function usageClaudeText({ classify = null }: UsageInput): string {
  if (!classify) return "Claude 用量明細\n自動分類沒有開啟，沒有 Claude 費用。";
  // Exa（#140）。
  const exa = classify.exaPages === undefined ? []
    : [`Exa（讀不到的網站、YouTube 字幕、Threads 全文）：本月 ${classify.exaPages} 篇，約 US$${(classify.exaPages * EXA_PAGE_USD).toFixed(3)}（免費方案每月 US$${EXA_FREE_USD}）`];
  // Gemini（ADR 0009 Q53）：用免費層，不花錢；每天的次數上限依模型而定（查證文件 G14）。
  const gemini = classify.geminiVideos === undefined ? []
    : [`Gemini 看影片（沒有字幕的 YouTube）：本月 ${classify.geminiVideos} 支（免費層）`];
  return [classify.openai ? "AI 用量明細" : "Claude 用量明細", claudeBudgetLine(classify, (usd) => usd.toFixed(2)), ...classifyLines(classify), ...exa, ...gemini]
    .join("\n");
}

/**
 * /usage 的參數：沒有是摘要；「cloudflare」「claude」看明細（#116）；「history」（別名「歷史」）看歷史；
 * 年月（2026-11）或 UTC 日期（2026-11-30）看那段期間的明細；看不懂的照摘要。
 */
export type UsageQuery = { kind: "now" } | { kind: "cloudflare" } | { kind: "claude" } | { kind: "history" }
  | { kind: "detail"; period: string };

export function usageQuery(text: string): UsageQuery {
  // 參數英文為主、大小寫不拘，「歷史」是別名（#117）。
  const arg = commandArgs(text)[0] ?? "";
  if (arg === "歷史" || arg === "history") return { kind: "history" };
  if (arg === "cloudflare" || arg === "claude") return { kind: arg };
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/u.exec(arg);
  if (!m) return { kind: "now" };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  const valid = mo >= 1 && mo <= 12 && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
  return valid ? { kind: "detail", period: arg } : { kind: "now" };
}

/** 兩個 Durable Object 的用量歷史相加（同一週期、同一項目合成一列）。 */
export function mergeHistory(...lists: UsageHistoryRow[][]): UsageHistoryRow[] {
  const map = new Map<string, UsageHistoryRow>();
  for (const list of lists) {
    for (const r of list) {
      const key = `${r.period} ${r.metric}`;
      const prev = map.get(key);
      if (prev) prev.amount += r.amount;
      else map.set(key, { ...r });
    }
  }
  return [...map.values()];
}

const DAILY_METRICS = USAGE_METRICS.filter((m) => m.period === "day");

/** 一段期間（年月或日期）的彙總：累加項目的合計、每日上限項目的最高單日、R2 儲存的最後一筆快照。 */
interface PeriodSummary {
  any: boolean;
  totals: Record<string, number>;
  peaks: Record<string, { day: string; amount: number }>;
  stored: { day: string; mb: number } | null;
}

function summarize(rows: UsageHistoryRow[], period: string): PeriodSummary {
  const out: PeriodSummary = { any: false, totals: {}, peaks: {}, stored: null };
  const daily = new Set(DAILY_METRICS.map((m) => m.key));
  for (const r of rows) {
    if (r.period !== period && !r.period.startsWith(`${period}-`)) continue;
    out.any = true;
    if (r.metric === HISTORY_KEYS.r2StoredMb) {
      if (!out.stored || r.period > out.stored.day) out.stored = { day: r.period, mb: r.amount };
      continue;
    }
    out.totals[r.metric] = (out.totals[r.metric] ?? 0) + r.amount;
    const peak = out.peaks[r.metric];
    if (daily.has(r.metric) && r.period.length === 10 && (!peak || r.amount > peak.amount)) {
      out.peaks[r.metric] = { day: r.period, amount: r.amount };
    }
  }
  return out;
}

/** 彙總裡一種用途的快取。 */
function cacheOf(totals: Record<string, number>, k: ClaudeKind): CacheKindStats {
  const v = (key: string) => totals[key] ?? 0;
  return { calls: v(HISTORY_KEYS.calls(k)), hits: v(HISTORY_KEYS.hits(k)), readTokens: v(HISTORY_KEYS.read(k)),
    writeTokens: v(HISTORY_KEYS.write(k)), savedUsd: v(HISTORY_KEYS.saved(k)) };
}

/** 一段期間的 Claude 花費與快取（分類加整理）。 */
function claudeOf(totals: Record<string, number>) {
  const spend = Object.fromEntries(CLAUDE_KINDS.map((k) => [k, totals[HISTORY_KEYS.spend(k)] ?? 0])) as Record<ClaudeKind, number>;
  const cache = Object.fromEntries(CLAUDE_KINDS.map((k) => [k, cacheOf(totals, k)])) as Record<ClaudeKind, CacheKindStats>;
  const sum = (f: (k: ClaudeKind) => number) => CLAUDE_KINDS.reduce((n, k) => n + f(k), 0);
  const openaiUsd = AI_KINDS.reduce((n, k) => n + (totals[HISTORY_KEYS.openaiSpend(k)] ?? 0), 0);
  return { spend, cache, openaiUsd, total: sum((k) => spend[k]), calls: sum((k) => cache[k].calls), hits: sum((k) => cache[k].hits),
    saved: sum((k) => cache[k].savedUsd) };
}

/** 占每日免費額度最高的一項（看最高單日）。 */
function topDaily(s: PeriodSummary): { label: string; pct: number; day: string } | null {
  let top: { label: string; pct: number; day: string; ratio: number } | null = null;
  for (const m of DAILY_METRICS) {
    const peak = s.peaks[m.key];
    if (!peak) continue;
    const ratio = peak.amount / m.limit;
    if (!top || ratio > top.ratio) top = { label: m.label, pct: percent(peak.amount, m.limit), day: peak.day, ratio };
  }
  return top;
}

const dayLabel = (day: string): string => `${day.slice(5, 7)}/${day.slice(8, 10)}`;
const mb = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)} GB` : `${n.toFixed(1)} MB`);

/** 摘要一行裡的 Claude 部分：花費、快取命中（月份另寫省下的金額）。 */
function claudeParts(s: PeriodSummary, withSaved: boolean): string[] {
  const c = claudeOf(s.totals);
  const parts: string[] = [];
  if (c.total > 0 || c.calls > 0) parts.push(`Claude US$${c.total.toFixed(2)}`);
  if (c.openaiUsd > 0) parts.push(`${PROVIDER_LABEL.openai} US$${c.openaiUsd.toFixed(2)}`);
  if (c.calls > 0) {
    const saved = withSaved ? savedText(c.saved) : "";
    parts.push(`快取命中 ${c.hits}／${c.calls} 次${saved ? `、${saved}` : ""}`);
  }
  return parts;
}

/** 管理畫面（#52）圖表的一點：一天（YYYY-MM-DD）或一個月（YYYY-MM）。top 是占每日免費額度最高的一項（月份看最高單日）。 */
export interface UsagePoint {
  period: string;
  top: { label: string; pct: number } | null;
  /** 這段期間各項每日上限項目的百分比（月份是最高單日）。 */
  daily: Record<string, number>;
  claudeUsd: Record<ClaudeKind, number>;
  /** OpenAI 相容服務的花費（#21）；沒花過時沒有這個欄位。 */
  openaiUsd?: number;
  cacheCalls: number;
  cacheHits: number;
}

/** 管理畫面（#52）的用量歷史：最近 days 天（舊到新）與最近 12 個月（舊到新），算法和 /usage history 相同。 */
export function usageSeries(rows: UsageHistoryRow[], nowSeconds: number, days = 30): { days: UsagePoint[]; months: UsagePoint[] } {
  const point = (period: string): UsagePoint => {
    const s = summarize(rows, period);
    const top = topDaily(s);
    const c = claudeOf(s.totals);
    return { period, top: top ? { label: top.label, pct: top.pct } : null,
      daily: Object.fromEntries(DAILY_METRICS.filter((m) => s.peaks[m.key]).map((m) => [m.key, percent(s.peaks[m.key].amount, m.limit)])),
      claudeUsd: c.spend, ...(c.openaiUsd > 0 ? { openaiUsd: c.openaiUsd } : {}), cacheCalls: c.calls, cacheHits: c.hits };
  };
  const d = new Date(nowSeconds * 1000);
  return {
    days: Array.from({ length: days }, (_, i) => point(periodId("day", nowSeconds - (days - 1 - i) * DAY))),
    months: Array.from({ length: 12 }, (_, i) =>
      point(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (11 - i), 1)).toISOString().slice(0, 7))),
  };
}

/**
 * /usage 歷史：最近 7 天每天一行、最近 12 個月每月一行（日期是 UTC，和 Cloudflare 免費額度同時換日）。
 * rows：兩個 Durable Object 合計的用量歷史。
 */
export function usageHistoryText({ rows, at, vaultMissing = false }: {
  rows: UsageHistoryRow[]; at: TimeContext; vaultMissing?: boolean;
}): string {
  const today = periodId("day", at.now);
  // UTC 換日是使用者時區的幾點（依 GLEANER_TIMEZONE，不寫死台灣時間，#139）。
  const midnight = Math.floor(at.now / DAY) * DAY;
  const rollover = `${formatLocal(midnight, at.timeZone).slice(11, 16)}（${offsetLabel(midnight, at.timeZone)}）`;
  const lines = ["Gleaner 用量歷史",
    `（日期是 UTC，當地時間每天 ${rollover}換日；用量保留 ${HISTORY_RETENTION_DAYS} 天。「最高」是占每日免費額度最高的一項）`];
  if (vaultMissing) lines.push("（這次沒取到匯出服務的用量，數字可能偏少）");
  lines.push("", "最近 7 天");
  for (let i = 0; i < 7; i++) {
    const day = periodId("day", at.now - i * DAY);
    const s = summarize(rows, day);
    const label = `${dayLabel(day)}${day === today ? "（今天）" : ""}`;
    const top = topDaily(s);
    const parts = [...(top ? [`最高 ${top.label} ${top.pct}%`] : []), ...claudeParts(s, false)];
    lines.push(`${label}：${s.any && parts.length ? parts.join("・") : "沒有紀錄"}`);
  }
  lines.push("", "最近 12 個月");
  const d = new Date(at.now * 1000);
  let months = 0;
  for (let i = 0; i < 12; i++) {
    const month = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7);
    const s = summarize(rows, month);
    if (!s.any) continue;
    months++;
    const top = topDaily(s);
    const parts = [...(top ? [`最高單日 ${top.label} ${top.pct}%（${dayLabel(top.day)}）`] : []), ...claudeParts(s, true)];
    lines.push(`${month}：${parts.length ? parts.join("・") : "只有 R2 或抽畫面的紀錄"}`);
  }
  if (!months) lines.push("還沒有紀錄");
  const lastMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  lines.push("", `完整明細：/usage ${lastMonth}（某個月）、/usage ${today}（某一天）`);
  return lines.join("\n");
}

/**
 * /usage 年月或日期：/usage 列出的每一項。年月時每日上限的項目寫合計與最高單日；日期時寫當天的用量與百分比。
 */
export function usageDetailText({ rows, period, vaultMissing = false }: {
  rows: UsageHistoryRow[]; period: string; vaultMissing?: boolean;
}): string {
  const isDay = period.length === 10;
  const head = `Gleaner 用量明細：${period}（UTC）`;
  const s = summarize(rows, period);
  if (!s.any) return `${head}\n沒有這段期間的紀錄（用量歷史保留 ${HISTORY_RETENTION_DAYS} 天）`;
  const lines = [head, "（標「約」的是估算）"];
  if (vaultMissing) lines.push("（這次沒取到匯出服務的用量，數字可能偏少）");
  if (isDay) {
    lines.push("", "每日上限的項目", ...usageRows(s.totals).filter((r) => r.period === "day").map(metricLine));
  } else {
    lines.push("", "每日上限的項目（合計；最高單日）", ...DAILY_METRICS.map((m) => {
      const peak = s.peaks[m.key];
      if (!peak) return `${m.label}：沒有紀錄`;
      const est = m.estimated ? "約 " : "";
      return `${m.label}：合計 ${est}${amount(s.totals[m.key] ?? 0)} ${m.unit}；最高單日 ${est}${amount(peak.amount)} ${m.unit}` +
        `（${percent(peak.amount, m.limit)}%，${dayLabel(peak.day)}）`;
    }));
    lines.push("", "每月上限的項目", ...usageRows(s.totals).filter((r) => r.period === "month").map(metricLine));
  }
  lines.push(...sqlReadLines(s.totals));
  lines.push("", `R2 寫入：${amount(s.totals[HISTORY_KEYS.r2Puts] ?? 0)} 次`);
  // 卡片向量（#14）：Workers AI 的 Neurons 裡有多少是算向量用的。
  const embed = s.totals[HISTORY_KEYS.embedNeurons] ?? 0;
  if (embed > 0) lines.push(`卡片向量：約 ${amount(embed)} Neurons（已算在 Workers AI 裡）`);
  if (s.stored) lines.push(`R2 儲存：約 ${mb(s.stored.mb)}（${dayLabel(s.stored.day)} 的紀錄）`);
  const c = claudeOf(s.totals);
  if (c.total > 0 || c.calls > 0) {
    const audit = c.spend.audit > 0 ? `、稽核 US$${c.spend.audit.toFixed(2)}` : "";
    lines.push("", `Claude 費用：約 US$${c.total.toFixed(2)}（分類 US$${c.spend.classify.toFixed(2)}、整理 US$${c.spend.organize.toFixed(2)}${audit}）`);
    for (const k of CLAUDE_KINDS) if (c.cache[k].calls) lines.push(`提示快取（${KIND_LABEL[k]}）：${cacheKindText(c.cache[k])}`);
  }
  if (c.openaiUsd > 0) {
    const kinds = AI_KINDS.map((k) => ({ k, usd: s.totals[HISTORY_KEYS.openaiSpend(k)] ?? 0 })).filter(({ usd }) => usd > 0)
      .map(({ k, usd }) => `${AI_KIND_LABEL[k]} US$${usd.toFixed(2)}`).join("、");
    lines.push("", `${PROVIDER_LABEL.openai}費用：約 US$${c.openaiUsd.toFixed(2)}（${kinds}）`);
  }
  return lines.join("\n");
}

/** 讀取最多的 5 種查詢（列數、占這段期間資料庫讀取的百分比）；沒有紀錄時不列。 */
function sqlReadLines(totals: Record<string, number>): string[] {
  const top = Object.entries(totals).filter(([k]) => k.startsWith(SQL_READ_PREFIX))
    .sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (!top.length) return [];
  const all = totals.do_rows_read ?? 0;
  return ["", `讀取最多的查詢（每種累積滿 ${SQL_READ_FLUSH.toLocaleString("en-US")} 列才記一次，數字偏少）`,
    ...top.map(([k, n], i) => `${i + 1}. ${amount(n)} 列${all > 0 ? `（${percent(n, all)}%）` : ""}：${k.slice(SQL_READ_PREFIX.length)}`)];
}

/** 按鈕切換的月份數（#117：最近 3 個月，含本月）。 */
export const USAGE_BUTTON_MONTHS = 3;

/**
 * /usage 回覆下方的按鈕（#117、#116）：「摘要」「歷史」、「Cloudflare 明細」「Claude 明細」、最近 3 個月各一列，
 * 一列最多 3 個，按鈕太窄時 Telegram 會截掉文字；不列目前這個畫面。messageNumber 是 /usage 那則訊息的編號；ai：有用 OpenAI 相容服務（#21）。
 */
export function usageButtons(query: UsageQuery, nowSeconds: number, messageNumber: number, ai = false): CommandButton[] {
  const current = query.kind === "detail" ? query.period : query.kind;
  const d = new Date(nowSeconds * 1000);
  const months = Array.from({ length: USAGE_BUTTON_MONTHS }, (_, i) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  const views: Array<{ text: string; action: string; row: number }> = [
    { text: "摘要", action: "now", row: 0 },
    { text: "歷史", action: "history", row: 0 },
    { text: "Cloudflare 明細", action: "cloudflare", row: 1 },
    { text: ai ? "AI 明細" : "Claude 明細", action: "claude", row: 1 },
    ...months.map((m) => ({ text: m, action: m, row: 2 })),
  ];
  const shown = views.filter((v) => v.action !== current);
  return shown.map((v, i) => ({ text: v.text, data: commandData("usage", v.action, messageNumber),
    ...(i > 0 && shown[i - 1].row === v.row ? { sameRow: true } : {}) }));
}
