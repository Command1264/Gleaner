// 本機 Agent 經遠端 MCP 連線 Gleaner（#133 第 4 步，2026-12-11 使用者同意 Q45～Q50）。InboxDO 這一側：
// 1. 登入（Q46）：OAuth 登入頁（mcp/routes.ts）要求連線時，Bot 傳一則訊息附「允許」「拒絕」；登入頁查狀態，
//    允許後完成登入。10 分鐘內沒按就過期。
// 2. 提案（Q48）：Agent 用 propose_change 提出一項修改（或用 clear_undo 提出清掉來源的「已復原」紀錄，#216），先記成「待同意」並通知（附「同意」「拒絕」）；
//    使用者在 Telegram 或管理畫面按「同意」後在背景套用（照使用者自己修改的流程，可以全部復原），
//    套用時再檢查一次（例如要改名的分類已經被刪掉就不套用，說明原因）。
import { type AgentCardBody, type AgentEdit, type AgentFound, type AgentTaxonomy, type AgentCards, type ProposalState,
  type ProposalStatus, type SourceRef, MAX_CARD_BODY, PROPOSAL_STATE_TEXT, changeText, notionUrl, weakFind }
  from "../core/agent-tools.ts";
import { type CommandButton, type CommandPress, commandData } from "../core/command-buttons.ts";
import { GRANT_CHECK_DELAY, MAX_GRANT_CHECKS, checkGrant, grantKey, grantTag } from "../core/mcp-grant.ts";
import { type TaxonomyEdit, applyTaxonomyEdit, taxonomyView } from "../core/taxonomy.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import { MINIAPP_PATH } from "../miniapp/routes.ts";
import type { ProposalItem } from "../miniapp/types.ts";
import type { InboxHost } from "./host.ts";
import { retryDelay, statusOf } from "./store.ts";
import type { TaxonomyStore } from "./taxonomy.ts";
import type { TaxonomyJobs } from "./taxonomy-jobs.ts";
import { ORIGIN_KEY } from "./taxonomy-suggest.ts";

/** 登入要在幾秒內按「允許」。 */
export const LOGIN_SECONDS = 600;
/** 同時等按的登入最多幾個（避免有人一直開登入頁洗 Telegram 訊息）。 */
export const MAX_PENDING_LOGINS = 3;
/** 24 小時內最多開始幾次登入（登入頁誰都打得開，避免一直傳 Telegram 訊息）。 */
export const MAX_DAILY_LOGINS = 20;
/** 同時等同意的提案最多幾個。 */
export const MAX_PENDING_PROPOSALS = 20;
/** 程式名稱最多顯示幾個字元（名稱是程式自己填的）。 */
const MAX_CLIENT = 60;

type LoginRow = {
  id: number; secret: string; code: string; client: string; host: string; loopback: number; state: string;
  notice: string | null; notice_id: number | null; at: number; closed_at: number | null;
};
type ProposalRow = {
  id: number; edit: string; reason: string; client: string; state: ProposalState; message: string | null;
  notice: string | null; notice_id: number | null; at: number; closed_at: number | null;
};

export type LoginState = "pending" | "allowed" | "denied" | "expired" | "used" | "failed";

/** 換 token 後待檢查的授權（meta，JSON 陣列）。 */
const GRANT_CHECKS_KEY = "mcp_grant_checks";
type GrantCheck = { grant: string; due: number };

/** 套用一項修改（InboxDO.taxonomyAction）。 */
export type ApplyEdit = (edit: TaxonomyEdit, source: string) => Promise<{ done: boolean; message: string }>;

const parseEdit = (json: string): AgentEdit | null => {
  try {
    return JSON.parse(json) as AgentEdit;
  } catch {
    return null;
  }
};

/** 隨機字串（登入頁查狀態用，不放在網址列以外的地方）。 */
function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** 4 位數的代碼：登入頁和 Telegram 訊息上都顯示，使用者對照是不是同一次登入。 */
const randomCode = (): string => String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, "0");

