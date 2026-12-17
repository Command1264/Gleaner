// 設定精靈（#51）的唯讀驗證：只呼叫不改任何東西的 API（Telegram getMe、Notion 讀資料庫、Anthropic 列模型、YouTube 讀一部影片）。
// 只有 Exa 沒有免費的驗證方式：讀一頁內容約 US$0.001，精靈先問使用者同意才呼叫 checkExa（2026-12-07 使用者決定）。
// 不呼叫 setWebhook、getUpdates（AGENTS.md：正式 Bot 不能動；getUpdates 也會和 webhook 或舊的輪詢衝突）。
// 回傳的說明只有原因代碼與公開資訊，不含 token。
import { type FieldProblem, type Fields, NOTION_VERSION, fieldProblems } from "../../src/core/notion-schema.ts";

export type Check = { ok: boolean; detail: string };
export type NotionCheck = { ok: true; source: string; problems: FieldProblem[] } | { ok: false; detail: string };

const HEX32 = /([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})/iu;

/** 從 ID 或 Notion 網址取出 32 位十六進位的 ID，轉成帶連字號的格式；找不到時是 null。 */
export function notionId(text: string): string | null {
  const m = HEX32.exec(text.trim());
  return m ? m.slice(1, 6).join("-").toLowerCase() : null;
}

async function getJson(fetcher: typeof fetch, url: string, headers: Record<string, string> = {}):
  Promise<{ status: number; body: Record<string, unknown> } | null> {
  try {
    const response = await fetcher(url, { method: "GET", headers });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, body: body && typeof body === "object" ? body : {} };
  } catch {
    return null;
  }
}

/** 401／403 → unauthorized，404 → not_found，其他 → http_<狀態碼>；連不上 → network。 */
function reason(result: { status: number } | null): string {
  if (!result) return "network";
  if (result.status === 401 || result.status === 403) return "unauthorized";
  if (result.status === 404) return "not_found";
  return `http_${result.status}`;
}

/** Telegram Bot token：getMe（唯讀）。成功時 detail 是 @Bot 名稱。 */
export async function checkTelegram(token: string, fetcher: typeof fetch = fetch): Promise<Check> {
  const r = await getJson(fetcher, `https://api.telegram.org/bot${token}/getMe`);
  const result = r?.body.result as { username?: unknown } | undefined;
  if (r && r.status === 200 && r.body.ok === true && typeof result?.username === "string") {
    return { ok: true, detail: `@${result.username}` };
  }
  return { ok: false, detail: reason(r && r.status === 200 ? { status: 0 } : r) };
}

/**
 * Notion：讀 data source 的欄位並和 fields 比對（GET，唯讀）。id 若其實是資料庫 ID（使用者常貼資料庫網址），
 * 改查資料庫底下的 data source；只有一個時改用它（回傳的 source 就是要寫進設定檔的 ID）。
 */
export async function checkNotionSource(token: string, id: string, fields: Fields, fetcher: typeof fetch = fetch):
  Promise<NotionCheck> {
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION };
  const read = (source: string) => getJson(fetcher, `https://api.notion.com/v1/data_sources/${source}`, headers);
  let source = id;
  let r = await read(source);
  if (r?.status === 404) {
    const db = await getJson(fetcher, `https://api.notion.com/v1/databases/${id}`, headers);
    const sources = Array.isArray(db?.body.data_sources) ? db.body.data_sources as Array<{ id?: unknown }> : [];
    if (db?.status === 200 && sources.length > 1) return { ok: false, detail: "many_sources" };
    if (db?.status === 200 && typeof sources[0]?.id === "string") {
      source = sources[0].id;
      r = await read(source);
    }
  }
  // 403 是 integration 沒有讀取能力（#224），和 token 錯（401）分開說明。
  if (!r || r.status !== 200) return { ok: false, detail: r?.status === 403 ? "forbidden" : reason(r) };
  const properties = r.body.properties;
  if (!properties || typeof properties !== "object") return { ok: false, detail: "invalid_response" };
  return { ok: true, source, problems: fieldProblems(properties as Record<string, { type?: unknown }>, fields) };
}

/** Anthropic API key：列出模型（GET /v1/models，不花費）。 */
export async function checkAnthropic(key: string, fetcher: typeof fetch = fetch): Promise<Check> {
  const r = await getJson(fetcher, "https://api.anthropic.com/v1/models", { "x-api-key": key, "anthropic-version": "2023-06-01" });
  return r?.status === 200 ? { ok: true, detail: "" } : { ok: false, detail: reason(r) };
}

/** YouTube Data API key：讀一部公開影片的 ID（videos.list，用 1 單位的免費額度）。400 → invalid，403 → forbidden（沒開 API 或額度用完）。 */
export async function checkYouTube(key: string, fetcher: typeof fetch = fetch): Promise<Check> {
  const r = await getJson(fetcher, `https://www.googleapis.com/youtube/v3/videos?part=id&id=dQw4w9WgXcQ&key=${encodeURIComponent(key)}`);
  if (r?.status === 200) return { ok: true, detail: "" };
  if (r?.status === 400) return { ok: false, detail: "invalid" };
  if (r?.status === 403) return { ok: false, detail: "forbidden" };
  return { ok: false, detail: reason(r) };
}

/** Exa API key：讀 example.com 的 100 個字（POST /contents，約 US$0.001）。只在使用者同意花費後呼叫。 */
export async function checkExa(key: string, fetcher: typeof fetch = fetch): Promise<Check> {
  try {
    const response = await fetcher("https://api.exa.ai/contents", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify({ urls: ["https://example.com"], text: { maxCharacters: 100 } }),
    });
    await response.body?.cancel();
    return response.ok ? { ok: true, detail: "" } : { ok: false, detail: reason({ status: response.status }) };
  } catch {
    return { ok: false, detail: "network" };
  }
}
