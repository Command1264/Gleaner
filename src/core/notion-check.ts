// Notion 收件匣與卡片資料庫的設定檢查（#224）：把 Notion 的錯誤分成使用者能處理的幾種情況，各給一句修法。
// /status、首頁、管理畫面與自動整理共用這一份；設定精靈（tools/setup）有自己的雙語說明。
//
// Notion 沒有不寫入就能檢查寫入權限的方法（2026-12-18 查證 developers.notion.com：沒有回傳 capability 的端點，
// 缺能力時回 403 restricted_resource；integration 沒連上資料庫和 ID 錯一樣回 404 object_not_found）。
// 所以主動檢查只讀資料庫的欄位，寫入權限在第一次寫入失敗時由 403 判斷。

/** 一個資料庫的檢查結果。missing_fields 附缺少或型別不對的欄位名稱。 */
export type NotionCheck =
  | { state: "ok" | "unauthorized" | "not_found" | "forbidden" | "unreachable" }
  | { state: "missing_fields"; fields: string[] }
  | { state: "rate_limited"; seconds: number };

/** 存在 meta 裡的問題代碼：0 正常；401、403、404；MISSING_FIELDS 欄位不對。其他狀態不算設定問題。 */
export const MISSING_FIELDS = 2;

/** HTTP 狀態 → 檢查結果（不含限流與欄位）。400 是 ID 格式不對（貼錯欄位，#194），和找不到一樣請使用者檢查設定。 */
export function checkFromStatus(status: number): NotionCheck {
  if (status === 401) return { state: "unauthorized" };
  if (status === 403) return { state: "forbidden" };
  if (status === 400 || status === 404) return { state: "not_found" };
  return { state: "unreachable" };
}

/** 設定問題的代碼（存進 meta）；不是設定問題（正常、限流、連不上）時回 0。 */
export function problemCode(check: NotionCheck): number {
  switch (check.state) {
    case "unauthorized": return 401;
    case "forbidden": return 403;
    case "not_found": return 404;
    case "missing_fields": return MISSING_FIELDS;
    default: return 0;
  }
}

type Which = "inbox" | "cards";
const NAME: Record<Which, string> = { inbox: "收件匣", cards: "卡片資料庫" };
const SETTING: Record<Which, string> = { inbox: "NOTION_INBOX_DATA_SOURCE_ID", cards: "NOTION_CARDS_DATA_SOURCE_ID" };
const CONNECT = (which: Which) => `到 Notion 打開「${NAME[which]}」 → 右上角 ••• → 連線（Connections），加入 Gleaner 的 integration`;
const CAPABILITIES = "到 https://www.notion.so/profile/integrations 打開 Gleaner 的 integration，確認讀取、更新、插入內容都有勾選";

/** 找不到資料庫時的可能原因與修法（接在「找不到收件匣，」之後）。 */
export function notFoundHint(which: Which): string {
  return `可能是 integration 沒有連上這個資料庫，或 ${SETTING[which]} 填錯。${CONNECT(which)}。`;
}

/** 問題的說明與修法（不含開頭的「收件匣：」）。fields 只在欄位不對時用。 */
export function problemText(which: Which, code: number, fields: readonly string[] = []): string {
  switch (code) {
    case 401: return "Notion 權杖失效，需要更新 NOTION_TOKEN。";
    case 403: return `integration 沒有權限（讀取或寫入）。${CAPABILITIES}。`;
    case 404: return `找不到${NAME[which]}，${notFoundHint(which)}`;
    case MISSING_FIELDS: return `缺少欄位或欄位型別不對：${fields.join("、") || "（不明）"}。欄位名稱要和安裝文件第 3 步完全相同。`;
    default: return "Notion 沒有回應，會自動重試。";
  }
}

/** /status 與首頁的一行：「收件匣：正常。」或「卡片資料庫：找不到，…」。 */
export function checkLine(which: Which, check: NotionCheck): string {
  if (check.state === "ok") return `${NAME[which]}：正常。`;
  if (check.state === "rate_limited") return `${NAME[which]}：Notion 限流中，約 ${Math.max(1, Math.ceil(check.seconds / 60))} 分鐘後再檢查。`;
  const fields = check.state === "missing_fields" ? check.fields : [];
  if (check.state === "not_found") return `${NAME[which]}：找不到，${notFoundHint(which)}`;
  return `${NAME[which]}：${problemText(which, problemCode(check), fields)}`;
}
