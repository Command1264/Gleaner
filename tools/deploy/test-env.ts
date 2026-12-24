// 測試環境部署（scripts/deploy-test.ts）的純邏輯：檢查憑證檔、擋下正式環境的值、產生 wrangler 設定。
// 不碰檔案、網路或子程序。錯誤訊息只說哪一項有問題，不含值。
import { variantWrangler } from "../variants/variants.ts";
import { DATA_SOURCE_ID } from "./cli.ts";
import { CARDS_SECRET, INBOX_SECRET, parseJsonc } from "./config.ts";

/** 固定名稱：網址不變，webhook 設定一次後重新部署就能沿用。 */
export const TEST_WORKER = "gleaner-test";
export const TEST_SECRETS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID", "NOTION_TOKEN", INBOX_SECRET, CARDS_SECRET];
/** Obsidian 版要求、但測試不用的付費或選用 key："-" 就是不用（src/config.ts 的 cleanEnv）。 */
const UNUSED_KEYS = ["ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY", "GEMINI_API_KEY"];

/** 正式環境的值，只用來比對。 */
export interface Production { botToken: string; dataSources: string[]; accountId: string }

const plainId = (id: string): string => id.replaceAll("-", "").toLowerCase();
/** token 冒號前是 Bot 的 ID：同一個 Bot 換過 token 也認得出來。 */
const botId = (token: string): string => token.split(":")[0].trim();

function fail(message: string): never {
  throw new Error(message);
}

/** 檢查測試憑證與帳戶，回傳要上傳的 secret。任何一項和正式環境相同、或無法比對時都丟錯。 */
export function testSecrets(values: Record<string, string>, accountId: string, production: Production): Record<string, string> {
  const missing = TEST_SECRETS.filter((name) => !values[name]);
  if (missing.length) fail(`測試憑證檔缺少：${missing.join(", ")}`);
  if (!/^\d+:[A-Za-z0-9_-]+$/u.test(values.TELEGRAM_BOT_TOKEN)) fail("TELEGRAM_BOT_TOKEN 格式不對。");
  if (!/^[1-9][0-9]{0,15}$/u.test(values.TELEGRAM_ALLOWED_USER_ID)) fail("TELEGRAM_ALLOWED_USER_ID 不是正整數。");
  for (const name of [INBOX_SECRET, CARDS_SECRET]) if (!DATA_SOURCE_ID.test(values[name])) fail(`${name} 不是 data source ID。`);
  if (!/^[0-9a-f]{32}$/u.test(accountId)) fail("--account 要是測試帳戶的 Cloudflare Account ID（32 位十六進位）。");
  if (!production.botToken || !production.dataSources.length || !production.accountId) {
    fail("讀不到正式環境的 Bot token、資料庫或帳戶 ID，無法確認這些是測試用的值，停止。");
  }
  if (botId(values.TELEGRAM_BOT_TOKEN) === botId(production.botToken)) fail("測試憑證檔填的是正式 Bot，停止。");
  const live = new Set(production.dataSources.map(plainId));
  for (const name of [INBOX_SECRET, CARDS_SECRET]) if (live.has(plainId(values[name]))) fail(`${name} 填的是正式資料庫，停止。`);
  if (accountId === production.accountId) fail("--account 是正式帳戶，停止。");
  const upload: Record<string, string> = {};
  for (const name of TEST_SECRETS) upload[name] = values[name];
  for (const name of UNUSED_KEYS) upload[name] = "-";
  return upload;
}

/** 和部署按鈕的 Obsidian 版相同的設定，只換 Worker 名稱、帳戶與 vault 資料夾。 */
export function testWrangler(wranglerText: string, accountId: string): Record<string, unknown> {
  const wrangler = parseJsonc(variantWrangler(wranglerText, "obsidian")) as Record<string, unknown>;
  return { ...wrangler, name: TEST_WORKER, account_id: accountId,
    vars: { ...(wrangler.vars as Record<string, string>), GLEANER_VAULT_BASE: "Gleaner-test" } };
}

/** wrangler deploy 輸出裡的測試 Worker 網址；沒有時是空字串。 */
export function testWorkerUrl(output: string): string {
  return new RegExp(`https://${TEST_WORKER}\\.[a-z0-9-]+\\.workers\\.dev`, "u").exec(output)?.[0] ?? "";
}

/** 首頁 HTML 轉成純文字，逐行顯示檢查結果（首頁本來就不含任何設定的值）。 */
export function homeText(html: string): string {
  const body = /<body>([\s\S]*)<\/body>/u.exec(html)?.[1] ?? "";
  return body.replace(/<\/(?:h1|h2|p|li)>/gu, "\n").replace(/<[^>]+>/gu, "").split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}

/** Notion「取得資料庫」回應裡唯一的 data source ID；不是剛好一個時回 null。 */
export function singleDataSource(data: unknown): string | null {
  const sources = (data as { data_sources?: ({ id?: unknown } | null)[] } | null)?.data_sources;
  const id = Array.isArray(sources) && sources.length === 1 ? sources[0]?.id : null;
  return typeof id === "string" && DATA_SOURCE_ID.test(id) ? id : null;
}
