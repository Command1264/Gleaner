// 單一收件匣：所有更新依序在這裡寫入，SQLite 交易保證同一則更新只記一次。
// issue #53：這個 Durable Object 只負責接上依賴與排順序；實際工作在 src/inbox/ 的模組（架構「程式結構」）。
import { autoAuditDays, missingKeysFromEnv, usageTokenSet } from "./config.ts";
import { findKeep } from "./core/find.ts";
import { Settings, VAULT_SETTING_KEYS, modelEntries, parseSetting, settingText } from "./inbox/settings.ts";
import { type TaxonomyActionResult, TaxonomyStore, editTaxonomy } from "./inbox/taxonomy.ts";
import { TaxonomyJobs } from "./inbox/taxonomy-jobs.ts";
import { ORIGIN_KEY, TaxonomySuggest } from "./inbox/taxonomy-suggest.ts";
import { AgentAccess, type LoginState } from "./inbox/agent-access.ts";
import type { AgentCardBody, AgentCards, AgentFound, AgentTaxonomy, ProposalStatus, SourceRef } from "./core/agent-tools.ts";
import { suggestThreshold } from "./core/suggest.ts";
import { type SyncResult, TaxonomySync } from "./inbox/taxonomy-sync.ts";
import { RELABEL_KINDS, type TaxonomyEdit, type TaxonomyView, taxonomyView } from "./core/taxonomy.ts";
import { testModels } from "./inbox/model-test.ts";
import { openAiConfig, openAiModel, openAiProblem } from "./core/openai-config.ts";
import type { TermsReport } from "./vault-do.ts";
import { type AppSetting, type SettingActionResult, type SettingDef, type SettingKey, settingDef, settingOn, settingTestable } from "./miniapp/types.ts";
import type { MissingKeys } from "./core/status-text.ts";
import { DurableObject } from "cloudflare:workers";
import type { ParsedShare } from "./core/message.ts";
import { type AcceptanceVars, ownerId, runtimeEnv } from "./config.ts";
import type { CardSyncReport } from "./core/card-sync-gap.ts";
import { CardSync } from "./inbox/card-sync.ts";
import { CardWrites } from "./inbox/card-writes.ts";
import { CardsSetup } from "./inbox/cards-setup.ts";
import type { SetupCheck } from "./home.ts";
import type { NotionCheck } from "./core/notion-check.ts";
import { fixtureFiles } from "./dev-fixtures.ts";
import { Alerts, type UsageNote } from "./inbox/alerts.ts";
import { appCommand, appProgress } from "./inbox/app-commands.ts";
import { Backfill, type BackfillProgress } from "./inbox/backfill.ts";
import { Classify } from "./inbox/classify.ts";
import { Video } from "./inbox/video.ts";
import { Organize, REDO_GONE_RECORD, REDO_IN_PROGRESS, UNDO_CANCELLED, UNDO_DONE, UNDO_IN_PROGRESS } from "./inbox/organize.ts";
import { Governor, budgetFromEnv, budgetResetDayFromEnv } from "./inbox/governor.ts";
import type { AuditCardsClient, CardWriterClient, CardsClient, Classifier, FileSource, LinkMeta, Meter, NotionClient, Reader, SqlExec, TelegramClient, VaultClient }
  from "./inbox/host.ts";
import { LANE_COUNT, type LaneClient, Lanes } from "./inbox/lanes.ts";
import { Domains, FORCE_BLOCK_PREFIX, UNALLOW_PREFIX, UNBLOCK_PREFIX } from "./inbox/domains.ts";
import { parseCommandPress } from "./core/command-buttons.ts";
import { COMMAND_KINDS, Intake, type IngestResult } from "./inbox/ingest.ts";
import { Reading } from "./inbox/reading.ts";
import { Services } from "./inbox/services.ts";
import { type ExaOutcome, fetchExa } from "./platforms/exa.ts";
import { type GeminiVideoOutcome, fetchGeminiVideoNotes } from "./platforms/gemini.ts";
import { type AnnounceResult, Releases, type UpdateResult, type VersionInfo } from "./inbox/releases.ts";
import { CHANGELOG } from "./release-notes.ts";
import { REPLIES_PER_RUN, Replies } from "./inbox/replies.ts";
import { Schedule } from "./inbox/schedule.ts";
import { MetaStore, statusOf } from "./inbox/store.ts";
import { EVENTS_PER_RUN, Writer } from "./inbox/writer.ts";
import { migrate } from "./inbox-schema.ts";
import { GEMMA_ENTRY, auditorFromEnv, cardWriterFromEnv, classifierFromEnv, modelsFromSpec } from "./llm.ts";
import { Audit } from "./inbox/audit.ts";
import { AUDIT_MODEL, AUDIT_SCHEMA } from "./core/audit.ts";
import { ORGANIZE_SCHEMA } from "./core/organize.ts";
import { NotionCards } from "./notion-cards.ts";
import type { CardDifference } from "./card-check.ts";
import { vaultClient } from "./vault-client.ts";
import { log } from "./log.ts";
import { downloadLinkVideo, fetchMeta } from "./metadata.ts";
import { rereadCard } from "./inbox/card-reread.ts";
import type { CardReread } from "./core/card-reread.ts";
import { Notion } from "./notion.ts";
import { readerFromEnv } from "./reader.ts";
import { Telegram } from "./telegram.ts";
import { UsageMeter, meterEntries } from "./usage-meter.ts";
import { auditRuns, dashboardData, dashboardDomains } from "./inbox/dashboard.ts";
import type { AuditAction, AuditActionResult, CommandAction, CommandActionResult, DashboardData, DashboardProgress, DomainAction, DomainActionResult, TaxonomyPage } from "./miniapp/types.ts";
import { formatLocal, timeZoneFromEnv } from "./core/time.ts";
import { HISTORY_KEYS } from "./core/usage.ts";
import type { OfficialUsage } from "./core/official-usage.ts";
import { UsageCheck } from "./inbox/usage-check.ts";
import { INGEST_COMMITTED } from "./quota-fallback.ts";

// 測試與其他檔案從這裡 import 的常數與函式（拆分前都定義在這個檔案）。
export { ALERT_INTERVAL_SECONDS } from "./inbox/alerts.ts";
export { BACKFILL_STALL_SECONDS } from "./inbox/backfill.ts";
export { CLASSIFY_MAX_ATTEMPTS } from "./inbox/classify.ts";
export { MONTHLY_BUDGET_USD, budgetFromEnv } from "./inbox/governor.ts";
export { BATCH_MAX_MESSAGES, BATCH_MAX_SECONDS, BATCH_WINDOW_SECONDS, DATA_RETENTION_SECONDS, REPLY_GRACE_SECONDS,
  UPDATE_RETENTION_SECONDS } from "./inbox/ingest.ts";
export { READ_ATTEMPTS } from "./inbox/reading.ts";
export { EXPORT_PROGRESS_SECONDS, PROGRESS_EDIT_SECONDS, REPLIES_PER_RUN } from "./inbox/replies.ts";
export { MAX_ATTEMPTS } from "./inbox/store.ts";
export { EVENTS_PER_RUN, NOTION_DOWN_RECHECK_SECONDS, TELEGRAM_FILE_ATTEMPTS, UPLOAD_REUSE_SECONDS } from "./inbox/writer.ts";

/** 本機驗收才有的設定（node scripts/dev.ts --acceptance 以 --var 傳入；部署的 Worker 沒有）。 */
type InboxEnv = Env & AcceptanceVars;

/** alarm 失敗時記進 log 的狀態：錯誤代碼或類型名稱。 */
function errorState(error: unknown): string {
  const fields = error !== null && typeof error === "object" ? error : {};
  const code = "code" in fields ? fields.code : undefined;
  const name = "name" in fields ? fields.name : undefined;
  return String(code ?? name ?? "error").slice(0, 60);
}

/** 通道做完時最多送幾則回覆（#227）：一個來源通常只有一兩則批次回覆。 */
const LANE_REPLY_LIMIT = 2;
/** 通道每個工作自己的資料庫讀寫（官方資料 2026-12-23：86 個工作讀 172、寫 172 列）；setAlarm 另外記次數。 */
const LANE_ROWS_READ = 2;
const LANE_ROWS_WRITTEN = 2;

