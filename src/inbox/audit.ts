// /audit：標籤與分類稽核（#14、#30，2026-12-04 使用者同意）。InboxDO 這一側：
// 1. 傳 /audit：先回「正在檢查…」，請 VaultDO 分很多小步排名（每步 CPU 都很小），每 20 張候選一批。
// 2. 第一批請 Claude Sonnet 判斷後顯示在同一則訊息；後面 AUDIT_LEAD 批在背景先判斷好（判斷結果依卡片快取，內容沒變就不再花錢）。
// 3. 「全部套用」按下後按鈕變成「正在套用…」，寫入 Notion、讀回確認後換成結果（只在確認後說「已更新」）；
//    「下一批」另發一則新訊息，和上一批的套用同時進行；連按、同時按都只會做一次（狀態用條件式 UPDATE 認領）。
// 4. 給使用者看過的卡片記在 VaultDO（文字與標籤沒變就不再列出）；套用成功的另外記新標籤。
import { AUDIT_APPLYING_TEXT, AUDIT_CANDIDATES, AUDIT_LEAD, AUDIT_MAX, AUDIT_PREPARING_TEXT, AUDIT_PROPOSAL_SECONDS,
  AUDIT_RUNNING_TEXT, AUDIT_SKIPPED_TEXT, type AuditChange, type ApplyResult, type Labels, auditApplyText, auditArgs,
  auditCandidatesText, auditNextLines, auditPrompt, auditProposalText, parseAudit } from "../core/audit.ts";
import { AUDIT_LEGACY_ACTIONS, type CommandButton, type CommandPress, auditApplyButtons, auditBusyButton, auditNextButton }
  from "../core/command-buttons.ts";
import { type AuditCandidate, labelsKey } from "../core/vectors.ts";
import { log } from "../log.ts";
import { released } from "../rpc.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";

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
/** 還沒記到 VaultDO 的批次：看過的還沒記，或套用成功的筆數比已記的多（不分是哪一次 /audit）。 */
const UNMARKED = `message_id IS NOT NULL AND ((marked = 0 AND state IN ('shown', 'applying', 'applied', 'cancelled', 'skipped'))
  OR (SELECT count(*) FROM json_each(results) WHERE json_extract(value, '$.result') = 'applied') > applied_marked)`;

