// 遠端 MCP 的 Worker 端（#133 第 4 步，2026-12-11 使用者同意 Q45～Q50）：
//   POST /mcp                 MCP（要 OAuth 的 access token）；工具見 core/agent-tools.ts，協定見 core/mcp.ts
//   GET  /authorize           登入頁：Bot 在 Telegram 傳「允許」「拒絕」，頁面等使用者按（Q46）
//   POST /authorize           登入頁送出：已允許才完成登入、轉回程式（拒絕時轉回 access_denied）
//   POST /authorize/status    登入頁查狀態（JSON {login}）
//   /oauth/token、/oauth/register、/.well-known/oauth-*：交給 @cloudflare/workers-oauth-provider（Q47）
// OAuth 的資料（client、grant、token 的雜湊）存在 KV（OAUTH_KV）；沒有綁定時這些路徑回 503，其他功能照常。
// 存取權 1 小時、自動更新；連續 30 天沒用就要重新登入（Q49）。使用者只有一位，userId 固定是 OWNER。
import { AuthorizationError, CimdFetchError, type GrantSummary, OAuthProvider, type OAuthProviderOptions, getOAuthApi }
  from "@cloudflare/workers-oauth-provider";
import { type AgentBackend, agentServer } from "../core/agent-tools.ts";
import { handleMcp } from "../core/mcp.ts";
import { OWNER, grantIdOf, grantKey, grantTag } from "../core/mcp-grant.ts";
import { changelogSections } from "../core/release-notes.ts";
import { log } from "../log.ts";
import { CHANGELOG } from "../release-notes.ts";
import { released } from "../rpc.ts";
import type { AgentConnection } from "../miniapp/types.ts";

export const MCP_PATH = "/mcp";
const AUTHORIZE_PATH = "/authorize";
const STATUS_PATH = "/authorize/status";
export { OWNER };
const TOKEN_PATH = "/oauth/token";
const HOUR = 3600;
const DAYS_30 = 30 * 24 * HOUR;

type McpEnv = Env & { OAUTH_KV?: KVNamespace };
/** 登入時存進 grant 的資料（加密存在 KV），每次呼叫 MCP 時拿得到。 */
interface AuthProps { client: string }

const inbox = (env: McpEnv) => env.INBOX.get(env.INBOX.idFromName("inbox"));

const isMcpPath = (path: string): boolean => path === MCP_PATH || path.startsWith(`${MCP_PATH}/`) || path === AUTHORIZE_PATH
  || path === STATUS_PATH || path.startsWith("/oauth/") || path.startsWith("/.well-known/oauth-");

const escape = (value: string): string => value.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);

const releaseVersion = (): string => changelogSections(CHANGELOG).find((s) => s.version !== null)?.version ?? "0.0.0";

/** 工具背後的資料：都問 InboxDO。 */
function backend(env: McpEnv): AgentBackend {
  return {
    taxonomy: async () => released(await inbox(env).agentTaxonomy()),
    cards: async (field, name, limit, offset) => released(await inbox(env).agentCards(field, name, limit, offset)),
    propose: async (edit, reason, client) => released(await inbox(env).agentPropose(edit, reason, client)),
    proposal: async (id) => released(await inbox(env).agentProposal(id)),
    reread: async (page, from) => released(await inbox(env).agentReread(page, from)),
    clearUndo: async (ref, reason, client) => released(await inbox(env).agentClearUndo(ref, reason, client)),
    find: async (query, limit) => released(await inbox(env).agentFind(query, limit)),
    card: async (page) => released(await inbox(env).agentCard(page)),
    status: async () => released(await inbox(env).agentStatus()),
  };
}

