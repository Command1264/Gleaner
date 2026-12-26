// 用量、熔斷與分類預算（架構第 3 節「用量與熔斷」、「自動分類」；issue #53 從 InboxDO 拆出）。
import type { Provider } from "../core/openai-config.ts";
import type { AiKind, CacheKindStats, CacheStats, ClaudeKind, OfficialView, UsageHistoryRow, UsageRow } from "../core/usage.ts";
import { AI_KINDS, CLAUDE_KINDS, HISTORY_KEYS, isClaudeKind, breakState, levelRank, mergeHistory, pauseText, periodId, resetAt, resumeText, usageRows } from "../core/usage.ts";
import { type OfficialSnapshot, type OfficialUsage, officialTotals, officialView } from "../core/official-usage.ts";
import { log } from "../log.ts";
import { addTotals } from "../usage-meter.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";
import { released } from "../rpc.ts";

// 自動分類：每月花費上限預設 US$100（2026-11-29 使用者決定，配合每月的 Claude API 額度），可用 GLEANER_MONTHLY_BUDGET_USD 改。
// 用到 80% 先提醒；到上限後跳過付費模型，只用免費模型分類；沒有免費模型時停止分類（收件照常）。
export const MONTHLY_BUDGET_USD = 100;
// VaultDO 的用量最多每 10 分鐘問一次（記在記憶體）；熔斷判斷用兩個 Durable Object 的合計。
const VAULT_USAGE_SECONDS = 600;
/** meta：今天的 Cloudflare 官方用量（OfficialSnapshot 的 JSON，#332）。 */
const OFFICIAL_KEY = "official_usage";
// 通知 VaultDO 暫停或恢復匯出失敗時，隔多久再試。
const VAULT_BREAK_RETRY_SECONDS = 60;

/** Claude API 額度用完時，隔多久再試一次付費模型（#151）。 */
export const CREDIT_RETRY_SECONDS = 6 * 3600;

/** 每個供應者的金鑰狀態與暫停到什麼時候（meta 的名稱）；各自分開，一家的額度用完不影響另一家（#21）。 */
const PROVIDER_META: Readonly<Record<Provider, { auth: string; retry: string }>> = {
  anthropic: { auth: "claude_auth", retry: "claude_credit_retry_at" },
  openai: { auth: "openai_auth", retry: "openai_credit_retry_at" },
};
const PROVIDERS = Object.keys(PROVIDER_META) as Provider[];

/** 判斷能不能呼叫時要看的模型資料；沒寫供應者的當成 Claude，沒寫 paid 的當成會花錢。 */
export interface ModelInfo { provider?: Provider; paid?: boolean }

/** 每月花費上限（美元）：GLEANER_MONTHLY_BUDGET_USD 是正數時用它，否則用預設值。 */
export function budgetFromEnv(env: { GLEANER_MONTHLY_BUDGET_USD?: unknown } | null | undefined): number {
  const value = Number(env?.GLEANER_MONTHLY_BUDGET_USD);
  return Number.isFinite(value) && value > 0 ? value : MONTHLY_BUDGET_USD;
}

/**
 * 每月 Claude 預算的換月日（#151）：GLEANER_BUDGET_RESET_DAY 是 1～28 的整數時用它，否則每月 1 日。
 * 設成 API 額度的入帳日，預算週期就和實際能用的額度對齊（29～31 日不是每個月都有，所以不接受）。
 */
export function budgetResetDayFromEnv(env: { GLEANER_BUDGET_RESET_DAY?: unknown } | null | undefined): number {
  const raw = String(env?.GLEANER_BUDGET_RESET_DAY ?? "").trim();
  const day = /^\d{1,2}$/u.test(raw) ? Number(raw) : NaN;
  return day >= 1 && day <= 28 ? day : 1;
}

/** 這個時間所在的預算週期：每月 day 日 00:00（UTC）開始，回傳開始那個月，例如 202611。 */
export function budgetPeriod(nowSeconds: number, day: number): number {
  const d = new Date(nowSeconds * 1000);
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth() + 1;
  if (d.getUTCDate() < day) {
    month -= 1;
    if (month === 0) { month = 12; year -= 1; }
  }
  return year * 100 + month;
}

