// /status 的回覆文字。只放計數、Notion 狀態與時間，不列網址或原文。
import { r2PausedLine } from "./usage.ts";
import { EXPORT_CONFIRM_HINT } from "./command-buttons.ts";
import { checkLine, type NotionCheck, problemText } from "./notion-check.ts";
import { formatLocal } from "./time.ts";
import { pageUrl } from "./cards.ts";
import type { CardDifference } from "../card-check.ts";
import type { CopyStats } from "../card-store.ts";

/** Worker 的版本（Version metadata binding 的 ID 與建立時間）。 */
export interface WorkerVersion { id: string; timestamp: string }

/** 「12/18 15:13 建立」裡的時間：Version metadata 的建立時間換成使用者時區；讀不懂時回空字串。 */
export function versionTime(timestamp: string, timeZone: string): string {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? formatLocal(ms / 1000, timeZone).slice(5).replace("-", "/") : "";
}

/** 版本 ID 前 8 碼，加上建立時間（有的話）：「be690eb8（12/18 15:13 建立）」。 */
export function versionLabel(version: WorkerVersion, timeZone: string): string {
  const when = versionTime(version.timestamp, timeZone);
  return `${version.id.slice(0, 8)}${when ? `（${when} 建立）` : ""}`;
}

/**
 * /status「連線」的第一行（#234）：Bot 接的是哪一個 Worker、跑哪一版。origin 是 InboxDO 記下的 Worker 網址
 * （部署或打開管理畫面時記），還不知道時只寫版本；沒有 Version metadata 時回 null，不寫這一行。
 */
export function workerLine(origin: string, version: WorkerVersion | null, timeZone: string): string | null {
  if (!version?.id) return null;
  let host = "";
  try { host = origin ? new URL(origin).host : ""; } catch { host = ""; }
  return `Worker：${host ? `${host}，` : ""}版本 ${versionLabel(version, timeZone)}`;
}

const NOTION_LINES: Record<string, (seconds: number) => string> = {
  ok: () => "Notion：正常。",
  missing: () => "Notion：設定缺漏，暫停寫入；分享都已保存，補上設定後會自動繼續。",
  unauthorized: () => "Notion：權杖失效，需要更新 NOTION_TOKEN；分享都已保存。",
  not_found: () => `Notion：${problemText("inbox", 404)}分享都已保存。`,
  forbidden: () => `Notion：收件匣的 ${problemText("inbox", 403)}分享都已保存。`,
  rate_limited: (s) => `Notion：限流中，約 ${Math.max(1, Math.ceil(s / 60))} 分鐘後繼續。`,
  unreachable: () => "Notion：沒有回應，會自動重試；分享都已保存。",
};

/** 讀不到的網站清單的標題與清單後的註解（/status、/block 共用；管理畫面寫同樣的字）。黑名單上的網域不直接讀，改向 Exa 拿內容（#140）。
 * 標題保持短（使用者 2026-12-08 要求），細節放在清單最後的「＊」註解。 */
export const BLOCK_LIST_HEAD = "讀不到的網站（改用 Exa）";
export const BLOCK_LIST_NOTE = "＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試";

/** 秒數 → 「不到 1 分鐘」「n 分鐘」「n 小時 m 分鐘」「n 天 h 小時」。 */
export function formatElapsed(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  if (minutes < 1) return "不到 1 分鐘";
  if (minutes < 60) return `${minutes} 分鐘`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小時 ${minutes % 60} 分鐘`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小時`;
}

/** 自動分類的狀態：各狀態筆數與本月花費（美元）。 */
export interface ClassifyStatus { spendUsd: number; budgetUsd: number; [state: string]: number }

/** 補讀（/backfill）這次的進度；InboxDO.backfillProgress 的結果。 */
export interface BackfillStatus { listing?: boolean; total?: number; remaining?: number; written?: number; skipped?: number; blocked?: number }

