import { OPENAI_PREFIX, openAiProblem } from "./core/openai-config.ts";
import type { MissingKeys } from "./core/status-text.ts";

// Worker 需要的設定名稱。名稱與 .env.example 一致；值只來自 Cloudflare secret 或本機啟動腳本。
// TELEGRAM_WEBHOOK_SECRET 是選用：沒設定時由 Bot token 推導（webhookSecret，#54）。
export const REQUIRED_VARS = Object.freeze([
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USER_ID",
  "NOTION_TOKEN",
  "NOTION_INBOX_DATA_SOURCE_ID",
] as const);

/**
 * 舊名稱（#223，1.4.0 改名）：新名稱沒有值時改用舊名稱的值，已經部署的安裝不必改設定。
 * NOTION_DATA_SOURCE_ID 是 1.4.0 以前的收件匣 secret；GLEANER_CARDS_DATA_SOURCE_ID 是 npm run deploy 以前寫的卡片資料庫 var。
 */
export const LEGACY_NAMES = Object.freeze({
  NOTION_INBOX_DATA_SOURCE_ID: "NOTION_DATA_SOURCE_ID",
  NOTION_CARDS_DATA_SOURCE_ID: "GLEANER_CARDS_DATA_SOURCE_ID",
} as const);

/** 只在本機驗收模式使用的變數（部署的 Worker 沒有；不在 wrangler 產生的 Env 裡）。 */
export interface AcceptanceVars {
  GLEANER_ACCEPTANCE?: string;
  GLEANER_DEV_ROUTES?: string;
  GLEANER_ACCEPTANCE_DATA_SOURCE_ID?: string;
  /** 驗收時自動整理寫入的卡片資料庫（測試卡片）；沒設時驗收模式不自動整理，絕不寫正式卡片資料庫。 */
  GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID?: string;
}

/**
 * 自動整理（階段 (e) 第 4 步，ADR 0005）是否開啟。預設關閉：GLEANER_AUTO_ORGANIZE 是 "1" 才開。
 * 關掉就回到「分類後留在收件匣、由 Claude Code 整理」的行為（回退方式之一）。
 */
export function autoOrganizeEnabled(env: { GLEANER_AUTO_ORGANIZE?: string } | null | undefined): boolean {
  return env?.GLEANER_AUTO_ORGANIZE === "1";
}

/** 讀 Cloudflare 官方用量的權杖與帳號 ID 都設定了才查（#332，選用）。 */
export function usageTokenSet(env: object): boolean {
  const { GLEANER_USAGE_TOKEN: token, GLEANER_USAGE_ACCOUNT_ID: account } = env as { GLEANER_USAGE_TOKEN?: string; GLEANER_USAGE_ACCOUNT_ID?: string };
  return Boolean(token?.trim() && account?.trim());
}

/** 自動稽核預設每幾天跑一次（2026-12-09 使用者決定：每週一次）。 */
export const AUTO_AUDIT_DEFAULT_DAYS = 7;
/** 自動稽核的間隔上限（天）；下限是 1（每天一次）。 */
export const AUTO_AUDIT_MAX_DAYS = 90;

/**
 * 自動稽核（ADR 0007 補充，2026-12-09 使用者同意）：開啟時回傳每幾天跑一次，關閉時回 null。
 * 預設關閉：GLEANER_AUTO_AUDIT 是 "1" 才開。GLEANER_AUTO_AUDIT_DAYS 是間隔（1～90 天，預設 7），超出範圍時取最接近的值。
 * 目前是部署設定；之後要和其他設定一起改成在管理畫面改、不用重新部署（Telegram 管理畫面之後的版本，#52）。
 */
export function autoAuditDays(env: { GLEANER_AUTO_AUDIT?: string; GLEANER_AUTO_AUDIT_DAYS?: string } | null | undefined): number | null {
  if (env?.GLEANER_AUTO_AUDIT !== "1") return null;
  const raw = env.GLEANER_AUTO_AUDIT_DAYS;
  const days = raw ? Math.floor(Number(raw)) : AUTO_AUDIT_DEFAULT_DAYS;
  return Number.isFinite(days) ? Math.min(Math.max(days, 1), AUTO_AUDIT_MAX_DAYS) : AUTO_AUDIT_DEFAULT_DAYS;
}

