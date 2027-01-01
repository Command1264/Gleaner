// 分類用的模型。介面：classify({system, user}) → { raw, costUsd, name }，raw 交給 core/classify.ts 的 parseResult 驗證。
// 依 GLEANER_CLASSIFY_MODELS 的順序呼叫：前一個失敗（API 錯誤、拒答、輸出被截斷）就改用下一個（架構第 3 節「自動分類」）。
import Anthropic from "@anthropic-ai/sdk";
import { ApiError, withTimeout } from "./http.ts";
import { RESULT_SCHEMA } from "./core/classify.ts";
import { type Provider, openAiModel } from "./core/openai-config.ts";
import { estimateTokens } from "./core/vectors.ts";
import { log } from "./log.ts";
import { type OpenAiChat, openAiChatFromEnv } from "./openai.ts";

// Workers AI 的備援模型（2026-12-13 使用者決定由 Llama 3.3 改）：Gemma 4 26B A4B 為主、Qwen3.8 27B 為後備。
// 20 則 X 長文實測（架構第 3 節「自動分類」）：Gemma 4 與 Sonnet 同分類 15／20、中位數 3.8 秒、約 23 Neurons／次；
// Qwen3.8 16／19，但中位數 22 秒、1 次超過 2 分鐘、約 300 Neurons／次；Llama 3.3 是 14／20。
export const DEFAULT_WORKERS_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";
export const BACKUP_WORKERS_AI_MODEL = "@cf/qwen/qwen3.8-27b";
/** Gemma 4 26B 每個 token 的 Neurons（定價頁，查證文件 B9）。 */
export const GEMMA_NEURONS = { input: 9_091 / 1e6, output: 27_273 / 1e6 };
/** 沒有回應可看時假設的輸出 token 數：分類實測約 140。 */
const ASSUMED_OUTPUT_TOKENS = 140;

/**
 * 呼叫失敗、逾時或沒回用量時估的 Neurons。Gemma 4 依提示詞長度估；原本固定記 150（照 Llama 3.3 70B 估），
 * 聯想詞逾時一次就讓整天的 Workers AI 用量多出四成（2026-12-29，#332）。其他模型維持 150。
 */
const unknownNeurons = (model: string, prompt: readonly string[]): number => (/gemma-4/u.test(model)
  ? estimateTokens(prompt) * GEMMA_NEURONS.input + ASSUMED_OUTPUT_TOKENS * GEMMA_NEURONS.output : 150);

// 預設順序：先用 Claude Sonnet 5.5（2026-12-01 由 Opus 改），失敗時由免費的 Workers AI 頂上（2026-11-29 使用者決定）。
export const DEFAULT_CLASSIFY_MODELS =
  `anthropic:claude-sonnet-5-5,workers-ai:${DEFAULT_WORKERS_AI_MODEL},workers-ai:${BACKUP_WORKERS_AI_MODEL}`;
// 每百萬 token 的美元單價 [輸入, 輸出, 快取命中]，用來累計每月花費。來源：https://platform.claude.com/docs/en/about-claude/pricing
// （2026-11-29 查證；快取 2026-12-01 查證：5 分鐘快取寫入是輸入的 1.25 倍，命中 Opus／Sonnet 5.5 是 0.05 倍；
// 5.6 系列 2026-12-22 查證，單價和 5.5 相同）。
// Haiku 5.5 是提示 100,000 tokens 以內的價格；分類的提示遠小於此。
export const ANTHROPIC_PRICES: Readonly<Record<string, readonly [input: number, output: number, cacheRead: number]>> = Object.freeze({
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
});
// 1 小時 prompt caching（2026-12-02 改；ADR 0005）：真實分享的間隔多半在 5～60 分鐘，扣掉補傳與測試後
// 5 分鐘命中約 36～43%、1 小時約 71～73%（docs/research/prompt-cache-hit-rate.md）。1 小時快取寫入是輸入單價的 2 倍
// （定價頁 2026-12-01 查證）；命中時計時重新開始，不另外收費。
const CACHE_WRITE_RATE = 2;
const EPHEMERAL = { type: "ephemeral", ttl: "1h" } as const;
const MAX_TOKENS = 400;
/**
 * Workers AI 的 Llama 3.3 70B 一次最多 24,000 tokens（官方模型頁，2026-12-13 查證）。正文上限調成 12,000 字後，
 * 中文長文可能放不下，所以 Llama 3.3 只拿前 10,000 字的分享內容（分類只需要主旨）。
 * Gemma 4（256,000）與 Qwen3.8（262,144）放得下，不截。
 */