/** 卡片匯出（ADR 0004）的狀態。 */
/** 沒有設定的選用金鑰（新手模式，#54）；config.ts 的 missingKeysFromEnv 產生。 */
export interface MissingKeys {
  anthropic: boolean; youtube: boolean; autoOrganize: boolean;
  /** 有用 OpenAI 相容服務時（#21）：還選著 Claude 模型的功能；沒有這個欄位時，沒有 Claude key 就是全部。 */
  claudeFor?: string[];
  /** 選了 OpenAI 相容服務卻不能用的模型與原因（#21）。 */
  unusable?: string[];
}

export interface VaultStatus {
  ready: boolean;
  missing?: string[];
  cards?: number;
  pending?: number;
  degraded?: number;
  failed?: number;
  lastScanAt?: number | null;
  deleteBlocked?: number;
  /** 卡片完整副本（#308）；沒打開時是 null。 */
  copies?: CopyStats | null;
  usage?: { paused?: string | null } | null;
}

/**
 * statusText 的參數。
 *   events：各事件狀態的筆數；repliesNeedingCheck：review／blocked 的 Bot 回覆數；
 *   notion：收到 /status 時實際檢查的結果（NOTION_LINES 的鍵）；後兩個是距今秒數，沒有就是 null；
 *   classify：自動分類沒開時為 null，開了是各狀態筆數與本月花費（美元）；
 *   attachmentsSkipped：超過 5 MiB、還沒存進 Notion 的附件數；
 *   vault：卡片匯出（ADR 0004）的狀態，沒有 VaultDO 時為 null；now：現在時間（秒），算上次掃描距今多久；
 *   backfill：這次補讀的進度（InboxDO.backfillProgress），沒有補讀過時為 null；
 *   usageLine：用量摘要（core/usage.ts 的 usageSummaryLine），詳細在 /usage
 */
export function statusText({ events, repliesNeedingCheck, notion, lastWrittenSeconds, oldestWaitingSeconds, classify = null,
  attachmentsSkipped = 0, vault = null, now = null, backfill = null, usageLine = null, blockedDomains = [], missingKeys = null,
  cards = null, worker = null, stash = null }: {
  events: Record<string, number>;
  repliesNeedingCheck: number;
  notion: { state: string; seconds?: number };
  /** 卡片資料庫的檢查結果（#224）；沒有設定卡片資料庫時為 null。 */
  cards?: NotionCheck | null;
  lastWrittenSeconds: number | null;
  oldestWaitingSeconds: number | null;
  classify?: ClassifyStatus | null;
  attachmentsSkipped?: number;
  vault?: VaultStatus | null;
  now?: number | null;
  backfill?: BackfillStatus | null;
  usageLine?: string | null;
  /** 網域黑名單（#115）：每個網站一行（Domains.lines）。 */
  blockedDomains?: string[];
  /** 沒有設定的選用金鑰（#54）：有缺的才多一段說明少了什麼功能。 */
  missingKeys?: MissingKeys | null;
  /** Worker 的網址與版本（workerLine，#234）；沒有時不寫。 */
  worker?: string | null;
  /** 額度用完時暫存、還沒存入的分享，與最近 7 天沒有存入的（overflow.ts）；都是 0 時不寫。 */
  stash?: StashCounts | null;
}): string {
  // 分段、段落之間空一行（2026-11-30 使用者要求：原本每行緊接，不好分辨）。
  const sections: string[][] = [["Gleaner 狀態"], inboxSection({ events, lastWrittenSeconds, oldestWaitingSeconds, attachmentsSkipped, stash })];
  if (classify) sections.push(classifySection(classify, backfill));
  if (vault) sections.push(vaultSection(vault, now));
  if (blockedDomains.length) {
    sections.push([BLOCK_LIST_HEAD, ...blockedDomains, BLOCK_LIST_NOTE, "管理清單：/block"]);
  }
  const keys = missingKeys ? keyLines(missingKeys) : [];
  if (keys.length) sections.push(["選用的金鑰", ...keys]);
  sections.push(["連線", ...(worker ? [worker] : []), (NOTION_LINES[notion.state] ?? NOTION_LINES.unreachable)(notion.seconds ?? 0),
    ...(cards ? [checkLine("cards", cards)] : []),
    repliesNeedingCheck ? `Bot 回覆：${repliesNeedingCheck} 則沒有確認送達或被拒絕，需要人工檢查。` : "Bot 回覆：正常。"]);
  if (usageLine) sections.push([usageLine]);
  return sections.map((lines) => lines.join("\n")).join("\n\n");
}