export class InboxDO extends DurableObject<InboxEnv> {
  readonly storage: DurableObjectStorage;
  readonly meter: Meter;
  sql: SqlExec;
  clock: () => number;
  timeZone: string;
  notion: NotionClient;
  telegram: TelegramClient;
  owner: number | null;
  classifier!: Classifier | null;
  budgetUsd!: number;
  officialEnabled!: boolean;
  openai!: boolean;
  budgetResetDay!: number;
  /** 收到分享就在背景寫入（#86 第二段）。只測 alarm 行為的測試會關掉。 */
  immediateWrite = true;
  reader!: Reader | null;
  fetchMeta: (url: string) => Promise<LinkMeta | null>;
  exa: ((url: string, maxCharacters?: number) => Promise<ExaOutcome>) | null;
  gemini: ((videoUrl: string, model: string) => Promise<GeminiVideoOutcome>) | null;
  downloadVideo: (url: string, maxBytes: number) => Promise<Uint8Array>;
  files: FileSource;
  vault: VaultClient | null;
  cardWriter!: CardWriterClient | null;
  cards!: CardsClient | null;
  /** /audit（#14）：判斷標籤的模型與改卡片標籤的 Notion client；沒有設定時為 null。 */
  auditor!: CardWriterClient | null;
  auditCards!: AuditCardsClient | null;
  /** 自動稽核（ADR 0007 補充）：每幾天一次；關閉時為 null。 */
  autoAudit!: number | null;
  findKeep!: number;
  findNotionUrl!: boolean;
  mergeTopics!: boolean;
  /** 同時分類與整理的通道（#86 第二段，ADR 0006）；GLEANER_LANES=0 或沒有 LANE binding 時為 null。 */
  laneClients!: LaneClient[] | null;
  videoClient!: LaneClient | null;
  missingKeys!: MissingKeys;
  /** 檢查新版本（GLEANER_UPDATE_CHECK，管理畫面可以改）。 */
  updateCheck!: boolean;
  readonly inboxId: string;
  /** 部署設定（env）；生效的設定是它加上管理畫面改的（settings，#52）。 */
  private readonly baseEnv: InboxEnv;
  readonly settings: Settings;
  /** 分類樹（#133 第 2 步）：分類、整理、稽核與卡片檢查都從這裡讀。 */
  readonly taxonomy: TaxonomyStore;
  readonly taxonomyJobs: TaxonomyJobs;
  readonly taxonomySync: TaxonomySync;
  /** 線上分類與整理時模型建議新增的分類或標籤（#133 第 5 步）。 */
  readonly taxonomySuggest: TaxonomySuggest;
  /** 本機 Agent 經遠端 MCP 的登入與提案（#133 第 4 步）。 */
  readonly agentAccess: AgentAccess;
  /** 剛收到的指令正在立刻回覆（replyNow）；alarm 先等它送完。 */
  replying: Promise<void> | null = null;
  /** 背景跑的 /audit 工作（測試用來等它做完）。 */
  readonly auditing = new Set<Promise<void>>();

  /** 在背景跑，不等它；Durable Object 會等它做完才休眠。 */
  private background(work: Promise<void>): void {
    void this.meter.track(() => work).catch(() => undefined);
    this.auditing.add(work);
    void work.finally(() => this.auditing.delete(work));
    this.ctx.waitUntil(work);
  }

  // 各模組在呼叫時才讀上面的欄位，測試可以在建構之後換掉 notion、telegram、clock 等。
  readonly store = new MetaStore(this);
  readonly intake = new Intake(this);
  readonly writer = new Writer(this);
  readonly reading = new Reading(this);
  readonly classify = new Classify(this);
  readonly video = new Video(this);
  readonly organize = new Organize(this);
  readonly cardsSetup = new CardsSetup(this);
  readonly cardSync = new CardSync(this);
  readonly cardWrites = new CardWrites(this);
  readonly backfill = new Backfill(this);
  readonly replies = new Replies(this);
  readonly governor = new Governor(this);
  readonly alerts = new Alerts(this);
  readonly schedule = new Schedule(this);
  readonly lanes = new Lanes(this);
  readonly domains = new Domains(this);
  readonly services = new Services(this);
  readonly releases = new Releases(this);
  readonly usageCheck = new UsageCheck(this);
  readonly audit = new Audit(this);

  constructor(ctx: DurableObjectState, rawEnv: InboxEnv) {
    super(ctx, rawEnv);
    const env: InboxEnv = runtimeEnv(rawEnv);
    this.storage = ctx.storage;
    // 用量計量：包住 SQL，累加每次查詢的讀寫列數（架構第 3 節「用量與熔斷」）。
    const meter = new UsageMeter(ctx.storage.sql, () => this.clock());
    // 模型呼叫的 Neurons 與抽畫面次數累積在各自的 client：每次寫入用量前收進來。
    meter.collect = () => this.governor.recordModelUsage();
    this.meter = meter;
    this.sql = this.meter.sql;
    this.clock = () => Date.now() / 1000;
    migrate({ sql: this.sql, transactionSync: (work) => ctx.storage.transactionSync(work) });
    this.baseEnv = env;
    this.settings = new Settings(this.sql, () => this.clock());
    this.taxonomy = new TaxonomyStore(this.sql, () => this.clock());
    // 每次用的時候才讀 notion、auditCards（建構子後面才設定，測試也會換掉）。
    this.taxonomyJobs = new TaxonomyJobs(this, this.taxonomy, () => ({ inbox: this.notion, cards: this.auditCards }));
    this.taxonomySync = new TaxonomySync(this, this.taxonomy, this.taxonomyJobs, () => ({ inbox: this.notion, cards: this.auditCards }));
    // 門檻（設定「自動建議的門檻」）每次用的時候才讀：管理畫面改了立刻生效。
    this.taxonomySuggest = new TaxonomySuggest(this, this.taxonomy, this.taxonomyJobs,
      () => suggestThreshold((this.effectiveEnv() as unknown as Record<string, string | undefined>).GLEANER_SUGGEST_THRESHOLD));
    // Agent 的提案同意後照使用者自己修改的流程套用（Q48）。
    this.agentAccess = new AgentAccess(this, this.taxonomy, this.taxonomyJobs, (edit, source) => this.editTree(edit, source),
      () => (this.env as InboxEnv & { OAUTH_KV?: KVNamespace }).OAUTH_KV);
    // 使用者看得到的時間（重置時間、媒體頁面的名稱）用這個時區；預設台灣時間（core/time.ts）。
    this.timeZone = timeZoneFromEnv(env);
    this.notion = new Notion(env.NOTION_TOKEN, env.NOTION_INBOX_DATA_SOURCE_ID, { timeZone: this.timeZone });
    const telegram = new Telegram(env.TELEGRAM_BOT_TOKEN);
    this.telegram = telegram;
    this.owner = ownerId(env);
    // YouTube 有 API key 時讀 Data API（階段 (c) 第 5 步），沒有時用 oEmbed。
    this.fetchMeta = (url) => fetchMeta(url, { youtubeKey: env.YOUTUBE_API_KEY || "" });
    // 讀不到的網站改向 Exa 拿內容（#140）：EXA_API_KEY 是選用的 secret，沒設定就照原本標「待人工補充」。
    const exaKey = String((env as { EXA_API_KEY?: unknown }).EXA_API_KEY ?? "");
    this.exa = exaKey ? (url, max) => fetchExa(url, exaKey, undefined, max) : null;
    // YouTube 影片沒有字幕時請 Gemini 看影片（ADR 0009 Q53）：GEMINI_API_KEY 是選用的 secret，沒設定就照原本的說明與章節整理。
    const geminiKey = String((env as { GEMINI_API_KEY?: unknown }).GEMINI_API_KEY ?? "");
    this.gemini = geminiKey ? (videoUrl, model) => fetchGeminiVideoNotes(videoUrl, geminiKey, model) : null;
    // 網址分享的影片（X 貼文、IG Reels）：只從平台自己的影片主機下載（platforms/video.ts 的 isVideoHost）。
    this.downloadVideo = (url, maxBytes) => downloadLinkVideo(url, maxBytes);
    // 附件來源：正式環境是 Telegram；本機驗收（Telegram 關掉）改用內建的測試檔。
    this.files = env.GLEANER_ACCEPTANCE === "1" ? fixtureFiles() : telegram;
    // 卡片匯出到 R2（ADR 0004）：/export 與 /status 用。
    // 每個呼叫都有逾時（#53）：VaultDO 卡住時不讓這裡的 alarm 一直等。
    this.vault = env.VAULT ? vaultClient(env.VAULT.get(env.VAULT.idFromName("vault"))) : null;
    this.inboxId = ctx.id.toString();
    this.applySettings();
    this.recoverInterrupted();
    // 部署後補齊一次：等人工補充的 X 長文或文章重讀全文（#169），因 404 轉人工的 X 貼文重新讀取。排入了就排 alarm（第一則現在到期）。
    if (this.organize.sweepIncomplete() + this.organize.sweepGoneX()) void ctx.blockConcurrencyWhile(() => this.schedule.scheduleAt(this.clock()));
  }

