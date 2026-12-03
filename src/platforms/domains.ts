// 網域的處理方式（#115）：一般讀取、黑名單（不讀，直接轉人工）、指定處理器（改用專門的程式取得內容）。
// 指定處理器是擴充點：之後要替某個網域改走官方 API、RSS 或專門的解析程式時，加進 DOMAIN_HANDLERS。
// 新增前先查證有沒有官方管道，並取得使用者同意、寫進平台查證 G8（AGENTS.md：不登入、不偽造 User-Agent）。
import { BLOCK_SECONDS } from "../core/fetch-problem.ts";
import type { PageMeta } from "../metadata.ts";

/** 網域黑名單的一列（InboxDO 的 domains 表）。 */
export type DomainRow = {
  refusals: number;
  blocked_at: number | null;
  last_status: number | null;
};

/** 某個網域的專門處理器：回傳讀到的內容（格式同 fetchMeta）。 */
export type DomainHandler = (url: string) => Promise<PageMeta | null>;

/** 網域 → 專門處理器。目前沒有任何網域需要。 */
export const DOMAIN_HANDLERS: ReadonlyMap<string, DomainHandler> = new Map();

/** 這次要怎麼處理這個網域。probe：黑名單到期，試讀一次（成功就移出）。 */
export type DomainRule =
  | { kind: "fetch"; probe?: true }
  | { kind: "blocked"; status: number | null }
  | { kind: "handler"; handler: DomainHandler };

/** 依網域與黑名單紀錄決定處理方式：專門處理器優先，其次是 30 天內的黑名單，其他一般讀取。 */
export function domainRule(host: string, row: DomainRow | null, now: number): DomainRule {
  const handler = DOMAIN_HANDLERS.get(host);
  if (handler) return { kind: "handler", handler };
  if (row?.blocked_at === null || row?.blocked_at === undefined) return { kind: "fetch" };
  if (now - row.blocked_at < BLOCK_SECONDS) return { kind: "blocked", status: row.last_status };
  return { kind: "fetch", probe: true };
}