export function keyLines({ anthropic, youtube, autoOrganize, claudeFor, unusable = [] }: MissingKeys): string[] {
  const lines: string[] = [...unusable];
  if (anthropic && claudeFor) {
    if (claudeFor.length) lines.push(`Claude：沒有設定 API key（ANTHROPIC_API_KEY）。這些設定選了 Claude 模型，不能用：${claudeFor.join("、")}。`);
  } else if (anthropic) {
    lines.push("Claude：沒有設定 API key（ANTHROPIC_API_KEY）。自動分類只用免費的 Workers AI，自動整理與 /audit 不能用。");
    if (autoOrganize) lines.push("自動整理已開啟（GLEANER_AUTO_ORGANIZE），但沒有 Claude key，不會寫卡片。");
  }
  if (youtube) lines.push("YouTube：沒有設定 API key（YOUTUBE_API_KEY）。YouTube 影片只讀得到標題與作者。");
  return lines;
}

export interface StashCounts { waiting: number; failed: number }

function inboxSection({ events, lastWrittenSeconds, oldestWaitingSeconds, attachmentsSkipped, stash }: {
  events: Record<string, number>;
  lastWrittenSeconds: number | null;
  oldestWaitingSeconds: number | null;
  attachmentsSkipped: number;
  stash: StashCounts | null;
}): string[] {
  const n = (state: string) => events[state] ?? 0;
  const total = Object.values(events).reduce((sum, count) => sum + count, 0);
  const lines = ["收件匣", total
    ? `已存入 ${n("done")}・處理中 ${n("pending") + n("uncertain")}・需要人工檢查 ${n("review") + n("blocked")}`
    : "還沒有收到網址。"];
  lines.push(lastWrittenSeconds === null ? "最後寫入：還沒有" : `最後寫入：${formatElapsed(lastWrittenSeconds)}前`);
  if (oldestWaitingSeconds !== null) lines.push(`最早一則等待中的分享：已等 ${formatElapsed(oldestWaitingSeconds)}`);
  if (stash?.waiting) lines.push(`暫存中：${stash.waiting} 則還沒存入，會自動補存`);
  if (stash?.failed) lines.push(`最近 7 天沒有存入：${stash.failed} 則，請把那幾則再傳一次`);
  if (attachmentsSkipped) lines.push(`附件：${attachmentsSkipped} 個超過 5 MiB，沒有存進 Notion`);
  return lines;
}

function classifySection(classify: ClassifyStatus, backfill: BackfillStatus | null): string[] {
  const c = (state: string) => classify[state] ?? 0;
  const lines = ["自動分類", `已分類 ${c("done")}・等待中 ${c("pending")}・失敗 ${c("blocked")}・人工略過 ${c("skipped")}`,
    `本月費用：約 US$${classify.spendUsd.toFixed(2)}（上限 US$${classify.budgetUsd.toFixed(2)}）`];
  if (backfill) lines.push(...backfillLines(backfill));
  return lines;
}

/** 補讀（/backfill）這次的進度；backfillProgress 的結果。 */
function backfillLines({ listing, total = 0, remaining = 0, written = 0, skipped = 0, blocked = 0 }: BackfillStatus): string[] {
  if (listing) return [`補讀：正在找待整理的頁面（已找到 ${total} 頁）`];
  if (!total) return [];
  return [`補讀：${progressBar(total - remaining, total)}`, `　已補 ${written}・略過 ${skipped}・失敗 ${blocked}`];
}

