// Notion 收件匣與卡片資料庫需要的欄位（名稱與 Notion API 的 property type）。
// Worker 的分類欄位檢查、設定精靈（#51）的資料庫檢查與自動建立（#53），以及之後的管理畫面（#52）共用這一份，
// 欄位清單只維護在這裡。說明見 docs/runbooks/install.zh-TW.md 第 3 步。

/** Notion API 版本（Notion-Version 標頭）。 */
export const NOTION_VERSION = "2026-03-11";

// 收件匣 Status 的三個選項（#114，2026-12-03 使用者決定）：待整理＝Agent 或自動整理會處理；待人工補充＝需要使用者補充；
// 不自動整理＝使用者按了「復原」或自己標的，自動整理與 Claude Code 備援都跳過（ADR 0005）。
export const STATUS_NEW = "待整理";
export const STATUS_NEEDS_INFO = "待人工補充";
export const STATUS_OPT_OUT = "不自動整理";
/** Status 的全部選項（自動建立收件匣時用，#53）。 */
export const INBOX_STATUSES: readonly string[] = Object.freeze([STATUS_NEW, STATUS_NEEDS_INFO, STATUS_OPT_OUT]);

export type FieldType = "title" | "rich_text" | "url" | "date" | "select" | "multi_select" | "number" | "relation";
export type Fields = Readonly<Record<string, FieldType>>;

/** 收件匣一定要有的欄位。 */
export const INBOX_FIELDS: Fields = Object.freeze({
  Name: "title", Key: "rich_text", OriginalURL: "rich_text", URL: "url", ReceivedAt: "date", Status: "select",
});

/** 開啟自動分類時收件匣要有的欄位（自動分類寫入的欄位）。 */
export const CLASSIFY_FIELDS: Fields = Object.freeze({
  分類: "select", 建議: "select", 摘要: "rich_text", 標籤: "multi_select", 信心: "number", 閱讀範圍: "rich_text",
  分類模型: "rich_text", 分類時間: "date", 實際網址: "url",
});

/** 收件匣的選用欄位：使用者自己補充內容給模型讀。 */
export const INBOX_OPTIONAL_FIELDS: Fields = Object.freeze({ "人工補充（工具／Skill）": "rich_text" });

/** 開啟自動整理或 Obsidian 同步時，卡片資料庫要有的欄位。 */
export const CARD_FIELDS: Fields = Object.freeze({
  Name: "title", 分類: "select", 建議: "select", 連結狀態: "select", 標籤: "multi_select", 來源網址: "rich_text",
  來源Key: "rich_text", Obsidian路徑: "rich_text", 建立日期: "date", 更新日期: "date",
});

/** 卡片資料庫的選用欄位。 */
export const CARD_OPTIONAL_FIELDS: Fields = Object.freeze({ 可能同主題: "relation", 分類信心: "number" });

export type FieldProblem = { name: string; expected: FieldType; actual: string | null };

/**
 * 資料庫欄位（Notion data source 的 properties）和需要的欄位比對：缺少的欄位 actual 是 null，型別不同的 actual 是現在的型別。
 */
export function fieldProblems(properties: Readonly<Record<string, { type?: unknown } | undefined>>, fields: Fields):
  FieldProblem[] {
  const problems: FieldProblem[] = [];
  for (const [name, expected] of Object.entries(fields)) {
    const actual = properties[name]?.type;
    if (actual !== expected) problems.push({ name, expected, actual: typeof actual === "string" ? actual : null });
  }
  return problems;
}
