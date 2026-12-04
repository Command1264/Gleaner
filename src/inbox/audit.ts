// /audit：標籤與分類稽核（#14，2026-12-04 使用者同意）。InboxDO 這一側：向 VaultDO 要向量候選、請 Claude Sonnet 判斷、
// 存稽核建議；使用者按「全部套用」或傳「/audit apply 1 3」才改 Notion，寫入後讀回確認再回覆（只在確認後說「已更新」）。
import { AUDIT_APPLYING_TEXT, AUDIT_CANDIDATES, AUDIT_NEXT_HINT, AUDIT_PROPOSAL_SECONDS, AUDIT_RUNNING_TEXT, type AuditChange,
  type ApplyResult, type Labels, auditApplyText, auditArgs, auditCandidatesText, auditNextLines, auditPrompt, auditProposalText,
  parseAudit } from "../core/audit.ts";
import { log } from "../log.ts";
import { released } from "../rpc.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";

/** 存在 meta 的稽核建議：哪一則 /audit 的回覆（訊息 ID）、什麼時候、要改哪些卡片。 */
interface Proposal { id: string; at: number; changes: AuditChange[]; applied?: number[] }

const PROPOSAL_KEY = "audit_proposal";
/** 上次稽核時還沒判斷的可疑卡片數（#30）：套用、取消的回覆也提示「下一批」。 */
const REMAINING_KEY = "audit_remaining";
/** 目前帶「下一批」按鈕的那則訊息（#30）：只有它的按鈕有效。 */
const NEXT_KEY = "audit_next";
export const AUDIT_CANCEL_TEXT = "已取消這份稽核建議，不套用；Notion 沒有變更。";
export const AUDIT_NONE_TEXT = "沒有可以套用的稽核建議（已經套用、取消，或超過 7 天）；請重新傳 /audit。";

const sameLabels = (a: Labels, b: Labels): boolean => a.category === b.category
  && a.tags.length === b.tags.length && [...a.tags].sort().join("\n") === [...b.tags].sort().join("\n");

export class Audit {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 目前有效的稽核建議（沒有、已套用或取消、超過 7 天時為 null）。 */
  proposal(): Proposal | null {
    const raw = this.host.store.metaText(PROPOSAL_KEY);
    if (!raw) return null;
    try {
      const p = JSON.parse(raw) as Proposal;
      return this.host.clock() - p.at <= AUDIT_PROPOSAL_SECONDS && Array.isArray(p.changes) ? p : null;
    } catch {
      return null;
    }
  }

  /** 這則訊息是不是目前有效的稽核建議（按鈕只對它有效）。 */
  isCurrent(messageId: string): boolean {
    return this.proposal()?.id === messageId;
  }

  /** 這則訊息的「下一批」按鈕還有效嗎（#30）：只有最新帶這個按鈕的那則有效。 */
  isNext(messageId: string): boolean {
    return this.host.store.metaText(NEXT_KEY) === messageId;
  }

  /**
   * 還沒決定文字的 /audit 回覆：取消立刻填入結果；稽核與套用先填「正在…」（先送出或編輯），之後由 fill 換成結果。
   * 在送出回覆之前呼叫。
   */
  queue(): void {
    const { host } = this;
    const rows = host.sql.exec<{ message_id: string; raw_text: string }>(`SELECT r.message_id, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind = 'audit' AND r.state = 'pending' AND r.text = ''`).toArray();
    for (const row of rows) {
      const args = auditArgs(row.raw_text);
      const text = args.kind === "cancel" ? this.cancel() : args.kind === "run" ? AUDIT_RUNNING_TEXT : AUDIT_APPLYING_TEXT;
      host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", text, row.message_id);
    }
  }

  /**
   * 顯示「正在…」的 /audit 回覆：依參數重新稽核或套用，換成結果（改同一則訊息）。
   * 送出「正在…」後回覆停在 sent（replyFinal），所以只查 pending／sent，走 replies_ready 索引；正在送出的那則等送完再做。
   */
  async fill(): Promise<void> {
    const { host } = this;
    this.queue();
    const rows = host.sql.exec<{ message_id: string; raw_text: string }>(`SELECT r.message_id, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind = 'audit' AND r.state IN ('pending', 'sent') AND r.text IN (?, ?)`, AUDIT_RUNNING_TEXT, AUDIT_APPLYING_TEXT)
      .toArray();
    for (const row of rows) {
      const args = auditArgs(row.raw_text);
      const text = args.kind === "apply" ? await this.apply(args.numbers) : await this.run(row.message_id);
      // 「下一批」只對最新帶這句說明的那則有效；重新稽核沒有下一批時，舊訊息的按鈕也失效。
      if (text.includes(AUDIT_NEXT_HINT)) host.store.setMeta(NEXT_KEY, row.message_id);
      else if (args.kind === "run") host.store.setMeta(NEXT_KEY, "");
      host.sql.exec(`UPDATE replies SET text = ?, state = 'pending', next_at = 0, attempts = 0, reason = NULL
        WHERE message_id = ?`, text, row.message_id);
    }
  }

  private cancel(): string {
    const had = this.proposal() !== null;
    this.host.store.setMeta(PROPOSAL_KEY, "");
    return had ? [AUDIT_CANCEL_TEXT, ...auditNextLines(this.host.store.meta(REMAINING_KEY))].join("\n") : AUDIT_NONE_TEXT;
  }