  /**
   * 依部署設定加上管理畫面改的設定（#52），重設跟著這些設定的欄位：自動分類與模型、預算、換月日、自動整理、自動稽核、
   * 通道數、檢查新版本。
   * 建構時與每次改設定後呼叫，立刻生效。
   */
  applySettings(): void {
    const env = this.effectiveEnv();
    // 自動分類（階段 (b)）：GLEANER_CLASSIFY=1 且 GLEANER_CLASSIFY_MODELS 裡有可用的模型才開啟；沒開時完全不排分類。
    this.classifier = classifierFromEnv(env);
    // 讀附件內容（階段 (c)）：跟著分類開啟；沒有 Media binding 時影片只轉逐字稿、不抽畫面。
    this.reader = readerFromEnv(env, { allowed: (model) => this.governor.paidAllowed(model),
      used: (costUsd, status, paid) => {
        if (costUsd) this.governor.addSpend(costUsd, "vision", costUsd);
        this.governor.noteStatus("openai", status, paid);
      } });
    this.openai = openAiConfig(env) !== null;
    // /audit（#14）：有 Claude 金鑰、自動分類開著才請模型判斷；有卡片資料庫才能套用。
    this.auditor = auditorFromEnv(env, AUDIT_MODEL, AUDIT_SCHEMA);
    this.budgetUsd = budgetFromEnv(env);
    this.officialEnabled = usageTokenSet(env);
    this.budgetResetDay = budgetResetDayFromEnv(env);
    // 自動整理（階段 (e) 第 4 步，ADR 0005）：GLEANER_AUTO_ORGANIZE=1、有 Claude 金鑰與卡片資料庫時才開。
    this.cardWriter = cardWriterFromEnv(env, ORGANIZE_SCHEMA);
    this.cards = this.cardWriter
      ? new NotionCards(env.NOTION_TOKEN, env.NOTION_CARDS_DATA_SOURCE_ID ?? "", { timeZone: this.timeZone }) : null;
    this.missingKeys = missingKeysFromEnv(env);
    // 自動稽核（ADR 0007 補充，2026-12-09 使用者同意）：GLEANER_AUTO_AUDIT=1 才開，預設每 7 天。
    this.autoAudit = autoAuditDays(env);
    // /find 一次找幾張（#260）：管理畫面的「/find 最多找幾張」，預設 24。
    const values = env as unknown as Record<string, string | undefined>;
    this.findKeep = findKeep(values.GLEANER_FIND_KEEP);
    this.findNotionUrl = settingOn("GLEANER_FIND_NOTION_URL", values.GLEANER_FIND_NOTION_URL);
    this.mergeTopics = settingOn("GLEANER_MERGE_TOPICS", values.GLEANER_MERGE_TOPICS);
    this.auditCards = env.NOTION_CARDS_DATA_SOURCE_ID
      ? (this.cards as NotionCards | null) ?? new NotionCards(env.NOTION_TOKEN, env.NOTION_CARDS_DATA_SOURCE_ID, { timeZone: this.timeZone })
      : null;
    // 直接寫入（#308）：跟著「卡片完整副本」的開關。
    this.cardWrites.use(Boolean(this.vault) && settingOn("GLEANER_CARD_STORE", values.GLEANER_CARD_STORE));
    if (this.auditCards) (this.auditCards as NotionCards).onWrite = (card, op) => this.cardWrites.record(card, op);
    const laneCount = Math.min(Math.max(Number(env.GLEANER_LANES ?? 0) || 0, 0), LANE_COUNT);
    this.laneClients = env.LANE && laneCount
      ? Array.from({ length: laneCount }, (_, i) => env.LANE.get(env.LANE.idFromName(`lane-${i}`))) : null;
    this.videoClient = env.LANE && laneCount && this.gemini ? env.LANE.get(env.LANE.idFromName("lane-video")) : null;
    this.updateCheck = env.GLEANER_UPDATE_CHECK !== "0";
  }

  /** 部署設定加上還生效的管理畫面設定；extra 是準備要改的值（檢查與測試用）。 */
  private effectiveEnv(extra: Record<string, string> = {}): InboxEnv {
    return { ...this.baseEnv, ...this.settings.overrides(this.baseEnv), ...extra } as InboxEnv;
  }

  /** 管理畫面的可改設定（目前的值與來源）。 */
  editableSettings(): AppSetting[] {
    return this.settings.list(this.baseEnv);
  }

  /** 改了這項設定之後還不能運作的原因（缺的部署設定）；可以時為 null。 */
  private settingProblem(key: SettingKey, value: string): string | null {
    const env = this.effectiveEnv({ [key]: value });
    if (key === "GLEANER_CLASSIFY" && value === "1" && !classifierFromEnv(env)) {
      return "自動分類需要至少一個能用的分類模型（Anthropic API key 或 Workers AI binding）；目前沒有，所以沒有開啟。";
    }
    if (key === "GLEANER_CLASSIFY_MODELS") {
      const unusable = modelEntries(value).filter((entry) => !openAiModel(entry) && !modelsFromSpec(entry, env).length);
      if (unusable.length) return `這些模型缺少 API key 或 Workers AI binding，沒有改：${unusable.join("、")}。`;
    }
    if (settingTestable(settingDef(key)!.kind)) {
      for (const entry of modelEntries(value)) {
        const problem = openAiModel(entry) && openAiProblem(entry, env);
        if (problem) return `「${entry}」${problem}，所以沒有改。`;
      }
    }
    const needed = (model: string) => (openAiModel(model) ? "OpenAI 相容服務的設定" : "Anthropic API key");
    if (key === "GLEANER_AUTO_ORGANIZE" && value === "1" && !cardWriterFromEnv(env, ORGANIZE_SCHEMA)) {
      return `自動整理需要自動分類、${needed(env.GLEANER_ORGANIZE_MODEL ?? "")}與卡片資料庫，這些要在部署設定開好；目前缺少，所以沒有開啟。`;
    }
    if (key === "GLEANER_AUTO_AUDIT" && value === "1" && (!this.vault || !this.auditor || !this.classifier)) {
      return `自動稽核需要 Obsidian 同步（卡片向量）、自動分類與 ${needed(env.GLEANER_AUDIT_MODEL ?? "")}，這些要在部署設定開好；目前缺少，所以沒有開啟。`;
    }
    if (key === "GLEANER_CARD_STORE" && value === "1" && !this.vault) {
      return "卡片完整副本需要 Obsidian 同步，要在部署設定開好；目前沒有，所以沒有開啟。";
    }
    if (key === "GLEANER_LANES" && value !== "0" && !this.baseEnv.LANE) return "這個部署沒有處理通道，同時處理數只能是 0。";
    return null;
  }

  /** 值不合法時給使用者看的說明。 */
  private static badValue(def: SettingDef): string {
    switch (def.kind) {
      case "bool": return `「${def.label}」只能是開或關。`;
      case "model": return def.key === "GLEANER_VISION_MODEL" || def.key === "GLEANER_TERMS_MODEL"
        ? `「${def.label}」要是 ${GEMMA_ENTRY} 或 openai:<模型>。`
        : `「${def.label}」要是 Claude 模型的名稱（例如 claude-opus-5-6），或 openai:<模型>。`;
      case "models": return `「${def.label}」要用逗號分隔 1～5 個模型，每個是 anthropic:<Claude 模型>、openai:<模型> 或 workers-ai:@cf/<模型>，不能重複。`;
      default: return `「${def.label}」要是 ${def.min}～${def.max} 的${def.kind === "int" ? "整數" : "數字（最多兩位小數）"}。`;
    }
  }

  /** 自動分類這類 VaultDO 也讀的設定：把紀錄同步過去（#52）。沒有 VaultDO 時不用同步。 */
  private async syncVaultSettings(): Promise<void> {
    await this.vault?.applySettings?.(this.settings.stored(VAULT_SETTING_KEYS));
  }

  /** 管理畫面的分類樹（#133 第 2b 步）：目前的版本、清單與 Notion 選項用量。 */
  taxonomyView(): TaxonomyView {
    return this.treeView();
  }

