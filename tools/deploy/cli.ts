// 跨平台部署與工具腳本（scripts/*.ts，#2）共用的純邏輯：參數解析、憑證檔讀取與檢查、輸出文字。
// 不碰檔案、網路或子程序，方便測試；執行的部分在 scripts/ 的各個進入點。
import { relative, isAbsolute } from "node:path";

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
export const DATA_SOURCE_ID = /^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/u;

function fail(message: string): never {
  throw new Error(message);
}

type Spec = Record<string, "flag" | "value">;

/**
 * 依 spec 解析 --名稱 與 --名稱=值；`--` 之後全部原樣放進 passthrough。
 * unknownToPassthrough 為 true 時不認得的參數也放進 passthrough（交給 wrangler），否則報錯。
 */
function parse(argv: string[], spec: Spec, unknownToPassthrough: boolean):
  { flags: Set<string>; values: Map<string, string>; passthrough: string[] } {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const passthrough: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") { passthrough.push(...argv.slice(i + 1)); break; }
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const kind = spec[name];
    if (!kind) {
      if (unknownToPassthrough) { passthrough.push(arg); continue; }
      fail(`不認得的參數：${arg}`);
    }
    if (kind === "flag") {
      if (name !== arg) fail(`${name} 不用給值。`);
      flags.add(name);
    } else if (name !== arg) {
      values.set(name, arg.slice(eq + 1));
    } else {
      const value = argv[++i];
      if (value === undefined) fail(`${name} 後面要有值。`);
      values.set(name, value);
    }
  }
  return { flags, values, passthrough };
}

function intIn(name: string, text: string | undefined, min: number, max: number): number | undefined {
  if (text === undefined) return undefined;
  const n = /^-?\d+$/u.test(text.trim()) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) fail(`${name} 要是 ${min}～${max} 的整數。`);
  return n;
}

export type DeployArgs = {
  config?: string; login: boolean; versions: boolean; rollback: boolean; version?: string;
  notionDataSource?: string; dryRun: boolean; classify: boolean; autoOrganize: boolean; lanes?: number;
  budgetResetDay?: number; cardsDataSource?: string; vaultBase?: string; secretsFile?: string; workerUrl?: string;
  /** 原樣交給 wrangler 的參數（--login、--rollback 用，例如 --browser=false、--message "原因"）。 */
  passthrough: string[];
};

const DEPLOY_SPEC: Spec = {
  "--config": "value", "--login": "flag", "--versions": "flag", "--rollback": "flag", "--version": "value",
  "--notion-data-source": "value", "--dry-run": "flag", "--classify": "flag", "--auto-organize": "flag",
  "--lanes": "value", "--budget-reset-day": "value", "--cards-data-source": "value", "--vault-base": "value",
  "--secrets-file": "value", "--worker-url": "value", "--message": "value",
};

/** scripts/deploy.ts 的參數。錯誤時丟出說明怎麼改的 Error。 */
/**
 * 部署按鈕（#54）建立的專案在 Cloudflare Workers Builds 建置，部署指令會用 package.json 的 deploy（npm run deploy）。
 * 那裡沒有設定檔與憑證檔（secret 已存在 Cloudflare），所以在 Workers Builds 裡（WORKERS_CI=1）直接執行 wrangler deploy。
 * 回傳要交給 wrangler 的參數；不在 Workers Builds 裡回傳 null。
 */
export function workersBuildArgs(env: Record<string, string | undefined>, argv: string[]): string[] | null {
  return env.WORKERS_CI === "1" ? ["deploy", ...argv] : null;
}

export function parseDeployArgs(argv: string[]): DeployArgs {
  const login = argv.includes("--login");
  // --login 之後的參數全部交給 wrangler login（和舊的 deploy.ps1 -Login 一樣）。
  const p = parse(login ? argv.filter((a) => a !== "--login") : argv, DEPLOY_SPEC, login);
  const v = (name: string) => p.values.get(name);
  const args: DeployArgs = {
    config: v("--config"), login, versions: p.flags.has("--versions"), rollback: p.flags.has("--rollback"),
    version: v("--version"), notionDataSource: v("--notion-data-source"), dryRun: p.flags.has("--dry-run"),
    classify: p.flags.has("--classify"), autoOrganize: p.flags.has("--auto-organize"),
    lanes: intIn("--lanes", v("--lanes"), 0, 3), budgetResetDay: intIn("--budget-reset-day", v("--budget-reset-day"), 1, 28),
    cardsDataSource: v("--cards-data-source"), vaultBase: v("--vault-base"), secretsFile: v("--secrets-file"),
    workerUrl: v("--worker-url"), passthrough: p.passthrough,
  };
  const message = v("--message");
  if (message !== undefined) args.passthrough = ["--message", message, ...args.passthrough];
  if (args.rollback) {
    if (!UUID.test(args.version ?? "")) fail("--rollback 需要 --version <完整版本 ID>（用 --versions 查）。");
    if (args.notionDataSource !== undefined) fail("--rollback 不接受 --notion-data-source；版本 ID 請用 --version。");
  }
  return args;
}

