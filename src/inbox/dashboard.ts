// 管理畫面（Telegram Mini App，#52 第一版：唯讀）的資料：狀態、用量、網域名單與 /audit 稽核紀錄。
// 狀態與用量沿用 /status、/usage 的計算（replies.ts），畫面和指令看到的數字一樣。
import { AUDIT_CANDIDATES, type AuditChange, type ApplyResult } from "../core/audit.ts";
import { pauseView, usageSeries } from "../core/usage.ts";
import type { DashboardAuditBatch, DashboardAuditItem, DashboardAuditRun, DashboardData, DashboardDomains } from "../miniapp/types.ts";
import { formatLocal } from "../core/time.ts";
import { log } from "../log.ts";
import { released } from "../rpc.ts";
import { appProgress } from "./app-commands.ts";
import type { InboxHost } from "./host.ts";
import type { Replies } from "./replies.ts";
import { statusOf } from "./store.ts";

/** 稽核紀錄最多列幾次（最新的在前）。 */
export const DASHBOARD_AUDIT_RUNS = 5;
/** 用量圖表的天數。 */
export const DASHBOARD_DAYS = 30;

type RunRow = { id: number; cards: number; vectors: number; judged: number; total: number; at: number; auto: number;
  undo: string | null };
type BatchRow = { id: number; seq: number; state: string; candidates: string | null; changes: string | null; results: string };

const parse = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const localMinute = (seconds: number, timeZone: string): string => formatLocal(seconds, timeZone).slice(0, 16);

/** 管理畫面的全部資料。會實際檢查一次 Notion（同 /status），匯出服務取不到時照樣回傳其他部分。 */
export async function dashboardData(host: InboxHost, replies: Replies): Promise<DashboardData> {
  const now = host.clock();
  const at = { now, timeZone: host.timeZone };
  const vault = host.vault ? await host.vault.stats().then(released, (error: unknown) => {
    log("WARN", "vault_stats_failed", { status: statusOf(error) });
    return null;
  }) : null;
  const vaultMissing = Boolean(host.vault) && vault === null;
  const rows = await host.governor.rows();
  const official = await host.governor.officialView();
  const status = (await replies.statusFor(rows, vault, at)).split("\n\n").map((section) => section.split("\n"));
  const input = replies.usageInput(rows, vault, at, vaultMissing);
  const d = new Date(now * 1000);
  const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1)).toISOString().slice(0, 7);
  const history = await host.governor.usageHistory(from, "9999");
  const series = usageSeries(history.rows, now, DASHBOARD_DAYS);
  return {
    at: localMinute(now, host.timeZone),
    timeZone: host.timeZone,
    status,
    usage: { rows, official, r2: vault?.usage ?? null, vectors: vault?.vectors ?? null, vaultMissing: vaultMissing || history.vaultMissing,
      claude: input.classify ?? null, pause: pauseView(rows, at, host.governor.manualUntil() > 0), ...series },
    domains: dashboardDomains(host),
    audits: auditRuns(host),
    progress: await appProgress(host),
    editable: host.editableSettings(),
  };
}

/** 管理畫面的網域名單：讀不到的網站（含列入日期）與白名單。 */
export function dashboardDomains(host: InboxHost): DashboardDomains {
  return {
    blocked: host.domains.blocked().map((b) => ({ host: b.host, status: b.last_status,
      since: formatLocal(b.blocked_at, host.timeZone).slice(0, 10) })),
    allowed: host.domains.allowList(),
  };
}

/** 最近幾次的稽核紀錄，每次分成批次（同 /audit 的每則訊息），標出每批還能不能套用。 */
export function auditRuns(host: InboxHost): DashboardAuditRun[] {
  const runs = host.sql.exec<RunRow>(`SELECT id, cards, vectors, judged, total, at, auto, undo FROM audit_runs ORDER BY id DESC LIMIT ?`,
    DASHBOARD_AUDIT_RUNS).toArray();
  return runs.map((run) => {
    const batches: DashboardAuditBatch[] = [];
    let last = -1;
    // 自動稽核的批次沒有訊息，判斷過的都列出（還在等判斷的沒有建議可列）。
    for (const b of host.sql.exec<BatchRow>(`SELECT id, seq, state, candidates, changes, results FROM audit_batches WHERE run = ?
      AND (message_id IS NOT NULL OR ?) ORDER BY seq`,
      run.id, run.auto ? 1 : 0).toArray()) {
      // 檢查到哪一批：給使用者看過的（自動稽核是判斷過的）最後一批，同聊天室訊息的「已檢查」。
      if (b.state !== "waiting") last = Math.max(last, b.seq);
      const results = new Map(parse<ApplyResult[]>(b.results, []).map((r) => [r.n, r.result]));
      const items: DashboardAuditItem[] = parse<AuditChange[]>(b.changes, []).map((c, i) => {
        const done = results.get(i + 1);
        const result = done ?? (["skipped", "cancelled", "applied"].includes(b.state) ? "skipped" : "open");
        return { n: i + 1, title: c.title, from: c.from, to: c.to, reason: c.reason, result };
      });
      // 沒有建議的批次（全部合適）只在還能按「下一批」或 Claude 沒判斷時列出，否則沒地方按「下一批」。
      const state = host.audit.appState(b.id);
      if (items.length || state.canNext || state.note) {
        batches.push({ id: b.id, seq: b.seq + 1, candidates: parse<unknown[]>(b.candidates, []).length, ...state, items });
      }
    }
    const seen = Math.min(run.total, (last + 1) * AUDIT_CANDIDATES);
    return { at: localMinute(run.at, host.timeZone), cards: run.cards, vectors: run.vectors, judged: run.judged, total: run.total,
      ...(host.auditor?.provider === "openai" ? { by: host.audit.by() } : {}),
      checked: run.judged + seen, remaining: Math.max(0, run.total - seen), auto: run.auto === 1,
      undone: run.undo === "done", batches };
  });
}