export const WORKERS_AI_MAX_USER = 10_000;
export const workersAiUser = (user: string, model = "llama-3.3"): string =>
  /llama-3\.3/u.test(model) && user.length > WORKERS_AI_MAX_USER ? `${user.slice(0, WORKERS_AI_MAX_USER)}…（後段省略）` : user;

/**
 * 各模型的產生參數。Gemma 4 與 Qwen3.8 會先思考再回答（官方模型頁）：Gemma 4 關掉思考（和 reader.ts 看畫面相同）；
 * Qwen3.8 不能關，用 low 並留 4,000 tokens 給思考。其他模型照原本的 max_tokens。
 */
export function workersAiOptions(model: string): Record<string, unknown> {
  if (/gemma-4/u.test(model)) return { max_completion_tokens: MAX_TOKENS, chat_template_kwargs: { enable_thinking: false } };
  if (/qwen3\.8/u.test(model)) return { max_completion_tokens: 4000, reasoning_effort: "low" };
  return { max_tokens: MAX_TOKENS };
}
// Claude 5.5 與 5.6 系列的思考不能關，只能調低 effort；max_tokens 要留空間給思考與 JSON。
const CLAUDE_MAX_TOKENS = 4000;
const CLAUDE_TIMEOUT_MS = 60_000;
// 結構化輸出要求每個物件都寫 additionalProperties: false。
const claudeSchema = (schema: Record<string, unknown>) => ({ ...schema, additionalProperties: false });

/** Workers AI binding（env.AI）：只用到 run。 */
export interface AiBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/**
 * 給分類模型的提示詞。user 是完整文字；userParts 是 Claude 用的分段：shared（既有標籤的快照，可快取）在前，
 * added（快照之後新增的標籤，不快取）接著，page（這筆素材）在最後。
 */
export interface ClassifyPrompt {
  system: string; user: string; userParts?: { shared: string; added?: string; page: string };
  /** 回傳的 JSON 結構（分類只能從分類樹選，core/classify.ts 的 buildPrompt 產生）；沒給時用預設分類樹的 RESULT_SCHEMA。 */
  schema?: Record<string, unknown>;
}

/**
 * Claude 呼叫的快取用量（tokens）：read 是命中讀取，write 是這次寫入。Workers AI 沒有。
 * savedUsd：和不用快取相比省下的金額（照官方單價；1 小時快取寫入多付的部分算負的）。
 */
export interface CacheUsage { read: number; write: number; savedUsd?: number }

/**
 * 分類模型的回傳：raw 交給 core/classify.ts 的 parseResult 驗證。
 * failedCaches：同一次分類裡先失敗（拒答、截斷）、已計費的 Claude 呼叫的快取用量，用量歷史照樣記下。
 */
export interface ClassifyOutput {
  raw: unknown; costUsd: number; name: string; cache?: CacheUsage; failedCaches?: CacheUsage[];
  /** costUsd 裡屬於 OpenAI 相容服務的部分（#21）；沒有時不寫。 */
  openaiUsd?: number;
}