/** 「處理中」按鈕的動作：按下沒有作用（只回應 Telegram，不顯示提示）。 */
const BUSY_ACTION = "busy";
/** 按下「允許」「同意」等按鈕後顯示在原位置的「處理中」按鈕（2026-12-12 使用者要求，同 /audit 的「正在套用…」）。 */
const busyButton = (kind: "mcp" | "proposal", id: number, text: string): CommandButton =>
  ({ text: `⏳ ${text}`, data: commandData(kind, BUSY_ACTION, id) });

const cleanClient = (name: string): string => name.replace(/[\s\u0000-\u001f]+/gu, " ").trim().slice(0, MAX_CLIENT) || "（沒有名稱）";

export class AgentAccess {
  private readonly host: InboxHost;
  private readonly store: TaxonomyStore;
  private readonly jobs: TaxonomyJobs;
  private readonly apply: ApplyEdit;
  /** OAuth 的 KV（OAUTH_KV）；沒有綁定時 undefined。 */
  private readonly oauthKv: () => KVNamespace | undefined;

  constructor(host: InboxHost, store: TaxonomyStore, jobs: TaxonomyJobs, apply: ApplyEdit,
    oauthKv: () => KVNamespace | undefined = () => undefined) {
    this.host = host;
    this.store = store;
    this.jobs = jobs;
    this.apply = apply;
    this.oauthKv = oauthKv;
  }

  // ── 登入 ─────────────────────────────────────────────

  private loginState(row: LoginRow): LoginState {
    if (row.state === "pending" || row.state === "allowed") {
      if (row.at + LOGIN_SECONDS < this.host.clock()) return "expired";
    }
    return row.state as LoginState;
  }

