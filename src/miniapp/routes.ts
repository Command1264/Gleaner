// 管理畫面（Telegram Mini App，#52）的路由。
//   GET /app            畫面本身（不含任何資料，誰都能打開）
//   GET /app/app.js     打包好的前端（scripts/build-miniapp.ts 產生 bundle.generated.ts）
//   GET /app/app.css
//   GET /app/api/dashboard  資料：標頭 X-Telegram-Init-Data 帶 Telegram.WebApp.initData，驗證是擁有者才回傳
//   POST /app/api/domains   第二版：網域名單的增刪（JSON {action, host}），同樣驗證擁有者。
//   POST /app/api/commands  第三版：動作按鈕（JSON {action}：retry、export、export-delete、backfill），同樣驗證擁有者。
//   POST /app/api/audit     第五版：稽核建議的套用與不套用（JSON {action, batch, n?}），同樣驗證擁有者。
//   POST /app/api/settings  第六版：不用部署就能改的設定（JSON {key, value, test?}；value 是 null 時改回部署設定，
//                           test 時只測試呼叫模型、不改設定），同樣驗證擁有者。
//   GET /app/api/taxonomy   「分類」分頁（#133 第 3 步）：分類樹、Notion 選項用量、卡片張數、改名合併刪除的進度與紀錄、
//                           Notion 不一致的事項，同樣驗證擁有者。
//   POST /app/api/taxonomy  改分類樹（JSON {kind, name, hint|guide, group?, before?}：新增分類或標籤、改說明；
//                           {kind, name, to|into}：改名、合併、刪除，背景逐頁改 Notion（2c）；{kind: "undo", job}：全部復原），同樣驗證擁有者。
//   GET /app/api/agents     「已連線的 Agent」（#133 第 4 步 Q49）：經遠端 MCP 登入的程式；
//   POST /app/api/agents    撤銷一個（JSON {action: "revoke", id}）或取名（JSON {action: "rename", id, name}，
//                           name 空字串時拿掉名稱），同樣驗證擁有者。
//   POST /app/api/vault-key Obsidian 加密密碼（#194）：JSON {password}，這次請求推導金鑰（約 58 ms CPU），VaultDO 核對 R2 後只存金鑰；
//                           同樣驗證擁有者。推導被 Cloudflare 中止或 VaultDO 沒回應時回 vault_key_failed，畫面請使用者再試或改用電腦上的腳本。
//   GET /app/api/progress   第四版：匯出與補讀的進度（畫面在有進行中的項目時定時讀），同樣驗證擁有者。
//     驗證放在自訂標頭、只收 application/json，又不回 CORS 標頭：其他網站的表單或腳本送不出這種請求（瀏覽器會先做 preflight）。
import { ownerId } from "../config.ts";
import { openAiBaseUrl } from "../core/openai-config.ts";
import { changelogSections } from "../core/release-notes.ts";
import { versionLabel } from "../core/status-text.ts";
import { timeZoneFromEnv } from "../core/time.ts";
import { MAX_HINT, MAX_NAME, parseTaxonomyEdit } from "../core/taxonomy.ts";
import { log } from "../log.ts";
import { CHANGELOG } from "../release-notes.ts";
import { released } from "../rpc.ts";
import { verifyInitData } from "./auth.ts";
import { APP_CSS, APP_JS } from "./bundle.generated.ts";
import { MAX_CONNECTION_NAME, listConnections, renameConnection, revokeConnection } from "../mcp/routes.ts";
import { withTimeout } from "../http.ts";
import { deriveVaultKey } from "../vault-crypt.ts";
import { VAULT_KEY_DEPLOY } from "../vault-do.ts";
import { AUDIT_ACTIONS, type AuditAction, PROPOSAL_ACTIONS, SUGGESTION_ACTIONS, COMMAND_ACTIONS, type CommandAction, DOMAIN_ACTIONS, type DomainAction, MAX_VAULT_PASSWORD, type SettingGroup, settingDef,
  type VaultKeyState } from "./types.ts";

export const MINIAPP_PATH = "/app";
export const INIT_DATA_HEADER = "X-Telegram-Init-Data";


type MiniAppEnv = Env & {
  EXA_API_KEY?: string;
  GLEANER_USAGE_TOKEN?: string;
  GLEANER_USAGE_ACCOUNT_ID?: string;
  GEMINI_API_KEY?: string;
  GLEANER_ORGANIZE_MODEL?: string;
};

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/**
 * 畫面本身（#234）：記下產生這一頁的 Worker 版本（meta gleaner-version），前端和資料的版本比對，
 * 不一樣就是 Telegram 快取的舊畫面；前端的網址也帶版本，換版後不會拿到舊的 JS 與 CSS。
 * 版本 ID 只留英數與連字號。
 */
