// InboxDO 拆成模組（issue #53）：各模組只透過 InboxHost 取用 Durable Object 的欄位與其他模組。
// 欄位一律在呼叫時才讀：測試會在建構之後換掉 notion、telegram、clock、classifier 等欄位。
// 外部 client（Notion、Telegram、模型、讀附件、VaultDO）只描述這裡實際用到的部分，測試替身照這個形狀就能用。
import type { WorkerVersion } from "../core/status-text.ts";
import type { PlacedBlock, TopicLayout } from "../core/topic.ts";
import type { NotionBlock } from "../core/notion-text.ts";
import type { MissingKeys } from "../core/status-text.ts";
import type { LaneClient, Lanes } from "./lanes.ts";
import type { Domains } from "./domains.ts";
import type { ClassifyResult } from "../core/classify.ts";
import type { VaultStatus } from "../core/status-text.ts";
import type { ReadItem } from "../core/understand.ts";
import type { OfficialSnapshot } from "../core/official-usage.ts";
import type { R2Usage, UsageHistoryRow, VectorStats } from "../core/usage.ts";
import type { CardImages } from "../core/card-blocks.ts";
import type { Card } from "../core/cards.ts";
import type { Labels } from "../core/audit.ts";
import type { LabelCounts } from "../core/taxonomy.ts";
import type { AuditCandidate, SimilarCard } from "../core/vectors.ts";
import type { Audit } from "./audit.ts";
import type { TaxonomyStore } from "./taxonomy.ts";
import type { TaxonomyDb, TaxonomyJobs } from "./taxonomy-jobs.ts";
import type { TaxonomySuggest } from "./taxonomy-suggest.ts";
import type { AgentAccess } from "./agent-access.ts";
import type { AppSetting } from "../miniapp/types.ts";
import type { Provider } from "../core/openai-config.ts";
import type { CacheUsage, ClassifyPrompt, DraftOutput } from "../llm.ts";
import type { PageMeta, VideoRef } from "../metadata.ts";
import type { PageFields } from "../notion.ts";
import type { ReplyButton } from "../telegram.ts";
import type { Alerts } from "./alerts.ts";
import type { Services } from "./services.ts";
import type { ExaOutcome } from "../platforms/exa.ts";
import type { GeminiVideoOutcome } from "../platforms/gemini.ts";
import type { Backfill } from "./backfill.ts";
import type { Classify } from "./classify.ts";
import type { Video } from "./video.ts";
import type { Governor } from "./governor.ts";
import type { Intake } from "./ingest.ts";
import type { Organize } from "./organize.ts";
import type { CardSync } from "./card-sync.ts";
import type { CardWrites } from "./card-writes.ts";
import type { CardWrite } from "../card-store.ts";
import type { CardsSetup } from "./cards-setup.ts";
import type { NotionCheck } from "../core/notion-check.ts";
import type { Reading } from "./reading.ts";
import type { Replies } from "./replies.ts";
import type { Schedule } from "./schedule.ts";
import type { MetaStore } from "./store.ts";
import type { Writer } from "./writer.ts";

export type { ClassifyResult, PageFields };

/** Durable Object 的 SQL（經過用量計量包裝）；只用 exec。 */
export type SqlExec = Pick<SqlStorage, "exec">;

/** 用量計量（src/usage-meter.ts 的 UsageMeter）。 */
export interface Meter {
  sql: SqlExec;
  add(metric: string, n: number): void;
  request(wallMs: number): void;
  flush(nowSeconds: number): void;
  track<T>(work: () => T): T;
  totals(nowSeconds: number): Record<string, number>;
  history(from: string, to: string, nowSeconds: number): UsageHistoryRow[];
}

export interface NotionClient extends TaxonomyDb {
  token: string;
  source: string;
  classificationSchema(): Promise<{ tags: string[]; missing: string[] }>;
  pageFields(page: string): Promise<PageFields>;
  inboxPages(cursor: string | null): Promise<{ ids: string[]; next: string | null }>;
  writeClassification(page: string, fields: { result: ClassifyResult; scope: string; model: string; at: string;
    finalUrl: string | null; status?: string | null }): Promise<unknown>;
  upload(file: { name: string; mime: string | null; bytes: Uint8Array }): Promise<string>;
  find(key: string): Promise<string | null>;
  probe(): Promise<unknown>;
  pageState(page: string): Promise<string>;
  hasEvent(page: string, eventId: string): Promise<boolean>;
  hasToggle(page: string, marker: string): Promise<boolean>;
  create(event: ReadyEvent, options: { priorPageRemoved: number }): Promise<string>;
  appendBlocks(page: string, blocks: unknown[]): Promise<unknown>;
  append(page: string, event: ReadyEvent): Promise<unknown>;
  trashPage(page: string): Promise<void>;
  restorePage(page: string): Promise<void>;
  markNeedsInfo(page: string): Promise<void>;
  markOptOut(page: string): Promise<void>;
  markNew(page: string): Promise<void>;
  /** 在單選或多選欄位加選項（分類樹新增分類時，#133）；回傳真的加上的名稱。 */
  addOptions(property: string, names: readonly string[]): Promise<string[]>;
}

