// 管理畫面（#52）的四個分頁：狀態、用量、設定、名單與稽核（「分類」分頁在 taxonomy.tsx）。data 為 null 時（還沒載入）照同樣的版面顯示「--」。
import { useEffect, useRef, useState } from "preact/hooks";
import type { AgentConnection, AppSetting, AuditAction, CardProgress, CommandAction, DashboardAuditItem, DashboardData, DashboardProgress, DomainAction,
  ProgressItem, SettingGroup, VaultKeyState } from "../types.ts";
import { claudeCard } from "../../core/claude-card.ts";
import { MAX_VAULT_PASSWORD, settingDef, settingTestable } from "../types.ts";
import { AddForm, BarChart, busyClass, Card, KeyValues, LinearProgress, Meter, SplitLegend, SplitMeter } from "./components.tsx";
import { confirmBox } from "./webapp.ts";

export type Dashboard = DashboardData & { settings: SettingGroup[]; vaultKey: VaultKeyState | null; workerVersion?: string };

const number = (n: number): string => n.toLocaleString("zh-TW", { maximumFractionDigits: n < 10 ? 2 : 0 });
const usd = (n: number): string => `US$${n.toFixed(2)}`;
/** 縱軸上限取 1、2、5 × 10 的次方中不小於 n 的最小值，格線數字才整齊。 */
const niceCeil = (n: number): number => {
  const unit = 10 ** Math.floor(Math.log10(n));
  return ([1, 2, 5, 10].find((m) => m * unit >= n) ?? 10) * unit;
};

/**
 * 動作按鈕（第三版）：和打字的 /retry、/export、/backfill 做同一件事。每列只有一句標題，不另外寫說明（2026-12-09 使用者要求）；
 * 會花錢的補讀在確認視窗裡說明。
 */
const COMMANDS: Array<{ action: CommandAction; title: string; button: string; confirm?: string }> = [
  { action: "retry", title: "重試失敗的項目", button: "重試" },
  { action: "export", title: "匯出到 Obsidian", button: "匯出" },
  { action: "backfill", title: "補讀待整理的頁面", button: "補讀",
    confirm: "補讀會把收件匣所有「待整理」的頁面重新讀一次（網址影片轉逐字稿），重新判斷分類、建議、摘要與標籤。頁面多時會花不少模型費用，確定要開始嗎？" },
];

/** 進度顯示在哪一張狀態卡片（卡片標題同 /status 的段落標題）。 */
const PROGRESS_CARDS: Record<CardProgress, string> = { export: "匯出到 Obsidian", backfill: "自動分類" };
const progressId = (key: CardProgress): string => `progress-${key}`;
/** /status 自動分類段落裡的補讀那幾行；有即時進度時改顯示進度區塊，不重複。 */
const isBackfillLine = (line: string): boolean => line.startsWith("補讀：") || line.startsWith("　已補");

/**
 * 匯出、補讀與稽核套用的進度：知道總數時畫有限進度條，不知道時畫無限進度條；結束後不畫。
 * 自動更新不另外寫「自動更新中」（背景更新保持安靜，2026-12-09 使用者要求），只在停止自動更新時提示要手動重新整理。
 */
export function ProgressBox({ id, item, stopped }: { id: string; item: ProgressItem; stopped: boolean }) {
  const note = !item.final && stopped ? "已超過 30 分鐘，之後請按「重新整理」查看" : "";
  return (
    <div class="progress-box" id={id}>
      {item.final ? null : <LinearProgress ratio={item.ratio} label="進度" />}
      <p class="progress-text">{item.text}</p>
      {note ? <p class="note">{note}</p> : null}
    </div>
  );
}