type Candidate = AuditCandidate & { hash: string };
type RunRow = { id: number; message_id: string; job: string | null; phase: string; cards: number; vectors: number; judged: number;
  total: number };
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
    if (b.state === "waiting") return { text: b.seq === 0 ? AUDIT_RUNNING_TEXT : AUDIT_PREPARING_TEXT, buttons: [] };
    // 排名失敗、讀不到候選：只有說明。
    if (b.candidates === null) return { text: b.note ?? AUDIT_NONE_TEXT, buttons: [] };
    const { remaining, canNext } = this.nextInfo(b, run);
    const next = canNext ? [auditNextButton(b.id)] : [];
    const candidates = parse<Candidate[]>(b.candidates, []);
    const stats = { cards: run?.cards ?? 0, done: run?.vectors ?? 0, candidates: candidates.length,
      judged: (run?.judged ?? 0) + Math.min(run?.total ?? 0, (b.seq + 1) * AUDIT_CANDIDATES), remaining };
    // 不能請 Claude 判斷（預算用完、暫停、失敗）：只列向量候選，不能套用。
    if (b.note) {
      return { text: [auditCandidatesText(candidates, stats, b.note), ...(canNext ? auditNextLines(remaining) : [])].join("\n"),
        buttons: next };
    }
    const changes = this.changesOf(b);
    const results = this.resultsOf(b);
    if (b.state === "applied") return { text: auditApplyText(results, canNext ? remaining : 0), buttons: next };
    if (b.state === "cancelled") return { text: [AUDIT_CANCEL_TEXT, ...(canNext ? auditNextLines(remaining) : [])].join("\n"), buttons: next };
    const open = this.open(b);
    const applicable = b.state === "shown" && open.length > 0 && !this.expired(b);
    const lines = [auditProposalText(changes, stats, { apply: applicable, next: canNext })];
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

  /** 開始新的稽核：舊的那次還沒套用的批次改成「沒有套用」、拿掉按鈕（套用中的照樣做完）。 */
  private start(messageId: string): void {
    const { host } = this;
    const now = host.clock();
    host.storage.transactionSync(() => {
      const old = this.run();
      if (old) {
        for (const b of host.sql.exec<BatchRow>("SELECT * FROM audit_batches WHERE run = ? AND settled = 0", old.id).toArray()) {
          this.update(b.id, { state: b.state === "shown" && b.changes && this.open(b).length ? "skipped" : b.state });
        }
        // 沒給使用者看過的批次用不到了（判斷結果留在 audit_judged）。
        host.sql.exec("DELETE FROM audit_batches WHERE run = ? AND message_id IS NULL", old.id);
      }
      const run = host.sql.exec<{ id: number }>("INSERT INTO audit_runs (message_id, at) VALUES (?, ?) RETURNING id", messageId, now)
        .one().id;
      host.sql.exec("INSERT INTO audit_batches (run, seq, message_id) VALUES (?, 0, ?)", run, messageId);
      host.store.setMeta(RUN_KEY, run);
    });
  }

  /** 使用者按下 /audit 的按鈕：認領動作、改狀態（同步），回傳按鈕提示（空字串是不顯示）。畫面由 queue 排入。 */
  press(press: CommandPress): string {
    if (AUDIT_LEGACY_ACTIONS.includes(press.action)) return AUDIT_LEGACY_TEXT;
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
    const waiting = run ? this.host.sql.exec<BatchRow>(`SELECT * FROM audit_batches WHERE run = ? AND state = 'waiting'
      AND message_id IS NOT NULL ORDER BY seq LIMIT 1`, run.id).toArray()[0] : undefined;
    if (!run || !waiting || run.phase === "failed") return null;
    return waiting.seq === 0 ? "正在檢查標籤與分類：用卡片向量找候選，再請 Claude 判斷，大約要 1 分鐘"
      : "正在準備下一批：請 Claude 判斷這批可疑的卡片";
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
        ON CONFLICT(message_id) DO NOTHING`, id, chat, AUDIT_PREPARING_TEXT, host.clock());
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
    await Promise.all([then("audit-apply", () => this.applyAll()), then("audit-judge", () => this.judgeNext())]);
  }

  /** 還有背景工作時馬上醒來（排名、範圍內還沒判斷的批次、套用中斷、還沒記的看過、畫面要重排）。 */
  wakeAt(now: number): number[] {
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
    if (run.phase !== "ready") return;
    const b = this.waitingBatch(run);
    if (b) await this.judge(run, b);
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

  /** Claude 現在不能用的原因（沒有設定、暫停、預算用完）；可以用時為 null。 */
  private claudeUnavailable(): string | null {
    const { host } = this;
    return !host.auditor || !host.classifier ? "沒有設定 Claude"
      : host.governor.claudePaused() ? "Claude 暫停中（額度用完或金鑰失效）"
        : !host.governor.paidAllowed() ? "本期 Claude 預算已用完" : null;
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
      const reason = this.claudeUnavailable();
      if (reason) return this.finishJudge(b, { candidates: page, note: reason });
      let judged: AuditChange[];
      try {
        const out = await host.auditor!.write(auditPrompt(todo));
        host.governor.claudeOk();
        host.governor.addSpend(out.costUsd, "audit");
        host.governor.addCache(out.cache, "audit");
        judged = parseAudit(out.raw, todo, Infinity);
      } catch (error) {
        log("WARN", "audit_model_failed", { status: statusOf(error) });
        return this.finishJudge(b, { candidates: page, note: "Claude 這次判斷失敗" });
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
}