/** 卡片資料庫（src/notion-cards.ts 的 NotionCards，自動整理用到的部分）。 */
export interface CardsClient {
  createCard(card: Card, images?: CardImages): Promise<string>;
  findCardsByKey(key: string): Promise<string[]>;
  /** 「來源網址」有同一個來源的卡片（短網址展開後、YouTube 的幾種寫法）。 */
  findCardsByUrl(url: string): Promise<string[]>;
  verifyCard(id: string, card: Card, options?: { images?: number }): Promise<string[]>;
  appendShare(cardId: string, urls: string[] | null, line: string): Promise<string>;
  appendSupplement(cardId: string, text: string, heading?: string): Promise<string[]>;
  touchCard(cardId: string, date: string): Promise<void>;
  trashPage(page: string): Promise<void>;
  columns(): Promise<{ related: boolean; confidence: boolean }>;
  deleteBlock(id: string, cardId: string): Promise<void>;
  /** 主題卡併入與復原（ADR 0009）。 */
  topicLayout(cardId: string): Promise<TopicLayout | null>;
  topicProps(cardId: string): Promise<{ title: string; keys: string[]; urls: string[] } | null>;
  insertAfter(cardId: string, afterId: string, blocks: NotionBlock[]): Promise<string[]>;
  blocksAfter(cardId: string, afterId: string, n: number): Promise<PlacedBlock[]>;
  setParagraph(blockId: string, text: string, cardId: string): Promise<void>;
  /** 查證後發現已經插入的區塊：補記給直接寫入（#308）。測試用的假 client 可以沒有。 */
  foundInserted?(cardId: string, afterId: string, blocks: NotionBlock[], ids: string[]): void;
  setTopicProps(cardId: string, props: { title?: string; keys: string[]; urls: string[]; updated?: string }): Promise<void>;
  /** 設定檢查（#224）：讀欄位，不寫入。 */
  check?(): Promise<NotionCheck>;
}

/** /audit 改卡片標籤與分類（src/notion-cards.ts 的 NotionCards，#14）。labels：卡片不存在或在垃圾桶時為 null。 */
export interface AuditCardsClient extends TaxonomyDb {
  labels(id: string): Promise<Labels | null>;
  setLabels(id: string, labels: Labels): Promise<void>;
  /** 在單選或多選欄位加選項（分類樹新增分類或標籤時，#133）。 */
  addOptions(property: string, names: readonly string[]): Promise<string[]>;
}

/** 寫卡片的模型（src/llm.ts 的 CardWriter）。 */
export interface CardWriterClient {
  name: string;
  /** 供應者與會不會花錢（#21）；沒寫時當成 Claude。 */
  provider?: Provider;
  paid?: boolean;
  /** schema：這次要的 JSON 結構（分類樹變了，標籤清單也跟著變）；沒給時用建立時的 schema。 */
  write(prompt: { system: string; page: string; schema?: Record<string, unknown> }): Promise<DraftOutput>;
  shorten(title: string, max: number): Promise<DraftOutput>;
}

export interface TelegramClient {
  token: string;
  send(chat: number, text: string, replyTo: number, buttons?: ReplyButton[]): Promise<number>;
  edit(chat: number, text: string, messageId: number, buttons?: ReplyButton[]): Promise<number>;
  /** silent：靜音送出（Telegram 的 disable_notification，部署通知用，#124）；buttons：訊息下方的按鈕（自動稽核的「全部復原」）。 */
  notify(chat: number, text: string, options?: { silent?: boolean; buttons?: ReplyButton[] }): Promise<number>;
  /** 回應按鈕（自動整理的「復原」）；沒有按鈕的測試替身可以不實作。 */
  answer?(callbackId: string, text: string): Promise<void>;
}

/** 附件來源：正式環境是 Telegram，本機驗收是 dev-fixtures.ts 的測試檔。 */
export interface FileSource {
  getFile(fileId: string | null): Promise<{ path: string; size?: number | null }>;
  download(path: string, maxBytes: number): Promise<Uint8Array>;
}

