/** 遠端 MCP 的 reread_card 回傳的資料（ADR 0009）；重抓的流程在 src/inbox/card-reread.ts。 */

/**
 * 一次最多重抓幾個網址：每個網址要 1～4 個 subrequest（網站、平台 API、Exa），加上讀卡片，要留在 Workers 的上限內。
 * 主題卡的來源較多時，其餘網址列在 skipped，用 from 再呼叫一次。
 */
export const MAX_REREAD_URLS = 4;
/** 每個網址回傳的文字上限（字元）；逐字稿另計。 */
export const MAX_REREAD_TEXT = 30_000;

export interface CardContent {
  title: string;
  category: string;
  tags: string[];
  urls: string[];
  /** 卡片內文（Markdown，和 Obsidian 匯出相同）。 */
  body: string;
  /** 收合區塊（逐字稿、畫面描述）：標題與內文。 */
  toggles: Array<{ label: string; text: string }>;
}

export interface RereadSource {
  url: string;
  /** site：網站或平台官方端點；exa：網站讀不到，改由 Exa 取得；none：沒讀到。 */
  via: "site" | "exa" | "none";
  /** Exa 補讀了什麼（YouTube 字幕、Threads 全文、被截斷的長文章全文）。 */
  extra?: "youtube" | "threads" | "article";
  text: string;
  truncated?: true;
  problem?: string;
}

export interface CardReread extends Omit<CardContent, "toggles"> {
  transcripts: Array<{ label: string; text: string }>;
  sources: RereadSource[];
  /** 這次沒有重抓的網址（超過 MAX_REREAD_URLS）；用 nextFrom 再呼叫一次。 */
  skipped: string[];
  nextFrom?: number;
}
