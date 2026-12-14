// 網域黑名單（#115）：同一個網域連續 REFUSAL_LIMIT 次明確拒絕（401、403、451、Cloudflare 驗證頁）就列入，
// 30 天內不直接讀這個網域的網頁、改向 Exa 拿內容（#140；沒設定 Exa 或 Exa 也讀不到才轉人工）；30 天後下一次分享時試讀一次，成功就移出。
// 使用者用 /block 管理：沒有參數時列出清單，每個網站一個「移除」按鈕；「/block 網域」手動加入、「/block 移除 網域」手動移除。
// Telegram 的指令選單沒有子指令，點選單裡的指令會直接送出（官方文件 2026-12-03 查證），所以常用的動作做成按鈕。
// 白名單（#143）：白名單上的網域（含子網域）被拒絕幾次都不列入黑名單；預設是有專門讀法的平台，使用者用
// 「/block allow 網域」「/block unallow 網域」增減。「/block 網域」遇到白名單上的網域時先不封鎖，附「確定封鎖」按鈕。
import type { DomainAction } from "../miniapp/types.ts";
import type { InboxHost } from "./host.ts";
import { BLOCK_SECONDS, REFUSAL_LIMIT, type ProblemKind, domainHost, isDomainName } from "../core/fetch-problem.ts";
import { BLOCK_LIST_HEAD, BLOCK_LIST_NOTE } from "../core/status-text.ts";
import { formatLocal } from "../core/time.ts";
import { type DomainRow, type DomainRule, domainRule } from "../platforms/domains.ts";
import { log } from "../log.ts";

/** /status 與 /block 列出的黑名單網域。id 是 domains 的 rowid（「移除」按鈕用）。 */
export type BlockedDomain = {
  id: number;
  host: string;
  last_status: number | null;
  blocked_at: number;
};

/**
 * 「移除」按鈕的 callback_data：unblock:<domains.rowid>:<列入時間（整數秒）>（Telegram 限 64 bytes，網域可能更長，所以用 ID）。
 * 附列入時間：SQLite 會重用刪掉的 rowid，舊按鈕不能刪到後來加入的別的網域（#136）。
 */
export const UNBLOCK_PREFIX = "unblock:";
/** 以前的清單標題：已送出的舊 /block 清單仍以它們開頭，按鈕更新清單時也要認得（2026-12-08 兩度改寫標題）。 */
const LEGACY_LIST_HEADS = ["讀不到的網站（分享時不讀網頁，直接標「待人工補充」；30 天後自動再試）",
  "讀不到的網站（分享時不直接讀，改用 Exa 讀；沒設定 Exa 或 Exa 也讀不到才標「待人工補充」；30 天後自動再試）"];
const ADD_HINT = "要手動加入：/block 網域";
const EMPTY_LIST = `讀不到的網站清單是空的。${ADD_HINT}`;
/** 「/block remove 網域」的 remove 與別名。 */
const REMOVE_WORDS = new Set(["remove", "移除"]);
/** 「/block allow 網域」「/block unallow 網域」與中文別名（使用者 2026-12-03 決定）。 */
const ALLOW_WORDS = new Set(["allow", "允許"]);
const UNALLOW_WORDS = new Set(["unallow", "取消允許"]);
/** 預設白名單：有專門讀法（官方 API、oEmbed）的平台，誤封的代價大（整個平台 30 天不讀）。 */
export const DEFAULT_ALLOWED: readonly string[] = ["youtube.com", "youtu.be", "x.com", "twitter.com", "threads.net", "threads.com",
  "instagram.com", "facebook.com", "fb.watch", "bsky.app"];
/** 清單上「移出白名單」按鈕與「確定封鎖」按鈕的 callback_data（後面接網域；超過 64 bytes 的網域不附按鈕）。 */
export const UNALLOW_PREFIX = "unallow:";
export const FORCE_BLOCK_PREFIX = "forceblock:";
const MAX_CALLBACK_BYTES = 64;
const fitsButton = (prefix: string, host: string) => new TextEncoder().encode(prefix + host).length <= MAX_CALLBACK_BYTES;
/** 「/block 白名單上的網域」的提示；按鈕依這段文字找出網域。 */
const allowedPrompt = (host: string) =>
  `${host} 在白名單上，被拒絕也不會列入讀不到的網站。確定要封鎖的話，按下面的「確定封鎖」：會移出白名單並加入讀不到的網站。`;
const PROMPT_PATTERN = /^(\S+) 在白名單上，被拒絕也不會列入讀不到的網站。/u;
const FORCE_BLOCKED_NOTE = "（已確定封鎖）";

export class Domains {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  private row(domain: string): DomainRow | null {
    return this.host.sql.exec<DomainRow>("SELECT refusals, blocked_at, last_status FROM domains WHERE host = ?", domain)
      .toArray()[0] ?? null;
  }

