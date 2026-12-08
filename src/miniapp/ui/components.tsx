// 管理畫面（#52）可以重複使用的元件：卡片、進度條、長條圖、鍵值清單、分頁列。
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";

export function Card({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class="card">
      <h2>{title}</h2>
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

export interface ChartBar { label: string; value: number; title: string }

/**
 * 長條圖（SVG）：每根長條一個期間，max 是縱軸上限；limit 有給時畫一條參考線（例如 80%）。
 * 指到（滑鼠移入）或點到（手機）哪一欄，就立刻在上方顯示那根長條的完整數字（使用者 2026-12-08 要求：不要等瀏覽器的延遲提示）。
 * 每一欄整欄都能指，不必剛好指在長條上；值很小的長條也指得到。
 */
export function BarChart({ bars, max, limit, labelEvery = 1, ariaLabel }: {
  bars: ChartBar[]; max: number; limit?: number; labelEvery?: number; ariaLabel: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const width = 320;
  const height = 120;
  const bottom = 18;
  const top = 4;
  const span = height - bottom - top;
  const step = width / Math.max(bars.length, 1);
  const barWidth = Math.max(step * 0.7, 1);
  const y = (v: number) => top + span - (Math.min(v, max) / max) * span;
  const shown = active !== null && active < bars.length ? bars[active] : undefined;
  // 提示框以該欄中心為準；靠近兩端時改成貼齊左右邊，不超出卡片。
  const center = active === null ? 0 : ((active + 0.5) / Math.max(bars.length, 1)) * 100;
  const align = center < 20 ? "start" : center > 80 ? "end" : "middle";
  return (
    <div class="chart-wrap">
      <div class={`chart-tip align-${align}`} role="status" aria-live="polite"
        style={{ ...(align === "start" ? { left: "0" } : align === "end" ? { right: "0" } : { left: `${center}%` }),
          visibility: shown ? "visible" : "hidden" }}>
        {shown?.title ?? ""}
      </div>
      <svg class="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel}
        onPointerLeave={(e) => { if (e.pointerType === "mouse") setActive(null); }}>
        {limit !== undefined && limit < max
          ? <line class="chart-limit" x1={0} x2={width} y1={y(limit)} y2={y(limit)} /> : null}
        <line class="chart-axis" x1={0} x2={width} y1={top + span} y2={top + span} />
        {bars.map((b, i) => (
          <g key={b.label}>
            <rect class={`chart-bar${limit !== undefined && b.value >= limit ? " over" : ""}${i === active ? " active" : ""}`}
              x={i * step + (step - barWidth) / 2} y={y(b.value)} width={barWidth} height={top + span - y(b.value)} />
            {(bars.length - 1 - i) % labelEvery === 0
              ? <text class="chart-label" x={i === bars.length - 1 ? width : i * step + step / 2} y={height - 4}
                text-anchor={i === bars.length - 1 ? "end" : "middle"}>{b.label}</text> : null}
            <rect class="chart-hit" x={i * step} y={0} width={step} height={height}
              onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)} />
          </g>
        ))}
      </svg>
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
          <dd>{item.value}</dd>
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