/** 卡片匯出到 R2 的狀態。只列設定名稱，不列值。 */
function vaultSection(v: VaultStatus, now: number | null): string[] {
  if (!v.ready) {
    const missing = v.missing ?? [];
    // 金鑰也可以在管理畫面輸入密碼設定（#194）。
    const hint = missing.includes("GLEANER_VAULT_KEY") ? "；加密密碼可以在管理畫面「設定」分頁輸入" : "";
    return ["匯出到 Obsidian", `還沒設定好（缺 ${missing.join("、") || "Notion 權杖"}）${hint}`];
  }
  const lines = ["匯出到 Obsidian",
    `已匯出 ${v.cards} 張・處理中 ${v.pending}・只在 Notion 的圖片 ${v.degraded}・失敗 ${v.failed}`,
    v.lastScanAt && now ? `上次掃描：${formatElapsed(now - v.lastScanAt)}前` : "上次掃描：還沒掃描過"];
  if (v.copies) lines.push(`完整副本：已存 ${v.copies.cards} 張・等待中 ${v.copies.waiting}・失敗 ${v.copies.failed}`);
  const checks = v.copies?.checks;
  if (checks) {
    lines.push(`和 Notion 比對：比過 ${checks.cards} 張・不一樣 ${checks.different}・原因不明 ${checks.unsure}・在 Notion 改過 ${checks.edited}`,
      checks.last && now ? `上次比對：${formatElapsed(now - checks.last)}前` : "上次比對：還沒比對過");
  }
  if (v.deleteBlocked) lines.push(blockedText(v.deleteBlocked));
  // R2 用量的數字搬到 /usage（2026-11-30）；暫停匯出時這裡仍寫原因。
  if (v.usage?.paused) lines.push(r2PausedLine(v.usage.paused));
  return lines;
}

/**
 * 文字進度條：「██████░░░░ 6/10（60%）」。total 為 0 時算完成。
 * Telegram 回覆用；格子固定 10 格，手機上一行放得下。
 */
export function progressBar(done: number, total: number, width = 10): string {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 1;
  return `${barCells(ratio, width)} ${done}/${total}（${Math.floor(ratio * 100)}%）`;
}

/**
 * 管理畫面用（#52）：找出進度文字裡 progressBar() 那一行，換成只有數字（「3/10（30%）」），比例另外回傳給畫面畫圖形進度條；
 * 沒有進度條時 ratio 是 null（畫面畫無限進度條）。
 */
export function progressRatio(text: string): { text: string; ratio: number | null } {
  const m = /^[█░]+ ((\d+)\/(\d+)（\d+%）)$/mu.exec(text);
  if (!m) return { text, ratio: null };
  const total = Number(m[3]);
  return { text: text.replace(m[0], m[1]), ratio: total > 0 ? Math.min(1, Number(m[2]) / total) : 1 };
}

/** 進度條的格子（ratio 介於 0 到 1）：fill 為已完成的格子，round 決定不整除時進位或捨去。 */
export function barCells(ratio: number, width: number,
  { fill = "█", round = Math.round }: { fill?: string; round?: (value: number) => number } = {}): string {
  const filled = round(ratio * width);
  return `${fill.repeat(filled)}${"░".repeat(width - filled)}`;
}

/**
 * /backfill 回覆的進度文字（同一則訊息持續編輯）。
 * total：這次補讀的頁數；remaining：還沒處理完的頁數（交給一般分類、還在等分類的也算）
 */
export function backfillProgressText({ listing, total, remaining, written, skipped, blocked }: {
  listing: boolean; total: number; remaining: number; written: number; skipped: number; blocked: number;
}): string {
  if (listing) return `補讀：正在找收件匣裡待整理的頁面…\n已找到 ${total} 頁`;
  if (!total) return "補讀完成：收件匣沒有待整理的頁面。";
  const lines = [remaining ? "補讀中：一頁一頁重新讀取並分類" : "補讀完成", progressBar(total - remaining, total),
    `已補 ${written}・略過 ${skipped}・失敗 ${blocked}`];
  if (remaining) lines.push("完成前會持續更新這則訊息。");
  else if (blocked) lines.push("失敗的頁面可以傳 /retry 重新排入。");
  return lines.join("\n");
}