/** MCP 端點（token 已驗證）。 */
const mcpHandler = {
  async fetch(request: Request, env: McpEnv, ctx: ExecutionContext & { props?: AuthProps }): Promise<Response> {
    const origin = new URL(request.url).origin;
    const body = request.method === "POST" ? await request.text() : "";
    const client = typeof ctx.props?.client === "string" ? ctx.props.client : "";
    try {
      const out = await handleMcp({ method: request.method, header: (n) => request.headers.get(n), body, selfOrigin: origin },
        agentServer(backend(env), client, releaseVersion()));
      const headers = new Headers({ "cache-control": "no-store", ...out.headers });
      if (out.body === null) return new Response(null, { status: out.status, headers });
      headers.set("content-type", "application/json; charset=utf-8");
      return new Response(JSON.stringify(out.body), { status: out.status, headers });
    } catch (error) {
      log("ERROR", "mcp_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }, { status: 500 });
    }
  },
};

// ── 登入頁 ─────────────────────────────────────────────

const PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer" };

function page(title: string, body: string, nonce: string | null = null, extra?: Headers): Response {
  const headers = new Headers(extra);
  for (const [k, v] of Object.entries(PAGE_HEADERS)) headers.set(k, v);
  headers.set("content-security-policy", ["default-src 'none'", "style-src 'unsafe-inline'", "connect-src 'self'",
    `script-src ${nonce ? `'nonce-${nonce}'` : "'none'"}`, "base-uri 'none'", "frame-ancestors 'none'"].join("; "));
  const html = `<!doctype html>
<html lang="zh-Hant-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.6}
.code{font-size:2.4rem;letter-spacing:.3rem;font-weight:700}.warn{background:#fff4e0;padding:.6rem .8rem;border-radius:.4rem}
button{font-size:1rem;padding:.4rem 1rem}</style></head><body>${body}</body></html>`;
  return new Response(html, { status: 200, headers });
}

const errorPage = (message: string, status = 400): Response => {
  const res = page("無法登入 Gleaner", `<h1>無法登入 Gleaner</h1><p>${escape(message)}</p><p>請回到程式重新登入。</p>`);
  return new Response(res.body, { status, headers: res.headers });
};

/** GET /authorize：記下這次登入、傳 Telegram 訊息，顯示代碼並等使用者按「允許」。 */
async function showLogin(request: Request, env: McpEnv, oauth: ReturnType<typeof getOAuthApi>): Promise<Response> {
  const auth = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(auth);
  const started = released(await inbox(env).mcpStartLogin({ client: details.clientName, host: details.redirectHost,
    loopback: details.redirectIsLoopback }));
  if (!started.ok) return errorPage(started.error, 503);
  const consent = await oauth.beginConsent(auth);
  const nonce = crypto.randomUUID().replace(/-/gu, "");
  const body = `<h1>連線 Gleaner</h1>
<p><strong>${escape(details.clientName)}</strong> 要求讀取 Gleaner 的分類樹和卡片標題，並提出修改（修改要再經妳同意）。
${details.clientDomain ? `發布者：<strong>${escape(details.clientDomain)}</strong>。` : "這個名稱是程式自己填的，沒有經過驗證。"}</p>
<p>存取權會送到：<strong>${escape(details.redirectHost)}</strong></p>
${details.redirectIsLoopback ? "<p class=\"warn\">存取權會送到妳電腦上的程式。只有在妳剛剛自己從程式開始登入時才繼續。</p>" : ""}
<p>這次登入的代碼：</p><p class="code">${escape(started.code)}</p>
<p id="status">Bot 已在 Telegram 傳了一則訊息。確認訊息上的代碼也是 ${escape(started.code)}，再按「允許」。這個頁面會自動完成登入（10 分鐘內有效）。</p>
<form id="go" method="post">
<input type="hidden" name="handle" value="${escape(consent.handle)}">
<input type="hidden" name="login" value="${escape(started.secret)}">
<button id="done" name="decision" value="continue">我已經在 Telegram 按了</button>
</form>
<script nonce="${nonce}">
const form = document.getElementById("go"), status = document.getElementById("status");
const login = form.elements.login.value;
async function poll() {
  try {
    const res = await fetch("${STATUS_PATH}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login }) });
    const { state } = await res.json();
    if (state === "allowed" || state === "denied") { status.textContent = state === "allowed" ? "已允許，正在完成登入…" : "已拒絕，正在回到程式…"; form.submit(); return; }
    if (state === "expired" || state === "failed") { status.textContent = "這次登入已經過期，請回到程式重新登入。"; return; }
  } catch { /* 網路不穩：下次再查 */ }
  setTimeout(poll, 2000);
}
setTimeout(poll, 2000);
</script>`;
  return page("連線 Gleaner", body, nonce, consent.headers);
}

/** POST /authorize：使用者在 Telegram 允許了才完成登入；拒絕時轉回程式；還沒按時再顯示一次說明。 */
async function submitLogin(request: Request, env: McpEnv, oauth: ReturnType<typeof getOAuthApi>): Promise<Response> {
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  const login = String(form.get("login") ?? "");
  if (!handle || !login || login.length > 100) return errorPage("登入資料不完整。");
  const state = released(await inbox(env).mcpLoginStatus(login));
  if (state === "denied") {
    const denied = await oauth.denyConsent(request, handle, { description: "使用者在 Telegram 拒絕了這次連線" });
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (state === "pending") {
    return errorPage("還沒有在 Telegram 按「允許」。請回到上一頁，按了之後再繼續。", 409);
  }
  if (state !== "allowed") return errorPage("這次登入已經過期或用過了。");
  const client = released(await inbox(env).mcpFinishLogin(login));
  if (client === null) return errorPage("這次登入已經過期或用過了。");
  const approved = await oauth.approveConsent(request, handle, { scope: [] });
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: OWNER,
    metadata: { client },
    scope: approved.request.scope,
    props: { client } satisfies AuthProps,
  });
  approved.headers.set("location", redirectTo);
  log("INFO", "mcp_login_completed", { grant: grantTag(grantIdOf(new URL(redirectTo).searchParams.get("code"))) });
  return new Response(null, { status: 302, headers: approved.headers });
}

