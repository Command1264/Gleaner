// 管理畫面（#52）的四個分頁：狀態、用量、設定、名單與稽核。data 為 null 時（還沒載入）照同樣的版面顯示「--」。
import type { DashboardAuditItem, DashboardData, DomainAction, SettingGroup } from "../types.ts";
import { AddForm, BarChart, Card, KeyValues, Meter } from "./components.tsx";
import { confirmBox } from "./webapp.ts";

export type Dashboard = DashboardData & { settings: SettingGroup[] };

const number = (n: number): string => n.toLocaleString("zh-TW", { maximumFractionDigits: n < 10 ? 2 : 0 });
const usd = (n: number): string => `US$${n.toFixed(2)}`;
/** 縱軸上限取 1、2、5 × 10 的次方中不小於 n 的最小值，格線數字才整齊。 */
const niceCeil = (n: number): number => {
  const unit = 10 ** Math.floor(Math.log10(n));
  return ([1, 2, 5, 10].find((m) => m * unit >= n) ?? 10) * unit;
};

export function StatusView({ data }: { data: Dashboard | null }) {
  // 第一段只有「Gleaner 狀態」標題，畫面已經有分頁名稱，不重複。只有一行的段落（例如用量摘要）整行當標題。
  const sections = data ? data.status.slice(1) : [["狀態", "--"]];
  return (
    <>
      {sections.map((lines) => (
        <Card key={lines[0]} title={lines[0]}>
          {lines.length > 1
            ? <ul class="lines">{lines.slice(1).filter((line) => !line.startsWith("＊"))
              .map((line, i) => <li key={i}>{line.replace(/^・\s*/u, "")}</li>)}</ul>
            : null}
          {lines.slice(1).filter((line) => line.startsWith("＊")).map((line, i) => <p class="note" key={i}>{line}</p>)}
        </Card>
      ))}
    </>
  );
}

export function UsageView({ data }: { data: Dashboard | null }) {
  const usage = data?.usage;
  const daily = usage?.rows.filter((r) => r.period === "day") ?? [];
  const monthly = usage?.rows.filter((r) => r.period === "month") ?? [];
  const claude = usage?.claude ?? null;
  const days = usage?.days ?? [];
  const months = usage?.months ?? [];
  const spend = (p: { claudeUsd: Record<string, number> }) => Object.values(p.claudeUsd).reduce((a, b) => a + b, 0);
  const monthMax = niceCeil(Math.max(1, ...months.map(spend)));
  return (
    <>
      <Card title="Claude 本月花費">
        <Meter label={claude ? `${usd(claude.spendUsd)} / ${usd(claude.budgetUsd)}` : "--"}
          detail={claude?.resetLabel ? `${claude.resetLabel} 重新計算` : ""}
          pct={claude ? Math.floor((claude.spendUsd / Math.max(claude.budgetUsd, 0.01)) * 100) : null}
          level={claude && claude.spendUsd >= claude.budgetUsd ? "break" : claude && claude.spendUsd >= claude.budgetUsd * 0.8 ? "warn" : "ok"} />
        <ul class="lines">{(usage?.claudeLines ?? []).slice(1).map((line, i) => <li key={i}>{line}</li>)}</ul>
      </Card>
      <Card title="Cloudflare 每日額度">
        {daily.length ? daily.map((r) => (
          <Meter key={r.key} label={r.label} level={r.level} pct={r.percent}
            detail={`${r.estimated ? "約 " : ""}${number(r.used)} / ${number(r.limit)} ${r.unit}`} />
        )) : <Meter label="--" detail="" pct={null} />}
      </Card>
      <Card title="Cloudflare 每月額度">
        {monthly.map((r) => (
          <Meter key={r.key} label={r.label} level={r.level} pct={r.percent}
            detail={`${r.estimated ? "約 " : ""}${number(r.used)} / ${number(r.limit)} ${r.unit}`} />
        ))}
        {usage?.r2 ? (
          <>
            <Meter label="R2 寫入" pct={Math.floor((usage.r2.puts / usage.r2.putLimit) * 100)}
              detail={`${number(usage.r2.puts)} / ${number(usage.r2.putLimit)} 次`} />
            <Meter label="R2 儲存" pct={Math.floor((usage.r2.storedBytes / usage.r2.storageLimit) * 100)}
              detail={`${number(usage.r2.storedBytes / 1e6)} / ${number(usage.r2.storageLimit / 1e6)} MB`} />
          </>
        ) : null}
        {usage?.vaultMissing ? <p class="note">這次沒取到匯出服務的用量，數字可能偏少。</p> : null}
      </Card>
      <Card title="最近 30 天（占每日額度最高的一項）">
        <BarChart ariaLabel="最近 30 天每天占每日額度最高的百分比" max={100} limit={80} labelEvery={7}
          ticks={[0, 50, 100].map((v) => ({ value: v, label: `${v}%` }))}
          bars={days.map((p) => ({ label: p.period.slice(5).replace("-", "/"), value: p.top?.pct ?? 0,
            tipTitle: p.period, tipValue: p.top ? `${p.top.label} ${p.top.pct}%` : "沒有紀錄" }))} />
      </Card>
      <Card title="最近 12 個月的 Claude 花費">
        <BarChart ariaLabel="最近 12 個月每月的 Claude 花費" max={monthMax} labelEvery={3}
          ticks={[0, monthMax / 2, monthMax].map((v) => ({ value: v, label: `$${number(v)}` }))}
          bars={months.map((p) => ({ label: p.period.slice(2).replace("-", "/"), value: spend(p),
            tipTitle: p.period, tipValue: usd(spend(p)) }))} />
      </Card>
    </>
  );
}