export function pageHtml(versionId: string): string {
  const id = /^[\w-]+$/u.test(versionId) ? versionId : "";
  const v = id ? `?v=${id.slice(0, 8)}` : "";
  return PAGE.replace("<head>", `<head>\n<meta name="gleaner-version" content="${id}">`)
    .replace(`${MINIAPP_PATH}/app.css"`, `${MINIAPP_PATH}/app.css${v}"`).replace(`${MINIAPP_PATH}/app.js"`, `${MINIAPP_PATH}/app.js${v}"`);
}

const PAGE = `<!doctype html>
<html lang="zh-Hant-TW">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Gleaner</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<link rel="stylesheet" href="${MINIAPP_PATH}/app.css">
</head>
<body>
<div id="root"></div>
<script type="module" src="${MINIAPP_PATH}/app.js"></script>
</body>
</html>
`;

const CSP = ["default-src 'none'", "script-src 'self' https://telegram.org", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "img-src 'self' data:", "base-uri 'none'", "form-action 'none'"].join("; ");

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function text(body: string, type: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { headers: { ...SECURITY_HEADERS, "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-cache", ...extra } });
}

const present = (value: unknown): string => (value ? "已設定" : "沒有設定");

/**
 * 目前設定（#52「目前設定」）：版本、部署才能改的設定、選用的金鑰有沒有設定。
 * 管理畫面可以改的設定（自動分類與模型、自動整理、自動稽核、預算、同時處理數、檢查新版本）由 InboxDO 回傳（editable），不在這裡。
 */
export function settingGroups(env: MiniAppEnv, origin = ""): SettingGroup[] {
  const release = changelogSections(CHANGELOG).find((s) => s.version !== null)?.version ?? "--";
  const meta = env.CF_VERSION_METADATA;
  const version = meta?.id ? versionLabel({ id: meta.id, timestamp: meta.timestamp ?? "" }, timeZoneFromEnv(env)) : "--";
  let host = "--";
  try { if (origin) host = new URL(origin).host; } catch { host = "--"; }
  return [
    // 連到哪一個 Worker、跑哪一版（#234）：同一個 Bot 先後接過幾個 Worker 時分得出來。
    { title: "版本", items: [
      { label: "Gleaner", value: release },
      { label: "Worker 網址", value: host },
      { label: "Worker 版本", value: version },
    ] },
    { title: "要重新部署才能改", items: [
      { label: "Obsidian 同步", value: env.VAULT_BUCKET && env.GLEANER_VAULT_BASE ? "開" : "關" },
      { label: "時區", value: env.GLEANER_TIMEZONE || "--" },
    ] },
    { title: "Notion 與金鑰", items: [
      { label: "卡片資料庫", value: present(env.NOTION_CARDS_DATA_SOURCE_ID) },
      { label: "Anthropic API key", value: present(env.ANTHROPIC_API_KEY) },
      { label: "OpenAI 相容服務 API key", value: present(env.OPENAI_API_KEY) },
      { label: "OpenAI 相容服務位址", value: openAiBaseUrl(env.OPENAI_BASE_URL) ?? "--" },
      { label: "YouTube API key", value: present(env.YOUTUBE_API_KEY) },
      { label: "Exa API key", value: present(env.EXA_API_KEY) },
      { label: "Gemini API key", value: present(env.GEMINI_API_KEY) },
      { label: "Cloudflare 官方用量", value: present(env.GLEANER_USAGE_TOKEN && env.GLEANER_USAGE_ACCOUNT_ID) },
    ] },
  ];
}

/** 驗證 initData 是擁有者；不是時回 401 的回應，是時回 null。 */
async function denied(request: Request, env: MiniAppEnv): Promise<Response | null> {
  const result = await verifyInitData(request.headers.get(INIT_DATA_HEADER), env.TELEGRAM_BOT_TOKEN ?? "", ownerId(env),
    Math.floor(Date.now() / 1000));
  if (result.ok) return null;
  log("WARN", "miniapp_denied", { state: result.reason });
  return json({ ok: false, error: result.reason === "expired" ? "expired" : "unauthorized" }, 401);
}

/** 名單動作的請求最多這麼長（網域最長 253 字，留足空間給網址與 JSON）。 */
const MAX_ACTION_BODY = 2048;

