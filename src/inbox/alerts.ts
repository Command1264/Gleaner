// 給擁有者的通知：失敗通知與用量通知（架構第 3 節「用量與熔斷」，issue #44、#51；#53 從 InboxDO 拆出）。
import { breakNotice, levelRank, periodId, r2PauseNotice, recoverNotice, warnNotice } from "../core/usage.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";
import { type CountRow, REPLIES_NEEDING_CHECK_SQL, retryDelay } from "./store.ts";
import { SERVICE_NAMES, type ServiceName } from "./services.ts";
import { CHECK_NOTICE_KEY } from "./usage-check.ts";
import { problemText } from "../core/notion-check.ts";
import { cardDifferenceText } from "../core/status-text.ts";
import type { CardDifference } from "../card-check.ts";

// 兩次失敗通知至少相隔這麼久，避免一連串失敗變成一連串通知。
export const ALERT_INTERVAL_SECONDS = 3600;
const BUDGET_WARN_RATIO = 0.8;
// Claude API key 被拒時的提醒（架構第 3 節「自動分類」）。換 key 的步驟見 .env.example。
const CLAUDE_KEY_STEPS = "請到 https://platform.claude.com/settings/keys 建立新 key，更新 secrets\\gleaner.env 的 ANTHROPIC_API_KEY 後重新部署。";
// API 額度用完（#151）：Max 方案每月的 API 額度在方案扣款後入帳、要先在 claude.ai 連結 Console 組織才領得到（平台查證 E2a）。
const CLAUDE_CREDIT_STEPS = "到 https://platform.claude.com/settings/billing 儲值，或等下次 API 額度入帳；之後每 6 小時自動再試一次，分享照常存入收件匣。";
// 外部服務失效（#140）：說明已經怎麼降級、要怎麼修。
const SERVICE_TEXT: Record<ServiceName, (status: number) => string> = {
  exa: (status) => `Gleaner 的 Exa API ${status === 402 ? "額度用完了（402）" : `key 失效或沒有權限（${status}）`}：`
    + "讀不到的網站暫時改回標「待人工補充」，每 6 小時自動再試一次。"
    + (status === 402 ? "到 https://dashboard.exa.ai 確認額度。" : "請到 https://dashboard.exa.ai 建立新 key，更新 secrets\\gleaner.env 的 EXA_API_KEY 後重新部署。"),
  youtube: (status) => `Gleaner 的 YouTube Data API 無法使用（HTTP ${status}：key 失效、沒有權限或今天的額度用完）：`
    + "YouTube 影片暫時改用 oEmbed，只讀得到標題與作者。key 失效時請更新 secrets\\gleaner.env 的 YOUTUBE_API_KEY 後重新部署。",
  cloudflare: (status) => `Gleaner 讀不到 Cloudflare 官方用量（${status}：權杖失效、沒有權限或帳號 ID 不對）：`
    + "暫時只用自己算的用量判斷要不要暫停。"
    + "請到 https://dash.cloudflare.com/profile/api-tokens 檢查權杖，更新 secrets\\gleaner.env 的 GLEANER_USAGE_TOKEN 後重新部署。",
  gemini: (status) => `Gleaner 的 Gemini API key 失效或沒有權限（${status}）：`
    + "沒有字幕的 YouTube 影片暫時只用說明與章節整理，每 6 小時自動再試一次。"
    + "請到 https://aistudio.google.com 建立新 key，更新 secrets\\gleaner.env 的 GEMINI_API_KEY 後重新部署。",
};
const CLAUDE_AUTH_TEXT: Record<number, string> = {
  402: "Gleaner 的 Claude API 額度用完了（自動整理暫停）",
  401: "Gleaner 的 Claude API key 失效或已過期（401）",
  403: "Gleaner 的 Claude API key 沒有權限使用分類模型（403）",
};
/** OpenAI 相容服務失效（#21）：每種用途怎麼處理都寫清楚。 */
const openAiText = (status: number): string =>
  `Gleaner 的 OpenAI 相容服務${status === 402 ? "額度用完了（402）" : `拒絕了 API key（${status}）`}：`
  + (status === 402 ? "要付費的模型先停用，免費的照用。" : "")
  + "用它的分類改用下一個模型，看圖與聯想詞改用 Gemma 4，整理與稽核先暫停；每 6 小時自動再試一次。"
  + (status === 402 ? "請到那個服務的後台確認額度。" : "請更新 secrets\\gleaner.env 的 OPENAI_API_KEY 後重新部署。");
