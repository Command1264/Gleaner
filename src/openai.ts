// 呼叫 OpenAI 相容服務的 Chat Completions（#21，ADR 0012）。各家的差異都在這裡處理，呼叫端只看到和 Claude 一樣的結果與錯誤：
// - 輸出格式：先用固定輸出格式（json_schema），服務不接受才改用 JSON 模式，再由這裡檢查欄位（2026-12-22 使用者決定）。
// - 錯誤：額度用完一律是 credit_exhausted 402（OpenAI 用 429 表示），限流是 503，呼叫端才不會誤以為是 Notion 限流。
// - 費用：照部署設定的價格表算，不用服務回報的金額。
// 錯誤內容可能含有提示詞：只讀代碼與比對關鍵字，不保留、不記 log。各家差異的來源見平台查證 I 節。
import { OPENAI_PREFIX, type OpenAiConfig, type OpenAiPrice, openAiConfig, openAiModel } from "./core/openai-config.ts";
import { ApiError, withDeadline } from "./http.ts";

export type ChatContent = string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
export interface ChatMessage { role: "system" | "user"; content: ChatContent }
export interface ChatRequest {
  messages: ChatMessage[];
  maxTokens: number;
  timeoutMs: number;
  /** 要 JSON 時給結構；沒給時回傳純文字。 */
  schema?: Record<string, unknown>;
}
/** openaiUsd 是 costUsd 裡屬於 OpenAI 相容服務的部分（這裡兩個相同；ModelRouter 會和 Claude 的花費相加）。 */
export interface ChatResult { raw: string; costUsd: number; openaiUsd: number }

/** 送出格式的順序：前一種被服務拒絕（400、422）才試下一種。max_tokens 是舊名稱，有些服務只認得它，有些模型只收新名稱。 */
interface Format { json: "json_schema" | "json_object" | null; limit: "max_completion_tokens" | "max_tokens" }
const JSON_FORMATS: readonly Format[] = [
  { json: "json_schema", limit: "max_completion_tokens" },
  { json: "json_schema", limit: "max_tokens" },
  { json: "json_object", limit: "max_tokens" },
];
const TEXT_FORMATS: readonly Format[] = [
  { json: null, limit: "max_completion_tokens" },
  { json: null, limit: "max_tokens" },
];

/** 額度用完或到了服務自己的花費上限；各家放在 error.type、error.code 或訊息裡。 */
const NO_CREDIT = /insufficient_quota|insufficient[ _](?:balance|credits?|funds)|credit_balance|billing_|spend_limit|(?:key|credit|spend(?:ing)?|budget) limit exceeded/iu;
/** Anthropic 的相容端點：餘額不足是 400 加這句訊息（和 llm.ts 的 callClaude 同一條規則），不能當成請求格式不對。 */
const CLAUDE_NO_CREDIT = /credit balance is too low/iu;
/** 內容被審查擋下（例如 OpenRouter 的 403）：是這一則的問題，不是金鑰失效。 */
const MODERATED = /moderation|flagged|content_policy|content_filter/iu;

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  /** DeepSeek 的欄位名稱。 */
  prompt_cache_hit_tokens?: number;
}
interface ChatBody {
  error?: unknown;
  choices?: Array<{ finish_reason?: string | null; message?: { content?: unknown; refusal?: unknown } }>;
  usage?: Usage | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** 固定輸出格式的 strict 要求每個物件都寫 additionalProperties: false；Gleaner 的欄位本來就全部必填。 */
export function strictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isObject(value)) return value;
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return out.type === "object" ? { ...out, additionalProperties: false } : out;
  };
  return walk(schema) as Record<string, unknown>;
}

/** 值是不是符合結構：只看型別與必填欄位；清單裡沒有的分類或標籤由各用途自己的檢查處理。 */
export function matchesSchema(value: unknown, schema: Record<string, unknown>): boolean {
  switch (schema.type) {
    case "object": {
      if (!isObject(value)) return false;
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      return ((schema.required ?? []) as string[]).every((k) => Object.hasOwn(value, k))
        && Object.entries(properties).every(([k, s]) => !Object.hasOwn(value, k) || matchesSchema(value[k], s));
    }
    case "array": return Array.isArray(value) && value.every((v) => matchesSchema(v, (schema.items ?? {}) as Record<string, unknown>));
    case "string": return typeof value === "string";
    case "number": return typeof value === "number";
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    default: return true;
  }
}