/** 讀 JSON 請求本文；不是 JSON、太長或解析失敗時回 null。 */
async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
  const raw = await request.text();
  if (raw.length > MAX_ACTION_BODY) return null;
  try {
    const body: unknown = JSON.parse(raw);
    return body && typeof body === "object" ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** 解析名單動作的請求；格式不對回 null。 */
async function actionBody(request: Request): Promise<{ action: DomainAction; host: string } | null> {
  const body = await jsonBody(request);
  if (!body) return null;
  const { action, host } = body;
  if (typeof action !== "string" || !(DOMAIN_ACTIONS as readonly string[]).includes(action)) return null;
  if (typeof host !== "string" || !host.trim() || host.length > 500) return null;
  return { action: action as DomainAction, host };
}

async function domains(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const body = await actionBody(request);
  if (!body) return json({ ok: false, error: "bad_request" }, 400);
  try {
    const result = released(await env.INBOX.get(env.INBOX.idFromName("inbox")).domainAction(body.action, body.host));
    log("INFO", "miniapp_domain_action", { action: body.action, done: result.done, confirm: result.confirm });
    return json({ ok: true, result });
  } catch (error) {
    log("ERROR", "miniapp_domain_action_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

async function commands(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const action = (await jsonBody(request))?.action;
  if (typeof action !== "string" || !(COMMAND_ACTIONS as readonly string[]).includes(action)) {
    return json({ ok: false, error: "bad_request" }, 400);
  }
  try {
    const result = released(await env.INBOX.get(env.INBOX.idFromName("inbox")).commandAction(action as CommandAction));
    log("INFO", "miniapp_command_action", { action, confirm: result.confirm !== null });
    return json({ ok: true, result });
  } catch (error) {
    log("ERROR", "miniapp_command_action_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 正整數（批次與建議的編號）。 */
const positive = (v: unknown, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;

/** 解析稽核動作的請求：套用可以指定其中一筆（n），不套用只能整批；格式不對回 null。 */
async function auditBody(request: Request): Promise<{ action: AuditAction; batch: number; n: number | null } | null> {
  const body = await jsonBody(request);
  if (!body) return null;
  const { action, batch, n } = body;
  if (typeof action !== "string" || !(AUDIT_ACTIONS as readonly string[]).includes(action)) return null;
  if (!positive(batch, Number.MAX_SAFE_INTEGER)) return null;
  if (n !== undefined && n !== null && (action !== "apply" || !positive(n, 100))) return null;
  return { action: action as AuditAction, batch, n: typeof n === "number" ? n : null };
}

async function audit(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const body = await auditBody(request);
  if (!body) return json({ ok: false, error: "bad_request" }, 400);
  try {
    const result = released(await env.INBOX.get(env.INBOX.idFromName("inbox")).auditAction(body.action, body.batch, body.n));
    log("INFO", "miniapp_audit_action", { action: body.action, one: body.n !== null, done: result.done });
    return json({ ok: true, result });
  } catch (error) {
    log("ERROR", "miniapp_audit_action_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 解析改設定的請求：key 要是可改的設定，value 是字串或 null（改回部署設定）；格式不對回 null。值的範圍由 InboxDO 檢查。 */
async function settingBody(request: Request): Promise<{ key: string; value: string | null; test: boolean } | null> {
  const body = await jsonBody(request);
  if (!body) return null;
  const { key, value, test } = body;
  if (typeof key !== "string" || !settingDef(key)) return null;
  // 模型清單最多 5 個模型，300 字很夠。
  if (value !== null && (typeof value !== "string" || value.length > 300)) return null;
  if (test !== undefined && typeof test !== "boolean") return null;
  return { key, value, test: test === true };
}

async function settings(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const body = await settingBody(request);
  if (!body) return json({ ok: false, error: "bad_request" }, 400);
  try {
    const result = released(await env.INBOX.get(env.INBOX.idFromName("inbox")).settingAction(body.key, body.value, body.test));
    log("INFO", "miniapp_setting_action", { key: body.key, reset: body.value === null, test: body.test, done: result.done });
    return json({ ok: true, result });
  } catch (error) {
    log("ERROR", "miniapp_setting_action_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 分類樹（#133 第 2b 步）：GET 讀「分類」分頁的資料（第 3 步）；POST 改一項。 */
async function taxonomy(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const inbox = env.INBOX.get(env.INBOX.idFromName("inbox"));
  try {
    if (request.method === "GET") {
      return json({ ok: true, page: released(await inbox.taxonomyPage(new URL(request.url).origin)) });
    }
    const body = await jsonBody(request);
    // 全部復原（#133 第 2c 步）：job 是改名、合併、刪除的編號。
    const undo = body as { kind?: unknown; job?: unknown } | null;
    if (undo?.kind === "undo") {
      if (!Number.isSafeInteger(undo.job) || (undo.job as number) < 1) return json({ ok: false, error: "bad_request" }, 400);
      const result = released(await inbox.taxonomyUndo(undo.job as number));
      log("INFO", "miniapp_taxonomy_undo", { done: result.done });
      return json({ ok: true, result });
    }
    // 自動建議（#133 第 5 步 Q43）：新增（可以改名稱與說明）、合併、取消。
    const suggestion = body as { kind?: unknown; id?: unknown; action?: unknown; name?: unknown; hint?: unknown } | null;
    if (suggestion?.kind === "suggestion") {
      const action = SUGGESTION_ACTIONS.find((a) => a === suggestion.action);
      const optional = (v: unknown, max: number): v is string | undefined => v === undefined || (typeof v === "string" && v.length <= max);
      if (!action || !Number.isSafeInteger(suggestion.id) || (suggestion.id as number) < 1
        || !optional(suggestion.name, MAX_NAME) || !optional(suggestion.hint, MAX_HINT)) return json({ ok: false, error: "bad_request" }, 400);
      const edits = { ...(typeof suggestion.name === "string" ? { name: suggestion.name } : {}),
        ...(typeof suggestion.hint === "string" ? { hint: suggestion.hint } : {}) };
      const result = released(await inbox.suggestionAction(suggestion.id as number, action, edits));
      log("INFO", "miniapp_suggestion_action", { done: result.done });
      return json({ ok: true, result });
    }
    // 本機 Agent 的提案（#133 第 4 步 Q48）：同意或拒絕。
    const proposal = body as { kind?: unknown; id?: unknown; action?: unknown } | null;
    if (proposal?.kind === "proposal") {
      const action = PROPOSAL_ACTIONS.find((a) => a === proposal.action);
      if (!action || !Number.isSafeInteger(proposal.id) || (proposal.id as number) < 1) return json({ ok: false, error: "bad_request" }, 400);
      const result = released(await inbox.proposalAction(proposal.id as number, action));
      log("INFO", "miniapp_proposal_action", { action, done: result.done });
      return json({ ok: true, result });
    }
    const edit = parseTaxonomyEdit(body);
    if (!edit) return json({ ok: false, error: "bad_request" }, 400);
    const result = released(await inbox.taxonomyAction(edit, "admin"));
    log("INFO", "miniapp_taxonomy_action", { kind: edit.kind, done: result.done });
    return json({ ok: true, result });
  } catch (error) {
    log("ERROR", "miniapp_taxonomy_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 已連線的 Agent（#133 第 4 步 Q49）：GET 列出；POST 撤銷一個或取名。 */
async function agents(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const origin = new URL(request.url).origin;
  try {
    if (request.method === "POST") {
      const body = await jsonBody(request);
      const id = body?.id;
      if (typeof id !== "string" || !id || id.length > 200) return json({ ok: false, error: "bad_request" }, 400);
      if (body?.action === "revoke") {
        await revokeConnection(env, origin, id);
      } else if (body?.action === "rename") {
        // 名稱整理後最多 MAX_CONNECTION_NAME 字；這裡只擋明顯過長的請求。
        if (typeof body.name !== "string" || body.name.length > MAX_CONNECTION_NAME * 4) return json({ ok: false, error: "bad_request" }, 400);
        if (!await renameConnection(env, origin, id, body.name)) return json({ ok: false, error: "not_found" }, 404);
      } else {
        return json({ ok: false, error: "bad_request" }, 400);
      }
    }
    return json({ ok: true, ...await listConnections(env, origin) });
  } catch (error) {
    log("ERROR", "miniapp_agents_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 管理畫面等 VaultDO 最多多久（毫秒）；readVaultKeyState 的 ms 參數給測試縮短。 */
const VAULT_TIMEOUT_MS = 5_000;

/** Obsidian 加密密碼（#194）：密碼只用來推導金鑰，不寫進記錄、不傳給 VaultDO。 */
async function vaultKey(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  const password = (await jsonBody(request))?.password;
  if (typeof password !== "string" || !password || password.length > MAX_VAULT_PASSWORD) return json({ ok: false, error: "bad_request" }, 400);
  if (env.GLEANER_VAULT_KEY) return json({ ok: true, result: { done: false, message: VAULT_KEY_DEPLOY } });
  if (!env.VAULT) return json({ ok: false, error: "unavailable" }, 502);
  try {
    // 推導放在這次請求（一般 Worker），和 2026-11-30 實測 scrypt 58 ms CPU 的情況相同；密碼不傳給 VaultDO。
    const key = await deriveVaultKey(password);
    const result = released(await withTimeout(env.VAULT.get(env.VAULT.idFromName("vault")).setVaultKey(key), VAULT_TIMEOUT_MS, "vault_timeout"));
    log("INFO", "miniapp_vault_key", { done: result.done });
    return json({ ok: true, result });
  } catch (error) {
    // 推導被 Cloudflare 的 CPU 上限中止、或 VaultDO 沒回應：結果一律是「沒有設定」（金鑰只在推導與核對都完成後才存）。
    log("ERROR", "miniapp_vault_key_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "vault_key_failed" }, 502);
  }
}

async function progress(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  try {
    return json({ ok: true, progress: released(await env.INBOX.get(env.INBOX.idFromName("inbox")).progress()) });
  } catch (error) {
    log("ERROR", "miniapp_progress_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/**
 * 「Obsidian 加密密碼」卡片的狀態：沒有 Obsidian 同步或 VaultDO 沒有回應時回 null（畫面不顯示這張卡片），不擋其他資料。
 * 部署設定有金鑰時直接回 deploy，不叫 VaultDO（既有部署打開管理畫面的路徑不變）。
 */
export async function readVaultKeyState(env: MiniAppEnv, ms = VAULT_TIMEOUT_MS): Promise<VaultKeyState | null> {
  // 沒有綁定 R2（基本版、完整版）就沒有 Obsidian 同步，不必叫醒 VaultDO。
  if (!env.VAULT || !env.VAULT_BUCKET) return null;
  if (env.GLEANER_VAULT_KEY) return { source: "deploy", bucket: Boolean(env.GLEANER_VAULT_BASE) };
  try {
    return released(await withTimeout(env.VAULT.get(env.VAULT.idFromName("vault")).vaultKeyState(), ms, "vault_timeout"));
  } catch (error) {
    log("WARN", "miniapp_vault_key_state_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return null;
  }
}

async function dashboard(request: Request, env: MiniAppEnv): Promise<Response> {
  const refused = await denied(request, env);
  if (refused) return refused;
  try {
    const [data, vaultKeyState] = await Promise.all([released(await env.INBOX.get(env.INBOX.idFromName("inbox")).dashboard()),
      readVaultKeyState(env)]);
    return json({ ok: true, data: { ...data, settings: settingGroups(env, new URL(request.url).origin), vaultKey: vaultKeyState,
      workerVersion: env.CF_VERSION_METADATA?.id ?? "" } });
  } catch (error) {
    log("ERROR", "miniapp_dashboard_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 管理畫面的請求；不是這裡的路徑回 null。 */
export async function handleMiniApp(request: Request, env: MiniAppEnv, url: URL): Promise<Response | null> {
  if (url.pathname !== MINIAPP_PATH && !url.pathname.startsWith(`${MINIAPP_PATH}/`)) return null;
  if (url.pathname === `${MINIAPP_PATH}/api/domains`) {
    return request.method === "POST" ? domains(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (url.pathname === `${MINIAPP_PATH}/api/audit`) {
    return request.method === "POST" ? audit(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (url.pathname === `${MINIAPP_PATH}/api/settings`) {
    return request.method === "POST" ? settings(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (url.pathname === `${MINIAPP_PATH}/api/taxonomy`) {
    return request.method === "GET" || request.method === "POST" ? taxonomy(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (url.pathname === `${MINIAPP_PATH}/api/agents`) {
    return request.method === "GET" || request.method === "POST" ? agents(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (url.pathname === `${MINIAPP_PATH}/api/vault-key`) {
    return request.method === "POST" ? vaultKey(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (url.pathname === `${MINIAPP_PATH}/api/commands`) {
    return request.method === "POST" ? commands(request, env) : json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  switch (url.pathname) {
    case MINIAPP_PATH:
      return text(pageHtml(env.CF_VERSION_METADATA?.id ?? ""), "text/html", { "content-security-policy": CSP });
    case `${MINIAPP_PATH}/app.js`:
      return text(APP_JS, "text/javascript");
    case `${MINIAPP_PATH}/app.css`:
      return text(APP_CSS, "text/css");
    case `${MINIAPP_PATH}/api/dashboard`:
      return dashboard(request, env);
    case `${MINIAPP_PATH}/api/progress`:
      return progress(request, env);
    default:
      return json({ ok: false, error: "not_found" }, 404);
  }
}