export function StatusView({ data, command, commanding, pending, message, progress, watch, pollStopped }: {
  data: Dashboard | null; command: (action: CommandAction) => Promise<void>; commanding: boolean; pending: string | null; message: string;
  progress: DashboardProgress | null; watch: CardProgress | null; pollStopped: boolean;
}) {
  // 第一段只有「Gleaner 狀態」標題，畫面已經有分頁名稱，不重複。只有一行的段落（例如用量摘要）整行當標題。
  const sections = data ? data.status.slice(1) : [["狀態", "--"]];
  const ready = Boolean(data) && !commanding;
  // 補讀會花模型費用，先確認（使用者 2026-12-09 決定，和聊天室的「確認補讀」一致）。
  const run = async (c: typeof COMMANDS[number]) => {
    if (c.confirm && !(await confirmBox(c.confirm))) return;
    await command(c.action);
  };
  return (
    <>
      <Card title="動作">
        <ul class="rows commands">
          {COMMANDS.map((c) => (
            <li key={c.action}>
              <b>{c.title}</b>
              <button type="button" class={busyClass(pending === `command:${c.action}`, "command")} aria-busy={pending === `command:${c.action}`}
                disabled={!ready} onClick={() => void run(c)}>{c.button}</button>
            </li>
          ))}
        </ul>
        <p class="action-message command-message" role="status" aria-live="polite">{commanding ? "" : message}</p>
        {!commanding && message && watch && progress?.[watch] ? (
          <button type="button" class="link" onClick={() => document.getElementById(progressId(watch))
            ?.scrollIntoView({ behavior: "smooth", block: "center" })}>
            看下方「{PROGRESS_CARDS[watch]}」的進度 ↓
          </button>
        ) : null}
      </Card>
      {sections.map((lines) => {
        const key = (Object.keys(PROGRESS_CARDS) as CardProgress[]).find((k) => PROGRESS_CARDS[k] === lines[0]);
        const item = key ? progress?.[key] ?? null : null;
        const shown = lines.slice(1).filter((line) => !line.startsWith("＊") && !(key === "backfill" && item && isBackfillLine(line)));
        return (
        <Card key={lines[0]} title={lines[0]}>
          {key && item ? <ProgressBox id={progressId(key)} item={item} stopped={pollStopped} /> : null}
          {shown.length
            ? <ul class="lines">{shown.map((line, i) => <li key={i}>{line.replace(/^・\s*/u, "")}</li>)}</ul>
            : null}
          {lines.slice(1).filter((line) => line.startsWith("＊")).map((line, i) => <p class="note" key={i}>{line}</p>)}
        </Card>
        );
      })}
    </>
  );
}

export function UsageView({ data, togglePause, commanding, pending }: {
  data: Dashboard | null; togglePause: (action: "pause" | "resume") => Promise<void>; commanding: boolean; pending: string | null;
}) {
  const usage = data?.usage;
  const pause = usage?.pause;
  const pausing = pending === "command:pause" || pending === "command:resume";
  const daily = usage?.rows.filter((r) => r.period === "day") ?? [];
  const monthly = usage?.rows.filter((r) => r.period === "month") ?? [];
  const claude = usage?.claude ?? null;
  const card = claudeCard(claude, Boolean(usage));
  const days = usage?.days ?? [];
  const months = usage?.months ?? [];
  const spend = (p: { claudeUsd: Record<string, number>; openaiUsd?: number }) =>
    Object.values(p.claudeUsd).reduce((a, b) => a + b, p.openaiUsd ?? 0);
  const monthMax = niceCeil(Math.max(1, ...months.map(spend)));
  return (
    <>
      <Card title="背景工作">
        <div class="pause-row">
          <span role="status" aria-live="polite">{pause?.text ?? "--"}</span>
          <button type="button" class={busyClass(pausing, "command")} aria-busy={pausing} disabled={!pause || commanding}
            onClick={() => void togglePause(pause?.manual ? "resume" : "pause")}>{pause?.manual ? "恢復" : "暫停"}</button>
        </div>
      </Card>
      <Card title={`${card.name} 本月花費`}>
        <Meter label={claude ? `${usd(claude.spendUsd)} / ${usd(claude.budgetUsd)}` : "--"}
          detail={claude?.resetLabel ? `${claude.resetLabel} 重新計算` : ""}
          pct={claude ? Math.floor((claude.spendUsd / Math.max(claude.budgetUsd, 0.01)) * 100) : null}
          level={claude && claude.spendUsd >= claude.budgetUsd ? "break" : claude && claude.spendUsd >= claude.budgetUsd * 0.8 ? "warn" : "ok"} />
        {card.note ? <p class="note">{card.note}</p> : null}
        <div class="shares">
          {card.spend.map((r) => (
            <div class="share" key={r.label}>
              <span>{r.label}</span>
              <div class="share-track" aria-hidden="true"><div class="share-fill" style={{ width: `${r.share}%` }} /></div>
              <span class="share-value">{r.value}</span>
            </div>
          ))}
        </div>
        {card.providers.length ? <KeyValues items={card.providers} /> : null}
        <details class="fold">
          <summary><span>提示快取</span><span>{card.cacheSummary}</span></summary>
          <table class="mini">
            <thead><tr><td />{["呼叫", "命中", "讀 tokens", "寫 tokens", "省下"].map((h) => <th scope="col" key={h}>{h}</th>)}</tr></thead>
            <tbody>
              {card.cacheRows.map((r) => (
                <tr key={r.label}><th scope="row">{r.label}</th><td>{r.calls}</td><td>{r.hit}</td><td>{r.read}</td><td>{r.write}</td><td>{r.saved}</td></tr>
              ))}
            </tbody>
          </table>
        </details>
      </Card>
      <Card title="其他服務">
        <KeyValues items={card.services} />
      </Card>
      {usage?.official ? (
        <Card title="Cloudflare 每日額度" aside={`官方更新 ${usage.official.at ?? "--"}`}>
          <SplitLegend />
          {daily.map((r) => {
            const sides = usage.official?.items[r.key];
            return <SplitMeter key={r.key} label={r.label} detail={`上限 ${number(r.limit)} ${r.unit}`}
              own={sides?.own ?? { percent: r.percent, level: r.level }} official={sides?.official} />;
          })}
        </Card>
      ) : (
        <Card title="Cloudflare 每日額度">
          {daily.length ? daily.map((r) => (
            <Meter key={r.key} label={r.label} level={r.level} pct={r.percent}
              detail={`${r.official ? "官方 " : r.estimated ? "約 " : ""}${number(r.used)} / ${number(r.limit)} ${r.unit}`} />
          )) : <Meter label="--" detail="" pct={null} />}
        </Card>
      )}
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
      <Card title="最近 30 天">
        <BarChart ariaLabel="最近 30 天每天占每日額度最高的百分比" max={100} limit={80} labelEvery={7}
          ticks={[0, 50, 100].map((v) => ({ value: v, label: `${v}%` }))}
          bars={days.map((p) => ({ label: p.period.slice(5).replace("-", "/"), value: p.top?.pct ?? 0,
            tipTitle: p.period, tipValue: p.top ? `${p.top.label} ${p.top.pct}%` : "沒有紀錄" }))} />
      </Card>
      <Card title={`最近 12 個月的 ${card.name} 花費`}>
        <BarChart ariaLabel={`最近 12 個月每月的 ${card.name} 花費`} max={monthMax} labelEvery={3}
          ticks={[0, monthMax / 2, monthMax].map((v) => ({ value: v, label: `$${number(v)}` }))}
          bars={months.map((p) => ({ label: p.period.slice(2).replace("-", "/"), value: spend(p),
            tipTitle: p.period, tipValue: usd(spend(p)) }))} />
      </Card>
    </>
  );
}

