// 部署設定檔（gleaner.config.json）：合併設定檔與命令列參數、檢查，並產生這次部署用的 wrangler 設定。
// scripts/deploy.ts 使用這裡的 resolveConfig 與 deployPlan（#2）。

import { openAiBaseUrl, openAiPrices } from "../../src/core/openai-config.ts";

export type DeployConfig = {
  /** Worker 寫入的 Notion 收件匣 data source ID（必填）。 */
  notionDataSource: string;
  /** 自動分類。收件匣要先有分類欄位。 */
  classify: boolean;
  /** 自動整理成卡片（要 classify 與 cardsDataSource，花 Claude API 額度）。 */
  autoOrganize: boolean;
  /**
   * 自動稽核（ADR 0007 補充，2026-12-09）：每隔 autoAuditDays 天檢查所有卡片的標籤與分類、直接套用 Claude 的建議，
   * 有改卡片時發靜音通知附「全部復原」。要 obsidianSync（卡片向量在匯出時計算），花 Claude API 額度。
   * 之後要改成在管理畫面設定、不用重新部署（Telegram 管理畫面之後的版本，#52）。
   */
  autoAudit: boolean;
  /** 自動稽核每幾天一次（1～90，預設 7，最短每天一次）。 */
  autoAuditDays: number;
  /** Notion 卡片資料庫的 data source ID（自動整理與 Obsidian 同步用）。 */
  cardsDataSource: string;
  /** Obsidian 同步：卡片加密匯出到 Cloudflare R2。關閉時不需要建立 R2。 */
  obsidianSync: boolean;
  /** R2 上的 vault 資料夾（Remotely Save 的 Remote Base Directory）。 */
  vaultBase: string;
  /** R2 bucket 名稱（要先在 Cloudflare 建立）。 */
  r2Bucket: string;
  /** 每月 Claude 預算的換月日（1～28，UTC 00:00）。 */
  budgetResetDay: number;
  /** 每月 Claude 花費上限（美元）。 */
  monthlyBudgetUsd: number;
  /** OpenAI 相容服務的位址（#21，ADR 0012），例如 https://api.example.com/v1；空白就不用。金鑰是憑證檔的 OPENAI_API_KEY。 */
  openaiBaseUrl: string;
  /** 那個服務每個模型的價格：每百萬 token 的美元單價 [輸入, 輸出, 快取命中（可省略）]。沒填價格的模型不能選，免費的填 0。 */
  openaiPrices: Record<string, number[]>;
  /** 使用者看得到的時間用的時區（IANA 名稱）。 */
  timezone: string;
  /** 同時分類與整理幾則（0～3）。 */
  lanes: number;
  /** 每天查一次 GitHub 上有沒有更新的正式版本，有就在 Telegram 提醒（#54）。 */
  updateCheck: boolean;
  /** Worker 的網址；部署後呼叫 <workerUrl>/deployed 立刻發部署通知。空白時由排程 15 分鐘內補送。 */
  workerUrl: string;
  /** 憑證檔路徑；相對路徑以設定檔所在的資料夾為準。空白時用部署腳本的預設位置。 */
  secretsFile: string;
};

const DEFAULTS: DeployConfig = {
  notionDataSource: "", classify: false, autoOrganize: false, autoAudit: false, autoAuditDays: 7, cardsDataSource: "", obsidianSync: false, vaultBase: "",
  r2Bucket: "gleaner-vault", budgetResetDay: 1, monthlyBudgetUsd: 100, openaiBaseUrl: "", openaiPrices: {}, timezone: "Asia/Taipei", lanes: 3, updateCheck: true,
  workerUrl: "", secretsFile: "",
};

const DATA_SOURCE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/iu;

/** 去掉 JSONC 的 // 與 /* *\/ 註解（字串裡的不動）再解析。 */
export function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) throw new Error("wrangler 設定的區塊註解沒有結束。");
      i++;
    } else {
      out += c;
    }
  }
  return JSON.parse(out);
}