/** POST /authorize/status：登入頁查狀態。 */
async function loginStatus(request: Request, env: McpEnv): Promise<Response> {
  let login: unknown;
  try {
    login = ((await request.json()) as { login?: unknown }).login;
  } catch {
    login = null;
  }
  if (typeof login !== "string" || !login || login.length > 100) return Response.json({ state: "expired" }, { status: 400 });
  const state = released(await inbox(env).mcpLoginStatus(login));
  return Response.json({ state: state === "used" ? "expired" : state }, { headers: { "cache-control": "no-store" } });
}

/** 登入頁與其他不用 token 的路徑（OAuth 的標準端點由函式庫處理，不會到這裡）。 */
const defaultHandler = {
  async fetch(request: Request, env: McpEnv): Promise<Response> {
    const url = new URL(request.url);
    // OAuthProvider 把 OAuth 的輔助函式放在 env.OAUTH_PROVIDER 交給 defaultHandler。
    const oauth = (env as McpEnv & { OAUTH_PROVIDER: ReturnType<typeof getOAuthApi> }).OAUTH_PROVIDER;
    try {
      if (url.pathname === STATUS_PATH && request.method === "POST") return await loginStatus(request, env);
      if (url.pathname === AUTHORIZE_PATH && request.method === "GET") return await showLogin(request, env, oauth);
      if (url.pathname === AUTHORIZE_PATH && request.method === "POST") return await submitLogin(request, env, oauth);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError) return errorPage(`${error.description}`);
      if (error instanceof CimdFetchError) return errorPage("無法確認這個程式的資料。");
      throw error;
    }
    return new Response("Not found", { status: 404 });
  },
};

function options(origin: string): OAuthProviderOptions<McpEnv> {
  return {
    apiRoute: MCP_PATH,
    apiHandler: mcpHandler as never,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: "/oauth/register",
    resourceMetadata: { resource: `${origin}${MCP_PATH}`, authorization_servers: [origin] },
    accessTokenTTL: HOUR,
    refreshTokenTTL: DAYS_30,
    refreshTokenIdleTTL: DAYS_30,
  };
}

/** 遠端 MCP 與 OAuth 的請求；不是這裡的路徑回 null。 */
export async function handleMcpRoutes(request: Request, env: McpEnv, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  if (!isMcpPath(url.pathname)) return null;
  if (!env.OAUTH_KV) return new Response("Gleaner MCP is not set up (no OAUTH_KV binding).", { status: 503 });
  const provider = new OAuthProvider<McpEnv>(options(url.origin));
  if (url.pathname === TOKEN_PATH && request.method === "POST") return tokenRequest(request, env, ctx, provider);
  return provider.fetch(request, env, ctx);
}

/** token 端點的欄位（表單或 JSON）；只取字串，讀不懂時是空的。 */
async function tokenFields(request: Request): Promise<Record<string, string>> {
  const text = await request.text().catch(() => "");
  const out: Record<string, string> = {};
  if ((request.headers.get("content-type") ?? "").includes("json")) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(text) as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
    } catch { /* 讀不懂就當成沒有欄位，交給 OAuth 套件回錯誤 */ }
    return out;
  }
  for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  return out;
}

/**
 * POST /oauth/token：交給 OAuth 套件，另外記診斷 log（種類、結果、授權代號；不記 token），
 * 換 token 成功時請 InboxDO 約 2 分鐘後檢查這筆授權有沒有存好（core/mcp-grant.ts）。
 */
