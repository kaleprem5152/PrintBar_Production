"use client";

/**
 * Admin design system (restrained enterprise look).
 * Tokens: neutral slate surfaces, a single blue accent, 4px spacing scale, 13px body / 12px meta / 16px page title.
 * Status colour is used only for meaning (green ok, amber attention, red failure) and never as decoration.
 */
import {
  createContext, useCallback, useContext, useEffect, useId, useRef, useState, useSyncExternalStore,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from "react";
import type { ApiErr } from "@/lib/client";
import { istDateKey } from "@/lib/format";
import { classifyFreshness, formatAge, type Freshness as FreshnessState } from "./logic";

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

/* ───────── icons ───────── */
const P: Record<string, string[]> = {
  overview: ["M3 3h7v9H3z", "M14 3h7v5h-7z", "M14 12h7v9h-7z", "M3 16h7v5H3z"],
  jobs: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6", "M16 13H8", "M16 17H8", "M10 9H8"],
  printer: ["M6 9V2h12v7", "M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2", "M6 14h12v8H6z"],
  kiosk: ["M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M8 21h8", "M12 17v4"],
  payments: ["M3 5h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z", "M1 10h22"],
  pricing: ["M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z", "M7 7h.01"],
  inventory: ["M16.5 9.4 7.5 4.21", "M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z", "M3.27 6.96 12 12.01l8.73-5.05", "M12 22.08V12"],
  analytics: ["M3 3v18h18", "M18 17V9", "M13 17V5", "M8 17v-3"],
  bell: ["M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9", "M13.73 21a2 2 0 0 1-3.46 0"],
  camera: ["M4 7h3l2-3h6l2 3h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z", "M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"],
  users: ["M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M23 21v-2a4 4 0 0 0-3-3.87", "M16 3.13a4 4 0 0 1 0 7.75"],
  user: ["M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2", "M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"],
  audit: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z", "m9 12 2 2 4-4"],
  settings: ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3", "M1 14h6", "M9 8h6", "M17 16h6"],
  menu: ["M3 12h18", "M3 6h18", "M3 18h18"],
  x: ["M18 6 6 18", "M6 6l12 12"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "m21 21-4.35-4.35"],
  refresh: ["M23 4v6h-6", "M1 20v-6h6", "M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"],
  chevronDown: ["m6 9 6 6 6-6"],
  chevronRight: ["m9 18 6-6-6-6"],
  chevronLeft: ["m15 18-6-6 6-6"],
  chevronUp: ["m18 15-6-6-6 6"],
  alert: ["M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z", "M12 9v4", "M12 17h.01"],
  check: ["M20 6 9 17l-5-5"],
  checkCircle: ["M22 11.08V12a10 10 0 1 1-5.93-9.14", "M22 4 12 14.01l-3-3"],
  xCircle: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "m15 9-6 6", "m9 9 6 6"],
  zap: ["M13 2 3 14h9l-1 8 10-12h-9l1-8z"],
  pause: ["M6 4h4v16H6z", "M14 4h4v16h-4z"],
  play: ["M5 3l14 9-14 9V3z"],
  wrench: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"],
  power: ["M18.36 6.64a9 9 0 1 1-12.73 0", "M12 2v10"],
  wifi: ["M5 12.55a11 11 0 0 1 14.08 0", "M1.42 9a16 16 0 0 1 21.16 0", "M8.53 16.11a6 6 0 0 1 6.95 0", "M12 20h.01"],
  wifiOff: ["M1 1l22 22", "M16.72 11.06A10.94 10.94 0 0 1 19 12.55", "M5 12.55a10.94 10.94 0 0 1 5.17-2.39", "M10.71 5.05A16 16 0 0 1 22.58 9", "M1.42 9a15.91 15.91 0 0 1 4.7-2.88", "M8.53 16.11a6 6 0 0 1 6.95 0", "M12 20h.01"],
  download: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"],
  logout: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "m16 17 5-5-5-5", "M21 12H9"],
  plus: ["M12 5v14", "M5 12h14"],
  filter: ["M22 3H2l8 9.46V19l4 2v-8.54L22 3z"],
  clock: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M12 6v6l4 2"],
  cpu: ["M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z", "M9 9h6v6H9z", "M9 1v3", "M15 1v3", "M9 20v3", "M15 20v3", "M20 9h3", "M20 14h3", "M1 9h3", "M1 14h3"],
  lock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
  info: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M12 16v-4", "M12 8h.01"],
  eye: ["M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
  retry: ["M1 4v6h6", "M3.51 15a9 9 0 1 0 2.13-9.36L1 10"],
  ban: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "m4.93 4.93 14.14 14.14"],
  undo: ["M3 7v6h6", "M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"],
  phone: ["M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z", "M12 18h.01"],
  more: ["M12 12h.01", "M19 12h.01", "M5 12h.01"],
  file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6"],
  trending: ["M23 6l-9.5 9.5-5-5L1 18", "M17 6h6v6"],
  rupee: ["M6 3h12", "M6 8h12", "M9 13H6", "M6 13h3c6.667 0 6.667-10 0-10", "M6 13l8.5 8"],
  terminal: ["m4 17 6-6-6-6", "M12 19h8"],
  activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  calendar: ["M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z", "M16 2v4", "M8 2v4", "M3 10h18"],
  sort: ["m7 15 5 5 5-5", "m7 9 5-5 5 5"],
};
export function Icon({ name, className = "h-5 w-5", strokeWidth = 1.9 }: { name: string; className?: string; strokeWidth?: number }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={cx("shrink-0", className)} aria-hidden="true">
      {(P[name] ?? P.info).map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}

/** Date range in IST day keys (YYYY-MM-DD), the format every /api/admin route expects. */
export type Range = { preset: "today" | "7d" | "30d" | "custom"; from: string; to: string };
export function presetRange(preset: Range["preset"]): Range {
  const now = new Date();
  const days = preset === "today" ? 0 : preset === "7d" ? 6 : 29;
  return { preset, from: istDateKey(new Date(now.getTime() - days * 86400_000)), to: istDateKey(now) };
}

/** Re-rendering clock (default every 5s) so relative ages stay honest without calling Date.now() during render. */
export function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Page number that resets to 1 whenever the filter key changes (no effect needed). */
export function usePage(filterKey: string): [number, (p: number) => void] {
  const [st, setSt] = useState({ key: filterKey, page: 1 });
  const page = st.key === filterKey ? st.page : 1;
  return [page, (p: number) => setSt({ key: filterKey, page: p })];
}

/** Browser connectivity via the online/offline events. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    (cb) => { window.addEventListener("online", cb); window.addEventListener("offline", cb); return () => { window.removeEventListener("online", cb); window.removeEventListener("offline", cb); }; },
    () => navigator.onLine,
    () => true,
  );
}

export type Tone = "neutral" | "info" | "good" | "warn" | "bad" | "accent";

const TONE: Record<Tone, { badge: string; dot: string; panel: string; text: string }> = {
  neutral: { badge: "bg-slate-100 text-slate-700 ring-slate-200", dot: "bg-slate-400", panel: "border-slate-200 bg-slate-50", text: "text-slate-600" },
  info: { badge: "bg-sky-50 text-sky-800 ring-sky-200", dot: "bg-sky-500", panel: "border-sky-200 bg-sky-50", text: "text-sky-700" },
  good: { badge: "bg-emerald-50 text-emerald-800 ring-emerald-200", dot: "bg-emerald-500", panel: "border-emerald-200 bg-emerald-50", text: "text-emerald-700" },
  warn: { badge: "bg-amber-50 text-amber-900 ring-amber-200", dot: "bg-amber-500", panel: "border-amber-200 bg-amber-50", text: "text-amber-800" },
  bad: { badge: "bg-red-50 text-red-800 ring-red-200", dot: "bg-red-500", panel: "border-red-200 bg-red-50", text: "text-red-700" },
  accent: { badge: "bg-indigo-50 text-indigo-800 ring-indigo-200", dot: "bg-indigo-500", panel: "border-indigo-200 bg-indigo-50", text: "text-indigo-700" },
};

/** Map the legacy constants tones onto the admin tones. */
export function toTone(t: string | undefined): Tone {
  switch (t) {
    case "green": return "good";
    case "amber": return "warn";
    case "red": return "bad";
    case "blue": return "info";
    case "violet": return "accent";
    default: return "neutral";
  }
}

export const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600";

/* ───────── buttons ───────── */
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "md" | "sm";
  loading?: boolean;
  icon?: string;
};
const VARIANT = {
  primary: "bg-blue-600 text-white hover:bg-blue-700",
  secondary: "bg-white text-slate-800 ring-1 ring-inset ring-slate-300 hover:bg-slate-50",
  danger: "bg-red-600 text-white hover:bg-red-700",
  ghost: "text-slate-700 hover:bg-slate-100",
};
export function Button({ variant = "secondary", size = "md", loading, icon, className, children, disabled, type = "button", ...rest }: BtnProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "inline-flex select-none items-center justify-center gap-2 rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        FOCUS,
        size === "md" ? "min-h-10 px-3.5 text-sm" : "min-h-9 px-3 text-[13px]",
        VARIANT[variant],
        className,
      )}
    >
      {loading ? <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : icon ? <Icon name={icon} className="h-4 w-4" /> : null}
      {children}
    </button>
  );
}