export function SettingsView({ data }: { data: Dashboard | null }) {
  const groups = data?.settings ?? [{ title: "設定", items: [{ label: "--", value: "--" }] }];
  return (
    <>
      {groups.map((g) => <Card key={g.title} title={g.title}><KeyValues items={g.items} /></Card>)}
    </>
  );
}

const RESULT_TEXT: Record<DashboardAuditItem["result"], string> = {
  applied: "已套用", changed: "卡片已改過，沒有套用", failed: "套用失敗", open: "還沒處理", skipped: "沒有套用",
};

const labels = (l: { category: string; tags: string[] }): string => [l.category, ...l.tags].filter(Boolean).join("、") || "--";

/** 名單動作：送出後回傳有沒有改到名單（畫面依此清空輸入框）；結果訊息由呼叫端顯示。 */
export type DomainActor = (action: DomainAction, host: string) => Promise<boolean>;

export function ListsView({ data, act, acting, message }: {
  data: Dashboard | null; act: DomainActor; acting: boolean; message: string;
}) {
  const blocked = data?.domains.blocked ?? [];
  const allowed = data?.domains.allowed ?? [];
  const audits = data?.audits ?? [];
  const ready = Boolean(data) && !acting;
  // 移除類先確認（使用者 2026-12-08 決定：只有刪除類要確認）。
  const unblock = async (host: string) => {
    if (await confirmBox(`把 ${host} 移出讀不到的網站？之後分享會先直接讀網頁，被拒絕 3 次會再列入。`)) await act("unblock", host);
  };
  const unallow = async (host: string) => {
    if (await confirmBox(`把 ${host} 移出白名單？之後被拒絕 3 次就會列入讀不到的網站。`)) await act("unallow", host);
  };
  return (
    <>
      <p class="action-message" role="status" aria-live="polite">{acting ? "處理中…" : message}</p>
      <Card title="讀不到的網站（改用 Exa）">
        {blocked.length ? (
          <ul class="rows">
            {blocked.map((d) => (
              <li key={d.host}>
                <span><b>{d.host}</b> <span class="muted">{d.status === null ? "手動加入" : `HTTP ${d.status}`}・{d.since} 起</span></span>
                <button type="button" class="row-action" disabled={!ready} onClick={() => void unblock(d.host)}>移除</button>
              </li>
            ))}
          </ul>
        ) : <p class="muted">{data ? "沒有" : "--"}</p>}
        <AddForm placeholder="網域或網址，例如 hkepc.com" button="加入" disabled={!ready} onAdd={(v) => act("block", v)} />
        <p class="note">＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試</p>
      </Card>
      <Card title="白名單">
        <p class="chips">{allowed.length ? allowed.map((h) => (
          <span class="chip" key={h}>{h}
            <button type="button" class="chip-remove" aria-label={`移出白名單 ${h}`} disabled={!ready}
              onClick={() => void unallow(h)}>×</button>
          </span>
        )) : <span class="muted">--</span>}</p>
        <AddForm placeholder="網域或網址，例如 example.com" button="加入白名單" disabled={!ready} onAdd={(v) => act("allow", v)} />
        <p class="note">＊被拒絕幾次都不會列入讀不到的網站</p>
      </Card>
      <Card title="稽核紀錄">
        {audits.length ? audits.map((run) => (
          <details class="audit" key={run.at}>
            <summary>{run.at}・建議 {run.items.length} 筆</summary>
            {run.items.length ? (
              <ol class="audit-items">
                {run.items.map((item, i) => (
                  <li key={i}>
                    <b>{item.title}</b>
                    <div class="muted">{labels(item.from)} → {labels(item.to)}</div>
                    <div>{item.reason}</div>
                    <div class={`result result-${item.result}`}>{RESULT_TEXT[item.result]}</div>
                  </li>
                ))}
              </ol>
            ) : <p class="muted">這次沒有建議修改的卡片。</p>}
          </details>
        )) : <p class="muted">{data ? "還沒有稽核紀錄（傳 /audit 開始）。" : "--"}</p>}
      </Card>
    </>
  );
}