/** 取出回答裡的 JSON；有些模型會包在 ``` 裡。不是符合結構的 JSON 時回 null。 */
function jsonAnswer(text: string, schema: Record<string, unknown>): string | null {
  const body = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/u.exec(text)?.[1] ?? text;
  try { return matchesSchema(JSON.parse(body), schema) ? body.trim() : null; } catch { return null; }
}

/** 把服務的錯誤換成 Gleaner 的錯誤代碼。status 是 HTTP 狀態，或 200 回應裡 error.code 的數字。 */
function chatError(status: number, error: unknown): ApiError {
  const text = JSON.stringify(error ?? "") ?? "";
  if (status === 402 || ((status === 429 || status === 403) && NO_CREDIT.test(text)) || (status === 400 && CLAUDE_NO_CREDIT.test(text))) return new ApiError("credit_exhausted", 402);
  if (status === 403 && MODERATED.test(text)) return new ApiError("model_refusal", 502);
  // 429 與 5xx 都是暫時的。429 不能照原樣丟出去：分類與整理會當成 Notion 限流，暫停整個佇列。
  if (status === 429 || status >= 500 || status < 400) return new ApiError("model_error", 503);
  return new ApiError("model_error", status);
}

/** 沒有 usage 時的估計：每 2 個位元組算 1 token、每張圖 1,500（偏高），每月上限才不會漏掉這次花費。 */
const estimate = (text: string): number => Math.ceil(new TextEncoder().encode(text).length / 2);
function promptEstimate(messages: ChatMessage[]): number {
  return messages.reduce((sum, { content }) => sum + (typeof content === "string" ? estimate(content)
    : content.reduce((n, part) => n + (part.type === "text" ? estimate(part.text) : 1500), 0)), 0);
}

/** 照價格表算花費。prompt_tokens 包含快取命中的部分（和 Anthropic 的 input_tokens 相反）。 */
function cost([input, output, cached = input]: OpenAiPrice, usage: Usage | null | undefined, messages: ChatMessage[], answer: string): number {
  const prompt = usage?.prompt_tokens ?? promptEstimate(messages);
  const hit = Math.min(prompt, usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0);
  return ((prompt - hit) * input + hit * cached + (usage?.completion_tokens ?? estimate(answer)) * output) / 1e6;
}

export class OpenAiChat {
  readonly provider = "openai" as const;
  /** 會花錢、受每月上限管；價格全是 0 的模型不受上限限制，但金鑰失效時一樣會暫停。 */
  readonly paid: boolean;
  private readonly config: OpenAiConfig;
  private readonly model: string;
  private readonly fetcher: typeof fetch;
  /** 這個模型上次成功的送出格式（分 JSON 與純文字），下次直接從它開始。 */
  private readonly start = { json: 0, text: 0 };

