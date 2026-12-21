// /audit：標籤與分類稽核（#14、#30，2026-12-04 使用者同意）。InboxDO 這一側：
// 1. 傳 /audit：先回「正在檢查…」，請 VaultDO 分很多小步排名（每步 CPU 都很小），每 20 張候選一批。
// 2. 第一批請 Claude Sonnet 判斷後顯示在同一則訊息；後面 AUDIT_LEAD 批在背景先判斷好（判斷結果依卡片快取，內容沒變就不再花錢）。
// 3. 「全部套用」按下後按鈕變成「正在套用…」，寫入 Notion、讀回確認後換成結果（只在確認後說「已更新」）；
//    「下一批」另發一則新訊息，和上一批的套用同時進行；連按、同時按都只會做一次（狀態用條件式 UPDATE 認領）。
// 4. 給使用者看過的卡片記在 VaultDO（文字與標籤沒變就不再列出）；套用成功的另外記新標籤。
// 自動稽核（ADR 0007 補充，2026-12-09 使用者同意，預設關閉）：每隔幾天自己開始一次稽核，不發聊天訊息，
// 一批一批判斷所有候選、判斷好直接套用（預算用完就停，下次再接著做）；跑完有改卡片時發靜音通知，附「全部復原」。
import { ApiError } from "../http.ts";
import { AUDIT_APPLYING_TEXT, AUDIT_CANDIDATES, AUDIT_LEAD, AUDIT_MAX, AUDIT_PREPARING_TEXT, AUDIT_PROPOSAL_SECONDS,
  AUDIT_RUNNING_TEXT, AUDIT_SKIPPED_TEXT, type AuditChange, type ApplyResult, type Labels, auditApplyText, auditArgs,
  type UndoResult, auditCandidatesText, auditNextLines, auditPrompt, auditProposalText, autoAuditNoticeText, autoAuditUndoneText,
  parseAudit } from "../core/audit.ts";
import { AUDIT_LEGACY_ACTIONS, type CommandButton, type CommandPress, auditApplyButtons, auditBusyButton, auditNextButton,
  autoAuditUndoButton } from "../core/command-buttons.ts";
import { PROVIDER_LABEL } from "../core/openai-config.ts";
import { type AuditCandidate, labelsKey } from "../core/vectors.ts";
import { authStatusOf, chargedCaches, chargedCost } from "../llm.ts";
import { log } from "../log.ts";
import { released } from "../rpc.ts";
import type { InboxHost } from "./host.ts";
import { retryDelay, statusOf } from "./store.ts";

export const AUDIT_CANCEL_TEXT = "已取消這份稽核建議，不套用；Notion 沒有變更。";
export const AUDIT_NONE_TEXT = "沒有可以套用的稽核建議（已經套用、取消，或超過 7 天）；請重新傳 /audit。";
const AUDIT_BUSY_TEXT = "正在套用，請稍候。";
const AUDIT_DONE_TEXT = "這批已經套用過了。";
const AUDIT_STALE_TEXT = "這個按鈕已經不能用了；要繼續檢查請傳 /audit。";
const AUDIT_LEGACY_TEXT = "這個按鈕是舊版的；請重新傳 /audit。";
/** 每次執行最多呼叫 VaultDO 排名幾步（每步一小段）；沒排完下一次 alarm 接著做（InboxDO 這邊每次的 CPU 也要小）。 */
const RANK_CALLS_PER_RUN = 60;
/** 目前這次 /audit（audit_runs.id）。 */
const RUN_KEY = "audit_run";
/** 有批次的畫面正在送出、這次沒排入：稍後再排一次。 */
const DIRTY_KEY = "audit_dirty";
/** 記錄到 VaultDO 失敗後，這個時間（秒）之後再試。 */
const MARK_RETRY_KEY = "audit_mark_retry";
const MARK_RETRY_SECONDS = 60;
/** 背景工作正在跑時，備用的 alarm 在幾秒後。 */
const BACKGROUND_CHECK_SECONDS = 60;
/** 上一次自動稽核開始（或因為不能用 Claude 而略過）的時間（秒）。 */
const AUTO_LAST_KEY = "audit_auto_at";
/** 自動稽核到期、但使用者的 /audit 還在進行時，幾秒後再看一次。 */
const AUTO_RETRY_SECONDS = 3600;
const AUTO_UNDO_STALE_TEXT = "這個按鈕已經不能用了。";
/**
 * 還沒記到 VaultDO 的批次：看過的還沒記，或套用成功的筆數比已記的多（不分是哪一次 /audit）。
 * 自動稽核的批次沒有訊息，判斷過就算看過（Claude 代替使用者看過）。
 */
const UNMARKED = `(message_id IS NOT NULL OR run IN (SELECT id FROM audit_runs WHERE auto = 1)) AND ((marked = 0 AND state IN ('shown', 'applying', 'applied', 'cancelled', 'skipped'))
  OR (SELECT count(*) FROM json_each(results) WHERE json_extract(value, '$.result') = 'applied') > applied_marked)`;

type Candidate = AuditCandidate & { hash: string };
type RunRow = { id: number; message_id: string; job: string | null; phase: string; cards: number; vectors: number; judged: number;
  total: number; auto: number; notice: string | null; notice_id: number | null; undo: string | null; undo_results: string };
type BatchRow = { id: number; run: number; seq: number; message_id: string | null; state: string; candidates: string | null;
  changes: string | null; note: string | null; results: string; todo: string; apply_reply: string | null; advanced: number;
  marked: number; view: string | null; settled: number; shown_at: number; applied_marked: number };
interface View { text: string; buttons: CommandButton[] }

const sameLabels = (a: Labels, b: Labels): boolean => a.category === b.category
  && a.tags.length === b.tags.length && [...a.tags].sort().join("\n") === [...b.tags].sort().join("\n");
const parse = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};
/** 判斷快取的 key：轉向量文字的雜湊加上分類與標籤（任何一個改了就要重新判斷）。 */
const judgedKey = (c: Candidate): string => `${c.hash}\n${labelsKey(c.category, c.tags)}`;

export class Audit {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  private run(id: number | null = null): RunRow | null {
    const runId = id ?? this.host.store.meta(RUN_KEY);
    if (!runId) return null;
    return this.host.sql.exec<RunRow>("SELECT * FROM audit_runs WHERE id = ?", runId).toArray()[0] ?? null;
  }

  private batch(id: number): BatchRow | null {
    return this.host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE id = ?", id).toArray()[0] ?? null;
  }

