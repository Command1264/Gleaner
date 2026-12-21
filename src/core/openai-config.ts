// OpenAI 相容服務的設定（#21，ADR 0012）：位址、金鑰與每個模型的價格。只放純函式，部署腳本（tools/deploy/config.ts）也用同一套檢查。
// 位址與價格是部署設定（OPENAI_BASE_URL、OPENAI_PRICES），金鑰是 secret（OPENAI_API_KEY）；哪個用途用哪個模型在管理畫面選。

/** 有金鑰、會失效或用完額度的模型供應者；各自分開暫停。Workers AI 用 binding，不在這裡。 */
export type Provider = "anthropic" | "openai";
/** 給使用者看的供應者名稱。 */
export const PROVIDER_LABEL: Readonly<Record<Provider, string>> = { anthropic: "Claude", openai: "OpenAI 相容服務" };

/** 模型設定裡代表 OpenAI 相容服務的前綴：`openai:<服務的模型名稱>`。 */
export const OPENAI_PREFIX = "openai:";
/** 每百萬 token 的美元單價 [輸入, 輸出, 快取命中（省略時照輸入算）]。 */
export type OpenAiPrice = readonly [input: number, output: number, cached?: number];
export type OpenAiPrices = Readonly<Record<string, OpenAiPrice>>;
export interface OpenAiConfig { baseUrl: string; apiKey: string; prices: OpenAiPrices }

/** 各服務的模型名稱都放得下（例如 `org/model-a:free`）；不收逗號與空白，因為分類模型清單用逗號分隔。 */
const MODEL_NAME = /^[\w.:/@+-]{1,200}$/u;

/** `openai:model-a` → `model-a`；不是這個格式時回 null。 */
export function openAiModel(entry: string): string | null {
  if (!entry.startsWith(OPENAI_PREFIX)) return null;
  const model = entry.slice(OPENAI_PREFIX.length);
  return MODEL_NAME.test(model) ? model : null;
}

/**
 * 檢查服務位址，回傳去掉結尾斜線的寫法；不合格時回 null。只收 https，不收帳號密碼、查詢參數與 #：
 * 金鑰與分享內容會送到這裡，不能用明文傳送，網址本身也不該帶秘密。
 */
export function openAiBaseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/u, "");
}

/** 檢查價格表：每個模型是 2 或 3 個 0 以上的數字。不合格時回 null（整張表都不用，不猜）。 */
export function openAiPrices(value: unknown): OpenAiPrices | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  for (const [model, price] of Object.entries(value)) {
    if (!MODEL_NAME.test(model) || !Array.isArray(price) || price.length < 2 || price.length > 3
      || !price.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  }
  return value as OpenAiPrices;
}

type OpenAiEnv = { OPENAI_BASE_URL?: unknown; OPENAI_API_KEY?: unknown; OPENAI_PRICES?: unknown };

/** Worker 執行時的設定；位址不合格、缺金鑰或價格表看不懂時回 null（部署按鈕的安裝不經過部署腳本的檢查，所以這裡也要檢查）。 */
export function openAiConfig(env: object | null | undefined): OpenAiConfig | null {
  const { OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_PRICES } = (env ?? {}) as OpenAiEnv;
  const baseUrl = openAiBaseUrl(OPENAI_BASE_URL);
  if (!baseUrl || typeof OPENAI_API_KEY !== "string" || !OPENAI_API_KEY) return null;
  let raw: unknown = {};
  if (typeof OPENAI_PRICES === "string" && OPENAI_PRICES.trim()) {
    try { raw = JSON.parse(OPENAI_PRICES); } catch { return null; }
  }
  const prices = openAiPrices(raw);
  return prices && { baseUrl, apiKey: OPENAI_API_KEY, prices };
}

/** 這個 `openai:` 模型不能用的原因（給使用者看）；可以用時為 null。沒填價格的模型不能用：每月上限會擋不住它的花費（2026-12-22 使用者決定）。 */
export function openAiProblem(entry: string, env: object | null | undefined): string | null {
  const model = openAiModel(entry);
  if (!model) return "名稱格式不對";
  const config = openAiConfig(env);
  if (!config) return "OpenAI 相容服務還沒設定好（OPENAI_BASE_URL、OPENAI_API_KEY、OPENAI_PRICES）";
  return Object.hasOwn(config.prices, model) ? null : "沒有填價格（OPENAI_PRICES），免費的模型填 0";
}
