// 管理畫面（#52）可以重複使用的元件：卡片、進度條、長條圖、鍵值清單、分頁列。
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { barIndexAt } from "./chart.ts";
import { hostSegments } from "./wrap.ts";

/** aside：標題右邊的一小段文字（例如整張卡片共用的更新時間）。 */
export function Card({ title, aside, children }: { title: string; aside?: string; children: ComponentChildren }) {
  return (
    <section class="card">
      {aside === undefined ? <h2>{title}</h2> : <div class="card-head"><h2>{title}</h2><span class="muted">{aside}</span></div>}
      {children}
    </section>
  );
}

export type Level = "ok" | "warn" | "break";

/** 一項用量：名稱、數字與百分比條。pct 為 null 時畫空的條（還沒有資料）。 */
export function Meter({ label, detail, pct, level = "ok" }: { label: string; detail: string; pct: number | null; level?: Level }) {
  const width = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  return (
    <div class="meter">
      <div class="meter-head">
        <span>{label}</span>
        <span class="muted">{detail}</span>
      </div>
      <div class="meter-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={pct ?? undefined}>
        <div class={`meter-fill level-${level}`} style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

/** 一邊的用量；整個是 null 時還沒有資料（不畫條，數字寫 --）。 */
export interface Share { percent: number; level: Level }
const SOURCES = [{ key: "own", label: "Gleaner 估算" }, { key: "official", label: "Cloudflare 官方" }] as const;

/** SplitMeter 的顏色說明，一張卡片放一次。 */
export function SplitLegend() {
  return (
    <div class="split-legend">
      {SOURCES.map((s) => <span key={s.key}><i class={`split-${s.key}`} />{s.label}</span>)}
    </div>
  );
}

/**
 * 上下對半的進度條（#332）：上半是 Gleaner 估算，下半是 Cloudflare 官方，右邊的百分比各自對齊那一半。
 * 顏色代表來源，接近上限時改由數字變色。official 不給時是官方查不到的項目，畫成一整條估算。
 */
export function SplitMeter({ label, detail, own, official }: { label: string; detail: string; own: Share; official?: Share | null }) {
  const shares = { own, official };
  const shown = SOURCES.filter((s) => shares[s.key] !== undefined);
  return (
    <div class="meter">
      <div class="meter-head">
        <span>{label}</span>
        <span class="muted">{detail}</span>
      </div>
      <div class="split">
        <div class="split-track">
          {shown.map((s) => {
            const pct = shares[s.key]?.percent;
            return (
              <div key={s.key} role="meter" aria-label={`${label} ${s.label}`} aria-valuemin={0} aria-valuemax={100}
                aria-valuenow={pct === undefined ? undefined : Math.min(100, pct)} aria-valuetext={pct === undefined ? "--" : `${pct}%`}>
                <div class={`split-fill split-${s.key}`} style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
              </div>
            );
          })}
        </div>
        <div class="split-values" aria-hidden="true">
          {shown.map((s) => {
            const share = shares[s.key];
            return <span key={s.key} class={`text-${share?.level ?? "ok"}`}>{share ? `${share.percent}%` : "--"}</span>;
          })}
        </div>
      </div>
    </div>
  );
}

/** 一根長條：label 是橫軸標籤；tipTitle、tipValue 是指到時浮動卡片的兩行（期間、數字）。 */
export interface ChartBar { label: string; value: number; tipTitle: string; tipValue: string }

/** 縱軸格線：value 是數值，label 是左側顯示的文字。 */
export interface ChartTick { value: number; label: string }

/**
 * 長條圖（SVG）：每根長條一個期間，max 是縱軸上限；limit 有給時畫一條參考線（例如 80%）；ticks 畫縱軸格線與數字。
 * 指到（滑鼠移入）或點到（手機）哪一欄，那一欄立刻加上底色，旁邊浮出「期間／數字」的小卡片
 * （使用者 2026-12-08 要求：不要等瀏覽器的延遲提示，樣式參考 Claude Console 的每日費用圖）。
 * 每一欄整欄都能指，不必剛好指在長條上；值很小的長條也指得到。
 * 手指按住左右拖移時，底色與小卡片跟著手指所在的那一欄（#122）；上下滑動照常捲動頁面（style.css 的 touch-action）。
 */
export function BarChart({ bars, max, limit, ticks = [], labelEvery = 1, ariaLabel }: {
  bars: ChartBar[]; max: number; limit?: number; ticks?: ChartTick[]; labelEvery?: number; ariaLabel: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const chart = useRef<SVGSVGElement>(null);
  // 觸控放開後小卡片會留著給人看；按到這張圖以外的地方（包括另一張圖）就收掉，畫面上只會有一張小卡片（#122）。
  const open = active !== null;
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!chart.current?.contains(e.target as Node)) setActive(null); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  const width = 320;
  const height = 132;
  const gutter = ticks.length ? 34 : 0;
  const bottom = 18;
  const top = 8;
  const span = height - bottom - top;
  const plot = width - gutter;
  const step = plot / Math.max(bars.length, 1);
  const barWidth = Math.max(step * 0.7, 1);
  const y = (v: number) => top + span - (Math.min(Math.max(v, 0), max) / max) * span;
  const x = (i: number) => gutter + i * step;
  const shown = active !== null && active < bars.length ? bars[active] : undefined;
  // 卡片放在該欄右邊；欄位在右半邊時改放左邊，不超出卡片。縱向對齊長條頂端。
  const right = active !== null && x(active) + step / 2 > gutter + plot / 2;
  const tipStyle = shown && active !== null ? {
    left: `${((right ? x(active) : x(active) + step) / width) * 100}%`,
    // 卡片頂端對齊長條頂端，但底緣不低於 0% 的水平線（減掉 --tip-gap），不遮住橫軸日期（使用者 2026-12-08）。
    top: `min(${(y(shown.value) / height) * 100}%, calc(${((top + span) / height) * 100}% - var(--tip-height) - var(--tip-gap)))`,
  } : {};
  // 觸控的 pointer 事件會一直送給按下的那一欄，pointerenter 不會換欄，所以依手指的位置自己算（滑鼠照舊用 pointerenter）。
  const drag = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    setActive(barIndexAt(e.clientX, box.left, box.width, width, gutter, bars.length));
  };
  return (
    <div class="chart-wrap">
      <svg ref={chart} class="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} onPointerMove={drag}
        onPointerLeave={(e) => { if (e.pointerType === "mouse") setActive(null); }}>
        {ticks.map((t) => (
          <g key={t.value}>
            <line class="chart-grid" x1={gutter} x2={width} y1={y(t.value)} y2={y(t.value)} />
            <text class="chart-label" x={gutter - 4} y={y(t.value) + 3} text-anchor="end">{t.label}</text>
          </g>
        ))}
        {shown && active !== null ? <rect class="chart-band" x={x(active)} y={top} width={step} height={span} /> : null}
        {limit !== undefined && limit < max
          ? <line class="chart-limit" x1={gutter} x2={width} y1={y(limit)} y2={y(limit)} /> : null}
        <line class="chart-axis" x1={gutter} x2={width} y1={top + span} y2={top + span} />
        {bars.map((b, i) => (
          <g key={b.label}>
            <rect class={`chart-bar${limit !== undefined && b.value >= limit ? " over" : ""}`}
              x={x(i) + (step - barWidth) / 2} y={y(b.value)} width={barWidth} height={top + span - y(b.value)} rx={1} />
            {(bars.length - 1 - i) % labelEvery === 0
              ? <text class="chart-label" x={i === bars.length - 1 ? width : x(i) + step / 2} y={height - 4}
                text-anchor={i === bars.length - 1 ? "end" : "middle"}>{b.label}</text> : null}
            <rect class="chart-hit" x={x(i)} y={0} width={step} height={height}
              onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)} />
          </g>
        ))}
      </svg>
      <div class={`chart-tip${right ? " left" : ""}`} role="status" aria-live="polite"
        style={{ ...tipStyle, visibility: shown ? "visible" : "hidden" }}>
        <div class="chart-tip-title">{shown?.tipTitle ?? ""}</div>
        <div class="chart-tip-value">{shown?.tipValue ?? ""}</div>
      </div>
    </div>
  );
}