const RESUME_NOTE = "分享都已保存，修好後會自動繼續（每 10 分鐘重試一次，或傳 /status 立即檢查）。";
const NOTION_PROBLEM_TEXT: Record<number, string> = {
  1: "Gleaner 無法寫入 Notion：設定缺漏。分享都已保存，補上設定後會自動繼續。",
  401: `Gleaner 無法寫入 Notion：權杖失效，需要更新 NOTION_TOKEN。${RESUME_NOTE}`,
  403: `Gleaner 無法寫入 Notion 收件匣：${problemText("inbox", 403)}${RESUME_NOTE}`,
  404: `Gleaner 無法寫入 Notion：${problemText("inbox", 404)}${RESUME_NOTE}`,
};
/** 卡片資料庫的設定問題（#224）：自動整理暫停。 */
const cardsProblemText = (code: number, fields: readonly string[]): string =>
  `Gleaner 的自動整理暫停了（卡片資料庫）：${problemText("cards", code, fields)}`
  + "分享都留在收件匣，修好後會自動繼續（每 10 分鐘檢查一次，或傳 /status 立即檢查）。";
// 失敗通知記下的計數（meta alert_*）；發送前先記下，被拒絕時還原。
const ALERT_KEYS = ["alert_events", "alert_replies", "alert_notion", "alert_budget", "alert_claude", "alert_openai", "alert_cards"];

/** 這次要記下的問題狀態（送出失敗通知時寫進 meta alert_*）。 */
export interface AlertState {
  events: number;
  replies: number;
  /** Notion 整體的問題：0 沒有；1 設定缺漏；401／403／404 佇列因 Notion 不能用而暫停。 */
  notionProblem: number;
  /** 本月已提醒的費用等級：0、80、100。 */
  budget: number;
  /** 付費模型的金鑰狀態：0 正常；401／403 被拒。 */
  claudeAuth: number;
  /** 同 claudeAuth，OpenAI 相容服務的（#21）。 */
  openaiAuth: number;
  /** 外部服務的失敗狀態（#140）：0 正常；其他是 HTTP 狀態碼。 */
  services: Record<ServiceName, number>;
  /** 卡片資料庫的設定問題（#224）：0 正常；其他見 core/notion-check.ts 的 problemCode。 */
  cards: number;
}

/** Worker 直接送過的用量通知：那一天每個項目通知到哪一級（#332）。 */
export interface UsageNote { day: string; levels: Record<string, string> }

/** 記下前的 meta 值，被明確拒絕時用來還原。 */
type Previous = Array<[string, string | number]>;

export class Alerts {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /**
   * 需要主動通知的問題：網址沒有寫進 Notion（回覆只會被編輯，編輯不會跳通知）、Bot 回覆本身沒送達或被拒絕，
   * 以及 Notion 設定缺漏。只回傳「比上次通知時多出來」的問題；已解決的問題會被忘掉，之後再發生還會通知。
   * 只讀不寫（issue #53）：「忘掉已解決的問題」由 alert() 寫入；這裡用記下的值與目前狀態較小的那個比較，結果相同。
   */
  alertLines(): string[] {
    return this.check().lines;
  }