  private treeView(): TaxonomyView {
    return taxonomyView(this.taxonomy.current(), this.taxonomy.currentVersion());
  }

  /**
   * 改分類樹（#133 第 2b 步）：新增分類或標籤（同步在 Notion 加選項）、修改說明。source 是誰改的（admin、agent）。
   * 只有擁有者能從管理畫面呼叫（Worker 驗證過 initData）；Agent 的修改要先經使用者同意（第 4 步）。
   */
  async taxonomyAction(edit: TaxonomyEdit, source: string): Promise<TaxonomyActionResult> {
    return this.editTree(edit, source);
  }

  private async editTree(edit: TaxonomyEdit, source: string): Promise<TaxonomyActionResult> {
    if (!RELABEL_KINDS.has(edit.kind)) return editTaxonomy(this.taxonomy, { inbox: this.notion, cards: this.auditCards }, edit, source);
    // 改名、合併、刪除（#133 第 2c 步）：分類樹馬上換成新的，頁面在背景逐頁改，排 alarm 開始做。
    const result = await this.taxonomyJobs.start(edit, source);
    if (result.done) await this.schedule.scheduleAt(this.clock());
    return { done: result.done, message: result.message, view: this.treeView() };
  }

  /**
   * 管理畫面「分類」分頁（#133 第 3 步）：分類樹、卡片張數、進度、最近的修改與 Notion 不一致的事項。
   * 卡片張數問匯出服務（VaultDO）；讀不到時張數是 null，其他照常顯示。
   */
  async taxonomyPage(origin: string | null = null): Promise<TaxonomyPage> {
    // 記下這個 Worker 的網址：建議通知的「打開分類分頁」按鈕用（部署時也會記）。
    if (origin) this.rememberOrigin(origin);
    let counts: TaxonomyPage["counts"] = null;
    try {
      const got = await this.vault?.labelCounts?.();
      if (got && got.at !== null) counts = { categories: got.categories, tags: got.tags };
    } catch (error) {
      log("WARN", "taxonomy_counts_failed", { status: statusOf(error) });
    }
    const progress = this.taxonomyJobs.progress();
    return {
      view: this.treeView(),
      counts,
      progress: progress ? { ...progress, final: false } : null,
      recent: this.taxonomyJobs.recent().map(({ at, ...job }) => ({ ...job, when: formatLocal(at, this.timeZone) })),
      notes: this.taxonomySync.openNotes(),
      suggestions: await this.taxonomySuggest.list(),
      proposals: this.agentAccess.list(),
    };
  }

  /** 記下這個 Worker 的網址（https 才記）。 */
  rememberOrigin(origin: string): void {
    if (/^https:\/\/[\w.-]+(:\d+)?$/u.test(origin) && this.store.metaText(ORIGIN_KEY) !== origin) this.store.setMeta(ORIGIN_KEY, origin);
  }

  /**
   * 管理畫面處理自動建議（#133 第 5 步 Q43、Q44）：新增（可以改名稱與說明）、合併、取消。新增與合併在背景做，排 alarm。
   */
  async suggestionAction(id: number, action: "add" | "merge" | "cancel", edits: { name?: string; hint?: string } = {}):
    Promise<TaxonomyActionResult> {
    const result = this.taxonomySuggest.act(id, action, edits);
    if (result.done) await this.schedule.scheduleAt(this.clock());
    return { ...result, view: this.treeView() };
  }

  /** 管理畫面同意或拒絕 Agent 的提案（#133 第 4 步 Q48）。同意後在背景套用，排 alarm。 */
  async proposalAction(id: number, action: "approve" | "reject"): Promise<TaxonomyActionResult> {
    const result = this.agentAccess.act(id, action);
    if (result.done) await this.schedule.scheduleAt(this.clock());
    return { ...result, view: this.treeView() };
  }

  // ── 遠端 MCP（#133 第 4 步）：Worker 的 OAuth 登入頁與 MCP 工具呼叫這些 ──

  /** 登入頁要求連線：Bot 傳訊息附「允許」「拒絕」。按下後排 alarm 把訊息改成結果。 */
  async mcpStartLogin(request: { client: string; host: string; loopback: boolean }):
    Promise<{ ok: true; secret: string; code: string } | { ok: false; error: string }> {
    return this.agentAccess.startLogin(request);
  }

  mcpLoginStatus(secret: string): LoginState {
    return this.agentAccess.loginStatus(secret);
  }

  mcpFinishLogin(secret: string): string | null {
    return this.agentAccess.finishLogin(secret);
  }