  /** 改批次的欄位；狀態改了畫面也要重排（settled 歸零）。 */
  private update(id: number, fields: Record<string, string | number | null>): void {
    const keys = Object.keys(fields);
    this.host.sql.exec(`UPDATE audit_batches SET ${keys.map((k) => `${k} = ?`).join(", ")}, settled = 0 WHERE id = ?`,
      ...keys.map((k) => fields[k]), id);
  }

  // ── 畫面 ──────────────────────────────────────────────────────────────

  private changesOf(b: BatchRow): AuditChange[] {
    return parse<AuditChange[]>(b.changes, []);
  }

  private resultsOf(b: BatchRow): ApplyResult[] {
    return parse<ApplyResult[]>(b.results, []);
  }

  /** 還沒處理（套用或略過）的建議編號。 */
  private open(b: BatchRow): number[] {
    const done = new Set(this.resultsOf(b).map((r) => r.n));
    return this.changesOf(b).map((_, i) => i + 1).filter((n) => !done.has(n));
  }

  private expired(b: BatchRow): boolean {
    return b.shown_at > 0 && this.host.clock() - b.shown_at > AUDIT_PROPOSAL_SECONDS;
  }

  /** 這批之後還有沒有下一批，以及「下一批」按鈕還能不能用（只有目前這次 /audit 最新顯示的那批有）。 */
  private nextInfo(b: BatchRow, run: RunRow | null): { remaining: number; canNext: boolean } {
    if (!run) return { remaining: 0, canNext: false };
    const remaining = Math.max(0, run.total - (b.seq + 1) * AUDIT_CANDIDATES);
    const active = this.host.store.meta(RUN_KEY) === run.id;
    return { remaining, canNext: active && run.phase === "ready" && !b.advanced && remaining > 0 };
  }

  /** 一批目前的畫面（文字與按鈕）。 */
  private view(b: BatchRow): View {
    const run = this.run(b.run);
    // 還沒判斷好：第一批是 /audit 那則（正在檢查），之後的批次是新訊息（正在準備）。
    if (b.state === "waiting") return { text: (b.seq === 0 ? AUDIT_RUNNING_TEXT : AUDIT_PREPARING_TEXT).replace("Claude", this.by()), buttons: [] };
    // 排名失敗、讀不到候選：只有說明。
    if (b.candidates === null) return { text: b.note ?? AUDIT_NONE_TEXT, buttons: [] };
    const { remaining, canNext } = this.nextInfo(b, run);
    const next = canNext ? [auditNextButton(b.id)] : [];
    const candidates = parse<Candidate[]>(b.candidates, []);
    const stats = { cards: run?.cards ?? 0, done: run?.vectors ?? 0, candidates: candidates.length,
      judged: (run?.judged ?? 0) + Math.min(run?.total ?? 0, (b.seq + 1) * AUDIT_CANDIDATES), remaining };
    // 不能請 Claude 判斷（預算用完、暫停、失敗）：只列向量候選，不能套用。
    if (b.note) {
      return { text: [auditCandidatesText(candidates, stats, b.note, this.by()), ...(canNext ? auditNextLines(remaining) : [])].join("\n"),
        buttons: next };
    }
    const changes = this.changesOf(b);
    const results = this.resultsOf(b);
    if (b.state === "applied") return { text: auditApplyText(results, canNext ? remaining : 0), buttons: next };
    if (b.state === "cancelled") return { text: [AUDIT_CANCEL_TEXT, ...(canNext ? auditNextLines(remaining) : [])].join("\n"), buttons: next };
    const open = this.open(b);
    const applicable = b.state === "shown" && open.length > 0 && !this.expired(b);
    const lines = [auditProposalText(changes, stats, { apply: applicable, next: canNext, by: this.by() })];
    if (results.length) lines.push("", `已處理第 ${results.map((r) => r.n).join("、")} 筆（結果見各自的回覆）。`);
    if (b.state === "skipped") lines.push("", AUDIT_SKIPPED_TEXT);
    if (b.state === "applying") return { text: lines.join("\n"), buttons: [auditBusyButton(b.id), ...next] };
    return { text: lines.join("\n"), buttons: [...(applicable ? auditApplyButtons(b.id) : []), ...next] };
  }

  /** 這則訊息（某一批）目前的按鈕；不是批次的訊息（打字的 apply、cancel）沒有按鈕。 */
  buttons(messageId: string): CommandButton[] {
    const b = this.host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE message_id = ?", messageId).toArray()[0];
    return b ? this.view(b).buttons : [];
  }

  /**
   * 把有變化的批次畫面排入送出或編輯（同步，不等任何 I/O）。判斷好、已經有訊息的批次在這裡開始顯示（shown，7 天有效）。
   * 回覆正在送出時先不排（送完會覆蓋），記下稍後再排。畫面不會再變（沒有按鈕、不在套用中）就收尾（settled）。
   */
  private render(): void {
    const { host } = this;
    const now = host.clock();
    let dirty = false;
    const rows = host.sql.exec<BatchRow>(
      "SELECT * FROM audit_batches WHERE settled = 0 AND message_id IS NOT NULL").toArray();
    for (let b of rows) {
      if (b.state === "judged") {
        host.sql.exec("UPDATE audit_batches SET state = 'shown', shown_at = ? WHERE id = ? AND state = 'judged'", now, b.id);
        b = this.batch(b.id)!;
      }
      const v = this.view(b);
      const signature = JSON.stringify(v);
      if (signature !== b.view) {
        const reply = host.sql.exec<{ state: string }>("SELECT state FROM replies WHERE message_id = ?", b.message_id).toArray()[0];
        if (!reply) continue;
        if (reply.state === "sending") {
          dirty = true;
          continue;
        }
        // 第一次送出結果不明（review）或被拒絕（blocked）：不再動它，免得補發成兩則。
        if (["pending", "sent", "done"].includes(reply.state)) {
          host.sql.exec(`UPDATE replies SET text = ?, state = 'pending', next_at = 0, attempts = 0, reason = NULL, last_at = ?
            WHERE message_id = ?`, v.text, now, b.message_id);
        }
        host.sql.exec("UPDATE audit_batches SET view = ? WHERE id = ?", signature, b.id);
      }
      if (!v.buttons.length && !["waiting", "judged", "applying"].includes(b.state)) {
        host.sql.exec("UPDATE audit_batches SET settled = 1 WHERE id = ?", b.id);
      }
    }
    // 每次 alarm 都會跑到這裡：值沒變就不寫（DO 每天的寫入列數有限）。
    if (host.store.meta(DIRTY_KEY) !== (dirty ? 1 : 0)) host.store.setMeta(DIRTY_KEY, dirty ? 1 : 0);
  }

