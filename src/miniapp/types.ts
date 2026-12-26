// 管理畫面（Telegram Mini App，#52）Worker 與前端共用的資料型別。前端也會載入這個檔案，所以只能 import 不依賴 Workers 的模組。
import type { AuditChange, ApplyResult } from "../core/audit.ts";
import type { TaxonomyView } from "../core/taxonomy.ts";
import type { ClassifyUsage, OfficialView, PauseView, R2Usage, UsagePoint, UsageRow, VectorStats } from "../core/usage.ts";

export interface DashboardAuditItem {
  /** 這筆在那一批裡的編號（1 起算，同 /audit apply 的編號）。 */
  n: number;
  title: string;
  from: AuditChange["from"];
  to: AuditChange["to"];
  reason: string;
  /** applied 已套用、changed 卡片已被改過沒套用、failed 套用失敗、open 還沒處理、skipped 沒套用。 */
  result: ApplyResult["result"] | "open" | "skipped";
}

/**
 * 一批稽核建議（同 /audit 的一則訊息）。canApply：還能套用或不套用（顯示中、7 天內、還有沒處理的）；
 * applying：正在套用到 Notion。
 */
export interface DashboardAuditBatch {
  id: number;
  /** 第幾批（1 起算）與這批的候選張數（批次的標題列用）。 */
  seq: number; candidates: number;
  canApply: boolean; applying: boolean;
  /** 能按「下一批」（目前這次 /audit 最新顯示的那批）；remaining 是之後還有幾張候選。 */
  canNext: boolean; remaining: number;
  /** Claude 沒判斷時的說明（只有向量候選，不能套用）。 */
  note: string | null;
  items: DashboardAuditItem[];
}

export interface DashboardAuditRun {
  /** 開始時間（當地時間 YYYY-MM-DD HH:MM）。 */
  at: string;
  cards: number;
  /** 已算好向量的卡片數（這次檢查的範圍）。 */
  vectors: number;
  judged: number;
  total: number;
  /** 到目前為止檢查過的張數（之前看過的加上已顯示的批次）與還沒檢查的候選數，同聊天室 /audit 訊息的統計。 */
  /** 用 OpenAI 相容服務判斷時的名稱（#21）；沒有時是 Claude。 */
  by?: string;
  checked: number; remaining: number;
  /** 自動稽核（ADR 0007 補充）：不發聊天訊息、判斷好直接套用，這裡只看結果。 */
  auto: boolean;
  /** 自動稽核按過「全部復原」並做完。 */
  undone: boolean;
  batches: DashboardAuditBatch[];
}

/** 管理畫面第五版（#52）的稽核動作：套用（整批或其中一筆）、不套用（整批）、下一批。 */
export const AUDIT_ACTIONS = ["apply", "cancel", "next"] as const;
export type AuditAction = typeof AUDIT_ACTIONS[number];

/** 稽核動作的結果。done：有沒有開始套用或取消；message：給使用者看的一句話；audits：改完的稽核紀錄。 */
export interface AuditActionResult { done: boolean; message: string; audits: DashboardAuditRun[] }

/** POST /app/api/audit 的回應。 */
export type AuditActionResponse =
  | { ok: true; result: AuditActionResult }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "unavailable" | string };

export interface DashboardData {
  /** 產生時間（當地時間 YYYY-MM-DD HH:MM）。 */
  at: string;
  timeZone: string;
  /** /status 的文字，一段一個陣列（第一行是段落標題）。 */
  status: string[][];
  usage: {
    rows: UsageRow[];
    /** 每日額度並排的 Gleaner 估算與 Cloudflare 官方用量；沒設定權杖時為 null。 */
    official: OfficialView | null;
    r2: R2Usage | null;
    vectors: VectorStats | null;
    vaultMissing: boolean;
    claude: ClassifyUsage | null;
    /** 背景工作照常或暫停中（/pause、/resume 的按鈕）。 */
    pause: PauseView;
    days: UsagePoint[];
    months: UsagePoint[];
  };
  domains: DashboardDomains;
  audits: DashboardAuditRun[];
  /** 進行中的匯出與補讀（第四版）：畫面打開時就在跑的也會顯示並自動更新。 */
  progress: DashboardProgress;
  /** 不用部署就能改的設定（目前的值與來源）。 */
  editable: AppSetting[];
}

/**
 * 一項進度：text 是進度文字（可能多行），final 是已經結束、不用再更新；ratio 是完成的比例（0～1），
 * 不知道總數時是 null（畫面畫無限進度條）。
 */