  /** alertLines 的計算，連同送出時要記下的狀態。 */
  check(): { lines: string[]; state: AlertState } {
    const { host } = this;
    const { store } = host;
    const events = host.sql.exec<CountRow>("SELECT count(*) AS n FROM events WHERE state IN ('review', 'blocked')").one().n;
    const replies = host.sql.exec<CountRow>(REPLIES_NEEDING_CHECK_SQL).one().n;
    const waiting = host.sql.exec("SELECT 1 FROM events WHERE state IN ('pending', 'uncertain') LIMIT 1").toArray().length > 0;
    // Notion 整體的問題：1 = 設定缺漏；401／403／404 = 佇列因 Notion 不能用而暫停。只在有分享在等時才算。
    const notionProblem = !waiting ? 0 : !host.writer.notionReady() ? 1 : store.meta("notion_down");
    const claudeAuth = host.classifier ? host.governor.authOf("anthropic") : 0;
    const openaiAuth = host.classifier ? host.governor.authOf("openai") : 0;
    // 已解決的問題視為忘掉：計數降到目前的值，Notion 與金鑰的問題消失時視為 0（實際寫入在 forgetResolved）。
    const notedEvents = Math.min(store.meta("alert_events"), events);
    const notedReplies = Math.min(store.meta("alert_replies"), replies);
    const notedNotion = notionProblem ? store.meta("alert_notion") : 0;
    const notedClaude = claudeAuth ? store.meta("alert_claude") : 0;
    const cards = host.cardWriter ? host.cardsSetup.problem() : 0;
    const lines: string[] = [];
    if (events > notedEvents) {
      lines.push(`Gleaner 需要人工檢查：${events} 個網址沒有寫進 Notion。傳 /status 查看。`);
    }
    if (replies > notedReplies) {
      lines.push(`Gleaner 需要人工檢查：${replies} 則 Bot 回覆沒有確認送達或被拒絕。傳 /status 查看。`);
    }
    if (notionProblem && notionProblem !== notedNotion) {
      lines.push(NOTION_PROBLEM_TEXT[notionProblem] ?? NOTION_PROBLEM_TEXT[404]);
    }
    if (claudeAuth && claudeAuth !== notedClaude) {
      const fallback = host.classifier?.models?.find((m) => !m.paid || m.provider === "openai")?.name;
      lines.push(`${CLAUDE_AUTH_TEXT[claudeAuth] ?? CLAUDE_AUTH_TEXT[401]}，` +
        `${fallback ? `自動分類暫時改用 ${fallback}` : "自動分類會一直失敗"}。${claudeAuth === 402 ? CLAUDE_CREDIT_STEPS : CLAUDE_KEY_STEPS}`);
    }
    if (openaiAuth && openaiAuth !== store.meta("alert_openai")) lines.push(openAiText(openaiAuth));
    // 卡片資料庫的設定問題（#224）：每個狀態通知一次；修好後忘掉。
    if (cards && cards !== store.meta("alert_cards")) lines.push(cardsProblemText(cards, host.cardsSetup.fields()));
    // 外部服務失效（#140）：每個狀態通知一次；恢復後忘掉，之後再失效還會通知。
    const services = Object.fromEntries(SERVICE_NAMES.map((name) => [name, host.services.status(name)])) as Record<ServiceName, number>;
    for (const name of SERVICE_NAMES) {
      if (services[name] && services[name] !== store.meta(`alert_service:${name}`)) lines.push(SERVICE_TEXT[name](services[name]));
    }
    // 分類費用：每月各提醒一次（用到 80%、到上限）。換月時記下的等級視為 0（governor.alertBudget）。
    const notedBudget = host.governor.alertBudget();
    let budget = notedBudget;
    if (host.classifier) {
      const spend = host.governor.monthSpend();
      const level = spend >= host.budgetUsd ? 100 : spend >= host.budgetUsd * BUDGET_WARN_RATIO ? 80 : 0;
      if (level > notedBudget) {
        budget = level;
        lines.push(level === 100
          ? (host.classifier.hasFree
            ? `Gleaner 本月自動分類費用已達上限（約 US$${spend.toFixed(2)}），改用免費模型分類，下個月自動恢復；收件照常。`
            : `Gleaner 本月自動分類費用已達上限（約 US$${spend.toFixed(2)}），已停止分類，下個月自動恢復；收件照常。`)
          : `Gleaner 本月自動分類費用已用到上限的 80%（約 US$${spend.toFixed(2)}）。`);
      }
    }
    return { lines, state: { events, replies, notionProblem, budget, claudeAuth, openaiAuth, services, cards } };
  }