/** 這次呼叫說明金鑰是什麼狀態：0 被接受；401／403 被拒、402 額度用完；null 看不出來（忙碌、逾時）。 */
export function authStatusOf(error: ApiError): number | null {
  if (error.status === 401 || error.status === 403 || error.status === 402) return error.status;
  return error.costUsd !== undefined ? 0 : null; // 拒答等：請求有被接受
}

/** 一個分類模型（Claude、OpenAI 相容服務或 Workers AI）。 */
export interface ClassifierModel {
  /** 會花錢，受每月上限管。 */
  paid: boolean;
  /** 有金鑰的供應者：金鑰失效或額度用完時暫停這一家。Workers AI 沒有。 */
  provider?: Provider;
  readonly name: string;
  classify(prompt: ClassifyPrompt): Promise<ClassifyOutput>;
}

/** Workers AI 文字模型的回應（只列會讀的欄位）。 */
interface AiTextResult {
  usage?: { prompt_tokens?: number; completion_tokens?: number; neurons?: number };
  /** Llama 3.3 等舊格式。 */
  response?: unknown;
  /** Gemma 4、Qwen3.8 等 OpenAI 相容格式。 */
  choices?: Array<{ message?: { content?: unknown } }>;
}

export class WorkersAiModel implements ClassifierModel {
  paid = false;
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare binding: AiBinding;
  declare model: string;
  declare timeoutMs: number;
  neurons: number;

  /** @param binding env.AI */
  constructor(binding: AiBinding, model = DEFAULT_WORKERS_AI_MODEL, { timeoutMs = 60_000 }: { timeoutMs?: number } = {}) {
    Object.assign(this, { binding, model, timeoutMs });
    // 用量估算（Neurons），用量計量取走後歸零。
    this.neurons = 0;
  }

  takeNeurons(): number {
    const n = this.neurons;
    this.neurons = 0;
    return n;
  }

  get name(): string {
    return `workers-ai:${this.model.replace(/^@cf\//u, "")}`;
  }

  async classify({ system, user, schema = RESULT_SCHEMA }: ClassifyPrompt): Promise<ClassifyOutput> {
    let result: AiTextResult | null | undefined;
    const content = workersAiUser(user, this.model);
    try {
      // 一直不回應時逾時（#42），和其他錯誤一樣當成暫時性錯誤。
      result = await withTimeout(this.binding.run(this.model, {
        messages: [{ role: "system", content: system }, { role: "user", content }],
        response_format: { type: "json_schema", json_schema: schema },
        ...workersAiOptions(this.model),
        temperature: 0.2,
      }), this.timeoutMs) as AiTextResult | null | undefined;
    } catch {
      // 不保留錯誤內容：可能含有提示詞（分享原文）。額度用完、模型暫時不可用都當成暫時性錯誤。
      // 失敗或逾時也可能已經消耗 Neurons，照估計值算。
      this.neurons += unknownNeurons(this.model, [system, content]);
      throw new ApiError("model_error", 503);
    }
    // 回應有 usage.neurons 就照用（Gemma 4、Qwen3.8 會給）；沒有時照 Llama 3.3 70B 的單價估：
    // 每百萬輸入 26,668、輸出 204,805 Neurons（定價頁，查證文件 B6）；連 usage 都沒有時和失敗一樣估。
    const u = result?.usage;
    this.neurons += typeof u?.neurons === "number" ? u.neurons
      : u ? (u.prompt_tokens ?? 0) * 0.026668 + (u.completion_tokens ?? 0) * 0.204805 : unknownNeurons(this.model, [system, content]);
    const raw = result?.choices?.[0]?.message?.content ?? result?.response;
    if (raw === undefined || raw === null) throw new ApiError("model_empty_response", 502);
    // Workers AI 每日免費額度內不計費；Workers Free 方案超過額度要升級 Paid 才能繼續用（查證文件 B6），所以記 0。
    return { raw, costUsd: 0, name: this.name };
  }
}

export class ClaudeModel implements ClassifierModel {
  paid = true;
  readonly provider = "anthropic";
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare client: Anthropic;
  declare model: string;

