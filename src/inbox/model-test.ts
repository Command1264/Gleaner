// 管理畫面「測試」模型設定（#52，2026-12-09 使用者要求）：照輸入的值實際呼叫每個模型一次，確認格式對、金鑰與 binding 能用。
// 會花一點額度：付費模型的花費照常記進本月預算（各自的用途），本月預算用完時不測付費模型。
// 只測試，不改設定；畫面在送出前先提醒會花費。
import { AUDIT_SCHEMA } from "../core/audit.ts";
import { findTermsPrompt, parseFindTerms } from "../core/find-terms.ts";
import { type Provider, openAiModel, openAiProblem } from "../core/openai-config.ts";
import { ORGANIZE_SCHEMA } from "../core/organize.ts";
import type { AiKind } from "../core/usage.ts";
import { ApiError } from "../http.ts";
import { type ClassifyPrompt, WorkersAiModel, auditorFromEnv, authStatusOf, cardWriterFromEnv, chargedCost, modelsFromSpec } from "../llm.ts";
import type { SettingKey } from "../miniapp/types.ts";
import { openAiChatFromEnv } from "../openai.ts";
import { MediaReader, describeWithOpenAi } from "../reader.ts";
import { modelEntries } from "./settings.ts";

/** 測試用的提示：很短，模型照分類的 schema 回一份最簡單的結果即可。 */
const PROMPT: ClassifyPrompt = {
  system: "這是 Gleaner 的連線測試。照指定的 JSON 格式回傳最簡短的結果，摘要寫「測試」。",
  user: "測試",
};
/** 64×64 的純紅色 PNG：看圖模型要答得出顏色，才確定真的讀到圖片（純文字模型可能照樣回答）。 */
const RED_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATElEQVR42u3PQQkAAAgAsetfWiP4FgYrsKZeS0BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEDgCiyp3PDiJWLS3AAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const TIMEOUT_MS = 60_000;

/** 測試時看的模型資料（同 governor.ts 的 ModelInfo）。 */
interface TestModel { provider?: Provider; paid?: boolean }
export interface ModelTestHost {
  paidAllowed(model?: TestModel): boolean;
  addSpend(costUsd: number, kind: AiKind, openaiUsd?: number): void;
  /** OpenAI 相容服務的金鑰狀態（#21）：測試成功就解除暫停。 */
  noteOpenAi?(status: number | null, paid?: boolean): void;
}

const usd = (n: number): string => `US$${n.toFixed(4)}`;

/** 失敗原因給使用者看：不放錯誤內容（可能含有提示詞），只放代碼與狀態碼。 */
function reason(error: unknown, openai: boolean): string {
  if (error instanceof ApiError) {
    if (error.code === "credit_exhausted") return openai ? "這個服務的額度用完" : "Anthropic API 額度用完";
    if (error.code === "model_output_invalid") return "回答不是指定的 JSON 格式";
    if (error.status === 401 || error.status === 403) return "API key 無效或沒有權限";
    if (error.status === 404) return "找不到這個模型";
    return `${error.code}${error.status ? ` ${error.status}` : ""}`;
  }
  return "呼叫失敗";
}

/** 呼叫一次並記下花費，回傳給使用者看的一行。run 回傳 costUsd；problem 是呼叫成功但結果不能用的原因。 */
async function attempt(entry: string, model: TestModel, kind: AiKind, host: ModelTestHost,
  run: () => Promise<{ costUsd: number; openaiUsd?: number; problem?: string }>): Promise<string> {
  const openai = model.provider === "openai";
  if ((model.paid || model.provider) && !host.paidAllowed(model)) {
    return `${entry}：沒有測試（本月 ${openai ? "AI" : "Claude"} 預算已經用完）`;
  }
  try {
    const out = await run();
    if (out.costUsd) host.addSpend(out.costUsd, kind, out.openaiUsd);
    if (openai) host.noteOpenAi?.(0, model.paid);
    if (out.problem) return `${entry}：失敗（${out.problem}）`;
    return `${entry}：可以用${model.paid ? `（花費約 ${usd(out.costUsd)}）` : openai ? "（價格設定為 0）" : "（Workers AI 免費額度）"}`;
  } catch (error) {
    const { costUsd, openaiUsd } = chargedCost(error);
    if (costUsd) host.addSpend(costUsd, kind, openaiUsd);
    if (openai && error instanceof ApiError) host.noteOpenAi?.(authStatusOf(error), model.paid);
    return `${entry}：失敗（${reason(error, openai)}）`;
  }
}

