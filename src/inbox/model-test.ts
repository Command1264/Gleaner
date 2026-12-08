// 管理畫面「測試」模型設定（#52，2026-12-09 使用者要求）：照輸入的值實際呼叫每個模型一次，確認格式對、金鑰與 binding 能用。
// 會花一點額度：Claude 的花費照常記進本月預算（分類或整理），本月預算用完時不測付費模型。
// 只測試，不改設定；畫面在送出前先提醒會花費。
import { ApiError } from "../http.ts";
import { type ClassifyPrompt, cardWriterFromEnv, modelsFromSpec } from "../llm.ts";
import { ORGANIZE_SCHEMA } from "../core/organize.ts";
import { modelEntries } from "./settings.ts";

/** 測試用的提示：很短，模型照分類的 schema 回一份最簡單的結果即可。 */
const PROMPT: ClassifyPrompt = {
  system: "這是 Gleaner 的連線測試。照指定的 JSON 格式回傳最簡短的結果，摘要寫「測試」。",
  user: "測試",
};

export interface ModelTestHost {
  paidAllowed(): boolean;
  addSpend(costUsd: number, kind: "classify" | "organize"): void;
}

const usd = (n: number): string => `US$${n.toFixed(4)}`;

/** 失敗原因給使用者看：不放錯誤內容（可能含有提示詞），只放代碼與狀態碼。 */
function reason(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "credit_exhausted") return "Anthropic API 額度用完";
    if (error.status === 401 || error.status === 403) return "API key 無效或沒有權限";
    if (error.status === 404) return "找不到這個模型";
    return `${error.code}${error.status ? ` ${error.status}` : ""}`;
  }
  return "呼叫失敗";
}

const charged = (error: unknown): number =>
  error !== null && typeof error === "object" && "costUsd" in error && typeof error.costUsd === "number" ? error.costUsd : 0;

/** 測試分類模型清單：一個一個呼叫，回傳每個的結果。env 是套用這個值之後的設定。 */
export async function testClassifyModels(value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of modelEntries(value)) {
    const model = modelsFromSpec(entry, env)[0];
    if (!model) {
      lines.push(`${entry}：不能用（缺少 ${entry.startsWith("anthropic:") ? "Anthropic API key" : "Workers AI binding"}）`);
      continue;
    }
    if (model.paid && !host.paidAllowed()) {
      lines.push(`${entry}：沒有測試（本月 Claude 預算已經用完）`);
      continue;
    }
    try {
      const out = await model.classify(PROMPT);
      if (out.costUsd) host.addSpend(out.costUsd, "classify");
      lines.push(`${entry}：可以用${model.paid ? `（花費約 ${usd(out.costUsd)}）` : "（Workers AI 免費額度）"}`);
    } catch (error) {
      const cost = charged(error);
      if (cost) host.addSpend(cost, "classify");
      lines.push(`${entry}：失敗（${reason(error)}）`);
    }
  }
  return lines;
}

/** 測試整理模型：請它縮短一個標題（最便宜的整理呼叫）。 */
export async function testOrganizeModel(value: string, env: Partial<Env>, host: ModelTestHost): Promise<string[]> {
  if (!env.ANTHROPIC_API_KEY) return [`${value}：不能用（缺少 Anthropic API key）`];
  if (!host.paidAllowed()) return [`${value}：沒有測試（本月 Claude 預算已經用完）`];
  // cardWriterFromEnv 要求自動整理開著、有卡片資料庫；測試只借它建立同樣設定的模型，不寫卡片。
  const writer = cardWriterFromEnv({ ...env, GLEANER_AUTO_ORGANIZE: "1",
    GLEANER_CARDS_DATA_SOURCE_ID: env.GLEANER_CARDS_DATA_SOURCE_ID || "model-test", GLEANER_ORGANIZE_MODEL: value } as Partial<Env>,
  ORGANIZE_SCHEMA);
  if (!writer) return [`${value}：不能用`];
  try {
    const out = await writer.shorten("Gleaner 連線測試用的標題", 10);
    host.addSpend(out.costUsd, "organize");
    return [`${value}：可以用（花費約 ${usd(out.costUsd)}）`];
  } catch (error) {
    const cost = charged(error);
    if (cost) host.addSpend(cost, "organize");
    return [`${value}：失敗（${reason(error)}）`];
  }
}