  // ── 指令與按鈕（同步，立刻決定） ─────────────────────────────────────────

  /**
   * 還沒決定文字的 /audit 指令：開始新的稽核、套用或取消最新那批；再把批次畫面排入送出。在送出回覆之前呼叫。
   * 批次的訊息（第一批的 /audit 那則與之後的新訊息）由 render 決定文字。
   */
  queue(): void {
    const { host } = this;
    const rows = host.sql.exec<{ message_id: string; raw_text: string }>(`SELECT r.message_id, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind = 'audit' AND r.state = 'pending' AND r.text = ''
        AND NOT EXISTS (SELECT 1 FROM audit_batches b WHERE b.message_id = r.message_id)`).toArray();
    for (const row of rows) {
      const args = auditArgs(row.raw_text);
      if (args.kind === "run") {
        this.start(row.message_id);
        continue;
      }
      const latest = this.latest();
      let text: string;
      if (args.kind === "cancel") text = latest ? this.cancel(latest) || AUDIT_CANCEL_TEXT : AUDIT_NONE_TEXT;
      else text = latest ? this.claimApply(latest, args.numbers, row.message_id) || AUDIT_APPLYING_TEXT : AUDIT_NONE_TEXT;
      if (text === AUDIT_DONE_TEXT) text = AUDIT_NONE_TEXT;
      host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", text, row.message_id);
    }
    this.render();
  }

  /** 目前這次 /audit 最新顯示的那批。 */
  private latest(): BatchRow | null {
    const run = this.run();
    if (!run) return null;
    return this.host.sql.exec<BatchRow>(`SELECT * FROM audit_batches WHERE run = ? AND message_id IS NOT NULL
      ORDER BY seq DESC LIMIT 1`, run.id).toArray()[0] ?? null;
  }

  /**
   * 開始新的稽核：舊的那次還沒套用的批次改成「沒有套用」、拿掉按鈕（套用中的照樣做完）。
   * auto：自動稽核，沒有聊天訊息（第一批的 message_id 是 NULL）。
   */
  private start(messageId: string, auto = false): void {
    const { host } = this;
    const now = host.clock();
    host.storage.transactionSync(() => {
      const old = this.run();
      if (old) {
        for (const b of host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? AND settled = 0", old.id).toArray()) {
          this.update(b.id, { state: b.state === "shown" && b.changes && this.open(b).length ? "skipped" : b.state });
        }
        // 沒給使用者看過、還沒套用的批次用不到了（判斷結果留在 audit_judged）。
        // 自動稽核正在套用或套用過的批次留著：照樣套用完，通知與「全部復原」要用。
        host.sql.exec("DELETE FROM audit_batches WHERE run = ? AND message_id IS NULL AND state IN ('waiting', 'judged')", old.id);
      }
      const run = host.sql.exec<{ id: number }>("INSERT INTO audit_runs (message_id, at, auto) VALUES (?, ?, ?) RETURNING id",
        messageId, now, auto ? 1 : 0).one().id;
      host.sql.exec("INSERT INTO audit_batches (run, seq, message_id) VALUES (?, 0, ?)", run, auto ? null : messageId);
      host.store.setMeta(RUN_KEY, run);
    });
  }

  /** 使用者按下 /audit 的按鈕：認領動作、改狀態（同步），回傳按鈕提示（空字串是不顯示）。畫面由 queue 排入。 */
  press(press: CommandPress): string {
    if (AUDIT_LEGACY_ACTIONS.includes(press.action)) return AUDIT_LEGACY_TEXT;
    if (press.action === "auto-undo") return this.claimUndo(press.messageNumber);
    const b = this.batch(press.messageNumber);
    if (!b) return AUDIT_STALE_TEXT;
    if (press.action === "b-busy") return b.state === "applying" ? AUDIT_BUSY_TEXT : "";
    if (press.action === "b-apply") return this.claimApply(b, "all", null);
    if (press.action === "b-cancel") return this.cancel(b);
    if (press.action === "b-next") return this.next(b);
    return AUDIT_STALE_TEXT;
  }

  // ── 管理畫面（#52 第五版） ──────────────────────────────────────────────

  /**
   * 一批在管理畫面上的狀態（和按鈕同一套條件）：還能不能套用或不套用、是不是正在套用、能不能按「下一批」
   * （目前這次 /audit 最新顯示的那批，後面還有候選）；note 是 Claude 沒判斷時的說明。
   */
  appState(id: number): { canApply: boolean; applying: boolean; canNext: boolean; remaining: number; note: string | null } {
    const b = this.batch(id);
    if (!b) return { canApply: false, applying: false, canNext: false, remaining: 0, note: null };
    const { canNext: next, remaining } = this.nextInfo(b, this.run(b.run));
    // 還在判斷的那批（聊天室顯示「正在準備」）沒有按鈕，畫面也一樣。
    const canNext = next && b.message_id !== null && b.state !== "waiting";
    return { canApply: b.state === "shown" && !b.note && this.changesOf(b).length > 0 && this.open(b).length > 0 && !this.expired(b),
      applying: b.state === "applying", canNext, remaining, note: b.note };
  }

  /**
   * 管理畫面的「全部套用」「套用」（其中一筆）與「不套用」：和 /audit 的按鈕同一套認領規則（連按或同時按只有一次成功）。
   * 成功時重排這批在聊天室的訊息（之後由背景的 fill 套用並送出）。
   */
  appAction(id: number, action: "apply" | "cancel" | "next", n: number | null): { done: boolean; message: string } {
    const b = this.batch(id);
    if (!b) return { done: false, message: AUDIT_NONE_TEXT };
    const refused = action === "cancel" ? this.cancel(b) : action === "next" ? this.next(b)
      : this.claimApply(b, n === null ? "all" : [n], null);
    if (refused) return { done: false, message: refused };
    this.render();
    if (action === "next") return { done: true, message: "正在準備下一批，好了會出現在這裡（聊天室也會另發一則）。" };
    const picked = action === "apply" ? parse<number[]>(this.batch(id)?.todo ?? "[]", []).length : 0;
    return { done: true, message: action === "cancel" ? AUDIT_CANCEL_TEXT
      : `開始套用 ${picked} 筆建議到 Notion，寫入後讀回確認；完成後每筆會標出結果。` };
  }