/** 這個時間所在的預算週期從什麼時候開始（epoch 秒，UTC 的 day 日 00:00）。 */
export function budgetPeriodStart(nowSeconds: number, day: number): number {
  const period = budgetPeriod(nowSeconds, day);
  return Date.UTC(Math.floor(period / 100), period % 100 - 1, day) / 1000;
}

/** 下一次換月的時間（epoch 秒，UTC 的 day 日 00:00）。 */
export function budgetResetAt(nowSeconds: number, day: number): number {
  const period = budgetPeriod(nowSeconds, day);
  return Date.UTC(Math.floor(period / 100), period % 100, day) / 1000;
}

export class Governor {
  private readonly host: InboxHost;
  /** VaultDO 最近一次回報的用量與時間（記憶體，最多 10 分鐘問一次）。 */
  private vaultUsage: { at: number; totals: Record<string, number> } | null = null;
  /** 目前自動熔斷的組別（alarm 開始時 updateBreaks 依用量重算）；只有 governor 能改，其他模組用 paused() 讀（#53）。 */
  private breaks = new Set<string>();
  /** 通知 VaultDO 暫停或恢復失敗時，什麼時候再試（記憶體；0 = 沒有失敗）。 */
  private vaultBreakRetryAt = 0;
  /** 官方數字到了更高的門檻、updateBreaks 還沒套用（記憶體）：alarm 跑到一半才收到時，結束後要馬上再醒來。 */
  private officialPending = false;
  /** 什麼時候要把官方數字帶給 VaultDO（不等 10 分鐘的間隔；記憶體，null = 不用）。 */
  private vaultSendAt: number | null = null;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /**
   * 手動暫停到什麼時候（epoch 秒，0 = 沒有）。使用者的保險（2026-12-24）：自己算的用量可能不準，不必等自動熔斷。
   * 存在 meta，重新部署後仍有效；記的是下次每日重置的時間，過了就自動失效。暫停的工作和資料庫類（core）熔斷相同。
   */
  manualUntil(): number {
    const until = this.host.store.meta("manual_pause_until");
    return until > this.host.clock() ? until : 0;
  }

  /**
   * /pause：回傳回覆文字。在 ingest 的交易內呼叫，所以只改 meta；VaultDO 由接著的 alarm 通知（updateBreaks）。
   */
  pause(): string {
    const { host } = this;
    const again = this.manualUntil() > 0;
    const at = { now: host.clock(), timeZone: host.timeZone };
    host.store.setMeta("manual_pause_until", resetAt("day", at.now));
    log("INFO", "manual_pause", { state: "on" });
    return pauseText(at, again);
  }

  /** /resume：只解除手動暫停，自動熔斷照舊。回傳回覆文字；同 pause，在交易內呼叫。 */
  resume(): string {
    const { host } = this;
    const manual = this.manualUntil() > 0;
    const at = { now: host.clock(), timeZone: host.timeZone };
    host.store.setMeta("manual_pause_until", 0);
    log("INFO", "manual_pause", { state: "off" });
    return resumeText(at, { manual, auto: host.store.meta("usage_auto_break") > at.now });
  }

  /** 這個組別目前是否暫停：自動熔斷（core：資料庫類；ai：Workers AI；media：抽畫面），或手動暫停（算 core）。 */
  paused(group: string): boolean {
    return this.breaks.has(group) || (group === "core" && this.manualUntil() > 0);
  }

  /** 自動分類、補讀與讀附件是否暫停（資料庫類或 Workers AI 熔斷，或手動暫停）。 */
  aiPaused(): boolean {
    return this.paused("core") || this.paused("ai");
  }

  /** 取走模型呼叫的用量估算（Workers AI 的 Neurons、抽畫面次數）。 */
  recordModelUsage(): void {
    const read = this.host.reader?.takeUsage?.() ?? { neurons: 0, media: 0 };
    const models = this.host.classifier?.models ?? [];
    const classify = models.reduce((sum, m) => sum + (m.takeNeurons?.() ?? 0), 0);
    this.host.meter.add("ai_neurons", read.neurons + classify);
    this.host.meter.add("media", read.media);
  }