  /** 這次要怎麼處理這個網域（一般讀取、黑名單、專門處理器）。白名單上的網域不看黑名單紀錄。 */
  rule(domain: string, now: number): DomainRule {
    return domainRule(domain, this.allowed(domain) ? null : this.row(domain), now);
  }

  /** 目前的白名單：預設的平台加上使用者加入的，扣掉使用者移出的（依預設順序，使用者加入的接在後面）。 */
  allowList(): string[] {
    const rows = this.host.sql.exec<{ host: string; removed: number }>(
      "SELECT host, removed FROM allowed_domains ORDER BY updated_at, host").toArray();
    const removed = new Set(rows.filter((r) => r.removed).map((r) => r.host));
    const added = rows.filter((r) => !r.removed && !DEFAULT_ALLOWED.includes(r.host)).map((r) => r.host);
    return [...DEFAULT_ALLOWED.filter((h) => !removed.has(h)), ...added];
  }

  /** 這個網域在不在白名單上（白名單上的網域的子網域也算，例如 m.facebook.com）。 */
  allowed(domain: string): boolean {
    return this.allowList().some((h) => domain === h || domain.endsWith(`.${h}`));
  }

  /**
   * 記下一次讀取的結果。kind 為 null：讀成功（或讀到了但沒有內容），連續次數歸零、移出黑名單。
   * refused：連續次數加一，達門檻就列入（或續期）黑名單。其他失敗（頁面不存在、暫時性錯誤、其他 4xx）不影響。
   */
  record(domain: string, kind: ProblemKind | null, status: number | null, now: number): void {
    const { sql } = this.host;
    if (kind === null) {
      // 還在黑名單期間（例如讀取途中剛用 /block 手動加入）不刪；30 天後試讀成功才移出（#136）。
      sql.exec("DELETE FROM domains WHERE host = ? AND (blocked_at IS NULL OR blocked_at <= ?)", domain, now - BLOCK_SECONDS);
      return;
    }
    if (kind !== "refused" || this.allowed(domain)) return;
    const refusals = (this.row(domain)?.refusals ?? 0) + 1;
    const blockedAt = refusals >= REFUSAL_LIMIT ? now : null;
    sql.exec(`INSERT INTO domains (host, refusals, last_status, blocked_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET refusals = excluded.refusals, last_status = excluded.last_status,
        blocked_at = excluded.blocked_at, updated_at = excluded.updated_at`, domain, refusals, status, blockedAt, now);
    if (refusals === REFUSAL_LIMIT) log("INFO", "domain_blocked", { refusals });
  }

  /** 目前在黑名單裡的網域（依列入時間）。 */
  blocked(): BlockedDomain[] {
    return this.host.sql.exec<BlockedDomain>(
      "SELECT rowid AS id, host, last_status, blocked_at FROM domains WHERE blocked_at IS NOT NULL ORDER BY blocked_at").toArray();
  }

  /** 清單的每一行：網域、最近一次狀態碼（手動加入的寫「手動加入」）、列入日期。網域前後留空白，Telegram 的自動連結才不會連到中文。 */
  lines(): string[] {
    return this.blocked().map((d) => `・ ${d.host} （${d.last_status === null ? "手動加入" : `HTTP ${d.last_status}`}，`
      + `${formatLocal(d.blocked_at, this.host.timeZone).slice(5, 10).replace("-", "/")} 起）`);
  }

  /** /block 沒有參數時的回覆：黑名單與白名單（按鈕見 buttons）。 */
  listText(): string {
    const lines = this.lines();
    const blocked = lines.length ? [BLOCK_LIST_HEAD, ...lines, BLOCK_LIST_NOTE, `按下面的按鈕移除。${ADD_HINT}`].join("\n") : EMPTY_LIST;
    const allow = this.allowList();
    return [blocked, "",
      `白名單（不論被拒絕幾次都不會列入讀不到的網站）：${allow.length ? ` ${allow.join(" 、 ")}` : "（空的）"}`,
      "要加入白名單：/block allow 網域；移出：按下面的按鈕或 /block unallow 網域"].join("\n");
  }

  /** /block 清單下方的按鈕：每個黑名單網站一個「移除」，每個白名單網域一個「移出白名單」。 */
  buttons(): Array<{ text: string; data: string }> {
    return [
      ...this.blocked().map((d) => ({ text: `移除 ${d.host}`, data: `${UNBLOCK_PREFIX}${d.id}:${Math.floor(d.blocked_at)}` })),
      ...this.allowList().filter((h) => fitsButton(UNALLOW_PREFIX, h)).map((h) => ({ text: `移出白名單 ${h}`, data: `${UNALLOW_PREFIX}${h}` })),
    ];
  }