  /** 重新稽核：向量候選 → Claude 判斷 → 稽核建議。不能用 Claude 時只列候選。 */
  private async run(messageId: string): Promise<string> {
    const { host } = this;
    host.store.setMeta(REMAINING_KEY, 0);
    if (!host.vault) return "卡片匯出沒有開啟，沒有卡片向量可以稽核。";
    const found = await host.vault.auditCandidates(AUDIT_CANDIDATES).then(released, (error: unknown) => {
      log("WARN", "audit_candidates_failed", { status: statusOf(error) });
      return null;
    });
    if (!found) return "暫時讀不到卡片向量，稍後再傳 /audit。";
    if (!found.done) return "卡片向量還沒算好（每 15 分鐘的匯出會順便計算），稍後再傳 /audit。";
    const stats = { cards: found.cards, done: found.done, candidates: found.candidates.length,
      judged: found.judged + found.candidates.length, remaining: found.remaining };
    if (!found.candidates.length) return auditProposalText([], stats);
    const reason = !host.auditor || !host.classifier ? "沒有設定 Claude"
      : host.governor.claudePaused() ? "Claude 暫停中（額度用完或金鑰失效）"
        : !host.governor.paidAllowed() ? "本期 Claude 預算已用完" : null;
    if (reason) return auditCandidatesText(found.candidates, found, reason);
    let changes: AuditChange[];
    try {
      const out = await host.auditor!.write(auditPrompt(found.candidates));
      host.governor.claudeOk();
      host.governor.addSpend(out.costUsd, "audit");
      host.governor.addCache(out.cache, "audit");
      changes = parseAudit(out.raw, found.candidates);
    } catch (error) {
      log("WARN", "audit_model_failed", { status: statusOf(error) });
      return auditCandidatesText(found.candidates, found, "Claude 這次判斷失敗");
    }
    // 這批都判斷過了（不論要不要改、之後套不套用）：內容與標籤沒變就不再列為候選（#30）。
    await this.mark(found.candidates.map((c) => ({ id: c.id, category: c.category, tags: c.tags })));
    host.store.setMeta(REMAINING_KEY, found.remaining);
    host.store.setMeta(PROPOSAL_KEY, changes.length ? JSON.stringify({ id: messageId, at: host.clock(), changes }) : "");
    log("INFO", "audit_proposed", { count: changes.length });
    return auditProposalText(changes, stats);
  }

  /** 套用稽核建議（全部或指定編號）：先讀目前的標籤，和稽核建議時不同就略過；寫入後讀回確認。 */
  private async apply(numbers: number[] | "all"): Promise<string> {
    const { host } = this;
    const proposal = this.proposal();
    const cards = host.auditCards;
    if (!proposal) return AUDIT_NONE_TEXT;
    if (!cards) return "卡片資料庫沒有設定，不能套用。";
    const done = new Set(proposal.applied ?? []);
    const picked = (numbers === "all" ? proposal.changes.map((_, i) => i + 1)
      : numbers.filter((n) => n >= 1 && n <= proposal.changes.length)).filter((n) => !done.has(n));
    if (!picked.length) {
      return numbers === "all" ? AUDIT_NONE_TEXT : `請用 1～${proposal.changes.length} 之間、還沒套用過的編號。`;
    }
    // 先記下這些編號已用掉：套用途中被中斷時不會再套一次（重新傳 /audit 會重新判斷）。
    // 指定編號時，其餘的留著之後還可以套用；全部用掉就清掉稽核建議。
    const applied = [...done, ...picked];
    host.store.setMeta(PROPOSAL_KEY, applied.length >= proposal.changes.length ? ""
      : JSON.stringify({ ...proposal, applied }));
    const results: ApplyResult[] = [];
    const marks: Array<{ id: string; category: string; tags: string[] }> = [];
    for (const n of picked) {
      const c = proposal.changes[n - 1];
      const result = await this.applyOne(c).catch((error: unknown) => {
        log("WARN", "audit_apply_failed", { status: statusOf(error) });
        return "failed" as const;
      });
      results.push({ n, title: c.title, result });
      if (result === "applied") marks.push({ id: c.pageId, ...c.to });
    }
    // 套用後記新的分類與標籤：匯出更新之後才不會又被列為候選（#30）。
    await this.mark(marks);
    log("INFO", "audit_applied", { count: marks.length });
    return auditApplyText(results, host.store.meta(REMAINING_KEY));
  }

  /** 記下判斷過的卡片（#30）。失敗只記 log：最多下一批又列出同一張。 */
  private async mark(marks: Array<{ id: string; category: string; tags: string[] }>): Promise<void> {
    if (!marks.length || !this.host.vault) return;
    await this.host.vault.markAudited(marks).then(released, (error: unknown) => {
      log("WARN", "audit_mark_failed", { status: statusOf(error) });
    });
  }

  private async applyOne(c: AuditChange): Promise<ApplyResult["result"]> {
    const cards = this.host.auditCards!;
    const now = await cards.labels(c.pageId);
    if (!now || !sameLabels(now, c.from)) return "changed";
    await cards.setLabels(c.pageId, c.to);
    const back = await cards.labels(c.pageId);
    return back && sameLabels(back, c.to) ? "applied" : "failed";
  }
}