  /** 兩個 Durable Object 本週期的用量合計（VaultDO 的部分最多 10 分鐘問一次）。 */
  async usageTotals(): Promise<Record<string, number>> {
    const { host } = this;
    const now = host.clock();
    const send = this.vaultSendAt !== null && this.vaultSendAt <= now;
    if (host.vault && (send || !this.vaultUsage || now - this.vaultUsage.at >= VAULT_USAGE_SECONDS)) {
      if (send) this.vaultSendAt = null;
      let totals: Record<string, number>;
      try {
        totals = released(await host.vault.exchangeUsage(host.meter.totals(now), this.officialForVault()));
      } catch (error) {
        log("WARN", "vault_usage_failed", { status: statusOf(error) });
        totals = this.vaultUsage?.totals ?? {};
        // 等的時候可能又收到更高的官方數字（已設成馬上再帶），不要往後延。
        if (send) this.vaultSendAt ??= now + VAULT_USAGE_SECONDS;
      }
      this.vaultUsage = { at: now, totals };
    }
    return addTotals(host.meter.totals(now), this.vaultUsage?.totals);
  }

  /** 每個項目的目前狀態：Gleaner 自己的用量加上官方數字（#332）。/status、/usage、管理畫面與用量通知都用這一份。 */
  async rows(): Promise<UsageRow[]> {
    return usageRows(await this.usageTotals(), this.officialToday());
  }

  /** 管理畫面並排的兩邊用量；沒設定權杖時為 null（只畫原本的一條）。 */
  async officialView(): Promise<OfficialView | null> {
    const { host } = this;
    if (!host.officialEnabled) return null;
    return officialView(await this.usageTotals(), this.officialSnapshot(), { now: host.clock(), timeZone: host.timeZone });
  }

  private officialForVault(): OfficialSnapshot | null {
    const saved = this.officialSnapshot();
    return saved && { day: saved.day, totals: saved.totals };
  }

  private officialSnapshot(): OfficialSnapshot | null {
    return JSON.parse(this.host.store.metaText(OFFICIAL_KEY) || "null") as OfficialSnapshot | null;
  }

  /** 今天（UTC）的 Cloudflare 官方用量；沒設定權杖或還沒讀到時是空的。 */
  private officialToday(): Partial<OfficialUsage> {
    return officialTotals(this.officialSnapshot(), this.host.clock());
  }

  /**
   * 收下 Worker 查到的官方累計（day 是查詢當時的 UTC 日期）。不是今天的不收；同一天每個項目只增不減，
   * 之後讀不到或讀到較小的數字時，已經觸發的暫停維持到重置。回傳有沒有項目到了更高的門檻（要馬上重算熔斷並通知）。
   */
  recordOfficial(day: string, totals: Partial<OfficialUsage>): boolean {
    const { host } = this;
    if (day !== periodId("day", host.clock())) return false;
    const before = this.officialToday();
    const merged: Partial<OfficialUsage> = { ...before };
    for (const [key, value] of Object.entries(totals) as Array<[keyof OfficialUsage, number]>) merged[key] = Math.max(merged[key] ?? 0, value);
    const saved = this.officialSnapshot();
    const at = { ...(saved?.day === day ? saved.at : {}), ...Object.fromEntries(Object.keys(totals).map((key) => [key, host.clock()])) };
    host.store.setMeta(OFFICIAL_KEY, JSON.stringify({ day, totals: merged, at } satisfies OfficialSnapshot));
    const levels = usageRows({}, before);
    const raised = usageRows({}, merged).some((row, i) => levelRank(row.level) > levelRank(levels[i].level));
    if (raised) {
      this.officialPending = true;
      // VaultDO 自己判斷 Workers AI 的熔斷：下次重算時馬上把官方數字帶過去。上次問到的用量留著，問不到時才不會變成 0。
      if (host.vault) this.vaultSendAt = 0;
    }
    return raised;
  }

  /** 今天每個項目的官方數字到哪一級。 */
  officialLevels(): Record<string, string> {
    return Object.fromEntries(usageRows({}, this.officialToday()).map((r) => [r.key, r.level]));
  }

