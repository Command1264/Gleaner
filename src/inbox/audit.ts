// /audit：標籤與分類稽核（#14，2026-12-04 使用者同意）。InboxDO 這一側：向 VaultDO 要向量候選、請 Claude Sonnet 判斷、
// 存稽核建議；使用者按「全部套用」或傳「/audit apply 1 3」才改 Notion，寫入後讀回確認再回覆（只在確認後說「已更新」）。
import { AUDIT_CANDIDATES, AUDIT_PROPOSAL_SECONDS, type AuditChange, type ApplyResult, type Labels, auditApplyText, auditArgs,
  auditCandidatesText, auditPrompt, auditProposalText, parseAudit } from "../core/audit.ts";
import { log } from "../log.ts";
import { released } from "../rpc.ts";
import type { InboxHost } from "./host.ts";
import { statusOf } from "./store.ts";

/** 存在 meta 的稽核建議：哪一則 /audit 的回覆（訊息 ID）、什麼時候、要改哪些卡片。 */
interface Proposal { id: string; at: number; changes: AuditChange[]; applied?: number[] }

const PROPOSAL_KEY = "audit_proposal";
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

  /** 還沒決定文字的 /audit 回覆：依參數重新稽核、套用或取消，再填入回覆。 */
  async fill(): Promise<void> {
    const { host } = this;
    const rows = host.sql.exec<{ message_id: string; raw_text: string }>(`SELECT r.message_id, m.raw_text FROM replies r
      JOIN messages m ON m.id = r.message_id
      WHERE m.kind = 'audit' AND r.state = 'pending' AND r.text = ''`).toArray();
    for (const row of rows) {
      const args = auditArgs(row.raw_text);
      const text = args.kind === "run" ? await this.run(row.message_id)
        : args.kind === "cancel" ? this.cancel()
          : await this.apply(args.numbers);
      host.sql.exec("UPDATE replies SET text = ? WHERE message_id = ?", text, row.message_id);
    }
  }

  private cancel(): string {
    const had = this.proposal() !== null;
    this.host.store.setMeta(PROPOSAL_KEY, "");
    return had ? AUDIT_CANCEL_TEXT : AUDIT_NONE_TEXT;
  }

  /** 重新稽核：向量候選 → Claude 判斷 → 稽核建議。不能用 Claude 時只列候選。 */
  private async run(messageId: string): Promise<string> {
    const { host } = this;
    if (!host.vault) return "卡片匯出沒有開啟，沒有卡片向量可以稽核。";
    const found = await host.vault.auditCandidates(AUDIT_CANDIDATES).then(released, (error: unknown) => {
      log("WARN", "audit_candidates_failed", { status: statusOf(error) });
      return null;
    });
    if (!found) return "暫時讀不到卡片向量，稍後再傳 /audit。";
    if (!found.done) return "卡片向量還沒算好（每 15 分鐘的匯出會順便計算），稍後再傳 /audit。";
    const stats = { cards: found.cards, done: found.done, candidates: found.candidates.length };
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
    for (const n of picked) {
      const c = proposal.changes[n - 1];
      const result = await this.applyOne(c).catch((error: unknown) => {
        log("WARN", "audit_apply_failed", { status: statusOf(error) });
        return "failed" as const;
      });
      results.push({ n, title: c.title, result });
    }
    log("INFO", "audit_applied", { count: results.filter((r) => r.result === "applied").length });
    return auditApplyText(results);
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
