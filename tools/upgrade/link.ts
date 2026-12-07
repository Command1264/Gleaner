// README 的「加入更新 Gleaner」連結（1.1.2，2026-12-08 使用者同意）：部署按鈕建立的複本沒有 .github，
// 第一次升級前要把 .github/workflows/update.yml 加進複本。連結打開 GitHub「建立檔案」頁並預先填好檔名與內容，
// 使用者只要按 Commit。用相對路徑 ../../new/main：在誰的複本看 README，就指向誰的複本（2026-12-08 在測試複本實測）。
// GitHub 的 filename、value 預填參數沒有寫在官方文件裡，失效時照升級說明手動建立檔案。

/** README 裡連結的開頭（相對於 README 所在的 blob/main/）。 */
export const LINK_PREFIX = "../../new/main?filename=.github/workflows/update.yml&value=";

/** 檔案內容編成網址參數：encodeURIComponent 之外，Markdown 連結會誤判的括號與其他符號也編碼。 */
export function encodeValue(text: string): string {
  return encodeURIComponent(text).replace(/[()'*!~]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** update.yml 內容對應的 README 連結。換行一律用 LF：Windows 的 checkout 可能是 CRLF，連結內容要和 CI 算的一樣。 */
export function workflowLink(yml: string): string {
  return LINK_PREFIX + encodeValue(yml.replace(/\r\n/gu, "\n"));
}

/** 把 README 裡既有的連結換成新的；README 裡沒有或有不只一個時丟出錯誤。 */
export function replaceWorkflowLink(readme: string, link: string): string {
  const pattern = /\]\(\.\.\/\.\.\/new\/main\?filename=\.github\/workflows\/update\.yml&value=[^)\s]*\)/gu;
  const found = readme.match(pattern) ?? [];
  if (found.length !== 1) throw new Error(`README 裡要剛好有一個更新 workflow 連結，找到 ${found.length} 個`);
  return readme.replace(pattern, `](${link})`);
}