export interface ProgressItem { text: string; final: boolean; ratio: number | null }
/**
 * 管理畫面的進度（GET /app/api/progress 與 dashboard 共用）。export：從管理畫面按「匯出」後 30 分鐘內的匯出進度；
 * backfill：正在進行的補讀（不論從哪裡開始），結束後為 null（結果看「自動分類」的補讀那幾行）；
 * audit：正在套用稽核建議（不論從哪裡按的），結束後為 null（結果看稽核紀錄）。
 */
export interface DashboardProgress { export: ProgressItem | null; backfill: ProgressItem | null; audit: ProgressItem | null }
/** 顯示在「狀態」分頁卡片裡的進度。 */
export type CardProgress = "export" | "backfill";

/** GET /app/api/progress 的回應。 */
export type ProgressResponse =
  | { ok: true; progress: DashboardProgress }
  | { ok: false; error: "unauthorized" | "expired" | "unavailable" | string };

/** 管理畫面的網域名單（GET dashboard 與 POST domains 共用）。 */
export interface DashboardDomains { blocked: Array<{ host: string; status: number | null; since: string }>; allowed: string[] }

/** 管理畫面第二版（#52）的名單動作：加入或移除讀不到的網站、加入或移出白名單、確定封鎖白名單上的網域。 */
export const DOMAIN_ACTIONS = ["block", "unblock", "allow", "unallow", "forceblock"] as const;
export type DomainAction = typeof DOMAIN_ACTIONS[number];

/**
 * 名單動作的結果。done：有沒有改到名單；confirm：要使用者確認後改用 forceblock 再送一次（白名單上的網域）；
 * host：解析後的網域；message：給使用者看的一句話；domains：改完的名單。
 */
export interface DomainActionResult { done: boolean; confirm: boolean; host: string | null; message: string; domains: DashboardDomains }

/** POST /app/api/domains 的回應。 */
export type DomainActionResponse =
  | { ok: true; result: DomainActionResult }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "unavailable" | string };

/**
 * 管理畫面第三版（#52）的動作按鈕：/retry、/export、/backfill，以及「用量」分頁的 /pause、/resume。export-delete 是匯出被大量刪除保護擋下後，
 * 使用者確認要從 Obsidian 刪除時再送一次（等於「/export confirm-delete」）。補讀會花模型費用，前端先確認才送出。
 */
export const COMMAND_ACTIONS = ["retry", "export", "export-delete", "backfill", "pause", "resume"] as const;
export type CommandAction = typeof COMMAND_ACTIONS[number];

/**
 * 動作的結果。message：給使用者看的文字（可能多行）；confirm：要使用者確認的問題，確認後改用 export-delete 再送一次；
 * progress：開始了匯出或補讀時，進度顯示在「狀態」分頁的哪一張卡片（畫面引導過去並自動更新）；
 * pause：按了暫停或恢復時的新狀態，畫面直接換上。
 */
export interface CommandActionResult { message: string; confirm: string | null; progress: CardProgress | null; pause?: PauseView }

/** POST /app/api/commands 的回應。 */
export type CommandActionResponse =
  | { ok: true; result: CommandActionResult }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "unavailable" | string };

/**
 * 不用部署就能改的設定（#52，2026-12-09 使用者決定）。key 是部署設定的變數名稱，值也用同樣的字串格式（開關是 "1"／"0"）。
 * 第一批是只有 InboxDO 用到的設定；第二批加上自動分類（VaultDO 也讀，由 InboxDO 同步過去）與分類、整理模型。
 * 時區維持只能在部署設定改（額度用完、資料庫不能用時 Worker 也要用對的時區回覆，使用者決定）。
 */