async function tokenRequest(request: Request, env: McpEnv, ctx: ExecutionContext, provider: OAuthProvider<McpEnv>): Promise<Response> {
  const fields = await tokenFields(request.clone());
  const response = await provider.fetch(request, env, ctx);
  // 沒有 grant_type、帶 token 的是撤銷（RFC 7009，OAuth 套件用同一個端點）。
  const kind = fields.grant_type ? fields.grant_type.slice(0, 40) : fields.token ? "revocation" : "unknown";
  let grant = grantIdOf(fields.code ?? fields.refresh_token ?? fields.token);
  const warn = (error: unknown): void =>
    log("WARN", "mcp_grant_check_schedule_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
  if (kind === "revocation" && response.status === 200 && grant) {
    ctx.waitUntil(inbox(env).mcpGrantRevoked(grant).then(() => undefined, warn));
  }
  if (kind === "authorization_code" && response.status === 200) {
    const body = await response.clone().json().catch(() => null) as { access_token?: unknown } | null;
    grant = grantIdOf(body?.access_token) ?? grant;
    if (grant) {
      const id = grant;
      ctx.waitUntil(inbox(env).mcpGrantIssued(id).then(() => undefined, warn));
    }
  }
  log("INFO", "oauth_token", { kind, status: response.status, grant: grantTag(grant) });
  return response;
}

// ── 管理畫面「已連線的 Agent」（Q49） ─────────────────────────────

/** 使用者替連線取的名稱最多幾個字元。 */
export const MAX_CONNECTION_NAME = 40;
/**
 * 使用者替連線取的名稱（例如「桌機的 Claude Code」）：每個程式自己報的名稱都一樣時，用它分辨哪台電腦。
 * 存在 OAUTH_KV，鍵和 OAuth 套件的 client:、grant:、token: 等前綴分開；撤銷時一起刪。
 */
const nameKey = (grantId: string): string => `gleaner-agent-name:${grantId}`;

/** 名稱整理：空白與控制字元合成一個空格，最多 MAX_CONNECTION_NAME 字。 */
export const cleanConnectionName = (name: string): string =>
  name.replace(/[\s\u0000-\u001f]+/gu, " ").trim().slice(0, MAX_CONNECTION_NAME).trim();

async function listGrants(env: McpEnv, origin: string): Promise<GrantSummary[]> {
  const api = getOAuthApi(options(origin), env);
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listUserGrants(OWNER, cursor ? { cursor } : {});
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor && grants.length < 200);
  return grants;
}

/** 列出已連線的程式；沒有 KV 時 enabled 是 false。 */
export async function listConnections(env: McpEnv, origin: string): Promise<{ enabled: boolean; connections: AgentConnection[] }> {
  const kv = env.OAUTH_KV;
  if (!kv) return { enabled: false, connections: [] };
  const api = getOAuthApi(options(origin), env);
  const grants = await listGrants(env, origin);
  const connections = await Promise.all(grants.map(async (g) => {
    const named = typeof g.metadata?.client === "string" ? g.metadata.client as string : null;
    const client = named ?? (await api.lookupClient(g.clientId).catch(() => null))?.clientName ?? g.clientId;
    const name = await kv.get(nameKey(g.id));
    return { id: g.id, client, name: name || null, createdAt: g.createdAt, expiresAt: g.expiresAt ?? null };
  }));
  return { enabled: true, connections: connections.sort((a, b) => b.createdAt - a.createdAt) };
}

/** 撤銷一個連線（之後那個程式要重新登入）。 */
export async function revokeConnection(env: McpEnv, origin: string, id: string): Promise<boolean> {
  if (!env.OAUTH_KV) return false;
  await getOAuthApi(options(origin), env).revokeGrant(id, OWNER);
  await env.OAUTH_KV.delete(nameKey(id));
  // 撤銷已經完成；拿掉待檢查的那筆失敗時只記 log（最壞是 2 分鐘後多一則請重新登入的通知）。
  await inbox(env).mcpGrantRevoked(id).catch((error: unknown) =>
    log("WARN", "mcp_grant_check_drop_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) }));
  log("INFO", "mcp_connection_revoked", {});
  return true;
}

/** 替連線取名；名稱是空的時拿掉，改回顯示程式自己報的名稱。找不到這個連線時回 false。 */
export async function renameConnection(env: McpEnv, origin: string, id: string, name: string): Promise<boolean> {
  if (!env.OAUTH_KV) return false;
  // 直接讀這筆授權：清單（KV list）剛登入時可能還沒列出來（最多約 1 分鐘）。
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id) || (await env.OAUTH_KV.get(grantKey(id))) === null) return false;
  const cleaned = cleanConnectionName(name);
  if (cleaned) await env.OAUTH_KV.put(nameKey(id), cleaned);
  else await env.OAUTH_KV.delete(nameKey(id));
  log("INFO", "mcp_connection_renamed", { named: Boolean(cleaned) });
  return true;
}
