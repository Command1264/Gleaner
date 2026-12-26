// 多則分享同時分類與整理（#86 第二段，ADR 0006）：InboxDO 把一個來源交給空著的通道（LaneDO），
// 通道在自己的 alarm 裡回呼 InboxDO.runJob，工作仍在 InboxDO 執行（同一份資料表），但每次回呼是獨立的一次執行，
// 有自己的 subrequest 額度，所以幾則可以同時進行。通道只負責「提供一次執行」，不存資料。
import type { InboxHost } from "./host.ts";
import type { AtRow } from "./store.ts";
import { log } from "../log.ts";
import { NOT_WAITING_VIDEO } from "./video.ts";

/** 同時處理的來源數（使用者 2026-12-02 同意：最多 3 則）。 */
export const LANE_COUNT = 3;
/** 一次工作的租約：通道沒回報就在這之後收回重派（DO alarm 最長 15 分鐘，查證文件）。 */
export const LANE_LEASE_SECONDS = 15 * 60;
/** prompt 快取還熱的時間：1 小時快取，留 10 分鐘餘裕。冷的時候先只跑 1 則，等它寫好快取再放其他則。 */
export const LANE_WARM_SECONDS = 50 * 60;
/** 看影片專用通道的編號（ADR 0009 Q53）：不算在 Claude 的通道裡，meta 是 lane:-1。 */
export const VIDEO_LANE = -1;

/** 通道的 RPC（LaneDO）。 */
export interface LaneClient {
  start(job: { key: string; lane: number; inbox: string }): Promise<void>;
}

type LaneMeta = { key: string; until: number };

export class Lanes {
  private readonly host: InboxHost;
  /** 這個實例裡正在執行的來源（同一個來源不會同時跑兩次）。 */
  private readonly running = new Set<string>();
  /** 接下來要派的來源（依順序），與還能派幾則才要重讀；只在記憶體。 */
  private plan: { keys: string[]; left: number } = { keys: [], left: 0 };

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 有通道可用（正式環境 GLEANER_LANES 預設 3；測試與舊設定為 0，沿用 alarm 裡一則一則做）。 */
  enabled(): boolean {
    return Boolean(this.host.laneClients?.length);
  }

  private meta(lane: number): LaneMeta | null {
    return JSON.parse(this.host.store.metaText(`lane:${lane}`) || "null") as LaneMeta | null;
  }

  /** 目前佔用中（租約還沒到期）的通道：來源 key → 通道編號。 */
  busy(now = this.host.clock()): Map<string, number> {
    const out = new Map<string, number>();
    for (let i = 0; i < (this.host.laneClients?.length ?? 0); i++) {
      const m = this.meta(i);
      if (m && m.until > now) out.set(m.key, i);
    }
    return out;
  }

  /** 可以分類或整理的來源，依第一次分享的順序（先分享先做）。only：只看這一個。 */
  private due(now: number, only: string | null = null): string[] {
    const { host } = this;
    const classify = host.classify.classifyReady();
    // 卡片資料庫暫停中（#224）不派整理：organizeNext 會馬上返回，通道空出來又被派同一則，一直轉到重新檢查的時間。
    const organize = host.organize.ready() && !host.cardsSetup.paused(now);
    if (!classify && !organize) return [];
    return host.sql.exec<{ key: string }>(`SELECT key FROM sources s
      WHERE notion_page_id IS NOT NULL AND (
        (? AND classify_state = 'pending' AND classify_next_at <= ? AND ${NOT_WAITING_VIDEO})
        OR (? AND organize_state = 'pending' AND organize_next_at <= ? AND (classify_state IS NULL OR classify_state != 'pending')))
        ${only === null ? "" : "AND key = ?"}
      ORDER BY (SELECT min(seq) FROM events WHERE source_key = s.key)`, classify ? 1 : 0, now, organize ? 1 : 0, now, ...(only === null ? [] : [only]))
      .toArray().map((r) => r.key);
  }

