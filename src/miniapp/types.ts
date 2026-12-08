// 管理畫面（Telegram Mini App，#52）Worker 與前端共用的資料型別。前端也會載入這個檔案，所以只能 import 不依賴 Workers 的模組。
import type { AuditChange, ApplyResult } from "../core/audit.ts";
import type { ClassifyUsage, R2Usage, UsagePoint, UsageRow, VectorStats } from "../core/usage.ts";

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
    r2: R2Usage | null;
    vectors: VectorStats | null;
    vaultMissing: boolean;
    claude: ClassifyUsage | null;
    /** /usage 的「Claude 明細」（去掉標題），快取與 Exa 等細項照文字顯示。 */
    claudeLines: string[];
    days: UsagePoint[];
    months: UsagePoint[];
  };
  domains: DashboardDomains;
  audits: DashboardAuditRun[];
  /** 進行中的匯出與補讀（第四版）：畫面打開時就在跑的也會顯示並自動更新。 */
  progress: DashboardProgress;
}

/** 一項進度：text 是進度文字（可能多行），final 是已經結束、不用再更新。 */
export interface ProgressItem { text: string; final: boolean }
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
 * 管理畫面第三版（#52）的動作按鈕：/retry、/export、/backfill。export-delete 是匯出被大量刪除保護擋下後，
 * 使用者確認要從 Obsidian 刪除時再送一次（等於「/export confirm-delete」）。補讀會花模型費用，前端先確認才送出。
 */
export const COMMAND_ACTIONS = ["retry", "export", "export-delete", "backfill"] as const;
export type CommandAction = typeof COMMAND_ACTIONS[number];

/**
 * 動作的結果。message：給使用者看的文字（可能多行）；confirm：要使用者確認的問題，確認後改用 export-delete 再送一次；
 * progress：開始了匯出或補讀時，進度顯示在「狀態」分頁的哪一張卡片（畫面引導過去並自動更新）。
 */
export interface CommandActionResult { message: string; confirm: string | null; progress: CardProgress | null }

/** POST /app/api/commands 的回應。 */
export type CommandActionResponse =
  | { ok: true; result: CommandActionResult }
  | { ok: false; error: "unauthorized" | "expired" | "bad_request" | "unavailable" | string };

/** 設定區塊的一項：只放開關、數字與「有沒有設定」，絕不放金鑰或 token 的值。 */
export interface SettingItem { label: string; value: string }
export interface SettingGroup { title: string; items: SettingItem[] }

/** GET /app/api/dashboard 的回應。 */
export type DashboardResponse =
  | { ok: true; data: DashboardData & { settings: SettingGroup[] } }
  | { ok: false; error: "unauthorized" | "expired" | "unavailable" | string };