export function IconButton({ icon, label, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string }) {
  return (
    <button type="button" {...rest} aria-label={label} title={label} className={cx("inline-flex h-10 w-10 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 disabled:opacity-40", FOCUS, className)}>
      <Icon name={icon} className="h-[18px] w-[18px]" />
    </button>
  );
}

/* ───────── surfaces ───────── */
export function Badge({ tone = "neutral", children, dot, className, title }: { tone?: Tone; children: ReactNode; dot?: boolean; className?: string; title?: string }) {
  return (
    <span title={title} className={cx("inline-flex items-center gap-1.5 whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset", TONE[tone].badge, className)}>
      {dot && <span className={cx("h-1.5 w-1.5 rounded-full", TONE[tone].dot)} aria-hidden />}
      {children}
    </span>
  );
}

export function Card({ title, subtitle, action, children, className, padded = true, id }: { title?: ReactNode; subtitle?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; padded?: boolean; id?: string }) {
  return (
    <section id={id} className={cx("min-w-0 rounded-lg border border-slate-200 bg-white", className)}>
      {(title || action) && (
        <header className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-3">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold text-slate-900">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </header>
      )}
      <div className={cx(padded && "p-4")}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900">{title}</h1>
        {subtitle && <p className="mt-0.5 text-[13px] text-slate-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function KV({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className={cx("mt-0.5 break-words text-[13px] text-slate-900", mono && "font-mono text-xs")}>{children}</dd>
    </div>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: Tone; title?: string; children?: ReactNode }) {
  return (
    <div role={tone === "bad" ? "alert" : "status"} className={cx("flex gap-3 rounded-md border p-3 text-[13px]", TONE[tone].panel)}>
      <Icon name={tone === "bad" || tone === "warn" ? "alert" : "info"} className={cx("mt-0.5 h-4 w-4", TONE[tone].text)} />
      <div className="min-w-0 text-slate-700">
        {title && <p className="font-medium text-slate-900">{title}</p>}
        {children && <div className={cx(title && "mt-0.5", "leading-relaxed")}>{children}</div>}
      </div>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx("animate-pulse rounded bg-slate-200/70", className)} />;
}

export function EmptyState({ icon = "search", title, hint, action }: { icon?: string; title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <div className="mb-3 grid h-10 w-10 place-items-center rounded-full bg-slate-100 text-slate-400"><Icon name={icon} className="h-5 w-5" /></div>
      <p className="text-sm font-medium text-slate-900">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-[13px] text-slate-500">{hint}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: ApiErr | Error | null; retry?: () => void }) {
  const status = (error as ApiErr | null)?.status;
  const offline = status === 0;
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-10 text-center">
      <div className="mb-3 grid h-10 w-10 place-items-center rounded-full bg-red-50 text-red-600"><Icon name={offline ? "wifiOff" : "alert"} className="h-5 w-5" /></div>
      <p className="text-sm font-medium text-slate-900">{status === 403 ? "You don't have access to this" : offline ? "You appear to be offline" : "Couldn't load data"}</p>
      <p className="mt-1 max-w-sm text-[13px] text-slate-500">{error?.message}</p>
      {retry && status !== 403 && <Button className="mt-4" size="sm" icon="refresh" onClick={retry}>Try again</Button>}
    </div>
  );
}

/** Shown above content that is still displayed from an earlier successful load while the latest refresh failed. */
export function StaleBanner({ error, updatedAt, retry }: { error: Error | null; updatedAt: number | null; retry: () => void }) {
  const now = useNow();
  if (!error || !updatedAt) return null;
  return (
    <Notice tone="warn" title="Showing the last successful data">
      Refresh failed ({error.message}). Figures below are from {formatAge(now - updatedAt)} and may be out of date.{" "}
      <button type="button" onClick={retry} className={cx("font-medium underline", FOCUS)}>Retry now</button>
    </Notice>
  );
}

/* ───────── data-state labelling ───────── */
export type DataKind = "current" | "today" | "historical" | "estimate" | "unavailable" | "stale" | "partial";
const KIND: Record<DataKind, { label: string; tone: Tone; hint: string }> = {
  current: { label: "Current", tone: "good", hint: "Read from the live database at the time shown" },
  today: { label: "Today", tone: "info", hint: "Counted for the selected date range" },
  historical: { label: "Historical", tone: "neutral", hint: "Counted over a past period or all time" },
  estimate: { label: "Estimate", tone: "warn", hint: "Derived, not measured" },
  unavailable: { label: "Unavailable", tone: "neutral", hint: "The API does not provide this value" },
  stale: { label: "Stale", tone: "bad", hint: "The source has stopped reporting" },
  partial: { label: "Partial", tone: "warn", hint: "Covers only part of the data (see note)" },
};
export function KindTag({ kind, text, title }: { kind: DataKind; text?: string; title?: string }) {
  const k = KIND[kind];
  return <Badge tone={k.tone} title={title ?? k.hint}>{text ?? k.label}</Badge>;
}

/** Telemetry freshness chip: compares the timestamp with the reference clock (server time when available). */
export function Freshness({ at, nowMs, staleMs, serverOnline }: { at: string | null | undefined; nowMs: number; staleMs?: number; serverOnline?: boolean }) {
  const f = classifyFreshness(at, nowMs, staleMs);
  const state: FreshnessState = serverOnline === false && f.state === "current" ? "stale" : f.state;
  if (state === "unavailable") return <Badge tone="neutral">No heartbeat</Badge>;
  return (
    <span className="inline-flex items-center gap-1.5 text-[13px] text-slate-700" title={at ?? undefined}>
      <Badge tone={state === "stale" ? "bad" : "good"}>{state === "stale" ? "Stale" : "Current"}</Badge>
      <span className="tabular text-slate-500">{formatAge(f.ageMs)}</span>
    </span>
  );
}

/** Neutral data-age indicator (no fake "live" pulse). Shows refresh failures explicitly. */
export function UpdatedAt({ updatedAt, refreshing, onRefresh, failed }: { updatedAt: number | null; refreshing: boolean; onRefresh: () => void; failed?: boolean }) {
  const now = useNow();
  return (
    <button type="button" onClick={onRefresh} aria-label="Refresh data" className={cx("inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-xs hover:bg-slate-100", failed ? "text-red-700" : "text-slate-500", FOCUS)}>
      <span className="tabular">{refreshing ? "Refreshing…" : failed ? "Refresh failed" : updatedAt ? `Updated ${formatAge(now - updatedAt)}` : "Loading…"}</span>
      <Icon name="refresh" className={cx("h-3.5 w-3.5", refreshing && "animate-spin")} />
    </button>
  );
}

export function Stat({ label, value, note, kind, tone = "neutral", href, onClick }: { label: string; value: ReactNode; note?: ReactNode; kind?: ReactNode; tone?: Tone; href?: string; onClick?: () => void }) {
  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium text-slate-500">{label}</p>
        {kind}
      </div>
      <p className={cx("mt-1.5 truncate text-xl font-semibold tabular", tone === "bad" ? "text-red-700" : tone === "warn" ? "text-amber-800" : "text-slate-900")}>{value}</p>
      {note && <p className="mt-0.5 min-h-4 text-xs text-slate-500">{note}</p>}
    </>
  );
  const cls = cx("block min-w-0 rounded-lg border border-slate-200 bg-white p-3.5 text-left", (href || onClick) && cx("hover:border-slate-300", FOCUS));
  if (href) return <a href={href} className={cls}>{body}</a>;
  if (onClick) return <button type="button" onClick={onClick} className={cx(cls, "w-full")}>{body}</button>;
  return <div className={cls}>{body}</div>;
}