  /** @param model ANTHROPIC_PRICES 裡的模型 ID */
  constructor(client: Anthropic, model: string) {
    Object.assign(this, { client, model });
  }

  get name(): string {
    return `anthropic:${this.model}`;
  }

  async classify({ system, user, userParts, schema = RESULT_SCHEMA }: ClassifyPrompt): Promise<ClassifyOutput> {
    const response = await callClaude(this.client, {
        model: this.model,
        max_tokens: CLAUDE_MAX_TOKENS,
        // 1 小時 prompt caching（ADR 0005）：固定的系統提示與既有標籤的快照標成快取；快照之後新增的標籤與
        // 這筆素材的內容放在後面、不快取。前綴短於模型下限（5.5 系列 512 tokens）時不會快取，也不會出錯。
        system: [{ type: "text", text: system, cache_control: EPHEMERAL }],
        messages: [{ role: "user", content: userParts
          ? [{ type: "text", text: userParts.shared, cache_control: EPHEMERAL },
            ...(userParts.added ? [{ type: "text" as const, text: userParts.added }] : []),
            { type: "text", text: userParts.page }]
          : user }],
        // 分類是短任務：effort 用 low 省 token；JSON 以結構化輸出保證符合 schema。
        output_config: { effort: "low", format: { type: "json_schema", schema: claudeSchema(schema) } },
    });
    return { ...claudeResult(response, this.model), name: this.name };
  }
}

/** OpenAI 相容服務當分類模型（#21）。沒有 Claude 的快取統計，所以不回傳 cache。 */
export class OpenAiModel implements ClassifierModel {
  readonly provider = "openai";
  private readonly chat: OpenAiChat;

  constructor(chat: OpenAiChat) {
    this.chat = chat;
  }

  get paid(): boolean { return this.chat.paid; }
  get name(): string { return this.chat.name; }

  async classify({ system, user, schema = RESULT_SCHEMA }: ClassifyPrompt): Promise<ClassifyOutput> {
    const out = await this.chat.chat({ messages: [{ role: "system", content: system }, { role: "user", content: user }],
      schema, maxTokens: CLAUDE_MAX_TOKENS, timeoutMs: CLAUDE_TIMEOUT_MS });
    return { ...out, name: this.name };
  }
}

/**
 * Claude 回應的文字、花費與快取用量。input_tokens 只算沒有快取的部分；快取寫入與命中分開計價。
 * 拒答、輸出被截斷、不符合指定格式或沒有文字時丟出 ApiError（附上已計費的花費）。
 */
function claudeResult(response: Anthropic.Message, model: string): { raw: string; costUsd: number; cache: CacheUsage } {
  const [inputPrice, outputPrice, cacheReadPrice] = ANTHROPIC_PRICES[model];
  const usage: Partial<Anthropic.Usage> = response.usage ?? {};
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const costUsd = ((usage.input_tokens ?? 0) * inputPrice + write * inputPrice * CACHE_WRITE_RATE
    + read * cacheReadPrice + (usage.output_tokens ?? 0) * outputPrice) / 1e6;
  // 不用快取時這些 tokens 都照輸入單價算：命中省下「輸入 − 命中」，寫入多付「輸入 ×（倍率 − 1）」。
  const savedUsd = (read * (inputPrice - cacheReadPrice) - write * inputPrice * (CACHE_WRITE_RATE - 1)) / 1e6;
  const cache = { read, write, savedUsd };
  // 拒答、輸出被截斷或不符合格式：已經計費，但沒有可用的 JSON；快取用量一起帶出去，用量歷史照樣記下。
  if (response.stop_reason === "refusal") throw Object.assign(new ApiError("model_refusal", 502), { costUsd, cache });
  if (response.stop_reason === "max_tokens") throw Object.assign(new ApiError("model_truncated", 502), { costUsd, cache });
  // 5.6 系列的輸出一直不符合 JSON schema 時的停止原因（官方遷移指南，2026-12-22 查證）；SDK 1.22.0 的型別還沒有這個值。
  if ((response.stop_reason as string) === "schema_enforcement_failed") {
    throw Object.assign(new ApiError("model_schema_failed", 502), { costUsd, cache });
  }
  const raw = response.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
  if (!raw) throw Object.assign(new ApiError("model_empty_response", 502), { costUsd, cache });
  return { raw, costUsd, cache };
}