/**
 * 新手模式（#54）：Anthropic 與 YouTube 的 key 是選用的。回傳哪些沒有設定，給 /status 說明少了什麼功能。
 * autoOrganize 是自動整理的開關：開著卻沒有 Claude key 時另外提醒。
 */
export function missingKeysFromEnv(env: { ANTHROPIC_API_KEY?: string; YOUTUBE_API_KEY?: string; GLEANER_AUTO_ORGANIZE?: string } & ModelVars):
  MissingKeys {
  const keys = { anthropic: !env.ANTHROPIC_API_KEY, youtube: !env.YOUTUBE_API_KEY, autoOrganize: autoOrganizeEnabled(env) };
  const used = MODEL_VARS.map(([name, label, claude]) => ({ label, claude,
    entries: String(env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean) }));
  const openai = used.flatMap(({ label, entries }) => entries.filter((e) => e.startsWith(OPENAI_PREFIX)).map((entry) => ({ label, entry })));
  if (!openai.length) return keys;
  return { ...keys,
    // 沒填時是預設的 Claude 模型；看圖與聯想詞預設是 Workers AI。
    claudeFor: used.filter(({ claude, entries }) => claude && (!entries.length || entries.some((e) => /^(?:anthropic:)?claude-/u.test(e)))).map((u) => u.label),
    unusable: openai.flatMap(({ label, entry }) => {
      const problem = openAiProblem(entry, env);
      return problem ? [`${label}「${entry}」不能用：${problem}。`] : [];
    }) };
}

/** 選模型的設定、給使用者看的名稱，以及預設是不是 Claude。 */
const MODEL_VARS = [
  ["GLEANER_CLASSIFY_MODELS", "分類模型", true],
  ["GLEANER_ORGANIZE_MODEL", "整理模型", true],
  ["GLEANER_AUDIT_MODEL", "稽核模型", true],
  ["GLEANER_VISION_MODEL", "看圖模型", false],
  ["GLEANER_TERMS_MODEL", "聯想詞模型", false],
] as const;
type ModelVars = Partial<Record<(typeof MODEL_VARS)[number][0], string>>;

/** 允許的 Telegram 使用者 ID；私人聊天的 chat ID 與它相同。格式不對時回 null。 */
export function ownerId(env: Partial<Env> | null | undefined): number | null {
  const raw = env?.TELEGRAM_ALLOWED_USER_ID;
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,15}$/u.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

// 本機驗收模式（只由 node scripts/dev.ts --acceptance 開啟；部署的 Worker 沒有這些變數）：
// 關掉 Telegram，寫入目標固定成指定的測試 data source，合成更新用下面兩個本機專用的假值。
export const ACCEPTANCE_OWNER = "1000000001";
export const ACCEPTANCE_WEBHOOK_SECRET = "gleaner-local-acceptance";
const DATA_SOURCE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/iu;
// 網址或 ID 裡的 Notion ID：32 個十六進位字元，可以有連字號。取最後一個（網址前面的段落是工作區或標題）。
const NOTION_ID_IN_TEXT = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/giu;
/** 可以貼資料庫網址的設定（#194）。 */
const NOTION_ID_VARS = ["NOTION_INBOX_DATA_SOURCE_ID", "NOTION_CARDS_DATA_SOURCE_ID"] as const;
/** 部署按鈕的欄位不能留空：填 "-" 代表不使用（#194）。 */
const UNSET = "-";

/**
 * 從 data source ID、collection://ID 或資料庫網址取出 Notion ID，轉成小寫、有連字號的寫法；看不懂時回 null。
 * 網址的查詢參數與 # 之後不算：`?v=` 後面是檢視（view）的 ID，不是資料庫。
 */