  /** 依用量重算熔斷的組別；資料庫類熔斷或手動暫停時也請 VaultDO 暫停匯出，到重置時間（只有這裡通知 VaultDO）。 */
  async updateBreaks(): Promise<unknown> {
    const { host } = this;
    this.officialPending = false;
    const { rows, groups, coreUntil } = breakState(await this.usageTotals(), host.clock(), this.officialToday());
    this.breaks = new Set(groups);
    // 自動分類是否被自動熔斷：存起來給 /resume 用（breaks 在記憶體，重啟後要等下一次 alarm 才有）。
    const auto = this.breaks.has("core") || this.breaks.has("ai") ? resetAt("day", host.clock()) : 0;
    if (auto !== host.store.meta("usage_auto_break")) host.store.setMeta("usage_auto_break", auto);
    const until = this.vaultUntil(coreUntil);
    if (host.reader) host.reader.framesPaused = this.breaks.has("media");
    if (host.vault && until !== host.store.meta("usage_vault_break")) {
      try {
        await host.vault.setUsageBreak(until);
        host.store.setMeta("usage_vault_break", until);
        this.vaultBreakRetryAt = 0;
      } catch (error) {
        this.vaultBreakRetryAt = host.clock() + VAULT_BREAK_RETRY_SECONDS;
        log("WARN", "vault_usage_break_failed", { status: statusOf(error) });
      }
    }
    return rows;
  }

  /** 記下付費模型的金鑰狀態（meta.claude_auth：0 正常、401／403 被拒、402 額度用完），給失敗通知用。 */
  recordModelAuth(): void {
    this.noteStatus("anthropic", this.host.classifier?.authStatus);
    const { classifier } = this.host;
    if (!classifier || !Number.isInteger(classifier.openaiStatus)) return;
    this.noteStatus("openai", classifier.openaiStatus, classifier.openaiPaid);
    // 看過就清掉：這一家也用在整理、看圖等地方，不能拿之前分類成功的狀態蓋掉它們剛記下的失效（#21）。
    classifier.openaiStatus = null;
  }

  /** 記下一次呼叫看出來的金鑰狀態（llm.ts 的 authStatusOf）；null 是看不出來，不改。paid 是呼叫的模型會不會花錢。 */
  noteStatus(provider: Provider, status: number | null | undefined, paid = true): void {
    if (!Number.isInteger(status)) return;
    if (status === 401 || status === 402 || status === 403) this.creditExhausted(Number(status), provider);
    else this.providerOk({ provider, paid });
  }

  /**
   * Claude API 額度用完（#151）：暫停付費模型 CREDIT_RETRY_SECONDS，期間分類改用免費模型、自動整理暫停；
   * 失敗通知由 alerts 送一次。暫停中又記到 402 不延長（到期才會再試一次）。
   */
  creditExhausted(status = 402, provider: Provider = "anthropic"): void {
    const { store } = this.host;
    const { auth, retry } = PROVIDER_META[provider];
    store.setMeta(auth, status);
    const now = this.host.clock();
    if (store.meta(retry) <= now) store.setMeta(retry, now + CREDIT_RETRY_SECONDS);
  }

  /** 呼叫成功：解除這一家額度用完或金鑰失效的狀態。免費模型成功只證明金鑰有效，不解除額度用完（#21）。 */
  providerOk({ provider = "anthropic", paid = true }: ModelInfo = {}): void {
    const { auth } = PROVIDER_META[provider];
    if (!paid && this.authOf(provider) === 402) return;
    if (this.host.store.meta(auth)) this.host.store.setMeta(auth, 0);
  }

  /** 這一家的金鑰狀態：0 正常或還沒呼叫過；401／403 被拒；402 額度用完。 */
  authOf(provider: Provider = "anthropic"): number {
    return this.host.store.meta(PROVIDER_META[provider].auth);
  }

  /** 這一家暫停到什麼時候（epoch 秒）。 */
  retryAt(provider: Provider = "anthropic"): number {
    return this.host.store.meta(PROVIDER_META[provider].retry);
  }

  /** 這個模型暫停中：key 失效（401／403，#140）或額度用完，到 retryAt 再試一次。額度用完不影響同一家的免費模型（#21）。 */
  providerPaused({ provider, paid = true }: ModelInfo = {}, now = this.host.clock()): boolean {
    return (paid ? [401, 402, 403] : [401, 403]).includes(this.authOf(provider)) && this.retryAt(provider) > now;
  }