  constructor(config: OpenAiConfig, model: string, fetcher: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args)) {
    this.config = config;
    this.model = model;
    this.fetcher = fetcher;
    this.paid = config.prices[model].some((n) => (n ?? 0) > 0);
  }

  get name(): string {
    return `${OPENAI_PREFIX}${this.model}`;
  }

  async chat({ messages, maxTokens, timeoutMs, schema }: ChatRequest): Promise<ChatResult> {
    const formats = schema ? JSON_FORMATS : TEXT_FORMATS;
    const kind = schema ? "json" : "text";
    let spent = 0;
    // 有回答過才附上花費（免費模型是 0）：呼叫端看到 costUsd 就知道請求有被接受。
    let answered = false;
    const charged = (error: ApiError): ApiError => Object.assign(error, answered ? { costUsd: spent, openaiUsd: spent } : {});
    for (let i = this.start[kind]; ; i++) {
      const format = formats[i];
      const next = i + 1 < formats.length;
      let body: ChatBody;
      try {
        body = await this.send(format, { messages, maxTokens, timeoutMs, schema });
      } catch (error) {
        if (next && error instanceof ApiError && (error.status === 400 || error.status === 422)) continue;
        throw charged(error as ApiError);
      }
      const choice = body.choices?.[0];
      const content = choice?.message?.content;
      const text = typeof content === "string" ? content : "";
      answered = true;
      spent += cost(this.config.prices[this.model], body.usage, messages, text);
      if (choice?.finish_reason === "error") throw charged(new ApiError("model_error", 503));
      if (choice?.finish_reason === "content_filter" || choice?.message?.refusal) throw charged(new ApiError("model_refusal", 502));
      if (choice?.finish_reason === "length") throw charged(new ApiError("model_truncated", 502));
      if (!text.trim()) throw charged(new ApiError("model_empty_response", 502));
      const raw = schema ? jsonAnswer(text, schema) : text;
      if (raw === null) {
        // 有些服務不認得 json_schema 也不報錯，直接回普通文字：換 JSON 模式再問一次。
        const fallback = formats.findIndex((f, n) => n > i && f.json !== format.json);
        if (fallback < 0) throw charged(new ApiError("model_output_invalid", 502));
        i = fallback - 1;
        continue;
      }
      // 成功才記住：400 也可能是提示太長或模型名稱錯，不能因此認定服務不支援。
      this.start[kind] = i;
      return { raw, costUsd: spent, openaiUsd: spent };
    }
  }

  private send(format: Format, chat: ChatRequest): Promise<ChatBody> {
    return withDeadline(chat.timeoutMs, (signal) => this.post(format, chat, signal));
  }

  private async post(format: Format, { messages, maxTokens, schema }: ChatRequest, signal: AbortSignal): Promise<ChatBody> {
    // JSON 模式只保證是 JSON：把結構寫進提示（DeepSeek 等服務也要求提示裡出現「JSON」）。
    const sent: ChatMessage[] = format.json === "json_object"
      ? [{ role: "system", content: `只輸出一個 JSON 物件，欄位與型別照這份 JSON Schema，每個必填欄位都要有：\n${JSON.stringify(schema)}` }, ...messages]
      : messages;
    let response: Response;
    let body: unknown;
    try {
      response = await this.fetcher(`${this.config.baseUrl}/chat/completions`, {
        method: "POST",
        // 不跟隨轉址：金鑰與分享內容只送到設定的位址。
        redirect: "manual",
        signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.config.apiKey}` },
        body: JSON.stringify({
          model: this.model, messages: sent, [format.limit]: maxTokens,
          ...(format.json === "json_schema"
            ? { response_format: { type: "json_schema", json_schema: { name: "gleaner", strict: true, schema: strictSchema(schema!) } } }
            : format.json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      if (response.status >= 300 && response.status < 400) throw new ApiError("unexpected_redirect", 502);
      body = await response.json().catch((error: unknown) => {
        // 讀到一半逾時或斷線往外丟；不是 JSON 的錯誤頁只看狀態碼。
        if (error instanceof SyntaxError) return null;
        throw error;
      });
    } catch (error) {
      throw error instanceof ApiError ? error : new ApiError("model_error", 503);
    }
    const error = isObject(body) ? body.error : null;
    if (!response.ok) throw chatError(response.status, error ?? body);
    // OpenRouter：HTTP 200，但內容只有 error。
    if (error) throw chatError(isObject(error) ? Number(error.code) || 503 : 503, error);
    if (!isObject(body)) throw new ApiError("model_error", 503);
    return body as ChatBody;
  }
}

/** 建立 `openai:<模型>` 的呼叫端；服務沒設定好、模型沒填價格時回 null。 */
export function openAiChatFromEnv(entry: string, env: object | null | undefined, { fetch }: { fetch?: typeof globalThis.fetch } = {}): OpenAiChat | null {
  const model = openAiModel(entry);
  const config = openAiConfig(env);
  return model && config && Object.hasOwn(config.prices, model) ? new OpenAiChat(config, model, fetch) : null;
}