export function notionId(value: string): string | null {
  const text = value.trim().split(/[?#]/u)[0] ?? "";
  const found = text.match(NOTION_ID_IN_TEXT)?.at(-1)?.replaceAll("-", "").toLowerCase();
  if (!found) return null;
  return `${found.slice(0, 8)}-${found.slice(8, 12)}-${found.slice(12, 16)}-${found.slice(16, 20)}-${found.slice(20)}`;
}

/**
 * 整理部署按鈕填進來的設定（#194）：值是 "-" 的當成沒設定（空字串）；Notion 欄位貼網址時換成 ID。
 * 看起來是網址卻找不到 ID 的 Notion 欄位清空，/status 會顯示設定缺漏；其他寫法原樣保留。
 * 新名稱沒有值時用舊名稱的值（LEGACY_NAMES，#223）。沒有要改的值時回傳同一個物件。binding（非字串）不動。
 */
export function cleanEnv<T extends object>(env: T): T {
  const changes: Record<string, string> = {};
  const values = env as Record<string, unknown>;
  const filled = (value: unknown): value is string => typeof value === "string" && value !== "" && value.trim() !== UNSET;
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && value.trim() === UNSET) changes[name] = "";
  }
  // 舊名稱的值搬到新名稱後清空：再整理一次結果不變（index.ts 先 cleanEnv，webhook 與驗收再經過 runtimeEnv）。
  for (const [name, legacy] of Object.entries(LEGACY_NAMES)) {
    const old = values[legacy];
    if (typeof old !== "string" || old === "") continue;
    if (!filled(values[name]) && filled(old)) changes[name] = old;
    changes[legacy] = "";
  }
  for (const name of NOTION_ID_VARS) {
    const value = name in changes ? changes[name] : values[name];
    if (!filled(value)) continue;
    const id = notionId(value);
    const fixed = id ?? (value.includes("/") ? "" : value);
    if (fixed !== value) changes[name] = fixed;
  }
  const unchanged = Object.entries(changes).every(([name, value]) => values[name] === value);
  return unchanged ? env : Object.assign({}, env, changes);
}

/** 回傳程式實際使用的設定（先經過 cleanEnv）。驗收模式設定不完整時丟錯，不退回正式設定。 */
export function runtimeEnv<T extends Partial<Env> & AcceptanceVars>(rawEnv: T): T {
  const env = cleanEnv(rawEnv);
  if (env?.GLEANER_ACCEPTANCE !== "1") return env;
  if (env.GLEANER_DEV_ROUTES !== "1" || !DATA_SOURCE_ID.test(env.GLEANER_ACCEPTANCE_DATA_SOURCE_ID ?? "")) {
    throw new Error("acceptance_misconfigured");
  }
  return Object.assign({}, env, {
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_ALLOWED_USER_ID: ACCEPTANCE_OWNER,
    TELEGRAM_WEBHOOK_SECRET: ACCEPTANCE_WEBHOOK_SECRET,
    NOTION_INBOX_DATA_SOURCE_ID: env.GLEANER_ACCEPTANCE_DATA_SOURCE_ID,
    // 舊名稱也清空：之後再經過 cleanEnv 不會退回正式的 ID。
    NOTION_DATA_SOURCE_ID: "",
    GLEANER_CARDS_DATA_SOURCE_ID: "",
    NOTION_CARDS_DATA_SOURCE_ID: DATA_SOURCE_ID.test(env.GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID ?? "")
      ? env.GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID : "",
  });
}

const encoder = new TextEncoder();
const DERIVED_SECRET_LABEL = "gleaner-telegram-webhook-secret-v1";

/**
 * Telegram webhook 的 secret（setWebhook 的 secret_token；部署腳本呼叫 /deployed 也用它）。
 * 有設定 TELEGRAM_WEBHOOK_SECRET 就用它；沒有時用 Bot token 當金鑰算 HMAC-SHA256，轉成 base64url（43 字元，
 * 符合 Telegram 的 1–256 字元、A-Z a-z 0-9 _ - 規格）。部署按鈕的使用者因此不必自己產生隨機字串（#54）。
 * 推導值只有知道 Bot token 的人算得出來，而知道 token 的人本來就能控制這個 Bot。token 與 secret 都沒有時回 null。
 */
export async function webhookSecret(env: { TELEGRAM_WEBHOOK_SECRET?: string; TELEGRAM_BOT_TOKEN?: string }): Promise<string | null> {
  if (env.TELEGRAM_WEBHOOK_SECRET) return env.TELEGRAM_WEBHOOK_SECRET;
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.TELEGRAM_BOT_TOKEN), { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(DERIVED_SECRET_LABEL)));
  return btoa(String.fromCharCode(...mac)).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

// 只回報每個變數「有沒有值」，絕不回傳或記錄值本身。
export function configStatus(env: Partial<Env> | null | undefined): { present: Record<string, boolean>; missing: string[] } {
  const present: Record<string, boolean> = {};
  for (const name of REQUIRED_VARS) {
    const value = env?.[name];
    present[name] = typeof value === "string" && value.length > 0;
  }
  const missing = REQUIRED_VARS.filter((name) => !present[name]);
  return { present, missing };
}