/* ───────── form controls ───────── */
const fieldCls = "block w-full min-h-10 rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/25 disabled:bg-slate-50 disabled:text-slate-500";
export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={cx(fieldCls, className)} />;
}
export function Select({ className, children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...p} className={cx(fieldCls, "pr-8", className)}>{children}</select>;
}
export function Textarea({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...p} className={cx(fieldCls, "min-h-20 py-2", className)} />;
}
export function Field({ label, hint, children, error }: { label: string; hint?: ReactNode; children: ReactNode; error?: string }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-[13px] font-medium text-slate-700">{label}</span>
      {children}
      {hint && !error && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}
      {error && <span role="alert" className="mt-1 block text-xs text-red-700">{error}</span>}
    </label>
  );
}

export function SearchInput({ value, onChange, placeholder = "Search…", label }: { value: string; onChange: (v: string) => void; placeholder?: string; label?: string }) {
  return (
    <div className="relative min-w-0 flex-1 md:max-w-sm">
      <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
      <Input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className="pl-9" aria-label={label ?? placeholder} />
    </div>
  );
}

export function Toggle({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex min-h-10 items-center justify-between gap-4 py-1">
      <div className="min-w-0">
        <div id={id} className="text-[13px] font-medium text-slate-800">{label}</div>
        {hint && <div className="text-xs text-slate-500">{hint}</div>}
      </div>
      <button type="button" role="switch" aria-checked={checked} aria-labelledby={id} disabled={disabled} onClick={() => onChange(!checked)}
        className={cx("relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50", FOCUS, checked ? "bg-blue-600" : "bg-slate-300")}>
        <span className={cx("absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-all", checked ? "left-[22px]" : "left-0.5")} />
      </button>
    </div>
  );
}