  /** 忘掉已解決的問題：記下的計數降到目前的值，Notion 與金鑰的問題消失時歸零（之後再發生還會通知）。 */
  /** 已解決的問題計數降到目前的值（只在有 Telegram 與擁有者時，和通知的條件相同）。alarm 結束時呼叫。 */
  forgetResolvedAlerts(): void {
    const { host } = this;
    if (!host.telegram.token || host.owner === null) return;
    this.forgetResolved(this.check().state);
  }

  private forgetResolved(state: AlertState): void {
    const { store } = this.host;
    if (state.events < store.meta("alert_events")) store.setMeta("alert_events", state.events);
    if (state.replies < store.meta("alert_replies")) store.setMeta("alert_replies", state.replies);
    if (!state.notionProblem && store.meta("alert_notion")) store.setMeta("alert_notion", 0);
    if (!state.claudeAuth && store.meta("alert_claude")) store.setMeta("alert_claude", 0);
    if (!state.openaiAuth && store.meta("alert_openai")) store.setMeta("alert_openai", 0);
    if (!state.cards && store.meta("alert_cards")) store.setMeta("alert_cards", 0);
    for (const name of SERVICE_NAMES) {
      if (!state.services[name] && store.meta(`alert_service:${name}`)) store.setMeta(`alert_service:${name}`, 0);
    }
  }

  /** 失敗通知：另發一則訊息給擁有者。發送前先記下，結果不明時不補發；被明確拒絕（含 429）才之後重送。 */
  async alert(): Promise<void> {
    const { host } = this;
    const { store } = host;
    if (!host.telegram.token || host.owner === null) return;
    host.governor.rolloverMonth();
    const { lines, state } = this.check();
    this.forgetResolved(state);
    if (!lines.length) return;
    const now = host.clock();
    if (store.pausedUntil("telegram_pause") > now || store.meta("alert_retry_at") > now
      || now < store.meta("alert_at") + ALERT_INTERVAL_SECONDS) return;
    const previous: Previous = [...ALERT_KEYS, ...SERVICE_NAMES.map((n) => `alert_service:${n}`), "alert_at"]
      .map((key) => [key, store.meta(key)]);
    store.setMeta("alert_budget", state.budget);
    store.setMeta("alert_events", state.events);
    store.setMeta("alert_replies", state.replies);
    store.setMeta("alert_notion", state.notionProblem);
    store.setMeta("alert_claude", state.claudeAuth);
    store.setMeta("alert_openai", state.openaiAuth);
    store.setMeta("alert_cards", state.cards);
    for (const name of SERVICE_NAMES) store.setMeta(`alert_service:${name}`, state.services[name]);
    store.setMeta("alert_at", now);
    await this.notifyOwner(lines, previous, "alert", "alert_retry_at");
  }