/** 錯誤上已計費的花費（例如拒答、截斷）；沒有時是 0。openaiUsd 是其中屬於 OpenAI 相容服務的部分。 */
export function chargedCost(error: unknown): { costUsd: number; openaiUsd: number } {
  const { costUsd, openaiUsd } = (error !== null && typeof error === "object" ? error : {}) as { costUsd?: unknown; openaiUsd?: unknown };
  return { costUsd: typeof costUsd === "number" ? costUsd : 0, openaiUsd: typeof openaiUsd === "number" ? openaiUsd : 0 };
}

/** 失敗但已計費的 Claude 呼叫的快取用量（claudeResult 的 cache、ModelRouter 的 failedCaches），給用量歷史記錄。 */
export function chargedCaches(error: unknown): CacheUsage[] {
  if (error === null || typeof error !== "object") return [];
  const { cache, failedCaches } = error as { cache?: CacheUsage; failedCaches?: CacheUsage[] };
  if (Array.isArray(failedCaches)) return failedCaches;
  return cache ? [cache] : [];
}

/** 呼叫 Claude；錯誤只留 HTTP 狀態碼（錯誤內容可能含有提示詞）。 */
async function callClaude(client: Anthropic, params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
  try {
    return await client.messages.create(params);
  } catch (error) {
    // API 額度用完（#151）：官方文件只寫了訊息「Your credit balance is too low…」，沒寫狀態碼（2026-12-03 查證，平台查證 E2a），
    // 所以 402（billing_error）或訊息含 credit balance is too low 都當成額度用完。只比對訊息，不記錄內容。
    if (error instanceof Anthropic.APIError && (error.status === 402 || /credit balance is too low/iu.test(error.message))) {
      throw new ApiError("credit_exhausted", 402);
    }
    throw new ApiError("model_error", error instanceof Anthropic.APIError && error.status ? error.status : 503);
  }
}

// 自動整理（階段 (e) 第 4 步，ADR 0005）：卡片用 Opus 5.6 寫（2026-12-22 使用者由 5.5 改）；只用 Claude，失敗時不退回 Workers AI，留給 Claude Code 備援。
export const DEFAULT_ORGANIZE_MODEL = "claude-opus-5-6";
// 卡片比分類長（標題、摘要、3～5 點重點），加上思考的空間。
const ORGANIZE_MAX_TOKENS = 8000;
const ORGANIZE_TIMEOUT_MS = 120_000;
const TITLE_SCHEMA = { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false };

/** 寫卡片模型的回傳：raw 交給 core/organize.ts 的 parseDraft 驗證。 */
export interface DraftOutput {
  raw: string; costUsd: number;
  /** 只有 Claude 有。 */
  cache?: CacheUsage;
  /** costUsd 裡屬於 OpenAI 相容服務的部分（#21）。 */
  openaiUsd?: number;
}

/** 寫卡片的模型（Claude）。 */
export class CardWriter {
  readonly provider: Provider = "anthropic";
  readonly paid = true;
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare client: Anthropic;
  declare model: string;
  declare schema: Record<string, unknown>;

  /** @param schema core/organize.ts 的 ORGANIZE_SCHEMA（由呼叫端傳入，llm.ts 不依賴整理流程） */
  constructor(client: Anthropic, model: string, schema: Record<string, unknown>) {
    Object.assign(this, { client, model, schema });
  }

  get name(): string {
    return `anthropic:${this.model}`;
  }

