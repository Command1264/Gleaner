// 看影片的獨立佇列（ADR 0009 Q53，2026-12-12 使用者決定）：沒有字幕的 YouTube 影片，分類時先排進這裡，
// 由專用的通道（VIDEO_LANE）請 Gemini 看完，才交回分類與整理（Claude 的通道）。看影片要 1 分鐘以上，
// 不佔 Claude 的通道，其他分享照常處理；Gemini 還沒看完前不呼叫 Claude，額度等待中也不會多花錢。
//
// 換模型的規則（src/platforms/gemini.ts 的 VIDEO_MODELS）：
// 1. 先用 3.8 Flash。每分鐘額度用完：1 分鐘後再試。
// 2. 3.8 Flash 當天額度用完或出錯：改用 4 Hydrogen（額度另外算）。
// 3. 兩個都沒拿到：3.8 Flash 是當天額度用完時，不改用 Lite，每 30 分鐘再試、不算重試次數（等隔天額度，使用者 2026-12-12 決定）；
//    重試時一樣先用 3.8 Flash，額度恢復後排隊的影片自然交回 3.8 Flash。
//    3.8 Flash 是出錯（逾時、503 等）時算一次重試；最後一次再加上 3.5、3.1 Flash Lite，都沒拿到就照說明與章節分類。
// 4. key 失效（401、403）暫停服務並通知；影片不能讀（400）直接照說明與章節分類。
import type { InboxHost } from "./host.ts";
import type { AtRow } from "./store.ts";
import { type GeminiVideoOutcome, VIDEO_MODELS } from "../platforms/gemini.ts";
import { log } from "../log.ts";

/** 3.8 Flash 出錯時最多重試幾次（最後一次才用 Lite）。 */
export const VIDEO_MAX_ATTEMPTS = 3;
/** 出錯後隔多久重試（秒）。 */
export const VIDEO_RETRY_SECONDS = [10 * 60, 30 * 60];
/** 3.8 Flash 當天額度用完：隔多久再試（秒）。Google 的每日額度約在太平洋時間午夜重置。 */
export const VIDEO_QUOTA_WAIT_SECONDS = 30 * 60;
/** 3.8 Flash 每分鐘額度用完：隔多久再試（秒）。 */
export const VIDEO_MINUTE_WAIT_SECONDS = 60;
/** 分類等 Gemini 看影片時的 classify_reason。 */
export const VIDEO_WAIT_REASON = "video_wait";
/** 還在排隊看影片的來源不分類（classify 與 lanes 的查詢用）。 */
export const NOT_WAITING_VIDEO = "(video_state IS NULL OR video_state != 'pending')";

type VideoRow = { key: string; video_url: string | null; video_attempts: number };

export class Video {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 這個來源看影片的狀態：null 沒排過、pending 排隊中、done 看完（notes 為 null 表示沒拿到重點）。 */
  state(key: string): { state: string | null; notes: string | null } {
    const row = this.host.sql.exec<{ state: string | null; notes: string | null }>(
      "SELECT video_state AS state, video_notes AS notes FROM sources WHERE key = ?", key).toArray()[0];
    return row ?? { state: null, notes: null };
  }

  /** 排進看影片的佇列（分類發現要看影片時呼叫）。 */
  queue(key: string, url: string, now: number): void {
    this.host.sql.exec(`UPDATE sources SET video_state = 'pending', video_url = ?, video_next_at = ?, video_attempts = 0,
      video_notes = NULL WHERE key = ?`, url, now, key);
    log("INFO", "video_queued", {});
  }

  /** 到期、等著看的來源，依第一次分享的順序。 */
  due(now: number): string[] {
    return this.host.sql.exec<{ key: string }>(`SELECT key FROM sources s WHERE video_state = 'pending' AND video_next_at <= ?
      ORDER BY (SELECT min(seq) FROM events WHERE source_key = s.key)`, now).toArray().map((r) => r.key);
  }

  /** 下一支要看的影片的時間。 */
  wakeAt(_now: number): number[] {
    const at = this.host.sql.exec<AtRow>("SELECT min(video_next_at) AS at FROM sources WHERE video_state = 'pending'").one().at;
    return at === null ? [] : [at];
  }

  /** 看完（或放棄）：存下重點，讓分類接著做。 */
  private finish(key: string, notes: string | null, now: number): void {
    this.host.sql.exec(`UPDATE sources SET video_state = 'done', video_notes = ?, video_next_at = 0,
      classify_next_at = ? WHERE key = ?`, notes, now, key);
  }

  private wait(key: string, at: number, attempts: number): void {
    this.host.sql.exec("UPDATE sources SET video_next_at = ?, video_attempts = ? WHERE key = ?", at, attempts, key);
  }

  /** 看一支到期的影片（only：只看這個來源，通道用）。 */
  async next(only: string | null = null): Promise<void> {
    const { host } = this;
    const now = host.clock();
    const row = host.sql.exec<VideoRow>(`SELECT key, video_url, video_attempts FROM sources
      WHERE video_state = 'pending' AND video_next_at <= ? AND (? IS NULL OR key = ?) ORDER BY video_next_at LIMIT 1`,
    now, only, only).toArray()[0];
    if (!row) return;
    const gemini = host.gemini;
    // key 拿掉了或失效暫停中：不再等，照說明與章節分類。
    if (!gemini || !row.video_url || host.services.paused("gemini", now)) return this.finish(row.key, null, now);
    const url = row.video_url;
    const attempt = row.video_attempts + 1;
    /** 成功或不必再試時回傳 true。 */
    const settle = (outcome: GeminiVideoOutcome): boolean => {
      if (outcome.ok) {
        host.meter.add("gemini_videos", 1);
        host.services.record("gemini", 0);
        log("INFO", "video_read", { model: outcome.model, input: outcome.inputTokens, output: outcome.outputTokens });
        this.finish(row.key, outcome.notes, now);
        return true;
      }
      if (outcome.status === 401 || outcome.status === 403) {
        host.services.record("gemini", outcome.status, { pause: true });
        this.finish(row.key, null, now);
        return true;
      }
      if (outcome.status === 400) {
        log("INFO", "video_unreadable", {});
        this.finish(row.key, null, now);
        return true;
      }
      return false;
    };
    const primary = await gemini(url, VIDEO_MODELS.primary);
    if (settle(primary)) return;
    const primaryQuota = !primary.ok && primary.status === 429 ? primary.quota ?? "minute" : null;
    if (primaryQuota === "minute") return this.wait(row.key, now + VIDEO_MINUTE_WAIT_SECONDS, row.video_attempts);
    const backup = await gemini(url, VIDEO_MODELS.backup);
    if (settle(backup)) return;
    const status = (o: GeminiVideoOutcome): number => (o.ok ? 200 : o.status);
    if (primaryQuota === "day") {
      log("INFO", "video_quota_wait", { backup: status(backup) });
      return this.wait(row.key, now + VIDEO_QUOTA_WAIT_SECONDS, row.video_attempts);
    }
    if (attempt < VIDEO_MAX_ATTEMPTS) {
      log("INFO", "video_retry", { attempt, primary: status(primary), backup: status(backup) });
      return this.wait(row.key, now + VIDEO_RETRY_SECONDS[attempt - 1], attempt);
    }
    for (const model of VIDEO_MODELS.rescue) {
      if (settle(await gemini(url, model))) return;
    }
    log("INFO", "video_gave_up", { primary: status(primary), backup: status(backup) });
    this.finish(row.key, null, now);
  }
}
