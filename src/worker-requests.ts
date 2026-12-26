// Worker 請求數（用量計量）。webhook 與排程在呼叫 Durable Object 時就記了，其他請求（MCP、管理畫面、部署通知、首頁）在這裡累計，
// 再交給 InboxDO。沒通過驗證的請求只累計、不馬上交：否則外人亂打網址就能消耗 Durable Object 的額度。
import { WEBHOOK_PATH } from "./webhook.ts";
import { MCP_PATH } from "./mcp/routes.ts";
import { MINIAPP_PATH } from "./miniapp/routes.ts";
import { log } from "./log.ts";

/** 部署腳本通知新版本的路徑（index.ts）。 */
export const DEPLOYED_PATH = "/deployed";
/** 累計到這個數就交一次；沒有正常請求時，這是外人能造成的最多寫入次數（每 20 次請求 1 次）。 */
const FLUSH_AT = 20;
/** 還沒交給 InboxDO 的請求數，存在這個 Worker 實例的記憶體；實例被回收時會少算，所以仍標「約」。 */
let waiting = 0;

type Sink = { countWorkerRequests(n: number): unknown };

/** 這次請求結束後呼叫；要等的工作交給 wait（ctx.waitUntil），不拖慢也不影響回應。 */
export function countRequest(path: string, status: number, sink: () => Sink, wait: (work: Promise<unknown>) => void): void {
  // 進得了 InboxDO 的 webhook 由 ingest 或 pressButton 記；4xx 是還沒進去就被擋下。
  if (path === WEBHOOK_PATH && (status < 400 || status >= 500)) return;
  waiting++;
  const verified = status < 400 && (path === MCP_PATH || path === DEPLOYED_PATH || path.startsWith(`${MINIAPP_PATH}/api/`));
  if (!verified && waiting < FLUSH_AT) return;
  const n = waiting;
  waiting = 0;
  wait((async () => {
    try {
      await sink().countWorkerRequests(n);
    } catch {
      waiting += n;
      log("WARN", "worker_requests_not_counted", { count: n });
    }
  })());
}
