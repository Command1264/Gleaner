// 卡片資料庫的設定狀態（#224）：integration 沒連上、沒有權限或欄位不對時，自動整理先暫停（不算失敗次數），
// 每 10 分鐘重新檢查一次，修好就自動繼續；Telegram 只通知一次（alerts.ts）。/status 會立即檢查。
// meta：cards_problem 是問題代碼（core/notion-check.ts 的 problemCode，0 正常），cards_problem_fields 是缺少的欄位，
// cards_recheck_at 是下次重新檢查的時間。
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import { MISSING_FIELDS, type NotionCheck, problemCode } from "../core/notion-check.ts";
import type { InboxHost } from "./host.ts";

export const CARDS_RECHECK_SECONDS = 600;
/** 收到分享時檢查卡片資料庫的最短間隔：一次轉傳很多則時只檢查一次。 */
export const CARDS_SHARE_CHECK_SECONDS = 60;

export class CardsSetup {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 目前記下的問題代碼；0 是正常（或還沒檢查過）。 */
  problem(): number {
    return this.host.store.meta("cards_problem");
  }

  /** 欄位不對時缺少的欄位名稱。 */
  fields(): string[] {
    return this.host.store.metaText("cards_problem_fields").split("\n").filter(Boolean);
  }

  /** 記下的狀態，給首頁與管理畫面（不呼叫 Notion）；沒有卡片資料庫時回 null。 */
  saved(): NotionCheck | null {
    if (!this.host.cards) return null;
    const code = this.problem();
    if (code === MISSING_FIELDS) return { state: "missing_fields", fields: this.fields() };
    if (code === 401) return { state: "unauthorized" };
    if (code === 403) return { state: "forbidden" };
    if (code === 404) return { state: "not_found" };
    return { state: "ok" };
  }

  /**
   * 實際讀一次卡片資料庫並記下結果；沒有卡片資料庫時回 null。
   * 限流或連不上不是設定問題：不改記下的狀態，回 rate_limited／unreachable。
   */
  async check(): Promise<NotionCheck | null> {
    const cards = this.host.cards;
    if (!cards?.check) return null;
    try {
      const result = await cards.check();
      this.host.store.setMeta("cards_checked_at", this.host.clock());
      this.record(problemCode(result), result.state === "missing_fields" ? result.fields : []);
      return result;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.status === 429) return { state: "rate_limited", seconds: error.retryAfter ?? 60 };
      return { state: "unreachable" };
    }
  }

  /** 記下問題（code 0 是正常）。狀態改變時寫 log。 */
  record(code: number, fields: readonly string[] = []): void {
    const { store } = this.host;
    const before = this.problem();
    store.setMeta("cards_problem", code);
    store.setMeta("cards_problem_fields", fields.join("\n"));
    store.setMeta("cards_recheck_at", code ? this.host.clock() + CARDS_RECHECK_SECONDS : 0);
    if (before !== code) log(code ? "WARN" : "INFO", code ? "cards_setup_problem" : "cards_setup_ok", { status: code });
    // 修好了：因為設定問題暫停的分享立刻排回去，不必等原本的重新檢查時間。
    if (before && !code) {
      this.host.sql.exec(`UPDATE sources SET organize_next_at = ? WHERE organize_state = 'pending' AND organize_reason LIKE '%:setup'`,
        this.host.clock());
    }
  }

  /** 卡片資料庫有問題、還沒到重新檢查的時間：自動整理先不做（通道也不派，否則會反覆派出又馬上返回）。 */
  paused(now: number): boolean {
    return this.problem() !== 0 && this.recheckAt() > now;
  }

  /**
   * 收到分享、寫進收件匣之後，送出第一則回覆之前：檢查卡片資料庫（使用者 2026-12-18 驗收回饋）。
   * 有問題時第一則回覆就說明暫停，不先寫「排隊中」；修好了也能馬上恢復，不必等重新檢查的時間。
   * 一分鐘內檢查過就不再檢查；失敗只記 log，不影響回覆。
   */
  async checkOnShare(now: number): Promise<void> {
    if (now - this.host.store.meta("cards_checked_at") < CARDS_SHARE_CHECK_SECONDS) return;
    try {
      await this.check();
    } catch (error) {
      log("WARN", "cards_share_check_failed", { state: error instanceof Error ? error.name : "unknown" });
    }
  }

  /** 下次重新檢查的時間；沒有問題時為 0。 */
  recheckAt(): number {
    return this.problem() ? this.host.store.meta("cards_recheck_at") : 0;
  }

  /**
   * 自動整理可以動卡片資料庫嗎：沒有記下問題就可以；有問題時，到了重新檢查的時間就檢查一次，修好了才可以。
   */
  async usable(now: number): Promise<boolean> {
    if (!this.problem()) return true;
    if (now < this.recheckAt()) return false;
    const result = await this.check();
    if (!result || result.state === "rate_limited" || result.state === "unreachable") {
      // 限流或連不上：等一下再檢查，不把它當成修好了。
      this.host.store.setMeta("cards_recheck_at", now + CARDS_RECHECK_SECONDS);
      return false;
    }
    return !this.problem();
  }
}