  /**
   * 寫一張卡片。system（卡片寫法）標 1 小時快取；page（這筆收件與相似卡片，#26）每次不同，不快取。
   */
  async write({ system, page, schema = this.schema }: { system: string; page: string; schema?: Record<string, unknown> }): Promise<DraftOutput> {
    return claudeResult(await callClaude(this.client, {
      model: this.model,
      max_tokens: ORGANIZE_MAX_TOKENS,
      system: [{ type: "text", text: system, cache_control: EPHEMERAL }],
      messages: [{ role: "user", content: page }],
      output_config: { effort: "low", format: { type: "json_schema", schema } },
    }), this.model);
  }

  /** 標題超過上限時縮短一次（ADR 0005）；只回傳新標題。 */
  async shorten(title: string, max: number): Promise<DraftOutput> {
    return claudeResult(await callClaude(this.client, {
      model: this.model,
      max_tokens: 2000,
      system: shortenPrompt(title, max),
      messages: [{ role: "user", content: title }],
      output_config: { effort: "low", format: { type: "json_schema", schema: TITLE_SCHEMA } },
    }), this.model);
  }
}

/** 用 OpenAI 相容服務寫卡片（#21），介面和 CardWriter 相同。 */
export class OpenAiCardWriter {
  readonly provider: Provider = "openai";
  private readonly chat: OpenAiChat;
  private readonly schema: Record<string, unknown>;

  constructor(chat: OpenAiChat, schema: Record<string, unknown>) {
    this.chat = chat;
    this.schema = schema;
  }

  get paid(): boolean { return this.chat.paid; }
  get name(): string { return this.chat.name; }

  write({ system, page, schema = this.schema }: { system: string; page: string; schema?: Record<string, unknown> }): Promise<DraftOutput> {
    return this.chat.chat({ messages: [{ role: "system", content: system }, { role: "user", content: page }],
      schema, maxTokens: ORGANIZE_MAX_TOKENS, timeoutMs: ORGANIZE_TIMEOUT_MS });
  }

  shorten(title: string, max: number): Promise<DraftOutput> {
    return this.chat.chat({ messages: [{ role: "system", content: shortenPrompt(title, max) }, { role: "user", content: title }],
      schema: TITLE_SCHEMA, maxTokens: 2000, timeoutMs: ORGANIZE_TIMEOUT_MS });
  }
}

/** 整理與稽核的模型設定：Claude 模型 ID，或 `openai:<模型>`；其他寫法用預設值。畫面顯示與實際建立都用它，才不會不一致。 */
export function writerModel(value: string | undefined, fallback: string): string {
  const text = (value ?? "").trim();
  return Object.hasOwn(ANTHROPIC_PRICES, text) || openAiModel(text) ? text : fallback;
}

/** 看圖與 /find 聯想詞的模型設定：預設的 Gemma 4，或 `openai:<模型>`。 */
export const GEMMA_ENTRY = `workers-ai:${DEFAULT_WORKERS_AI_MODEL}`;
export function gemmaOrOpenAi(value: string | undefined): string {
  const text = (value ?? "").trim();
  return openAiModel(text) ? text : GEMMA_ENTRY;
}

/**
 * 建立整理或稽核的模型。選了 OpenAI 相容服務但沒設定好時回 null，不退回 Claude：
 * 使用者換掉 Claude 之後，不能在沒說明的情況下又花 Claude 的錢（/status 會說明原因）。
 */
function writerFor(model: string, env: Partial<Env>, schema: Record<string, unknown>,
  { fetch }: { fetch?: typeof globalThis.fetch }): CardWriter | OpenAiCardWriter | null {
  if (openAiModel(model)) {
    const chat = openAiChatFromEnv(model, env, { fetch });
    return chat && new OpenAiCardWriter(chat, schema);
  }
  if (!env.ANTHROPIC_API_KEY) return null;
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: ORGANIZE_TIMEOUT_MS, ...(fetch ? { fetch } : {}) });
  return new CardWriter(client, model, schema);
}

