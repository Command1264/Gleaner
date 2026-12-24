// 把 Notion 卡片資料庫匯出到 R2，給 Remotely Save 同步到電腦與手機的 Obsidian（ADR 0004，架構 3.5「匯出到 R2」）。
// - Notion 卡片資料庫是唯一來源；這裡只讀 Notion、只寫 R2。
// - 每次 alarm 只做一件事（掃描、一張卡片、一張圖片或一個刪除），讓每次執行的 CPU 與 subrequest 都很小。
// - 檔案一律加密（RClone Crypt）；金鑰沒設好就不匯出，絕不寫明文（Remotely Save 會解不開，內容也會外洩）。
// - 卡片與圖片都先記「處理中」並計一次嘗試再做：CPU 超限時 Cloudflare 直接中止執行，下一次看到還在處理中就算失敗一次。
//   圖片失敗 3 次降級成只留在 Notion，之後每天重試一次，/export 立即重試；卡片失敗 5 次轉 failed，/export 重新排入。
// - 出錯時指數退避（最長 1 小時），不會每秒重試把 Durable Object 的免費額度與 Notion 的限流用完。
// - 設定（vault 資料夾、卡片資料庫、金鑰）改了就全部重新匯出；一次掃描要刪掉很多卡片時先停下來，等使用者確認。
// - 用量保護（2026-11-30 使用者要求不要被收費；R2 沒有硬上限可設）：Worker 自己記錄本月寫入次數與寫進去的檔案大小，
//   到上限就暫停匯出並請 InboxDO 用 Telegram 通知一次；刪除照常（免費，還會讓儲存量下降）。下個月寫入次數歸零後自動恢復。
import { DurableObject } from "cloudflare:workers";
import { cleanEnv } from "./config.ts";
import { CARD_DIR, ATTACHMENT_DIR, cardFileName, cardPath, cardSourceUrl } from "./core/cards.ts";
import { blocksToMarkdown } from "./core/notion-markdown.ts";
import { cardFromProperties, cardMarkdown, fillImages } from "./core/vault-card.ts";
import type { ExportCard } from "./core/vault-card.ts";
import type { CardSummary } from "./core/organize.ts";
import { NotionCards } from "./notion-cards.ts";
import { CARD_STORE_SCHEMA, type CardWrite, CardStore } from "./card-store.ts";
import type { CardDifference } from "./card-check.ts";
import { settingOn } from "./miniapp/types.ts";
import { type DrainResult, type OverflowInbox, type OverflowTelegram, drainOverflow, overflowCounts } from "./overflow.ts";
import { Telegram } from "./telegram.ts";
import { vaultCipher } from "./vault-crypt.ts";
import type { VaultCipher } from "./vault-crypt.ts";
import { ApiError, backoff, withDeadline, withTimeout } from "./http.ts";
import { log } from "./log.ts";
import type { VaultKeyResult, VaultKeyState } from "./miniapp/types.ts";
import { type LabelCounts, countLabels } from "./core/taxonomy.ts";
import { timeZoneFromEnv } from "./core/time.ts";
import { type SettingRows, activeOverrides } from "./inbox/settings.ts";
import { USAGE_TABLE, UsageMeter, addTotals, meterEntries } from "./usage-meter.ts";
import { HISTORY_KEYS, USAGE_METRICS, breakState, periodId } from "./core/usage.ts";
import type { UsageHistoryRow } from "./core/usage.ts";
import { type OfficialSnapshot, type OfficialUsage, officialTotals } from "./core/official-usage.ts";
import { EMBED_BATCH, EMBED_MODEL, addToGroups, auditMarkText, decodeVector, embedNeurons, embedText, encodeVector, finishGroups,
  labelsKey, nearestCards, normalize, scoreCard, tokenNeurons } from "./core/vectors.ts";
import type { AuditCandidate, FoundSection, Groups, SimilarCard } from "./core/vectors.ts";
import { FIND_SECTIONS, SEARCH_FORM_VERSION, hybridRank, searchForm } from "./core/find.ts";
import { SECTIONS_VERSION, cardSections, sectionText } from "./core/sections.ts";
import type { CardSyncGap, CardSyncReport } from "./core/card-sync-gap.ts";
import { FIND_TERMS_VERSION, findShortText, findTermsPrompt, parseFindTerms } from "./core/find-terms.ts";
import { DEFAULT_WORKERS_AI_MODEL, WorkersAiModel, authStatusOf, chargedCost, gemmaOrOpenAi } from "./llm.ts";
import { type OpenAiChat, openAiChatFromEnv } from "./openai.ts";
import type { AiBinding } from "./llm.ts";

export const SCAN_INTERVAL_SECONDS = 15 * 60;
/**
 * /audit 排名每一步最多評分幾張卡片（#30 之後）：每張卡片要和每個標籤、分類的中心算內積（約 75 × 1024 次乘加）。
 * 本機實測（320 張、75 組）4 張一步：中位數 1.5 毫秒、剛啟動還沒最佳化時最多約 5.6 毫秒；16 張一步最多 13 毫秒。
 * 每步的 CPU 都要低於免費方案的 10 毫秒（2026-12-04 使用者要求）。
 */
export const AUDIT_RANK_CHUNK = 4;
/** 每一步最多把幾張卡片加進中心（每張只加 4～6 次向量；32 張一步本機最多約 4 毫秒，含讀寫中心）。 */
const AUDIT_GROUP_CHUNK = 32;
/** 每一步最多補算幾張卡片的文字雜湊。 */
const AUDIT_HASH_CHUNK = 16;

/** /audit 排名的統計：卡片數、向量算好的張數、看過而略過的張數、排進候選的張數。 */
export interface AuditRankStats { cards: number; vectors: number; judged: number; total: number }
export type AuditRankResult = { job: string; finished: false }
  | { job: string; finished: true; stale?: boolean; stats?: AuditRankStats };
type RankRow = { page_id: string; card: string; text_hash: string | null; vhash: string | null; vec: ArrayBuffer | null };
export const IMAGE_MAX_ATTEMPTS = 3;
export const CARD_MAX_ATTEMPTS = 5;
export const DEGRADED_RETRY_SECONDS = 24 * 3600;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// 一次掃描要刪掉這麼多張、而且超過這個比例時先不刪（Integration 失去權限或換了資料庫，查詢會少回很多頁）。
export const MASS_DELETE_MIN = 5;
export const MASS_DELETE_RATIO = 0.2;
// R2 免費額度：每月 10 GB 儲存、100 萬次 Class A（寫入、列出）、1,000 萬次 Class B（讀取）（平台能力 F6）。
// Worker 只用 Class A 的 10%，其餘留給電腦與手機的 Remotely Save（每 5 分鐘列出一次，兩台約 2 萬次／月）；儲存用到 80% 就停。
export const PUT_LIMIT = 100_000;
export const STORAGE_LIMIT_BYTES = 8_000_000_000;
// 卡片 Markdown 的格式版本：改了卡片的寫法（frontmatter、內文連結）就加一，已匯出的卡片會重新讀 Notion 並重寫一次。
// 2：分類改純文字、分類與標籤寫進 tags、可能同主題寫成連結、不再匯出分類筆記（2026-12-04）。
// 3：tags 只放卡片標籤，不放分類（2026-12-04）。
export const RENDER_VERSION = "3";
const STEP_SECONDS = 1;
// 已存大小（加總三張表）最多每 10 分鐘重算一次（#37）。
const STORED_BYTES_SECONDS = 600;
const MAX_BACKOFF_SECONDS = 3600;
// 算向量失敗時隔多久再試（#14）：失敗不影響匯出，下次掃描或 /export 之後再補。
const VECTOR_RETRY_SECONDS = 600;
const EMBED_TIMEOUT_MS = 60_000;
// 聯想詞（#256）：一步最多寫幾張卡片（每張一次 Gemma 呼叫）；當天 Workers AI 用到這個比例就先不寫，留額度給分類與向量。
const FIND_TERMS_BATCH = 5;
const FIND_TERMS_SHARE = 0.6;
/** 比對用寫法換版本時，一步重算幾張卡片的比對文字（不呼叫模型；Workers Free 每次執行 CPU 10 ms）。 */
const FIND_FORM_BATCH = 20;
const FIND_TERMS_TIMEOUT_MS = 30_000;
/** 立刻更新（#266）：讀 Notion 失敗後隔幾秒再試、回報 InboxDO 失敗時最多試幾次。 */
const SYNC_RETRY_SECONDS = 5;
const SYNC_REPORT_TRIES = 5;
/** 一直讀不到 Notion 時，密集重試多久（秒）就回報沒更新、交回一般匯出的退避；比 InboxDO 等的 120 秒短。 */
const SYNC_EXPORT_SECONDS = 60;
/** 剛要求立刻更新的卡片，Notion 的列表可能還查不到（索引延遲，或列表是在建立前查的）：這段時間內不當成被刪除。 */
const SYNC_GRACE_SECONDS = 600;
const AI_DAILY_NEURONS = USAGE_METRICS.find((m) => m.key === "ai_neurons")!.limit;

/** VaultDO 呼叫 InboxDO 的 RPC（只列用到的方法，不直接 import InboxDO）。 */
export interface InboxStub extends OverflowInbox {
  reportVaultPause(tag: string): Promise<void>;
  reportExportProgress(): Promise<void>;
  reportCardSync(report: CardSyncReport): Promise<void>;
  /** 直接寫入的內容和 Notion 不一樣的卡片（#308）：請 InboxDO 通知。 */
  reportCardDifferences(cards: CardDifference[]): Promise<void>;
  /** 聯想詞用 OpenAI 相容服務時（#21）：回報還沒記的花費與金鑰狀態，回傳現在還能不能用。 */
  termsBudget(report: TermsReport): Promise<boolean>;
}
/** status 是 llm.ts 的 authStatusOf；paid 是這個模型會不會花錢（免費的不受每月上限管）。 */
export interface TermsReport { costUsd: number; status: number | null; paid: boolean }
/** 還沒回報給 InboxDO 的聯想詞花費與金鑰狀態（vault_meta）。 */
const TERMS_USD_KEY = "terms_usd_pending";
const TERMS_STATUS_KEY = "terms_status_pending";
/** 推理模型會先思考再回答，要多留一些 tokens。 */
const TERMS_MAX_TOKENS = 2000;

/** /export 之後回報進度給 InboxDO 的期間（和 InboxDO 追蹤進度回覆的 30 分鐘相同）與最短間隔（#86）。 */
const NOTIFY_SECONDS = 30 * 60;
const NOTIFY_EVERY_SECONDS = 20;
/** 連續失敗幾次算「一直失敗」（退避 5、10、20 秒之後），/export 的進度回覆改成說明在背景重試（#93）。 */
const STALL_FAILS = 3;

/** 掃描時讀的卡片資料列。 */
type ScanRow = { page_id: string; edited: string; exported_at: number; state: string; synced_at: number };
/** 要算向量或聯想詞的卡片：轉向量的文字、它的雜湊、已存的向量的雜湊。 */
/** 還要算向量的小節（vault_sections）。 */
type SectionRow = { page_id: string; n: number; title: string; text: string };
type VectorRow = { page_id: string; card: ExportCard; text: string; hash: string; stored: string | null };
/** 圖片資料列（SELECT *）。 */
type ImageRow = {
  block_id: string;
  page_id: string;
  n: number;
  stem: string;
  file: string;
  r2_key: string | null;
  state: string;
  attempts: number;
  last_at: number;
  bytes: number;
};
/** 卡片資料列（SELECT *）。 */
type CardRow = {
  page_id: string;
  path: string;
  r2_key: string | null;
  edited: string;
  exported_at: number;
  body: string | null;
  card: string | null;
  state: string;
  attempts: number;
  next_at: number;
  bytes: number;
  sync_gen: number;
};
/** 下載圖片的結果：Notion 上已刪除時是 "gone"。 */
type DownloadResult = "gone" | { bytes: Uint8Array; ext: string };

class UsagePaused extends Error {
  reason: string;