/** 改設定：value 是 null 時改回部署設定；test 時只測試呼叫模型、不改設定。等待中的按鈕是 `setting:<key>:<save|test|reset>`。 */
export type ChangeSetting = (key: AppSetting["key"], value: string | null, test?: boolean) => Promise<void>;

/** 測試前的提醒（使用者要求：測試會花一點額度）。 */
const TEST_CONFIRM = "測試會照輸入的內容實際呼叫每個模型一次：Claude 與 OpenAI 相容服務的模型會花一點 API 額度（通常每個不到 US$0.01，記進本月預算），"
  + "Workers AI 用免費額度。只測試，不會改設定。要測試嗎？";

/** 給使用者看的值：開關是「開」「關」，數字照原樣。 */
const settingValueText = (s: AppSetting, value: string): string =>
  settingDef(s.key)?.kind === "bool" ? (value === "1" ? "開" : "關") : value;

/** 分類模型清單最多幾個（和後端的檢查相同）。 */
const MAX_MODELS = 5;

/**
 * 可以自己輸入、也可以從選單挑的輸入框。按右邊的箭頭列出全部建議（不依輸入框的內容篩選，2026-12-09 使用者驗收回饋），
 * 選一個就填進去。不用瀏覽器的 datalist：Telegram 裡會變成彈出視窗，而且只列出和輸入框相符的項目。
 */