/**
 * 縮短標題的指示。只說上限時模型常照抄原標題（2026-12-13 實測：61 字元的標題縮短後仍是 61 字元），
 * 所以寫出目前字數與至少要刪掉幾個字元，並說明怎麼數。
 */
export function shortenPrompt(title: string, max: number): string {
  const length = [...title].length;
  return `把卡片標題縮短到 ${max} 個字元以內。目前是 ${length} 個字元，至少要刪掉 ${Math.max(1, length - max)} 個`
    + `（中文字、英文字母、數字、空白與標點各算 1 個字元）。保留主題與產品名，刪掉說明性的副標或重複的詞；用繁體中文，不加平台名稱。只輸出 JSON：title。`;
}

/**
 * 依設定建立寫卡片的模型。開關 GLEANER_AUTO_ORGANIZE 是 "1"、有模型的金鑰與卡片資料庫時才建立；
 * 模型可用 GLEANER_ORGANIZE_MODEL 改（writerModel），否則用 Opus 5.6。
 */
export function cardWriterFromEnv(env: Partial<Env> | null | undefined,
  schema: Record<string, unknown>, options: { fetch?: typeof globalThis.fetch } = {}): CardWriter | OpenAiCardWriter | null {
  if (env?.GLEANER_AUTO_ORGANIZE !== "1" || !env.NOTION_CARDS_DATA_SOURCE_ID) return null;
  return writerFor(writerModel(env.GLEANER_ORGANIZE_MODEL, DEFAULT_ORGANIZE_MODEL), env, schema, options);
}

/**
 * /audit 判斷標籤與分類的模型（#14，2026-12-04 使用者同意用 Sonnet；GLEANER_AUDIT_MODEL 可改，#21）。有金鑰、自動分類開啟時才有：
 * 花費記在分類的每月預算裡（Governor 只在分類開啟時管預算）。model 是預設模型，和 schema 由呼叫端傳入（core/audit.ts），llm.ts 不依賴稽核流程。
 */
export function auditorFromEnv(env: Partial<Env> | null | undefined, model: string, schema: Record<string, unknown>,
  options: { fetch?: typeof globalThis.fetch } = {}): CardWriter | OpenAiCardWriter | null {
  if (env?.GLEANER_CLASSIFY !== "1") return null;
  return writerFor(writerModel(env.GLEANER_AUDIT_MODEL, model), env, schema, options);
}

/**
 * 依序呼叫多個模型。allowPaid = false（本月花費到上限）時跳過付費模型；allowed 逐個模型回答現在能不能呼叫（供應者暫停中，#21）。
 * 全部失敗時丟出狀態 503 的 ApiError（不沿用 429：那會被當成 Notion 限流而暫停整個佇列），附上已花的費用。
 */
export class ModelRouter {
  models: ClassifierModel[];
  authStatus: number | null;
  /** 同 authStatus，OpenAI 相容服務的。 */
  openaiStatus: number | null = null;
  /** openaiStatus 是付費模型還是免費模型看出來的。 */
  openaiPaid = true;

  constructor(models: ClassifierModel[]) {
    this.models = models;
    // Claude 的金鑰狀態：null = 還沒呼叫過；0 = 最近一次被接受；401／403 = 最近一次被拒（失效、過期或沒有權限）；
    // 402 = API 額度用完（#151）。
    this.authStatus = null;
  }

  get name(): string {
    return this.models[0]?.name ?? "";
  }

  get hasFree(): boolean {
    return this.models.some((m) => !m.paid);
  }

  private noteStatus(model: ClassifierModel, status: number | null): void {
    if (status === null) return;
    if (model.provider === "openai") {
      // 付費模型剛回報額度用完、同一家的免費模型接著成功：額度還是用完的，不能蓋掉。
      if (status === 0 && !model.paid && this.openaiStatus === 402) return;
      Object.assign(this, { openaiStatus: status, openaiPaid: model.paid });
    } else if (model.paid) this.authStatus = status;
  }