/** 命令列參數轉成 tools/deploy/config.ts 的覆寫值（resolveConfig 的 overrides），只放有給的項目。 */
export function configSets(a: DeployArgs): Record<string, string> {
  const sets: Record<string, string> = {};
  if (a.notionDataSource !== undefined) sets.notionDataSource = a.notionDataSource;
  if (a.classify) sets.classify = "true";
  if (a.autoOrganize) sets.autoOrganize = "true";
  if (a.lanes !== undefined) sets.lanes = String(a.lanes);
  if (a.budgetResetDay !== undefined) sets.budgetResetDay = String(a.budgetResetDay);
  if (a.cardsDataSource !== undefined) sets.cardsDataSource = a.cardsDataSource;
  if (a.vaultBase !== undefined) sets.vaultBase = a.vaultBase;
  if (a.workerUrl !== undefined) sets.workerUrl = a.workerUrl;
  return sets;
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u;

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) return v.slice(1, -1);
  return v;
}

/** 憑證檔（KEY=VALUE）裡指定名稱的值，去掉成對引號。不認得的行略過。 */
export function readEnvValues(text: string, names: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const m = ENV_LINE.exec(line);
    if (m && names.includes(m[1])) found[m[1]] = unquote(m[2]);
  }
  return found;
}

/** 只檢查格式（KEY=VALUE、# 註解、空行）並列出有值的名稱；格式錯只說行號，不顯示內容。 */
export function scanEnvFile(text: string): { filled: string[] } {
  const filled: string[] = [];
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const m = ENV_LINE.exec(trimmed);
    if (!m) fail(`憑證檔第 ${i + 1} 行格式不對（應為 KEY=VALUE）。內容不顯示。`);
    const value = m[2].trim();
    if (value !== "" && value !== '""' && value !== "''") filled.push(m[1]);
  }
  return { filled };
}

/** 換掉憑證檔裡 name 那一行（全部拿掉，再把新值加在最後）。其他行與換行符號照舊。 */
export function replaceEnvLine(text: string, name: string, value: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const kept = lines.filter((line) => ENV_LINE.exec(line)?.[1] !== name);
  return [...kept, `${name}=${value}`].join(eol) + eol;
}

export const DEPLOY_SECRETS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID", "TELEGRAM_WEBHOOK_SECRET", "NOTION_TOKEN"];
/**
 * 選用：有寫就上傳，沒寫就不上傳，Worker 照原本的方式降級（#140）。新手模式（#54）：沒有 Anthropic key 時分類只用
 * Workers AI、不自動整理（除非改用 OpenAI 相容服務，#21）；沒有 YouTube key 時 YouTube 只讀 oEmbed 的標題與作者。沒有用量權杖時只看 Gleaner 自己算的用量（#332）。
 */
export const OPTIONAL_SECRETS = ["ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY",
  "GLEANER_USAGE_TOKEN", "GLEANER_USAGE_ACCOUNT_ID"];
export const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{1,256}$/u;

/** 檢查部署要上傳的 secret；回傳要上傳與沒設定的選用 secret 名稱。錯誤訊息不含值。 */
export function checkDeploySecrets(values: Record<string, string>): { optionalSent: string[]; optionalMissing: string[] } {
  const missing = DEPLOY_SECRETS.filter((name) => !values[name]);
  if (missing.length) fail(`憑證檔缺少：${missing.join(", ")}`);
  if (!WEBHOOK_SECRET.test(values.TELEGRAM_WEBHOOK_SECRET)) {
    fail("TELEGRAM_WEBHOOK_SECRET 格式不符 Telegram 規格（1–256 字元，A-Z a-z 0-9 _ -）。可用 scripts/new-webhook-secret.ts 重新產生。");
  }
  if (!/^[1-9][0-9]{0,15}$/u.test(values.TELEGRAM_ALLOWED_USER_ID)) fail("TELEGRAM_ALLOWED_USER_ID 不是正整數。");
  return {
    optionalSent: OPTIONAL_SECRETS.filter((name) => values[name]),
    optionalMissing: OPTIONAL_SECRETS.filter((name) => !values[name]),
  };
}