  /** 現在能不能呼叫這個模型：會花錢的沒到預算上限，而且它的供應者不在暫停中。 */
  paidAllowed({ provider, paid = true }: ModelInfo = {}): boolean {
    return (!paid || this.monthSpend() < this.host.budgetUsd) && !this.providerPaused({ provider, paid });
  }

  /** 分類清單可能混用兩家：有 OpenAI 相容服務時逐個模型判斷，一家暫停時另一家照用（#21）。Workers AI 沒有供應者，一律可用。 */
  classifyOptions(): { allowPaid: boolean; allowed?: (model: ModelInfo) => boolean } {
    if (!this.host.classifier?.models?.some((m) => m.provider === "openai")) return { allowPaid: this.paidAllowed() };
    return { allowPaid: this.monthSpend() < this.host.budgetUsd, allowed: (model) => !model.provider || this.paidAllowed(model) };
  }

  /** 目前的預算週期，例如 202611（換月日見 budgetResetDayFromEnv，#151）。 */
  private month(): number {
    return budgetPeriod(this.host.clock(), this.host.budgetResetDay);
  }

  /** 下一次預算換月的時間（epoch 秒）。 */
  budgetResetAt(): number {
    return budgetResetAt(this.host.clock(), this.host.budgetResetDay);
  }

  /** 記下花費時的週期標記：「週期@換月日」，換月日改了也算換期（要重新計算，#151 後續）。 */
  private periodKey(): string {
    return `${this.month()}@${this.host.budgetResetDay}`;
  }

  /** 記下的花費是不是別的週期的（換期，或換月日改了）：是的話本期花費要從每天的紀錄重算、費用提醒視為 0。 */
  private monthChanged(): boolean {
    return this.host.store.metaText("spend_month") !== this.periodKey();
  }

  /**
   * 本期的花費與快取次數，從每天的用量紀錄（usage 表，保留 400 天）加總，從本期第一天到今天（#151 後續）。
   * 換月日改了也能馬上算出新週期用了多少；每日的 Claude 紀錄從 2026-12-02 起才有。花費含 OpenAI 相容服務（#21）。
   */
  private periodHistory(): { spend: number; organize: number; audit: number; calls: number; hits: number; readTokens: number } {
    const totals = this.periodTotals();
    const sum = (key: (k: ClaudeKind) => string) => CLAUDE_KINDS.reduce((n, k) => n + (totals[key(k)] ?? 0), 0);
    const openai = (k: AiKind) => totals[HISTORY_KEYS.openaiSpend(k)] ?? 0;
    return { spend: AI_KINDS.reduce((n, k) => n + openai(k), sum(HISTORY_KEYS.spend)),
      organize: (totals[HISTORY_KEYS.spend("organize")] ?? 0) + openai("organize"),
      audit: (totals[HISTORY_KEYS.spend("audit")] ?? 0) + openai("audit"),
      calls: sum(HISTORY_KEYS.calls), hits: sum(HISTORY_KEYS.hits), readTokens: sum(HISTORY_KEYS.read) };
  }

  /** 本期（換月日到今天）每個項目的合計，從每天的用量紀錄加總。 */
  private periodTotals(): Record<string, number> {
    const { host } = this;
    const now = host.clock();
    const from = periodId("day", budgetPeriodStart(now, host.budgetResetDay));
    const totals: Record<string, number> = {};
    for (const r of host.meter.history(from, periodId("day", now), now)) {
      if (r.period.length === 10) totals[r.metric] = (totals[r.metric] ?? 0) + r.amount;
    }
    return totals;
  }

  /** 本期花費（美元）。只讀不寫：換期時從每天的紀錄算，實際寫回由 rolloverMonth 做（issue #53）。 */
  monthSpend(): number {
    return this.monthChanged() ? this.periodHistory().spend : this.host.store.meta("spend_usd");
  }

  /** 本月已提醒過的費用等級（0、80、100）；換月時視為 0。只讀不寫。 */
  alertBudget(): number {
    return this.host.classifier && this.monthChanged() ? 0 : this.host.store.meta("alert_budget");
  }

