// Exa 的 /contents（#140，2026-12-03 使用者同意，平台查證 G8）：網站擋掉 Gleaner 的讀取（明確拒絕、黑名單）時，
// 改向 Exa 拿這一頁的標題與內文。Exa 先用自己的快取，沒有才即時抓；每頁 US$0.001（官方價目，查證文件 G8）。
// 官方文件：https://docs.exa.ai/reference/get-contents（2026-12-03 查證）。API key 只放在標頭，不寫進 log 或回傳值。
// 失敗一律回傳狀態碼、不丟例外：呼叫端依狀態碼降級（key 失效、額度用完時暫停，其他只這一則改標待人工補充）。
import { type LinkMeta, MAX_READ_TEXT } from "../core/classify.ts";
import { withDeadline } from "../http.ts";
import type { PageMeta } from "../metadata.ts";
import { THREADS_HOST } from "./threads.ts";
import { youtubeVideoId } from "./youtube.ts";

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
/** maxCharacters：內文上限；reread_card 要完整的原文時給較大的值（ADR 0009）。Exa 依頁數計費，字數不影響價格。 */
export function fetchExa(url: string, key: string, fetcher: typeof fetch = (...args) => fetch(...args),
  maxCharacters = EXA_MAX_CHARACTERS): Promise<ExaOutcome> {
  return withDeadline(TIMEOUT_MS, (signal) => readExa(url, key, fetcher, maxCharacters, signal));
}

async function readExa(url: string, key: string, fetcher: typeof fetch, maxCharacters: number, signal: AbortSignal): Promise<ExaOutcome> {
  let response: Response;
  try {
    response = await fetcher(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify({ urls: [url], text: { maxCharacters } }),
      signal,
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
    author: String(result.author ?? "").trim().slice(0, MAX_TITLE), body: text.slice(0, maxCharacters), skipped: null,
    finalUrl: url } };
}

// 讀得到、但內容不完整的平台向 Exa 補讀（2026-12-07 使用者同意，查證文件 G8、G13）：
// - YouTube：Data API 只給標題、說明與留言；Exa 回的是影片字幕（實測 2026-12-07）。
// - Threads：og 標籤只有開頭；Exa 回的是全文（含附加的長文）。
// X、Facebook、Instagram 的網址 Exa 一律回 403 SOURCE_NOT_AVAILABLE（2026-12-07 實測），不問。

/** 補讀的字幕或全文最多給模型這麼多字（和網頁正文的上限相同，core/classify.ts 的 MAX_READ_TEXT）。 */
export const MAX_EXA_EXTRA = MAX_READ_TEXT;

/** 要補讀什麼、用哪個網址問 Exa。 */
export interface ExaExtraTarget {
  kind: "youtube" | "threads";
  url: string;
}

/** 這個結果要不要向 Exa 補讀；不需要時回 null。讀取失敗（有 problem）時不補讀，交給原本的「讀不到的網站」流程。 */
export function exaExtraTarget(url: string, meta: LinkMeta | null): ExaExtraTarget | null {
  if (!meta || meta.problem || meta.kind === "exa") return null;
  const where = meta.finalUrl || url;
  const video = youtubeVideoId(where) ?? youtubeVideoId(url);
  // YouTube 的各種網址（watch、youtu.be、Shorts）換成同一個 watch 網址，Exa 的快取比較容易命中。
  if (video && (meta.kind === "youtube" || meta.kind === "oembed")) {
    return { kind: "youtube", url: `https://www.youtube.com/watch?v=${video}` };
  }
  let parsed: URL;
  try {
    parsed = new URL(where);
  } catch {
    return null;
  }
  if (!THREADS_HOST.test(parsed.hostname.toLowerCase())) return null;
  if (meta.kind !== "threads" && meta.kind !== "url_text" && meta.kind !== null && meta.kind !== undefined) return null;
  // 分享短網址（/share/…）沒有跳到貼文時，照原網址問；查詢字串多半是追蹤參數，去掉。
  return { kind: "threads", url: `${parsed.origin}${parsed.pathname.replace(/\/$/u, "")}` };
}

/** 比對用：去掉空白與標點，只留文字。 */
const bare = (text: string): string => text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();

/** 說明欄開頭比對多少字：Exa 回的內容含這段就是說明欄，不是字幕。 */
const DESCRIPTION_PROBE = 60;

/**
 * Exa 讀 Threads 的格式（2026-12-07 實測）：「開頭\n\n# Thread\n\n帳號\n\n日期\n\n內文」。
 * 「開頭」有時比內文完整（內文少了第一行），有時只是內文的前段（附加的長文只在內文裡）：取比較長的那段。
 * 回傳內容與帳號；沒有「# Thread」時整段都是內容。
 */
export function parseExaThreads(text: string): { body: string; handle: string } {
  const [head, rest] = text.split(/\n#\s*Thread\s*\n/u, 2);
  if (rest === undefined) return { body: text.trim(), handle: "" };
  const lines = rest.trim().split("\n");
  let handle = "";
  // 內文前依序是帳號與日期（1d、21h、11/03/26 等）各一行，中間有空行。
  while (lines.length && !lines[0].trim()) lines.shift();
  if (/^[\w.]+$/u.test(lines[0]?.trim() ?? "")) handle = lines.shift()!.trim();
  while (lines.length && !lines[0].trim()) lines.shift();
  if (/^(\d+[smhdw]|\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4})$/u.test(lines[0]?.trim() ?? "")) lines.shift();
  const body = lines.join("\n").trim();
  return { body: bare(head).length > bare(body).length ? head.trim() : body, handle };
}

/** 把 Exa 讀到的內容併進原本的結果；Exa 的內容沒有比較多時回原本的結果。 */
export function withExaText<T extends LinkMeta>(meta: T, exa: LinkMeta, kind: ExaExtraTarget["kind"]):
  T & Pick<LinkMeta, "transcript" | "fullText"> {
  const text = String(exa.body ?? "").trim();
  if (!text) return meta;
  if (kind === "youtube") {
    // 影片沒有字幕時，Exa 回的是完整的說明欄（2026-12-07 真實樣本 8 支有 5 支），Data API 的說明又被截斷：
    // 用說明的開頭比對，含這段就不當成字幕。
    const probe = bare(String(meta.description ?? "")).slice(0, DESCRIPTION_PROBE);
    if (probe && bare(text).includes(probe)) return meta;
    return { ...meta, transcript: text.slice(0, MAX_EXA_EXTRA),
      title: meta.title || String(exa.title ?? "").slice(0, MAX_TITLE), author: meta.author || String(exa.author ?? "") };
  }
  const { body, handle } = parseExaThreads(text);
  // 短貼文 og 標籤本來就有全文：Exa 的內文沒有比較多就不換。
  if (!body || bare(body).length <= bare(String(meta.description || meta.title || "")).length) return meta;
  const fromUrl = (() => {
    try {
      return new URL(String(meta.finalUrl ?? "")).pathname.split("/").find((part) => part.startsWith("@")) ?? "";
    } catch {
      return "";
    }
  })();
  return { ...meta, kind: "threads", title: "", author: meta.author || (handle ? `@${handle}` : fromUrl),
    description: body.slice(0, MAX_EXA_EXTRA), fullText: true };
}