export const SETTING_DEFS = [
  { key: "GLEANER_CLASSIFY", label: "自動分類", kind: "bool" },
  { key: "GLEANER_CLASSIFY_MODELS", label: "分類模型（依序備援）", kind: "models" },
  { key: "GLEANER_ORGANIZE_MODEL", label: "整理模型", kind: "model" },
  { key: "GLEANER_AUDIT_MODEL", label: "稽核模型", kind: "model" },
  { key: "GLEANER_VISION_MODEL", label: "看圖模型", kind: "model" },
  { key: "GLEANER_TERMS_MODEL", label: "聯想詞模型", kind: "model" },
  { key: "GLEANER_AUTO_ORGANIZE", label: "自動整理成卡片", kind: "bool" },
  { key: "GLEANER_AUTO_AUDIT", label: "自動稽核", kind: "bool" },
  { key: "GLEANER_AUTO_AUDIT_DAYS", label: "自動稽核間隔（天）", kind: "int", min: 1, max: 90 },
  { key: "GLEANER_MONTHLY_BUDGET_USD", label: "每月 Claude 預算（美元）", kind: "number", min: 1, max: 1000 },
  { key: "GLEANER_BUDGET_RESET_DAY", label: "預算換月日（每月幾日）", kind: "int", min: 1, max: 28 },
  { key: "GLEANER_LANES", label: "同時處理數", kind: "int", min: 0, max: 3 },
  // 自動建議新增分類或標籤（#133 第 5 步 Q40）：累積到幾筆分享（分類）或幾張卡片（標籤）才通知。
  { key: "GLEANER_SUGGEST_THRESHOLD", label: "自動建議的門檻", kind: "int", min: 2, max: 100 },
  { key: "GLEANER_UPDATE_CHECK", label: "檢查新版本", kind: "bool" },
  // /find 一次找幾張、每頁 8 張用按鈕翻（#260）。
  { key: "GLEANER_FIND_KEEP", label: "/find 最多找幾張", kind: "int", min: 8, max: 80 },
  // 關掉後 /find 只列原文網址；沒有原文網址的卡片仍附 Notion 網址（#267）。
  { key: "GLEANER_FIND_NOTION_URL", label: "/find 顯示 Notion 網址", kind: "bool" },
  // 關掉後新的分享一律建新卡片，只標「可能同主題」（#267）。
  { key: "GLEANER_MERGE_TOPICS", label: "併入舊卡片", kind: "bool" },
  // VaultDO 另存含逐字稿的完整卡片（ADR 0011、#308）；要有 Obsidian 同步。
  { key: "GLEANER_CARD_STORE", label: "卡片完整副本", kind: "bool" },
] as const satisfies ReadonlyArray<{ key: string; label: string; kind: SettingKind; min?: number; max?: number }>;
export type SettingKey = typeof SETTING_DEFS[number]["key"];
/** 開關、整數、數字（最多兩位小數）、模型清單（逗號分隔、依序備援）、單一模型。 */
export type SettingKind = "bool" | "int" | "number" | "models" | "model";
export type SettingDef = { key: SettingKey; label: string; kind: SettingKind; min?: number; max?: number };
/** 模型類的設定可以「測試」：實際呼叫一次模型，會花一點額度。 */
export const settingTestable = (kind: SettingKind): boolean => kind === "models" || kind === "model";
export const settingDef = (key: string): SettingDef | undefined =>
  (SETTING_DEFS as readonly SettingDef[]).find((d) => d.key === key);
/** 預設開的開關（"0" 才關）；其他預設關（"1" 才開）。 */
const ON_BY_DEFAULT: readonly string[] = ["GLEANER_UPDATE_CHECK", "GLEANER_FIND_NOTION_URL", "GLEANER_MERGE_TOPICS"];
/** 開關是不是開著。 */
export const settingOn = (key: string, value: string | undefined): boolean =>
  ON_BY_DEFAULT.includes(key) ? value !== "0" : value === "1";

/**
 * 一項可以改的設定。value 是目前生效的值，deployValue 是部署設定的值（都已正規化）；
 * source 是值從哪裡來：app 是在管理畫面改的，deploy 是部署設定（部署設定的值改過時一律用部署設定：最後改的生效）。
 */
export interface AppSetting { key: SettingKey; value: string; deployValue: string; source: "app" | "deploy"; options?: string[] }

/** POST /app/api/settings 的結果：value 是 null 時改回部署設定；test 時只測試呼叫模型、不改設定。 */
export interface SettingActionResult { done: boolean; message: string; editable: AppSetting[] }
export type SettingActionResponse =
  | { ok: true; result: SettingActionResult }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "unavailable" | string };

/** 設定區塊的一項：只放開關、數字與「有沒有設定」，絕不放金鑰或 token 的值。 */
export interface SettingItem { label: string; value: string }
export interface SettingGroup { title: string; items: SettingItem[] }

/** GET /app/api/dashboard 的回應。 */
/** Obsidian 加密密碼最長幾個字（Remotely Save 沒有上限；這裡只擋明顯不對的請求，#194）。 */
export const MAX_VAULT_PASSWORD = 1024;