function fail(message: string): never {
  throw new Error(message);
}

/** 命令列的字串值轉成設定的型別。 */
function fromText(key: keyof DeployConfig, text: string): unknown {
  const kind = typeof DEFAULTS[key];
  if (kind === "boolean") {
    if (text === "true" || text === "1") return true;
    if (text === "false" || text === "0") return false;
    return fail(`${key} 要是 true 或 false。`);
  }
  if (kind === "object") {
    try { return JSON.parse(text); } catch { return fail(`${key} 要是 JSON 物件。`); }
  }
  if (kind === "number") return text.trim() === "" ? NaN : Number(text);
  return text;
}

/** 合併預設值、設定檔與命令列參數（命令列優先），檢查後回傳完整的設定。錯誤時丟出說明哪一項、怎麼改的 Error。 */
export function resolveConfig(file: unknown, overrides: Record<string, string>): DeployConfig {
  if (file === null || typeof file !== "object" || Array.isArray(file)) fail("設定檔要是一個 JSON 物件。");
  const config: Record<string, unknown> = { ...DEFAULTS };
  for (const [key, value] of Object.entries(file as Record<string, unknown>)) {
    if (key === "$schema" || key.startsWith("//")) continue;
    if (!(key in DEFAULTS)) fail(`設定檔有不認得的項目：${key}（可用的項目見 gleaner.config.example.json）。`);
    if (typeof value !== typeof DEFAULTS[key as keyof DeployConfig]) {
      const names: Record<string, string> = { string: "字串", number: "數字", object: "JSON 物件" };
      fail(`設定檔的 ${key} 要是 ${names[typeof DEFAULTS[key as keyof DeployConfig]] ?? "true 或 false"}。`);
    }
    config[key] = value;
  }
  for (const [key, text] of Object.entries(overrides)) {
    if (!(key in DEFAULTS)) fail(`不認得的參數：${key}。`);
    config[key] = fromText(key as keyof DeployConfig, text);
  }
  // 舊的部署指令（-CardsDataSource 與 -VaultBase）沒有開關：給了 vaultBase 就是要同步。
  if (overrides.vaultBase && !("obsidianSync" in overrides)) config.obsidianSync = true;
  const c = config as DeployConfig;
  if (!DATA_SOURCE_ID.test(c.notionDataSource)) fail("notionDataSource 要是 Notion 收件匣的 data source ID（32 位十六進位，可以有連字號）。");
  if (c.cardsDataSource && !DATA_SOURCE_ID.test(c.cardsDataSource)) fail("cardsDataSource 要是 Notion 卡片資料庫的 data source ID。");
  if (c.autoOrganize && (!c.classify || !c.cardsDataSource)) fail("autoOrganize 要同時開啟 classify 並設定 cardsDataSource。");
  if (c.obsidianSync) {
    if (!c.cardsDataSource || !c.vaultBase) fail("obsidianSync 要同時設定 cardsDataSource 與 vaultBase。");
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(c.vaultBase) || c.vaultBase.startsWith("_gleaner-overflow")) {
      fail("vaultBase 只能用英數、底線與連字號，例如 Gleaner。");
    }
  }
  if (c.autoAudit && !c.obsidianSync) fail("autoAudit 要同時開啟 obsidianSync（卡片向量在匯出時計算）。");
  if (!Number.isInteger(c.autoAuditDays) || c.autoAuditDays < 1 || c.autoAuditDays > 90) {
    fail("autoAuditDays 要是 1～90 的整數（天）；最短每天一次。");
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(c.r2Bucket)) fail("r2Bucket 只能用小寫英數與連字號，3～63 個字元。");
  if (!Number.isInteger(c.lanes) || c.lanes < 0 || c.lanes > 3) fail("lanes 要是 0～3 的整數。");
  if (!Number.isInteger(c.budgetResetDay) || c.budgetResetDay < 1 || c.budgetResetDay > 28) fail("budgetResetDay 要是 1～28 的整數。");
  if (!Number.isFinite(c.monthlyBudgetUsd) || c.monthlyBudgetUsd < 0) fail("monthlyBudgetUsd 要是 0 以上的數字（美元）。");
  if (c.openaiBaseUrl) {
    c.openaiBaseUrl = openAiBaseUrl(c.openaiBaseUrl)
      ?? fail("openaiBaseUrl 要是 https 網址，不含帳號密碼、查詢參數與 #，例如 https://api.example.com/v1。");
  }
  if (!openAiPrices(c.openaiPrices)) {
    fail('openaiPrices 每個模型要是 2 或 3 個 0 以上的數字（每百萬 token 的美元單價：輸入、輸出、快取命中），例如 {"model-a": [0.5, 1.5]}；免費的填 [0, 0]。');
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: c.timezone });
  } catch {
    fail(`timezone 不是有效的 IANA 時區名稱：${c.timezone}（例如 Asia/Taipei）。`);
  }
  if (c.workerUrl) {
    let url: URL | null = null;
    try { url = new URL(c.workerUrl); } catch { /* 下面一起說明 */ }
    if (!url || url.protocol !== "https:") fail("workerUrl 要是 https 網址，例如 https://gleaner.<子網域>.workers.dev。");
    c.workerUrl = c.workerUrl.replace(/\/+$/u, "");
  }
  return c;
}

