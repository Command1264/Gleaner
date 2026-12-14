// 遠端 MCP 的協定處理（#133 第 4 步，2026-12-11 使用者同意 Q45～Q50）：自己寫的精簡版，只有工具（tools）。
// 無狀態（每個請求自己帶齊資訊），同時支援 2026-07-28 與舊版用 initialize 的客戶端（Claude Code 先用哪一版文件沒寫）。
// 規格（2026-12-11 查證）：
//   https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http.md
//   https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning.md
//   https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle.md
// 這裡只處理協定（純函式，不碰網路與儲存）；工具的內容在 core/agent-tools.ts，Worker 端在 mcp/routes.ts。

/** 2026-07-28 起每個請求自己帶版本與能力（_meta），沒有 initialize。 */
export const MODERN_VERSION = "2026-07-28";
/** 舊版（用 initialize 協商）：照客戶端要的回，不認得時回最新的舊版。 */
export const LEGACY_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const SUPPORTED_VERSIONS: readonly string[] = [MODERN_VERSION, ...LEGACY_VERSIONS];

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** JSON-RPC 錯誤碼。 */
export const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
} as const;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** 工具執行的結果：text 給模型讀，data 是同樣內容的結構化版本。 */
export interface ToolOutput { text: string; data?: Record<string, unknown> }

/** 工具用法錯誤（參數不對、找不到、使用者還沒同意等）：回 isError 的結果，讓模型看得到原因。 */
export class ToolError extends Error {}

export interface McpServer {
  info: { name: string; version: string };
  instructions: string;
  tools: readonly McpTool[];
  /** 執行工具；name 已確認在 tools 裡。用法錯誤丟 ToolError，其他例外當成伺服器錯誤。 */
  call(name: string, args: Record<string, unknown>): Promise<ToolOutput>;
}

/** 一個 HTTP 請求裡和 MCP 有關的部分（Worker 端轉過來）。 */
export interface McpHttpRequest {
  method: string;
  /** 小寫的標頭名稱。 */
  header(name: string): string | null;
  body: string;
  /** 這個 Worker 的 origin：瀏覽器送來的 Origin 不是它就拒絕（防 DNS rebinding）。 */
  selfOrigin: string;
}

export interface McpHttpResponse { status: number; body: unknown | null; headers?: Record<string, string> }

/** 一次請求最多這麼長（工具參數都很短）。 */
export const MAX_MCP_BODY = 16 * 1024;

const error = (status: number, id: unknown, code: number, message: string, data?: unknown): McpHttpResponse =>
  ({ status, body: { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } } });

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** 處理一個 MCP 的 HTTP 請求（已經過 OAuth 驗證）。 */
export async function handleMcp(req: McpHttpRequest, server: McpServer): Promise<McpHttpResponse> {
  // 無狀態：不提供 GET 的事件串流，也沒有 session 可以 DELETE。
  if (req.method !== "POST") return { status: 405, body: null, headers: { allow: "POST" } };
  const origin = req.header("origin");
  if (origin && origin !== req.selfOrigin) return error(403, null, RPC.invalidRequest, "Origin not allowed");
  if (req.body.length > MAX_MCP_BODY) return error(413, null, RPC.invalidRequest, "Request too large");
  let msg: unknown;
  try {
    msg = JSON.parse(req.body);
  } catch {
    return error(400, null, RPC.parse, "Parse error");
  }
  if (!isObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return error(400, isObject(msg) ? msg.id : null, RPC.invalidRequest, "Invalid request");
  }
  const { method, id } = msg;
  const params = isObject(msg.params) ? msg.params : {};
  // 通知（沒有 id）：收下，不回內容。
  if (id === undefined) return { status: 202, body: null };

  const headerVersion = req.header("mcp-protocol-version");
  if (method === "initialize") return { status: 200, body: { jsonrpc: "2.0", id, result: initializeResult(params, server) } };
  if (headerVersion !== null && !SUPPORTED_VERSIONS.includes(headerVersion)) {
    return error(400, id, RPC.unsupportedVersion, "Unsupported protocol version",
      { supported: SUPPORTED_VERSIONS, requested: headerVersion });
  }
  const meta = isObject(params._meta) ? params._meta : {};
  const modern = headerVersion === MODERN_VERSION || META_VERSION in meta;
  if (modern) {
    const problem = modernProblem(req, method, params, meta);
    if (problem) return error(400, id, problem.code, problem.message);
  }
  const ok = (result: Record<string, unknown>): McpHttpResponse => ({ status: 200, body: { jsonrpc: "2.0", id,
    result: modern ? { resultType: "complete", ...result, _meta: { [META_SERVER_INFO]: server.info } } : result } });

  switch (method) {
    case "server/discover":
      return ok({ supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, instructions: server.instructions });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: server.tools });
    case "tools/call": {
      const name = params.name;
      const tool = typeof name === "string" ? server.tools.find((t) => t.name === name) : undefined;
      if (!tool) return error(modern ? 400 : 200, id, RPC.invalidParams, `Unknown tool: ${String(name).slice(0, 60)}`);
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isObject(args)) return error(modern ? 400 : 200, id, RPC.invalidParams, "arguments must be an object");
      try {
        const out = await server.call(tool.name, args);
        return ok({ content: [{ type: "text", text: out.text }], ...(out.data ? { structuredContent: out.data } : {}), isError: false });
      } catch (e) {
        if (e instanceof ToolError) return ok({ content: [{ type: "text", text: e.message }], isError: true });
        throw e;
      }
    }
    default:
      return error(modern ? 404 : 200, id, RPC.methodNotFound, "Method not found");
  }
}

/** 舊版的 initialize：照客戶端要的版本回（不認得時回最新的舊版）。 */
function initializeResult(params: Record<string, unknown>, server: McpServer): Record<string, unknown> {
  const wanted = params.protocolVersion;
  const protocolVersion = typeof wanted === "string" && LEGACY_VERSIONS.includes(wanted) ? wanted : LEGACY_VERSIONS[0];
  return { protocolVersion, capabilities: { tools: {} }, serverInfo: server.info, instructions: server.instructions };
}

/** 2026-07-28 的檢查：標頭要和本文一致，_meta 要有版本與能力。 */
function modernProblem(req: McpHttpRequest, method: string, params: Record<string, unknown>, meta: Record<string, unknown>):
  { code: number; message: string } | null {
  const headerVersion = req.header("mcp-protocol-version");
  if (headerVersion !== MODERN_VERSION || meta[META_VERSION] !== MODERN_VERSION) {
    return { code: RPC.headerMismatch, message: "MCP-Protocol-Version does not match _meta" };
  }
  if (req.header("mcp-method") !== method) return { code: RPC.headerMismatch, message: "Mcp-Method does not match the body" };
  if (method === "tools/call" && req.header("mcp-name") !== params.name) {
    return { code: RPC.headerMismatch, message: "Mcp-Name does not match the body" };
  }
  if (!isObject(meta[META_CAPABILITIES])) return { code: RPC.invalidParams, message: "Missing client capabilities in _meta" };
  return null;
}