/** 測試分類模型清單：一個一個呼叫，回傳每個的結果。env 是套用這個值之後的設定。 */
export async function testClassifyModels(value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of modelEntries(value)) {
    const model = modelsFromSpec(entry, env)[0];
    lines.push(model ? await attempt(entry, model, "classify", host, () => model.classify(PROMPT))
      : `${entry}：不能用（${openAiModel(entry) ? openAiProblem(entry, env) : `缺少 ${entry.startsWith("anthropic:") ? "Anthropic API key" : "Workers AI binding"}`}）`);
  }
  return lines;
}

/** 測試整理或稽核模型：請它縮短一個標題（最便宜的整理呼叫）。 */
export async function testWriterModel(kind: "organize" | "audit", value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  const problem = openAiModel(value) ? openAiProblem(value, env) : env.ANTHROPIC_API_KEY ? null : "缺少 Anthropic API key";
  if (problem) return [`${value}：不能用（${problem}）`];
  // 建立模型要求功能開著、有卡片資料庫；測試只借它建立同樣設定的模型，不寫卡片。
  const writer = kind === "organize"
    ? cardWriterFromEnv({ ...env, GLEANER_AUTO_ORGANIZE: "1", NOTION_CARDS_DATA_SOURCE_ID: env.NOTION_CARDS_DATA_SOURCE_ID || "model-test",
      GLEANER_ORGANIZE_MODEL: value } as Partial<Env>, ORGANIZE_SCHEMA)
    : auditorFromEnv({ ...env, GLEANER_CLASSIFY: "1", GLEANER_AUDIT_MODEL: value } as Partial<Env>, value, AUDIT_SCHEMA);
  if (!writer) return [`${value}：不能用`];
  return [await attempt(value, writer, kind, host, () => writer.shorten("Gleaner 連線測試用的標題", 10))];
}

/** 測試看圖模型：送一張純紅色的圖，要答得出顏色。 */
async function testVisionModel(value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  if (openAiModel(value)) {
    const chat = openAiChatFromEnv(value, env);
    if (!chat) return [`${value}：不能用（${openAiProblem(value, env)}）`];
    return [await attempt(value, chat, "vision", host, async () => {
      const { text, costUsd } = await describeWithOpenAi(chat, "這張圖是什麼顏色？只回答顏色。", [RED_PNG], "image/png", TIMEOUT_MS);
      return { costUsd, openaiUsd: costUsd, ...(/紅|红|red/iu.test(text) ? {} : { problem: "看不到圖片，請換支援圖片的模型" }) };
    })];
  }
  if (!env.AI) return [`${value}：不能用（缺少 Workers AI binding）`];
  const reader = new MediaReader(env.AI);
  return [await attempt(value, {}, "vision", host, async () => {
    await reader.describe([RED_PNG], "image/png");
    return { costUsd: 0 };
  })];
}

/** 測試聯想詞模型：替一張假的卡片寫聯想詞，至少要有一個。 */
async function testTermsModel(value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  const prompt = findTermsPrompt("記帳 App 介紹：每天記下花費，月底看圖表。");
  const problem = (raw: unknown) => (parseFindTerms(raw).length ? {} : { problem: "沒有寫出聯想詞" });
  if (openAiModel(value)) {
    const chat = openAiChatFromEnv(value, env);
    if (!chat) return [`${value}：不能用（${openAiProblem(value, env)}）`];
    return [await attempt(value, chat, "terms", host, async () => {
      const out = await chat.chat({ messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }],
        schema: prompt.schema, maxTokens: 2000, timeoutMs: TIMEOUT_MS });
      return { ...out, ...problem(out.raw) };
    })];
  }
  if (!env.AI) return [`${value}：不能用（缺少 Workers AI binding）`];
  const model = new WorkersAiModel(env.AI);
  return [await attempt(value, model, "terms", host, async () => {
    const out = await model.classify(prompt);
    return { costUsd: 0, ...problem(out.raw) };
  })];
}

/** 依設定項目測試模型。 */
export function testModels(key: SettingKey, value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  switch (key) {
    case "GLEANER_ORGANIZE_MODEL": return testWriterModel("organize", value, env, host);
    case "GLEANER_AUDIT_MODEL": return testWriterModel("audit", value, env, host);
    case "GLEANER_VISION_MODEL": return testVisionModel(value, env, host);
    case "GLEANER_TERMS_MODEL": return testTermsModel(value, env, host);
    default: return testClassifyModels(value, env, host);
  }
}