export function Segmented<T extends string>({ options, value, onChange, label }: { options: { value: T; label: ReactNode }[]; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-md bg-slate-100 p-0.5">
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}
          className={cx("min-h-8 whitespace-nowrap rounded px-3 text-[13px] font-medium", FOCUS, value === o.value ? "bg-white text-slate-900 shadow-sm" : "text-slate-600 hover:text-slate-900")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: { value: T; label: ReactNode; badge?: number }[]; value: T; onChange: (v: T) => void; label: string }) {
  const onKey = (e: React.KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.value === value);
    const n = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (n === null) return;
    e.preventDefault();
    const t = tabs[(n + tabs.length) % tabs.length];
    onChange(t.value);
    requestAnimationFrame(() => document.getElementById(`tab-${label}-${t.value}`)?.focus());
  };
  return (
    <div className="no-scrollbar -mx-4 mb-4 overflow-x-auto px-4 md:mx-0 md:px-0">
      <div role="tablist" aria-label={label} onKeyDown={onKey} className="flex min-w-max gap-1 border-b border-slate-200">
        {tabs.map((t) => (
          <button key={t.value} id={`tab-${label}-${t.value}`} type="button" role="tab" aria-selected={value === t.value} tabIndex={value === t.value ? 0 : -1} onClick={() => onChange(t.value)}
            className={cx("-mb-px flex min-h-10 items-center gap-2 whitespace-nowrap border-b-2 px-3 text-[13px] font-medium", FOCUS, value === t.value ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500 hover:text-slate-800")}>
            {t.label}
            {!!t.badge && <span className="rounded bg-red-100 px-1.5 text-[11px] font-semibold leading-5 text-red-800">{t.badge}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ───────── dialog + drawer (focus trapped, Esc, focus restored) ───────── */
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Open dialogs, outermost first; only the topmost one reacts to Escape/Tab (a confirm dialog opens over a drawer). */
const dialogStack: object[] = [];

function useDialogBehaviour(open: boolean, onClose: () => void, panel: React.RefObject<HTMLDivElement | null>) {
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });
  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    const token = {};
    dialogStack.push(token);
    document.body.style.overflow = "hidden";
    const el = panel.current;
    const items = () => (el ? Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null) : []);
    // Focus the first body control if there is one, otherwise the panel itself.
    const first = items().find((n) => n.getAttribute("data-dialog-close") === null) ?? items()[0];
    (first ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (dialogStack[dialogStack.length - 1] !== token) return;
      if (e.key === "Escape") { e.stopPropagation(); onCloseRef.current(); return; }
      if (e.key !== "Tab") return;
      const f = items();
      if (!f.length) { e.preventDefault(); return; }
      const a = f[0], z = f[f.length - 1];
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const i = dialogStack.indexOf(token);
      if (i >= 0) dialogStack.splice(i, 1);
      document.body.style.overflow = prevOverflow;
      prevFocus?.focus?.();
    };
  }, [open, panel]);
}

export function Modal({ open, onClose, title, children, footer, size = "md" }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; size?: "sm" | "md" | "lg" }) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogBehaviour(open, onClose, panel);
  if (!open) return null;
  const w = { sm: "sm:max-w-md", md: "sm:max-w-lg", lg: "sm:max-w-2xl" }[size];
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} aria-hidden />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={cx("relative flex max-h-[92dvh] w-full flex-col rounded-t-xl bg-white shadow-xl outline-none sm:rounded-xl", w)}>
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <h2 id={titleId} className="min-w-0 truncate text-sm font-semibold text-slate-900">{title}</h2>
          <button type="button" data-dialog-close aria-label="Close" onClick={onClose} className={cx("grid h-8 w-8 place-items-center rounded-md text-slate-500 hover:bg-slate-100", FOCUS)}><Icon name="x" className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
        {footer && <footer className="flex flex-col-reverse gap-2 border-t border-slate-200 px-4 py-3 sm:flex-row sm:justify-end">{footer}</footer>}
      </div>
    </div>
  );
}

