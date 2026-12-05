// 網頁讀取失敗的分類（#115，使用者 2026-12-03 同意的規則）：
// - 明確拒絕（401、403、451，或 Cloudflare 驗證頁）：轉人工，計入網域黑名單。
// - 頁面不存在（404、410）：轉人工，連結失效，不計入黑名單（只是這一頁的問題）。
// - 暫時性錯誤（429、5xx、逾時、連不上）：先重試 3 次，都失敗才轉人工，不計入黑名單。
// - 其他 4xx：轉人工，不計入黑名單。
// 「轉人工」：沒有分享備註、人工補充、也沒讀到附件內容時不呼叫分類模型，直接標「待補資料」，由整理標「待人工補充」。

/** 讀取失敗的種類。 */
export type ProblemKind = "refused" | "gone" | "transient" | "other";

/** 讀網頁失敗的原因：存進來源（sources.fetch_problem），回覆與摘要用來說明。 */
export interface FetchProblem {
  kind: ProblemKind;
  /** HTTP 狀態碼；逾時或連不上時為 null。 */
  status: number | null;
  /** 失敗的網域（domainHost 的結果）。 */
  host: string;
  /** Cloudflare 驗證頁（回應帶 cf-mitigated: challenge）。 */
  challenge?: boolean;
  /** 網域在黑名單裡，這次沒有讀（status 是最近一次的狀態碼）。 */
  listed?: boolean;
  /** 平台官方端點（oEmbed）拒絕的是這一則內容（私人、不開放嵌入），不是整個網站：不計入網域黑名單（#136）。 */
  item?: boolean;
}

/** 暫時性錯誤等重試時，sources.classify_reason 的值（回覆依這個說明「網站暫時連不上」）。 */
export const SITE_WAIT_REASON = "read:site_wait";
/** 同一個網域連續幾次明確拒絕就列入黑名單（中間讀成功一次就重算）。 */
export const REFUSAL_LIMIT = 3;
/** 列入黑名單多久後再試讀一次（秒）。 */
export const BLOCK_SECONDS = 30 * 86400;
/** 暫時性錯誤的重試間隔（秒）：約 10 分鐘、1 小時、6 小時後；都失敗就轉人工。 */
export const SITE_RETRY_DELAYS: readonly number[] = [600, 3600, 21600];

/**
 * 依 HTTP 回應判斷讀取失敗的種類；不是失敗時回傳 null。
 * Cloudflare 驗證頁一律帶 cf-mitigated: challenge（官方文件 2026-12-03 查證，狀態碼沒有記載），不論狀態碼都算明確拒絕。
 */
export function problemOf(status: number, headers: Headers): ProblemKind | null {
  if (headers.get("cf-mitigated")?.toLowerCase() === "challenge") return "refused";
  if (status === 401 || status === 403 || status === 451) return "refused";
  if (status === 404 || status === 410) return "gone";
  if (status === 429 || status >= 500) return "transient";
  if (status >= 400) return "other";
  return null;
}

/** 網域黑名單用的主機名稱：小寫、去掉開頭的 www. 與結尾的點；不是 http／https 網址時回傳 null。 */
export function domainHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.hostname.toLowerCase().replace(/\.+$/u, "").replace(/^www\./u, "");
  } catch {
    return null;
  }
}

/** 像不像一個網域：至少兩段、每段是英數與連字號（不在頭尾），不是 IP。/block 手動加入時檢查（#136）。 */
export function isDomainName(host: string): boolean {
  return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host)
    && !/^[\d.]+$/u.test(host);
}

// 網域前後一律留半形空白：回覆是純文字，Telegram 自動把網域變成連結，緊貼的中文與全形括號會被算進連結裡。
const site = (p: FetchProblem): string => `網站 ${p.host} `;

const statusText = (p: FetchProblem, last = false): string => {
  const prefix = last ? "最近一次" : "";
  return p.status === null ? `${prefix}連線逾時或中斷` : `${prefix}回應 HTTP ${p.status}`;
};

/** 寫進摘要與「待人工補充」回覆的原因（轉人工時）。 */
export function problemText(p: FetchProblem): string {
  if (p.item) return `這則內容讀不到（${site(p)}${statusText(p)}，可能是私人或不開放的內容）`;
  if (p.listed) return `${site(p)}一直擋掉讀取（最近一次 HTTP ${p.status ?? "錯誤"}），這次沒有再讀`;
  if (p.challenge) return `${site(p)}要求通過機器人驗證（${statusText(p)}）`;
  if (p.kind === "refused") return `${site(p)}擋掉讀取（${statusText(p)}）`;
  if (p.kind === "gone") return `網頁不存在或已刪除（${site(p)}${statusText(p)}）`;
  if (p.kind === "transient") return `${site(p)}一直連不上（${statusText(p, true)}）`;
  return `${site(p)}拒絕這個請求（${statusText(p)}）`;
}

/**
 * 暫時性錯誤、等重試時的回覆：發生什麼事、什麼時候再讀、第幾次重試。
 * @param attempt 這是第幾次重試（1 起算）
 * @param at 再讀的時間（使用者時區，例如「12/03 14:20」）
 */
export function siteWaitText(p: FetchProblem, attempt: number, at: string): string {
  const what = p.status === 429 ? `${site(p)}暫時限制讀取（${statusText(p)}，讀太頻繁）`
    : p.status === null ? `${site(p)}暫時連不上（${statusText(p)}）`
    : `${site(p)}暫時連不上（${statusText(p)}，伺服器錯誤）`;
  return `${what}，${at} 再讀一次（第 ${attempt}／${SITE_RETRY_DELAYS.length} 次重試）。`;
}