  /** 稽核的背景進度（管理畫面自動更新用）：正在套用、正在檢查或準備下一批；都沒有時為 null。 */
  progressText(): string | null {
    const applying = this.host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE state = 'applying'").toArray();
    if (applying.length) {
      return `正在套用稽核建議到 Notion：還有 ${applying.reduce((sum, b) => sum + parse<number[]>(b.todo, []).length, 0)} 筆`;
    }
    const run = this.run();
    if (run?.auto) {
      if (this.autoFinished(run)) return null;
      if (run.phase === "ranking") return "自動稽核：正在用卡片向量找候選";
      const done = this.host.sql.exec<{ n: number }>("SELECT count(*) AS n FROM audit_batches WHERE run = ? AND state != 'waiting'",
        run.id).one().n;
      return `自動稽核：已判斷 ${done} 批，共 ${Math.max(1, Math.ceil(run.total / AUDIT_CANDIDATES))} 批`;
    }
    const waiting = run ? this.host.sql.exec<BatchRow>(`SELECT * FROM audit_batches WHERE run = ? AND state = 'waiting'
      AND message_id IS NOT NULL ORDER BY seq LIMIT 1`, run.id).toArray()[0] : undefined;
    if (!run || !waiting || run.phase === "failed") return null;
    return waiting.seq === 0 ? `正在檢查標籤與分類：用卡片向量找候選，再請 ${this.by()} 判斷，大約要 1 分鐘`
      : `正在準備下一批：請 ${this.by()} 判斷這批可疑的卡片`;
  }

  /**
   * 認領套用：只有顯示中、還沒過期、還有沒處理的建議時，才把狀態從 shown 改成 applying（條件式 UPDATE，
   * 連按或同時按只有一次成功）。replyId 是打字的「/audit apply」那則（套用完把結果填進去）。成功回空字串。
   */
  private claimApply(b: BatchRow, numbers: number[] | "all", replyId: string | null): string {
    if (b.state === "applying") return AUDIT_BUSY_TEXT;
    if (b.state === "applied") return AUDIT_DONE_TEXT;
    if (b.state !== "shown" || b.note || this.expired(b) || !this.changesOf(b).length) return AUDIT_NONE_TEXT;
    const open = this.open(b);
    if (!open.length) return AUDIT_DONE_TEXT;
    const picked = numbers === "all" ? open : numbers.filter((n) => open.includes(n));
    if (!picked.length) return `請用 1～${this.changesOf(b).length} 之間、還沒套用過的編號。`;
    const claimed = this.host.sql.exec(`UPDATE audit_batches SET state = 'applying', todo = ?, apply_reply = ?, settled = 0
      WHERE id = ? AND state = 'shown'`, JSON.stringify(picked), replyId, b.id);
    return claimed.rowsWritten ? "" : AUDIT_BUSY_TEXT;
  }

  private cancel(b: BatchRow): string {
    if (b.state === "applying") return AUDIT_BUSY_TEXT;
    if (b.state !== "shown" || b.note || !this.open(b).length) return AUDIT_NONE_TEXT;
    const claimed = this.host.sql.exec("UPDATE audit_batches SET state = 'cancelled', settled = 0 WHERE id = ? AND state = 'shown'", b.id);
    return claimed.rowsWritten ? "" : AUDIT_NONE_TEXT;
  }