  /**
   * 換期（或換月日改了）時，從每天的紀錄重算本期花費與快取次數，並清掉費用提醒。
   * alarm 開始時、加上花費之前與寫入費用提醒之前呼叫。只在分類開啟時做（分類關閉時從不記花費）。
   */
  rolloverMonth(): void {
    const { host } = this;
    if (!host.classifier || !this.monthChanged()) return;
    const h = this.periodHistory();
    host.store.setMeta("spend_month", this.periodKey());
    host.store.setMeta("spend_usd", h.spend);
    host.store.setMeta("organize_spend_usd", h.organize);
    host.store.setMeta("audit_spend_usd", h.audit);
    host.store.setMeta("alert_budget", 0);
    host.store.setMeta("cache_calls", h.calls);
    host.store.setMeta("cache_hits", h.hits);
    host.store.setMeta("cache_read_tokens", h.readTokens);
  }

  /**
   * 加上這次的花費（含拒答等已計費的失敗）。分類與自動整理共用每月上限（ADR 0005）；
   * 整理的部分另外記一份，/usage 分開列出。openaiUsd 是 costUsd 裡屬於 OpenAI 相容服務的部分，歷史分開記（#21）。
   */
  addSpend(costUsd: number, kind: AiKind = "classify", openaiUsd = 0): void {
    // 先換期（從紀錄重算）再記這一筆，不然這一筆會被重算與加上各算一次。
    this.rolloverMonth();
    if (isClaudeKind(kind)) this.host.meter.add(HISTORY_KEYS.spend(kind), Math.max(0, costUsd - openaiUsd));
    if (openaiUsd) this.host.meter.add(HISTORY_KEYS.openaiSpend(kind), openaiUsd);
    this.host.store.setMeta("spend_usd", this.monthSpend() + costUsd);
    if (kind === "organize") this.host.store.setMeta("organize_spend_usd", this.organizeSpend() + costUsd);
    if (kind === "audit") this.host.store.setMeta("audit_spend_usd", this.auditSpend() + costUsd);
  }

  /** 本月自動整理的花費（包含在 monthSpend 裡）。只讀不寫。 */
  organizeSpend(): number {
    return this.monthChanged() ? this.periodHistory().organize : this.host.store.meta("organize_spend_usd");
  }

  /** 本月 /audit 的花費（#14，包含在 monthSpend 裡）。只讀不寫。 */
  auditSpend(): number {
    return this.monthChanged() ? this.periodHistory().audit : this.host.store.meta("audit_spend_usd");
  }

  /** 本期 OpenAI 相容服務各用途的花費（包含在 monthSpend 裡，#21）。 */
  openaiSpend(): Record<AiKind, number> {
    const totals = this.periodTotals();
    return Object.fromEntries(AI_KINDS.map((k) => [k, totals[HISTORY_KEYS.openaiSpend(k)] ?? 0])) as Record<AiKind, number>;
  }

  /**
   * 記下一次 Claude 呼叫的快取用量；Workers AI 沒有快取（cache 為 undefined）時不算。
   * 本月合計記在 meta；用量歷史另外分開記分類與整理，含寫入的 tokens 與省下的金額（2026-12-02）。
   */
  addCache(cache: { read: number; write: number; savedUsd?: number } | undefined, kind: ClaudeKind = "classify"): void {
    if (!cache) return;
    this.rolloverMonth();
    const { meter } = this.host;
    meter.add(HISTORY_KEYS.calls(kind), 1);
    if (cache.read > 0) meter.add(HISTORY_KEYS.hits(kind), 1);
    meter.add(HISTORY_KEYS.read(kind), cache.read);
    meter.add(HISTORY_KEYS.write(kind), cache.write);
    meter.add(HISTORY_KEYS.saved(kind), cache.savedUsd ?? 0);
    const { store } = this.host;
    store.setMeta("cache_calls", store.meta("cache_calls") + 1);
    if (cache.read > 0) store.setMeta("cache_hits", store.meta("cache_hits") + 1);
    store.setMeta("cache_read_tokens", store.meta("cache_read_tokens") + cache.read);
  }