export interface ClassifierModel {
  name: string;
  paid?: boolean;
  provider?: Provider;
  takeNeurons?(): number;
}

/** 分類模型（src/llm.ts 的 ModelRouter）。 */
export interface Classifier {
  name: string;
  hasFree?: boolean;
  models?: ClassifierModel[];
  /** Claude 的金鑰狀態：null 還沒呼叫過；0 正常；401／403 被拒。 */
  authStatus?: number | null;
  /** 同上，OpenAI 相容服務的（#21）。 */
  openaiStatus?: number | null;
  /** 上面那個狀態是付費模型還是免費模型看出來的。 */
  openaiPaid?: boolean;
  classify(prompt: ClassifyPrompt, options: { allowPaid: boolean; allowed?: (model: { provider?: Provider; paid?: boolean }) => boolean }): Promise<{ raw: unknown; costUsd: number;
    openaiUsd?: number; name?: string; cache?: CacheUsage; failedCaches?: CacheUsage[] }>;
}

/** 讀附件內容（src/reader.ts 的 MediaReader）。 */
export interface Reader {
  transcribeName: string;
  visionName: string;
  canExtractFrames: boolean;
  framesPaused?: boolean;
  /** 抽畫面熔斷中（有 Media binding）：要抽畫面的內容等額度重置（#58）。 */
  mediaPaused?: boolean;
  takeUsage?(): { neurons: number; media: number };
  transcribe(bytes: Uint8Array): Promise<{ text: string; seconds: number | null }>;
  frames(bytes: Uint8Array, seconds: number | null): Promise<Uint8Array[]>;
  describe(images: Uint8Array[], mime?: string, fromVideo?: boolean): Promise<string>;
}

/** fetchMeta 的結果（測試替身可能回 null）。 */
export type LinkMeta = PageMeta;
/** 網址分享裡的影片（X 貼文、IG Reels）。 */
export type LinkVideo = VideoRef;

/** /export 進度（VaultDO.exportProgress）。 */
export interface ExportProgress {
  ready: boolean;
  scanned: boolean;
  done?: number;
  pendingCards: number;
  pendingImages: number;
  failed?: number;
  paused?: string | null;
  /** 最近一次有匯出東西的時間（秒）與數量（#86）。 */
  lastExport?: { at: number; cards: number; images: number } | null;
  /** 匯出暫時不會前進：用量熔斷（usage）或一直失敗在退避重試（failing）（#93）。 */
  stalled?: "usage" | "failing" | null;
  /** 上次 /export 回報之後 Obsidian 新增、修改、刪除的卡片數（2026-12-04）。 */
  summary?: { added: number; modified: number; deleted: number } | null;
}

/** /export 立即匯出的結果（VaultDO.exportNow）。 */
export interface ExportResult {
  ready: boolean;
  missing?: string[];
  retriedImages?: number;
  deleteBlocked?: number;
  deleteConfirmed?: number;
  usageBreak?: boolean;
  /** VaultDO 開始這次匯出的時間（秒，VaultDO 的時鐘）；進度從這個時間算（#86）。 */
  startedAt?: number;
}

/** /status 與 /usage 用的卡片匯出計數（VaultDO.stats）。 */
export type VaultStats = VaultStatus & { usage?: R2Usage | null; vectors?: VectorStats | null };

