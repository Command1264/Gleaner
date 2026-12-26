// 外部服務的狀態（#140，2026-12-03 使用者要求）：API key 沒設定、失效、額度用完或暫時不能用時降級處理，不卡住。
// - exa：讀不到的網站改向 Exa 拿內容。key 失效（401／403）或額度用完（402）時暫停 SERVICE_RETRY_SECONDS，
//   期間讀不到的網站照原本標「待人工補充」；到期再試一次。其他錯誤只這一則改標待人工補充。
// - gemini：YouTube 影片沒有字幕時請 Gemini 看影片（ADR 0009 Q53）。key 失效（401／403）時暫停，期間照原本的說明與章節整理；
//   額度用完（429）、逾時與影片不能讀只這一支影片少了重點。
// - youtube：YouTube Data API 失敗時本來就改用 oEmbed（只有標題與作者），這裡只記狀態給失敗通知用，不暫停。
// - cloudflare：讀官方用量（#332）。權杖失效時只看 Gleaner 自己算的用量，每 15 分鐘的排程照常再試，不暫停。
// 狀態記在 meta service:<名稱>（0 正常；其他是最近一次失敗的 HTTP 狀態碼），失敗通知由 alerts 送一次。
import type { InboxHost } from "./host.ts";
import { log } from "../log.ts";

export const SERVICE_NAMES = ["exa", "youtube", "gemini", "cloudflare"] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];
/** key 失效或額度用完時，隔多久再試一次。 */
export const SERVICE_RETRY_SECONDS = 6 * 3600;
/** 要暫停的狀態碼：key 失效或沒有權限（401、403）、額度用完（402）。 */
const PAUSE_STATUSES = new Set([401, 402, 403]);

export class Services {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 記下一次呼叫的結果：0 成功（解除失敗狀態）；其他是 HTTP 狀態碼。pause 為 true 時 key 失效與額度用完會暫停。 */
  record(name: ServiceName, status: number, { pause = false }: { pause?: boolean } = {}): void {
    const { store } = this.host;
    if (status === 0) {
      if (store.meta(`service:${name}`)) store.setMeta(`service:${name}`, 0);
      return;
    }
    // 暫時性錯誤（連線失敗、限流、伺服器錯誤）不記成服務失效，只這一則降級。
    if (!PAUSE_STATUSES.has(status) && status !== 400) return;
    store.setMeta(`service:${name}`, status);
    if (pause && PAUSE_STATUSES.has(status)) {
      store.setMeta(`service_retry:${name}`, this.host.clock() + SERVICE_RETRY_SECONDS);
    }
    log("WARN", `service_${name}_failed`, { status });
  }

  /** 暫停中（key 失效或額度用完，還沒到再試的時間）。 */
  paused(name: ServiceName, now = this.host.clock()): boolean {
    const { store } = this.host;
    return PAUSE_STATUSES.has(store.meta(`service:${name}`)) && store.meta(`service_retry:${name}`) > now;
  }

  /** 目前的失敗狀態（給失敗通知用）。 */
  status(name: ServiceName): number {
    return this.host.store.meta(`service:${name}`);
  }
}