/**
 * /export 回覆的進度文字（同一則訊息持續編輯）。
 * done：這次匯出完成的卡片數；extra：開始時的附加說明（重試的圖片、刪除保護）
 * lastExport：最近一次有匯出東西的時間（已換成本地時間「MM/DD HH:mm」）與數量；這次沒東西要更新時用來說明（#86）。
 * summary：上次 /export 回報之後 Obsidian 新增、修改、刪除的卡片數，包含定時匯出先做掉的（2026-12-04）。
 */
export function exportProgressText({ scanned, done = 0, pendingCards = 0, pendingImages = 0, failed = 0, paused = null,
  timedOut = false, extra = "", lastExport = null, stalled = null, summary = null }: {
  scanned: boolean; done?: number; pendingCards?: number; pendingImages?: number; failed?: number;
  paused?: string | null; timedOut?: boolean; extra?: string;
  lastExport?: { at: string; cards: number; images: number } | null;
  stalled?: "usage" | "failing" | null;
  summary?: ExportSummary | null;
}): string {
  const lines: string[] = [];
  if (stalled) {
    // 熔斷或一直失敗：匯出暫時不會前進，說明原因後收尾（#93）。開始時已說明熔斷的就不重複。
    if (scanned && (done || pendingCards)) lines.push("匯出到 Obsidian 暫停", progressBar(done, done + pendingCards));
    if (stalled === "failing") lines.push("匯出暫時失敗，會在背景自動重試；可以傳 /status 查看。");
    else if (!extra.includes("用量緊急模式")) lines.push("用量緊急模式中：匯出暫停，每日額度重置後自動恢復（傳 /usage 查看）。");
  } else if (!scanned) {
    lines.push("匯出到 Obsidian：正在掃描卡片資料庫…");
  } else {
    const busy = pendingCards || pendingImages;
    // 沒東西要更新：不顯示 0/0 的進度條（看起來像沒做事），改說明上次匯出的時間（#86）。
    if (busy || done) lines.push(busy ? "匯出到 Obsidian 中" : "匯出完成", progressBar(done, done + pendingCards));
    if (pendingImages) lines.push(`圖片：還有 ${pendingImages} 張處理中`);
    // 沒有匯出任何卡片、只有失敗的：不說「都已經是最新的」，避免和失敗張數互相矛盾（#93）。
    if (failed) lines.push(!busy && !done ? `匯出沒有完成：失敗 ${failed} 張卡片，可以再傳 /export 重試。`
      : `失敗 ${failed} 張卡片，可以再傳 /export 重試。`);
    const changed = summary ? summary.added + summary.modified + summary.deleted : 0;
    // 這次沒東西要匯出、但定時匯出已先做掉變動：不說「沒有需要更新的檔案」，避免和下面的張數互相矛盾。
    if (!busy && !done && !failed) lines.push(changed ? "匯出完成：這段時間的變動已由定時匯出同步好。" : noChangesText(lastExport));
    if (summary) lines.push(...summaryLines(summary));
    if (!busy && (done || changed)) lines.push("Obsidian 開著時 Remotely Save 會同步下來。");
  }
  if (paused) lines.push(r2PausedLine(paused));
  if (timedOut) lines.push("超過 30 分鐘還沒完成，之後在背景繼續；可以傳 /status 查看。");
  if (extra) lines.push(extra);
  return lines.join("\n");
}

/** 上次 /export 回報之後 Obsidian 的卡片變動（張數）。 */
export interface ExportSummary { added: number; modified: number; deleted: number }

/** 三行固定列出；沒有的寫「無」，不省略那一行，排版才一致（2026-12-04 使用者要求）。 */
function summaryLines({ added, modified, deleted }: ExportSummary): string[] {
  const n = (count: number): string => (count ? `${count} 張` : "無");
  return ["上次 /export 回報之後 Obsidian 的變動：", `新增：${n(added)}`, `修改：${n(modified)}`, `刪除：${n(deleted)}`];
}

function noChangesText(last: { at: string; cards: number; images: number } | null): string {
  if (!last) return "匯出完成：卡片都已經是最新的，這次沒有需要更新的檔案。";
  const images = last.images ? `、${last.images} 張圖片` : "";
  return `匯出完成：卡片都已經是最新的。上次匯出是 ${last.at}，匯出了 ${last.cards} 張卡片${images}；這次沒有需要更新的檔案。`;
}