/** 「Obsidian 加密密碼」卡片的狀態（#194）：deploy＝部署設定的金鑰、app＝管理畫面設定的金鑰、none＝還沒有；bucket＝有沒有開 Obsidian 同步。 */
export interface VaultKeyState { source: "deploy" | "app" | "none"; bucket: boolean }
export interface VaultKeyResult { done: boolean; message: string }
export type VaultKeyResponse =
  | { ok: true; result: VaultKeyResult }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "vault_key_failed" | string };

export type DashboardResponse =
  | { ok: true; data: DashboardData & { settings: SettingGroup[]; vaultKey: VaultKeyState | null; workerVersion?: string } }
  | { ok: false; error: "unauthorized" | "expired" | "unavailable" | string };

/**
 * 一次改名、合併或刪除（#133 第 2c 步）的紀錄：when 是當地時間（YYYY-MM-DD HH:MM）；undo 是不能復原的原因，可以復原時是 null；
 * notion 是跟著 Notion 畫面裡的改名排的（2d），不放復原按鈕。
 */
export interface TaxonomyJobItem { id: number; what: string; phase: string; when: string; undo: string | null; notion: boolean }

/**
 * 管理畫面「分類」分頁（#133 第 3 步）的資料（GET /app/api/taxonomy）。
 * counts：每個分類與標籤用了幾張卡片（用匯出存下的卡片算，直接在 Notion 改的最多晚 15 分鐘，Q31）；沒有匯出服務或讀不到時是 null。
 * progress：正在跑的改名、合併、刪除；notes：Notion 選項和分類樹不一致、還沒解決的事項（2d，Q37）。
 */
export interface TaxonomyPage {
  view: TaxonomyView;
  counts: { categories: Record<string, number>; tags: Record<string, number> } | null;
  progress: ProgressItem | null;
  recent: TaxonomyJobItem[];
  notes: string[];
  /** 自動建議新增的分類或標籤（#133 第 5 步 Q44）：ready 到門檻、等妳處理；accumulating 還在累積（只能看）。 */
  suggestions: { ready: SuggestionItem[]; accumulating: SuggestionItem[] };
  /** 本機 Agent 經遠端 MCP 提出、等同意或正在套用的修改（#133 第 4 步 Q48）。 */
  proposals: ProposalItem[];
}

/** 本機 Agent 的一個提案：change 是給人看的修改說明，client 是提出的程式名稱。 */
export interface ProposalItem { id: number; client: string; change: string; reason: string; state: "pending" | "approved" }
export const PROPOSAL_ACTIONS = ["approve", "reject"] as const;
export type ProposalAction = typeof PROPOSAL_ACTIONS[number];

/**
 * 設定分頁「已連線的 Agent」（#133 第 4 步 Q49）：遠端 MCP 的登入。client 是程式自己報的名稱；
 * name 是使用者在管理畫面取的名稱（沒取時 null），用來分辨不同電腦上的同一種程式。
 */
export interface AgentConnection { id: string; client: string; name: string | null; createdAt: number; expiresAt: number | null }
export type AgentConnectionsResponse =
  | { ok: true; enabled: boolean; connections: AgentConnection[] }
  | { ok: false; error: string };

/**
 * 一個自動建議（#133 第 5 步）：count 是累積幾筆分享（分類）或幾張卡片（標籤），items 是最近的標題與當時的分類，
 * from 是「教學 5、工具 3」；merge 是合併候選（沒有時 null）；focus 是建議按哪一個，full 是用量到上限（不能新增）；
 * state 是 adopting、merging 時正在處理；message 是上次處理的結果（例如新增失敗的原因）。
 */
export interface SuggestionItem {
  id: number; field: "category" | "tag"; name: string; hint: string; reason: string;
  state: "open" | "notified" | "adopting" | "merging" | "added" | "cancelled"; count: number;
  items: Array<{ title: string; from: string }>; from: string;
  merge: { name: string; into: string; count: number; intoCount: number } | null;
  focus: "add" | "merge"; full: boolean; message: string | null;
}

/** 管理畫面對自動建議的動作（POST /app/api/taxonomy 的 kind: "suggestion"）。 */
export const SUGGESTION_ACTIONS = ["add", "merge", "cancel"] as const;
export type SuggestionAction = typeof SUGGESTION_ACTIONS[number];

export type TaxonomyPageResponse =
  | { ok: true; page: TaxonomyPage }
  | { ok: false; error: "unauthorized" | "expired" | "unavailable" | string };

/** POST /app/api/taxonomy 的結果：done 是有沒有改成；message 給人看。 */
export type TaxonomyActionResponse =
  | { ok: true; result: { done: boolean; message: string } }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "unavailable" | string };