  /**
   * 用量通知：每個項目每個週期，到 80% 提醒一次、到 95% 通知熔斷一次；週期換了、上一期熔斷過就通知恢復。
   * meta usage_note:<項目> 記「週期:已通知的等級」；R2 暫停（VaultDO 回報）記在 usage_note:r2。
   * 送出與失敗規則見 notifyOwner；其他拒絕等一小時再送（#44）。
   */
  async usageNotices(): Promise<void> {
    const { host } = this;
    const { store } = host;
    if (!host.telegram.token || host.owner === null) return;
    const now = host.clock();
    if (store.pausedUntil("telegram_pause") > now || store.meta("usage_notice_retry_at") > now) return;
    const rows = await host.governor.rows();
    const lines: string[] = [];
    const updates: Array<[string, string]> = [];
    for (const row of rows) {
      const period = periodId(row.period, now);
      const [notedPeriod, notedLevel = "ok"] = store.metaText(`usage_note:${row.key}`).split(":");
      let noted = notedPeriod === period ? notedLevel : "ok";
      if (notedPeriod && notedPeriod !== period && notedLevel === "break" && row.level !== "break") lines.push(recoverNotice(row));
      if (levelRank(row.level) > levelRank(noted)) {
        const at = { now, timeZone: host.timeZone };
        lines.push(row.level === "break" ? breakNotice(row, at) : warnNotice(row, at));
        noted = row.level;
      }
      const value = `${period}:${noted}`;
      if (value !== store.metaText(`usage_note:${row.key}`)) updates.push([`usage_note:${row.key}`, value]);
    }
    const vaultPause = store.metaText("vault_pause");
    if (vaultPause && vaultPause !== store.metaText("usage_note:r2")) {
      lines.push(r2PauseNotice(vaultPause.split(":")[1]));
      updates.push(["usage_note:r2", vaultPause]);
    }
    const previous: Previous = updates.map(([key]) => [key, store.metaText(key)]);
    for (const [key, value] of updates) store.setMeta(key, value);
    if (!lines.length) return;
    await this.notifyOwner(lines, previous, "usage_notice", "usage_notice_retry_at");
  }

  /**
   * 併入 Worker 直接送過的用量通知（#332，這裡沒回應的那段時間）：同一個門檻不再送，隔天照樣通知恢復。
   * 回傳有沒有前幾天的（要叫醒 alarm 才會通知恢復）。
   */
  mergeUsageNotes(notes: readonly UsageNote[]): boolean {
    const { store } = this.host;
    const today = periodId("day", this.host.clock());
    let past = false;
    for (const { day, levels } of notes) {
      for (const [key, level] of Object.entries(levels)) {
        const [period, noted = "ok"] = store.metaText(`usage_note:${key}`).split(":");
        if (period > day || (period === day && levelRank(noted) >= levelRank(level))) continue;
        store.setMeta(`usage_note:${key}`, `${day}:${level}`);
        if (day < today) past = true;
      }
    }
    return past;
  }

  /** 今天已經通知或馬上會通知的等級，交給 Worker 記住：之後這裡沒回應時，它才不會再送一次。 */
  usageNoteLevels(keys: readonly string[], official: Record<string, string>): Record<string, string> {
    const today = periodId("day", this.host.clock());
    return Object.fromEntries(keys.flatMap((key) => {
      const [period, noted = "ok"] = this.host.store.metaText(`usage_note:${key}`).split(":");
      const own = period === today ? noted : "ok";
      const level = levelRank(official[key] ?? "ok") > levelRank(own) ? official[key] : own;
      return level === "ok" ? [] : [[key, level]];
    }));
  }

  /** 每日核對發現差太多的通知（#332，usage-check.ts 記下）；送出與失敗規則見 notifyOwner。 */
  async usageCheckNotice(): Promise<void> {
    const { host } = this;
    const { store } = host;
    const text = store.metaText(CHECK_NOTICE_KEY);
    if (!text || !host.telegram.token || host.owner === null) return;
    if (Math.max(store.pausedUntil("telegram_pause"), store.meta("official_check_retry_at")) > host.clock()) return;
    store.setMeta(CHECK_NOTICE_KEY, "");
    await this.notifyOwner([text], [[CHECK_NOTICE_KEY, text]], "official_check", "official_check_retry_at");
  }

  /** 記下要通知的卡片（#308）；同一張只留最新的一次。 */
  addCardDifferences(cards: readonly CardDifference[]): void {
    const { store } = this.host;
    const waiting = JSON.parse(store.metaText("card_diffs") || "[]") as CardDifference[];
    store.setMeta("card_diffs", JSON.stringify([...waiting.filter((w) => !cards.some((c) => c.id === w.id)), ...cards]));
  }

