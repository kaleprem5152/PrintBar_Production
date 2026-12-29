"use client";

import { useEffect, useRef, useState } from "react";
import { cx } from "./ui";

/** Series colours from the website palette, one per measure. Always paired with a visible legend or title. */
export const SERIES = { ink: "#101216", signal: "#f2542d", green: "#14925f", amber: "#d98a00", red: "#d6342c", stone: "#b9b2a3" };

export type ChartSeries = { name: string; color: string; values: number[] };

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

export function Legend({ items }: { items: { name: string; color: string }[] }) {
  return (
    <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[14px] text-ink/70" aria-label="Legend">
      {items.map((i) => <li key={i.name} className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: i.color }} aria-hidden />{i.name}</li>)}
    </ul>
  );
}

/**
 * Bar (stacked) or line chart of real aggregates. A visually hidden data table carries the same numbers for screen readers,
 * and the hover read-out is also reachable by touch. Pass only values the API returned.
 */
export function TrendChart({ type = "bar", labels, series, height = 220, fmt = (n) => String(n), axisFmt, title, highlightLast }: {
  type?: "bar" | "line"; labels: string[]; series: ChartSeries[]; height?: number; fmt?: (n: number) => string; axisFmt?: (n: number) => string; title: string; /** Draw the last bar (today) in orange. */ highlightLast?: boolean;
}) {
  const [ref, w] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const n = labels.length;
  const padL = 48, padR = 8, padT = 12, padB = 30;
  const iw = Math.max(10, w - padL - padR);
  const ih = height - padT - padB;
  const totals = labels.map((_, i) => (type === "bar" ? series.reduce((a, s) => a + (s.values[i] ?? 0), 0) : Math.max(0, ...series.map((s) => s.values[i] ?? 0))));
  const max = niceMax(Math.max(...totals, 0));
  const y = (v: number) => padT + ih - (v / max) * ih;
  const step = iw / Math.max(1, n);
  const x = (i: number) => padL + (type === "bar" ? step * i + step / 2 : n === 1 ? iw / 2 : (iw * i) / (n - 1));
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 68))));
  const ticks = [0, 0.5, 1].map((t) => t * max);
  const barW = Math.max(2, Math.min(44, step * 0.62));
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const px = e.clientX - r.left - padL;
    const i = type === "bar" ? Math.floor(px / step) : Math.round((px / iw) * (n - 1));
    setHover(i >= 0 && i < n ? i : null);
  };
  return (
    <div>
      <div ref={ref} className="relative w-full select-none" style={{ height }} role="img" aria-label={`${title}. A data table follows.`}>
        {w > 0 && (
          <svg width={w} height={height} className="touch-pan-y overflow-visible" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)}>
            {ticks.map((t, i) => (
              <g key={i}>
                <line x1={padL} x2={w - padR} y1={y(t)} y2={y(t)} stroke="#ddd8cc" strokeDasharray={i === 0 ? undefined : "3 4"} />
                <text x={padL - 6} y={y(t) + 3.5} textAnchor="end" fontSize="13" fill="#6a6f79">{(axisFmt ?? fmt)(t)}</text>
              </g>
            ))}
            {labels.map((l, i) => (i % every === 0 ? <text key={i} x={x(i)} y={height - 7} textAnchor="middle" fontSize="13" fill="#6a6f79">{l}</text> : null))}
            {hover != null && <rect x={type === "bar" ? padL + step * hover : x(hover) - 0.5} y={padT} width={type === "bar" ? step : 1} height={ih} fill={type === "bar" ? "#ebe7dd" : "#b9b2a3"} />}
            {type === "bar" && labels.map((_, i) => {
              let acc = 0;
              return series.map((s, si) => {
                const v = s.values[i] ?? 0;
                const bh = (v / max) * ih;
                const by = y(acc + v);
                acc += v;
                return v > 0 ? <rect key={`${i}-${si}`} x={x(i) - barW / 2} y={by} width={barW} height={bh} rx={Math.min(5, barW / 4)} fill={highlightLast && i === n - 1 ? SERIES.signal : s.color} opacity={hover == null || hover === i ? 1 : 0.55} /> : null;
              });
            })}
            {type === "line" && series.map((s) => {
              const line = "M" + s.values.map((v, i) => `${x(i)},${y(v)}`).join("L");
              return (
                <g key={s.name}>
                  <path d={line} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                  {n === 1 && <circle cx={x(0)} cy={y(s.values[0] ?? 0)} r={4} fill={s.color} />}
                  {hover != null && <circle cx={x(hover)} cy={y(s.values[hover] ?? 0)} r={4} fill="#fff" stroke={s.color} strokeWidth={2} />}
                </g>
              );
            })}
          </svg>
        )}
        {hover != null && w > 0 && (
          <div className="pointer-events-none absolute z-10 min-w-36 rounded-2xl bg-ink px-3.5 py-2.5 text-[14px] text-paper shadow-lg" style={{ top: 0, left: Math.min(Math.max(0, x(hover) - 72), Math.max(0, w - 150)) }}>
            <div className="mb-1 font-medium text-paper/70">{labels[hover]}</div>
            {series.map((s) => (
              <div key={s.name} className="flex items-center justify-between gap-3">
                <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm" style={{ background: s.color }} />{s.name}</span>
                <span className="font-medium tabular">{fmt(s.values[hover] ?? 0)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead><tr><th scope="col">Period</th>{series.map((s) => <th key={s.name} scope="col">{s.name}</th>)}</tr></thead>
        <tbody>{labels.map((l, i) => <tr key={i}><th scope="row">{l}</th>{series.map((s) => <td key={s.name}>{fmt(s.values[i] ?? 0)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** Horizontal share bar with a text value; the bar width is `pct` (0..100). Never colour-only: the value is always printed. */
export function ShareBar({ label, pct, text, tone = "ink", note }: { label: string; pct: number | null; text: string; tone?: "ink" | "signal" | "good" | "warn"; note?: string }) {
  const fill = { ink: "bg-ink", signal: "bg-signal", good: "bg-ok", warn: "bg-warn" }[tone];
  return (
    <li>
      <div className="mb-2 flex items-baseline justify-between gap-3 text-[15px]">
        <span className="min-w-0 font-medium text-ink">{label}</span>
        <span className="shrink-0 text-ink/75 tabular">{text}</span>
      </div>
      <div className="h-2.5 overflow-hidden rounded-full bg-paper-2" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-valuetext={pct == null ? "not known" : text}>
        <div className={cx("h-full rounded-full", fill)} style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }} />
      </div>
      {note && <p className="mt-1.5 text-[14px] text-mute">{note}</p>}
    </li>
  );
}
