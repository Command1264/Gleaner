// Exa 的 /contents（#140，2026-12-03 使用者同意，平台查證 G8）：網站擋掉 Gleaner 的讀取（明確拒絕、黑名單）時，
// 改向 Exa 拿這一頁的標題與內文。Exa 先用自己的快取，沒有才即時抓；每頁 US$0.001（官方價目，查證文件 G8）。
// 官方文件：https://docs.exa.ai/reference/get-contents（2026-12-03 查證）。API key 只放在標頭，不寫進 log 或回傳值。
// 失敗一律回傳狀態碼、不丟例外：呼叫端依狀態碼降級（key 失效、額度用完時暫停，其他只這一則改標待人工補充）。
import type { PageMeta } from "../metadata.ts";

const ENDPOINT = "https://api.exa.ai/contents";
/** 內文最多取這麼多字（和讀網頁的正文上限同一個量級，分類與整理用不到更多）。 */
export const EXA_MAX_CHARACTERS = 8000;
const TIMEOUT_MS = 30_000;
const MAX_TITLE = 300;

/** 成功時是讀到的內容（格式同 fetchMeta）；失敗時是狀態碼：0 連線失敗或逾時、404 這一頁 Exa 也讀不到。 */
export type ExaOutcome = { ok: true; meta: PageMeta } | { ok: false; status: number };

type ExaResponse = {
  results?: Array<{ url?: string; id?: string; title?: string | null; text?: string | null; author?: string | null }>;
  statuses?: Array<{ id?: string; status?: string; error?: { httpStatusCode?: number } }>;
};

/** 用 Exa 讀一個網址。 */
export async function fetchExa(url: string, key: string, fetcher: typeof fetch = (...args) => fetch(...args)): Promise<ExaOutcome> {
  let response: Response;
  try {
    response = await fetcher(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify({ urls: [url], text: { maxCharacters: EXA_MAX_CHARACTERS } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 0 };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, status: response.status };
  }
  const data = await response.json().catch(() => null) as ExaResponse | null;
  const failed = data?.statuses?.find((s) => s.id === url && s.status === "error");
  const result = data?.results?.find((r) => r.url === url || r.id === url) ?? data?.results?.[0];
  const text = String(result?.text ?? "").trim();
  if (failed || !result || !text) return { ok: false, status: 404 };
  return { ok: true, meta: { kind: "exa", title: String(result.title ?? "").trim().slice(0, MAX_TITLE), description: "",
    author: String(result.author ?? "").trim().slice(0, MAX_TITLE), body: text.slice(0, EXA_MAX_CHARACTERS), skipped: null,
    finalUrl: url } };
}
