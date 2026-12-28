// Durable Object RPC 結果的釋放。官方 RPC lifecycle 文件：RPC 回傳任何物件時，系統都會加上釋放函式（Symbol.dispose），
// 用完要釋放，不能等垃圾回收；否則 workerd 記警告「An RPC stub was not disposed properly」（2026-12-01 正式環境 InboxDO 的 alarm 出現）。
// 只有基本型別（數字、字串、undefined 等）沒有釋放函式。

/**
 * 依序釋放 RPC 的 stub 與還沒取結果的呼叫（RpcPromise）。只要有一個沒釋放，Durable Object 就不能休眠，閒置時間照樣計費，
 * 直到 70～140 秒後被移出記憶體（#332，2026-12-29 本機 workerd 對照實驗）。
 */
export function disposeAll(stubs: readonly unknown[]): void {
  for (const stub of stubs) (stub as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
}

/**
 * 讀出 RPC 結果並立刻釋放：回傳一份資料副本（structuredClone 只複製字串鍵，不含釋放函式），再呼叫原物件的釋放函式。
 * Gleaner 的 RPC 方法只回傳一般資料（沒有函式或 stub），所以副本內容和原結果相同。
 */
export function released<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const dispose = (value as { [Symbol.dispose]?: unknown })[Symbol.dispose];
  if (typeof dispose !== "function") return value;
  const copy = structuredClone(value);
  dispose.call(value);
  return copy;
}