/**
 * 刪除保護擋下時的說明。button：/export 的回覆下方有「確認刪除」按鈕（#117）；/status 沒有按鈕，改說怎麼確認。
 */
const blockedText = (n: number, button = false): string => `有 ${n} 張卡片從 Notion 卡片資料庫消失，為了安全先沒有從 Obsidian 刪除。` +
  `如果是妳刪的，${button ? `${EXPORT_CONFIRM_HINT}（或傳「/export confirm-delete」）` : "傳 /export 後按「確認刪除」（或傳「/export confirm-delete」）"}；`
  + "如果不是，請檢查 Notion Integration 是否還連著卡片資料庫。";

/** 管理畫面（#52 第三版）匯出被大量刪除保護擋下時的確認問題：按「確定」等於「/export confirm-delete」。 */
export const deleteConfirmQuestion = (n: number): string => `有 ${n} 張卡片從 Notion 卡片資料庫消失，為了安全先沒有從 Obsidian 刪除。`
  + "如果是妳刪的，按確定就從 Obsidian 刪除；如果不是，按取消，並檢查 Notion Integration 是否還連著卡片資料庫。";

/** /export 的回覆文字。只列設定名稱，不列值。 */
export function exportText({ ready, missing = [], retriedImages = 0, deleteBlocked = 0, deleteConfirmed = 0 }: {
  ready: boolean; missing?: string[]; retriedImages?: number; deleteBlocked?: number; deleteConfirmed?: number;
}): string {
  if (!ready) {
    return `卡片匯出還沒設定好（缺 ${missing.join("、") || "Notion 權杖"}），這次沒有匯出。設定方式見執行手冊「整理收件匣」。`;
  }
  const extra = exportExtra({ retriedImages, deleteBlocked, deleteConfirmed });
  return ["已開始把卡片匯出到 Obsidian，通常 1～2 分鐘內完成；Obsidian 開著時 Remotely Save 會同步下來。", extra]
    .filter(Boolean).join("\n");
}

/** /export 開始時的附加說明：重試的圖片與刪除保護。沒有時為空字串。 */
export function exportExtra({ retriedImages = 0, deleteBlocked = 0, deleteConfirmed = 0, usageBreak = false, resumeAt = "" }: {
  retriedImages?: number; deleteBlocked?: number; deleteConfirmed?: number; usageBreak?: boolean;
  /** 熔斷解除的時間說明（例如「12/01 08:00（UTC+8）」）。 */
  resumeAt?: string;
}): string {
  const lines: string[] = [];
  if (usageBreak) lines.push(`用量緊急模式中：匯出暫停，${resumeAt || "每日額度重置後"} 自動恢復（傳 /usage 查看）。`);
  if (retriedImages) lines.push(`另外重試 ${retriedImages} 張只在 Notion 的圖片。`);
  if (deleteConfirmed) lines.push(`已確認：會從 Obsidian 刪除 ${deleteConfirmed} 張已不在 Notion 的卡片。`);
  else if (deleteBlocked) lines.push(blockedText(deleteBlocked, true));
  return lines.join("\n");
}

/** 直接寫入的內容和 Notion 不一樣時的通知（#308）。 */
export function cardDifferenceText(cards: readonly CardDifference[]): string {
  const shown = cards.slice(0, 10);
  return [`Gleaner 自己存的卡片有 ${cards.length} 張和 Notion 不一樣：`,
    ...shown.map((c) => `・${c.title || "（沒有標題）"}：${c.parts.join("、")}\n${pageUrl(c.id)}`),
    ...(cards.length > shown.length ? [`…還有 ${cards.length - shown.length} 張`] : []),
    "",
    "Notion 上的內容不受影響，Gleaner 也已改用 Notion 的版本。請在 Claude Code 說「查卡片比對的差異」找原因。",
    ...(cards.some((c) => c.parts.some((p) => p === "分類" || p === "標籤")) ? ["如果妳剛在 Notion 改過分類或標籤的名稱，可以忽略。"] : [])].join("\n");
}
