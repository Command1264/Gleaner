// 分類與補讀失敗的原因判斷（純函式，issue #53）。副作用（記花費、金鑰狀態、Notion 暫停）在 src/inbox/classify.ts。
import { ApiError } from "../http.ts";

// 分類失敗時視為程式錯誤的類型（記 internal 與 ERROR log）；其他未知錯誤當暫時性錯誤（#50）。
const PROGRAM_ERRORS = [TypeError, ReferenceError, RangeError];

/**
 * 失敗原因的代碼：API 錯誤記錯誤代碼、模型輸出不合格記 model_output_invalid、
 * 程式錯誤（TypeError 等）記 internal、其他未知錯誤（例如平台綁定的暫時錯誤）記 transient（#50）。
 */
export function failureKind(error: unknown): string {
  if (error instanceof ApiError) return String(error.code);
  const message = error !== null && typeof error === "object" && "message" in error ? error.message : undefined;
  if (String(message).startsWith("model_output")) return "model_output_invalid";
  return PROGRAM_ERRORS.some((type) => error instanceof type) ? "internal" : "transient";
}
