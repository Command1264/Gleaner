// Log 只記事件代碼與計數，不記 token、訊息原文、網址或 chat ID（架構第 1 節 #9）。
// 格式：[YYYY-MM-DD HH:MM:SS] [INFO] code key=value（時間為 UTC）。
const SAFE_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/u;
// 只允許這些欄位：數字或狀態代碼。其他欄位（例如 chat、url、text、token）一律丟掉，寫錯也不會外洩。
// kind 是 OAuth token 請求的種類；grant 只放遠端 MCP 授權 ID 的前 4 碼（core/mcp-grant.ts 的 grantTag），用來對照同一筆。
// primary、backup 是看影片時兩個 Gemini 模型的狀態碼（0 是逾時或連不上），model 是公開的模型名稱（inbox/video.ts）。
const ALLOWED_FIELDS = new Set(["attempt", "status", "state", "events", "count", "kind", "grant", "primary", "backup", "model"]);

export function formatLog(level: string, code: string, fields: Record<string, unknown> = {}, now = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace("T", " ");
  const parts = Object.entries(fields)
    .filter(([key, value]) => ALLOWED_FIELDS.has(key) &&
      (Number.isFinite(value) || (typeof value === "string" && SAFE_VALUE.test(value))))
    .map(([key, value]) => `${key}=${value}`);
  return [`[${stamp}] [${level}] ${code}`, ...parts].join(" ");
}

// 這個 isolate 寫了幾行 log（Workers Logs 每天 20 萬筆免費，用量計量取走後歸零；只是估算）。
let logCount = 0;

export function log(level: string, code: string, fields?: Record<string, unknown>): void {
  const line = formatLog(level, code, fields);
  logCount++;
  if (level === "ERROR") console.error(line);
  else console.log(line);
}

/** 取走累積的 log 行數並歸零。 */
export function takeLogCount(): number {
  const n = logCount;
  logCount = 0;
  return n;
}