  /** /block 的回覆要附哪些按鈕：清單（文字還是目前的清單）附清單按鈕；白名單提示附「確定封鎖」（還在白名單上時）。 */
  replyButtons(text: string): Array<{ text: string; data: string }> {
    if (text === this.listText()) return this.buttons();
    const host = PROMPT_PATTERN.exec(text)?.[1];
    if (host && !text.endsWith(FORCE_BLOCKED_NOTE) && this.allowed(host) && fitsButton(FORCE_BLOCK_PREFIX, host)) {
      return [{ text: `確定封鎖 ${host}`, data: `${FORCE_BLOCK_PREFIX}${host}` }];
    }
    return [];
  }

  /**
   * /block 指令（在 ingest 的交易內呼叫）：沒有參數列出清單；「/block 網域」手動加入；「/block remove 網域」手動移除。
   * 參數可以是網域或網址。指令的參數以英文為主（不必切輸入法），大小寫不拘；中文「移除」是別名（使用者 2026-12-03 決定）。
   */
  command(text: string, now: number): string {
    const args = text.trim().split(/\s+/u).slice(1);
    const word = (args[0] ?? "").toLowerCase();
    const action = REMOVE_WORDS.has(word) ? "remove" : ALLOW_WORDS.has(word) ? "allow" : UNALLOW_WORDS.has(word) ? "unallow" : "block";
    const arg = action === "block" ? args[0] ?? "" : args[1] ?? "";
    if (!arg) {
      if (action === "block") return this.listText();
      return `用法：/block ${action} 網域，例如「/block ${action} hkepc.com」。`;
    }
    const domain = domainHost(/^https?:\/\//iu.test(arg) ? arg : `https://${arg}`);
    if (!domain || !isDomainName(domain)) return `看不懂「${arg}」，請用網域或網址，例如「/block hkepc.com」。`;
    if (action === "remove") {
      return this.unblock(domain) ? `已把 ${domain} 移出讀不到的網站清單，之後分享會照常讀網頁。`
        : `讀不到的網站清單裡沒有 ${domain} 這個網域。`;
    }
    if (action === "allow") {
      this.allow(domain, now);
      return `已把 ${domain} 加入白名單：不論被拒絕幾次都不會列入讀不到的網站。`;
    }
    if (action === "unallow") {
      return this.unallow(domain, now) ? `已把 ${domain} 移出白名單：之後被拒絕會照常計入讀不到的網站。` : `白名單裡沒有 ${domain} 這個網域。`;
    }
    // 白名單上的網域：先不封鎖，附「確定封鎖」按鈕（#143，使用者 2026-12-03 決定要二次確認）。
    if (this.allowed(domain)) return allowedPrompt(domain);
    this.blockNow(domain, now);
    return `已把 ${domain} 加入讀不到的網站：之後分享改用 Exa 讀（Exa 也讀不到才標「待人工補充」），30 天後自動再試。`;
  }

  /**
   * 管理畫面（#52 第二版）的名單動作。input 是網域或網址；改到名單時同時更新還顯示清單的 /block 回覆。
   * 移除類（unblock、unallow）由畫面先跳確認；block 遇到白名單上的網域時不封鎖，回 confirm 讓畫面確認後送 forceblock。
   */
  appAction(action: DomainAction, input: string, now: number): { done: boolean; confirm: boolean; host: string | null; message: string } {
    const raw = input.trim();
    const domain = raw ? domainHost(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`) : null;
    if (!domain || !isDomainName(domain)) {
      return { done: false, confirm: false, host: null, message: `看不懂「${raw.slice(0, 100)}」，請輸入網域或網址，例如 hkepc.com。` };
    }
    const result = (done: boolean, message: string, confirm = false) => {
      if (done) this.refreshLists();
      return { done, confirm, host: domain, message };
    };
    switch (action) {
      case "block":
        if (this.allowed(domain)) {
          return result(false, `${domain} 在白名單上，被拒絕也不會列入讀不到的網站。確定要移出白名單並封鎖嗎？`, true);
        }
        this.blockNow(domain, now);
        return result(true, `已把 ${domain} 加入讀不到的網站。`);
      case "forceblock":
        this.forceBlock(domain, now);
        return result(true, `已封鎖 ${domain}：移出白名單並加入讀不到的網站。`);
      case "unblock":
        return this.unblock(domain) ? result(true, `已把 ${domain} 移出讀不到的網站，之後分享會先直接讀網頁。`)
          : result(false, `讀不到的網站裡沒有 ${domain}。`);
      case "allow":
        this.allow(domain, now);
        return result(true, `已把 ${domain} 加入白名單。`);
      case "unallow":
        return this.unallow(domain, now) ? result(true, `已把 ${domain} 移出白名單。`) : result(false, `白名單裡沒有 ${domain}。`);
    }
  }

  /** 手動加入黑名單。 */
  private blockNow(domain: string, now: number): void {
    this.host.sql.exec(`INSERT INTO domains (host, refusals, last_status, blocked_at, updated_at) VALUES (?, ?, NULL, ?, ?)
      ON CONFLICT(host) DO UPDATE SET refusals = excluded.refusals, blocked_at = excluded.blocked_at, updated_at = excluded.updated_at`,
    domain, REFUSAL_LIMIT, now, now);
    log("INFO", "domain_blocked_manually", {});
  }

  /** 加入白名單，並移出黑名單（之前的拒絕次數也清掉）。 */
  allow(domain: string, now: number): void {
    const { sql } = this.host;
    sql.exec(`INSERT INTO allowed_domains (host, removed, updated_at) VALUES (?, 0, ?)
      ON CONFLICT(host) DO UPDATE SET removed = 0, updated_at = excluded.updated_at`, domain, now);
    sql.exec("DELETE FROM domains WHERE host = ?", domain);
    log("INFO", "domain_allowed", {});
  }

  /** 移出白名單；預設的平台記成「使用者移出」。回傳原本在不在白名單上（只比對網域本身，不含子網域的規則）。 */
  unallow(domain: string, now: number): boolean {
    if (!this.allowList().includes(domain)) return false;
    const { sql } = this.host;
    if (DEFAULT_ALLOWED.includes(domain)) {
      sql.exec(`INSERT INTO allowed_domains (host, removed, updated_at) VALUES (?, 1, ?)
        ON CONFLICT(host) DO UPDATE SET removed = 1, updated_at = excluded.updated_at`, domain, now);
    } else {
      sql.exec("DELETE FROM allowed_domains WHERE host = ?", domain);
    }
    log("INFO", "domain_unallowed", {});
    return true;
  }

  /** 清單上的「移出白名單」按鈕：移出並更新還顯示清單的 /block 回覆。回傳有沒有移出。 */
  unallowButton(domain: string, now: number): boolean {
    if (!this.unallow(domain, now)) return false;
    this.refreshLists();
    return true;
  }

  /** 「確定封鎖」按鈕：移出白名單、加入黑名單，提示訊息註明已封鎖（拿掉按鈕），清單也更新。 */
  forceBlock(domain: string, now: number): void {
    this.unallow(domain, now);
    this.blockNow(domain, now);
    this.host.sql.exec(`UPDATE replies SET text = text || ?, state = 'pending', next_at = 0, attempts = 0
      WHERE telegram_id IS NOT NULL AND state IN ('sent', 'done') AND text = ?
        AND message_id IN (SELECT id FROM messages WHERE kind = 'block')`, `\n${FORCE_BLOCKED_NOTE}`, allowedPrompt(domain));
    this.refreshLists();
  }

  /** 把還顯示清單（黑名單或空清單開頭）的 /block 回覆改成目前的清單（排入編輯）。 */
  private refreshLists(): void {
    const text = this.listText();
    const heads = [BLOCK_LIST_HEAD, ...LEGACY_LIST_HEADS, EMPTY_LIST];
    this.host.sql.exec(`UPDATE replies SET text = ?, state = 'pending', next_at = 0, attempts = 0
      WHERE telegram_id IS NOT NULL AND state IN ('sent', 'done') AND text != ?
        AND (${heads.map(() => "substr(text, 1, length(?)) = ?").join(" OR ")})
        AND message_id IN (SELECT id FROM messages WHERE kind = 'block')`,
    text, text, ...heads.flatMap((h) => [h, h]));
  }

  /** 手動移出黑名單，回傳有沒有這個網域。 */
  unblock(domain: string): boolean {
    const found = this.host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM domains WHERE host = ?", domain).one().n > 0;
    this.host.sql.exec("DELETE FROM domains WHERE host = ?", domain);
    if (found) log("INFO", "domain_unblocked", {});
    return found;
  }

  /**
   * 「移除」按鈕：依 ID 移出黑名單，回傳網域（已經不在清單時回傳 null），
   * 並把還顯示清單的 /block 回覆改成新的清單（排入編輯）。
   */
  unblockId(id: number, stamp: number | null = null): string | null {
    const { sql } = this.host;
    const row = sql.exec<{ host: string; blocked_at: number }>(
      "SELECT host, blocked_at FROM domains WHERE rowid = ? AND blocked_at IS NOT NULL", id).toArray()[0];
    // 舊格式的按鈕（沒有列入時間，#136 之前送出的）照舊只看 ID。
    if (!row || (stamp !== null && Math.floor(row.blocked_at) !== stamp)) return null;
    sql.exec("DELETE FROM domains WHERE rowid = ?", id);
    log("INFO", "domain_unblocked", {});
    this.refreshLists();
    return row.host;
  }
}