  /** Worker 換 token 成功：約 2 分鐘後檢查這筆授權有沒有存好（core/mcp-grant.ts）。 */
  async mcpGrantIssued(grant: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(grant)) return;
    await this.schedule.scheduleAt(this.agentAccess.grantIssued(grant));
  }

  /** 授權被撤銷（管理畫面或程式自己）：拿掉待檢查的那筆。 */
  mcpGrantRevoked(grant: string): void {
    this.agentAccess.grantRevoked(grant);
  }

  async agentTaxonomy(): Promise<AgentTaxonomy> {
    return this.agentAccess.taxonomy();
  }

  async agentCards(field: "category" | "tag", name: string, limit: number, offset: number): Promise<AgentCards | null> {
    return this.agentAccess.cards(field, name, limit, offset);
  }

  async agentFind(query: string, limit: number): Promise<AgentFound | { error: string }> {
    return this.agentAccess.find(query, limit);
  }

  async agentCard(page: string): Promise<{ card: AgentCardBody | null } | { error: string }> {
    return this.agentAccess.card(page);
  }

  /** get_status：和 /status 相同的文字（會實際檢查一次 Notion）。 */
  async agentStatus(): Promise<string> {
    return this.replies.statusNow();
  }

  async agentPropose(edit: TaxonomyEdit, reason: string, client: string):
    Promise<{ ok: true; proposal: ProposalStatus } | { ok: false; error: string }> {
    const result = this.agentAccess.propose(edit, reason, client);
    if (result.ok) await this.schedule.scheduleAt(this.clock());
    return result;
  }

  /** clear_undo（#216）：提出清掉來源的「已復原」紀錄，使用者同意才清。 */
  async agentClearUndo(ref: SourceRef, reason: string, client: string):
    Promise<{ ok: true; proposal: ProposalStatus } | { ok: false; error: string }> {
    const result = this.agentAccess.proposeClearUndo(ref, reason, client);
    if (result.ok) await this.schedule.scheduleAt(this.clock());
    return result;
  }

  agentProposal(id: number): ProposalStatus | null {
    return this.agentAccess.proposal(id);
  }

  /**
   * reread_card（ADR 0009）：讀卡片並重抓它的網址，給本機 Claude Code 重新整理舊卡片。只讀；Exa 照常計量與暫停。
   * 卡片資料庫沒設定時回錯誤說明；卡片不存在時 card 是 null。
   */
  async agentReread(page: string, from: number): Promise<{ card: CardReread | null } | { error: string }> {
    const cards = this.auditCards as NotionCards | null;
    if (!cards) return { error: "The card database is not set up (NOTION_CARDS_DATA_SOURCE_ID)." };
    const card = await rereadCard({
      card: (id) => cards.content(id),
      fetchMeta: this.fetchMeta,
      exa: this.exa,
      rule: (domain, now) => this.domains.rule(domain, now),
      exaPaused: (now) => this.services.paused("exa", now),
      exaStatus: (status) => this.services.record("exa", status, { pause: status !== 0 }),
      meter: (metric, n) => this.meter.add(metric, n),
      clock: () => this.clock(),
    }, page, from);
    return { card };
  }

  /** 改名、合併、刪除的進度與最近的紀錄（#133 第 2c 步，管理畫面用）。 */
  taxonomyJobList(): { progress: string | null; recent: ReturnType<TaxonomyJobs["recent"]> } {
    return { progress: this.taxonomyJobs.progressText(), recent: this.taxonomyJobs.recent() };
  }

  /** 復原一次改名、合併或刪除（#133 第 2c 步，管理 API；Telegram 通知的「全部復原」按鈕走同一個認領）。 */
  async taxonomyUndo(job: number): Promise<TaxonomyActionResult> {
    const result = this.taxonomyJobs.claimUndo(job);
    if (result.done) await this.schedule.scheduleAt(this.clock());
    return { ...result, view: this.treeView() };
  }

  /**
   * 管理畫面改設定（#52）：value 是 null 時改回部署設定。檢查值與需要的部署設定，存起來後立刻生效，不用重新部署。
   * test 為 true 時只照這個值實際呼叫模型一次（會花一點額度），不改設定。
   * 只有擁有者能呼叫（Worker 驗證過 initData）。
   */
  async settingAction(key: string, value: string | null, test = false): Promise<SettingActionResult> {
    const def = settingDef(key);
    if (!def) return { done: false, message: "沒有這項設定。", editable: this.editableSettings() };
    if (test) return await this.testSetting(def, value);
    const previous = this.settings.stored([def.key]);
    let message: string;
    if (value === null) {
      this.settings.reset(def.key);
      this.applySettings();
      const now = this.editableSettings().find((s) => s.key === def.key)!;
      message = `已把「${def.label}」改回部署設定：${settingText(def.key, now.value)}。`;
    } else {
      const parsed = parseSetting(def.key, value);
      if (!parsed) return { done: false, editable: this.editableSettings(), message: InboxDO.badValue(def) };
      const problem = this.settingProblem(parsed.key, parsed.value);
      if (problem) return { done: false, message: problem, editable: this.editableSettings() };
      this.settings.set(parsed.key, parsed.value, this.baseEnv);
      this.applySettings();
      message = `已把「${def.label}」改成 ${settingText(parsed.key, parsed.value)}，立刻生效，不用重新部署。`;
    }
    if (VAULT_SETTING_KEYS.includes(def.key)) {
      try {
        await this.syncVaultSettings();
      } catch (error) {
        // VaultDO 沒回應：改回原本的紀錄，兩邊才不會不一致。
        this.settings.restore(def.key, previous[def.key] ?? null);
        this.applySettings();
        log("WARN", "setting_vault_sync_failed", { key: def.key, state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
        return { done: false, message: `Obsidian 同步那邊暫時沒有回應，「${def.label}」沒有改，請稍後再試。`,
          editable: this.editableSettings() };
      }
    }
    log("INFO", "setting_changed", { key: def.key, reset: value === null });
    // 自動稽核、通道等跟著設定排的 alarm 重新計算。
    await this.schedule.scheduleAt(this.clock());
    return { done: true, message, editable: this.editableSettings() };
  }

  /** 照輸入的值測試呼叫模型（不改設定）；花費記進本月預算。 */
  private async testSetting(def: SettingDef, value: string | null): Promise<SettingActionResult> {
    if (!settingTestable(def.kind)) return { done: false, message: `「${def.label}」不用測試。`, editable: this.editableSettings() };
    const current = this.editableSettings().find((s) => s.key === def.key)!.value;
    const parsed = parseSetting(def.key, value ?? current);
    if (!parsed) return { done: false, message: InboxDO.badValue(def), editable: this.editableSettings() };
    const env = this.effectiveEnv({ [parsed.key]: parsed.value });
    const lines = await testModels(parsed.key, parsed.value, env, {
      // 暫停中的 OpenAI 相容服務也能測：換好 key 或儲值後按「測試」成功就恢復，不必等 6 小時。
      paidAllowed: (model = {}) => (model.provider === "openai" && model.paid !== false ? this.governor.monthSpend() < this.budgetUsd
        : model.provider === "openai" || this.governor.paidAllowed(model)),
      addSpend: (cost, kind, openaiUsd) => this.governor.addSpend(cost, kind, openaiUsd),
      noteOpenAi: (status, paid) => this.governor.noteStatus("openai", status, paid),
    });
    log("INFO", "setting_tested", { key: def.key, models: lines.length });
    const ok = lines.every((l) => l.includes("：可以用"));
    return { done: ok, message: `測試「${def.label}」（沒有改設定）：\n${lines.map((l) => `・${l}`).join("\n")}`,
      editable: this.editableSettings() };
  }

  /**
   * 上一個實例在發送途中結束：首次發送可能已送達，轉 review（整批完成後由 recoverReplies 補發一次最終結果）；
   * 編輯可以安全重試。「其他」的通知不補發（#93）。
   */
  recoverInterrupted(): void {
    this.sql.exec(`UPDATE replies SET
        state = CASE WHEN telegram_id IS NULL THEN 'review' ELSE 'pending' END,
        reason = CASE WHEN telegram_id IS NULL THEN 'send_outcome_unknown' ELSE 'edit_interrupted' END
      WHERE state = 'sending'`);
    this.sql.exec("UPDATE organized SET notice_state = 'failed' WHERE notice_state = 'sending'");
  }

  /**
   * 在單一交易內記錄 update_id、訊息、事件與回覆；回傳後資料已持久化（架構第 1 節 #1、#2、#6）。
   * share 是 parseUpdate 的結果；null 代表只記 update_id、不保留內容。receivedAt 是 ISO 時間。
   */
  async ingest(updateId: number, share: ParsedShare | null, receivedAt: string, notice: number | null = null): Promise<IngestResult> {
    // 每則 Telegram 更新：一次 Worker 請求（webhook）加一次 Durable Object 請求。
    this.meter.add("worker_requests", 1);
    const result = this.intake.record(updateId, share, receivedAt, notice);
    // 以下都在交易提交之後：出錯時標上「已存入」（quota-fallback.ts 的 INGEST_COMMITTED），webhook 就不會叫使用者重傳。
    try {
      // 重送的更新也排一次：上次交易已提交、但排 alarm 失敗時，靠 Telegram 重送補排（重算一次不會重複寫入）。
      if (result.status !== "ignored") await this.schedule.scheduleAt(this.clock());
      // 指令立刻回覆：alarm 可能正在等模型或轉逐字稿，Durable Object 在等待外部請求時照樣處理這裡（架構第 1 節 #6 不變：
      // 回覆一樣先記 sending、結果不明不補發）。背景執行，不拖慢 webhook 的回應。
      if (result.status === "accepted" && share && COMMAND_KINDS.has(share.kind)) {
        this.replying = this.replies.replyNow();
        this.ctx.waitUntil(this.replying);
        this.background(this.replying.then(() => this.replies.replyAudit()));
      } else if (this.immediateWrite && result.status === "accepted" && share) {
        // 分享立刻寫進收件匣並回「已存入」，不等 alarm：alarm 可能正在等分類或整理的模型（#86 第二段）。
        this.ctx.waitUntil(this.meter.track(() => this.writeNow()));
      }
    } catch (error) {
      throw new Error(`${INGEST_COMMITTED}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return result;
  }

  /** Worker 把 webhook 與排程以外的請求數交過來（worker-requests.ts）；webhook 與排程各自在 ingest、pressButton、VaultDO 記。 */
  countWorkerRequests(n: number): void {
    this.meter.add("worker_requests", n);
  }

  /** 收到分享時立刻寫入並送出回覆（背景執行）。失敗時留給 alarm 照常處理。 */
  async writeNow(): Promise<void> {
    try {
      let slots = 0;
      while (slots < EVENTS_PER_RUN) {
        const used = await this.writer.locked();
        if (!used) break;
        slots += used;
      }
      if (!slots) return;
      if (this.organize.ready()) await this.cardsSetup.checkOnShare(this.clock());
      this.replies.refreshReplies();
      await this.replies.flushReplies();
    } catch (error) {
      log("WARN", "write_now_failed", { state: errorState(error) });
    }
  }

  /** 通道回呼（LaneDO 的 alarm）：分類並整理一個來源。每次回呼是獨立的一次執行，有自己的 subrequest 額度。 */
  async runJob(key: string, lane: number): Promise<void> {
    const started = Date.now();
    try {
      await this.lanes.run(key, lane);
    } finally {
      this.replies.touch(key);
      await this.repliesAfterJob();
      // 通道（LaneDO）沒有自己的用量表：它整段時間都在等這裡，由這裡代記它的兩次請求（start、alarm）與執行時間，
      // 以及存、讀、刪那筆工作的讀寫與 setAlarm 的次數。
      this.meter.request(0);
      this.meter.request(Date.now() - started);
      this.meter.add("do_rows_read", LANE_ROWS_READ);
      this.meter.add("do_rows_written", LANE_ROWS_WRITTEN);
      this.meter.add(HISTORY_KEYS.alarms, 1);
    }
  }

  /**
   * 通道做完、或卡片更新好了（#266）就依新的狀態改回覆（#227）。同時在跑的 alarm 可能在這一步之前就重算過回覆，結束時 scheduleNext
   * 找不到要醒來的事、把通道排的 alarm 刪掉；不在這裡改，回覆會一直停在「正在整理成卡片…」。失敗只記 log，留給下一次 alarm。
   */
  private async repliesAfterJob(): Promise<void> {
    try {
      this.replies.refreshReplies();
      // 通道這一次的 subrequest 大多給了分類或整理：只送這個來源的回覆需要的幾則，其他留給 alarm。
      await this.replies.flushReplies({ limit: LANE_REPLY_LIMIT });
      // 隊伍長時其他回覆晚一點才重算。同時在跑的 alarm 可能剛把 alarm 刪掉（上面說的情況），這裡自己排，才一定會更新。
      const refresh = this.replies.refreshAt();
      if (refresh !== null) await this.schedule.scheduleAt(refresh);
    } catch (error) {
      log("WARN", "lane_reply_failed", { state: errorState(error) });
    }
  }

  override async alarm(): Promise<void> {
    try {
      // 剛收到的指令正在立刻回覆：先等它送完（只要幾秒），alarm 再接手其餘工作，順序才固定。
      if (this.replying) await this.replying;
      // 換月：本月花費與費用提醒歸零（查詢函式不再順便寫入，issue #53）。
      this.governor.rolloverMonth();
      // 用量熔斷（95%）：只收件與回覆，暫停補讀、分類、讀附件、進度條與匯出（依項目的組別）。
      await this.governor.updateBreaks();
      this.intake.pruneOldData();
      let slots = 0;
      while (slots < EVENTS_PER_RUN) {
        const used = await this.writer.locked();
        if (!used) break;
        slots += used;
      }
      // 整理途中被中斷、還沒交給 VaultDO 的卡片（#266）。
      await this.cardSync.flush();
      // 寫入確認後的回覆先送，不等分類（分類可能要等模型幾十秒，#41）。兩次送出共用每次 alarm 的回覆上限。
      this.replies.refreshReplies();
      this.audit.queue();
      let replyBudget = REPLIES_PER_RUN - (await this.replies.flushReplies());
      // 補讀舊頁排在收件與分類之後：這次 alarm 沒寫事件、也沒有新分享等著分類時才做一頁（subrequest 上限）。
      const classifyDue = this.classify.classifyDue(this.clock());
      if (!this.governor.aiPaused() && this.lanes.enabled()) {
        // 有通道（#86 第二段）：分類與整理交給通道同時做，alarm 只負責分派；補讀照舊在 alarm 裡一頁一頁做。
        await this.lanes.dispatch();
        if (!slots && !classifyDue) await this.backfill.backfillNext();
      } else if (!this.governor.aiPaused()) {
        // 沒有通道時看影片也在 alarm 裡做（舊設定與測試）；有通道時由看影片專用的通道做，不卡分類。
        if (!slots) await this.video.next();
        await this.classify.classifyNext(slots > 0);
        // 自動整理（ADR 0005）排在分類之後、由另一次 alarm 做：這次沒寫事件、也沒有分類要做時才整理一筆
        // （每次 alarm 最多 50 個 subrequest）；整理過就不再補讀。
        const organized = !slots && !classifyDue ? await this.organize.organizeNext() : false;
        if (!slots && !classifyDue && !organized) await this.backfill.backfillNext();
      }
      this.replies.refreshReplies();
      await this.replies.prepareStatus();
      await this.replies.prepareExport();
      await this.replies.prepareFind();
      // /audit 的判斷與套用在背景跑，alarm 不等（套用要等 Notion，不能卡住回覆的重試）。
      this.background(this.replies.replyAudit());
      if (!this.governor.paused("core")) await this.replies.refreshProgressReplies();
      if (replyBudget > 0) replyBudget -= await this.replies.flushReplies({ limit: replyBudget });
      await this.organize.retryNotices();
      // 分類樹的改名、合併、刪除（#133 第 2c 步）：這次 alarm 沒寫事件時才改一小批頁面（subrequest 上限，同補讀）。
      if (!slots) await this.taxonomyJobs.step();
      // 自動建議新增分類或標籤（#133 第 5 步）：到門檻時挑合併候選並通知，處理按了新增或合併的（同樣避開寫事件的 alarm）。
      if (!slots) await this.taxonomySuggest.step();
      // 本機 Agent 的提案（#133 第 4 步）：套用同意了的，送或改登入與提案的通知。
      if (!slots) await this.agentAccess.step();
      // 遠端 MCP 的授權保險：每次只讀寫幾個 KV 鍵，不受寫事件影響。
      await this.agentAccess.checkGrants();
      await this.alerts.alert();
    } catch (error) {
      // 記下原因；下面照常記用量並排下一次 alarm，不再丟出（避免 Cloudflare 的重試與自己排的那次重複執行）。
      log("ERROR", "alarm_failed", { state: errorState(error) });
    } finally {
      // 中途丟出例外（例如超過平台額度）也要記用量、排下一次 alarm，否則重試用完後 alarm 就消失（#43）。
      try {
        await this.alerts.usageNotices();
        await this.alerts.usageCheckNotice();
        await this.alerts.cardNotice();
        // 已解決的問題計數降到目前的值；alarm 中途出錯、沒跑到 alert() 時也要做（拆分前由 scheduleNext 順便寫入）。
        this.alerts.forgetResolvedAlerts();
      } catch (error) {
        log("ERROR", "usage_flush_failed", { state: errorState(error) });
      } finally {
        await this.schedule.scheduleNext();
      }
    }
  }

  /**
   * 使用者按下回覆下方的按鈕（webhook 已確認是擁有者）。自動整理的「復原」（undo:<整理紀錄 ID>），/block 清單的「移除」（unblock:<網域 ID>，#115），
   * 以及指令回覆的按鈕（「指令:動作:訊息編號」，#117）。
   * 「復原」先詢問、按「確定復原」才做（#213）；復原後用按鈕提示告訴使用者結果，並排 alarm 編輯回覆（改成「已復原」、拿掉按鈕）。
   */
  async pressButton(callbackId: string, data: string): Promise<void> {
    // 按按鈕也是一次 webhook。
    this.meter.add("worker_requests", 1);
    // 指令回覆的按鈕（#117）：/usage 切換畫面、/export「確認刪除」、/backfill「確認補讀」。重算後立刻編輯同一則訊息。
    const command = parseCommandPress(data);
    // 遠端 MCP 的登入「允許」「拒絕」與 Agent 提案「同意」「拒絕」（#133 第 4 步）：按下的按鈕先變成「⏳ …中」、
    // 其他按鈕收掉，再回應 Telegram（不跳提示）；結果由 alarm 改進同一則訊息（2026-12-12 使用者要求）。
    if (command?.kind === "mcp" || command?.kind === "proposal") {
      const text = command.kind === "mcp" ? await this.agentAccess.pressLogin(command) : await this.agentAccess.pressProposal(command);
      await this.answerButton(callbackId, text);
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    if (command) {
      await this.answerButton(callbackId, this.replies.pressCommand(command));
      // 背景執行，不拖住 webhook：Telegram 等這個回應才送下一個按鈕，/audit 套用要等 Notion 好幾秒，
      // 等完才回應的話，套用中按「下一批」要等套用完才有反應（2026-12-05 使用者回報）。
      this.replying = this.replies.replyNow();
      this.ctx.waitUntil(this.replying);
      this.background(this.replying.then(() => this.replies.replyAudit()));
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    // /block 清單的「移除」（#115）：移出黑名單，清單訊息排入編輯。
    if (data.startsWith(UNBLOCK_PREFIX)) {
      // unblock:<ID>:<列入時間>；沒有列入時間的是 #136 之前送出的舊按鈕。
      const parts = /^(\d{1,15})(?::(\d{1,15}))?$/u.exec(data.slice(UNBLOCK_PREFIX.length));
      const removed = parts ? this.domains.unblockId(Number(parts[1]), parts[2] === undefined ? null : Number(parts[2])) : null;
      await this.answerButton(callbackId, removed ? `已移除 ${removed}，之後分享會照常讀網頁。` : "這個網站已經不在清單裡了。");
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    // 白名單（#143）：清單上的「移出白名單」，以及白名單提示的「確定封鎖」。
    if (data.startsWith(UNALLOW_PREFIX)) {
      const host = data.slice(UNALLOW_PREFIX.length);
      const removed = this.domains.unallowButton(host, this.clock());
      await this.answerButton(callbackId, removed ? `已把 ${host} 移出白名單。` : `白名單裡已經沒有 ${host} 了。`);
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    if (data.startsWith(FORCE_BLOCK_PREFIX)) {
      const host = data.slice(FORCE_BLOCK_PREFIX.length);
      this.domains.forceBlock(host, this.clock());
      await this.answerButton(callbackId, `已封鎖 ${host}：移出白名單並加入讀不到的網站。`);
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    // 自動整理的「復原」先確認（#213）：undo:<ID> 只詢問（回覆換成「確定復原」「取消」），undo:ok:<ID> 才復原，undo:no:<ID> 取消。
    // 已經送出的舊回覆上的「復原」也是 undo:<ID>，一樣只詢問。
    const match = /^undo:(?:(ok|no|re):)?(\d+)$/u.exec(data);
    const id = match ? Number(match[2]) : null;
    // 已復原的回覆上的「重新整理」（#215）：undo:re:<ID>。不跳提示，按鈕原地變成「⏳ 整理中…」；失效時才說明原因。
    // 正在處理或已經做完（紀錄不在）時再按也不跳提示：回覆的編輯就是回饋（2026-12-17 使用者連按時跳了「找不到」）。
    // 收件匣頁面已經不在時，說明寫在原本的回覆上（REDO_GONE_NOTE），不另發訊息。
    if (id !== null && match?.[1] === "re") {
      const blocked = this.organize.redoCheck(id);
      await this.answerButton(callbackId, blocked === null || blocked === REDO_IN_PROGRESS || blocked === REDO_GONE_RECORD ? "" : blocked);
      if (blocked === null) {
        let notice: string | null = null;
        try {
          await this.organize.redo(id);
        } catch (error) {
          log("WARN", "organize_redo_failed", { state: errorState(error) });
          // 回覆的按鈕改回「重新整理」：按鈕已經回應過了，另發一則訊息說沒有完成。
          await this.replies.showBatchNow(id);
          notice = "「重新整理」沒有完成，請稍後再按一次。";
        }
        if (notice && this.owner) {
          try {
            await this.telegram.notify(this.owner, notice);
          } catch (notifyError) {
            log("WARN", "redo_notice_failed", { state: errorState(notifyError) });
          }
        }
      }
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    if (id !== null && match?.[1] === "no") {
      // 不跳提示：回覆原地改回「復原」就是回饋；紀錄不見時才說明（2026-12-12 按鈕回饋的要求）。
      const cancelled = this.organize.cancelUndo(id);
      await this.answerButton(callbackId, cancelled === UNDO_CANCELLED ? "" : cancelled);
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    // 不用呼叫 Notion 就能回答的（已復原、過期、限流…）直接回答；要復原時先回「正在復原」，
    // 不等 Notion 做完，按鈕才不會一直轉圈（#93）。結果顯示在回覆的編輯（「已復原」）。
    const early = id === null ? "這個按鈕已經不能用了。" : this.organize.undoCheck(id);
    if (id !== null && early === null && match?.[1] !== "ok") {
      this.organize.askUndo(id);
      await this.answerButton(callbackId, "");
      await this.schedule.scheduleAt(this.clock());
      return;
    }
    // 按鈕已經失效（過期、限流…）才用提示說明；正在復原時再按沒有作用，回覆上的「⏳ 正在復原…」就是回饋。
    // 已經復原過（連按「確定復原」、畫面上的舊按鈕）：不跳提示，回覆重新整理成「已復原」（2026-12-17）。
    if (id !== null && early === UNDO_DONE) this.organize.reopenReplies(id);
    await this.answerButton(callbackId, early === null || early === UNDO_IN_PROGRESS || early === UNDO_DONE ? "" : early);
    if (id !== null && early === null) {
      try {
        await this.organize.undo(id);
      } catch (error) {
        log("WARN", "organize_undo_failed", { state: errorState(error) });
        // 按鈕已經回應過了：另發一則訊息告訴使用者（每一步都可以重做，再按一次即可）。
        try {
          if (this.owner) await this.telegram.notify(this.owner, "「復原」沒有完成，請稍後再按一次。");
        } catch (notifyError) {
          log("WARN", "undo_failed_notice_failed", { state: errorState(notifyError) });
        }
      }
    }
    await this.schedule.scheduleAt(this.clock());
  }

  private async answerButton(callbackId: string, text: string): Promise<void> {
    try {
      await this.telegram.answer?.(callbackId, text);
    } catch (error) {
      log("WARN", "button_answer_failed", { state: errorState(error) });
    }
  }

  /** VaultDO 暫停匯出（R2 到 Gleaner 自訂上限）時呼叫；tag 是「月份:原因」。下一次 alarm 由 usageNotices 通知（#51）。 */
  async reportVaultPause(tag: string): Promise<void> {
    this.store.setMeta("vault_pause", String(tag));
    await this.schedule.scheduleAt(this.clock());
  }

  /** VaultDO 比對出和 Notion 不一樣的卡片（#308）：下一次 alarm 通知。 */
  async reportCardDifferences(cards: CardDifference[]): Promise<void> {
    this.alerts.addCardDifferences(cards);
    await this.schedule.scheduleAt(this.clock());
  }

  /** VaultDO 在 /export 之後回報匯出進度（#86）：立刻更新進度回覆，不等下一次 alarm。 */
  async reportExportProgress(): Promise<void> {
    await this.replies.progressNow();
  }

  /** VaultDO 回報一張卡片更新好了（#266）：立刻把回覆改成「已整理成卡片」，不等下一次 alarm。 */
  async reportCardSync(report: CardSyncReport): Promise<void> {
    this.cardSync.report(report);
    await this.repliesAfterJob();
    // 沒送完的（例如 Telegram 限流）留給 alarm。
    await this.schedule.scheduleAt(this.clock());
  }

  /**
   * VaultDO 用 OpenAI 相容服務寫聯想詞（#21）：先記下回報的花費與金鑰狀態，再回答現在能不能用。
   * 花費只記在這裡，每月上限才只有一本帳。
   */
  async termsBudget({ costUsd, status, paid }: TermsReport): Promise<boolean> {
    if (Number.isFinite(costUsd) && costUsd > 0) this.governor.addSpend(costUsd, "terms", costUsd);
    this.governor.noteStatus("openai", status, paid);
    // 失效時由 alarm 發通知。
    if (status) await this.schedule.scheduleAt(this.clock());
    return Boolean(this.classifier) && this.governor.paidAllowed({ provider: "openai", paid });
  }

  // 以下是測試與本機檢查直接呼叫的委派。
  meta(key: string): number {
    return this.store.meta(key);
  }

  /** 文字型的 meta（例如 Notion 的分頁 cursor）；沒有時為空字串。 */
  metaText(key: string): string {
    return this.store.metaText(key);
  }

  setMeta(key: string, value: string | number): void {
    this.store.setMeta(key, value);
  }

  /** 這次補讀（/backfill 之後新增的列）的進度。 */
  backfillProgress(): BackfillProgress {
    return this.backfill.backfillProgress();
  }

  /** 補讀的一步：還在列出頁面時列一批，否則讀一頁。 */
  backfillNext(): Promise<void> {
    return this.backfill.backfillNext();
  }

  // 本機驗收用：列出事件、來源與回覆的狀態。只經由本機開發路由讀取，部署的 Worker 不開放。
  async devSnapshot() {
    const rows = (query: string) => this.sql.exec(query).toArray();
    return {
      events: rows("SELECT id, state, reason, attempts, attachment_state FROM events ORDER BY seq"),
      sources: rows(`SELECT key, canonical, notion_page_id, prior_page_removed, classify_state, classify_reason,
        organize_state, organize_reason, organize_attempts FROM sources ORDER BY rowid`),
      organized: rows("SELECT source_key, card_page_id, inbox_page_id, action, card, added_blocks, notice_state FROM organized ORDER BY id"),
      spend: { total: this.governor.monthSpend(), organize: this.governor.organizeSpend(), cache: this.governor.cacheStats() },
      replies: rows("SELECT message_id, state, text FROM replies ORDER BY rowid"),
      alarm: await this.storage.getAlarm(),
    };
  }

  /**
   * 部署腳本（/deployed，fromDeploy = true）或 Worker 的排程（每 15 分鐘）傳入目前的版本；
   * 新版本或回退時靜音通知擁有者（#124）。只有部署腳本判斷回退（#137）。回傳做了什麼。
   */
  async announceVersion(version: VersionInfo, fromDeploy = false, origin: string | null = null): Promise<AnnounceResult> {
    if (origin) this.rememberOrigin(origin);
    // 部署後 InboxDO 可能還在跑舊程式：用它打包的舊 CHANGELOG 比對，會把新版本誤判成「只更新設定」（1.3.0 部署時發生）。
    // 傳進來的是 Worker（新程式）的版本；和自己的程式版本不同就先不比對，由部署腳本再試或排程 15 分鐘內補送。
    const own = this.codeVersion();
    if (own && own !== version.id) {
      log("INFO", "deploy_notice_stale", { state: fromDeploy ? "deploy" : "schedule" });
      return "stale";
    }
    return this.releases.announce(version, CHANGELOG, { fromDeploy });
  }

  /** 這個 InboxDO 執行中的程式版本（Version metadata binding；沒有時回空字串，不檢查）。測試可以換掉。 */
  codeVersion: () => string = () => (this.env as unknown as { CF_VERSION_METADATA?: { id?: string } }).CF_VERSION_METADATA?.id ?? "";

  /** /status 的 Worker 版本（#234）：ID 與建立時間。測試可以換掉。 */
  workerVersion: () => { id: string; timestamp: string } | null = () => {
    const meta = (this.env as unknown as { CF_VERSION_METADATA?: { id?: string; timestamp?: string } }).CF_VERSION_METADATA;
    return meta?.id ? { id: meta.id, timestamp: meta.timestamp ?? "" } : null;
  };

  /** 排程（每 15 分鐘）呼叫：跟上使用者在 Notion 畫面裡改的分類、標籤名稱（#133 第 2d 步）；排了背景工作時排 alarm。 */
  async syncTaxonomy(): Promise<SyncResult> {
    const result = await this.taxonomySync.check();
    if (result.jobs.length) await this.schedule.scheduleAt(this.clock());
    return result;
  }

  /**
   * 排程（每 15 分鐘）呼叫：收下 Cloudflare 官方用量（#332）。到了更高的門檻時馬上排 alarm 重算熔斷並通知。
   * 回傳還沒核對的前一天（YYYY-MM-DD），由 Worker 查好再交給 checkOfficialUsage。
   * notes 是 Worker 直接送過的通知，noted 是這裡今天通知到哪一級：兩邊互相交換，同一個門檻才只通知一次。
   */
  async recordOfficialUsage(day: string, totals: Partial<OfficialUsage>, notes: UsageNote[] = []):
    Promise<{ checkDay: string | null; noted: Record<string, string> }> {
    // 權杖失效只看資料庫類的查詢；Workers AI 讀得到不代表它也恢復。恢復時叫醒 alarm 忘掉通知過的狀態，再失效才會再通知。
    const recovered = "do_rows_read" in totals && this.services.status("cloudflare") !== 0;
    if (recovered) this.services.record("cloudflare", 0);
    const past = this.alerts.mergeUsageNotes(notes);
    const raised = this.governor.recordOfficial(day, totals);
    if (raised || past || recovered) await this.schedule.scheduleAt(this.clock());
    return { checkDay: this.usageCheck.due(), noted: this.alerts.usageNoteLevels(Object.keys(totals), this.governor.officialLevels()) };
  }

  /** 官方用量的權杖被拒（401／403）：由失敗通知送一次，恢復後忘掉。 */
  async officialUsageDenied(status: number): Promise<void> {
    if (this.services.status("cloudflare") !== status) await this.schedule.scheduleAt(this.clock());
    this.services.record("cloudflare", status);
  }

  /** 每日核對（#332）：official 是 day 那天 Gleaner 自己部分的官方數字。 */
  async checkOfficialUsage(day: string, official: OfficialUsage): Promise<void> {
    await this.usageCheck.record(day, official);
  }

  /** 排程（每 15 分鐘）呼叫：每天查一次 GitHub 上有沒有更新的正式版本，有就提醒擁有者（#54）。enabled 是 GLEANER_UPDATE_CHECK 不是 0。 */
  async checkUpdate(_enabled: boolean): Promise<UpdateResult> {
    // 開關以 InboxDO 生效的設定為準（管理畫面可以改，#52）；Worker 傳來的是部署設定的值，只為了相容保留參數。
    return this.releases.checkUpdate(CHANGELOG, { enabled: this.updateCheck });
  }

  /** 管理畫面（Telegram Mini App，#52）的資料；Worker 驗證過擁有者才呼叫。 */
  /** 首頁的 Notion 檢查（#224）的快取：公開的首頁最多每分鐘實際呼叫 Notion 一次。 */
  private setupCache: { at: number; result: SetupCheck } | null = null;

  /** 首頁（GET /）顯示的 Notion 檢查：收件匣與卡片資料庫讀不讀得到、欄位對不對。只回狀態，不含 ID 或錯誤原文。 */
  async setupCheck(): Promise<SetupCheck> {
    const now = this.clock();
    if (this.setupCache && now - this.setupCache.at < 60) return this.setupCache.result;
    const health = await this.writer.notionHealth();
    const inbox: NotionCheck = health.state === "rate_limited" ? health
      : health.state === "missing" ? { state: "not_found" } : { state: health.state };
    const cards = this.cards && health.state !== "unauthorized" ? await this.cardsSetup.check() : null;
    const result = { inbox, cards };
    this.setupCache = { at: now, result };
    return result;
  }

  async dashboard(): Promise<DashboardData> {
    return await dashboardData(this, this.replies);
  }

  /** 管理畫面第二版（#52）的名單動作；Worker 驗證過擁有者才呼叫。改到名單時排 alarm，讓 /block 清單訊息跟著更新。 */
  async domainAction(action: DomainAction, input: string): Promise<DomainActionResult> {
    const now = this.clock();
    const result = this.domains.appAction(action, input, now);
    if (result.done) await this.schedule.scheduleAt(now);
    return { ...result, domains: dashboardDomains(this) };
  }

  /** 管理畫面第三版（#52）的動作按鈕：/retry、/export、/backfill、/pause、/resume；Worker 驗證過擁有者才呼叫。 */
  async commandAction(action: CommandAction): Promise<CommandActionResult> {
    return await appCommand(this, action);
  }

  /**
   * 管理畫面第五版（#52）的稽核套用與不套用；Worker 驗證過擁有者才呼叫。成功時在背景套用到 Notion
   * 並更新聊天室裡那批的訊息（同按下 /audit 的按鈕）。
   */
  async auditAction(action: AuditAction, batch: number, n: number | null): Promise<AuditActionResult> {
    const result = this.audit.appAction(batch, action, n);
    if (result.done) this.background(this.replies.replyAudit());
    return { ...result, audits: auditRuns(this) };
  }

  /** 管理畫面（#52）的匯出與補讀進度；畫面在有進行中的項目時定時呼叫，只讀進度，不檢查 Notion。 */
  async progress(): Promise<DashboardProgress> {
    return await appProgress(this);
  }

  // 本機開發用的健康檢查：寫入一筆再讀回，確認 SQLite 儲存可讀寫。
  async ping(): Promise<{ sqlite: boolean; lastPing: string }> {
    const now = new Date().toISOString();
    this.store.setMeta("last_ping", now);
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'last_ping'").one();
    return { sqlite: row.value === now, lastPing: row.value };
  }
}

/** InboxDO 的對外進入點：Worker、VaultDO 與 LaneDO 呼叫的 RPC，加上 alarm。新增 RPC 時要列在這裡，用量才會算到。 */
export const INBOX_ENTRIES = ["alarm", "ingest", "pressButton", "countWorkerRequests", "runJob",
  "reportVaultPause", "reportCardDifferences", "reportExportProgress", "reportCardSync", "termsBudget",
  "taxonomyView", "taxonomyAction", "taxonomyPage", "taxonomyJobList", "taxonomyUndo", "suggestionAction", "proposalAction",
  "mcpStartLogin", "mcpLoginStatus", "mcpFinishLogin", "mcpGrantIssued", "mcpGrantRevoked",
  "agentTaxonomy", "agentCards", "agentFind", "agentCard", "agentStatus", "agentPropose", "agentClearUndo", "agentProposal", "agentReread",
  "recordOfficialUsage", "officialUsageDenied", "checkOfficialUsage", "announceVersion", "syncTaxonomy", "checkUpdate", "setupCheck",
  "dashboard", "progress", "settingAction", "domainAction", "commandAction", "auditAction", "devSnapshot", "ping"] as const;
meterEntries(InboxDO as unknown as { prototype: InboxDO & { meter: UsageMeter } }, INBOX_ENTRIES);