  /** 本月 Claude 呼叫的快取命中情況（/usage 用）；換月時回 0。只讀不寫。 */
  cacheStats(): CacheStats {
    if (this.monthChanged()) {
      const h = this.periodHistory();
      return { calls: h.calls, hits: h.hits, readTokens: h.readTokens };
    }
    const { store } = this.host;
    return { calls: store.meta("cache_calls"), hits: store.meta("cache_hits"), readTokens: store.meta("cache_read_tokens") };
  }

  /** 本期各用途的快取，和花費、cacheStats 同樣從換月日算起（從用量歷史算；Claude 的項目只在 InboxDO 記，不必問 VaultDO）。 */
  cacheByKind(): Record<ClaudeKind, CacheKindStats> {
    const totals = this.periodTotals();
    const v = (key: string) => totals[key] ?? 0;
    return Object.fromEntries(CLAUDE_KINDS.map((k) => [k, { calls: v(HISTORY_KEYS.calls(k)), hits: v(HISTORY_KEYS.hits(k)),
      readTokens: v(HISTORY_KEYS.read(k)), writeTokens: v(HISTORY_KEYS.write(k)), savedUsd: v(HISTORY_KEYS.saved(k)) }])) as
      Record<ClaudeKind, CacheKindStats>;
  }

  /** 本月（UTC 日曆月）向 Exa 讀了幾篇（#140，只有 InboxDO 會呼叫 Exa）。 */
  exaPages(): number {
    return this.monthTotal("exa_pages");
  }

  /** 本月（UTC 日曆月）Gemini 看了幾支影片（ADR 0009 Q53，只算成功的）。 */
  geminiVideos(): number {
    return this.monthTotal("gemini_videos");
  }

  private monthTotal(metric: string): number {
    const now = this.host.clock();
    const month = periodId("month", now);
    return this.host.meter.history(month, `${month}-99`, now)
      .filter((r) => r.metric === metric).reduce((n, r) => n + r.amount, 0);
  }

  /** 兩個 Durable Object 合計的用量歷史（/usage 歷史與明細）；VaultDO 沒回應時只用 InboxDO 的，vaultMissing 為 true。 */
  async usageHistory(from: string, to: string): Promise<{ rows: UsageHistoryRow[]; vaultMissing: boolean }> {
    const { host } = this;
    const own = host.meter.history(from, to, host.clock());
    if (!host.vault) return { rows: own, vaultMissing: false };
    try {
      return { rows: mergeHistory(own, released(await host.vault.usageHistory(from, to))), vaultMissing: false };
    } catch (error) {
      log("WARN", "vault_usage_history_failed", { status: statusOf(error) });
      return { rows: own, vaultMissing: true };
    }
  }

  /** VaultDO 該暫停匯出到什麼時候：自動熔斷與手動暫停較晚的一個；0 = 不暫停。 */
  private vaultUntil(coreUntil: number): number {
    return Math.max(coreUntil, this.manualUntil());
  }

  /** 熔斷或手動暫停中：分類與補讀不排 alarm，改在重置時間醒來重新判斷。 */
  wakeAt(now: number): number[] {
    const { breaks } = this;
    // 額度用完的暫停到期時醒來，再試一次付費模型（#151）。
    const credit = PROVIDERS.filter((provider) => this.providerPaused({ provider }, now)).map((p) => this.retryAt(p));
    // alarm 跑到一半才按暫停或恢復：updateBreaks 已經過了，結束時的 scheduleNext 又會蓋掉剛排的 alarm，所以馬上再醒來通知 VaultDO。
    const until = this.vaultUntil(breaks.has("core") ? resetAt("day", now) : 0);
    if (this.host.vault && until !== this.host.store.meta("usage_vault_break")) credit.push(Math.max(now, this.vaultBreakRetryAt));
    if (this.officialPending) credit.push(now);
    if (this.host.vault && this.vaultSendAt !== null) credit.push(Math.max(now, this.vaultSendAt));
    const manual = this.manualUntil() > 0;
    if (!breaks.size && !manual) return credit;
    return [...credit, resetAt(breaks.has("media") && breaks.size === 1 && !manual ? "month" : "day", now)];
  }
}
