"use client";

/**
 * Admin design system: the same look as the public website (paper background, white cards, ink text, orange signal, pill buttons,
 * serif italic accent in headings). Written for owners who are not technical: 15px body text, large tap targets, plain words.
 * Status is an icon plus a word in the matching colour, never a coloured pill and never colour alone.
 */
import Link from "next/link";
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
  home: ["M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"],
  wallet: ["M4 6h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11", "M16 13h.01"],
  sheets: ["M8 3h8l4 4v10a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M16 3v4h4", "M4 7v13a1 1 0 0 0 1 1h11"],
  sliders: ["M4 7h10", "M18 7h2", "M4 17h2", "M10 17h10", "M16 5v4", "M8 15v4"],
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

const TONE: Record<Tone, { fill: string; panel: string; text: string; icon: string | null }> = {
  neutral: { fill: "bg-ink/40", panel: "bg-paper-2/70", text: "text-ink/70", icon: null },
  info: { fill: "bg-ink", panel: "bg-paper-2/70", text: "text-ink/80", icon: "clock" },
  good: { fill: "bg-ok", panel: "bg-ok-soft", text: "text-ok", icon: "checkCircle" },
  warn: { fill: "bg-warn", panel: "bg-warn-soft", text: "text-warn-strong", icon: "clock" },
  bad: { fill: "bg-bad", panel: "bg-bad-soft", text: "text-bad", icon: "alert" },
  accent: { fill: "bg-signal", panel: "bg-signal-soft", text: "text-signal-strong", icon: null },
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

export const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink";

/* ───────── buttons ───────── */
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "md" | "sm";
  loading?: boolean;
  icon?: string;
};
const VARIANT = {
  primary: "bg-ink text-paper hover:bg-ink-2",
  secondary: "border border-ink/15 bg-white text-ink hover:border-ink/35",
  danger: "bg-bad text-white hover:bg-bad/90",
  ghost: "text-ink/75 hover:bg-paper-2 hover:text-ink",
};
export function Button({ variant = "secondary", size = "md", loading, icon, className, children, disabled, type = "button", ...rest }: BtnProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "inline-flex select-none items-center justify-center gap-2 rounded-full text-center font-semibold leading-tight transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50",
        FOCUS,
        size === "md" ? "min-h-12 px-5 py-2 text-[15px]" : "min-h-11 px-4 py-1.5 text-[14.5px]",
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
    <button type="button" {...rest} aria-label={label} title={label} className={cx("inline-flex h-11 w-11 items-center justify-center rounded-full text-ink/75 transition-colors hover:bg-paper-2 disabled:opacity-40", FOCUS, className)}>
      <Icon name={icon} className="h-[18px] w-[18px]" />
    </button>
  );
}

/* ───────── surfaces ───────── */
/** A word in its status colour. `status` adds the matching icon; use it for the state of a thing (an order, a printer). */
export function Badge({ tone = "neutral", children, status, className, title }: { tone?: Tone; children: ReactNode; status?: boolean; className?: string; title?: string }) {
  const icon = status ? TONE[tone].icon : null;
  return (
    <span title={title} className={cx("inline-flex items-center gap-1.5 whitespace-nowrap text-[14.5px] font-semibold", TONE[tone].text, className)}>
      {icon && <Icon name={icon} className="h-[17px] w-[17px]" strokeWidth={2.1} />}
      {children}
    </span>
  );
}

export function Card({ title, subtitle, action, children, className, padded = true, id }: { title?: ReactNode; subtitle?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; padded?: boolean; id?: string }) {
  return (
    <section id={id} className={cx("min-w-0 overflow-hidden rounded-[24px] border border-line bg-white", className)}>
      {(title || action) && (
        <header className={cx("flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 pt-5 md:px-6 md:pt-6", !padded && "pb-4")}>
          <div className="min-w-0">
            {title && <h2 className="text-[19px] font-semibold tracking-tight text-ink">{title}</h2>}
            {subtitle && <p className="mt-1 text-[14.5px] leading-snug text-mute">{subtitle}</p>}
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </header>
      )}
      <div className={cx(padded && (title || action ? "px-5 pb-5 pt-4 md:px-6 md:pb-6" : "p-5 md:p-6"))}>{children}</div>
    </section>
  );
}