/** 一行輸入框加按鈕（加入網域）。onAdd 回傳 true 時清空輸入框。 */
export function AddForm({ placeholder, button, disabled, busy, onAdd }: {
  placeholder: string; button: string; disabled: boolean; busy: boolean; onAdd: (value: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState("");
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!value.trim() || disabled) return;
    if (await onAdd(value.trim())) setValue("");
  };
  return (
    <form class="add-form" onSubmit={(e) => void submit(e)}>
      <input type="text" inputMode="url" autoCapitalize="off" autoCorrect="off" spellcheck={false} placeholder={placeholder}
        aria-label={placeholder} value={value} onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
      <button type="submit" class={busyClass(busy)} aria-busy={busy} disabled={disabled || !value.trim()}>{button}</button>
    </form>
  );
}

/** 按鈕等待中：按鈕裡畫圓形的無限進度（文字隱藏但保留寬度，按鈕不跳動；使用者 2026-12-09 要求）。 */
export const busyClass = (busy: boolean, base = ""): string => [base, busy ? "busy" : ""].filter(Boolean).join(" ");

/** 直線進度條：ratio 是完成的比例（0～1）；null 時畫來回移動的無限進度條。 */
export function LinearProgress({ ratio, label }: { ratio: number | null; label: string }) {
  const pct = ratio === null ? undefined : Math.round(ratio * 100);
  return (
    <div class={`linear${ratio === null ? " indeterminate" : ""}`} role="progressbar" aria-label={label} aria-valuemin={0}
      aria-valuemax={100} aria-valuenow={pct}>
      <div class="linear-fill" style={ratio === null ? undefined : { width: `${pct}%` }} />
    </div>
  );
}

/** 鍵值清單（設定、統計）。 */
export function KeyValues({ items }: { items: Array<{ label: string; value: string }> }) {
  return (
    <dl class="kv">
      {items.map((item) => (
        <div class="kv-row" key={item.label}>
          <dt>{item.label}</dt>
          {/* 網址只在「.」後面換行（wrap.ts）。 */}
          <dd>{hostSegments(item.value).map((part, i) => (i ? [<wbr key={i} />, part] : part))}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Tabs<T extends string>({ tabs, current, onSelect }: {
  tabs: Array<{ id: T; label: string }>; current: T; onSelect: (id: T) => void;
}) {
  return (
    <nav class="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={t.id === current} class={t.id === current ? "active" : ""}
          onClick={() => onSelect(t.id)}>
          {t.label}
        </button>
      ))}
    </nav>
  );
}
