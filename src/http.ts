// 對外 API 呼叫的共用錯誤與請求函式。移植自 prototype/node-inbox/src/api.mjs 的 ApiError／request。
// 錯誤只保留代碼、HTTP 狀態與 Retry-After；不保留回應內容或請求網址（Telegram 網址含 token）。
import { log } from "./log.ts";

export class ApiError extends Error {
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare readonly code: string;
  declare readonly status: number;
  declare readonly retryAfter: number | null;
  // 模型呼叫失敗時由呼叫端附上已花費的美元（llm.ts）；其他錯誤沒有。
  declare costUsd?: number;
  // costUsd 裡屬於 OpenAI 相容服務的部分（openai.ts，#21）。
  declare openaiUsd?: number;
  // 哪個 Notion 資料庫的呼叫失敗（notion.ts 附上，#224）："notion" 收件匣，"notion_cards" 卡片資料庫；其他服務沒有。
  declare service?: "notion" | "notion_cards";

  constructor(code: string, status = 0, retryAfter: number | null = null) {
    super(code);
    Object.assign(this, { code, status, retryAfter });
  }
}

/**
 * 沒有內建逾時的呼叫（Workers AI、Media Transformations）：超過 ms 就丟暫時性錯誤（503），走一般的退避重試。
 * 原本的呼叫不會被取消，只是不再等它；避免一個卡住的呼叫讓 alarm 卡到 15 分鐘（#42）。
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, code = "timeout"): Promise<Awaited<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ApiError(code, 503)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 有期限的對外請求：超過 ms 就中止。work 要包含讀完內容，期限才涵蓋整個請求；做完（或失敗）馬上取消計時器，
 * 並中止還沒讀完的回應（沒關掉的連線同樣會擋住休眠）。
 * 不用 AbortSignal.timeout：它的計時器不能取消，請求做完後 Durable Object 還要等到期限才能休眠，這段時間照樣計費
 * （2026-12-23 官方數字：每次醒來都多 20 秒）。
 */
export async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out", "TimeoutError")), ms);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const TELEGRAM_NOT_MODIFIED = new Set([
  "Bad Request: message is not modified",
  "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
]);

/** 對外 API 回應的 JSON（只列 request 自己會讀的欄位；其餘由呼叫端指定型別）。 */
export interface ApiBody {
  ok?: boolean;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: unknown };
  result?: unknown;
  [field: string]: unknown;
}

export interface RequestOptions {
  method?: string;
  timeout?: number;
  headers?: Record<string, string>;
  /** multipart 上傳（附件）；有的話不送 JSON。 */
  form?: FormData;
  body?: unknown;
  /** 只有 Telegram 的 editMessageText 會設：「內容完全相同」的精確錯誤算成功。 */
  telegramEdit?: boolean;
}

export function request<T = ApiBody>(url: string, options: RequestOptions = {}, fetcher: typeof fetch = fetch): Promise<T> {
  return withDeadline(options.timeout ?? 20000, (signal) => send<T>(url, options, fetcher, signal));
}

async function send<T>(url: string, options: RequestOptions, fetcher: typeof fetch, signal: AbortSignal): Promise<T> {
  try {
    const response = await fetcher(url, {
      method: options.method ?? "GET",
      // Workers 不支援 redirect: "error"（workerd 直接丟 TypeError）；改用 manual，3xx 一律當錯誤、不跟隨。
      redirect: "manual",
      signal,
      // FormData（上傳附件）由 fetch 自己產生 multipart 的 Content-Type；其他一律送 JSON。
      headers: options.form ? { ...options.headers } : { "Content-Type": "application/json", ...options.headers },
      body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    });
    if (response.status >= 300 && response.status < 400) throw new ApiError("unexpected_redirect", response.status);
    let data: ApiBody;
    try { data = await response.json(); } catch { throw new ApiError("invalid_response", response.ok ? 0 : response.status); }
    if (!response.ok || data?.ok === false) {
      // 只有 Telegram 編輯「內容完全相同」這個精確錯誤可以當成成功，其他 400 一律照常拋出。
      if (options.telegramEdit && response.status === 400 && data?.error_code === 400 &&
          typeof data.description === "string" && TELEGRAM_NOT_MODIFIED.has(data.description)) throw new ApiError("telegram_not_modified", 400);
      const retry = Number(response.headers.get("retry-after") ?? data?.parameters?.retry_after);
      throw new ApiError("remote_error", response.status >= 400 ? response.status : data?.error_code ?? 0,
        Number.isFinite(retry) && retry >= 0 ? retry : null);
    }
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("network");
  }
}

// Gleaner 自己的 User-Agent；不冒用其他服務的爬蟲（AGENTS.md「不爬取登入後內容」）。
export const USER_AGENT = "Mozilla/5.0 (compatible; GleanerBot/1.0)";

/**
 * 指數退避的秒數：base × 2^exponent，最長 max 秒；jitter 為 true 時另加 0 到 1 秒的隨機值，避免同時重試。
 * 指數先封頂在 12（2^12 已超過任何 max），不會溢位。
 */
export function backoff(exponent: number, { base = 1, max = 3600, jitter = false }: { base?: number; max?: number; jitter?: boolean } = {}): number {
  return Math.min(max, base * 2 ** Math.min(exponent, 12)) + (jitter ? Math.random() : 0);
}

/**
 * 把回應內容讀成位元組，最多讀 maxBytes。超過時：truncate 為 true 就截斷並停止讀取（回傳前 maxBytes 位元組），
 * 否則呼叫 onTooLarge() 取得要丟出的錯誤。讀取本身的錯誤原樣往外丟，由呼叫端決定怎麼分類。
 */
export async function readCapped(response: Response, maxBytes: number,
  { truncate = false, partial = false, onTooLarge }: { truncate?: boolean; partial?: boolean; onTooLarge?: () => Error } = {}): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let step;
    try {
      step = await reader.read();
    } catch (error) {
      // partial：讀到一半逾時或斷線時，用已經讀到的部分。
      if (!partial || !size) throw error;
      log("WARN", "response_read_partial", { count: size });
      break;
    }
    const { done, value } = step;
    if (done) break;
    if (truncate) {
      chunks.push(value);
      size += value.byteLength;
      if (size >= maxBytes) { await reader.cancel(); break; }
    } else {
      size += value.byteLength;
      // truncate 不是 true 時呼叫端一定要給 onTooLarge。
      if (size > maxBytes) { await reader.cancel(); throw (onTooLarge as () => Error)(); }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(Math.min(size, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= bytes.length) break;
    const part = chunk.subarray(0, Math.min(chunk.byteLength, bytes.length - offset));
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}