  /** 直接寫入的內容和 Notion 不一樣（#308）：一次列出，送出與失敗規則見 notifyOwner。 */
  async cardNotice(): Promise<void> {
    const { host } = this;
    const { store } = host;
    const saved = store.metaText("card_diffs");
    if (!saved || !host.telegram.token || host.owner === null) return;
    if (Math.max(store.pausedUntil("telegram_pause"), store.meta("card_diffs_retry_at")) > host.clock()) return;
    const cards = JSON.parse(saved) as CardDifference[];
    store.setMeta("card_diffs", "");
    const { rejected } = await this.notifyOwner([cardDifferenceText(cards)], [], "card_diffs", "card_diffs_retry_at");
    if (!rejected) return;
    // 沒送出：放回去；送的期間又回報的同一張用新的。
    const newer = JSON.parse(store.metaText("card_diffs") || "[]") as CardDifference[];
    store.setMeta("card_diffs", saved);
    this.addCardDifferences(newer);
  }

  /**
   * 給擁有者的通知（失敗通知與用量通知共用一條路與同一套重送規則，#51）。呼叫前已先記下「已通知」，previous 是記下前的值：
   * - 結果不明（5xx、408、網路）：不補發，避免重複。
   * - 被明確拒絕（4xx）：代表沒送出，還原 previous 之後重送。429 依 Retry-After 暫停 Telegram；
   *   其他拒絕把 retryKey 設成 ALERT_INTERVAL_SECONDS 之後，等滿間隔再試，alarm 不會立刻重來空轉。
   */
  async notifyOwner(lines: string[], previous: Previous, event: string, retryKey: string,
    options: { silent?: boolean } = {}): Promise<{ rejected: boolean; status: number }> {
    const { host } = this;
    try {
      // 呼叫端已確認 owner 不是 null。silent：靜音送出（部署通知，#124）。
      await host.telegram.notify(Number(host.owner), lines.join("\n"), options);
      log("INFO", `${event}_sent`, { count: lines.length });
      return { rejected: false, status: 0 };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
      if (rejected) for (const [key, value] of previous) host.store.setMeta(key, value);
      if (error.status === 429) host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
      else if (rejected) host.store.setMeta(retryKey, host.clock() + ALERT_INTERVAL_SECONDS);
      log("WARN", `${event}_failed`, { status: error.status });
      return { rejected, status: error.status };
    }
  }

  /** 通知相關的下一次醒來時間：被拒絕的用量通知、還沒送出的 R2 暫停通知，以及因為間隔還沒到而延後的失敗通知。 */
  wakeAt(now: number): number[] {
    const { host } = this;
    const { store } = host;
    const candidates: number[] = [];
    // 被拒絕的用量通知：到重送時間醒來，不要等到週期換了才發現。
    const noticeRetry = store.meta("usage_notice_retry_at");
    if (noticeRetry > now) candidates.push(noticeRetry);
    // VaultDO 回報、還沒送出的 R2 暫停通知（送通知途中才回報時，不能因為沒有其他工作就刪掉 alarm）。
    const vaultPause = store.metaText("vault_pause");
    if (host.telegram.token && host.owner !== null && vaultPause && vaultPause !== store.metaText("usage_note:r2")) {
      candidates.push(Math.max(now, noticeRetry, store.pausedUntil("telegram_pause")));
    }
    if (host.telegram.token && host.owner !== null && store.metaText("card_diffs")) {
      candidates.push(Math.max(now, store.meta("card_diffs_retry_at"), store.pausedUntil("telegram_pause")));
    }
    if (host.telegram.token && host.owner !== null && store.metaText(CHECK_NOTICE_KEY)) {
      candidates.push(Math.max(now, store.meta("official_check_retry_at"), store.pausedUntil("telegram_pause")));
    }
    // 有該發卻因為間隔還沒到而延後的通知。
    if (host.telegram.token && host.owner !== null && this.alertLines().length) {
      candidates.push(Math.max(store.meta("alert_at") + ALERT_INTERVAL_SECONDS, store.meta("alert_retry_at"), store.pausedUntil("telegram_pause")));
    }
    return candidates;
  }
}