export function Drawer({ open, onClose, title, subtitle, children }: { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogBehaviour(open, onClose, panel);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-slate-900/30" onClick={onClose} aria-hidden />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="relative flex h-full w-full max-w-2xl flex-col bg-white shadow-xl outline-none">
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-sm font-semibold text-slate-900">{title}</h2>
            {subtitle && <div className="mt-1">{subtitle}</div>}
          </div>
          <button type="button" data-dialog-close aria-label="Close panel" onClick={onClose} className={cx("grid h-8 w-8 shrink-0 place-items-center rounded-md text-slate-500 hover:bg-slate-100", FOCUS)}><Icon name="x" className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
      </div>
    </div>
  );
}

/* ───────── toast + confirm ───────── */
type ToastItem = { id: number; tone: "success" | "error" | "info"; text: string };
export type ConfirmOpts = { title: string; message?: ReactNode; confirmLabel?: string; tone?: "danger" | "primary"; requireText?: string };
const UiCtx = createContext<{ toast: (tone: ToastItem["tone"], text: string) => void; confirm: (o: ConfirmOpts) => Promise<boolean> } | null>(null);

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [dlg, setDlg] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const [typed, setTyped] = useState("");
  const idRef = useRef(0);
  const toast = useCallback((tone: ToastItem["tone"], text: string) => {
    const id = ++idRef.current;
    setToasts((t) => [...t.slice(-3), { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 8000 : 5000);
  }, []);
  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => { setTyped(""); setDlg({ ...o, resolve }); }), []);
  const close = (v: boolean) => { dlg?.resolve(v); setDlg(null); };
  const blocked = !!dlg?.requireText && typed.trim().toLowerCase() !== dlg.requireText.toLowerCase();
  return (
    <UiCtx.Provider value={{ toast, confirm }}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-[60] flex flex-col items-center gap-2 p-3" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx("pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-md border px-3 py-2.5 text-[13px] shadow-md", t.tone === "success" ? "border-emerald-200 bg-white text-slate-900" : t.tone === "error" ? "border-red-300 bg-white text-slate-900" : "border-slate-200 bg-white text-slate-900")}>
            <Icon name={t.tone === "success" ? "checkCircle" : t.tone === "error" ? "alert" : "info"} className={cx("mt-0.5 h-4 w-4", t.tone === "success" ? "text-emerald-600" : t.tone === "error" ? "text-red-600" : "text-slate-500")} />
            <span className="min-w-0 flex-1 leading-snug">{t.text}</span>
            <button type="button" onClick={() => setToasts((x) => x.filter((i) => i.id !== t.id))} aria-label="Dismiss notification" className={cx("-m-1 rounded p-1 text-slate-400 hover:text-slate-700", FOCUS)}><Icon name="x" className="h-4 w-4" /></button>
          </div>
        ))}
      </div>
      <Modal open={!!dlg} onClose={() => close(false)} title={dlg?.title ?? ""} size="sm"
        footer={<>
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant={dlg?.tone === "danger" ? "danger" : "primary"} disabled={blocked} onClick={() => close(true)}>{dlg?.confirmLabel ?? "Confirm"}</Button>
        </>}>
        <div className="space-y-3 text-[13px] text-slate-600">
          {dlg?.message}
          {dlg?.requireText && <Field label={`Type "${dlg.requireText}" to confirm`}><Input value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="off" autoComplete="off" /></Field>}
        </div>
      </Modal>
    </UiCtx.Provider>
  );
}
export const useUi = () => {
  const c = useContext(UiCtx);
  if (!c) throw new Error("UiProvider missing");
  return c;
};

