// 測試期間禁止任何對外連線：Worker 與 Durable Object 若呼叫 fetch，一律丟出錯誤。
// 對 Notion、Telegram 的測試都用注入的假 client 或假 fetcher。
globalThis.fetch = async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  throw new Error(`outbound fetch blocked in tests: ${new URL(url).hostname}`);
};