/** VaultDO 的 RPC（卡片匯出到 R2，ADR 0004）。 */
export interface VaultClient {
  exchangeUsage(totals: Record<string, number>, official?: OfficialSnapshot | null): Promise<Record<string, number>>;
  usageHistory(from: string, to: string): Promise<UsageHistoryRow[]>;
  setUsageBreak(until: number): Promise<unknown>;
  exportProgress(since: number): Promise<ExportProgress | null>;
  exportNow(options: { confirmDelete: boolean }): Promise<ExportResult>;
  stats(): Promise<VaultStats>;
  /** 額度用完時暫存在 R2 的分享計數（/status）；沒有 R2 時為 null。測試用的假 client 可以沒有。 */
  overflowCounts?(): Promise<{ waiting: number; failed: number } | null>;
  /** /audit 的分段排名（#14、#30 之後）：一直呼叫到 finished；job 為 null 時開始新的排名。 */
  auditRank(job: string | null): Promise<{ job: string; finished: false } | { job: string; finished: true; stale?: boolean;
    stats?: { cards: number; vectors: number; judged: number; total: number } }>;
  /** 排好的候選，從 offset 開始最多 limit 張；job 不是目前的排名時為 null。 */
  auditPage(job: string, offset: number, limit: number): Promise<Array<AuditCandidate & { hash: string }> | null>;
  /** /audit 給使用者看過的卡片（#30）：分類與標籤是看的時候的值；applied 是套用後的新值。 */
  markAudited(marks: Array<{ id: string; category: string; tags: string[]; applied?: boolean }>): Promise<void>;
  /** 找相似卡片（自動整理 #26、/find）；Workers AI 沒開或用量到 95% 時為 null。
   * keywords：/find 混入關鍵字比對；Workers AI 不能用時只用關鍵字找（keywordOnly）。 */
  similarCards(text: string, limit: number, options?: { keywords?: boolean }):
    Promise<{ cards: SimilarCard[]; keywordOnly?: boolean } | null>;
  /** 卡片剛寫進 Notion 或改過（#266）：立刻更新副本與 R2；有 seq 的做完回報。測試用的假 client 可以沒有。 */
  syncCards?(items: Array<{ id: string; seq?: number; gone?: boolean }>): Promise<{ ready: boolean; paused: boolean }>;
  /** 直接寫入（#308）：依序套用卡片的修改；ready 是 false 表示沒有開，不用再送。測試用的假 client 可以沒有。 */
  writeCards?(writes: CardWrite[]): Promise<{ ready: boolean }>;
  /** 每個分類與標籤用了幾張卡片（#133 第 3 步）。測試用的假 client 可以沒有。 */
  labelCounts?(): Promise<LabelCounts>;
  /** 某個分類或標籤的卡片（#133 第 4 步，遠端 MCP）。測試用的假 client 可以沒有。 */
  labelCards?(field: "category" | "tag", name: string, limit: number, offset: number):
    Promise<{ total: number; cards: Array<{ id: string; title: string; category: string; tags: string[] }>; at: number | null }>;
  /** 已匯出卡片的欄位與內文（遠端 MCP 的 get_card）。測試用的假 client 可以沒有。 */
  cardBody?(id: string): Promise<{ id: string; title: string; category: string; tags: string[]; urls: string[]; created: string;
    updated: string; body: string; at: number | null } | null>;
  /** 管理畫面改了 VaultDO 也讀的設定（自動分類，#52）：同步紀錄過去。測試用的假 client 可以沒有。 */
  applySettings?(rows: Record<string, { value: string; env: string }>): Promise<void>;
}

/** READY_SQL 的一列：到期、輪得到的事件，連同訊息與來源。 */
export type ReadyEvent = {
  id: string;
  seq: number;
  state: string;
  attempts: number;
  source_key: string;
  original_url: string;
  attachment_kind: string | null;
  file_id: string | null;
  attachment_name: string | null;
  attachment_mime: string | null;
  attachment_size: number | null;
  attachment_state: string | null;
  upload_id: string | null;
  uploaded_at: number;
  media_elsewhere: string | null;
  attachment_note: string | null;
  raw_text: string;
  received_at: string;
  shared_at: string;
  canonical: string;
  notion_page_id: string | null;
  prior_page_removed: number;
  media: number;
  album: number;
};

/** 要讀的附件或網址影片：事件（id）或補讀表的一頁（page_id），加上讀取結果的欄位。 */
export interface ReadingItem extends ReadItem {
  page_id?: string;
  attachment_kind?: string | null;
  attachment_mime?: string | null;
  file_id?: string | null;
  original_url?: string | null;
  attachment_seconds?: number | null;
  reading_written?: number | null;
}

/** 讀取的結果：存回事件或補讀表的欄位。 */
export interface ReadResult {
  understand_state: string;
  transcript?: string | null;
  transcript_seconds?: number | null;
  visual?: string | null;
  visual_images?: number;
}

/** 分類或補讀失敗時要寫回的狀態（Classify.failure）。 */
export interface FailureOutcome {
  state: "blocked" | "pending";
  reason: string;
  nextAt: number;
  /** 這次不算一次嘗試（抽畫面熔斷，等額度重置，#58）：呼叫端把嘗試次數退回。 */
  uncounted?: boolean;
}

