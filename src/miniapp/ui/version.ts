// 管理畫面是不是 Telegram 快取的舊畫面（#234）：畫面本身記下產生它的 Worker 版本（meta gleaner-version），
// 和資料（/app/api/dashboard）回傳的 Worker 版本不同，就是舊畫面。任一邊沒有版本時不判斷。

/** 畫面載入時的 Worker 版本（meta gleaner-version）；沒有時回空字串。 */
export function pageVersion(doc: { querySelector(selector: string): { content?: string } | null }): string {
  return doc.querySelector('meta[name="gleaner-version"]')?.content ?? "";
}

/** 畫面的版本和 Worker 的版本不同：要關掉重開才會載入新畫面。 */
export function isStalePage(page: string, worker: string | undefined): boolean {
  return Boolean(page && worker && page !== worker);
}