/** wrangler deploy 輸出裡的「Current Version ID」；沒有時是空字串。 */
export function deployedVersionId(output: string): string {
  return /Current Version ID:\s*([0-9a-fA-F-]{36})/u.exec(output)?.[1] ?? "";
}

/** Worker /deployed 回應的 result 轉成給使用者看的文字。 */
export function noticeText(result: unknown): string {
  switch (result) {
    case "sent": return "Bot 已送出部署通知";
    case "same": return "版本和上次通知的相同，沒有再通知";
    case "paused": return "Telegram 暫停中，等恢復後由排程補送";
    case "unconfigured": return "Worker 沒有設定 Telegram 或擁有者，沒有通知";
    case "rejected": return "Telegram 拒絕了這則通知，一小時後重送";
    default: return `結果：${String(result)}`;
  }
}

/** path 是否就是 root 或在 root 裡面（兩者都要是絕對路徑）。Windows 不分大小寫。 */
export function isInside(path: string, root: string, platform: string = process.platform): boolean {
  const norm = (p: string) => (platform === "win32" ? p.toLowerCase() : p);
  const rel = relative(norm(root), norm(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export type DevArgs = {
  secretsFile?: string; checkOnly: boolean; acceptance: boolean; acceptanceDataSource?: string; classify: boolean;
  useClaude: boolean; autoOrganize: boolean; acceptanceCardsDataSource?: string;
  /** 交給 wrangler dev 的參數，例如 --port 8788。 */
  passthrough: string[];
};

/** scripts/dev.ts 的參數：認得的自己處理，其他原樣交給 wrangler dev。 */
export function parseDevArgs(argv: string[]): DevArgs {
  const p = parse(argv, {
    "--secrets-file": "value", "--check-only": "flag", "--acceptance": "flag", "--acceptance-data-source": "value",
    "--classify": "flag", "--use-claude": "flag", "--auto-organize": "flag", "--acceptance-cards-data-source": "value",
  }, true);
  return {
    secretsFile: p.values.get("--secrets-file"), checkOnly: p.flags.has("--check-only"), acceptance: p.flags.has("--acceptance"),
    acceptanceDataSource: p.values.get("--acceptance-data-source"), classify: p.flags.has("--classify"),
    useClaude: p.flags.has("--use-claude"), autoOrganize: p.flags.has("--auto-organize"),
    acceptanceCardsDataSource: p.values.get("--acceptance-cards-data-source"), passthrough: p.passthrough,
  };
}

export type WebhookArgs = { action: "info" | "set" | "remove"; url?: string; allowPending: boolean; secretsFile?: string };

/** scripts/telegram-webhook.ts 的參數。 */
export function parseWebhookArgs(argv: string[]): WebhookArgs {
  const p = parse(argv, {
    "--info": "flag", "--set": "flag", "--remove": "flag", "--url": "value", "--allow-pending": "flag", "--secrets-file": "value",
  }, false);
  const actions = (["info", "set", "remove"] as const).filter((a) => p.flags.has(`--${a}`));
  if (actions.length !== 1) fail("請指定 --info、--set 或 --remove 其中一個。");
  return { action: actions[0], url: p.values.get("--url"), allowPending: p.flags.has("--allow-pending"),
    secretsFile: p.values.get("--secrets-file") };
}

/** Unix 秒數轉成本機時區的 yyyy-MM-dd HH:mm:ss。 */
export function formatLocalTime(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** 只接受簡單的旗標：給 scripts/new-webhook-secret.ts 與 vault-key.ts。 */
export function parseSimpleArgs(argv: string[], spec: Spec): { flags: Set<string>; values: Map<string, string> } {
  const p = parse(argv, spec, false);
  if (p.passthrough.length) fail(`不認得的參數：${p.passthrough.join(" ")}`);
  return { flags: p.flags, values: p.values };
}

/**
 * 隱藏輸入（終端機 raw mode）收到一段字元後的狀態：Enter 結束、Ctrl+C 取消、Backspace 刪掉最後一個字元（以 code point 計），
 * 其他字元照原樣加上（貼上的整段也一樣）。給 scripts/vault-key.ts 讀密碼用；畫面上不顯示任何字元。
 */
export function hiddenInputStep(typed: string, chunk: string): { typed: string; done: boolean; cancelled: boolean } {
  let current = typed;
  for (const ch of chunk) {
    if (ch === "\r" || ch === "\n") return { typed: current, done: true, cancelled: false };
    if (ch === "\u0003") return { typed: "", done: true, cancelled: true };
    if (ch === "\u007f" || ch === "\b") current = Array.from(current).slice(0, -1).join("");
    else current += ch;
  }
  return { typed: current, done: false, cancelled: false };
}