  /**
   * 下一個要派的來源。隊伍的順序讀一次、派出約四分之一後才重讀（每派一則就重讀整個隊伍，讀取量是隊伍長度的平方）；
   * 派之前依主鍵確認還要做。重讀之前到期的重試與新的分享晚一點才看得到。
   */
  private take(now: number, busy: ReadonlyMap<string, number>): string | null {
    const next = (): string | null => {
      while (this.plan.keys.length && this.plan.left-- > 0) {
        const key = this.plan.keys.shift()!;
        if (!busy.has(key) && this.due(now, key).length) return key;
      }
      return null;
    };
    const key = next();
    if (key !== null) return key;
    const keys = this.due(now);
    this.plan = { keys, left: Math.max(10, Math.ceil(keys.length / 4)) };
    return next();
  }

  /** 這次最多能同時跑幾則：快取冷的時候只跑 1 則（第一則寫好快取後再放其他則，使用者 2026-12-02 同意）。 */
  private limit(now: number): number {
    const warm = now - this.host.store.meta("lane_done_at") < LANE_WARM_SECONDS;
    return warm ? (this.host.laneClients?.length ?? 0) : 1;
  }

  /** alarm 呼叫：把到期的來源交給空著的通道。熔斷或 Notion 暫停時不派。 */
  async dispatch(): Promise<void> {
    const { host } = this;
    const lanes = host.laneClients;
    if (!lanes?.length || host.governor.aiPaused()) return;
    const now = host.clock();
    await this.dispatchVideo(now);
    if (host.store.pausedUntil("notion_pause") > now) return;
    const busy = this.busy(now);
    let room = this.limit(now) - busy.size;
    if (room <= 0) return;
    for (let i = 0; i < lanes.length && room > 0; i++) {
      const m = this.meta(i);
      if (m && m.until > now) continue;
      const key = this.take(now, busy);
      if (key === null) break;
      busy.set(key, i);
      host.store.setMeta(`lane:${i}`, JSON.stringify({ key, until: now + LANE_LEASE_SECONDS }));
      try {
        await lanes[i].start({ key, lane: i, inbox: host.inboxId });
        room--;
        host.replies.touch(key);
      } catch (error) {
        // 派不出去：收回通道，留給下一次 alarm（這次改在 alarm 裡做的話會超過 subrequest 額度，不做）。
        host.store.setMeta(`lane:${i}`, "");
        log("WARN", "lane_start_failed", { attempt: i });
        break;
      }
    }
  }

  /** 看影片的通道空著、又有到期的影片時派出去（不受 Claude 通道的數量與快取冷熱限制）。 */
  private async dispatchVideo(now: number): Promise<void> {
    const { host } = this;
    const client = host.videoClient;
    if (!client) {
      // 沒有看影片的通道＝拿掉了 GEMINI_API_KEY：還在排隊的影片不再等，直接交回分類（不呼叫外部服務）。
      for (const key of host.video.due(now)) await host.video.next(key);
      return;
    }
    const m = this.meta(VIDEO_LANE);
    if (m && m.until > now) return;
    const key = host.video.due(now)[0];
    if (!key) return;
    host.store.setMeta(`lane:${VIDEO_LANE}`, JSON.stringify({ key, until: now + LANE_LEASE_SECONDS }));
    try {
      await client.start({ key, lane: VIDEO_LANE, inbox: host.inboxId });
    } catch {
      host.store.setMeta(`lane:${VIDEO_LANE}`, "");
      log("WARN", "lane_start_failed", { attempt: VIDEO_LANE });
    }
  }