  /**
   * 「下一批」：只有目前這次 /audit 最新那批、還有下一批時有效（advanced 從 0 改成 1 只會成功一次）。
   * 這批還沒套用就改成「沒有套用」（正在套用的照樣做完）；下一批另發一則新訊息，接在 /audit 那則指令下。
   */
  private next(b: BatchRow): string {
    const { host } = this;
    const run = this.run(b.run);
    if (!this.nextInfo(b, run).canNext || !run) return AUDIT_STALE_TEXT;
    const following = host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? AND seq = ?", run.id, b.seq + 1)
      .toArray()[0];
    if (!following) return AUDIT_STALE_TEXT;
    const claimed = host.sql.exec("UPDATE audit_batches SET advanced = 1, settled = 0 WHERE id = ? AND advanced = 0", b.id);
    if (!claimed.rowsWritten) return AUDIT_STALE_TEXT;
    if (b.state === "shown" && b.changes && this.open(b).length) this.update(b.id, { state: "skipped" });
    const chat = host.owner ?? 0;
    const id = `${run.message_id}:b${following.id}`;
    const at = new Date(host.clock() * 1000).toISOString();
    host.storage.transactionSync(() => {
      host.sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at) VALUES (?, ?, '/audit', 'audit', ?, ?)
        ON CONFLICT(id) DO NOTHING`, id, chat, at, at);
      host.sql.exec(`INSERT INTO replies (message_id, chat_id, text, state, last_at) VALUES (?, ?, ?, 'pending', ?)
        ON CONFLICT(message_id) DO NOTHING`, id, chat, AUDIT_PREPARING_TEXT.replace("Claude", this.by()), host.clock());
      this.update(following.id, { message_id: id });
    });
    return "";
  }

  // ── 背景工作（要等 VaultDO、Claude 或 Notion） ─────────────────────────────

  /**
   * 排名、判斷、套用、記下看過的卡片，再把畫面排入並送出。套用與判斷各自同時只跑一個，彼此不用等：
   * 哪一個先做完就先更新畫面，下一批判斷好了不用等上一批套用完（2026-12-05 使用者回報）。
   */
  async fill(): Promise<void> {
    const { host } = this;
    this.startAutoIfDue();
    this.queue();
    // 已經在跑的工作只要求它再跑一次、不等它（kick）：誰都不會被正在套用的 Notion 寫入卡住。
    // 資料安全靠認領（條件式 UPDATE）與同名工作只跑一個；做完排下一次 alarm 接著做剩下的。
    const then = async (name: string, work: () => Promise<void>) => {
      await host.replies.kick(name, work);
      await host.replies.kick("audit-mark", () => this.markShown());
      this.render();
      await host.replies.flushReplies({ commandsOnly: true });
      // 還有工作就排 alarm；只能提早（scheduleAt），不能用 scheduleNext 重算，否則會刪掉別的模組剛排好的 alarm。
      const at = this.wakeAt(host.clock());
      if (at.length) await host.schedule.scheduleAt(Math.min(...at));
    };
    // 自動稽核有事要做（送通知、復原）時才排：沒事做的工作做完也會觸發記錄，套用途中會多記一次。
    await Promise.all([then("audit-apply", () => this.applyAll()), then("audit-judge", () => this.judgeNext()),
      ...(this.autoRuns().length ? [then("audit-auto", () => this.autoWork())] : [])]);
  }

  /** 還有背景工作時馬上醒來（排名、範圍內還沒判斷的批次、套用中斷、還沒記的看過、畫面要重排），以及自動稽核要做的事。 */
  wakeAt(now: number): number[] {
    return [...this.workWakeAt(now), ...this.autoWakeAt(now)];
  }

  private workWakeAt(now: number): number[] {
    const { host } = this;
    const run = this.run();
    if (host.store.meta(DIRTY_KEY)) return [now + 1];
    // 工作已經在背景跑時不必馬上醒來（做完會自己排下一次），否則 alarm 會一直立刻醒來空轉；
    // 只排 BACKGROUND_CHECK_SECONDS 後備用：背景工作中途被回收時，由那次 alarm 接著做。
    const soon = (name: string) => host.replies.isRunning(name) ? now + BACKGROUND_CHECK_SECONDS : now;
    if (host.sql.exec("SELECT 1 FROM audit_batches WHERE state = 'applying' LIMIT 1").toArray().length) {
      return [soon("audit-apply")];
    }
    if (run?.phase === "ranking") return [soon("audit-judge")];
    if (run?.phase === "ready" && this.waitingBatch(run)) return [soon("audit-judge")];
    // 沒有進行中的稽核時，之前稽核還沒記到 VaultDO 的紀錄也要補記。
    return this.markWakeAt(now);
  }

  /** 範圍內（最新顯示那批之後 AUDIT_LEAD 批）最前面還沒判斷的批次。 */
  private waitingBatch(run: RunRow): BatchRow | null {
    const { host } = this;
    // 自動稽核沒有「顯示到哪一批」：依序判斷全部候選。
    if (run.auto) {
      return host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? AND state = 'waiting' ORDER BY seq LIMIT 1", run.id)
        .toArray()[0] ?? null;
    }
    const shown = host.sql.exec<{ seq: number | null }>(
      "SELECT max(seq) AS seq FROM audit_batches WHERE run = ? AND message_id IS NOT NULL", run.id).one().seq ?? 0;
    return host.sql.exec<BatchRow>(`SELECT * FROM audit_batches WHERE run = ? AND state = 'waiting' AND seq <= ?
      ORDER BY seq LIMIT 1`, run.id, shown + AUDIT_LEAD).toArray()[0] ?? null;
  }

  /** 排名（還沒排完時）＋判斷一批（每次只判斷一批：alarm 不被 Claude 卡太久，剩下的下一次 alarm 再做）。 */
  private async judgeNext(): Promise<void> {
    let run = this.run();
    if (!run) return;
    if (run.phase === "ranking") {
      await this.rank(run);
      run = this.run(run.id);
      if (!run || this.host.store.meta(RUN_KEY) !== run.id) return;
    }
    if (run.phase === "ready") {
      const b = this.waitingBatch(run);
      if (b) await this.judge(run, b);
    }
    if (run.auto) this.settleAuto(run.id);
    this.render();
  }

  /** 第一批的說明（排名失敗、沒有向量）：這次 /audit 結束。 */
  private fail(run: RunRow, text: string): void {
    this.host.storage.transactionSync(() => {
      this.host.sql.exec("UPDATE audit_runs SET phase = 'failed' WHERE id = ?", run.id);
      this.host.sql.exec(`UPDATE audit_batches SET state = 'judged', note = ?, candidates = NULL, settled = 0
        WHERE run = ? AND seq = 0`, text, run.id);
    });
  }

  /** 請 VaultDO 一小步一小步排名，直到排完；這次 /audit 被新的取代就停。 */
  private async rank(run: RunRow): Promise<void> {
    const { host } = this;
    if (!host.vault) return this.fail(run, "卡片匯出沒有開啟，沒有卡片向量可以稽核。");
    let job = run.job;
    try {
      for (let i = 0; i < RANK_CALLS_PER_RUN; i++) {
        const r = await host.vault.auditRank(job).then(released);
        if (host.store.meta(RUN_KEY) !== run.id) return;
        if (!r.finished) {
          job = r.job;
          host.sql.exec("UPDATE audit_runs SET job = ? WHERE id = ?", job, run.id);
          continue;
        }
        if (r.stale || !r.stats) return this.fail(run, "暫時讀不到卡片向量，稍後再傳 /audit。");
        const { stats } = r;
        if (!stats.vectors) return this.fail(run, "卡片向量還沒算好（每 15 分鐘的匯出會順便計算），稍後再傳 /audit。");
        const batches = Math.max(1, Math.ceil(stats.total / AUDIT_CANDIDATES));
        host.storage.transactionSync(() => {
          host.sql.exec(`UPDATE audit_runs SET phase = 'ready', job = ?, cards = ?, vectors = ?, judged = ?, total = ?
            WHERE id = ?`, r.job, stats.cards, stats.vectors, stats.judged, stats.total, run.id);
          for (let seq = 1; seq < batches; seq++) {
            host.sql.exec("INSERT INTO audit_batches (run, seq) VALUES (?, ?) ON CONFLICT(run, seq) DO NOTHING", run.id, seq);
          }
          if (!stats.total) {
            host.sql.exec(`UPDATE audit_batches SET state = 'judged', candidates = '[]', changes = '[]', settled = 0
              WHERE run = ? AND seq = 0`, run.id);
          }
        });
        log("INFO", "audit_ranked", { cards: stats.cards, total: stats.total, calls: i + 1 });
        return;
      }
      // 這次沒排完：wakeAt 讓下一次 alarm 接著排（job 已存在 audit_runs）。
    } catch (error) {
      log("WARN", "audit_candidates_failed", { status: statusOf(error) });
      if (host.store.meta(RUN_KEY) === run.id) this.fail(run, "暫時讀不到卡片向量，稍後再傳 /audit。");
    }
  }

  /** 判斷標籤的模型是哪一家，給使用者看的名稱（預設 Claude，#21）。 */
  by(): string {
    return PROVIDER_LABEL[this.host.auditor?.provider ?? "anthropic"];
  }

  /** 稽核模型現在不能用的原因（沒有設定、暫停、預算用完）；可以用時為 null。 */
  private modelUnavailable(): string | null {
    const { host } = this;
    if (!host.auditor || !host.classifier) return host.missingKeys?.unusable?.length ? "稽核模型沒有設定好" : "沒有設定 Claude";
    return host.governor.providerPaused(host.auditor.provider) ? `${this.by()} 暫停中（額度用完或金鑰失效）`
      : !host.governor.paidAllowed(host.auditor) ? `本期 ${host.auditor.provider === "openai" ? "AI" : "Claude"} 預算已用完` : null;
  }

  /** 判斷一批：讀候選、沿用內容沒變的卡片的判斷，其餘一次請 Claude 判斷；不能用 Claude 時只列向量候選。 */
  private async judge(run: RunRow, b: BatchRow): Promise<void> {
    const { host } = this;
    let page = b.candidates === null ? null : parse<Candidate[] | null>(b.candidates, null);
    if (!page) {
      page = run.job && host.vault ? await host.vault.auditPage(run.job, b.seq * AUDIT_CANDIDATES, AUDIT_CANDIDATES)
        .then(released, (error: unknown) => {
          log("WARN", "audit_page_failed", { status: statusOf(error) });
          return null;
        }) : null;
      if (!page) {
        this.finishJudge(b, { candidates: null, note: "暫時讀不到這批候選，稍後再傳 /audit。" });
        return;
      }
      host.sql.exec("UPDATE audit_batches SET candidates = ? WHERE id = ? AND state = 'waiting'", JSON.stringify(page), b.id);
    }
    const cached = new Map<string, AuditChange | null>();
    for (const c of page) {
      const row = host.sql.exec<{ key: string; change: string | null }>("SELECT key, change FROM audit_judged WHERE page_id = ?", c.id)
        .toArray()[0];
      if (row && row.key === judgedKey(c)) cached.set(c.id, parse<AuditChange | null>(row.change, null));
    }
    const todo = page.filter((c) => !cached.has(c.id));
    if (todo.length) {
      const reason = this.modelUnavailable();
      if (reason) return this.finishJudge(b, { candidates: page, note: reason });
      let judged: AuditChange[];
      try {
        const taxonomy = host.taxonomy.current();
        const out = await host.auditor!.write(auditPrompt(todo, taxonomy));
        host.governor.providerOk(host.auditor!.provider);
        host.governor.addSpend(out.costUsd, "audit", out.openaiUsd);
        host.governor.addCache(out.cache, "audit");
        judged = parseAudit(out.raw, todo, Infinity, taxonomy);
      } catch (error) {
        log("WARN", "audit_model_failed", { status: statusOf(error) });
        // 失敗也可能已經計費；金鑰失效或額度用完時暫停這一家，不讓每一批都再試一次。
        const { costUsd, openaiUsd } = chargedCost(error);
        if (costUsd) host.governor.addSpend(costUsd, "audit", openaiUsd);
        for (const cache of chargedCaches(error)) host.governor.addCache(cache, "audit");
        if (error instanceof ApiError) host.governor.noteStatus(host.auditor!.provider ?? "anthropic", authStatusOf(error));
        return this.finishJudge(b, { candidates: page, note: `${this.by()} 這次判斷失敗` });
      }
      const now = host.clock();
      host.storage.transactionSync(() => {
        for (const c of todo) {
          const change = judged.find((j) => j.pageId === c.id) ?? null;
          cached.set(c.id, change);
          host.sql.exec(`INSERT INTO audit_judged (page_id, key, change, at) VALUES (?, ?, ?, ?)
            ON CONFLICT(page_id) DO UPDATE SET key = excluded.key, change = excluded.change, at = excluded.at`,
          c.id, judgedKey(c), change ? JSON.stringify(change) : null, now);
        }
      });
    }
    const changes = page.map((c) => cached.get(c.id)).filter((c): c is AuditChange => Boolean(c)).slice(0, AUDIT_MAX);
    log("INFO", "audit_proposed", { count: changes.length, asked: todo.length });
    this.finishJudge(b, { candidates: page, changes });
  }

  private finishJudge(b: BatchRow, out: { candidates: Candidate[] | null; changes?: AuditChange[]; note?: string }): void {
    this.host.sql.exec(`UPDATE audit_batches SET state = 'judged', candidates = ?, changes = ?, note = ?, settled = 0
      WHERE id = ? AND state = 'waiting'`, out.candidates ? JSON.stringify(out.candidates) : null,
    out.changes ? JSON.stringify(out.changes) : null, out.note ?? null, b.id);
  }

  /**
   * 給使用者看過的批次：記在 VaultDO（文字與標籤沒變就不再列出）。只列向量候選的批次不記。
   * 失敗只記 log：最多之後又列出同一張。
   */
  /** 還有沒記到 VaultDO 的批次時何時醒來（失敗後等 MARK_RETRY_SECONDS）。 */
  private markWakeAt(now: number): number[] {
    if (!this.host.sql.exec(`SELECT 1 FROM audit_batches WHERE ${UNMARKED} LIMIT 1`).toArray().length) return [];
    const at = Math.max(now, this.host.store.meta(MARK_RETRY_KEY));
    return [this.host.replies.isRunning("audit-mark") ? Math.max(at, now + BACKGROUND_CHECK_SECONDS) : at];
  }

  /**
   * 把給使用者看過的卡片（看的時候的分類標籤）與套用成功的卡片（套用後的分類標籤）記到 VaultDO，之後不再列為候選。
   * 記成功才標記完成；失敗（例如 VaultDO 逾時）留著，MARK_RETRY_SECONDS 後再試，不會遺失而要使用者再審一次。
   * 兩種紀錄在 VaultDO 不互相覆蓋，順序不拘；重送也沒關係。
   */
  private async markShown(): Promise<void> {
    const { host } = this;
    if (host.clock() < host.store.meta(MARK_RETRY_KEY)) return;
    const rows = host.sql.exec<BatchRow>(`SELECT * FROM audit_batches WHERE ${UNMARKED} ORDER BY id`).toArray();
    for (const b of rows) {
      if (!b.marked && b.state !== "waiting" && b.state !== "judged") {
        const seen = b.note || b.changes === null ? []
          : parse<Candidate[]>(b.candidates, []).map((c) => ({ id: c.id, category: c.category, tags: c.tags }));
        if (!await this.mark(seen)) return;
        host.sql.exec("UPDATE audit_batches SET marked = 1 WHERE id = ?", b.id);
      }
      const changes = this.changesOf(b);
      const applied = this.resultsOf(b).filter((r) => r.result === "applied");
      if (applied.length > b.applied_marked) {
        const marks = applied.flatMap((r) => {
          const c = changes[r.n - 1];
          return c ? [{ id: c.pageId, ...c.to, applied: true }] : [];
        });
        if (!await this.mark(marks)) return;
        host.sql.exec("UPDATE audit_batches SET applied_marked = ? WHERE id = ? AND applied_marked < ?",
          applied.length, b.id, applied.length);
      }
    }
  }

  /** 記到 VaultDO；成功（或沒有要記的）回 true。失敗時排定重試時間、回 false。 */
  private async mark(marks: Array<{ id: string; category: string; tags: string[]; applied?: boolean }>): Promise<boolean> {
    if (!marks.length || !this.host.vault) return true;
    try {
      released(await this.host.vault.markAudited(marks));
      return true;
    } catch (error) {
      log("WARN", "audit_mark_failed", { status: statusOf(error) });
      this.host.store.setMeta(MARK_RETRY_KEY, this.host.clock() + MARK_RETRY_SECONDS);
      return false;
    }
  }

  /**
   * 套用認領好的批次：一筆一筆套用，每筆的結果馬上存起來（中斷後從下一筆接著做；套用本身可以重做，見 applyOne）。
   * 全部建議都處理過就是 applied，還有沒處理的（打字只套用其中幾筆）回到 shown。
   */
  private async applyAll(): Promise<void> {
    const { host } = this;
    const cards = host.auditCards;
    for (;;) {
      const b = host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE state = 'applying' ORDER BY id LIMIT 1").toArray()[0];
      if (!b) return;
      const changes = this.changesOf(b);
      const results = this.resultsOf(b);
      const todo = parse<number[]>(b.todo, []);
      const now: ApplyResult[] = [];
      let count = 0;
      while (todo.length) {
        const n = todo[0];
        const c = changes[n - 1];
        const result: ApplyResult["result"] = !c ? "failed" : !cards ? "failed" : await this.applyOne(c).catch((error: unknown) => {
          log("WARN", "audit_apply_failed", { status: statusOf(error) });
          return "failed" as const;
        });
        const r = { n, title: c?.title ?? "", result };
        results.push(r);
        now.push(r);
        todo.shift();
        if (result === "applied") count++;
        host.sql.exec("UPDATE audit_batches SET results = ?, todo = ? WHERE id = ?", JSON.stringify(results), JSON.stringify(todo), b.id);
      }
      await host.cardSync.touch(now.flatMap((x) => (x.result === "applied" && changes[x.n - 1] ? [changes[x.n - 1].pageId] : [])));
      const all = changes.every((_, i) => results.some((r) => r.n === i + 1));
      this.update(b.id, { state: all ? "applied" : "shown", apply_reply: null });
      // 套用後的新分類與標籤由 markShown 記到 VaultDO（fill 在套用後接著跑；失敗會重試）。
      if (b.apply_reply) {
        host.sql.exec("UPDATE replies SET text = ?, state = 'pending', next_at = 0 WHERE message_id = ?",
          auditApplyText(now), b.apply_reply);
      }
      log("INFO", "audit_applied", { count });
      this.render();
    }
  }

  /** 套用一筆：Notion 上已經是建議的值就算已更新（可以重做）；和稽核時不同就略過（不覆蓋使用者的修改）；寫入後讀回確認。 */
  private async applyOne(c: AuditChange): Promise<ApplyResult["result"]> {
    const cards = this.host.auditCards!;
    const now = await cards.labels(c.pageId);
    if (now && sameLabels(now, c.to)) return "applied";
    if (!now || !sameLabels(now, c.from)) return "changed";
    await cards.setLabels(c.pageId, c.to);
    const back = await cards.labels(c.pageId);
    return back && sameLabels(back, c.to) ? "applied" : "failed";
  }

  // ── 自動稽核（ADR 0007 補充，2026-12-09 使用者同意） ──────────────────────────

  /** 自動稽核下一次該開始的時間（秒）；沒開啟時為 null。第一次開啟時馬上開始。 */
  private autoDue(): number | null {
    const days = this.host.autoAudit;
    return days ? this.host.store.meta(AUTO_LAST_KEY) + days * 86_400 : null;
  }

  /**
   * 使用者的 /audit 還在進行（排名、判斷、套用中，或還在 7 天內、能套用或能按「下一批」）：
   * 自動稽核等它結束，不把它換掉。
   */
  private manualBusy(): boolean {
    const run = this.run();
    if (!run || run.auto) return false;
    if (run.phase === "ranking") return true;
    return this.host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? AND message_id IS NOT NULL", run.id).toArray()
      .some((b) => ["waiting", "judged", "applying"].includes(b.state)
        || (!this.expired(b) && (b.state === "shown" || this.nextInfo(b, run).canNext)));
  }

  /** 到期就開始自動稽核（同步）；不能用 Claude 或沒有卡片向量時這次略過，下一個間隔再試。 */
  private startAutoIfDue(): void {
    const { host } = this;
    const due = this.autoDue();
    const now = host.clock();
    if (due === null || now < due || this.manualBusy()) return;
    host.store.setMeta(AUTO_LAST_KEY, now);
    const reason = !host.vault ? "no_vault" : this.modelUnavailable() ? "no_claude" : null;
    if (reason) {
      log("INFO", "audit_auto_skipped", { reason });
      return;
    }
    this.start(`auto:${now}`, true);
    log("INFO", "audit_auto_started", { days: host.autoAudit });
  }

  /**
   * 自動稽核判斷好的批次直接套用（不給使用者看）。Claude 不能用（預算用完、暫停、判斷失敗）或讀不到候選時，
   * 這次自動稽核停在這裡；判斷過的卡片有快取，下次自動稽核從這裡接著做、不再花錢。
   */
  private settleAuto(runId: number): void {
    const { host } = this;
    for (const b of host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? AND state = 'judged'", runId).toArray()) {
      const changes = this.changesOf(b);
      if (b.note || b.candidates === null) {
        host.storage.transactionSync(() => {
          this.update(b.id, { state: "cancelled" });
          host.sql.exec("UPDATE audit_runs SET phase = 'done' WHERE id = ? AND phase = 'ready'", runId);
        });
      } else if (changes.length) {
        this.update(b.id, { state: "applying", todo: JSON.stringify(changes.map((_, i) => i + 1)) });
      } else {
        this.update(b.id, { state: "applied" });
      }
    }
  }

  /** 自動稽核做完了沒：沒有正在套用的批次，而且不會再判斷下一批（被新的稽核取代、停下或全部判斷完）。 */
  private autoFinished(run: RunRow): boolean {
    const { host } = this;
    if (host.sql.exec("SELECT 1 FROM audit_batches WHERE run = ? AND state IN ('judged', 'applying') LIMIT 1", run.id).toArray()
      .length) return false;
    if (host.store.meta(RUN_KEY) !== run.id) return true;
    if (run.phase === "ranking") return false;
    return run.phase !== "ready" || !this.waitingBatch(run);
  }

  /** 這次自動稽核套用成功的修改（依批次與編號的順序），以及中途停下的原因。 */
  private autoChanges(run: RunRow): { changes: AuditChange[]; stopped: string | null } {
    const rows = this.host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? ORDER BY seq", run.id).toArray();
    const changes = rows.flatMap((b) => {
      const all = this.changesOf(b);
      return this.resultsOf(b).filter((r) => r.result === "applied").sort((x, y) => x.n - y.n)
        .flatMap((r) => all[r.n - 1] ? [all[r.n - 1]] : []);
    });
    return { changes, stopped: rows.find((b) => b.note)?.note ?? null };
  }

  /** 還沒送通知、已經做完的自動稽核，或等著送通知、等著復原的。 */
  private autoRuns(): RunRow[] {
    return this.host.sql.exec<RunRow>(`SELECT * FROM audit_runs WHERE auto = 1
      AND (notice IS NULL OR notice = 'pending' OR undo = 'pending') ORDER BY id`).toArray()
      .filter((run) => run.notice !== null || this.autoFinished(run));
  }

  /** 自動稽核什麼時候要醒來：到期（使用者的 /audit 還在進行時一小時後再看）、做完要送通知、要復原。 */
  private autoWakeAt(now: number): number[] {
    const { host } = this;
    const out: number[] = [];
    const due = this.autoDue();
    if (due !== null) out.push(due <= now && this.manualBusy() ? now + AUTO_RETRY_SECONDS : due);
    if (this.autoRuns().length) {
      const soon = host.replies.isRunning("audit-auto") ? now + BACKGROUND_CHECK_SECONDS : now;
      out.push(Math.max(soon, host.store.pausedUntil("telegram_pause")));
    }
    return out;
  }

  /** 自動稽核的背景工作：做完的送通知（只有改了卡片才送），按了「全部復原」的改回原本的標籤與分類。 */
  private async autoWork(): Promise<void> {
    const { host } = this;
    for (const run of this.autoRuns()) {
      if (run.notice === null) {
        const { changes, stopped } = this.autoChanges(run);
        host.sql.exec("UPDATE audit_runs SET notice = ? WHERE id = ? AND notice IS NULL", changes.length ? "pending" : "none", run.id);
        log("INFO", "audit_auto_finished", { applied: changes.length, stopped: stopped !== null });
      }
      const current = this.run(run.id)!;
      if (current.notice === "pending") await this.sendNotice(current);
      if (current.undo === "pending") await this.undoRun(current);
    }
  }

  /**
   * 送自動稽核的靜音通知（附「全部復原」）。先記 sending 再送；Telegram 限流（429，確定沒送出）時留著等限流結束再送，
   * 其他失敗或結果不明記 failed、不重送（避免重複訊息；卡片已經改好，Notion 上看得到）。
   */
  private async sendNotice(run: RunRow): Promise<void> {
    const { host } = this;
    if (host.store.pausedUntil("telegram_pause") > host.clock()) return;
    const owner = host.owner;
    if (!owner || !host.telegram.token) {
      host.sql.exec("UPDATE audit_runs SET notice = 'failed' WHERE id = ?", run.id);
      return;
    }
    const claimed = host.sql.exec("UPDATE audit_runs SET notice = 'sending' WHERE id = ? AND notice = 'pending'", run.id);
    if (!claimed.rowsWritten) return;
    const { changes, stopped } = this.autoChanges(run);
    try {
      const id = await host.telegram.notify(owner, autoAuditNoticeText(changes, stopped),
        { silent: true, buttons: [autoAuditUndoButton(run.id)] });
      host.sql.exec("UPDATE audit_runs SET notice = 'sent', notice_id = ? WHERE id = ?", id, run.id);
    } catch (error) {
      const limited = error instanceof ApiError && error.status === 429;
      if (limited) host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
      host.sql.exec("UPDATE audit_runs SET notice = ? WHERE id = ?", limited ? "pending" : "failed", run.id);
      log("WARN", "audit_auto_notice_failed", { status: statusOf(error) });
    }
  }

  /** 按下「全部復原」（同步認領，連按只有一次成功）：回傳按鈕上方的提示。 */
  private claimUndo(runId: number): string {
    const run = this.run(runId);
    if (!run?.auto || run.notice !== "sent") return AUTO_UNDO_STALE_TEXT;
    if (run.undo === "done") return "已經復原過了。";
    const claimed = this.host.sql.exec("UPDATE audit_runs SET undo = 'pending' WHERE id = ? AND undo IS NULL", runId);
    return claimed.rowsWritten ? "正在復原…" : "正在復原，請稍候。";
  }

  /**
   * 全部復原：Notion 上還是自動稽核改的值才改回原本的值（寫入後讀回確認）；已經是原本的值算已復原（可以重做）；
   * 之後又改過的不動。做完把結果加在通知上；有失敗時按鈕留著，可以再按一次。
   */
  private async undoRun(run: RunRow): Promise<void> {
    const { host } = this;
    const { changes, stopped } = this.autoChanges(run);
    const results: UndoResult[] = [];
    for (const c of changes) {
      results.push(await this.revertOne(c).catch((error: unknown) => {
        log("WARN", "audit_undo_failed", { status: statusOf(error) });
        return "failed" as const;
      }));
    }
    await host.cardSync.touch(changes.filter((_, i) => results[i] === "reverted").map((c) => c.pageId));
    const failed = results.includes("failed");
    host.sql.exec("UPDATE audit_runs SET undo = ?, undo_results = ? WHERE id = ?", failed ? null : "done", JSON.stringify(results),
      run.id);
    log("INFO", "audit_auto_undone", { reverted: results.filter((r) => r === "reverted").length, failed });
    const text = autoAuditUndoneText(changes, stopped, results);
    const buttons = failed ? [autoAuditUndoButton(run.id)] : [];
    const owner = host.owner;
    if (!owner) return;
    try {
      if (run.notice_id) await host.telegram.edit(owner, text, run.notice_id, buttons);
      else await host.telegram.notify(owner, text, { silent: true, buttons });
    } catch (error) {
      // 改不了原本的通知（例如太舊）：另發一則，讓使用者知道復原的結果。
      log("WARN", "audit_undo_notice_failed", { status: statusOf(error) });
      await host.telegram.notify(owner, text, { silent: true, buttons }).catch((e: unknown) => {
        log("WARN", "audit_undo_notice_failed", { status: statusOf(e) });
      });
    }
  }

  private async revertOne(c: AuditChange): Promise<UndoResult> {
    const cards = this.host.auditCards;
    if (!cards) return "failed";
    const now = await cards.labels(c.pageId);
    if (now && sameLabels(now, c.from)) return "reverted";
    if (!now || !sameLabels(now, c.to)) return "changed";
    await cards.setLabels(c.pageId, c.from);
    const back = await cards.labels(c.pageId);
    return back && sameLabels(back, c.from) ? "reverted" : "failed";
  }
}
