// 時區設定與時間顯示（2026-12-01 使用者決定）。
// 預設台灣時間（Asia/Taipei）；開源後使用者在部署設定 GLEANER_TIMEZONE 填 IANA 時區名稱（例如 Asia/Tokyo）調整。
// Telegram 不提供使用者的時區，Cloudflare 看到的是 Telegram 伺服器的位置，所以無法自動偵測。
// 時區放在部署設定而不是資料庫：額度用完、資料庫不能用時，Worker 仍能用正確的時區回覆。

export const DEFAULT_TIME_ZONE = "Asia/Taipei";

/** 產生使用者看得到的時間文字所需的「現在」（秒）與時區。 */
export interface TimeContext {
  now: number;
  timeZone: string;
}

/** 部署設定的時區；空白或不是合法的 IANA 名稱時用預設值。 */
export function timeZoneFromEnv(env: { GLEANER_TIMEZONE?: string } | null | undefined): string {
  const raw = (env?.GLEANER_TIMEZONE ?? "").trim();
  if (!raw) return DEFAULT_TIME_ZONE;
  try {
    // 不認得的時區名稱會丟 RangeError。
    return new Intl.DateTimeFormat("en-US", { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

function parts(seconds: number, timeZone: string): Record<string, string> {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return Object.fromEntries(format.formatToParts(new Date(seconds * 1000)).map((p) => [p.type, p.value]));
}

/** 本地時間「YYYY-MM-DD HH:mm」。 */
export function formatLocal(seconds: number, timeZone: string): string {
  const p = parts(seconds, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** 這個時間點的 UTC 時差，例如「UTC+8」「UTC+5:30」「UTC-5」，零時差寫「UTC」。 */
export function offsetLabel(seconds: number, timeZone: string): string {
  const p = parts(seconds, timeZone);
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  const minutes = Math.round((local - Math.floor(seconds / 60) * 60_000) / 60_000);
  if (minutes === 0) return "UTC";
  const sign = minutes > 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  const rest = abs % 60;
  return `UTC${sign}${Math.floor(abs / 60)}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`;
}

/** 重置時間的說明：本地的「MM/DD HH:mm（UTC±N）」。 */
export function resetLabel(seconds: number, timeZone: string): string {
  const p = parts(seconds, timeZone);
  return `${p.month}/${p.day} ${p.hour}:${p.minute}（${offsetLabel(seconds, timeZone)}）`;
}