/** Page title in the website's style: a bold heading, with an optional serif italic ending in orange. */
export function PageHeader({ title, accent, subtitle, actions }: { title: string; accent?: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-col gap-4 pb-2 md:flex-row md:items-end md:justify-between">
      <div className="min-w-0">
        <h1 className="text-[32px] font-semibold leading-[1.08] tracking-tight text-ink md:text-[42px]">
          {title}{accent && <> <span className="font-display text-[1.08em] font-normal italic text-signal">{accent}</span></>}
        </h1>
        {subtitle && <p className="mt-2 max-w-2xl text-[16px] leading-relaxed text-ink/70">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function KV({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[14px] text-mute">{label}</dt>
      <dd className={cx("mt-0.5 break-words font-medium text-ink", mono ? "font-mono text-[14px]" : "text-[15.5px]")}>{children}</dd>
    </div>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: Tone; title?: string; children?: ReactNode }) {
  return (
    <div role={tone === "bad" ? "alert" : "status"} className={cx("flex gap-3 rounded-2xl p-4 text-[15px]", TONE[tone].panel)}>
      <Icon name={tone === "bad" || tone === "warn" ? "alert" : tone === "good" ? "checkCircle" : "info"} className={cx("mt-0.5 h-5 w-5", TONE[tone].text)} />
      <div className="min-w-0 text-ink/75">
        {title && <p className="font-semibold text-ink">{title}</p>}
        {children && <div className={cx(title && "mt-0.5", "leading-relaxed")}>{children}</div>}
      </div>
    </div>
  );
}

/** Folded-away block for figures only a technician needs. */
export function MoreDetails({ label = "Technical details", children, className }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <details className={cx("group rounded-2xl border border-line bg-white", className)}>
      <summary className={cx("flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 rounded-2xl px-4 text-[15px] font-semibold text-ink [&::-webkit-details-marker]:hidden", FOCUS)}>
        {label}<Icon name="chevronDown" className="h-4 w-4 text-mute transition-transform group-open:rotate-180" />
      </summary>
      <div className="border-t border-line/70 p-4">{children}</div>
    </details>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx("animate-pulse rounded bg-paper-2", className)} />;
}

export function EmptyState({ icon = "search", title, hint, action }: { icon?: string; title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <div className="mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-paper-2 text-ink/70"><Icon name={icon} className="h-[22px] w-[22px]" /></div>
      <p className="text-[17px] font-semibold text-ink">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-[15px] text-mute">{hint}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: ApiErr | Error | null; retry?: () => void }) {
  const status = (error as ApiErr | null)?.status;
  const offline = status === 0;
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-10 text-center">
      <div className="mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-bad-soft text-bad"><Icon name={offline ? "wifiOff" : "alert"} className="h-5 w-5" /></div>
      <p className="text-[17px] font-semibold text-ink">{status === 403 ? "You do not have access to this" : offline ? "No internet connection" : "This could not be loaded"}</p>
      <p className="mt-1 max-w-sm text-[15px] text-mute">{error?.message}</p>
      {retry && status !== 403 && <Button className="mt-4" size="sm" icon="refresh" onClick={retry}>Try again</Button>}
    </div>
  );
}

/** Shown above content that is still displayed from an earlier successful load while the latest refresh failed. */
export function StaleBanner({ error, updatedAt, retry }: { error: Error | null; updatedAt: number | null; retry: () => void }) {
  const now = useNow();
  if (!error || !updatedAt) return null;
  return (
    <Notice tone="warn" title="These numbers may be old">
      The latest update did not load ({error.message}). You are seeing the figures from {formatAge(now - updatedAt)}.{" "}
      <button type="button" onClick={retry} className={cx("font-semibold text-ink underline underline-offset-2", FOCUS)}>Try again</button>
    </Notice>
  );
}

/** When a machine last reported, red once that is too long ago: compares the timestamp with the reference clock (server time when available). */
export function Freshness({ at, nowMs, staleMs, serverOnline }: { at: string | null | undefined; nowMs: number; staleMs?: number; serverOnline?: boolean }) {
  const f = classifyFreshness(at, nowMs, staleMs);
  const state: FreshnessState = serverOnline === false && f.state === "current" ? "stale" : f.state;
  if (state === "unavailable") return <span className="text-[15px] text-mute">Never connected</span>;
  return <span className={cx("text-[15px] tabular", state === "stale" ? "text-bad" : "text-ink/80")} title={at ?? undefined}>{formatAge(f.ageMs)}</span>;
}

/** Neutral data-age indicator (no fake "live" pulse). Shows refresh failures explicitly. */
export function UpdatedAt({ updatedAt, refreshing, onRefresh, failed }: { updatedAt: number | null; refreshing: boolean; onRefresh: () => void; failed?: boolean }) {
  const now = useNow();
  return (
    <button type="button" onClick={onRefresh} aria-label="Refresh data" className={cx("-ml-3 inline-flex min-h-11 items-center gap-2 rounded-full px-3 text-[14px] md:ml-0 hover:bg-paper-2", failed ? "text-bad" : "text-mute", FOCUS)}>
      <span className="tabular">{refreshing ? "Updating…" : failed ? "Update failed" : updatedAt ? `Updated ${formatAge(now - updatedAt)}` : "Loading…"}</span>
      <Icon name="refresh" className={cx("h-3.5 w-3.5", refreshing && "animate-spin")} />
    </button>
  );
}

export function Stat({ label, value, note, tone = "neutral", href, onClick }: { label: string; value: ReactNode; note?: ReactNode; tone?: Tone; href?: string; onClick?: () => void }) {
  const link = !!(href || onClick);
  const body = (
    <>
      <span className="flex items-start justify-between gap-2 text-[15px] font-medium text-ink/75">{label}{link && <Icon name="chevronRight" className="mt-0.5 h-4 w-4 text-mute" />}</span>
      <span className={cx("mt-2 block break-words text-[26px] font-semibold leading-none tracking-tight tabular md:text-[32px]", tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn-strong" : "text-ink")}>{value}</span>
      {note && <span className="mt-2 block text-[14px] leading-snug text-mute">{note}</span>}
    </>
  );
  const cls = cx("flex min-w-0 flex-col rounded-[22px] border border-line bg-white p-4 text-left md:p-5", link && cx("transition-colors hover:border-ink/35", FOCUS));
  if (href) return <Link href={href} className={cls}>{body}</Link>;
  if (onClick) return <button type="button" onClick={onClick} className={cx(cls, "w-full")}>{body}</button>;
  return <div className={cls}>{body}</div>;
}

/* ───────── form controls ───────── */
const fieldCls = "block w-full min-h-12 rounded-2xl border border-ink/15 bg-white px-4 text-[16px] text-ink placeholder:text-mute focus:border-ink focus:outline-none focus:ring-2 focus:ring-ink/15 disabled:bg-paper disabled:text-mute";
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
      <span className="mb-1.5 block text-[15px] font-medium text-ink">{label}</span>
      {children}
      {hint && !error && <span className="mt-1.5 block text-[14px] text-mute">{hint}</span>}
      {error && <span role="alert" className="mt-1.5 block text-[14px] text-bad">{error}</span>}
    </label>
  );
}

export function SearchInput({ value, onChange, placeholder = "Search…", label }: { value: string; onChange: (v: string) => void; placeholder?: string; label?: string }) {
  return (
    <div className="relative min-w-0 flex-1 md:max-w-sm">
      <Icon name="search" className="pointer-events-none absolute left-4 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-mute" />
      <Input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className="pl-11" aria-label={label ?? placeholder} />
    </div>
  );
}

export function Toggle({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex min-h-14 items-center justify-between gap-4 py-2">
      <div className="min-w-0">
        <div id={id} className="text-[15.5px] font-medium text-ink">{label}</div>
        {hint && <div className="text-[14px] leading-snug text-mute">{hint}</div>}
      </div>
      <button type="button" role="switch" aria-checked={checked} aria-labelledby={id} disabled={disabled} onClick={() => onChange(!checked)}
        className={cx("relative h-8 w-14 shrink-0 rounded-full transition-colors disabled:opacity-50", FOCUS, checked ? "bg-ok" : "bg-ink/20")}>
        <span className={cx("absolute top-1 h-6 w-6 rounded-full bg-white shadow-sm transition-all", checked ? "left-7" : "left-1")} />
      </button>
    </div>
  );
}

export function Segmented<T extends string>({ options, value, onChange, label }: { options: { value: T; label: ReactNode }[]; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="no-scrollbar inline-flex max-w-full overflow-x-auto rounded-full border border-line bg-white p-1">
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}
          className={cx("min-h-10 whitespace-nowrap rounded-full px-4 text-[14.5px] font-semibold transition-colors", FOCUS, value === o.value ? "bg-ink text-paper" : "text-ink/70 hover:text-ink")}>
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
    <div className="no-scrollbar -mx-5 mb-5 overflow-x-auto px-5 md:mx-0 md:px-0">
      <div role="tablist" aria-label={label} onKeyDown={onKey} className="flex min-w-max gap-5 border-b border-line">
        {tabs.map((t) => (
          <button key={t.value} id={`tab-${label}-${t.value}`} type="button" role="tab" aria-selected={value === t.value} tabIndex={value === t.value ? 0 : -1} onClick={() => onChange(t.value)}
            className={cx("-mb-px flex min-h-12 items-center gap-2 whitespace-nowrap border-b-[3px] text-[15.5px] font-semibold", FOCUS, value === t.value ? "border-signal text-ink" : "border-transparent text-mute hover:text-ink")}>
            {t.label}
            {!!t.badge && <span className="grid h-6 min-w-6 place-items-center rounded-full bg-signal-strong px-1.5 text-[13px] font-semibold text-white">{t.badge}</span>}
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

export function useDialogBehaviour(open: boolean, onClose: () => void, panel: React.RefObject<HTMLDivElement | null>) {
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
      <div className="absolute inset-0 bg-ink/45" onClick={onClose} aria-hidden />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={cx("relative flex max-h-[92dvh] w-full flex-col animate-sheet-up rounded-t-[28px] bg-white shadow-xl outline-none sm:rounded-[28px]", w)}>
        <header className="flex items-center justify-between gap-3 px-5 pb-2 pt-5 sm:px-6">
          <h2 id={titleId} className="min-w-0 text-[21px] font-semibold leading-tight tracking-tight text-ink">{title}</h2>
          <button type="button" data-dialog-close aria-label="Close" onClick={onClose} className={cx("grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line text-ink/75 hover:bg-paper-2", FOCUS)}><Icon name="x" className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">{children}</div>
        {footer && <footer className="flex flex-col-reverse gap-2 border-t border-line/70 px-5 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-4 sm:flex-row sm:justify-end sm:px-6 sm:pb-4">{footer}</footer>}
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
      <div className="absolute inset-0 bg-ink/45" onClick={onClose} aria-hidden />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="relative flex h-full w-full max-w-2xl flex-col bg-white shadow-xl outline-none">
        <header className="flex items-start justify-between gap-3 px-5 pb-3 pt-5 sm:px-6">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[21px] font-semibold leading-tight tracking-tight text-ink">{title}</h2>
            {subtitle && <div className="mt-1">{subtitle}</div>}
          </div>
          <button type="button" data-dialog-close aria-label="Close panel" onClick={onClose} className={cx("grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line text-ink/75 hover:bg-paper-2", FOCUS)}><Icon name="x" className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">{children}</div>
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
          <div key={t.id} className={cx("pointer-events-auto flex w-full max-w-md animate-toast items-start gap-3 rounded-2xl border px-4 py-3.5 text-[15px] shadow-[0_12px_30px_-12px_rgba(16,18,22,0.35)]", t.tone === "success" ? "border-ok/25 bg-white text-ink" : t.tone === "error" ? "border-bad/40 bg-white text-ink" : "border-line bg-white text-ink")}>
            <Icon name={t.tone === "success" ? "checkCircle" : t.tone === "error" ? "alert" : "info"} className={cx("mt-0.5 h-4 w-4", t.tone === "success" ? "text-ok" : t.tone === "error" ? "text-bad" : "text-mute")} />
            <span className="min-w-0 flex-1 leading-snug">{t.text}</span>
            <button type="button" onClick={() => setToasts((x) => x.filter((i) => i.id !== t.id))} aria-label="Dismiss notification" className={cx("-m-1 rounded p-1 text-mute hover:text-ink", FOCUS)}><Icon name="x" className="h-4 w-4" /></button>
          </div>
        ))}
      </div>
      <Modal open={!!dlg} onClose={() => close(false)} title={dlg?.title ?? ""} size="sm"
        footer={<>
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant={dlg?.tone === "danger" ? "danger" : "primary"} disabled={blocked} onClick={() => close(true)}>{dlg?.confirmLabel ?? "Yes, go ahead"}</Button>
        </>}>
        <div className="space-y-3 text-[16px] leading-relaxed text-ink/75">
          {dlg?.message}
          {dlg?.requireText && <Field label={`Type "${dlg.requireText}" to go ahead`}><Input value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="off" autoComplete="off" /></Field>}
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
  if (!rows?.length) return <>{empty ?? <EmptyState title="Nothing here" hint="Try another search or filter." />}</>;
  const primary = cols.filter((c) => c.primary);
  const secondary = cols.filter((c) => c.secondary);
  const rest = cols.filter((c) => !c.primary && !c.secondary && !c.hideOnCard);
  const activate = (e: React.KeyboardEvent, r: T) => { if (onRowClick && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onRowClick(r); } };
  return (
    <>
      <ul className="divide-y divide-line/70 md:hidden" aria-label={caption}>
        {rows.map((r) => (
          <li key={rowKey(r)}>
            <div role={onRowClick ? "button" : undefined} tabIndex={onRowClick ? 0 : undefined} aria-label={onRowClick ? rowLabel?.(r) : undefined}
              onClick={() => onRowClick?.(r)} onKeyDown={(e) => activate(e, r)} className={cx("px-5 py-4", onRowClick && cx("cursor-pointer active:bg-paper", FOCUS))}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">{primary.map((c) => <div key={c.key}>{c.render(r)}</div>)}</div>
                <div className="shrink-0 text-right">{secondary.map((c) => <div key={c.key}>{c.render(r)}</div>)}</div>
              </div>
              {rest.length > 0 && (
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5">
                  {rest.map((c) => (
                    <div key={c.key} className="min-w-0"><dt className="text-[13.5px] text-mute">{c.header}</dt><dd className="text-[15px] text-ink">{c.render(r)}</dd></div>
                  ))}
                </dl>
              )}
            </div>
          </li>
        ))}
      </ul>
      <div className="scroll-thin hidden overflow-x-auto md:block">
        <table className="w-full min-w-[720px] text-left text-[15px]">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr className="border-y border-line/70 bg-paper/70 text-[14px] text-mute">
              {cols.map((c) => {
                const active = !!c.sort && sort?.key === c.sort;
                return (
                  <th key={c.key} scope="col" aria-sort={active ? (sort?.dir === "asc" ? "ascending" : "descending") : undefined}
                    className={cx("whitespace-nowrap px-3 py-3 font-medium first:pl-6 last:pr-6", c.align === "right" && "text-right", c.hideBelow === "lg" && "hidden lg:table-cell", c.hideBelow === "xl" && "hidden xl:table-cell")}>
                    {c.sort && onSort ? (
                      <button type="button" className={cx("inline-flex items-center gap-1 rounded hover:text-ink", FOCUS, active && "text-ink")} onClick={() => onSort({ key: c.sort!, dir: active && sort?.dir === "desc" ? "asc" : "desc" })}>
                        {c.header}<Icon name={active ? (sort?.dir === "asc" ? "chevronUp" : "chevronDown") : "sort"} className="h-3 w-3" />
                      </button>
                    ) : c.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-line/70">
            {rows.map((r) => (
              <tr key={rowKey(r)} tabIndex={onRowClick ? 0 : undefined} aria-label={onRowClick ? rowLabel?.(r) : undefined} onClick={() => onRowClick?.(r)} onKeyDown={(e) => activate(e, r)}
                className={cx(onRowClick && cx("cursor-pointer hover:bg-paper", FOCUS))}>
                {cols.map((c) => (
                  <td key={c.key} className={cx("px-3 py-4 align-middle first:pl-6 last:pr-6", c.align === "right" && "text-right tabular", c.hideBelow === "lg" && "hidden lg:table-cell", c.hideBelow === "xl" && "hidden xl:table-cell")}>{c.render(r)}</td>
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
    <nav aria-label="Pagination" className="flex items-center justify-between gap-3 border-t border-line/70 px-5 py-3">
      <p className="text-[14px] text-mute tabular" aria-live="polite">{total ? `${from}–${Math.min(total, page * size)} of ${total}` : "0 results"}</p>
      {pages > 1 && (
        <div className="flex items-center gap-1">
          <IconButton icon="chevronLeft" label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)} />
          <span className="min-w-16 text-center text-[14px] text-ink/70 tabular">Page {page} of {pages}</span>
          <IconButton icon="chevronRight" label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)} />
        </div>
      )}
    </nav>
  );
}

export function RangePicker({ value, onChange, presets = ["today", "7d", "30d"] }: { value: Range; onChange: (r: Range) => void; presets?: Range["preset"][] }) {
  const labels = { today: "Today", "7d": "7 days", "30d": "30 days", custom: "Dates" };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Segmented label="Period" value={value.preset} onChange={(p) => onChange(p === "custom" ? { ...value, preset: "custom" } : presetRange(p))} options={[...presets, "custom" as const].map((p) => ({ value: p, label: labels[p] }))} />
      {value.preset === "custom" && (
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" aria-label="From date" value={value.from} max={value.to} onChange={(e) => e.target.value && onChange({ ...value, from: e.target.value })} className="w-auto min-w-0 flex-1 sm:flex-none" />
          <span className="text-mute" aria-hidden>to</span>
          <Input type="date" aria-label="To date" value={value.to} min={value.from} onChange={(e) => e.target.value && onChange({ ...value, to: e.target.value })} className="w-auto min-w-0 flex-1 sm:flex-none" />
        </div>
      )}
    </div>
  );
}

/** Horizontal level bar with an accessible meter role. */
export function LevelBar({ label, pct, tone }: { label: string; pct: number | null; tone: Tone }) {
  return (
    <div className="h-2.5 overflow-hidden rounded-full bg-paper-2" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-valuetext={pct === null ? "unavailable" : `${pct}%`}>
      <div className={cx("h-full rounded-full", TONE[tone].fill)} style={{ width: `${pct ?? 0}%` }} />
    </div>
  );
}