/** 這次部署用的 wrangler 設定與給使用者看的摘要。vars 是 wrangler 設定裡的 vars（同一個物件）。 */
/**
 * 本機 wrangler dev 用的設定：有 secrets.required 時 Wrangler 只載入列出的名稱，所以把憑證檔裡有填的選用 secret
 * （OPTIONAL_SECRETS，#54）加進清單。repo 的 wrangler.jsonc 不列它們，部署按鈕才不會當成必填。
 */
export function devWrangler(wranglerText: string, present: string[]): Record<string, unknown> {
  const wrangler = parseJsonc(wranglerText) as Record<string, unknown>;
  const secrets = (wrangler.secrets ?? {}) as { required?: string[] };
  const required = secrets.required ?? [];
  wrangler.secrets = { ...secrets, required: [...required, ...present.filter((name) => !required.includes(name))] };
  // 本機開發用的是正式 Bot token：首頁絕不自動設定 webhook（AGENTS.md）。
  wrangler.vars = { ...(wrangler.vars as Record<string, string> | undefined), GLEANER_AUTO_WEBHOOK: "0" };
  return wrangler;
}

/**
 * 收件匣與卡片資料庫的 secret 名稱（#223，1.4.0 改名）。卡片資料庫以前是 var GLEANER_CARDS_DATA_SOURCE_ID，部署後就不再設定。
 * LEGACY_SECRETS 是 1.4.0 以前的收件匣 secret，scripts/deploy.ts 用同一個值一起上傳，回退到舊版本時才讀得到。
 */
export const INBOX_SECRET = "NOTION_INBOX_DATA_SOURCE_ID";
export const CARDS_SECRET = "NOTION_CARDS_DATA_SOURCE_ID";
export const LEGACY_SECRETS = ["NOTION_DATA_SOURCE_ID"];