  /**
   * 開始一次登入：記下來並傳 Telegram 訊息（附「允許」「拒絕」）。回傳登入頁要用的 secret 與代碼；
   * 送不出訊息或等按的登入太多時回錯誤訊息。
   */
  async startLogin(request: { client: string; host: string; loopback: boolean }):
    Promise<{ ok: true; secret: string; code: string } | { ok: false; error: string }> {
    const { host } = this;
    const owner = host.owner;
    if (!owner || !host.telegram.token) return { ok: false, error: "Gleaner 沒有設定 Telegram，無法確認登入。" };
    const now = host.clock();
    const waiting = host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM mcp_logins WHERE state = 'pending' AND at > ?",
      now - LOGIN_SECONDS).one().n;
    if (waiting >= MAX_PENDING_LOGINS) return { ok: false, error: "等待確認的登入太多了，請先處理 Telegram 裡的登入訊息，或 10 分鐘後再試。" };
    const today = host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM mcp_logins WHERE at > ?", now - 86_400).one().n;
    if (today >= MAX_DAILY_LOGINS) return { ok: false, error: "今天的登入次數太多了，請明天再試。" };
    const secret = randomSecret();
    const code = randomCode();
    const client = cleanClient(request.client);
    const row = host.sql.exec<LoginRow>(`INSERT INTO mcp_logins (secret, code, client, host, loopback, at)
      VALUES (?, ?, ?, ?, ?, ?) RETURNING *`, secret, code, client, request.host.slice(0, 200), request.loopback ? 1 : 0, now).one();
    try {
      const id = await host.telegram.notify(owner, this.loginText(row), { buttons: this.loginButtons(row) });
      host.sql.exec("UPDATE mcp_logins SET notice_id = ?, notice = 'sent' WHERE id = ?", id, row.id);
    } catch (error) {
      host.sql.exec("UPDATE mcp_logins SET state = 'failed', closed_at = ? WHERE id = ?", now, row.id);
      log("WARN", "mcp_login_notice_failed", { status: statusOf(error) });
      return { ok: false, error: "Telegram 訊息送不出去，請稍後再試。" };
    }
    log("INFO", "mcp_login_started", { id: row.id, loopback: request.loopback });
    return { ok: true, secret, code };
  }

  private loginRow(secret: string): LoginRow | null {
    return this.host.sql.exec<LoginRow>("SELECT * FROM mcp_logins WHERE secret = ?", secret).toArray()[0] ?? null;
  }

  /** 登入頁查狀態。找不到時當成過期。 */
  loginStatus(secret: string): LoginState {
    const row = this.loginRow(secret);
    return row ? this.loginState(row) : "expired";
  }

  /** 登入頁完成登入：已允許、還沒過期、還沒用過時認領（只成功一次），回傳程式名稱；不能完成時回 null。 */
  finishLogin(secret: string): string | null {
    const row = this.host.sql.exec<{ client: string }>(`UPDATE mcp_logins SET state = 'used', closed_at = ? WHERE secret = ?
      AND state = 'allowed' AND at > ? RETURNING client`, this.host.clock(), secret, this.host.clock() - LOGIN_SECONDS).toArray()[0];
    if (row) log("INFO", "mcp_login_finished", {});
    return row?.client ?? null;
  }

  private loginText(row: LoginRow): string {
    const state = this.loginState(row);
    const head = `🔑 有程式要求連線 Gleaner 的 MCP\n程式：${row.client}（名稱是程式自己填的）\n`
      + `存取權會送到：${row.host}${row.loopback ? "（妳電腦上的程式）" : ""}\n代碼：${row.code}`;
    if (state === "allowed" || state === "used") return `${head}\n\n✅ 已允許。回到瀏覽器頁面，會自動完成登入。`;
    if (state === "denied") return `${head}\n\n已拒絕這次連線。`;
    if (state === "expired") return `${head}\n\n這次登入已經過期（${LOGIN_SECONDS / 60} 分鐘內沒有按）。`;
    return `${head}\n\n只有在妳剛剛自己開始登入、而且瀏覽器頁面上的代碼也是 ${row.code} 時，才按「允許」。`
      + "允許後這個程式可以讀分類樹和卡片標題，也可以提出修改，修改要再經妳同意才會套用。";
  }

  private loginButtons(row: LoginRow): CommandButton[] {
    if (this.loginState(row) !== "pending") return [];
    return [{ text: "允許", data: commandData("mcp", "allow", row.id) },
      { text: "拒絕", data: commandData("mcp", "deny", row.id), sameRow: true }];
  }

  /**
   * Telegram「允許」「拒絕」：同步認領（連按只有一次成功），按下的按鈕立刻變成「⏳ 允許中…」、其他按鈕收掉，
   * 不跳提示（2026-12-12 使用者要求），之後 alarm 把訊息改成結果。回傳按鈕上方的提示（空字串是不顯示），
   * 只有按鈕已經不能用時才提示原因。「處理中」按鈕再按沒有作用。
   */
  async pressLogin(press: CommandPress): Promise<string> {
    if (press.action === BUSY_ACTION) return "";
    const id = press.messageNumber;
    const row = this.host.sql.exec<LoginRow>("SELECT * FROM mcp_logins WHERE id = ?", id).toArray()[0];
    if (!row) return "找不到這次登入";
    const state = this.loginState(row);
    if (state !== "pending") {
      return state === "expired" ? "這次登入已經過期，請在電腦上重新登入" : state === "denied" ? "已經拒絕了" : "已經允許了";
    }
    const to = press.action === "allow" ? "allowed" : press.action === "deny" ? "denied" : null;
    if (!to) return "這個按鈕已經不能用了。";
    const claimed = this.host.sql.exec("UPDATE mcp_logins SET state = ?, notice = 'pressing' WHERE id = ? AND state = 'pending'", to, id);
    if (!claimed.rowsWritten) return "";
    log("INFO", "mcp_login_pressed", { id, allowed: to === "allowed" });
    await this.showBusy("mcp_logins", id, row.notice_id, this.loginText(row),
      busyButton("mcp", id, to === "allowed" ? "允許中…" : "拒絕中…"));
    return "";
  }

  /**
   * 按下後先把通知改成「處理中」：原本的文字加一個什麼都不做的按鈕（其他按鈕收掉）。認領時 notice 記 pressing，
   * alarm 不會在這之前送出結果、被這次編輯蓋回「處理中」；改完（或改不了）才排 alarm 送結果。
   */
  private async showBusy(table: "agent_proposals" | "mcp_logins", id: number, noticeId: number | null, text: string,
    button: CommandButton): Promise<void> {
    const { host } = this;
    try {
      if (host.owner && host.telegram.token && noticeId && host.store.pausedUntil("telegram_pause") <= host.clock()) {
        await host.telegram.edit(host.owner, text, noticeId, [button]);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
      }
      log("WARN", "agent_notice_busy_failed", { status: statusOf(error) });
    } finally {
      host.sql.exec(`UPDATE ${table} SET notice = 'pending' WHERE id = ? AND notice = 'pressing'`, id);
    }
  }

  // ── 提案 ─────────────────────────────────────────────

  private proposalRow(id: number): ProposalRow | null {
    return this.host.sql.exec<ProposalRow>("SELECT * FROM agent_proposals WHERE id = ?", id).toArray()[0] ?? null;
  }

  private status(row: ProposalRow): ProposalStatus {
    const edit = parseEdit(row.edit);
    return { id: row.id, change: edit ? changeText(edit) : "（讀不到這項修改）", reason: row.reason, state: row.state,
      message: row.message, at: new Date(row.at * 1000).toISOString() };
  }

  /** 建立待同意的提案並排通知。修改套不上目前的分類樹、或等同意的提案太多時回錯誤。 */
  propose(edit: TaxonomyEdit, reason: string, client: string): { ok: true; proposal: ProposalStatus } | { ok: false; error: string } {
    const { host } = this;
    const check = applyTaxonomyEdit(this.store.current(), edit);
    if (!check.ok) return { ok: false, error: `This change does not fit the current taxonomy: ${check.errors.join("; ")}` };
    return this.insert(edit, reason, client);
  }

  /** clear_undo（#216）：來源要存在、而且被復原過，才建立待同意的提案。 */
  proposeClearUndo(ref: SourceRef, reason: string, client: string): { ok: true; proposal: ProposalStatus } | { ok: false; error: string } {
    const found = this.host.organize.undoneSource(ref);
    if ("error" in found) return { ok: false, error: found.error };
    return this.insert({ kind: "clearUndo", key: found.key, title: found.title }, reason, client);
  }

  private insert(edit: AgentEdit, reason: string, client: string): { ok: true; proposal: ProposalStatus } | { ok: false; error: string } {
    const { host } = this;
    const waiting = host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM agent_proposals WHERE state IN ('pending', 'approved')")
      .one().n;
    if (waiting >= MAX_PENDING_PROPOSALS) {
      return { ok: false, error: `${waiting} proposals are already waiting for the user; wait until they decide.` };
    }
    const row = host.sql.exec<ProposalRow>(`INSERT INTO agent_proposals (edit, reason, client, notice, at) VALUES (?, ?, ?, 'pending', ?)
      RETURNING *`, JSON.stringify(edit), reason, cleanClient(client), host.clock()).one();
    log("INFO", "agent_proposal_created", { id: row.id, kind: edit.kind });
    return { ok: true, proposal: this.status(row) };
  }

  proposal(id: number): ProposalStatus | null {
    const row = this.proposalRow(id);
    return row ? this.status(row) : null;
  }

  pendingCount(): number {
    return this.host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM agent_proposals WHERE state = 'pending'").one().n;
  }

  /** Telegram「同意」「拒絕」：同 pressLogin，按下的按鈕變成「⏳ 套用中…」或「⏳ 拒絕中…」，其他按鈕收掉，不跳提示。 */
  async pressProposal(press: CommandPress): Promise<string> {
    if (press.action === BUSY_ACTION) return "";
    const action = press.action === "ok" ? "approve" : press.action === "no" ? "reject" : null;
    if (!action) return "這個按鈕已經不能用了。";
    const row = this.proposalRow(press.messageNumber);
    const result = this.act(press.messageNumber, action, "pressing");
    if (!result.done || !row) return result.message;
    await this.showBusy("agent_proposals", row.id, row.notice_id, this.proposalNotice(row).text,
      busyButton("proposal", row.id, action === "approve" ? "套用中…" : "拒絕中…"));
    return "";
  }

  /**
   * 同意或拒絕（Telegram 與管理畫面共用，同步認領，連按只有一次成功）。同意後在背景套用。
   * notice 是認領後通知的狀態：Telegram 按鈕用 pressing（先改成「處理中」再排送結果），管理畫面用 pending。
   */
  act(id: number, action: "approve" | "reject", notice: "pending" | "pressing" = "pending"): { done: boolean; message: string } {
    const row = this.proposalRow(id);
    if (!row) return { done: false, message: "找不到這個提案" };
    if (row.state !== "pending") return { done: false, message: `這個提案${PROPOSAL_STATE_TEXT[row.state]}` };
    const to = action === "approve" ? "approved" : "rejected";
    const claimed = this.host.sql.exec(`UPDATE agent_proposals SET state = ?, notice = ?, closed_at = ?
      WHERE id = ? AND state = 'pending'`, to, notice, to === "rejected" ? this.host.clock() : null, id);
    if (!claimed.rowsWritten) return { done: false, message: "正在處理，請稍候" };
    log("INFO", "agent_proposal_decided", { id, approved: to === "approved" });
    if (to === "rejected") return { done: true, message: "已拒絕這個提案" };
    const waits = this.jobs.active() && parseEdit(row.edit)?.kind !== "clearUndo";
    return { done: true, message: waits ? "上一個修改做完就套用…" : "正在套用…" };
  }

  // ── 授權保險（core/mcp-grant.ts） ──────────────────────────

  private grantChecks(): GrantCheck[] {
    try {
      const list = JSON.parse(this.host.store.metaText(GRANT_CHECKS_KEY) || "[]") as GrantCheck[];
      return Array.isArray(list) ? list.filter((c) => typeof c?.grant === "string" && typeof c.due === "number") : [];
    } catch {
      return [];
    }
  }

  private saveGrantChecks(list: GrantCheck[]): void {
    this.host.store.setMeta(GRANT_CHECKS_KEY, JSON.stringify(list.slice(-MAX_GRANT_CHECKS)));
  }

  /** Worker 換 token 成功後呼叫：記下這筆授權，回傳該檢查的時間（秒）。 */
  grantIssued(grant: string): number {
    const due = this.host.clock() + GRANT_CHECK_DELAY;
    this.saveGrantChecks([...this.grantChecks().filter((c) => c.grant !== grant), { grant, due }]);
    return due;
  }

  /** 使用者或程式撤銷了這筆授權：不用再檢查（不見是正常的，不能請使用者重新登入）。 */
  grantRevoked(grant: string): void {
    const list = this.grantChecks();
    if (list.some((c) => c.grant === grant)) this.saveGrantChecks(list.filter((c) => c.grant !== grant));
  }

  /**
   * 檢查到期的授權：期限錯就改回來；還是暫時版本或已經不見時，傳 Telegram 請使用者重新登入。
   * 通知遇到 Telegram 限流時留著下次再送，其他失敗只記 log。
   */
  async checkGrants(): Promise<void> {
    const { host } = this;
    const now = host.clock();
    const list = this.grantChecks();
    const due = list.filter((c) => c.due <= now);
    if (!due.length) return;
    const kv = this.oauthKv();
    const keep = list.filter((c) => c.due > now);
    for (const check of due) {
      if (!kv) break;
      const key = grantKey(check.grant);
      const listed = (await kv.list({ prefix: key })).keys.find((k) => k.name === key);
      const raw = await kv.get(key);
      const verdict = checkGrant(raw, listed?.expiration, now);
      log(verdict.state === "ok" ? "INFO" : "WARN", "mcp_grant_checked", { state: verdict.state, grant: grantTag(check.grant) });
      if (verdict.state === "fix" && raw !== null) {
        await kv.put(key, raw, { ...(verdict.expiration === null ? {} : { expiration: verdict.expiration }),
          ...(listed?.metadata === undefined ? {} : { metadata: listed.metadata }) });
      } else if (verdict.state === "lost" && !(await this.notifyLostGrant(verdict.client))) {
        keep.push({ grant: check.grant, due: Math.max(now + 1, host.store.pausedUntil("telegram_pause")) });
      }
    }
    this.saveGrantChecks(keep);
  }

  /** 請使用者重新登入。送出或確定送不出去時回 true，Telegram 限流（等一下再送）時回 false。 */
  private async notifyLostGrant(client: string): Promise<boolean> {
    const { host } = this;
    const owner = host.owner;
    if (!owner || !host.telegram.token) return true;
    if (host.store.pausedUntil("telegram_pause") > host.clock()) return false;
    try {
      await host.telegram.notify(owner, `⚠️ 剛才${client ? `「${client}」` : "本機 Agent"}連線 Gleaner 的登入沒有存好，`
        + "大約 1 小時後就會斷線。請在那個程式重新登入一次（Claude Code：執行 /mcp，選 gleaner，再選重新登入）。");
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
        return false;
      }
      log("WARN", "mcp_grant_notice_failed", { status: statusOf(error) });
      return true;
    }
  }

  // ── 背景 ─────────────────────────────────────────────

  /** 什麼時候要醒來：有同意了等套用的、有通知要送或要改、有授權要檢查。 */
  wakeAt(now: number): number[] {
    const out: number[] = [];
    const checks = this.grantChecks();
    if (checks.length) out.push(Math.max(now, Math.min(...checks.map((c) => c.due))));
    if (this.host.sql.exec("SELECT 1 FROM agent_proposals WHERE state = 'approved' LIMIT 1").toArray().length) out.push(now + 1);
    if (this.host.sql.exec(`SELECT 1 FROM agent_proposals WHERE notice = 'pending' UNION ALL
      SELECT 1 FROM mcp_logins WHERE notice = 'pending' LIMIT 1`).toArray().length) {
      out.push(Math.max(now, this.host.store.pausedUntil("telegram_pause")));
    }
    return out;
  }

  /** 背景的一小步（每次 alarm）：套用同意了的提案（一次一個、等前一個修改做完），送該送的通知。 */
  async step(): Promise<void> {
    const { host } = this;
    const approved = host.sql.exec<ProposalRow>("SELECT * FROM agent_proposals WHERE state = 'approved' ORDER BY id LIMIT 1")
      .toArray()[0];
    const edit = approved ? parseEdit(approved.edit) : null;
    // 清掉「已復原」紀錄不動分類樹，不用等分類樹的修改做完。
    if (approved && (edit?.kind === "clearUndo" || !this.jobs.active())) {
      const result = !edit ? { done: false, message: "讀不到這項修改" }
        : edit.kind === "clearUndo" ? await host.organize.clearUndo(edit.key) : await this.apply(edit, `agent:${approved.id}`);
      host.sql.exec("UPDATE agent_proposals SET state = ?, message = ?, closed_at = ?, notice = 'pending' WHERE id = ?",
        result.done ? "applied" : "failed", result.message, host.clock(), approved.id);
      log("INFO", "agent_proposal_applied", { id: approved.id, done: result.done });
    }
    for (const row of host.sql.exec<ProposalRow>("SELECT * FROM agent_proposals WHERE notice = 'pending' ORDER BY id").toArray()) {
      await this.sendNotice("agent_proposals", row.id, row.notice_id, () => this.proposalNotice(row), true);
    }
    for (const row of host.sql.exec<LoginRow>("SELECT * FROM mcp_logins WHERE notice = 'pending' ORDER BY id").toArray()) {
      if (!row.notice_id) continue;
      await this.sendNotice("mcp_logins", row.id, row.notice_id, () => ({ text: this.loginText(row), buttons: this.loginButtons(row) }), false);
    }
  }

  private appUrl(): string | null {
    const origin = this.host.store.metaText(ORIGIN_KEY);
    return origin ? `${origin}${MINIAPP_PATH}#taxonomy` : null;
  }

  private proposalNotice(row: ProposalRow): { text: string; buttons: CommandButton[] } {
    const s = this.status(row);
    const source = parseEdit(row.edit)?.kind === "clearUndo";
    const head = `🤖 ${row.client || "本機 Agent"} ${source ? "提出" : "提出修改分類樹："}\n${s.change}\n理由：${s.reason}`;
    if (row.state === "pending") {
      const buttons: CommandButton[] = [{ text: "同意", data: commandData("proposal", "ok", row.id) },
        { text: "拒絕", data: commandData("proposal", "no", row.id), sameRow: true }];
      const url = this.appUrl();
      if (url) buttons.push({ text: "打開分類分頁", data: "", url });
      if (source) return { text: `${head}\n\n同意後才會清掉；拒絕的話維持「已復原」，再分享也不會自動整理。`, buttons };
      const usage = taxonomyView(this.store.current(), null).usage;
      return { text: `${head}\n\n目前用量：分類 ${usage.categoryOptions}／${usage.limit}、標籤 ${usage.tagOptions}／${usage.limit}。`
        + "同意後才會套用，可以全部復原。", buttons };
    }
    if (row.state === "approved") return { text: `${head}\n\n已同意，正在套用…`, buttons: [busyButton("proposal", row.id, "套用中…")] };
    if (row.state === "rejected") return { text: `${head}\n\n已拒絕。`, buttons: [] };
    if (row.state === "applied") return { text: `${head}\n\n✅ ${row.message ?? "已套用。"}`, buttons: [] };
    return { text: `${head}\n\n沒有套用：${row.message ?? "原因不明"}`, buttons: [] };
  }

  /**
   * 送通知或改原本那則。先記 sending 再送；Telegram 限流（429，確定沒送出）時留著等限流結束再送，
   * 其他失敗記 failed、不重送。改不了原本那則時，提案另發一則（newIfEditFails），登入不另發。
   */
  private async sendNotice(table: "agent_proposals" | "mcp_logins", id: number, noticeId: number | null,
    content: () => { text: string; buttons: CommandButton[] }, newIfEditFails: boolean): Promise<void> {
    const { host } = this;
    if (host.store.pausedUntil("telegram_pause") > host.clock()) return;
    const owner = host.owner;
    if (!owner || !host.telegram.token) {
      host.sql.exec(`UPDATE ${table} SET notice = 'failed' WHERE id = ?`, id);
      return;
    }
    const claimed = host.sql.exec(`UPDATE ${table} SET notice = 'sending' WHERE id = ? AND notice = 'pending'`, id);
    if (!claimed.rowsWritten) return;
    const { text, buttons } = content();
    try {
      if (noticeId) {
        try {
          await host.telegram.edit(owner, text, noticeId, buttons);
          host.sql.exec(`UPDATE ${table} SET notice = 'sent' WHERE id = ?`, id);
          return;
        } catch (error) {
          if (error instanceof ApiError && error.status === 429) throw error;
          log("WARN", "agent_notice_edit_failed", { status: statusOf(error) });
          if (!newIfEditFails) {
            host.sql.exec(`UPDATE ${table} SET notice = 'failed' WHERE id = ?`, id);
            return;
          }
        }
      }
      const sent = await host.telegram.notify(owner, text, { buttons });
      host.sql.exec(`UPDATE ${table} SET notice = 'sent', notice_id = ? WHERE id = ?`, sent, id);
    } catch (error) {
      const limited = error instanceof ApiError && error.status === 429;
      if (limited) host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
      host.sql.exec(`UPDATE ${table} SET notice = ? WHERE id = ?`, limited ? "pending" : "failed", id);
      log("WARN", "agent_notice_failed", { status: statusOf(error) });
    }
  }

  // ── 讀取 ─────────────────────────────────────────────

  /** get_taxonomy：分類樹加上卡片張數（讀不到張數時是 null）。 */
  async taxonomy(): Promise<AgentTaxonomy> {
    const t = this.store.current();
    let counts: { categories: Record<string, number>; tags: Record<string, number>; at: number | null } | null = null;
    try {
      const got = await this.host.vault?.labelCounts?.();
      if (got && got.at !== null) counts = got;
    } catch (error) {
      log("WARN", "agent_counts_failed", { status: statusOf(error) });
    }
    return {
      version: this.store.currentVersion(),
      categories: t.categories.map((c) => ({ name: c.name, hint: c.hint, cards: counts ? counts.categories[c.name] ?? 0 : null })),
      tagGroups: t.tagGroups.map((g) => ({ name: g.name,
        tags: g.tags.map((tag) => ({ name: tag.name, guide: tag.guide, cards: counts ? counts.tags[tag.name] ?? 0 : null })) })),
      usage: taxonomyView(t, null).usage,
      countsAt: counts?.at ? new Date(counts.at * 1000).toISOString() : null,
      pendingProposals: this.pendingCount(),
    };
  }

  /** list_cards：某分類或標籤的卡片（用匯出的卡片，不讀 Notion）。 */
  async cards(field: "category" | "tag", name: string, limit: number, offset: number): Promise<AgentCards | null> {
    const got = await this.host.vault?.labelCards?.(field, name, limit, offset);
    if (!got || got.at === null) return null;
    return { total: got.total, offset, countsAt: new Date(got.at * 1000).toISOString(),
      cards: got.cards.map((c) => ({ title: c.title, url: notionUrl(c.id), category: c.category, tags: c.tags })) };
  }

  /** find_cards：和 /find 相同（VaultDO 的向量加關鍵字），不讀 Notion。 */
  async find(query: string, limit: number): Promise<AgentFound | { error: string }> {
    const vault = this.host.vault;
    if (!vault) return { error: "Card search is not available: Gleaner's Obsidian export is off." };
    let got;
    try {
      got = await vault.similarCards(query, limit, { keywords: true });
    } catch (error) {
      log("WARN", "agent_find_failed", { status: statusOf(error) });
      return { error: "Card search failed for now (the export service did not answer). Try again in a minute." };
    }
    if (!got) return { error: "Card search is not available right now. Try again in a minute." };
    return { weak: weakFind(got.cards), ...(got.keywordOnly ? { keywordOnly: true } : {}), cards: got.cards.map((c) => ({ title: c.title, url: notionUrl(c.id), category: c.category,
      tags: c.tags, score: c.score === null ? null : Math.round(c.score * 1000) / 1000, keyword: Boolean(c.keyword),
      sourceUrl: c.url ?? null, sections: c.sections ?? [] })) };
  }

  /** get_card：匯出時存下的卡片內容，不讀 Notion。 */
  async card(page: string): Promise<{ card: AgentCardBody | null } | { error: string }> {
    const read = this.host.vault?.cardBody;
    if (!read) return { error: "Cards are not available: Gleaner's Obsidian export is off." };
    let got;
    try {
      got = await read(page);
    } catch (error) {
      log("WARN", "agent_card_failed", { status: statusOf(error) });
      return { error: "The export service did not answer. Try again in a minute." };
    }
    if (!got) return { card: null };
    const truncated = got.body.length > MAX_CARD_BODY;
    return { card: { title: got.title, url: notionUrl(got.id), category: got.category, tags: got.tags, urls: got.urls,
      created: got.created, updated: got.updated, body: truncated ? got.body.slice(0, MAX_CARD_BODY) : got.body, truncated,
      exportedAt: got.at ? new Date(got.at * 1000).toISOString() : null } };
  }

  // ── 管理畫面 ─────────────────────────────────────────────

  /** 「分類」分頁的待處理建議裡，Agent 的提案（等同意與正在套用的）。 */
  list(): ProposalItem[] {
    return this.host.sql.exec<ProposalRow>("SELECT * FROM agent_proposals WHERE state IN ('pending', 'approved') ORDER BY id")
      .toArray().map((row) => {
        const s = this.status(row);
        return { id: row.id, client: row.client, change: s.change, reason: s.reason, state: row.state === "approved" ? "approved" : "pending" };
      });
  }
}