  /**
   * 通道回呼：分類（還沒分類時）→ 整理這一個來源。租約不是這個通道的（已收回重派）就不做。
   * 回傳時通道就空出來，排一次 alarm 派下一則。
   */
  async run(key: string, lane: number): Promise<void> {
    const { host } = this;
    const m = this.meta(lane);
    if (!m || m.key !== key) return;
    // 通道已關掉（回退到 GLEANER_LANES=0，主 alarm 會自己整理）或同一個來源正在別的通道跑：不做，收回這個通道的租約（#138）。
    if (!this.enabled() || this.running.has(key)) {
      host.store.setMeta(`lane:${lane}`, "");
      return;
    }
    this.running.add(key);
    try {
      const pending = (): { c: string | null; o: string | null } => host.sql.exec<{ c: string | null; o: string | null }>(
        "SELECT classify_state AS c, organize_state AS o FROM sources WHERE key = ?", key).toArray()[0] ?? { c: null, o: null };
      // 一次工作只做一步（#138）：分類與整理加起來可能超過一次執行的 50 個 subrequest，
      // 分類完的整理由下一次分派另外交給通道。
      if (lane === VIDEO_LANE) {
        await host.video.next(key);
      } else {
        if (pending().c === "pending") await host.classify.classifyNext(false, key);
        else if (pending().o === "pending") await host.organize.organizeNext(key);
        host.store.setMeta("lane_done_at", host.clock());
      }
    } finally {
      this.running.delete(key);
      // 分類完接著整理：排回最前面（先分享先做）；不用再做的，派之前會確認。
      if (lane !== VIDEO_LANE) this.plan.keys.unshift(key);
      if (this.meta(lane)?.key === key) host.store.setMeta(`lane:${lane}`, "");
      await host.schedule.scheduleAt(host.clock());
    }
  }

  /** 通道的下一次醒來時間：有空位時是「沒在跑的來源」最早到期的時間；通道滿了就等最早的租約到期（通道做完會自己排 alarm）。 */
  wakeAt(now: number): number[] {
    const { host } = this;
    if (!this.enabled()) return [];
    const busy = this.busy(now);
    const out: number[] = [];
    const video = this.meta(VIDEO_LANE);
    out.push(...(host.videoClient && video && video.until > now ? [video.until] : host.video.wakeAt(now)));
    for (const lane of busy.values()) out.push(this.meta(lane)?.until ?? now);
    if (busy.size < this.limit(now)) {
      const classify = host.classify.classifyReady() ? 1 : 0;
      const paused = host.cardsSetup.paused(now);
      const organize = host.organize.ready() && !paused ? 1 : 0;
      // 分成兩段，各用 sources_classify 與 sources_organize 索引只讀最早的幾列；合成一個 CASE 會讀全部來源。
      const keys = JSON.stringify([...busy.keys()]);
      const at = host.sql.exec<AtRow>(`SELECT min(at) AS at FROM (
          SELECT * FROM (SELECT classify_next_at AS at FROM sources WHERE ? AND classify_state = 'pending' AND ${NOT_WAITING_VIDEO}
            AND notion_page_id IS NOT NULL AND key NOT IN (SELECT value FROM json_each(?)) ORDER BY classify_next_at LIMIT 1)
          UNION ALL SELECT * FROM (SELECT organize_next_at FROM sources WHERE ? AND organize_state = 'pending'
            AND (classify_state IS NULL OR classify_state != 'pending')
            AND notion_page_id IS NOT NULL AND key NOT IN (SELECT value FROM json_each(?)) ORDER BY organize_next_at LIMIT 1))`,
      classify, keys, organize, keys).one().at;
      if (at !== null) out.push(Math.max(at, host.store.pausedUntil("notion_pause")));
      // 暫停中、還有等著整理的來源：到重新檢查的時間醒來，再試一次（#224）。
      if (paused && host.organize.ready() && host.sql.exec<{ n: number }>(
        "SELECT count(*) AS n FROM sources WHERE organize_state = 'pending' AND notion_page_id IS NOT NULL").one().n) {
        out.push(host.cardsSetup.recheckAt());
      }
    }
    return out;
  }

  /** 還在等通道的來源數（回覆顯示「排隊中，前面還有 N 則」用）。 */
  runningKeys(): Set<string> {
    return new Set(this.busy().keys());
  }
}