function ComboInput({ id, label, value, setValue, options, disabled }: {
  id: string; label: string; value: string; setValue: (value: string) => void; options: string[]; disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const listId = `${id}-list`;
  return (
    <div class="combo" ref={box}>
      <input id={id} type="text" role="combobox" aria-label={label} aria-expanded={open} aria-controls={listId} aria-autocomplete="none"
        value={value} autoCapitalize="off" autoCorrect="off" spellcheck={false} disabled={disabled}
        onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
      <button type="button" class="combo-toggle" aria-label="列出建議的模型" aria-expanded={open} disabled={disabled || options.length === 0}
        onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 10 6" width="10" height="6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor"
          stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
      </button>
      {open ? (
        <ul id={listId} class="combo-list" role="listbox" aria-label={label}>
          {options.map((o) => (
            <li key={o} role="option" aria-selected={o === value} class={o === value ? "selected" : undefined}
              onClick={() => { setValue(o); setOpen(false); }}>{o}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * 分類模型清單：一行一個模型，照順序呼叫（前一個失敗才用下一個）。每行可以從建議選單挑或自己輸入，
 * 可以上下移動、拿掉，或在最後加一行。存的時候用逗號接起來（和部署設定的格式相同）。
 */
function ModelRows({ id, rows, setRows, options, disabled }: {
  id: string; rows: string[]; setRows: (rows: string[]) => void; options: string[]; disabled: boolean;
}) {
  const put = (i: number, value: string) => setRows(rows.map((r, j) => (j === i ? value : r)));
  const move = (i: number, to: number) => {
    const next = [...rows];
    [next[i], next[to]] = [next[to], next[i]];
    setRows(next);
  };
  return (
    <div class="model-rows">
      {rows.map((row, i) => (
        <div class="model-row" key={i}>
          <span class="model-n muted">{i + 1}.</span>
          <ComboInput id={i === 0 ? id : `${id}-${i}`} label={`第 ${i + 1} 個模型`} value={row} setValue={(v) => put(i, v)}
            options={options} disabled={disabled} />
          <button type="button" class="icon" aria-label="往上移" disabled={disabled || i === 0} onClick={() => move(i, i - 1)}>↑</button>
          <button type="button" class="icon" aria-label="往下移" disabled={disabled || i === rows.length - 1}
            onClick={() => move(i, i + 1)}>↓</button>
          <button type="button" class="icon" aria-label="拿掉這個模型" disabled={disabled || rows.length === 1}
            onClick={() => setRows(rows.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}
      <button type="button" class="link" disabled={disabled || rows.length >= MAX_MODELS} onClick={() => setRows([...rows, ""])}>
        ＋ 加一個模型
      </button>
    </div>
  );
}

/**
 * 一項可改的設定：開關按一下就切換；數字改完按「儲存」；模型可以從下拉選單挑，也可以自己輸入，按「測試」實際呼叫一次再「儲存」。
 * 管理畫面改過的，標題列右邊有「↺」可以改回部署設定；沒改過時這個按鈕隱藏但保留位置。不另外寫來源小標（2026-12-09 使用者驗收回饋）。
 */
function SettingRow({ setting, disabled, pending, change }: {
  setting: AppSetting; disabled: boolean; pending: string | null; change: ChangeSetting;
}) {
  const busy = (what: "save" | "test" | "reset") => pending === `setting:${setting.key}:${what}`;
  const def = settingDef(setting.key)!;
  const [draft, setDraft] = useState(setting.value);
  useEffect(() => setDraft(setting.value), [setting.value]);
  const fromApp = setting.source === "app";
  const listed = def.kind === "models";
  const rows = draft.split(",").map((r) => r.trim());
  // 清單的值：去掉空白行，用逗號接起來；畫面上的空白行保留在 draft 裡（剛按「加一個模型」時）。
  const text = listed ? rows.filter(Boolean).join(",") : draft.trim();
  const save = (e: Event) => {
    e.preventDefault();
    if (text && text !== setting.value) void change(setting.key, text);
  };
  const test = async () => {
    if (await confirmBox(TEST_CONFIRM)) await change(setting.key, text || setting.value, true);
  };
  const testable = settingTestable(def.kind);
  const resetLabel = `改回部署設定（${settingValueText(setting, setting.deployValue)}）`;
  return (
    <div class="setting">
      <div class="setting-head">
        <label for={`setting-${setting.key}`}>{def.label}</label>
        <div class="setting-controls">
        <button type="button" class={busyClass(busy("reset"), `icon reset${fromApp ? "" : " idle"}`)} aria-busy={busy("reset")}
          aria-label={resetLabel} title={resetLabel}
          aria-hidden={!fromApp} tabIndex={fromApp ? 0 : -1} disabled={disabled || !fromApp}
          onClick={() => void change(setting.key, null)}>↺</button>
        {testable ? null : def.kind === "bool" ? (
          <button id={`setting-${setting.key}`} type="button" role="switch" aria-checked={setting.value === "1"}
            class={busyClass(busy("save"), `switch${setting.value === "1" ? " on" : ""}`)} aria-busy={busy("save")} disabled={disabled}
            onClick={() => void change(setting.key, setting.value === "1" ? "0" : "1")}>
            {setting.value === "1" ? "開" : "關"}
          </button>
        ) : (
          <form class="setting-form" onSubmit={save}>
            <input id={`setting-${setting.key}`} type="text" inputMode={def.kind === "int" ? "numeric" : "decimal"} value={draft}
              onInput={(e) => setDraft((e.target as HTMLInputElement).value)} />
            <button type="submit" class={busyClass(busy("save"))} aria-busy={busy("save")}
              disabled={disabled || !text || text === setting.value}>儲存</button>
          </form>
        )}
        </div>
      </div>
      {testable ? (
        <form class="setting-form model-form" onSubmit={save}>
          {listed ? (
            <ModelRows id={`setting-${setting.key}`} rows={rows} setRows={(next) => setDraft(next.join(","))}
              options={setting.options ?? []} disabled={disabled} />
          ) : (
            <ComboInput id={`setting-${setting.key}`} label={def.label} value={draft} setValue={setDraft}
              options={setting.options ?? []} disabled={disabled} />
          )}
          <button type="button" class={busyClass(busy("test"), "secondary")} aria-busy={busy("test")} disabled={disabled || !text}
            onClick={() => void test()}>測試</button>
          <button type="submit" class={busyClass(busy("save"))} aria-busy={busy("save")}
            disabled={disabled || !text || text === setting.value}>儲存</button>
        </form>
      ) : null}
    </div>
  );
}

/** 對話框的內容：pending 時是等待中（畫無限的直線進度條，「好」先停用）。 */
export interface Notice { text: string; pending?: boolean }

/**
 * 沒做成的原因、讀不到資料與測試結果：疊在畫面上的對話框，按「好」關掉（文字可能超過 Telegram 原生提示框的 256 字上限）。
 * 卡片上方不另外預留訊息的位置（2026-12-09 使用者驗收回饋）。
 */
export function NoticeDialog({ notice, close }: { notice: Notice | null; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (notice && dialog && !dialog.open) dialog.showModal();
    if (!notice && dialog?.open) dialog.close();
  }, [notice]);
  return (
    <dialog ref={ref} class="notice" aria-label="結果" aria-busy={Boolean(notice?.pending)} onClose={close}
      onCancel={(e) => { if (notice?.pending) e.preventDefault(); }}>
      <p class="notice-text">{notice?.text}</p>
      {notice?.pending ? <LinearProgress ratio={null} label="等待中" /> : null}
      <form method="dialog"><button type="submit" class="command" disabled={Boolean(notice?.pending)}>好</button></form>
    </dialog>
  );
}

/** 設定分頁的「已連線的 Agent」（#133 第 4 步 Q49）：null 是還沒讀到。 */
export type AgentList = { enabled: boolean; connections: AgentConnection[] } | null;

const day = (seconds: number): string => new Date(seconds * 1000).toLocaleDateString("zh-TW");
/** 登入時間到分鐘：同一天在兩台電腦登入時，用時間對照哪一列是剛剛登入的。 */
const minute = (seconds: number): string => new Date(seconds * 1000).toLocaleString("zh-TW",
  { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
/** 連線名稱最多幾個字（同 mcp/routes.ts 的 MAX_CONNECTION_NAME）。 */
const MAX_AGENT_NAME = 40;

type RenameAgent = (id: string, name: string) => Promise<boolean>;

/** 一個連線：名稱（沒取名時是程式自己報的名稱）、登入時間，「改名」打開輸入框，「撤銷」要確認。 */
function AgentRow({ c, revoke, rename, pending, disabled }: {
  c: AgentConnection; revoke: (id: string, client: string) => Promise<void>; rename: RenameAgent; pending: string | null; disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const label = c.name ?? c.client;
  const renaming = pending === `agent:rename:${c.id}`;
  const open = () => {
    setText(c.name ?? "");
    setEditing(!editing);
  };
  const submit = async (e: Event) => {
    e.preventDefault();
    if (disabled || text.trim() === (c.name ?? "")) return;
    if (await rename(c.id, text)) setEditing(false);
  };
  return (
    <li class="job-row">
      <div class="job-head">
        <span><strong>{label}</strong><br /><span class="muted">
          {c.name ? `${c.client}，` : ""}{minute(c.createdAt)} 登入{c.expiresAt ? `，沒有使用時 ${day(c.expiresAt)} 失效` : ""}</span></span>
        <span class="agent-actions">
          <button type="button" class="row-action plain" aria-pressed={editing} disabled={disabled} onClick={open}>改名</button>
          <button type="button" class={busyClass(pending === `agent:revoke:${c.id}`, "row-action plain")}
            aria-busy={pending === `agent:revoke:${c.id}`} disabled={disabled} onClick={() => void revoke(c.id, label)}>撤銷</button>
        </span>
      </div>
      {editing ? (
        <form class="label-form agent-form" onSubmit={(e) => void submit(e)}>
          <input type="text" aria-label={`「${label}」的名稱`} placeholder={c.client} maxLength={MAX_AGENT_NAME} value={text}
            onInput={(e) => setText((e.target as HTMLInputElement).value)} />
          <button type="submit" class={busyClass(renaming, "command")} aria-busy={renaming}
            disabled={disabled || text.trim() === (c.name ?? "")}>儲存</button>
        </form>
      ) : null}
    </li>
  );
}

/** 經遠端 MCP 連線 Gleaner 的程式，每個都可以取名、撤銷（之後要重新登入）。 */
function AgentsCard({ agents, revoke, rename, pending, disabled }: {
  agents: AgentList; revoke: (id: string, client: string) => Promise<void>; rename: RenameAgent; pending: string | null; disabled: boolean;
}) {
  return (
    <Card title="已連線的 Agent">
      {agents === null ? <p class="muted">--</p>
        : !agents.enabled ? <p class="muted">遠端 MCP 沒有設定（部署時沒有建立 OAuth 用的 KV）。</p>
          : agents.connections.length ? (
            <ul class="rows">
              {agents.connections.map((c) => <AgentRow key={c.id} c={c} revoke={revoke} rename={rename} pending={pending} disabled={disabled} />)}
            </ul>
          ) : (
            <p class="muted">還沒有程式連線。最簡單的方法：在 Claude App 的「設定」→「連接器」新增自訂連接器，
              網址填 <code>{`${location.origin}/mcp`}</code>，再按「連線」。其他方法見安裝說明第 10 步。</p>
          )}
      {agents?.enabled ? <p class="muted">剛登入的程式大約 1 分鐘內才會出現在這裡。</p> : null}
    </Card>
  );
}

/** 重新設定前的確認：換了金鑰會全部重新匯出。 */
const VAULT_KEY_REPLACE = "換成新密碼後，所有卡片會用新密碼重新匯出；電腦與手機的 Remotely Save 也要改成同一組新密碼。確定要重新設定嗎？";

/** 送出 Obsidian 加密密碼；設定成功回 true（呼叫端清掉輸入框）。 */
export type SetVaultPassword = (password: string) => Promise<boolean>;

/**
 * Obsidian 加密密碼（#194）：只在開了 Obsidian 同步時顯示。部署設定有金鑰時只說明；其他時候輸入兩次密碼，
 * Worker 推導金鑰並核對 R2 上現有的檔案，只存金鑰。已經設定過時，只有 R2 的 vault 資料夾是空的才能重新設定（VaultDO 檢查）。
 */
function VaultKeyCard({ state, submit, pending, disabled }: {
  state: VaultKeyState; submit: SetVaultPassword; pending: string | null; disabled: boolean;
}) {
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const busy = pending === "vault-key";
  const differ = Boolean(first && second && first !== second);
  const send = async (e: Event) => {
    e.preventDefault();
    if (disabled || !first || first !== second) return;
    if (state.source === "app" && !await confirmBox(VAULT_KEY_REPLACE)) return;
    if (await submit(first)) {
      setFirst("");
      setSecond("");
    }
  };
  return (
    <Card title="Obsidian 加密密碼">
      {state.source === "deploy" ? <p class="muted">使用部署設定的金鑰（GLEANER_VAULT_KEY）。</p>
        : (
          <form class="label-add" onSubmit={(e) => void send(e)}>
            <p class="label-note muted">{state.source === "app"
              ? "已設定，最多 15 分鐘內開始匯出到 Obsidian。還沒匯出過（例如剛剛打錯）可以直接重新輸入；已經匯出過的話，先清空 R2 上 vault 資料夾裡的檔案，再把電腦與手機的 Remotely Save 改成新密碼，然後在這裡輸入新密碼。"
              : "輸入電腦與手機的 Remotely Save 設定的同一組加密密碼。Gleaner 只存由密碼算出的金鑰，不存密碼。"}</p>
            <input type="password" aria-label="加密密碼" placeholder="加密密碼" autocomplete="new-password" maxLength={MAX_VAULT_PASSWORD}
              value={first} onInput={(e) => setFirst((e.target as HTMLInputElement).value)} />
            <input type="password" aria-label="再輸入一次" placeholder="再輸入一次" autocomplete="new-password" maxLength={MAX_VAULT_PASSWORD}
              value={second} onInput={(e) => setSecond((e.target as HTMLInputElement).value)} />
            {/* 預留警告的位置：出現提示時不推動下面的按鈕（UI 慣例）。 */}
            <p class="label-warn vault-warn" aria-live="polite">{differ ? "兩次輸入的密碼不同。" : ""}</p>
            <div class="label-add-row">
              <button type="submit" class={busyClass(busy, "command")} aria-busy={busy}
                disabled={disabled || !first || first !== second}>{state.source === "app" ? "重新設定" : "設定"}</button>
            </div>
          </form>
        )}
    </Card>
  );
}

export function SettingsView({ data, change, changing, pending, agents, revokeAgent, renameAgent, setVaultPassword }: {
  data: Dashboard | null; change: ChangeSetting; changing: boolean; pending: string | null;
  agents: AgentList; revokeAgent: (id: string, client: string) => Promise<void>; renameAgent: RenameAgent;
  setVaultPassword: SetVaultPassword;
}) {
  const groups = data?.settings ?? [{ title: "設定", items: [{ label: "--", value: "--" }] }];
  return (
    <>
      <Card title="可以直接改的設定">
        {data ? data.editable.map((s) => <SettingRow key={s.key} setting={s} disabled={changing} pending={pending} change={change} />)
          : <KeyValues items={[{ label: "--", value: "--" }]} />}
      </Card>
      {data?.vaultKey?.bucket ? <VaultKeyCard state={data.vaultKey} submit={setVaultPassword} pending={pending} disabled={changing} /> : null}
      <AgentsCard agents={agents} revoke={revokeAgent} rename={renameAgent} pending={pending} disabled={changing} />
      {groups.map((g) => <Card key={g.title} title={g.title}><KeyValues items={g.items} /></Card>)}
    </>
  );
}

const RESULT_TEXT: Record<DashboardAuditItem["result"], string> = {
  applied: "已套用", changed: "卡片已改過，沒有套用", failed: "套用失敗", open: "還沒處理", skipped: "沒有套用",
};

/** 一筆稽核建議：標題與「套用」在同一列，下面只列有變的分類與標籤（刪掉的劃線、加上的標色），最後是理由與結果。 */
function AuditItemRow({ item, applying, onApply, disabled, busy }: {
  item: DashboardAuditItem; applying: boolean; onApply: (() => void) | null; disabled: boolean; busy: boolean;
}) {
  const removed = item.from.tags.filter((t) => !item.to.tags.includes(t));
  const added = item.to.tags.filter((t) => !item.from.tags.includes(t));
  const status = applying && item.result === "open" ? "套用中…" : RESULT_TEXT[item.result];
  return (
    <div class="audit-item">
      <div class="audit-head">
        <b><span class="muted">{item.n}.</span> {item.title}</b>
        {onApply ? <button type="button" class={busyClass(busy, "row-action apply")} aria-busy={busy} disabled={disabled}
          onClick={onApply}>套用</button>
          : <span class={`result result-${item.result}`}>{status}</span>}
      </div>
      {item.from.category !== item.to.category ? (
        <div class="audit-diff"><span class="muted">分類</span> <s>{item.from.category || "--"}</s> → <ins>{item.to.category}</ins></div>
      ) : null}
      {removed.length || added.length ? (
        <div class="audit-diff"><span class="muted">標籤</span> {removed.map((t) => <s class="tag" key={`-${t}`}>{t}</s>)}
          {added.map((t) => <ins class="tag" key={`+${t}`}>{t}</ins>)}</div>
      ) : null}
      <div class="audit-reason">{item.reason}</div>
    </div>
  );
}

/** 名單動作：送出後回傳有沒有改到名單（畫面依此清空輸入框）；結果訊息由呼叫端顯示。 */
export type DomainActor = (action: DomainAction, host: string) => Promise<boolean>;

/** 稽核動作（第五版）：套用（整批或其中一筆 n）、不套用（整批）。 */
export type AuditActor = (action: AuditAction, batch: number, n: number | null) => Promise<void>;

/**
 * 名單與稽核。做成時名單、稽核紀錄本身就是結果，不另外顯示訊息；沒做成的原因由呼叫端用對話框顯示。
 * 等待中的按鈕：名單是 `domain:<動作>:<網域>`（加入的表單看動作），稽核是 `audit:<動作>:<批次>:<第幾筆或 all>`。
 */
export function ListsView({ data, act, acting, pending, auditAct, auditing, progress, pollStopped }: {
  data: Dashboard | null; act: DomainActor; acting: boolean; pending: string | null;
  auditAct: AuditActor; auditing: boolean; progress: DashboardProgress | null; pollStopped: boolean;
}) {
  const busy = (key: string) => pending === key;
  const adding = (...actions: DomainAction[]) => actions.some((a) => pending?.startsWith(`domain:${a}:`) ?? false);
  const blocked = data?.domains.blocked ?? [];
  const allowed = data?.domains.allowed ?? [];
  const audits = data?.audits ?? [];
  const ready = Boolean(data) && !acting;
  const auditReady = Boolean(data) && !auditing;
  // 移除類先確認（使用者 2026-12-08 決定：只有刪除類要確認）。
  const unblock = async (host: string) => {
    if (await confirmBox(`把 ${host} 移出讀不到的網站？之後分享會先直接讀網頁，被拒絕 3 次會再列入。`)) await act("unblock", host);
  };
  const unallow = async (host: string) => {
    if (await confirmBox(`把 ${host} 移出白名單？之後被拒絕 3 次就會列入讀不到的網站。`)) await act("unallow", host);
  };
  return (
    <>
      <Card title="讀不到的網站（改用 Exa）">
        {blocked.length ? (
          <ul class="rows">
            {blocked.map((d) => (
              <li key={d.host}>
                <span><b>{d.host}</b> <span class="muted">{d.status === null ? "手動加入" : `HTTP ${d.status}`}・{d.since} 起</span></span>
                <button type="button" class={busyClass(busy(`domain:unblock:${d.host}`), "row-action")}
                  aria-busy={busy(`domain:unblock:${d.host}`)} disabled={!ready} onClick={() => void unblock(d.host)}>移除</button>
              </li>
            ))}
          </ul>
        ) : <p class="muted">{data ? "沒有" : "--"}</p>}
        <AddForm placeholder="網域或網址，例如 hkepc.com" button="加入" disabled={!ready} busy={adding("block", "forceblock")}
          onAdd={(v) => act("block", v)} />
        <p class="note">＊Exa 也讀不到（或沒設定 Exa）才標「待人工補充」；30 天後自動再試</p>
      </Card>
      <Card title="白名單">
        <p class="chips">{allowed.length ? allowed.map((h) => (
          <span class="chip" key={h}>{h}
            <button type="button" class={busyClass(busy(`domain:unallow:${h}`), "chip-remove")} aria-busy={busy(`domain:unallow:${h}`)}
              aria-label={`移出白名單 ${h}`} disabled={!ready}
              onClick={() => void unallow(h)}>×</button>
          </span>
        )) : <span class="muted">--</span>}</p>
        <AddForm placeholder="網域或網址，例如 example.com" button="加入白名單" disabled={!ready} busy={adding("allow")}
          onAdd={(v) => act("allow", v)} />
        <p class="note">＊被拒絕幾次都不會列入讀不到的網站</p>
      </Card>
      <Card title="稽核紀錄">
        {progress?.audit ? <ProgressBox id="progress-audit" item={progress.audit} stopped={pollStopped} /> : null}
        {audits.length ? audits.map((run, r) => {
          const count = run.batches.reduce((sum, b) => sum + b.items.length, 0);
          const pending = run.batches.some((b) => b.canApply || b.applying);
          return (
            <details class="audit" key={run.at} open={r === 0 && pending}>
              <summary>{run.at}{run.auto ? "・自動" : ""}・建議 {count} 筆{pending ? "・待處理" : ""}{run.undone ? "・已全部復原" : ""}</summary>
              <p class="audit-summary">
                檢查了 {run.vectors} 張卡片的向量{run.cards > run.vectors ? `（還有 ${run.cards - run.vectors} 張還沒算好，這次沒檢查）` : ""}。
                {"\n"}已檢查 {run.checked} 張（向量挑出、{run.by ?? "Claude"} 看過），
                {run.remaining > 0 ? `還有 ${run.remaining} 張還沒檢查。` : "全部檢查完了（卡片內容、標籤或分類改了才會再檢查）。"}
              </p>
              {run.batches.length ? run.batches.map((b) => (
                <div class="audit-batch" key={b.id}>
                  <p class="audit-batch-head">第 {b.seq} 批・候選 {b.candidates} 張・建議 {b.items.length} 筆</p>
                  {b.items.length ? b.items.map((item) => (
                    <AuditItemRow key={item.n} item={item} applying={b.applying}
                      onApply={b.canApply && item.result === "open" ? () => void auditAct("apply", b.id, item.n) : null} disabled={!auditReady}
                      busy={busy(`audit:apply:${b.id}:${item.n}`)} />
                  )) : <p class="muted">{b.note ?? "這批的卡片都標對了，沒有要修改的。"}</p>}
                  {b.canApply || b.canNext ? (
                    <div class="audit-actions">
                      {b.canApply ? <button type="button" class={busyClass(busy(`audit:apply:${b.id}:all`), "command")}
                        aria-busy={busy(`audit:apply:${b.id}:all`)} disabled={!auditReady}
                        onClick={() => void auditAct("apply", b.id, null)}>全部套用</button> : null}
                      {b.canApply ? <button type="button" class={busyClass(busy(`audit:cancel:${b.id}:all`), "row-action")}
                        aria-busy={busy(`audit:cancel:${b.id}:all`)} disabled={!auditReady}
                        onClick={() => void auditAct("cancel", b.id, null)}>不套用</button> : null}
                      {b.canNext ? <button type="button" class={busyClass(busy(`audit:next:${b.id}:all`), "row-action next")}
                        aria-busy={busy(`audit:next:${b.id}:all`)} disabled={!auditReady}
                        onClick={() => void auditAct("next", b.id, null)}>下一批（還有 {b.remaining} 張）</button> : null}
                    </div>
                  ) : null}
                  {b.canApply && b.canNext ? <p class="note">＊按「下一批」時，這批沒套用的會標成沒有套用</p> : null}
                </div>
              )) : <p class="muted">這次沒有建議修改的卡片。</p>}
            </details>
          );
        }) : <p class="muted">{data ? "還沒有稽核紀錄（傳 /audit 開始）。" : "--"}</p>}
        <p class="note">＊套用前會確認卡片沒被改過；聊天室裡那則稽核訊息也會跟著更新</p>
      </Card>
    </>
  );
}