/* ───────── data table (cards below md) ───────── */
export type Col<T> = {
  key: string;
  header: string;
  render: (r: T) => ReactNode;
  sort?: string;
  align?: "right";
  primary?: boolean;
  secondary?: boolean;
  hideBelow?: "lg" | "xl";
  hideOnCard?: boolean;
};
export type SortState = { key: string; dir: "asc" | "desc" };

export function DataTable<T>({ rows, cols, rowKey, onRowClick, rowLabel, sort, onSort, loading, empty, error, retry, caption }: {
  rows: T[] | undefined; cols: Col<T>[]; rowKey: (r: T) => string | number; onRowClick?: (r: T) => void; rowLabel?: (r: T) => string;
  sort?: SortState; onSort?: (s: SortState) => void; loading?: boolean; empty?: ReactNode; error?: ApiErr | null; retry?: () => void; caption: string;
}) {
  if (error && !rows) return <ErrorState error={error} retry={retry} />;
  if (loading && !rows) return <div className="space-y-2 p-4" aria-busy="true">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}</div>;
  if (!rows?.length) return <>{empty ?? <EmptyState title="Nothing to show" hint="Try adjusting your filters." />}</>;
  const primary = cols.filter((c) => c.primary);
  const secondary = cols.filter((c) => c.secondary);
  const rest = cols.filter((c) => !c.primary && !c.secondary && !c.hideOnCard);
  const activate = (e: React.KeyboardEvent, r: T) => { if (onRowClick && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onRowClick(r); } };
  return (
    <>
      <ul className="divide-y divide-slate-100 md:hidden" aria-label={caption}>
        {rows.map((r) => (
          <li key={rowKey(r)}>
            <div role={onRowClick ? "button" : undefined} tabIndex={onRowClick ? 0 : undefined} aria-label={onRowClick ? rowLabel?.(r) : undefined}
              onClick={() => onRowClick?.(r)} onKeyDown={(e) => activate(e, r)} className={cx("p-3.5", onRowClick && cx("cursor-pointer active:bg-slate-50", FOCUS))}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">{primary.map((c) => <div key={c.key}>{c.render(r)}</div>)}</div>
                <div className="shrink-0 text-right">{secondary.map((c) => <div key={c.key}>{c.render(r)}</div>)}</div>
              </div>
              {rest.length > 0 && (
                <dl className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-2">
                  {rest.map((c) => (
                    <div key={c.key} className="min-w-0"><dt className="text-[11px] text-slate-400">{c.header}</dt><dd className="mt-0.5 text-[13px] text-slate-800">{c.render(r)}</dd></div>
                  ))}
                </dl>
              )}
            </div>
          </li>
        ))}
      </ul>
      <div className="scroll-thin hidden overflow-x-auto md:block">
        <table className="w-full min-w-[720px] text-left text-[13px]">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
              {cols.map((c) => {
                const active = !!c.sort && sort?.key === c.sort;
                return (
                  <th key={c.key} scope="col" aria-sort={active ? (sort?.dir === "asc" ? "ascending" : "descending") : undefined}
                    className={cx("whitespace-nowrap px-3 py-2 font-medium", c.align === "right" && "text-right", c.hideBelow === "lg" && "hidden lg:table-cell", c.hideBelow === "xl" && "hidden xl:table-cell")}>
                    {c.sort && onSort ? (
                      <button type="button" className={cx("inline-flex items-center gap-1 rounded hover:text-slate-900", FOCUS, active && "text-slate-900")} onClick={() => onSort({ key: c.sort!, dir: active && sort?.dir === "desc" ? "asc" : "desc" })}>
                        {c.header}<Icon name={active ? (sort?.dir === "asc" ? "chevronUp" : "chevronDown") : "sort"} className="h-3 w-3" />
                      </button>
                    ) : c.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={rowKey(r)} tabIndex={onRowClick ? 0 : undefined} aria-label={onRowClick ? rowLabel?.(r) : undefined} onClick={() => onRowClick?.(r)} onKeyDown={(e) => activate(e, r)}
                className={cx(onRowClick && cx("cursor-pointer hover:bg-slate-50", FOCUS))}>
                {cols.map((c) => (
                  <td key={c.key} className={cx("px-3 py-2.5 align-middle", c.align === "right" && "text-right tabular", c.hideBelow === "lg" && "hidden lg:table-cell", c.hideBelow === "xl" && "hidden xl:table-cell")}>{c.render(r)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function Pagination({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  const from = total ? (page - 1) * size + 1 : 0;
  return (
    <nav aria-label="Pagination" className="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-2">
      <p className="text-xs text-slate-500 tabular" aria-live="polite">{total ? `${from}–${Math.min(total, page * size)} of ${total}` : "0 results"}</p>
      {pages > 1 && (
        <div className="flex items-center gap-1">
          <IconButton icon="chevronLeft" label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)} />
          <span className="min-w-16 text-center text-xs text-slate-600 tabular">Page {page} of {pages}</span>
          <IconButton icon="chevronRight" label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)} />
        </div>
      )}
    </nav>
  );
}

export function RangePicker({ value, onChange, presets = ["today", "7d", "30d"] }: { value: Range; onChange: (r: Range) => void; presets?: Range["preset"][] }) {
  const labels = { today: "Today", "7d": "7 days", "30d": "30 days", custom: "Custom" };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Segmented label="Period" value={value.preset} onChange={(p) => onChange(p === "custom" ? { ...value, preset: "custom" } : presetRange(p))} options={[...presets, "custom" as const].map((p) => ({ value: p, label: labels[p] }))} />
      {value.preset === "custom" && (
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" aria-label="From date" value={value.from} max={value.to} onChange={(e) => e.target.value && onChange({ ...value, from: e.target.value })} className="w-auto min-w-0 flex-1 sm:flex-none" />
          <span className="text-slate-400" aria-hidden>to</span>
          <Input type="date" aria-label="To date" value={value.to} min={value.from} onChange={(e) => e.target.value && onChange({ ...value, to: e.target.value })} className="w-auto min-w-0 flex-1 sm:flex-none" />
        </div>
      )}
    </div>
  );
}

/** Horizontal level bar with an accessible meter role. */
export function LevelBar({ label, pct, tone }: { label: string; pct: number | null; tone: Tone }) {
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-slate-100" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-valuetext={pct === null ? "unavailable" : `${pct}%`}>
      <div className={cx("h-full rounded-full", TONE[tone].dot)} style={{ width: `${pct ?? 0}%` }} />
    </div>
  );
}
