// 部署設定檔（gleaner.config.json）：合併設定檔與命令列參數、檢查，並產生這次部署用的 wrangler 設定。
// scripts/deploy.ps1 呼叫這個工具；寫成 Node 方便測試，之後跨平台的部署腳本（#2）也能沿用。
// 用法：node tools/deploy/config.ts --wrangler <wrangler.jsonc> --out <產生的設定> [--config <gleaner.config.json>] [--set 名稱=值 ...]
// 成功時把產生的 wrangler 設定寫到 --out，並在標準輸出印出 JSON：{ notionDataSource, workerUrl, secretsFile, lines }。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type DeployConfig = {
  /** Worker 寫入的 Notion 收件匣 data source ID（必填）。 */
  notionDataSource: string;
  /** 自動分類。收件匣要先有分類欄位。 */
  classify: boolean;
  /** 自動整理成卡片（要 classify 與 cardsDataSource，花 Claude API 額度）。 */
  autoOrganize: boolean;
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
  /** 使用者看得到的時間用的時區（IANA 名稱）。 */
  timezone: string;
  /** 同時分類與整理幾則（0～3）。 */
  lanes: number;
  /** Worker 的網址；部署後呼叫 <workerUrl>/deployed 立刻發部署通知。空白時由排程 15 分鐘內補送。 */
  workerUrl: string;
  /** 憑證檔路徑；相對路徑以設定檔所在的資料夾為準。空白時用部署腳本的預設位置。 */
  secretsFile: string;
};

const DEFAULTS: DeployConfig = {
  notionDataSource: "", classify: false, autoOrganize: false, cardsDataSource: "", obsidianSync: false, vaultBase: "",
  r2Bucket: "gleaner-vault", budgetResetDay: 1, monthlyBudgetUsd: 100, timezone: "Asia/Taipei", lanes: 3, workerUrl: "",
  secretsFile: "",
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
      fail(`設定檔的 ${key} 要是 ${typeof DEFAULTS[key as keyof DeployConfig] === "string" ? "字串" : typeof DEFAULTS[key as keyof DeployConfig] === "number" ? "數字" : "true 或 false"}。`);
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
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(c.r2Bucket)) fail("r2Bucket 只能用小寫英數與連字號，3～63 個字元。");
  if (!Number.isInteger(c.lanes) || c.lanes < 0 || c.lanes > 3) fail("lanes 要是 0～3 的整數。");
  if (!Number.isInteger(c.budgetResetDay) || c.budgetResetDay < 1 || c.budgetResetDay > 28) fail("budgetResetDay 要是 1～28 的整數。");
  if (!Number.isFinite(c.monthlyBudgetUsd) || c.monthlyBudgetUsd < 0) fail("monthlyBudgetUsd 要是 0 以上的數字（美元）。");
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
export function deployPlan(config: DeployConfig, wranglerText: string):
  { wrangler: Record<string, unknown>; vars: Record<string, string>; lines: string[] } {
  const wrangler = parseJsonc(wranglerText) as Record<string, unknown>;
  const vars = { ...(wrangler.vars as Record<string, string> | undefined) };
  vars.GLEANER_CLASSIFY = config.classify ? "1" : "0";
  vars.GLEANER_AUTO_ORGANIZE = config.autoOrganize ? "1" : "0";
  vars.GLEANER_LANES = String(config.lanes);
  vars.GLEANER_BUDGET_RESET_DAY = String(config.budgetResetDay);
  vars.GLEANER_MONTHLY_BUDGET_USD = String(config.monthlyBudgetUsd);
  vars.GLEANER_TIMEZONE = config.timezone;
  vars.GLEANER_CARDS_DATA_SOURCE_ID = config.cardsDataSource;
  vars.GLEANER_VAULT_BASE = config.obsidianSync ? config.vaultBase : "";
  wrangler.vars = vars;
  const secrets = wrangler.secrets as { required?: string[] } | undefined;
  if (config.obsidianSync) {
    const buckets = wrangler.r2_buckets as { binding: string; bucket_name: string }[] | undefined;
    if (!buckets?.length) fail("wrangler.jsonc 沒有 r2_buckets，無法開啟 Obsidian 同步。");
    wrangler.r2_buckets = buckets.map((b) => (b.binding === "VAULT_BUCKET" ? { ...b, bucket_name: config.r2Bucket } : b));
  } else {
    // 不同步就不綁 R2，使用者不必建立 bucket；也不要求匯出金鑰。
    delete wrangler.r2_buckets;
    if (secrets?.required) secrets.required = secrets.required.filter((name) => name !== "GLEANER_VAULT_KEY");
  }
  const lines = [
    `Notion 寫入目標：${config.notionDataSource}`,
    `自動分類：${config.classify ? "開啟" : "關閉"}`,
    `自動整理：${config.autoOrganize ? `開啟（Claude 寫卡片，花 API 額度）→ 卡片資料庫 ${config.cardsDataSource}` : "關閉"}`,
    `同時處理：${config.lanes} 則${config.lanes === 0 ? "（關閉通道，一則一則做）" : ""}`,
    `Claude 預算：每月 US$${config.monthlyBudgetUsd}，每月 ${config.budgetResetDay} 日（UTC 00:00）換月`,
    `時區：${config.timezone}`,
    config.obsidianSync
      ? `Obsidian 同步：開啟（卡片 → R2 bucket ${config.r2Bucket} 的 ${config.vaultBase}/）`
      : "Obsidian 同步：關閉（不綁定 R2；額度用完時的分享暫存也一起關閉）",
  ];
  return { wrangler, vars, lines };
}

function argValues(argv: string[]): { config: string; wrangler: string; out: string; sets: Record<string, string> } {
  const result = { config: "", wrangler: "", out: "", sets: {} as Record<string, string> };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    const value = argv[++i];
    if (value === undefined) fail(`${name} 後面要有值。`);
    if (name === "--config") result.config = value;
    else if (name === "--wrangler") result.wrangler = value;
    else if (name === "--out") result.out = value;
    else if (name === "--set") {
      const at = value.indexOf("=");
      if (at < 1) fail(`--set 要寫成 名稱=值：${value}`);
      result.sets[value.slice(0, at)] = value.slice(at + 1);
    } else fail(`不認得的參數：${name}`);
  }
  if (!result.wrangler || !result.out) fail("需要 --wrangler 與 --out。");
  return result;
}

/** CLI 進入點；回傳結束代碼。 */
export function main(argv: string[]): number {
  try {
    const args = argValues(argv);
    let file: unknown = {};
    if (args.config) {
      try {
        file = JSON.parse(readFileSync(args.config, "utf8"));
      } catch (error) {
        fail(`讀不了設定檔 ${args.config}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const config = resolveConfig(file, args.sets);
    const plan = deployPlan(config, readFileSync(args.wrangler, "utf8"));
    writeFileSync(args.out, `${JSON.stringify(plan.wrangler, null, 2)}\n`, "utf8");
    const secretsFile = config.secretsFile && args.config && !isAbsolute(config.secretsFile)
      ? resolve(dirname(args.config), config.secretsFile) : config.secretsFile;
    process.stdout.write(`${JSON.stringify({ notionDataSource: config.notionDataSource, workerUrl: config.workerUrl,
      secretsFile, obsidianSync: config.obsidianSync, lines: plan.lines })}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main(process.argv.slice(2));