  async classify(prompt: ClassifyPrompt, { allowPaid = true, allowed = () => true }:
    { allowPaid?: boolean; allowed?: (model: ClassifierModel) => boolean } = {}):
    Promise<ClassifyOutput> {
    let costUsd = 0;
    let openaiUsd = 0;
    const failedCaches: CacheUsage[] = [];
    let last: ApiError | null = null;
    for (const model of this.models) {
      if ((model.paid && !allowPaid) || !allowed(model)) continue;
      try {
        const result = await model.classify(prompt);
        this.noteStatus(model, 0);
        openaiUsd += result.openaiUsd ?? 0;
        return { ...result, costUsd: costUsd + result.costUsd, ...(openaiUsd ? { openaiUsd } : {}), ...(failedCaches.length ? { failedCaches } : {}) };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        this.noteStatus(model, authStatusOf(error));
        costUsd += error.costUsd ?? 0;
        openaiUsd += error.openaiUsd ?? 0;
        const cache = (error as ApiError & { cache?: CacheUsage }).cache;
        if (cache) failedCaches.push(cache);
        last = error;
        log("WARN", "model_fallback", { status: error.status, state: error.code });
      }
    }
    throw Object.assign(new ApiError(last?.code ?? "model_unavailable", 503), { costUsd, failedCaches, ...(openaiUsd ? { openaiUsd } : {}) });
  }
}

/**
 * 解析模型順序設定：逗號分隔，每項是「供應者:模型」，例如
 * `anthropic:claude-opus-5-5,workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast`。
 * OpenAI 相容服務寫 `openai:<模型>`（#21）。缺少 API key、價格或 binding、不認得的項目略過並記 log（不記值）。
 */
export function modelsFromSpec(spec: unknown, env: Partial<Env> | null | undefined, { fetch }: { fetch?: typeof globalThis.fetch } = {}): ClassifierModel[] {
  const models: ClassifierModel[] = [];
  let client: Anthropic | null = null;
  for (const entry of String(spec ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (openAiModel(entry)) {
      const chat = openAiChatFromEnv(entry, env, { fetch });
      if (chat) models.push(new OpenAiModel(chat));
      else log("WARN", "classify_model_skipped", { state: "openai_not_ready" });
      continue;
    }
    const at = entry.indexOf(":");
    const provider = at > 0 ? entry.slice(0, at) : "";
    const model = at > 0 ? entry.slice(at + 1) : "";
    if (provider === "anthropic" && Object.hasOwn(ANTHROPIC_PRICES, model) && env?.ANTHROPIC_API_KEY) {
      client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: CLAUDE_TIMEOUT_MS, ...(fetch ? { fetch } : {}) });
      models.push(new ClaudeModel(client, model));
    } else if (provider === "workers-ai" && /^@cf\/[\w./-]+$/u.test(model) && env?.AI?.run) {
      models.push(new WorkersAiModel(env.AI, model));
    } else {
      log("WARN", "classify_model_skipped",
        { state: provider === "anthropic" && Object.hasOwn(ANTHROPIC_PRICES, model) ? "no_api_key" : "bad_entry" });
    }
  }
  return models;
}

/** 依設定建立分類模型；沒有開啟分類或沒有可用的模型時回 null。 */
export function classifierFromEnv(env: Partial<Env> | null | undefined, options?: { fetch?: typeof globalThis.fetch }): ModelRouter | null {
  if (env?.GLEANER_CLASSIFY !== "1") return null;
  const models = modelsFromSpec(env.GLEANER_CLASSIFY_MODELS || DEFAULT_CLASSIFY_MODELS, env, options);
  return models.length ? new ModelRouter(models) : null;
}