export function deployPlan(config: DeployConfig, wranglerText: string):
  { wrangler: Record<string, unknown>; vars: Record<string, string>; lines: string[] } {
  const wrangler = parseJsonc(wranglerText) as Record<string, unknown>;
  const vars = { ...(wrangler.vars as Record<string, string> | undefined) };
  vars.GLEANER_CLASSIFY = config.classify ? "1" : "0";
  vars.GLEANER_AUTO_ORGANIZE = config.autoOrganize ? "1" : "0";
  vars.GLEANER_AUTO_AUDIT = config.autoAudit ? "1" : "0";
  vars.GLEANER_AUTO_AUDIT_DAYS = String(config.autoAuditDays);
  vars.GLEANER_LANES = String(config.lanes);
  vars.GLEANER_BUDGET_RESET_DAY = String(config.budgetResetDay);
  vars.GLEANER_MONTHLY_BUDGET_USD = String(config.monthlyBudgetUsd);
  if (config.openaiBaseUrl) {
    vars.OPENAI_BASE_URL = config.openaiBaseUrl;
    vars.OPENAI_PRICES = JSON.stringify(config.openaiPrices);
  }
  vars.GLEANER_TIMEZONE = config.timezone;
  vars.GLEANER_VAULT_BASE = config.obsidianSync ? config.vaultBase : "";
  // 首頁自動設定 webhook 只給部署按鈕用；npm run deploy 的 webhook 由 scripts/telegram-webhook.ts 管理（#54）。
  vars.GLEANER_AUTO_WEBHOOK = "0";
  vars.GLEANER_UPDATE_CHECK = config.updateCheck ? "1" : "0";
  wrangler.vars = vars;
  const secrets = wrangler.secrets as { required?: string[] } | undefined;
  // repo 的 wrangler.jsonc 不綁 R2、不要求匯出金鑰（給部署按鈕用，#54）；同步開啟時在這裡加上。
  const buckets = ((wrangler.r2_buckets as { binding: string; bucket_name: string }[] | undefined) ?? [])
    .filter((b) => b.binding !== "VAULT_BUCKET");
  // 卡片資料庫是 secret（#223），每次部署都由 scripts/deploy.ts 上傳，不必列在 secrets.required。
  const required = (secrets?.required ?? []).filter((name) => name !== "GLEANER_VAULT_KEY");
  if (config.obsidianSync) {
    buckets.push({ binding: "VAULT_BUCKET", bucket_name: config.r2Bucket });
    required.push("GLEANER_VAULT_KEY");
  }
  // 不同步就不綁 R2，使用者不必建立 bucket；也不要求匯出金鑰。
  if (buckets.length) wrangler.r2_buckets = buckets;
  else delete wrangler.r2_buckets;
  if (secrets?.required) secrets.required = required;
  else if (config.obsidianSync) wrangler.secrets = { ...(secrets ?? {}), required };
  const lines = [
    `Notion 寫入目標：${config.notionDataSource}`,
    `自動分類：${config.classify ? "開啟" : "關閉"}`,
    `自動整理：${config.autoOrganize ? `開啟（Claude 寫卡片，花 API 額度）→ 卡片資料庫 ${config.cardsDataSource}` : "關閉"}`,
    `自動稽核：${config.autoAudit ? `開啟（每 ${config.autoAuditDays} 天，直接套用 Claude 的建議，花 API 額度）` : "關閉"}`,
    `同時處理：${config.lanes} 則${config.lanes === 0 ? "（關閉通道，一則一則做）" : ""}`,
    `Claude 預算：每月 US$${config.monthlyBudgetUsd}，每月 ${config.budgetResetDay} 日（UTC 00:00）換月`,
    ...(config.openaiBaseUrl
      ? [`OpenAI 相容服務：${config.openaiBaseUrl}（填了價格的模型：${Object.keys(config.openaiPrices).join("、") || "沒有，管理畫面選不到"}）`] : []),
    `時區：${config.timezone}`,
    `新版本提醒：${config.updateCheck ? "開啟（每天查一次 GitHub）" : "關閉"}`,
    config.obsidianSync
      ? `Obsidian 同步：開啟（卡片 → R2 bucket ${config.r2Bucket} 的 ${config.vaultBase}/）`
      : "Obsidian 同步：關閉（不綁定 R2；額度用完時的分享暫存也一起關閉）",
  ];
  return { wrangler, vars, lines };
}