  constructor(reason: string) {
    super(`usage_paused_${reason}`);
    this.reason = reason;
  }
}
const IMAGE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS vault_cards (
    page_id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE COLLATE NOCASE,
    r2_key TEXT,
    edited TEXT NOT NULL DEFAULT '',
    exported_at REAL NOT NULL DEFAULT 0,
    body TEXT,
    card TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at REAL NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS vault_images (
    block_id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    n INTEGER NOT NULL,
    stem TEXT NOT NULL,
    file TEXT NOT NULL,
    r2_key TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_at REAL NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS vault_notes (path TEXT PRIMARY KEY, r2_key TEXT NOT NULL);
  -- 存好就立刻更新的卡片（#266）：做完回報 InboxDO 後刪除。seq 是 InboxDO 給的編號，missing 是沒做到的部分（CardSyncGap 的 JSON）。
  CREATE TABLE IF NOT EXISTS vault_syncs (page_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, missing TEXT NOT NULL DEFAULT '[]',
    tries INTEGER NOT NULL DEFAULT 0, next_at REAL NOT NULL DEFAULT 0);
  -- 從 Obsidian 刪掉的卡片與時間：/export 回報「上次回報之後刪除幾張」用；回報過的下次 /export 時清掉。
  CREATE TABLE IF NOT EXISTS vault_deleted (page_id TEXT PRIMARY KEY, at REAL NOT NULL);
  -- 卡片向量（#14）：「標題＋摘要＋重點」的 bge-m3 向量（Float32 位元組）與那段文字的雜湊；文字改了才重算。
  CREATE TABLE IF NOT EXISTS vault_vectors (page_id TEXT PRIMARY KEY, hash TEXT NOT NULL, vec BLOB NOT NULL, at REAL NOT NULL);
  CREATE TABLE IF NOT EXISTS vault_audit (page_id TEXT PRIMARY KEY, hash TEXT NOT NULL, at REAL NOT NULL);
  -- /find 的聯想詞（#256）：模型寫的聯想詞（JSON）、寫的時候的「聯想詞版本:文字雜湊（vault_cards.text_hash）」、
  -- 比對用的標題與卡片文字（searchForm，不含聯想詞），以及「標題＋聯想詞」的短向量（沒有聯想詞時是 NULL）。
  CREATE TABLE IF NOT EXISTS vault_find (page_id TEXT PRIMARY KEY, hash TEXT NOT NULL, terms TEXT NOT NULL, title TEXT NOT NULL,
    text TEXT NOT NULL, vec BLOB, at REAL NOT NULL);
  -- 主題卡併入的小節（#267，/find 用）：標題、原文網址（對不到是 NULL）、內文、比對文字（searchForm），
  -- 以及小節文字的向量與算它的模型（還沒算時是 NULL）。和 vault_vectors 分開：/audit 的文字雜湊不受小節影響。
  CREATE TABLE IF NOT EXISTS vault_sections (page_id TEXT NOT NULL, n INTEGER NOT NULL, title TEXT NOT NULL, url TEXT, text TEXT NOT NULL,
    form_title TEXT NOT NULL, form_text TEXT NOT NULL, vec BLOB, model TEXT, PRIMARY KEY (page_id, n));
  -- /audit 分段排名（#30 之後）：標籤（t:）與分類（c:）的中心，以及排好的候選；新的 /audit 開始時清空。
  CREATE TABLE IF NOT EXISTS vault_audit_groups (key TEXT PRIMARY KEY, sum BLOB NOT NULL, count INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS vault_audit_rank (page_id TEXT PRIMARY KEY, score REAL NOT NULL, tags TEXT NOT NULL,
    categories TEXT NOT NULL);
  -- 每一步都會依狀態或卡片找圖片與卡片；沒有索引時讀取列數隨卡片與圖片總數成長（#37）。
  CREATE INDEX IF NOT EXISTS vault_images_page ON vault_images(page_id);
  CREATE INDEX IF NOT EXISTS vault_images_state ON vault_images(state);
  CREATE INDEX IF NOT EXISTS vault_cards_state ON vault_cards(state, next_at);`;

// 已部署的資料表後來加的欄位（SQLite 沒有 ADD COLUMN IF NOT EXISTS，先查欄位再加）。
// vault_cards.first_at：第一次寫進 R2 的時間（秒），分辨 /export 回報的「新增」與「修改」；這欄加上之前就匯出過的卡片是 0。
// vault_cards.text_hash：轉向量的文字的雜湊（匯出時算好，/audit 排名不必每張重算）；NULL 是還沒算。
// vault_cards.synced_at：最近一次要求立刻更新的時間；sync_gen：要求的次數，匯出途中又變的要再匯出一次（#266）。
// vault_audit 的 text_hash、labels、applied（#30 之後）：看的時候的文字雜湊與分類標籤、套用後的分類標籤；舊格式的紀錄只有 hash。
// vault_find.form：比對文字（title、text、search_terms）是用哪一版 searchForm、哪一份卡片文字算的
// （「SEARCH_FORM_VERSION:文字雜湊」）；NULL 是加這欄之前算的。和聯想詞分開：還沒有聯想詞的卡片也先存比對文字（hash 是空字串）。
// vault_find.search_terms：轉成 searchForm 的聯想詞（JSON），查詢時不必每次轉（#256 後續）。
// vault_cards.sections_form：vault_sections 是用哪一版規則、哪一次匯出的內文算的（「小節版本:比對版本:exported_at」）；
// 重新匯出時清成 NULL。帶 exported_at 是因為回退到舊版本時，舊程式改了內文不會清這一欄（#267）。
const COUNT = "INTEGER NOT NULL DEFAULT 0";
const ADDED_COLUMNS = [["vault_cards", "bytes", COUNT], ["vault_images", "bytes", COUNT], ["vault_notes", "bytes", COUNT],
  ["vault_cards", "first_at", COUNT], ["vault_cards", "text_hash", "TEXT"],
  ["vault_cards", "synced_at", "REAL NOT NULL DEFAULT 0"], ["vault_cards", "sync_gen", COUNT], ["vault_cards", "sections_form", "TEXT"], ["vault_audit", "text_hash", "TEXT"],
  ["vault_audit", "labels", "TEXT"], ["vault_audit", "applied", "TEXT"], ["vault_find", "form", "TEXT"], ["vault_find", "search_terms", "TEXT"]];
function migrate(sql: Pick<SqlStorage, "exec">): void {
  for (const [table, column, type] of ADDED_COLUMNS) {
    const has = sql.exec(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
    if (!has) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/** 匯出設定：缺任何一項就停用匯出，/status 會顯示原因。 */
export function vaultConfig(env: Partial<Env> | null | undefined): { cipher: VaultCipher | null; base: string; missing: string[] } {
  const cipher = vaultCipher(env?.GLEANER_VAULT_KEY);
  const base = String(env?.GLEANER_VAULT_BASE ?? "").replace(/^\/+|\/+$/gu, "");
  const missing: string[] = [];
  if (!env?.VAULT_BUCKET) missing.push("VAULT_BUCKET");
  if (!env?.NOTION_CARDS_DATA_SOURCE_ID) missing.push("NOTION_CARDS_DATA_SOURCE_ID");
  // 暫存資料夾（overflow.ts）不能拿來當 vault 資料夾。
  if (!base || base.includes("..") || base.startsWith("_gleaner-overflow")) missing.push("GLEANER_VAULT_BASE");
  if (!cipher) missing.push("GLEANER_VAULT_KEY");
  return { cipher, base, missing };
}

/** vault_find.hash：聯想詞版本加卡片的文字雜湊，換了提示詞（版本）或卡片文字都會重寫。 */
const findHash = (textHash: string): string => `${FIND_TERMS_VERSION}:${textHash}`;
/** vault_find.form：比對用寫法的版本加卡片的文字雜湊，換了 searchForm 的規則或卡片文字都會重算比對文字。 */
const formHash = (textHash: string): string => `${SEARCH_FORM_VERSION}:${textHash}`;

/** 三種檢查各自做完的標記（vault_meta，見 VaultDO.formsDue）。 */
const FORM_CHECKS = ["find_forms_checked", "section_forms_checked", "section_vectors_checked"] as const;
type FormCheck = typeof FORM_CHECKS[number];

/** vault_cards.sections_form 的前半（後半是 exported_at）。 */
const SECTIONS_FORM = `${SECTIONS_VERSION}:${SEARCH_FORM_VERSION}`;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 卡片轉向量的文字的雜湊（模型名稱也算進去：換模型就要重算）。 */
const textHash = (title: string, body: string): Promise<string> => sha256(`${EMBED_MODEL}\n${embedText(title, body)}`);

/** 管理畫面設定的 vault 金鑰存在 vault_meta 的這一列（#194）。 */
const VAULT_KEY_META = "vault_key";
/** 核對密碼時最多看 R2 上幾個檔名。 */
const VAULT_KEY_SAMPLE = 20;
/** 部署設定有金鑰時的說明（Worker 的請求與 VaultDO 共用）。 */
export const VAULT_KEY_DEPLOY = "這個部署已經用部署設定的金鑰（GLEANER_VAULT_KEY），不用在這裡設定。";
const VAULT_KEY_CHANGE = "R2 的 vault 資料夾裡已經有用目前密碼加密的檔案，不能直接換。換密碼的步驟：先清空 R2 上 vault 資料夾裡的檔案，"
  + "再把電腦與手機的 Remotely Save 改成新密碼，然後回到這裡輸入新密碼，最後按「匯出」。";

/** Worker 向 VaultDO 拿金鑰最多等多久（毫秒）。 */
const VAULT_KEY_TIMEOUT_MS = 5_000;

/**
 * Worker 暫存分享（webhook）用的金鑰：部署設定優先；沒有時向 VaultDO 拿管理畫面設定的金鑰（#194）。
 * 拿不到（沒開 Obsidian 同步、VaultDO 沒回應）時回 undefined，呼叫端照「沒有金鑰」處理。
 * Durable Objects 額度用完時 VaultDO 也叫不到，所以只用管理畫面設定金鑰的部署，那時不能暫存分享（照舊請 Telegram 重送）。
 */
export async function workerVaultKey(env: Env): Promise<string | undefined> {
  if (env.GLEANER_VAULT_KEY) return env.GLEANER_VAULT_KEY;
  if (!env.VAULT_BUCKET || !env.VAULT) return undefined;
  try {
    const key = await withTimeout(env.VAULT.get(env.VAULT.idFromName("vault")).storedVaultKey(), VAULT_KEY_TIMEOUT_MS, "vault_timeout");
    return key ?? undefined;
  } catch (error) {
    log("WARN", "vault_key_unavailable", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return undefined;
  }
}

export class VaultDO extends DurableObject<Env> {
  meter: UsageMeter;
  sql: Pick<SqlStorage, "exec">;
  clock: () => number;
  inbox: InboxStub | null;
  missing: string[];
  cipher: VaultCipher | null;
  base: string;
  bucket: R2Bucket | null;
  /** 補存暫存的分享時通知使用者（overflow.ts）。 */
  telegram: OverflowTelegram | null;
  notion: NotionCards;
  fetcher: typeof fetch;
  fingerprintSource: string;
  // 設定指紋裡金鑰以外的部分（管理畫面換金鑰時重算指紋用）。
  fingerprintBase: string;
  // 部署設定有沒有 GLEANER_VAULT_KEY：有就優先用它，管理畫面不能另外設定金鑰（#194 Q2）。
  deployKey: boolean;
  // 卡片的建立、更新時間依部署設定的時區寫進 frontmatter。
  timeZone: string;
  // 算卡片向量的 Workers AI（#14）；自動分類沒開（GLEANER_CLASSIFY 不是 1）或沒有 binding 時為 null，不算向量。
  // 自動分類可以在管理畫面改（#52）：InboxDO 改了就呼叫 applySettings 同步過來。
  ai!: AiBinding | null;
  // 寫聯想詞的 OpenAI 相容服務（GLEANER_TERMS_MODEL 選了才有，#21）；不能用或失敗時退回 Gemma 4。
  terms!: OpenAiChat | null;
  /** 卡片的完整副本（ADR 0011、#308）。 */
  readonly store: CardStore;
  private readonly baseEnv: Env;
  private draining: Promise<DrainResult> | null = null;
  // 以下兩個欄位用到才設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare stored: { at: number; bytes: number } | null | undefined;
  // 還沒做完的卡片與做到哪裡：整批重做時不必每一批都重讀全部卡片。只在記憶體，重新啟動後從頭找一次。
  private vectorTodo: string[] = [];
  private termsTodo: string[] = [];
  private readonly formCursor = { find: "", section: "", sectionVector: "" };
  /** 目前這次稽核排好的卡片順序。 */
  private auditOrder: { job: string; ids: string[] } | null = null;
  declare selfBreak: { at: number; until: number } | null | undefined;

  constructor(ctx: DurableObjectState, rawEnv: Env) {
    super(ctx, rawEnv);
    // 部署按鈕填的 "-" 與資料庫網址先整理好（#194）。
    const env = cleanEnv(rawEnv);
    // 用量計量：包住 SQL，累加讀寫列數；InboxDO 合計兩邊的用量判斷熔斷（架構第 3 節「用量與熔斷」）。
    this.meter = new UsageMeter(ctx.storage.sql, () => this.clock());
    this.sql = this.meter.sql;
    this.sql.exec(SCHEMA);
    this.sql.exec(CARD_STORE_SCHEMA);
    this.store = new CardStore(this);
    this.sql.exec(USAGE_TABLE);
    migrate(this.sql);
    this.clock = () => Date.now() / 1000;
    this.inbox = env.INBOX ? env.INBOX.get(env.INBOX.idFromName("inbox")) : null;
    // 部署設定沒有金鑰時，用管理畫面輸入密碼推導、存在這裡的金鑰（#194）。
    this.deployKey = Boolean(env.GLEANER_VAULT_KEY);
    const appKey = this.deployKey ? null : this.meta(VAULT_KEY_META);
    const config = vaultConfig(appKey ? { ...env, GLEANER_VAULT_KEY: appKey } : env);
    this.missing = config.missing;
    this.cipher = config.cipher;
    this.base = config.base;
    this.bucket = env.VAULT_BUCKET ?? null;
    this.telegram = env.TELEGRAM_BOT_TOKEN ? new Telegram(env.TELEGRAM_BOT_TOKEN) : null;
    this.notion = new NotionCards(env.NOTION_TOKEN, env.NOTION_CARDS_DATA_SOURCE_ID ?? "");
    this.fetcher = (...args: Parameters<typeof fetch>) => fetch(...args);
    this.timeZone = timeZoneFromEnv(env);
    this.baseEnv = env;
    this.useSettings();
    // 設定指紋：vault 資料夾、卡片資料庫與金鑰（只存雜湊）。改了就全部重新匯出。
    this.fingerprintBase = `${config.base}|${env.NOTION_CARDS_DATA_SOURCE_ID ?? ""}|`;
    this.fingerprintSource = `${this.fingerprintBase}${env.GLEANER_VAULT_KEY || appKey || ""}`;
  }

  /** 管理畫面「Obsidian 加密密碼」要顯示的狀態（#194）：金鑰從哪裡來、這個部署有沒有開 Obsidian 同步。 */
  async vaultKeyState(): Promise<VaultKeyState> {
    const source = this.deployKey ? "deploy" : this.meta(VAULT_KEY_META) ? "app" : "none";
    return { source, bucket: Boolean(this.bucket && this.base) };
  }

  /** Worker 暫存分享時用的金鑰：只在部署設定沒有金鑰時回傳管理畫面設定的金鑰（部署設定的由 Worker 自己讀）。 */
  async storedVaultKey(): Promise<string | null> {
    return this.deployKey ? null : this.meta(VAULT_KEY_META);
  }

  /**
   * 管理畫面輸入 Remotely Save 的密碼（#194 Q1～Q5）：Worker 的請求先由密碼推導金鑰（scrypt 約 58 ms CPU，和 2026-11-30
   * 在一般 Worker 實測的情況相同），這裡核對 R2 上現有的檔案後只存金鑰；密碼不會傳到這裡。
   * 已經有金鑰時，只有 R2 的 vault 資料夾是空的才能重新設定（第一次匯出前打錯密碼，或照步驟清空 R2 後換密碼；2026-12-15 使用者決定）。
   * 換了金鑰，設定指紋跟著變，下一次掃描全部重新匯出。
   */
  async setVaultKey(key: string): Promise<VaultKeyResult> {
    if (this.deployKey) return { done: false, message: VAULT_KEY_DEPLOY };
    if (!this.bucket || !this.base) return { done: false, message: "這個部署沒有開 Obsidian 同步（沒有綁定 R2 或沒有設定 vault 資料夾），不需要密碼。" };
    const before = this.meta(VAULT_KEY_META);
    if (before && !await this.vaultFolderEmpty()) return { done: false, message: VAULT_KEY_CHANGE };
    const cipher = vaultCipher(key);
    if (!cipher) return { done: false, message: "金鑰格式不對，沒有設定。" };
    if (!await this.matchesBucket(cipher)) {
      log("WARN", "vault_key_mismatch", {});
      return { done: false, message: "密碼和 R2 上現有的檔案不符，沒有設定。請輸入電腦與手機的 Remotely Save 設定的同一組加密密碼。" };
    }
    // 等待 R2 時可能有另一次設定先完成：金鑰和開始時不同就不覆蓋，請使用者重新整理畫面。
    if (this.meta(VAULT_KEY_META) !== before) return { done: false, message: "剛剛已經有另一次設定完成，請重新整理畫面再看一次。" };
    this.setMeta(VAULT_KEY_META, key);
    this.cipher = cipher;
    this.missing = this.missing.filter((m) => m !== "GLEANER_VAULT_KEY");
    this.fingerprintSource = `${this.fingerprintBase}${key}`;
    log("INFO", before ? "vault_key_replaced" : "vault_key_set", {});
    return { done: true, message: "已設定。最多 15 分鐘內開始匯出到 Obsidian；也可以在「狀態」分頁按「匯出」。" };
  }

  /**
   * R2 的 vault 資料夾裡已經有檔案時，新金鑰至少要解得開其中一半的檔名（錯的金鑰全部解不開，2026-12-15 實驗 300 個檔名）。
   * 只看一半：資料夾裡可能有不是用這組密碼加密的檔案。資料夾是空的就不必核對。
   */
  /** R2 的 vault 資料夾是不是空的（暫存分享在資料夾外，不算）。 */
  private async vaultFolderEmpty(): Promise<boolean> {
    return (await this.bucket!.list({ prefix: `${this.base}/`, limit: 1 })).objects.length === 0;
  }

  private async matchesBucket(cipher: VaultCipher): Promise<boolean> {
    const listed = await this.bucket!.list({ prefix: `${this.base}/`, limit: VAULT_KEY_SAMPLE });
    if (!listed.objects.length) return true;
    let decrypted = 0;
    let failed = 0;
    for (const object of listed.objects) {
      try {
        await cipher.decryptName(object.key.slice(this.base.length + 1));
        decrypted++;
      } catch {
        failed++;
      }
    }
    return decrypted > 0 && decrypted >= failed;
  }

  /** 管理畫面改的設定（InboxDO 同步過來的紀錄），和 InboxDO 用同一條規則（部署設定沒變才生效）。 */
  private useSettings(): void {
    let rows: SettingRows = {};
    try {
      rows = JSON.parse(this.meta("app_settings") ?? "{}") as SettingRows;
    } catch {
      log("WARN", "vault_settings_unreadable", {});
    }
    const env = { ...this.baseEnv, ...activeOverrides(rows, this.baseEnv) } as Env;
    this.ai = env.GLEANER_CLASSIFY === "1" && env.AI ? env.AI as unknown as AiBinding : null;
    this.terms = this.ai ? openAiChatFromEnv(gemmaOrOpenAi(env.GLEANER_TERMS_MODEL), env) : null;
    this.store.on = settingOn("GLEANER_CARD_STORE", (env as { GLEANER_CARD_STORE?: string }).GLEANER_CARD_STORE);
  }

  /** InboxDO 改了自動分類（#52）：存下紀錄並立刻套用；下一次匯出或算向量時跟著新的開關。 */
  async applySettings(rows: SettingRows): Promise<void> {
    this.setMeta("app_settings", JSON.stringify(rows));
    const stored = this.store.on;
    this.useSettings();
    // 馬上清掉，不等下一步：關掉後很快又打開時，中間沒記到的修改不能接在舊內容後面。
    this.store.prepare();
    // 剛打開完整副本：馬上開始補存，不等下一次定時掃描。
    if (this.store.on && !stored && this.ready()) await this.schedule(Math.max(this.clock(), this.usageBreakUntil()));
  }

  ready(): boolean {
    return this.missing.length === 0 && Boolean(this.notion.token);
  }

  meta(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM vault_meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  /** 設定都齊了（ready() 為 true）才會寫 R2；缺漏時不可能走到這裡。 */
  target(): { cipher: VaultCipher; bucket: R2Bucket } {
    if (!this.cipher || !this.bucket) throw new Error("vault_not_configured");
    return { cipher: this.cipher, bucket: this.bucket };
  }

  setMeta(key: string, value: unknown): void {
    this.sql.exec("INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key, String(value));
  }

  /**
   * 自動整理用的既有卡片清單（ADR 0005）：匯出時存在 vault_cards.card 的標題、分類、標籤與來源 Key，不另外讀 Notion。
   * 還沒匯出過與要刪除的卡片不列；剛建立還沒被匯出的卡片由 InboxDO 的 organized 表補上。
   */
  async cardList(): Promise<CardSummary[]> {
    return this.sql.exec<{ page_id: string; card: string }>(
      "SELECT page_id, card FROM vault_cards WHERE card IS NOT NULL AND state != 'delete'").toArray().map((row) => {
      const card = JSON.parse(row.card) as ExportCard;
      return { id: row.page_id, title: card.title, category: card.category, tags: card.tags, keys: card.keys };
    });
  }

  /** Cron（每 15 分鐘）呼叫：排一次掃描。熔斷中只記下要掃描，重置後才做。 */
  async scan(): Promise<void> {
    // 每次 Cron：一次 Worker 請求（Durable Object 請求由 meterEntries 算）。
    this.meter.add("worker_requests", 1);
    this.setMeta("scan_due", 1);
    await this.schedule(Math.max(this.clock(), this.usageBreakUntil()));
  }

  /**
   * 排程（每 15 分鐘與額度重設後）：把額度用完時暫存在 R2 的分享交給 InboxDO（overflow.ts）。在這裡而不是在 Worker 做，因為解密要的 CPU
   * 超過排程的 10 ms。只要有 R2 與金鑰就做：沒開卡片匯出、匯出暫停時，分享照樣要存入。
   */
  async drainOverflow(countRequest = false): Promise<DrainResult> {
    // 只做補存的排程沒有呼叫 scan，這次 Worker 請求記在這裡。
    if (countRequest) this.meter.add("worker_requests", 1);
    // 上一次還沒做完就又來：共用同一次，不重複通知，也不會兩邊同時計失敗次數。
    if (this.draining) return this.draining;
    if (!this.bucket || !this.cipher || !this.inbox) return { replayed: 0, stopped: null, more: false };
    this.draining = drainOverflow({ bucket: this.bucket, cipher: this.cipher, inbox: this.inbox, telegram: this.telegram })
      .finally(() => { this.draining = null; });
    return this.draining;
  }

  /** 暫存在 R2、還沒存入的分享計數（/status）；沒有 R2 時為 null。 */
  async overflowCounts(): Promise<{ waiting: number; failed: number } | null> {
    return this.bucket ? overflowCounts(this.bucket, this.clock() * 1000) : null;
  }

  /**
   * 卡片剛寫進 Notion 或剛改過（RPC，#266）：排到最前面立刻更新副本、向量、聯想詞與 R2，不等定時掃描；馬上回傳。
   * gone：卡片進了垃圾桶，這裡標成要刪除，搜尋、張數與 Claude 連線立刻不再出現，R2 的檔案接著刪。
   * 有 seq 的做完回報 InboxDO（reportCardSync）；沒有 seq 的只排進一般的匯出。
   * ready 是 false：沒有開卡片匯出；paused 是 true：用量熔斷中，重置後才更新。
   */
  async syncCards(items: Array<{ id: string; seq?: number; gone?: boolean }>): Promise<{ ready: boolean; paused: boolean }> {
    if (!this.ready()) return { ready: false, paused: false };
    const now = this.clock();
    this.ctx.storage.transactionSync(() => {
      for (const { id, seq, gone } of items) {
        if (gone) {
          this.sql.exec("UPDATE vault_cards SET state = 'delete', synced_at = ?, sync_gen = sync_gen + 1 WHERE page_id = ?", now, id);
          this.sql.exec("DELETE FROM vault_syncs WHERE page_id = ?", id);
          continue;
        }
        this.sql.exec(`INSERT INTO vault_cards (page_id, path, state, synced_at, sync_gen) VALUES (?, ?, 'pending', ?, 1)
          ON CONFLICT(page_id) DO UPDATE SET state = 'pending', attempts = 0, next_at = 0, synced_at = excluded.synced_at,
            sync_gen = vault_cards.sync_gen + 1`, id, `pending:${id}`, now);
        if (seq === undefined) continue;
        this.sql.exec(`INSERT INTO vault_syncs (page_id, seq) VALUES (?, ?)
          ON CONFLICT(page_id) DO UPDATE SET seq = excluded.seq, missing = '[]', tries = 0, next_at = 0`, id, seq);
      }
      // 這一輪匯出從現在開始算（finishRun 記「上次匯出」用）。
      if (!Number(this.meta("run_at") ?? 0)) this.setMeta("run_at", now);
      this.setMeta("last_sync_at", now);
    });
    const paused = this.usageBreakUntil() > 0;
    await this.schedule(Math.max(now, this.usageBreakUntil()));
    return { ready: true, paused };
  }

  /** Gleaner 直接寫入的卡片修改（RPC，#308）：依序套用在 card_direct。ready 是 false：沒有開，不用再送。 */
  async writeCards(writes: CardWrite[]): Promise<{ ready: boolean }> {
    if (!this.ready() || !this.store.on) return { ready: false };
    this.ctx.storage.transactionSync(() => this.store.write(writes));
    return { ready: true };
  }

  /**
   * 比對文字、小節與小節向量要不要檢查。檢查要讀全部卡片，所以沒有卡片重新匯出時不做；checked 記的是檢查完那時的規則、Worker 版本與日期：
   * 部署了新版本會重新檢查（回退到舊版本期間，舊程式不會清這些標記），每天也完整檢查一次。
   */
  private formsDue(key: FormCheck): boolean {
    return this.meta(key) !== this.formsMark();
  }

  private formsMark(): string {
    const version = (this.baseEnv as { CF_VERSION_METADATA?: { id?: string } }).CF_VERSION_METADATA?.id ?? "";
    return `${SECTIONS_FORM}:${EMBED_MODEL}:${version}:${periodId("day", this.clock())}`;
  }

  /** 卡片內容或匯出時間變了：下一步重新檢查。 */
  private formsChanged(): void {
    for (const key of FORM_CHECKS) if (this.meta(key)) this.setMeta(key, "");
  }

  /** 用量熔斷到什麼時候（秒）；0 = 沒有熔斷。 */
  usageBreakUntil(): number {
    const now = this.clock();
    const until = Number(this.meta("usage_break_until") ?? 0);
    if (until > now) return until;
    // InboxDO 閒置時沒人幫忙判斷：自己用「這邊的用量＋最近一次知道的 InboxDO 用量」判斷資料庫類 95%（#39）。
    // 結果記 60 秒（匯出每秒一步，每步都加總用量也要讀列數）。
    if (!this.selfBreak || now - this.selfBreak.at >= 60) {
      this.selfBreak = { at: now, until: breakState(addTotals(this.meter.totals(now), this.inboxUsage(now)), now, this.officialUsage(now)).coreUntil };
    }
    return this.selfBreak.until > now ? this.selfBreak.until : 0;
  }

  /** 最近一次 InboxDO 回報的用量（同一天才算）。 */
  inboxUsage(now: number): Record<string, number> {
    try {
      const saved = JSON.parse(this.meta("inbox_usage") ?? "null") as { day?: string; totals: Record<string, number> } | null;
      return saved?.day === periodId("day", now) ? saved.totals : {};
    } catch {
      return {};
    }
  }

  /** 今天的 Cloudflare 官方用量（#332），由 InboxDO 在交換用量時帶過來；還沒有時是空的。 */
  private officialUsage(now: number): Partial<OfficialUsage> {
    return officialTotals(JSON.parse(this.meta("official_usage") || "null") as OfficialSnapshot | null, now);
  }

  /** InboxDO 判斷資料庫類用量到 95% 時呼叫：暫停匯出到 until；until = 0 解除並補做該做的掃描。 */
  async setUsageBreak(until: number): Promise<void> {
    this.setMeta("usage_break_until", until);
    log("INFO", "vault_usage_break", { state: until ? "on" : "off" });
    if (!until) await this.schedule(this.clock());
  }

  /**
   * 和 InboxDO 交換用量：收下 InboxDO 自己的用量與官方數字（存起來給 usageBreakUntil、aiBreak 用），回傳這個 Durable Object 本週期的用量。
   */
  exchangeUsage(inbox: Record<string, number> | null = null, official: OfficialSnapshot | null = null): Record<string, number> {
    const now = this.clock();
    if (inbox) {
      this.setMeta("inbox_usage", JSON.stringify({ day: periodId("day", now), totals: inbox }));
      if (official) this.setMeta("official_usage", JSON.stringify(official));
      this.selfBreak = null;
    }
    return this.meter.totals(now);
  }

  /** 這個 Durable Object 的用量歷史（RPC，給 InboxDO 的 /usage 歷史與明細）：週期在 from～to 之間。 */
  usageHistory(from: string, to: string): UsageHistoryRow[] {
    return this.meter.history(from, to, this.clock());
  }

  /**
   * Telegram /export：立刻掃描，讓降級的圖片與失敗的卡片立即重試一次。
   * confirmDelete：使用者確認後，執行被「大量刪除保護」擋下的刪除。
   */
  async exportNow({ confirmDelete = false }: { confirmDelete?: boolean } = {}): Promise<{
    ready: boolean; missing: string[]; retriedImages: number; deleteBlocked: number; deleteConfirmed: number; usageBreak: boolean;
    startedAt: number;
  }> {
    // 掃描會在這次呼叫回傳前就開始（alarm 立刻觸發），InboxDO 收到回應時的時間可能比掃描晚；
    // 進度要從這裡的時間算，否則這次掃描不算數，要等下一次定時掃描（#86，2026-12-02 正式環境查到）。
    const startedAt = this.clock();
    const n = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM vault_images WHERE state = 'degraded'").one().n;
    const blocked = Number(this.meta("delete_blocked") ?? 0);
    // 這次回報從上次 /export 回報完成時算起（包含之間定時匯出做掉的變動）；之前的刪除紀錄已經回報過，清掉。
    const summarySince = Number(this.meta("summary_end") ?? startedAt);
    this.ctx.storage.transactionSync(() => {
      this.setMeta("summary_since", summarySince);
      this.sql.exec("DELETE FROM vault_deleted WHERE at <= ?", summarySince);
      this.sql.exec("UPDATE vault_images SET state = 'pending', attempts = ? WHERE state = 'degraded'", IMAGE_MAX_ATTEMPTS - 1);
      this.sql.exec("UPDATE vault_cards SET state = 'pending', attempts = 0, next_at = 0 WHERE state = 'failed'");
      if (confirmDelete && blocked) this.setMeta("delete_confirmed", 1);
      this.setMeta("scan_due", 1);
      // 掃描途中又收到 /export：那次掃描結束時不能清掉這次的要求（審查 ④）。
      this.setMeta("scan_gen", Number(this.meta("scan_gen") ?? 0) + 1);
      this.setMeta("fail_count", 0);
      // 使用者在等這次匯出：做完（或每 20 秒）回報 InboxDO，讓進度回覆立刻更新（#86）。
      this.setMeta("notify_until", this.clock() + NOTIFY_SECONDS);
      this.setMeta("notified_at", 0);
    });
    await this.setAlarmAt(Math.ceil(this.clock() * 1000));
    return { ready: this.ready(), missing: this.missing, retriedImages: n,
      deleteBlocked: confirmDelete ? 0 : blocked, deleteConfirmed: confirmDelete && blocked ? blocked : 0,
      usageBreak: this.usageBreakUntil() > 0, startedAt };
  }

  /**
   * /export 回覆的進度：since（秒）之後掃描過沒有、之後匯出完成的卡片數，以及還在等的卡片與圖片。
   * 卡片的 exported_at 是寫進 R2 的時間；刪除的卡片不算進完成數。
   */
  exportProgress(since: number): {
    ready: boolean; scanned: boolean; done: number; pendingCards: number; pendingImages: number; failed: number; paused: string | null;
    lastExport: { at: number; cards: number; images: number } | null; stalled: "usage" | "failing" | null;
    summary: { added: number; modified: number; deleted: number };
  } {
    const count = (sql: string, ...args: unknown[]): number => this.sql.exec<{ n: number }>(sql, ...args).one().n;
    const s = Number(this.meta("summary_since") ?? this.meta("summary_end") ?? 0);
    return {
      // 上次 /export 回報之後的變動：first_at 晚於起點的是新增，其餘這段時間寫過的是修改（2026-12-04）。
      summary: {
        added: count("SELECT count(*) AS n FROM vault_cards WHERE state IN ('done', 'incomplete') AND first_at > ?", s),
        modified: count(`SELECT count(*) AS n FROM vault_cards WHERE state IN ('done', 'incomplete')
          AND exported_at > ? AND first_at <= ?`, s, s),
        deleted: count("SELECT count(*) AS n FROM vault_deleted WHERE at > ?", s),
      },
      ready: this.ready(),
      scanned: this.meta("scan_due") !== "1" && Number(this.meta("last_scan_at") ?? 0) >= since,
      done: count("SELECT count(*) AS n FROM vault_cards WHERE state IN ('done', 'incomplete') AND exported_at >= ?", since),
      pendingCards: count("SELECT count(*) AS n FROM vault_cards WHERE state IN ('pending', 'render', 'delete')"),
      pendingImages: count("SELECT count(*) AS n FROM vault_images WHERE state IN ('pending', 'working')"),
      failed: count("SELECT count(*) AS n FROM vault_cards WHERE state = 'failed'"),
      paused: this.pausedReason(),
      lastExport: JSON.parse(this.meta("last_export") ?? "null") as { at: number; cards: number; images: number } | null,
      // 熔斷或一直失敗：匯出暫時不會前進，InboxDO 立刻收尾並說明，不等 30 分鐘（#93）。
      stalled: this.usageBreakUntil() > 0 ? "usage" : Number(this.meta("fail_count") ?? 0) >= STALL_FAILS ? "failing" : null,
    };
  }

  /** /status 用的計數。 */
  /** 每個分類與標籤用了幾張卡片（#133 第 3 步，管理畫面的「分類」分頁）：用已匯出的卡片算，不讀 Notion。 */
  labelCounts(): LabelCounts {
    const rows = this.sql.exec<{ card: string }>(
      "SELECT card FROM vault_cards WHERE state != 'delete' AND card IS NOT NULL").toArray();
    return countLabels(rows.map((r) => JSON.parse(r.card) as ExportCard), this.copyAt());
  }

  /** 卡片副本最近一次更新的時間：定時掃描或存好就更新（#266），取較晚的；都還沒有時是 null。 */
  private copyAt(): number | null {
    return Math.max(Number(this.meta("last_scan_at") ?? 0), Number(this.meta("last_sync_at") ?? 0)) || null;
  }

  /**
   * 某個分類或標籤的卡片（#133 第 4 步，遠端 MCP 的 list_cards）：用已匯出的卡片，標題排序，從 offset 起最多 limit 張。
   * at 同 labelCounts（還沒掃描過是 null）。
   */
  labelCards(field: "category" | "tag", name: string, limit: number, offset: number):
    { total: number; cards: Array<{ id: string; title: string; category: string; tags: string[] }>; at: number | null } {
    const rows = this.sql.exec<{ page_id: string; card: string }>(
      "SELECT page_id, card FROM vault_cards WHERE state != 'delete' AND card IS NOT NULL").toArray();
    const match = rows.map((r) => ({ id: r.page_id, card: JSON.parse(r.card) as ExportCard }))
      .filter(({ card }) => (field === "category" ? card.category === name : card.tags.includes(name)))
      .sort((a, b) => a.card.title.localeCompare(b.card.title, "zh-Hant"));
    return {
      total: match.length,
      cards: match.slice(offset, offset + limit).map(({ id, card }) => ({ id, title: card.title, category: card.category, tags: card.tags })),
      at: this.copyAt(),
    };
  }

  /**
   * 遠端 MCP 的 get_card（2026-12-19）：已匯出卡片的欄位與內文（匯出時存下的，不讀 Notion）。
   * id 可以有或沒有連字號；還沒匯出或要刪除的卡片回 null。
   */
  cardBody(id: string): { id: string; title: string; category: string; tags: string[]; urls: string[]; created: string;
    updated: string; body: string; at: number | null } | null {
    const key = id.replace(/-/gu, "").toLowerCase();
    const row = this.sql.exec<{ page_id: string; card: string; body: string | null }>(`SELECT page_id, card, body FROM vault_cards
      WHERE lower(replace(page_id, '-', '')) = ? AND state != 'delete' AND card IS NOT NULL LIMIT 1`, key).toArray()[0];
    if (!row) return null;
    const card = JSON.parse(row.card) as ExportCard;
    return { id: row.page_id, title: card.title, category: card.category, tags: card.tags, urls: card.urls, created: card.created,
      updated: card.updated, body: row.body ?? "", at: this.copyAt() };
  }

  stats() {
    const count = (sql: string, ...args: unknown[]): number => this.sql.exec<{ n: number }>(sql, ...args).one().n;
    return {
      ready: this.ready(),
      missing: this.missing,
      cards: count("SELECT count(*) AS n FROM vault_cards WHERE state = 'done'"),
      pending: count("SELECT count(*) AS n FROM vault_cards WHERE state IN ('pending', 'render', 'delete')")
        + count("SELECT count(*) AS n FROM vault_images WHERE state IN ('pending', 'working')"),
      degraded: count("SELECT count(*) AS n FROM vault_images WHERE state = 'degraded'"),
      failed: count("SELECT count(*) AS n FROM vault_cards WHERE state = 'failed'"),
      deleteBlocked: Number(this.meta("delete_blocked") ?? 0),
      lastScanAt: Number(this.meta("last_scan_at") ?? 0) || null,
      usage: { puts: this.usagePuts(), putLimit: PUT_LIMIT, storedBytes: this.storedBytes(),
        storageLimit: STORAGE_LIMIT_BYTES, paused: this.pausedReason() },
      vectors: this.vectorStats(),
      copies: this.store.stats(),
    };
  }

  async schedule(seconds: number): Promise<void> {
    const at = Math.ceil(Math.max(seconds, this.clock()) * 1000);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.setAlarmAt(at);
  }

  /** setAlarm 並記一次次數。 */
  async setAlarmAt(ms: number): Promise<void> {
    await this.ctx.storage.setAlarm(ms);
    this.meter.add(HISTORY_KEYS.alarms, 1);
  }

  override async alarm(): Promise<void> {
    await this.work();
  }

  async work(): Promise<void> {
    if (!this.ready()) {
      log("WARN", "vault_not_configured", { count: this.missing.length });
      return;
    }
    // 用量熔斷中：不匯出，重置時間再醒來。
    const until = this.usageBreakUntil();
    if (until) {
      await this.setAlarmAt(Math.ceil(until * 1000));
      // 使用者在等 /export：告訴 InboxDO 匯出暫停了（#93）。
      await this.notifyProgress(false);
      return;
    }
    let more: boolean;
    try {
      await this.checkConfig();
      more = await this.step();
      // 只在有變時寫（每一步都寫會白白消耗寫入額度）。
      if (this.meta("fail_count") !== "0" && this.meta("fail_count") !== null) this.setMeta("fail_count", 0);
    } catch (caught) {
      const error = caught as { retryAfter?: unknown; status?: unknown; code?: unknown } | null | undefined;
      // 退避：5 秒起每次加倍，最長 1 小時；Notion 給 Retry-After 時至少等那麼久。
      const fails = Number(this.meta("fail_count") ?? 0) + 1;
      this.setMeta("fail_count", fails);
      const wait = Math.max(backoff(fails - 1, { base: 5, max: MAX_BACKOFF_SECONDS }), Number(error?.retryAfter) || 0);
      log("WARN", "vault_step_failed", { status: error?.status ?? 0, attempt: fails,
        state: String(error?.code ?? "error").slice(0, 60) });
      await this.setAlarmAt(Math.ceil((this.clock() + wait) * 1000));
      // 一直失敗（退避越來越久）：使用者在等 /export 時告訴 InboxDO，進度回覆說明在背景重試（#93）。
      if (fails >= STALL_FAILS) await this.notifyProgress(false);
      return;
    }
    if (!more) this.finishRun();
    // /export 追蹤的這一輪做完：下一次 /export 的回報從這裡算起。
    if (!more && Number(this.meta("notify_until") ?? 0)) this.setMeta("summary_end", this.clock());
    await this.notifyProgress(more);
    // 匯出都做完才存完整副本（#308）；它自己處理失敗，不影響匯出的退避。
    const storing = !more && await this.store.step(this.clock());
    if (!more && !storing) await this.reportDifferences();
    // 有卡片等著立刻更新（#266）：步驟之間不停頓，使用者在等回覆。
    const gap = this.sql.exec("SELECT 1 FROM vault_syncs WHERE next_at <= ? LIMIT 1", this.clock()).toArray().length ? 0 : STEP_SECONDS;
    if (more || storing) await this.setAlarmAt(Math.ceil((this.clock() + gap) * 1000));
    else {
      const at = this.store.wakeAt();
      if (at !== null) await this.schedule(Math.max(at, this.clock() + STEP_SECONDS));
    }
  }

  /**
   * 一輪匯出（掃描到沒事做）結束：有匯出卡片時記下時間與數量（#86），
   * 之後 /export 沒東西要更新時說明「上次匯出是幾點、匯出了幾張」。
   */
  finishRun(): void {
    const runAt = Number(this.meta("run_at") ?? 0);
    if (!runAt) return;
    const count = (sql: string): { n: number; at: number | null } => this.sql.exec<{ n: number; at: number | null }>(sql, runAt).one();
    const cards = count("SELECT count(*) AS n, max(exported_at) AS at FROM vault_cards WHERE state IN ('done', 'incomplete') AND exported_at >= ?");
    if (cards.n) {
      const images = count("SELECT count(*) AS n, NULL AS at FROM vault_images WHERE state = 'done' AND last_at >= ?").n;
      this.setMeta("last_export", JSON.stringify({ at: cards.at, cards: cards.n, images }));
    }
    this.setMeta("run_at", 0);
  }

  /** /export 之後：做完時、或每 NOTIFY_EVERY_SECONDS 秒回報 InboxDO 一次（#86）。平常的定時匯出不回報。 */
  async notifyProgress(more: boolean): Promise<void> {
    const until = Number(this.meta("notify_until") ?? 0);
    if (!until) return;
    const now = this.clock();
    if (now > until) { this.setMeta("notify_until", 0); return; }
    if (more && now - Number(this.meta("notified_at") ?? 0) < NOTIFY_EVERY_SECONDS) return;
    if (!more) this.setMeta("notify_until", 0);
    this.setMeta("notified_at", now);
    if (!this.inbox) return;
    try {
      await this.inbox.reportExportProgress();
    } catch (error) {
      // 回報失敗不影響匯出：InboxDO 的 alarm 仍會每 20 秒更新進度回覆。
      log("WARN", "vault_progress_report_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0 });
    }
  }

  /** 設定改了（換 vault 資料夾、卡片資料庫或金鑰）：舊的 R2 物件不能再用，全部重新匯出。 */
  async checkConfig(): Promise<void> {
    // 第一次跑（部署這個功能後）：/export 回報的「上次回報之後」從這時開始算。
    if (this.meta("summary_end") === null) this.setMeta("summary_end", this.clock());
    const fingerprint = await sha256(this.fingerprintSource);
    const previous = this.meta("config");
    if (previous === fingerprint) return this.checkRenderVersion();
    this.ctx.storage.transactionSync(() => {
      if (previous !== null) {
        // 舊設定的匯出紀錄（路徑、R2 key、狀態）對新設定都沒有意義：清空後從頭匯出目前的卡片資料庫。
        // 舊位置的檔案不會自動刪除（換資料夾時留在原處；換金鑰前要先清空 R2，見執行手冊「金鑰外洩時」）。
        // 不留舊列，也就不會把舊資料庫的卡片誤當成「消失」而觸發大量刪除保護。
        this.sql.exec("DELETE FROM vault_notes");
        this.sql.exec("DELETE FROM vault_images");
        this.sql.exec("DELETE FROM vault_cards");
        this.sql.exec("DELETE FROM vault_syncs");
        this.sql.exec("DELETE FROM vault_vectors");
        this.sql.exec("DELETE FROM vault_find");
        this.sql.exec("DELETE FROM vault_sections");
        this.sql.exec("DELETE FROM vault_audit");
        this.sql.exec("DELETE FROM vault_audit_groups");
        this.sql.exec("DELETE FROM vault_audit_rank");
        this.store.markAllDeleted();
        this.setMeta("audit_job", "");
        this.stored = null;
        this.setMeta("notes_done", 0);
        this.setMeta("delete_blocked", 0);
        log("INFO", "vault_config_changed");
      }
      this.setMeta("config", fingerprint);
      this.setMeta("scan_due", 1);
    });
    this.checkRenderVersion();
  }

  /**
   * 卡片的寫法改了（RENDER_VERSION）：已匯出的卡片排回匯出，重新讀 Notion 再重寫（路徑不變，Notion 沒改過也會重寫）。
   * 舊版留下的分類筆記也在這時排入刪除。第一次匯出時沒有卡片與筆記，只記下版本。
   */
  checkRenderVersion(): void {
    if (this.meta("render_version") === RENDER_VERSION) return;
    this.ctx.storage.transactionSync(() => {
      const n = this.sql.exec(`UPDATE vault_cards SET state = 'pending', next_at = 0, attempts = 0
        WHERE state IN ('done', 'render', 'failed')`).rowsWritten;
      if (this.sql.exec("SELECT 1 FROM vault_notes LIMIT 1").toArray().length) this.setMeta("notes_done", 0);
      this.setMeta("render_version", RENDER_VERSION);
      log("INFO", "vault_render_upgrade", { count: n });
    });
  }

  /** 做一件事；還有事要做時回傳 true。順序：上次中止的圖片 → 存好就更新的卡片（#266） → 掃描 → 刪除 → 刪舊分類筆記 → 卡片 → 圖片 → 重寫卡片。 */
  async step(): Promise<boolean> {
    const now = this.clock();
    if (this.recoverInterrupted()) return true;
    if (await this.syncStep(now)) return true;
    if (this.meta("scan_due") === "1") { await this.scanCards(now); return true; }
    const del = this.sql.exec<{ page_id: string }>("SELECT page_id FROM vault_cards WHERE state = 'delete' LIMIT 1").toArray()[0];
    if (del) { await this.deleteCard(del.page_id); return true; }
    // 用量到上限：之後的工作都要寫 R2，先停（刪除與掃描照常）。
    const paused = this.pausedReason();
    if (paused) { await this.notifyPaused(paused); return false; }
    try {
      if (await this.writeStep(now)) return true;
      if (await this.vectorStep(now)) return true;
      if (this.findFormStep() || this.sectionFormStep()) return true;
      if (await this.sectionVectorStep(now)) return true;
      return await this.findTermsStep(now);
    } catch (error) {
      if (!(error instanceof UsagePaused)) throw error;
      await this.notifyPaused(error.reason);
      return false;
    }
  }

  /**
   * 存好就更新（#266）：一張卡片的一小步。順序是讀 Notion 更新副本並寫 R2 → 向量 → 比對文字 → 聯想詞 → 圖片 → 重寫卡片 → 回報。
   * 做不到的部分（模型失敗、額度到上限、R2 到上限）記在 missing、不擋其他部分，平常的步驟之後會補。沒有要做的回傳 false。
   */
  private async syncStep(now: number): Promise<boolean> {
    const sync = this.sql.exec<{ page_id: string; seq: number; missing: string; tries: number; state: string | null; card_next: number | null;
      synced_at: number | null }>(
      `SELECT s.page_id, s.seq, s.missing, s.tries, c.state, c.next_at AS card_next, c.synced_at FROM vault_syncs s
      LEFT JOIN vault_cards c ON c.page_id = s.page_id WHERE s.next_at <= ? ORDER BY s.seq LIMIT 1`, now).toArray()[0];
    if (!sync) {
      const at = this.sql.exec<{ at: number | null }>("SELECT min(next_at) AS at FROM vault_syncs").one().at;
      if (at !== null) await this.schedule(Math.max(at, now + STEP_SECONDS));
      return false;
    }
    const id = sync.page_id;
    const missing = new Set(JSON.parse(sync.missing) as CardSyncGap[]);
    const miss = (gap: CardSyncGap): boolean => {
      this.sql.exec("UPDATE vault_syncs SET missing = ? WHERE page_id = ? AND seq = ?", JSON.stringify([...missing.add(gap)]), id, sync.seq);
      return true;
    };
    /** 寫 R2 的步驟；到上限時記下 obsidian，其他部分照做。 */
    const write = async (work: () => Promise<void>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (error) {
        if (error instanceof UsagePaused) return miss("obsidian");
        throw error;
      }
    };
    // 還沒更新完就被刪除（復原）或卡片已不在：不用回報。
    if (sync.state === null || sync.state === "delete") {
      this.sql.exec("DELETE FROM vault_syncs WHERE page_id = ?", id);
      return true;
    }
    if (sync.state === "pending") {
      if ((sync.card_next ?? 0) > now) {
        this.sql.exec("UPDATE vault_syncs SET next_at = ? WHERE page_id = ?", sync.card_next, id);
        return true;
      }
      try {
        return await write(() => this.exportCard(id));
      } catch (error) {
        // 使用者在等：不照一般匯出等 30 秒以上，幾秒後就再試（Notion 給的 Retry-After 由 work 處理）。
        // 這裡的嘗試不計入 CARD_MAX_ATTEMPTS，否則幾十秒的中斷就會讓卡片停在 failed、不再自動補上。
        const giveUp = now - (sync.synced_at ?? 0) >= SYNC_EXPORT_SECONDS;
        this.sql.exec("UPDATE vault_cards SET attempts = 0, next_at = ? WHERE page_id = ? AND state = 'pending'",
          now + (giveUp ? backoff(1, { base: 30, max: MAX_BACKOFF_SECONDS }) : SYNC_RETRY_SECONDS), id);
        if (!giveUp) throw error;
        log("WARN", "vault_sync_export_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0 });
        return this.reportSync(sync, missing.add("export"), now);
      }
    }
    if (sync.state === "failed" || sync.state === "incomplete") {
      miss("export");
      return this.reportSync(sync, missing, now);
    }
    // 併入的小節（#267）：標題、比對文字，再來是向量。
    if (this.sectionFormStep(id)) return true;
    const sections = this.ai && !missing.has("vector") ? this.sectionRows(id) : [];
    if (sections.length) return !this.aiBreak(now) && await this.embedSections(sections, now) ? true : miss("vector");
    const [row] = await this.vectorRows(id);
    if (row?.text && this.ai) {
      if (row.stored !== row.hash && !missing.has("vector")) {
        return !this.aiBreak(now) && await this.embedCards([row], now) ? true : miss("vector");
      }
      if (this.findFormStep(id)) return true;
      const terms = this.sql.exec<{ hash: string }>("SELECT hash FROM vault_find WHERE page_id = ?", id).toArray()[0]?.hash;
      // 一張卡片約 7 Neurons：不受 FIND_TERMS_SHARE（60%，大量補寫用）限制，到 95% 才停。
      if (row.stored === row.hash && terms !== findHash(row.hash) && !missing.has("terms")) {
        return !this.aiBreak(now) && await this.writeTerms([row], now) ? true : miss("terms");
      }
    } else if (this.findFormStep(id)) return true;
    if (!missing.has("obsidian")) {
      const image = this.sql.exec<{ block_id: string }>("SELECT block_id FROM vault_images WHERE page_id = ? AND state = 'pending' LIMIT 1", id)
        .toArray()[0];
      if (image) return write(() => this.exportImage(image.block_id));
      if (sync.state === "render") return write(() => this.renderCard(id));
    }
    return this.reportSync(sync, missing, now);
  }

  /** 回報 InboxDO 這張卡片更新好了；回報失敗時隔幾秒再試，試完就放掉（回覆到期限時會自己說明）。 */
  private async reportSync(sync: { page_id: string; seq: number; tries: number }, missing: ReadonlySet<CardSyncGap>, now: number): Promise<boolean> {
    log("INFO", "vault_card_synced", { state: [...missing].join(",") || "complete" });
    let sent = true;
    try {
      await this.inbox?.reportCardSync({ id: sync.page_id, seq: sync.seq, missing: [...missing] });
    } catch (error) {
      sent = sync.tries + 1 >= SYNC_REPORT_TRIES;
      log("WARN", "vault_sync_report_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0, attempt: sync.tries + 1 });
    }
    // 回報途中又要求更新（seq 變了）：留著，重新做一次。
    if (sent) this.sql.exec("DELETE FROM vault_syncs WHERE page_id = ? AND seq = ?", sync.page_id, sync.seq);
    else {
      this.sql.exec("UPDATE vault_syncs SET tries = tries + 1, next_at = ? WHERE page_id = ? AND seq = ?",
        now + SYNC_RETRY_SECONDS, sync.page_id, sync.seq);
    }
    return true;
  }

  /** 要寫 R2 的工作：刪舊分類筆記 → 卡片 → 圖片 → 重寫卡片。 */
  async writeStep(now: number): Promise<boolean> {
    if (this.meta("notes_done") !== "1") { await this.removeNotes(); return true; }
    const card = this.sql.exec<{ page_id: string }>(`SELECT page_id FROM vault_cards WHERE state = 'pending' AND next_at <= ?
      ORDER BY next_at LIMIT 1`, now).toArray()[0];
    if (card) { await this.exportCard(card.page_id); return true; }
    const image = this.sql.exec<{ block_id: string }>("SELECT block_id FROM vault_images WHERE state = 'pending' LIMIT 1").toArray()[0];
    if (image) { await this.exportImage(image.block_id); return true; }
    const render = this.sql.exec<{ page_id: string }>("SELECT page_id FROM vault_cards WHERE state = 'render' LIMIT 1").toArray()[0];
    if (render) { await this.renderCard(render.page_id); return true; }
    const waiting = this.sql.exec<{ at: number | null }>("SELECT min(next_at) AS at FROM vault_cards WHERE state = 'pending'").one().at;
    if (waiting !== null) await this.schedule(Math.max(waiting, now + STEP_SECONDS));
    return false;
  }

  /** 用量是否到了 Workers AI 的 95%（和 InboxDO 合計）：到了就先不算向量，等每天的額度重置。 */
  aiBreak(now: number): boolean {
    return breakState(addTotals(this.meter.totals(now), this.inboxUsage(now)), now, this.officialUsage(now)).groups.includes("ai");
  }

  /** 目前每張卡片（only：只看這一張）要轉成向量的文字、雜湊與已存的向量雜湊（刪除中與還沒讀過 Notion 的卡片不算）。 */
  async vectorRows(only: string | null = null): Promise<VectorRow[]> {
    const rows = this.sql.exec<{ page_id: string; card: string; body: string; text_hash: string | null; stored: string | null }>(
      `SELECT c.page_id, c.card, c.body, c.text_hash, v.hash AS stored FROM vault_cards c LEFT JOIN vault_vectors v ON v.page_id = c.page_id
      WHERE c.card IS NOT NULL AND c.body IS NOT NULL AND c.state != 'delete'${only === null ? "" : " AND c.page_id = ?"}`,
      ...(only === null ? [] : [only])).toArray();
    // 文字雜湊匯出時就算好（text_hash）；這欄加上之前匯出的卡片才在這裡算。
    return Promise.all(rows.map(async (r) => {
      const card = JSON.parse(r.card) as ExportCard;
      const text = embedText(card.title, r.body);
      return { page_id: r.page_id, card, text, hash: r.text_hash ?? await sha256(`${EMBED_MODEL}\n${text}`), stored: r.stored };
    }));
  }

  /**
   * 還要處理的前 limit 張卡片。todo 是上次讀全部卡片時找到的：先從裡面拿、依主鍵重讀確認還要做，拿完才再讀一次全部；
   * 每一批都讀全部的話，重做 N 張要讀 N 的平方列。做完的由呼叫的人從 todo 前面拿掉。
   */
  private async nextRows(todo: string[], needed: (r: VectorRow) => boolean, limit: number): Promise<VectorRow[]> {
    while (todo.length) {
      const ids = todo.slice(0, limit);
      const rows = (await Promise.all(ids.map((id) => this.vectorRows(id)))).flat().filter(needed);
      // 已經不用做的（途中更新過或刪掉了）拿掉，剩下的排在最前面。
      todo.splice(0, ids.length, ...rows.map((r) => r.page_id));
      if (rows.length) return rows;
    }
    const all = (await this.vectorRows()).filter(needed);
    todo.push(...all.map((r) => r.page_id));
    return all.slice(0, limit);
  }

  /**
   * 算卡片向量（#14）：匯出的工作都做完之後，一次最多 EMBED_BATCH 張；文字沒變的不重算。
   * 失敗不影響匯出：隔 VECTOR_RETRY_SECONDS 再試。還有要算的回傳 true。
   */
  async vectorStep(now: number): Promise<boolean> {
    if (!this.ai || this.meta("vectors_due") === "0") return false;
    if (Number(this.meta("vector_retry_at") ?? 0) > now || this.aiBreak(now)) return false;
    const stale = (r: VectorRow): boolean => Boolean(r.text) && r.stored !== r.hash;
    const batch = await this.nextRows(this.vectorTodo, stale, EMBED_BATCH);
    if (!batch.length) { this.setMeta("vectors_due", 0); return false; }
    if (!await this.embedCards(batch, now)) return false;
    this.vectorTodo.splice(0, batch.length);
    return this.vectorTodo.length > 0;
  }

  /** 呼叫 bge-m3 把幾段文字轉成向量；失敗或回傳格式不對時丟出錯誤。 */
  private async embed(texts: string[]): Promise<number[][]> {
    // 失敗或逾時也可能已經消耗 Neurons：先記用量再呼叫。
    const count = (neurons: number): void => {
      this.meter.add("ai_neurons", neurons);
      this.meter.add(HISTORY_KEYS.embedNeurons, neurons);
    };
    const estimate = embedNeurons(texts);
    count(estimate);
    const result = await withTimeout(this.ai!.run(EMBED_MODEL, { text: texts }), EMBED_TIMEOUT_MS) as { data?: unknown; usage?: { prompt_tokens?: unknown } } | null;
    // 官方文件沒寫回應有 token 數；有的話就改用實際的量。
    const tokens = result?.usage?.prompt_tokens;
    if (typeof tokens === "number" && tokens > 0) count(tokenNeurons(tokens) - estimate);
    const data = result?.data;
    if (!Array.isArray(data) || data.length !== texts.length || !data.every((v) => Array.isArray(v) && v.length > 0)) {
      throw new Error("invalid_embedding");
    }
    return data as number[][];
  }

  /**
   * 併入的小節（#267）：卡片重新匯出過、還沒算過或規則換版本時，從內文找出小節並算好比對文字。一步最多看 FIND_FORM_BATCH 張，
   * 其中有小節的只算一張（CPU 10 ms）。標題與內文沒變的小節留著原本的向量。only：只看這一張。有算時回傳 true。
   */
  sectionFormStep(only: string | null = null): boolean {
    if (only === null && !this.formsDue("section_forms_checked")) return false;
    const stale = `card IS NOT NULL AND body IS NOT NULL AND state != 'delete' AND sections_form IS NOT ? || ':' || exported_at
      AND page_id ${only === null ? ">" : "="} ?`;
    const read = (after: string) => this.sql.exec<{ page_id: string; has: number }>(
      `SELECT page_id, instr(body, char(10) || '### ') > 0 AS has FROM vault_cards WHERE ${stale} ORDER BY page_id LIMIT ?`,
      SECTIONS_FORM, only ?? after, FIND_FORM_BATCH).toArray();
    let rows = only === null ? this.fromCursor("section", read) : read(only);
    // 一步只處理一張有小節的卡片：第二張以後留給下一步，才記得住做到哪裡。
    const first = rows.findIndex((r) => r.has);
    const second = first < 0 ? -1 : rows.findIndex((r, i) => i > first && r.has);
    if (second > 0) rows = rows.slice(0, second);
    if (!rows.length) {
      if (only === null) this.setMeta("section_forms_checked", this.formsMark());
      return false;
    }
    if (only === null) this.formCursor.section = rows.at(-1)!.page_id;
    if (this.meta("section_vectors_checked")) this.setMeta("section_vectors_checked", "");
    const mark = (id: string): void => {
      this.sql.exec("UPDATE vault_cards SET sections_form = ? || ':' || exported_at WHERE page_id = ?", SECTIONS_FORM, id);
    };
    this.ctx.storage.transactionSync(() => {
      for (const r of rows.filter((x) => !x.has)) {
        this.sql.exec("DELETE FROM vault_sections WHERE page_id = ?", r.page_id);
        mark(r.page_id);
      }
      const id = rows.find((r) => r.has)?.page_id;
      if (id === undefined) return;
      const { body } = this.sql.exec<{ body: string }>("SELECT body FROM vault_cards WHERE page_id = ?", id).one();
      const old = this.sql.exec<{ title: string; text: string; vec: ArrayBuffer | null; model: string | null }>(
        "SELECT title, text, vec, model FROM vault_sections WHERE page_id = ?", id).toArray();
      this.sql.exec("DELETE FROM vault_sections WHERE page_id = ?", id);
      cardSections(body).forEach((s, n) => {
        const same = old.find((o) => o.title === s.title && o.text === s.text);
        this.sql.exec(`INSERT INTO vault_sections (page_id, n, title, url, text, form_title, form_text, vec, model)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, n, s.title, s.url, s.text, searchForm(s.title), searchForm(s.text),
          same?.vec ?? null, same?.model ?? null);
      });
      mark(id);
    });
    log("INFO", "vault_section_forms", { count: rows.length });
    return true;
  }

  /** 還沒有向量（或換了模型）的小節，最多 EMBED_BATCH 個。 */
  private sectionRows(only: string | null = null): SectionRow[] {
    // 同一張卡片的小節可能分兩批，所以從上次最後那一張（含）接著找。
    const read = (from: string): SectionRow[] => this.sql.exec<SectionRow>(`SELECT page_id, n, title, text FROM vault_sections
      WHERE model IS NOT ? AND page_id ${only === null ? ">=" : "="} ? ORDER BY page_id, n LIMIT ?`, EMBED_MODEL, only ?? from, EMBED_BATCH).toArray();
    return only === null ? this.fromCursor("sectionVector", read) : read(only);
  }

  /** 從上次做到的地方接著找；後面沒有了就從頭再找一次（前面的卡片可能又改了），都沒有才是做完。 */
  private fromCursor<T>(key: "find" | "section" | "sectionVector", read: (after: string) => T[]): T[] {
    const rows = read(this.formCursor[key]);
    if (rows.length || !this.formCursor[key]) return rows;
    this.formCursor[key] = "";
    return read("");
  }

  /** 小節的向量（#267），只給 /find 用；額度與重試的規則同 vectorStep。還有要算的回傳 true。 */
  async sectionVectorStep(now: number): Promise<boolean> {
    if (!this.ai || !this.formsDue("section_vectors_checked")) return false;
    if (Number(this.meta("vector_retry_at") ?? 0) > now || this.aiBreak(now)) return false;
    const rows = this.sectionRows();
    if (!rows.length) { this.setMeta("section_vectors_checked", this.formsMark()); return false; }
    if (!await this.embedSections(rows, now)) return false;
    this.formCursor.sectionVector = rows.at(-1)!.page_id;
    return rows.length === EMBED_BATCH;
  }

  /** 算這幾個小節的向量並存起來；模型失敗時記下重試時間、回 false。 */
  private async embedSections(rows: SectionRow[], now: number): Promise<boolean> {
    let vectors: number[][];
    try {
      vectors = await this.embed(rows.map(sectionText));
    } catch (error) {
      this.setMeta("vector_retry_at", now + VECTOR_RETRY_SECONDS);
      log("WARN", "vault_section_embed_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0, count: rows.length });
      return false;
    }
    this.ctx.storage.transactionSync(() => {
      // 等模型時卡片可能又匯出過：標題與內文都沒變才寫。
      rows.forEach((r, i) => this.sql.exec("UPDATE vault_sections SET vec = ?, model = ? WHERE page_id = ? AND n = ? AND title = ? AND text = ?",
        encodeVector(normalize(vectors[i])), EMBED_MODEL, r.page_id, r.n, r.title, r.text));
    });
    log("INFO", "vault_sections_embedded", { count: rows.length });
    return true;
  }

  /** 算這幾張卡片的向量並存起來；模型失敗時記下重試時間、回 false。 */
  private async embedCards(batch: VectorRow[], now: number): Promise<boolean> {
    const texts = batch.map((r) => r.text);
    let vectors: number[][];
    try {
      vectors = await this.embed(texts);
    } catch (error) {
      this.setMeta("vector_retry_at", now + VECTOR_RETRY_SECONDS);
      log("WARN", "vault_embed_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0, count: texts.length });
      return false;
    }
    this.ctx.storage.transactionSync(() => {
      batch.forEach((r, i) => this.sql.exec(`INSERT INTO vault_vectors (page_id, hash, vec, at) VALUES (?, ?, ?, ?)
        ON CONFLICT(page_id) DO UPDATE SET hash = excluded.hash, vec = excluded.vec, at = excluded.at`,
        r.page_id, r.hash, encodeVector(normalize(vectors[i])), now));
    });
    log("INFO", "vault_embedded", { count: batch.length });
    return true;
  }

  /**
   * /find 的比對文字（#256 後續）：卡片文字改了、還沒算過，或比對用寫法換版本（SEARCH_FORM_VERSION）時，
   * 用目前的卡片文字算好比對用的標題、文字與聯想詞，一步最多 FIND_FORM_BATCH 張。不呼叫模型、不重寫聯想詞，
   * 也不等聯想詞：查詢時不必每張卡片即時轉換（Workers Free 每次執行 CPU 10 ms）。only：只看這一張。有算時回傳 true。
   */
  findFormStep(only: string | null = null): boolean {
    if (only === null && !this.formsDue("find_forms_checked")) return false;
    const read = (after: string) => this.sql.exec<{ page_id: string; card: string; body: string | null; text_hash: string; terms: string | null }>(
      `SELECT c.page_id, c.card, c.body, c.text_hash, f.terms FROM vault_cards c LEFT JOIN vault_find f ON f.page_id = c.page_id
      WHERE c.card IS NOT NULL AND c.state != 'delete' AND c.text_hash IS NOT NULL
        AND (f.form IS NULL OR f.form != ? || ':' || c.text_hash)
        AND c.page_id ${only === null ? ">" : "="} ? ORDER BY c.page_id LIMIT ?`, SEARCH_FORM_VERSION, only ?? after, FIND_FORM_BATCH).toArray();
    const rows = only === null ? this.fromCursor("find", read) : read(only);
    if (!rows.length) {
      if (only === null) this.setMeta("find_forms_checked", this.formsMark());
      return false;
    }
    if (only === null) this.formCursor.find = rows.at(-1)!.page_id;
    const now = this.clock();
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        const card = JSON.parse(r.card) as ExportCard;
        const title = searchForm(card.title);
        const text = searchForm(embedText(card.title, r.body ?? ""));
        if (r.terms === null) {
          this.sql.exec(`INSERT INTO vault_find (page_id, hash, terms, title, text, vec, at, form, search_terms)
            VALUES (?, '', '[]', ?, ?, NULL, ?, ?, '[]')`, r.page_id, title, text, now, formHash(r.text_hash));
        } else {
          this.sql.exec("UPDATE vault_find SET title = ?, text = ?, search_terms = ?, form = ? WHERE page_id = ?", title, text,
            JSON.stringify((JSON.parse(r.terms) as string[]).map(searchForm)), formHash(r.text_hash), r.page_id);
        }
      }
    });
    log("INFO", "vault_find_forms", { count: rows.length });
    return true;
  }

  /**
   * 聯想詞（#256）：向量都算好之後，替文字改過（或還沒寫過）的卡片請 Gemma（或 GLEANER_TERMS_MODEL 選的模型）寫聯想詞，一步最多 FIND_TERMS_BATCH 張；
   * 有聯想詞的卡片再算一組「標題＋聯想詞」的短向量，只給 /find 用。當天 Workers AI 用到 FIND_TERMS_SHARE 就先不寫。
   * 模型失敗時隔 VECTOR_RETRY_SECONDS 再試，已寫好的照存。還有要寫的回傳 true。
   */
  async findTermsStep(now: number): Promise<boolean> {
    if (!this.ai || this.meta("find_terms_due") === "0") return false;
    if (Number(this.meta("find_terms_retry_at") ?? 0) > now || this.findTermsBreak(now)) return false;
    // 手上還有要做的卡片時逐張查，沒有時才讀全部。
    const one = (id: string): string | undefined =>
      this.sql.exec<{ hash: string }>("SELECT hash FROM vault_find WHERE page_id = ?", id).toArray()[0]?.hash;
    const every = this.termsTodo.length ? null : this.findHashes();
    // 只處理向量已經是目前文字的卡片（向量還沒算好時 vectorStep 會先做）；聯想詞版本換了也重寫。
    const stale = (r: VectorRow): boolean =>
      Boolean(r.text) && r.stored === r.hash && (every ? every.get(r.page_id) : one(r.page_id)) !== findHash(r.hash);
    const batch = await this.nextRows(this.termsTodo, stale, FIND_TERMS_BATCH);
    if (!batch.length) { this.setMeta("find_terms_due", 0); return false; }
    if (!await this.writeTerms(batch, now)) return false;
    this.termsTodo.splice(0, batch.length);
    return this.termsTodo.length > 0;
  }

  private findHashes(): Map<string, string> {
    return new Map(this.sql.exec<{ page_id: string; hash: string }>("SELECT page_id, hash FROM vault_find").toArray()
      .map((r) => [r.page_id, r.hash]));
  }

  /**
   * 能不能用 OpenAI 相容服務寫聯想詞（#21）。每月上限與暫停都由 InboxDO 管，花費也只記在那裡：這裡先存下還沒回報的部分，
   * 回報成功才扣掉。問不到（InboxDO 沒回應）時當成不能用，改用免費的 Gemma 4。
   */
  private async termsAllowed(): Promise<boolean> {
    const costUsd = Number(this.meta(TERMS_USD_KEY) || 0);
    const pending = this.meta(TERMS_STATUS_KEY) || "";
    if (!this.inbox || (!this.terms && !costUsd && !pending)) return false;
    try {
      const allowed = await this.inbox.termsBudget({ costUsd, status: pending ? Number(pending) : null, paid: this.terms?.paid ?? true });
      if (costUsd) this.setMeta(TERMS_USD_KEY, Math.max(0, Number(this.meta(TERMS_USD_KEY)) - costUsd));
      if (pending) this.setMeta(TERMS_STATUS_KEY, "");
      return allowed && Boolean(this.terms);
    } catch (error) {
      log("WARN", "vault_terms_budget_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0 });
      return false;
    }
  }

  /** 請 OpenAI 相容服務寫一張卡片的聯想詞；失敗時回 null（改用 Gemma 4）。 */
  private async openAiTerms(chat: OpenAiChat, text: string): Promise<string[] | null> {
    const { system, user, schema } = findTermsPrompt(text);
    const note = (costUsd: number, status: number | null): void => {
      if (costUsd) this.setMeta(TERMS_USD_KEY, Number(this.meta(TERMS_USD_KEY) || 0) + costUsd);
      if (status !== null) this.setMeta(TERMS_STATUS_KEY, status);
    };
    try {
      const { raw, costUsd } = await chat.chat({ messages: [{ role: "system", content: system }, { role: "user", content: user }],
        schema, maxTokens: TERMS_MAX_TOKENS, timeoutMs: FIND_TERMS_TIMEOUT_MS });
      note(costUsd, 0);
      return parseFindTerms(raw);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      note(chargedCost(error).costUsd, authStatusOf(error));
      log("WARN", "vault_terms_fallback", { status: error.status, state: error.code });
      return null;
    }
  }

  /** 替這幾張卡片寫聯想詞與短向量；模型失敗時記下重試時間、回 false（已寫好的照存）。 */
  private async writeTerms(batch: VectorRow[], now: number): Promise<boolean> {
    const model = new WorkersAiModel(this.ai!, DEFAULT_WORKERS_AI_MODEL, { timeoutMs: FIND_TERMS_TIMEOUT_MS });
    const written: Array<(typeof batch)[number] & { terms: string[] }> = [];
    let failed = false;
    // 失敗一次後，這一批剩下的都用 Gemma 4。
    let chat = await this.termsAllowed() ? this.terms : null;
    const asked = Boolean(chat);
    for (const r of batch) {
      if (chat) {
        const terms = await this.openAiTerms(chat, r.text);
        if (terms) {
          written.push({ ...r, terms });
          continue;
        }
        chat = null;
      }
      try {
        written.push({ ...r, terms: parseFindTerms((await model.classify(findTermsPrompt(r.text))).raw) });
      } catch {
        failed = true;
        break;
      } finally {
        // 失敗或逾時也可能已經消耗 Neurons（WorkersAiModel 照估計值算）。
        const neurons = model.takeNeurons();
        this.meter.add("ai_neurons", neurons);
        this.meter.add(HISTORY_KEYS.embedNeurons, neurons);
      }
    }
    if (asked) await this.termsAllowed();
    const withTerms = written.filter((r) => r.terms.length);
    const texts = withTerms.map((r) => findShortText(r.card.title, r.terms));
    let vectors: number[][] = [];
    if (texts.length) {
      try {
        vectors = await this.embed(texts);
      } catch (error) {
        this.setMeta("find_terms_retry_at", now + VECTOR_RETRY_SECONDS);
        log("WARN", "vault_find_embed_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0, count: texts.length });
        return false;
      }
    }
    this.ctx.storage.transactionSync(() => {
      for (const r of written) {
        const i = withTerms.indexOf(r);
        this.sql.exec(`INSERT INTO vault_find (page_id, hash, terms, title, text, vec, at, form, search_terms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(page_id) DO UPDATE SET hash = excluded.hash, terms = excluded.terms, title = excluded.title,
            text = excluded.text, vec = excluded.vec, at = excluded.at, form = excluded.form, search_terms = excluded.search_terms`,
          r.page_id, findHash(r.hash), JSON.stringify(r.terms), searchForm(r.card.title), searchForm(r.text),
          i >= 0 ? encodeVector(normalize(vectors[i])) : null, now, formHash(r.hash), JSON.stringify(r.terms.map(searchForm)));
      }
    });
    if (failed) {
      this.setMeta("find_terms_retry_at", now + VECTOR_RETRY_SECONDS);
      log("WARN", "vault_find_terms_failed", { done: written.length });
      return false;
    }
    log("INFO", "vault_find_terms", { count: written.length, terms: withTerms.length });
    return true;
  }

  /** 當天 Workers AI（和 InboxDO 合計）用到 FIND_TERMS_SHARE 了嗎：聯想詞可以等，先把額度留給分類與向量。 */
  findTermsBreak(now: number): boolean {
    const used = Math.max(addTotals(this.meter.totals(now), this.inboxUsage(now)).ai_neurons ?? 0, this.officialUsage(now).ai_neurons ?? 0);
    return this.aiBreak(now) || used >= AI_DAILY_NEURONS * FIND_TERMS_SHARE;
  }

  /**
   * /usage 的卡片向量（#14）：卡片數、有向量的張數（不重算雜湊，卡片剛改過時可能多算幾張）、今天（UTC）用掉的 Neurons。
   * 沒有開啟 Workers AI 時為 null。
   */
  vectorStats(): { cards: number; done: number; neuronsToday: number } | null {
    if (!this.ai) return null;
    const count = (sql: string): number => this.sql.exec<{ n: number }>(sql).one().n;
    const now = this.clock();
    const today = periodId("day", now);
    const neuronsToday = this.meter.history(today, today, now).filter((r) => r.metric === HISTORY_KEYS.embedNeurons)
      .reduce((n, r) => n + r.amount, 0);
    return {
      cards: count("SELECT count(*) AS n FROM vault_cards WHERE card IS NOT NULL AND body IS NOT NULL AND state != 'delete'"),
      done: count(`SELECT count(*) AS n FROM vault_vectors v JOIN vault_cards c ON c.page_id = v.page_id
        WHERE c.card IS NOT NULL AND c.body IS NOT NULL AND c.state != 'delete'`),
      neuronsToday,
    };
  }

  /** 精確的向量張數（比對文字雜湊，文字改過、還沒重算的不算）；測試與除錯用。 */
  async vectorCounts(): Promise<{ cards: number; done: number }> {
    const rows = await this.vectorRows();
    return { cards: rows.length, done: rows.filter((r) => r.stored === r.hash).length };
  }

  /**
   * Telegram /audit 的排名（RPC，#14、#30 之後）：用卡片向量找出標籤或分類可能標錯的卡片，依可疑程度排好存在 vault_audit_rank。
   * 每次呼叫只做一小步（補算文字雜湊、加一批卡片到標籤與分類的中心、或評分一批卡片），每步的 CPU 都遠低於免費方案的
   * 10 毫秒（2026-12-04 使用者要求）；InboxDO 一直呼叫到 finished。job 為 null 時開始新的排名（舊的作廢）；
   * 傳入的 job 不是目前這一個時回 stale（舊的 /audit 停下來，不重新開始）。
   * 給使用者看過、文字與標籤都沒變的卡片不列入（算進 judged）；套用後記的新標籤在匯出更新前後都算看過。
   */
  async auditRank(job: string | null): Promise<AuditRankResult> {
    const current = this.meta("audit_job") ?? "";
    if (job !== null && job !== current) return { job: current, finished: true, stale: true };
    if (job === null) {
      const id = crypto.randomUUID();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM vault_audit_groups");
        this.sql.exec("DELETE FROM vault_audit_rank");
        this.setMeta("audit_job", id);
        this.setMeta("audit_phase", "hash");
        this.setMeta("audit_cursor", "");
        this.setMeta("audit_stats", JSON.stringify({ cards: 0, vectors: 0, judged: 0 }));
      });
      return { job: id, finished: false };
    }
    const phase = this.meta("audit_phase");
    if (phase === "hash") await this.rankHashes();
    else if (phase === "groups") this.rankGroups();
    else if (phase === "score") await this.rankScores();
    if (this.meta("audit_phase") !== "done") return { job, finished: false };
    const stats = JSON.parse(this.meta("audit_stats") ?? "{}") as Omit<AuditRankStats, "total">;
    const total = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM vault_audit_rank").one().n;
    return { job, finished: true, stats: { ...stats, total } };
  }

  /** 排名第 1 段：補算還沒有文字雜湊的卡片（這欄加上之前匯出的卡片；之後匯出時就會算好）。 */
  private async rankHashes(): Promise<void> {
    const rows = this.sql.exec<{ page_id: string; card: string; body: string }>(`SELECT page_id, card, body FROM vault_cards
      WHERE card IS NOT NULL AND body IS NOT NULL AND state != 'delete' AND text_hash IS NULL LIMIT ${AUDIT_HASH_CHUNK}`).toArray();
    const hashes = await Promise.all(rows.map((r) => textHash((JSON.parse(r.card) as ExportCard).title, r.body)));
    this.ctx.storage.transactionSync(() => {
      rows.forEach((r, i) => this.sql.exec("UPDATE vault_cards SET text_hash = ? WHERE page_id = ?", hashes[i], r.page_id));
      if (rows.length) this.formsChanged();
      if (rows.length < AUDIT_HASH_CHUNK) this.setMeta("audit_phase", "groups");
    });
  }

  /** 排名要讀的卡片：依 page_id 分段讀，每段 limit 張。 */
  private rankRows(limit: number): RankRow[] {
    return this.sql.exec<RankRow>(`SELECT c.page_id, c.card, c.text_hash, v.hash AS vhash, v.vec FROM vault_cards c
      LEFT JOIN vault_vectors v ON v.page_id = c.page_id
      WHERE c.card IS NOT NULL AND c.body IS NOT NULL AND c.state != 'delete' AND c.page_id > ?
      ORDER BY c.page_id LIMIT ${limit}`, this.meta("audit_cursor") ?? "").toArray();
  }

  /** 存在 SQLite 的標籤與分類中心（key 前綴 t: 標籤、c: 分類）。 */
  private loadGroups(): Groups {
    const groups: Groups = { tags: new Map(), categories: new Map() };
    for (const r of this.sql.exec<{ key: string; sum: ArrayBuffer; count: number }>("SELECT key, sum, count FROM vault_audit_groups")) {
      (r.key.startsWith("t:") ? groups.tags : groups.categories).set(r.key.slice(2), { sum: decodeVector(r.sum), count: r.count, norm2: 0 });
    }
    return groups;
  }

  /** 排名第 2 段：把一段卡片的向量加進標籤與分類的中心；全部加完後拿掉太小的組。 */
  private rankGroups(): void {
    const rows = this.rankRows(AUDIT_GROUP_CHUNK);
    const groups = this.loadGroups();
    const stats = JSON.parse(this.meta("audit_stats") ?? "{}") as Omit<AuditRankStats, "total">;
    for (const r of rows) {
      stats.cards += 1;
      if (!r.vec || !r.text_hash || r.vhash !== r.text_hash) continue;
      stats.vectors += 1;
      const card = JSON.parse(r.card) as ExportCard;
      addToGroups(groups, { category: card.category, tags: card.tags, vector: decodeVector(r.vec) });
    }
    const last = rows.at(-1)?.page_id;
    this.ctx.storage.transactionSync(() => {
      if (rows.length < AUDIT_GROUP_CHUNK) {
        finishGroups(groups);
        this.sql.exec("DELETE FROM vault_audit_groups");
        this.setMeta("audit_phase", "score");
        this.setMeta("audit_cursor", "");
      } else {
        this.setMeta("audit_cursor", last);
      }
      for (const [prefix, map] of [["t:", groups.tags], ["c:", groups.categories]] as const) {
        for (const [key, g] of map) {
          this.sql.exec(`INSERT INTO vault_audit_groups (key, sum, count) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET sum = excluded.sum, count = excluded.count`, prefix + key, encodeVector(g.sum), g.count);
        }
      }
      this.setMeta("audit_stats", JSON.stringify(stats));
    });
  }

  /** 排名第 3 段：評分一段卡片；給使用者看過、文字與標籤都沒變的略過（算進 judged）。 */
  private async rankScores(): Promise<void> {
    const rows = this.rankRows(AUDIT_RANK_CHUNK);
    const groups = this.loadGroups();
    finishGroups(groups);
    const stats = JSON.parse(this.meta("audit_stats") ?? "{}") as Omit<AuditRankStats, "total">;
    const scored: Array<{ id: string; score: number; tags: string[]; categories: string[] }> = [];
    for (const r of rows) {
      if (!r.vec || !r.text_hash || r.vhash !== r.text_hash) continue;
      const card = JSON.parse(r.card) as ExportCard;
      if (await this.seen(r.page_id, r.text_hash, card.category, card.tags)) {
        stats.judged += 1;
        continue;
      }
      const s = scoreCard({ category: card.category, tags: card.tags, vector: decodeVector(r.vec) }, groups);
      if (s) scored.push({ id: r.page_id, score: s.score, tags: s.suggestTags, categories: s.suggestCategories });
    }
    const last = rows.at(-1)?.page_id;
    this.ctx.storage.transactionSync(() => {
      for (const c of scored) {
        this.sql.exec("INSERT OR REPLACE INTO vault_audit_rank (page_id, score, tags, categories) VALUES (?, ?, ?, ?)",
          c.id, c.score, JSON.stringify(c.tags), JSON.stringify(c.categories));
      }
      if (rows.length < AUDIT_RANK_CHUNK) this.setMeta("audit_phase", "done");
      else this.setMeta("audit_cursor", last);
      this.setMeta("audit_stats", JSON.stringify(stats));
    });
  }

  /**
   * 這張卡片給使用者看過、之後沒變嗎：文字雜湊相同，而且分類與標籤是看的時候的值，或套用稽核建議後的新值
   * （匯出更新前後都算，使用者 2026-12-04 回報套用過的卡片又出現）。舊格式的紀錄（#30）比對雜湊。
   */
  private async seen(pageId: string, hash: string, category: string, tags: string[]): Promise<boolean> {
    const mark = this.sql.exec<{ hash: string; text_hash: string | null; labels: string | null; applied: string | null }>(
      "SELECT hash, text_hash, labels, applied FROM vault_audit WHERE page_id = ?", pageId).toArray()[0];
    if (!mark) return false;
    const key = labelsKey(category, tags);
    if (mark.text_hash === hash && (mark.labels === key || mark.applied === key)) return true;
    return Boolean(mark.hash) && mark.hash === await sha256(auditMarkText(hash, category, tags));
  }

  /**
   * 排好的候選（RPC）：從 offset 開始最多 limit 張，附內容與文字雜湊。job 不是目前的排名、或還沒排完時回 null。
   * 排名之後被刪掉的卡片略過（不重排，後面的頁不會錯開）。
   */
  async auditPage(job: string, offset: number, limit: number): Promise<Array<AuditCandidate & { hash: string }> | null> {
    if (job !== this.meta("audit_job") || this.meta("audit_phase") !== "done") return null;
    // 排好之後順序不會變：整張排名只讀一次、記住順序，每一頁再依主鍵讀那幾張。每頁都排序的話，看完全部要讀平方列。
    if (this.auditOrder?.job !== job) {
      this.auditOrder = { job, ids: this.sql.exec<{ page_id: string }>("SELECT page_id FROM vault_audit_rank ORDER BY score DESC, page_id")
        .toArray().map((r) => r.page_id) };
    }
    const from = Math.max(0, Math.floor(offset));
    const rows = this.auditOrder.ids.slice(from, from + Math.max(0, Math.floor(limit))).flatMap((id) => this.sql.exec<{ page_id: string;
      score: number; tags: string; categories: string; card: string | null; body: string | null; text_hash: string | null }>(
      `SELECT r.page_id, r.score, r.tags, r.categories, c.card, c.body, c.text_hash
      FROM vault_audit_rank r LEFT JOIN vault_cards c ON c.page_id = r.page_id WHERE r.page_id = ?`, id).toArray());
    const out: Array<AuditCandidate & { hash: string }> = [];
    for (const r of rows) {
      if (!r.card || r.body === null || !r.text_hash) continue;
      const card = JSON.parse(r.card) as ExportCard;
      out.push({ id: r.page_id, title: card.title, category: card.category, tags: card.tags, text: embedText(card.title, r.body),
        suggestTags: JSON.parse(r.tags) as string[], suggestCategories: JSON.parse(r.categories) as string[], score: r.score,
        hash: r.text_hash });
    }
    return out;
  }

  /**
   * /audit 給使用者看過的卡片（RPC，#30）：記下卡片目前的文字雜湊與看的時候的分類、標籤；applied 是套用稽核建議後的新值
   * （和看的時候的值一起保留）。之後文字、分類或標籤改成別的才會再列為候選。沒有內容的卡片不記。
   */
  async markAudited(marks: Array<{ id: string; category: string; tags: string[]; applied?: boolean }>): Promise<void> {
    if (!marks.length) return;
    const now = this.clock();
    const rows: Array<{ id: string; hash: string; key: string; applied: boolean }> = [];
    for (const m of marks) {
      const card = this.sql.exec<{ card: string | null; body: string | null; text_hash: string | null }>(
        "SELECT card, body, text_hash FROM vault_cards WHERE page_id = ?", m.id).toArray()[0];
      if (!card?.card || card.body === null) continue;
      const hash = card.text_hash ?? await textHash((JSON.parse(card.card) as ExportCard).title, card.body);
      rows.push({ id: m.id, hash, key: labelsKey(m.category, m.tags), applied: Boolean(m.applied) });
    }
    // 「看過」與「套用」的紀錄可能以任一順序寫入（套用可能比看過的紀錄先完成）：文字沒變時兩欄互不覆蓋，
    // 文字變了才清掉另一欄（舊文字的判斷不再算數）。
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        if (r.applied) {
          this.sql.exec(`INSERT INTO vault_audit (page_id, hash, text_hash, labels, applied, at) VALUES (?, '', ?, NULL, ?, ?)
            ON CONFLICT(page_id) DO UPDATE SET hash = '',
              labels = CASE WHEN vault_audit.text_hash = excluded.text_hash THEN vault_audit.labels END,
              text_hash = excluded.text_hash, applied = excluded.applied, at = excluded.at`, r.id, r.hash, r.key, now);
        } else {
          this.sql.exec(`INSERT INTO vault_audit (page_id, hash, text_hash, labels, applied, at) VALUES (?, '', ?, ?, NULL, ?)
            ON CONFLICT(page_id) DO UPDATE SET hash = '',
              applied = CASE WHEN vault_audit.text_hash = excluded.text_hash THEN vault_audit.applied END,
              text_hash = excluded.text_hash, labels = excluded.labels, at = excluded.at`, r.id, r.hash, r.key, now);
        }
      }
    });
  }

  /**
   * 自動整理寫卡片前找相似卡片（RPC，#26、#29）：把查詢文字轉成向量，和已算好的卡片向量比，回最像的 limit 張。
   * 沒有開啟 Workers AI、或 Workers AI 用量到 95% 時回 null（這張卡片不找「可能同主題」）；模型失敗時丟出錯誤。
   * 不比對文字雜湊：卡片剛改過、還沒重算時用舊向量，只是參考。
   * keywords（/find）：還沒有向量的卡片也用關鍵字比對；查詢轉不成向量時（沒開、到上限、模型失敗）只用關鍵字找，
   * 回 keywordOnly（#266）。
   */
  async similarCards(text: string, limit: number, options: { keywords?: boolean } = {}):
    Promise<{ cards: SimilarCard[]; keywordOnly?: boolean } | null> {
    if (options.keywords) return this.findCards(text, limit);
    if (!this.ai || this.aiBreak(this.clock())) return null;
    const query = await this.embedQuery(text);
    const rows = this.sql.exec<{ page_id: string; card: string; vec: ArrayBuffer }>(`SELECT c.page_id, c.card, v.vec
      FROM vault_vectors v JOIN vault_cards c ON c.page_id = v.page_id
      WHERE c.card IS NOT NULL AND c.state != 'delete'`).toArray()
      .map((r) => ({ id: r.page_id, card: JSON.parse(r.card) as ExportCard, vector: decodeVector(r.vec) }));
    const cards = nearestCards(query, rows, limit)
      .map(({ id, card, score }) => ({ id, title: card.title, category: card.category, tags: card.tags, score }));
    return { cards };
  }

  /** 查詢文字轉成向量；模型失敗時丟出錯誤。 */
  private async embedQuery(text: string): Promise<Float32Array> {
    return normalize((await this.embed([text]))[0]);
  }

  /**
   * /find：關鍵字比對標題與轉向量的文字（標題＋摘要＋重點，和向量看的範圍相同），加上向量相似度。
   * 比對文字（form 和目前的寫法版本、文字雜湊相同時）用先算好的，沒有時即時轉；聯想詞（#256）與「標題＋聯想詞」的短向量
   * 只在聯想詞版本與文字雜湊都和目前相同時用。併入的小節（#267）也比對關鍵字與向量，每張最多回 FIND_SECTIONS 個符合的。
   */
  private async findCards(text: string, limit: number): Promise<{ cards: SimilarCard[]; keywordOnly?: boolean }> {
    let query: Float32Array | null = null;
    if (this.ai && !this.aiBreak(this.clock())) {
      query = await this.embedQuery(text).catch((error: unknown) => {
        log("WARN", "vault_find_query_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0 });
        return null;
      });
    }
    type Section = { title: string; text: string; vector: Float32Array | null; shown: FoundSection };
    const sections = new Map<string, Section[]>();
    for (const s of this.sql.exec<{ page_id: string; title: string; url: string | null; form_title: string; form_text: string;
      vec: ArrayBuffer | null }>("SELECT page_id, title, url, form_title, form_text, vec FROM vault_sections ORDER BY page_id, n").toArray()) {
      const list = sections.get(s.page_id) ?? [];
      list.push({ title: s.form_title, text: s.form_text, vector: query && s.vec ? decodeVector(s.vec) : null, shown: { title: s.title, url: s.url } });
      sections.set(s.page_id, list);
    }
    const rows = this.sql.exec<{ page_id: string; card: string; body: string | null; vec: ArrayBuffer | null; fvec: ArrayBuffer | null;
      ftitle: string | null; ftext: string | null; fterms: string | null; fsearch: string | null; forms: number; fresh: number }>(
      `SELECT c.page_id, c.card, c.body, v.vec, f.vec AS fvec, f.title AS ftitle, f.text AS ftext, f.terms AS fterms,
        f.search_terms AS fsearch, coalesce(f.form = ? || ':' || c.text_hash, 0) AS forms,
        coalesce(f.hash = ? || ':' || c.text_hash, 0) AS fresh
      FROM vault_cards c LEFT JOIN vault_vectors v ON v.page_id = c.page_id
      LEFT JOIN vault_find f ON f.page_id = c.page_id
      WHERE c.card IS NOT NULL AND c.state != 'delete'`, SEARCH_FORM_VERSION, FIND_TERMS_VERSION).toArray()
      .map((r) => {
        const card = JSON.parse(r.card) as ExportCard;
        const forms = r.forms === 1 && r.ftitle !== null && r.ftext !== null;
        const terms = r.fresh !== 1 ? [] : forms && r.fsearch ? JSON.parse(r.fsearch) as string[]
          : (JSON.parse(r.fterms ?? "[]") as string[]).map(searchForm);
        return { id: r.page_id, card, title: card.title, vector: query && r.vec ? decodeVector(r.vec) : null, terms,
          sections: sections.get(r.page_id) ?? [],
          ...(forms ? { text: "", search: { title: r.ftitle!, text: r.ftext! } } : { text: embedText(card.title, r.body ?? "") }),
          ...(query && r.fresh === 1 && r.fvec ? { short: decodeVector(r.fvec) } : {}) };
      });
    const cards = hybridRank(query, text, rows, limit)
      .map(({ id, card, score, keyword, hits, sections: all }) => {
        // 顯示的網址去掉追蹤參數（舊卡片存的是分享的原始網址）；小節和卡片是同一篇時不重複列網址。
        const url = cardSourceUrl(card.urls.find((u) => /^https?:\/\//u.test(u)));
        const shown = ({ title, url: own }: FoundSection): FoundSection => {
          const clean = cardSourceUrl(own) ?? null;
          return { title, url: clean === url ? null : clean };
        };
        return { id, title: card.title, category: card.category, tags: card.tags, score, keyword, ...(url ? { url } : {}),
          ...(hits.length ? { sections: hits.slice(0, FIND_SECTIONS).map((i) => shown(all[i].shown)) } : {}) };
      });
    return { cards, ...(query ? {} : { keywordOnly: true }) };
  }

  /** 還停在「處理中」的圖片：上一次執行被中止（多半是 CPU 超限），算失敗一次。 */
  recoverInterrupted(): boolean {
    const rows = this.sql.exec<{ block_id: string; page_id: string; attempts: number }>("SELECT block_id, page_id, attempts FROM vault_images WHERE state = 'working'").toArray();
    for (const row of rows) this.imageFailed(row, "interrupted");
    return rows.length > 0;
  }

  imageFailed(row: { block_id: string; page_id: string; attempts: number }, reason: string): void {
    const degraded = row.attempts >= IMAGE_MAX_ATTEMPTS;
    this.sql.exec("UPDATE vault_images SET state = ?, last_at = ? WHERE block_id = ?",
      degraded ? "degraded" : "pending", this.clock(), row.block_id);
    if (degraded) {
      this.markRender(row.page_id);
      log("WARN", "vault_image_degraded", { attempt: row.attempts, state: reason });
    }
  }

  /** 圖片狀態變了：重寫卡片。還在等重試的卡片（pending）之後本來就會重寫。 */
  markRender(pageId: string): void {
    this.sql.exec("UPDATE vault_cards SET state = 'render' WHERE page_id = ? AND state IN ('done', 'failed')", pageId);
  }

  /**
   * 列出全部卡片：新的或改過的排入匯出，不見的（進了垃圾桶）排入刪除；降級超過一天的圖片重試一次。
   * Notion 的 last_edited_time 只到分鐘：匯出那一分鐘之內（或之後）又被編輯的卡片，下一次掃描再匯出一次，避免漏掉。
   * 一次要刪掉很多張時先不刪，等使用者用「/export 確認刪除」確認。
   */
  async scanCards(now: number): Promise<void> {
    const gen = this.meta("scan_gen");
    const live = await this.notion.listCards();
    const rows = this.sql.exec<ScanRow>("SELECT page_id, edited, exported_at, state, synced_at FROM vault_cards").toArray();
    const known = new Map(rows.map((r): [string, ScanRow] => [r.page_id, r]));
    const liveIds = new Set(live.map((c) => c.id));
    const missing = rows.filter((r) => !liveIds.has(r.page_id) && r.state !== "delete" && now - r.synced_at > SYNC_GRACE_SECONDS);
    const confirmed = this.meta("delete_confirmed") === "1";
    const massive = missing.length >= MASS_DELETE_MIN && missing.length > rows.length * MASS_DELETE_RATIO;
    this.ctx.storage.transactionSync(() => {
      for (const { id, edited } of live) {
        const row = known.get(id);
        if (!row) {
          // 路徑先佔一個暫時值，第一次匯出時依標題決定。
          this.sql.exec("INSERT INTO vault_cards (page_id, path, state) VALUES (?, ?, 'pending')", id, `pending:${id}`);
          continue;
        }
        const editedAt = Date.parse(edited) / 1000;
        const changed = row.edited !== edited || (Number.isFinite(editedAt) && editedAt >= row.exported_at - 60);
        if (changed && ["done", "incomplete"].includes(row.state)) {
          this.sql.exec("UPDATE vault_cards SET state = 'pending', attempts = 0, next_at = 0 WHERE page_id = ?", id);
        }
      }
      if (massive && !confirmed) {
        this.setMeta("delete_blocked", missing.length);
        log("WARN", "vault_mass_delete_blocked", { count: missing.length });
      } else {
        for (const row of missing) this.sql.exec("UPDATE vault_cards SET state = 'delete' WHERE page_id = ?", row.page_id);
        this.setMeta("delete_blocked", 0);
      }
      this.setMeta("delete_confirmed", 0);
      this.sql.exec("UPDATE vault_images SET state = 'pending', attempts = ? WHERE state = 'degraded' AND last_at <= ?",
        IMAGE_MAX_ATTEMPTS - 1, now - DEGRADED_RETRY_SECONDS);
      // 列卡片途中（await）又收到 /export 時 scan_gen 會變：保留 scan_due，下一步再掃一次（審查 ④）。
      if (this.meta("scan_gen") === gen) this.setMeta("scan_due", 0);
      this.setMeta("last_scan_at", now);
      // 一輪匯出從第一次掃描開始算（中途再掃描不重設），finishRun 用來算這一輪匯出了幾張。
      if (!Number(this.meta("run_at") ?? 0)) this.setMeta("run_at", now);
    });
  }

  /** 加密寫進 R2。寫之前檢查用量（到上限就丟 UsagePaused、不寫），寫完記一次寫入。回傳 R2 key 與加密後的大小。 */
  async put(path: string, bytes: Uint8Array): Promise<{ key: string; size: number }> {
    const { cipher, bucket } = this.target();
    const data = await cipher.data(bytes);
    const reason = this.pausedReason(data.byteLength);
    if (reason) throw new UsagePaused(reason);
    const key = `${this.base}/${await cipher.name(path)}`;
    await bucket.put(key, data);
    this.setMeta("usage_puts", this.usagePuts() + 1);
    this.meter.add(HISTORY_KEYS.r2Puts, 1); // 用量歷史：每天的寫入次數（本月的計數換月就歸零）
    // 已存大小的快取直接加上這次的大小（覆寫舊檔時會多算一點，偏安全；下次重算時校正）。
    if (this.stored) this.stored.bytes += data.byteLength;
    return { key, size: data.byteLength };
  }

  /** 本月的寫入次數；換月時歸零。 */
  usagePuts(): number {
    const month = new Date(this.clock() * 1000).toISOString().slice(0, 7).replace("-", "");
    if (this.meta("usage_month") !== month) {
      this.setMeta("usage_month", month);
      this.setMeta("usage_puts", 0);
    }
    return Number(this.meta("usage_puts") ?? 0);
  }

  /**
   * Worker 寫進 R2、目前還在的檔案總大小（加密後）。加總三張表要讀全部的列，所以最多每 10 分鐘重算一次，
   * 中間的寫入直接加上去（#37）。
   */
  storedBytes(): number {
    const now = this.clock();
    if (!this.stored || now - this.stored.at >= STORED_BYTES_SECONDS) {
      const sum = (table: string): number => this.sql.exec<{ n: number }>(`SELECT coalesce(sum(bytes), 0) AS n FROM ${table} WHERE r2_key IS NOT NULL`).one().n;
      this.stored = { at: now, bytes: sum("vault_cards") + sum("vault_images") + sum("vault_notes") };
    }
    this.meter.set(HISTORY_KEYS.r2StoredMb, this.stored.bytes / 1e6); // 用量歷史：當天最後一次的已存大小
    return this.stored.bytes;
  }

  /** 到上限時回傳原因（puts／storage），否則 null。adding：這次要多寫的大小。 */
  pausedReason(adding = 0): string | null {
    if (this.usagePuts() >= PUT_LIMIT) return "puts";
    if (this.storedBytes() + adding >= STORAGE_LIMIT_BYTES) return "storage";
    return null;
  }

  /**
   * 暫停匯出時請 InboxDO 通知使用者（同一個月、同一個原因只回報一次）。通知只由 InboxDO 送，
   * 失敗與重送規則和其他通知一致（#51）；回報失敗時不記下，下次暫停時再回報。
   */
  async notifyPaused(reason: string): Promise<void> {
    const tag = `${this.meta("usage_month")}:${reason}`;
    if (this.meta("pause_notified") === tag) return;
    log("WARN", "vault_usage_paused", { state: reason });
    if (!this.inbox) return this.setMeta("pause_notified", tag);
    try {
      await this.inbox.reportVaultPause(tag);
      this.setMeta("pause_notified", tag);
    } catch (error) {
      log("WARN", "vault_usage_report_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0 });
    }
  }

  /** 比對出直接寫入有錯的卡片（#308）：請 InboxDO 通知。回報失敗時下一次醒來再試。 */
  private async reportDifferences(): Promise<void> {
    const cards = this.store.checks.pending();
    if (!cards.length || !this.inbox) return;
    try {
      await this.inbox.reportCardDifferences(cards);
      this.store.checks.reported(cards);
    } catch (error) {
      log("WARN", "card_check_report_failed", { status: (error as { status?: unknown } | null | undefined)?.status ?? 0 });
    }
  }

  /**
   * 刪掉舊版建立的分類筆記（2026-12-04 起改用 tags 分群，不再匯出分類筆記）。一次一則。
   * R2 上的大小和當初寫入的不同，表示使用者在 Obsidian 改過（Remotely Save 傳回同一個位置）：保留檔案，只移除紀錄。
   */
  async removeNotes(): Promise<void> {
    const note = this.sql.exec<{ path: string; r2_key: string | null; bytes: number | null }>(
      "SELECT path, r2_key, bytes FROM vault_notes LIMIT 1").toArray()[0];
    if (!note) { this.setMeta("notes_done", 1); return; }
    if (note.r2_key) {
      const { bucket } = this.target();
      const head = await bucket.head(note.r2_key);
      if (head && head.size === note.bytes) await bucket.delete(note.r2_key);
      else if (head) log("INFO", "vault_note_kept", { state: "edited" });
    }
    this.sql.exec("DELETE FROM vault_notes WHERE path = ?", note.path);
    this.stored = null;
  }

  /** 讀一張卡片頁、轉成 Markdown、記下圖片，寫進 R2。開始前先計一次嘗試並排好下次時間，被中止也不會卡住其他卡片。 */
  async exportCard(pageId: string): Promise<void> {
    const row = this.sql.exec<CardRow>("SELECT * FROM vault_cards WHERE page_id = ?", pageId).one();
    const attempts = row.attempts + 1;
    if (attempts > CARD_MAX_ATTEMPTS) {
      this.sql.exec("UPDATE vault_cards SET state = 'failed' WHERE page_id = ?", pageId);
      log("WARN", "vault_card_failed", { attempt: row.attempts });
      return;
    }
    this.sql.exec("UPDATE vault_cards SET attempts = ?, next_at = ? WHERE page_id = ?",
      attempts, this.clock() + backoff(attempts, { base: 30, max: MAX_BACKOFF_SECONDS }), pageId);
    const page = await this.notion.page(pageId);
    if (!page) { this.sql.exec("UPDATE vault_cards SET state = 'delete' WHERE page_id = ?", pageId); return; }
    if (this.interrupted(row)) return;
    const card = cardFromProperties(pageId, page.properties, this.timeZone, page.created_time);
    if (!card) {
      // 欄位不完整（例如還沒選分類）：先不匯出，等下次編輯後的掃描。
      this.sql.exec("UPDATE vault_cards SET state = 'incomplete', attempts = 0, edited = ? WHERE page_id = ?",
        String(page.last_edited_time ?? ""), pageId);
      this.store.enqueue(pageId);
      return;
    }
    const { blocks, truncated } = await this.notion.blocks(pageId);
    let body = blocksToMarkdown(blocks);
    if (truncated) body += "\n\n（這張卡片的內容很長，完整內容見 Notion 卡片頁）";
    const path = row.path.startsWith("pending:") ? this.choosePath(card) : row.path;
    const base = path.slice(path.lastIndexOf("/") + 1, -3);
    const images = blocks.filter((b) => b.type === "image");
    // 卡片上被拿掉的圖片：刪掉 R2 上的檔案與紀錄。
    const current = new Set(images.map((b) => b.id));
    const stale = this.sql.exec<{ block_id: string; r2_key: string | null }>("SELECT block_id, r2_key FROM vault_images WHERE page_id = ?", pageId).toArray()
      .filter((r) => !current.has(r.block_id));
    const staleKeys = stale.map((r) => r.r2_key).filter((key): key is string => Boolean(key));
    if (staleKeys.length) await this.target().bucket.delete(staleKeys);
    const hash = await textHash(card.title, body);
    if (this.interrupted(row)) return;
    this.ctx.storage.transactionSync(() => {
      for (const r of stale) this.sql.exec("DELETE FROM vault_images WHERE block_id = ?", r.block_id);
      if (stale.length) this.stored = null;
      this.sql.exec(`UPDATE vault_cards SET path = ?, body = ?, card = ?, edited = ?, state = 'render', attempts = 0, text_hash = ?,
        sections_form = NULL
        WHERE page_id = ?`, path, body, JSON.stringify(card), String(page.last_edited_time ?? ""), hash, pageId);
      // 卡片內容可能改了：之後檢查向量與聯想詞要不要重算（文字沒變就不算）。
      this.setMeta("vectors_due", 1);
      this.setMeta("find_terms_due", 1);
      this.formsChanged();
      // 圖片檔名用這張卡片的流水號：拿掉圖片後新加的圖片不會和舊檔同名（不重用號碼）。
      let next = this.sql.exec<{ n: number }>("SELECT coalesce(max(n), 0) AS n FROM vault_images WHERE page_id = ?", pageId).one().n;
      for (const b of images) {
        if (this.sql.exec("SELECT 1 FROM vault_images WHERE block_id = ?", b.id).toArray().length) continue;
        next += 1;
        const stem = `${ATTACHMENT_DIR}/${base}-${next}`;
        this.sql.exec("INSERT INTO vault_images (block_id, page_id, n, stem, file) VALUES (?, ?, ?, ?, ?)",
          b.id, pageId, next, stem, stem);
      }
    });
    this.store.enqueue(pageId);
    await this.renderCard(pageId);
  }

  /** 讀 Notion 途中又有人要求更新或刪除這張卡片（#266）：這次讀到的可能是舊內容，不寫；狀態已經排好，下一步重做。 */
  private interrupted(row: CardRow): boolean {
    const now = this.sql.exec<{ sync_gen: number }>("SELECT sync_gen FROM vault_cards WHERE page_id = ?", row.page_id).toArray()[0];
    return now?.sync_gen !== row.sync_gen;
  }

  choosePath(card: ExportCard): string {
    if (card.obsidianPath && !this.pathTaken(card.obsidianPath)) return card.obsidianPath;
    const title = card.title || "未命名卡片";
    // 只會撞到同一個檔名開頭的路徑：用 path 的唯一索引（不分大小寫）查這個範圍，不讀整張表（#37）。
    const prefix = `${CARD_DIR}/${cardFileName(title)}`;
    const taken = this.sql.exec<{ path: string }>("SELECT path FROM vault_cards WHERE path >= ? AND path < ?", prefix, `${prefix}\uffff`)
      .toArray().map((r) => r.path);
    return cardPath(title, taken, card.created || new Date(this.clock() * 1000).toISOString().slice(0, 10));
  }

  pathTaken(path: string): boolean {
    return this.sql.exec("SELECT 1 FROM vault_cards WHERE path = ? COLLATE NOCASE", path).toArray().length > 0;
  }

  /** 用目前的圖片狀態重寫卡片的 Markdown（不讀 Notion）。 */
  async renderCard(pageId: string): Promise<void> {
    const row = this.sql.exec<{ path: string; body: string; card: string }>("SELECT path, body, card FROM vault_cards WHERE page_id = ?", pageId).one();
    const images: Record<string, { state: string; file: string }> = {};
    for (const img of this.sql.exec<{ block_id: string; state: string; file: string }>("SELECT block_id, state, file FROM vault_images WHERE page_id = ?", pageId).toArray()) {
      images[img.block_id] = img;
    }
    const card = JSON.parse(row.card) as ExportCard;
    const markdown = fillImages(cardMarkdown(card, row.body, this.relatedPaths(card.related ?? [])), images);
    const { key, size } = await this.put(row.path, new TextEncoder().encode(markdown));
    // 還沒寫過 R2（r2_key 是 NULL）的是新卡片：記下第一次匯出的時間（SET 裡的欄位都是更新前的值）。
    const now = this.clock();
    this.sql.exec(`UPDATE vault_cards SET r2_key = ?, bytes = ?, exported_at = ?,
      first_at = CASE WHEN r2_key IS NULL THEN ? ELSE first_at END,
      state = CASE WHEN state = 'render' THEN 'done' ELSE state END WHERE page_id = ?`, key, size, now, now, pageId);
    this.formsChanged();
  }

  /** 可能同主題的卡片在 vault 裡的路徑（不含 .md）；還沒匯出或已刪除的不連。 */
  relatedPaths(ids: string[]): string[] {
    const paths: string[] = [];
    for (const id of ids) {
      const row = this.sql.exec<{ path: string }>(
        "SELECT path FROM vault_cards WHERE page_id = ? AND state != 'delete' AND path NOT LIKE 'pending:%'", id).toArray()[0];
      if (row) paths.push(row.path.replace(/\.md$/u, ""));
    }
    return paths;
  }

  /** 下載一張圖片、加密、寫進 R2。開始前先記「處理中」並計一次嘗試。 */
  async exportImage(blockId: string): Promise<void> {
    const row = this.sql.exec<ImageRow>("SELECT * FROM vault_images WHERE block_id = ?", blockId).one();
    const attempts = row.attempts + 1;
    this.sql.exec("UPDATE vault_images SET state = 'working', attempts = ?, last_at = ? WHERE block_id = ?",
      attempts, this.clock(), blockId);
    let result: DownloadResult | null = null;
    try {
      result = await this.downloadImage(blockId);
    } catch (error) {
      this.imageFailed({ ...row, attempts }, String((error as Error | undefined)?.message ?? "download").slice(0, 40));
      return;
    }
    if (result === "gone") {
      this.sql.exec("UPDATE vault_images SET state = 'gone' WHERE block_id = ?", blockId);
      this.markRender(row.page_id);
      return;
    }
    // 副檔名依這次下載的類型；重新匯出時從 stem 重組，不會變成 x.png.png。
    const file = `${row.stem}.${result.ext}`;
    let stored: { key: string; size: number };
    try {
      stored = await this.put(file, result.bytes);
    } catch (error) {
      // 到上限沒有寫：回到等待、不算這次嘗試，否則下次會被當成中斷、算失敗一次（#48）。
      if (error instanceof UsagePaused) {
        this.sql.exec("UPDATE vault_images SET state = 'pending', attempts = ? WHERE block_id = ?", row.attempts, blockId);
      }
      throw error;
    }
    const { key, size } = stored;
    this.sql.exec("UPDATE vault_images SET state = 'done', file = ?, r2_key = ?, bytes = ? WHERE block_id = ?",
      file, key, size, blockId);
    this.markRender(row.page_id);
  }

  downloadImage(blockId: string): Promise<DownloadResult> {
    return withDeadline(30_000, (signal) => this.readImage(blockId, signal));
  }

  private async readImage(blockId: string, signal: AbortSignal): Promise<DownloadResult> {
    const url = await this.notion.imageUrl(blockId);
    if (!url) return "gone";
    if (new URL(url).protocol !== "https:") throw new Error("not_https");
    const response = await this.fetcher(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; GleanerBot/1.0)" },
      signal });
    if (response.status === 404 || response.status === 410) return "gone";
    if (!response.ok) throw new Error(`http_${response.status}`);
    const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = IMAGE_TYPES[type];
    if (!ext) throw new Error("not_image");
    if (Number(response.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) {
      await response.body?.cancel();
      throw new Error("too_large");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error("too_large");
    return { bytes, ext };
  }

  /** 卡片進了 Notion 垃圾桶：刪除 R2 上的卡片與圖片。 */
  async deleteCard(pageId: string): Promise<void> {
    const keys = [
      this.sql.exec<{ r2_key: string | null }>("SELECT r2_key FROM vault_cards WHERE page_id = ?", pageId).one().r2_key,
      ...this.sql.exec<{ r2_key: string | null }>("SELECT r2_key FROM vault_images WHERE page_id = ?", pageId).toArray().map((r) => r.r2_key),
    ].filter((key): key is string => Boolean(key));
    if (keys.length) await this.target().bucket.delete(keys);
    const exported = this.sql.exec<{ r2_key: string | null }>("SELECT r2_key FROM vault_cards WHERE page_id = ?", pageId).one().r2_key;
    this.ctx.storage.transactionSync(() => {
      // 只記 Obsidian 裡真的有過的卡片（寫過 R2）。
      if (exported) this.sql.exec("INSERT OR REPLACE INTO vault_deleted (page_id, at) VALUES (?, ?)", pageId, this.clock());
      this.sql.exec("DELETE FROM vault_images WHERE page_id = ?", pageId);
      this.sql.exec("DELETE FROM vault_cards WHERE page_id = ?", pageId);
      this.sql.exec("DELETE FROM vault_vectors WHERE page_id = ?", pageId);
      this.sql.exec("DELETE FROM vault_find WHERE page_id = ?", pageId);
      this.sql.exec("DELETE FROM vault_sections WHERE page_id = ?", pageId);
      this.sql.exec("DELETE FROM vault_audit WHERE page_id = ?", pageId);
      this.store.markDeleted(pageId);
    });
    // 刪除不常見：已存大小下次重算，暫停中的匯出才能立刻恢復。
    this.stored = null;
  }
}

/** VaultDO 的對外進入點：Worker 與 InboxDO 呼叫的 RPC，加上 alarm。新增 RPC 時要列在這裡，用量才會算到。 */
export const VAULT_ENTRIES = ["alarm", "scan", "drainOverflow", "overflowCounts", "syncCards", "writeCards", "setUsageBreak", "exchangeUsage", "usageHistory",
  "exportNow", "exportProgress", "stats", "labelCounts", "labelCards", "cardBody", "cardList",
  "auditRank", "auditPage", "markAudited", "similarCards", "applySettings", "vaultKeyState", "storedVaultKey", "setVaultKey"] as const;
meterEntries(VaultDO, VAULT_ENTRIES);