/** 模組會用到的 InboxDO 欄位與其他模組。 */
export interface InboxHost {
  readonly storage: DurableObjectStorage;
  readonly meter: Meter;
  sql: SqlExec;
  clock: () => number;
  /** 使用者看得到的時間用這個時區（GLEANER_TIMEZONE，預設 Asia/Taipei）。 */
  timeZone: string;
  /** 這個 InboxDO 執行中的 Worker 版本（Version metadata，#234）；沒有時回 null。 */
  workerVersion?: () => WorkerVersion | null;
  notion: NotionClient;
  telegram: TelegramClient;
  owner: number | null;
  classifier: Classifier | null;
  budgetUsd: number;
  /** 有沒有設定讀官方用量的權杖與帳號（#332）。 */
  officialEnabled: boolean;
  /** 有沒有設定好 OpenAI 相容服務（#21）：決定用量畫面要不要列它。 */
  openai?: boolean;
  /** 每月 Claude 預算的換月日（1～28，#151）。 */
  budgetResetDay: number;
  reader: Reader | null;
  fetchMeta: (url: string) => Promise<LinkMeta | null>;
  downloadVideo: (url: string, maxBytes: number) => Promise<Uint8Array>;
  files: FileSource;
  vault: VaultClient | null;
  /** 自動整理（GLEANER_AUTO_ORGANIZE=1 才有）：寫卡片的模型與卡片資料庫。 */
  cardWriter: CardWriterClient | null;
  cards: CardsClient | null;
  /** /audit（#14）：判斷標籤的模型（Claude Sonnet）與改卡片標籤的 client。 */
  auditor: CardWriterClient | null;
  auditCards: AuditCardsClient | null;
  /** 自動稽核（ADR 0007 補充）：每幾天跑一次；關閉時為 null（GLEANER_AUTO_AUDIT，config.ts 的 autoAuditDays）。 */
  autoAudit: number | null;
  /** /find 一次找幾張（#260，設定「/find 最多找幾張」，core/find.ts 的 findKeep）。 */
  findKeep: number;
  /** /find 要不要列 Notion 網址（#267，設定「/find 顯示 Notion 網址」）。 */
  findNotionUrl: boolean;
  /** 自動整理時要不要併入同主題的舊卡片（#267，設定「併入舊卡片」）。 */
  mergeTopics: boolean;
  /** 同時分類與整理的通道（#86 第二段）；null 時沿用 alarm 裡一則一則做。 */
  laneClients: LaneClient[] | null;
  /** 看影片專用的通道（ADR 0009 Q53）；沒有通道或沒有設定 GEMINI_API_KEY 時為 null，改在 alarm 裡看。 */
  videoClient: LaneClient | null;
  /** 沒有設定的選用金鑰（新手模式，#54）：/status 說明少了什麼功能。 */
  missingKeys: MissingKeys;
  /** 這個 InboxDO 的 ID（字串），通道回呼時用。 */
  readonly inboxId: string;

  readonly store: MetaStore;
  readonly intake: Intake;
  readonly writer: Writer;
  readonly reading: Reading;
  readonly classify: Classify;
  readonly video: Video;
  readonly organize: Organize;
  /** 卡片資料庫的設定狀態（#224）。 */
  readonly cardsSetup: CardsSetup;
  readonly cardSync: CardSync;
  readonly cardWrites: CardWrites;
  readonly backfill: Backfill;
  readonly replies: Replies;
  readonly governor: Governor;
  readonly alerts: Alerts;
  readonly schedule: Schedule;
  readonly lanes: Lanes;
  readonly domains: Domains;
  readonly services: Services;
  readonly audit: Audit;
  /** 分類樹（#133 第 2 步）：目前使用的分類與標籤。 */
  readonly taxonomy: Pick<TaxonomyStore, "current">;
  /** 分類樹的改名、合併、刪除（#133 第 2c 步）：背景逐頁改 Notion 與「全部復原」。 */
  readonly taxonomyJobs: TaxonomyJobs;
  /** 線上分類與整理時模型建議新增的分類或標籤（#133 第 5 步）。 */
  readonly taxonomySuggest: TaxonomySuggest;
  /** 本機 Agent 經遠端 MCP 的登入與提案（#133 第 4 步）。 */
  readonly agentAccess: AgentAccess;
  /** 管理畫面的可改設定（目前的值與來源，#52）。 */
  editableSettings(): AppSetting[];
  /** 讀不到的網站改向 Exa 拿內容（#140）；沒有設定 EXA_API_KEY 時為 null。 */
  exa: ((url: string, maxCharacters?: number) => Promise<ExaOutcome>) | null;
  /** YouTube 影片沒有字幕時請 Gemini 看影片整理重點（ADR 0009 Q53）；沒有設定 GEMINI_API_KEY 時為 null。 */
  gemini: ((videoUrl: string, model: string) => Promise<GeminiVideoOutcome>) | null;
}
