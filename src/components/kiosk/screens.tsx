"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Icon, type IconName } from "@/components/ui/Icon";
import { rupees } from "@/lib/config";
import { RATING_LABELS } from "@/lib/rating";
import { STAFF_CONTACT } from "@/lib/staff-contact";
import { formatPaise, type PriceCard } from "./api";
import { MachineSVG } from "./Machine";
import type { ActionId, ActionSpec } from "./state";
import type { ErrorKind, KOrder, PrinterState, Rating } from "./types";

/*
 * Kiosk screens: a 1280x800 landscape terminal, used by touch, mouse, keyboard or keypad.
 * Layout budget: header 96px + content 704px = 800px. There is no separate button strip: every
 * action from state.ts `actionsFor` is placed inside the layout of its own screen.
 * Smallest text is 22px; secondary text is #5b616b or darker.
 */

const INK = "#0f1217";
const MUTED = "#5b616b";
const CARD = "rounded-[36px] border border-[#e4e7eb] bg-white shadow-[0_20px_50px_-24px_rgba(15,18,23,0.22)]";

type Common = {
  printer?: PrinterState;
  online?: boolean;
  /** Buttons for the current state, from `actionsFor`. */
  actions?: ActionSpec[];
  onAction?: (a: ActionSpec) => void;
};

/* ---------- Shell ---------- */

/** Header status: plain text, coloured only when something needs attention. */
const PRINTER_STATUS: Record<PrinterState | "printing", { text: string; tone: string }> = {
  ready: { text: "Printer ready", tone: MUTED },
  printing: { text: "Printing", tone: INK },
  paper_out: { text: "Out of paper", tone: "#8a5300" },
  paper_jam: { text: "Paper jam", tone: "#c22d25" },
  offline: { text: "Printer offline", tone: "#c22d25" },
  error: { text: "Printer error", tone: "#c22d25" },
};

const STEPS = ["PIN", "Review", "Print", "Collect"];

/** Where the customer is in the four-step visit. */
function Stepper({ step }: { step: number }) {
  return (
    <ol className="absolute left-[46%] top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-3" aria-label="Progress">
      {STEPS.map((label, i) => {
        const done = i < step;
        const now = i === step;
        return (
          <li key={label} className="flex items-center gap-3" aria-current={now ? "step" : undefined}>
            {i > 0 && <span className={`h-[3px] w-6 rounded-full ${done || now ? "bg-[#0f1217]" : "bg-[#d4d7dc]"}`} />}
            <span
              className={`flex h-9 w-9 items-center justify-center rounded-full text-[22px] font-semibold tabular-nums ${now ? "bg-[#f2542d] text-white" : done ? "bg-[#0f1217] text-white" : "bg-[#e4e7eb] text-[#5b616b]"}`}
            >
              {done ? <Icon name="check" size={20} strokeWidth={3.2} /> : i + 1}
            </span>
            <span className={`text-[22px] ${now ? "font-semibold text-[#0f1217]" : "font-medium text-[#5b616b]"}`}>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

export function Shell({
  printer = "ready",
  printing,
  online = true,
  step,
  children,
}: {
  printer?: PrinterState;
  printing?: boolean;
  online?: boolean;
  step?: number;
  children: React.ReactNode;
}) {
  const [time, setTime] = useState("");
  useEffect(() => {
    const on = () => setTime(new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false }));
    on();
    const id = setInterval(on, 15000);
    return () => clearInterval(id);
  }, []);
  const status = online ? PRINTER_STATUS[printing && printer === "ready" ? "printing" : printer] : { text: "Reconnecting", tone: "#8a5300" };
  return (
    <div
      className="flex h-[800px] w-[1280px] flex-col overflow-hidden text-[#0f1217]"
      style={{ fontFamily: "var(--font-sans)", touchAction: "manipulation", background: "linear-gradient(180deg, #ffffff 0%, #f1f3f6 100%)" }}
    >
      <header className="relative flex h-[96px] shrink-0 items-center justify-between px-12">
        <div className="flex items-center gap-4">
          <svg width="44" height="44" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="9" fill="#101216" />
            <rect x="8" y="9" width="11" height="3" rx="1.5" fill="#fff" />
            <rect x="8" y="15" width="16" height="3" rx="1.5" fill="#fff" />
            <rect x="8" y="21" width="8" height="3" rx="1.5" fill="#fff" />
            <circle cx="24" cy="10.5" r="2.6" fill="#f2542d" />
          </svg>
          <span className="text-[30px] font-semibold tracking-tight">PrintBar</span>
        </div>
        {step != null && <Stepper step={step} />}
        <div className="flex items-center text-[22px] font-medium">
          <span className="flex items-center gap-2.5" style={{ color: status.tone }} role="status">
            <Icon name={online ? "printer" : "wifi"} size={26} strokeWidth={2} />
            {status.text}
          </span>
          <span className="mx-5 h-6 w-[2px] bg-[#d4d7dc]" aria-hidden="true" />
          <span className="font-semibold tabular-nums">{time}</span>
        </div>
      </header>
      <div data-kiosk-actions className="relative min-h-0 flex-1 overflow-hidden">
        {children}
      </div>
    </div>
  );
}

/* ---------- Actions ---------- */

/** Key name inside a button. kiosk.css hides it while the customer is using touch. */
function Keycap({ children }: { children: React.ReactNode }) {
  return <span className="kiosk-keycap inline-flex items-center rounded-lg border-2 border-current px-2.5 py-1 text-[22px] font-medium leading-none opacity-60">{children}</span>;
}

type Look = "accent" | "ink" | "ghost" | "light";
const LOOKS: Record<Look, string> = {
  accent: "bg-[#f2542d] text-white shadow-[0_18px_36px_-14px_rgba(242,84,45,0.65)] active:bg-[#d84420]",
  ink: "bg-[#0f1217] text-white shadow-[0_18px_36px_-16px_rgba(15,18,23,0.6)] active:bg-[#2a2e36]",
  ghost: "border-2 border-[#d4d7dc] bg-white text-[#0f1217] active:bg-[#f1f2f4]",
  light: "bg-white text-[#0f1217] active:bg-[#e4e7eb]",
};

/** One action from `actionsFor`, drawn where the screen's layout wants it. Renders nothing if the state has no such action. */
function Act({
  id,
  actions = [],
  onAction,
  look,
  icon,
  lead,
  className = "h-[104px] px-12 text-[34px]",
}: Pick<Common, "actions" | "onAction"> & { id: ActionId; look: Look; icon?: IconName; lead?: IconName; className?: string }) {
  const a = actions.find((x) => x.id === id);
  if (!a) return null;
  return (
    <button
      type="button"
      disabled={a.disabled}
      data-kiosk-action={a.id}
      data-kiosk-primary={a.variant === "primary" ? "true" : undefined}
      onClick={() => onAction?.(a)}
      className={`flex shrink-0 items-center justify-center gap-4 whitespace-nowrap rounded-[26px] font-semibold transition-transform active:scale-[0.98] disabled:opacity-35 disabled:shadow-none ${LOOKS[look]} ${className}`}
    >
      {lead && <Icon name={lead} size={28} strokeWidth={2.4} />}
      {a.label}
      {icon && <Icon name={icon} size={32} strokeWidth={2.4} />}
      {a.hint && !a.disabled && <Keycap>{a.hint}</Keycap>}
    </button>
  );
}

function BackPill(p: Pick<Common, "actions" | "onAction">) {
  return <Act {...p} id="back" look="ghost" lead="chevL" className="h-[68px] w-fit px-7 text-[26px]" />;
}

/** Every action of the state, centred under a message. */
function ActionRow({ actions = [], onAction, className = "mt-10" }: Pick<Common, "actions" | "onAction"> & { className?: string }) {
  if (!actions.length) return null;
  const order = [...actions.filter((a) => a.variant !== "primary"), ...actions.filter((a) => a.variant === "primary")];
  return (
    <div className={`flex justify-center gap-5 ${className}`}>
      {order.map((a) => (
        <Act key={a.id} id={a.id} actions={actions} onAction={onAction} look={a.variant === "primary" ? "ink" : "ghost"} icon={a.id === "retry" ? "refresh" : undefined} className="h-[100px] min-w-[280px] px-10 text-[32px]" />
      ))}
    </div>
  );
}

/* ---------- 01 Welcome ---------- */

/** `prices` comes from /api/public/pricing; null/undefined (not loaded or fetch failed) shows no price at all. */
export function WelcomeScreen({ printer, online, url, prices, actions, onAction }: Common & { url: string; prices?: PriceCard | null }) {
  const svg = useQrSvg(url);
  return (
    <Shell printer={printer} online={online}>
      <div className="grid h-full grid-cols-[1fr_470px] gap-14 pb-10 pl-12 pr-10">
        <div className="flex flex-col justify-center">
          <p className="text-[24px] font-semibold uppercase tracking-[0.18em] text-[#d9441c]">Self-service printing</p>
          <h1 className="mt-5 text-[104px] font-semibold leading-[0.96] tracking-tight">Welcome to PrintBar</h1>
          <p className="mt-7 max-w-[600px] text-[32px] leading-snug" style={{ color: MUTED }}>
            Already paid online? Enter your collection PIN.
          </p>
          <Act id="continue" actions={actions} onAction={onAction} look="accent" icon="arrow" className="mt-10 h-[120px] w-fit min-w-[440px] px-12 text-[40px]" />
          {prices && (
            <div className="mt-10 flex items-center gap-8 text-[24px]" style={{ color: MUTED }}>
              <p>
                <span className="mr-2 text-[34px] font-semibold tabular-nums text-[#0f1217]">{formatPaise(prices.bwPaise)}</span> black &amp; white
              </p>
              <span className="h-9 w-[2px] bg-[#d4d7dc]" />
              <p>
                <span className="mr-2 text-[34px] font-semibold tabular-nums text-[#0f1217]">{formatPaise(prices.colorPaise)}</span> colour
              </p>
              <span>per page</span>
            </div>
          )}
        </div>
        <div className="flex flex-col items-center justify-center rounded-[40px] bg-[#0f1217] px-10 py-9 text-center text-white">
          <p className="text-[22px] font-semibold uppercase tracking-[0.16em] text-white/70">No file yet?</p>
          <p className="mt-3 text-[38px] font-semibold leading-tight tracking-tight">Scan to upload &amp; pay</p>
          <div className="mt-6 h-[284px] w-[284px] rounded-[30px] bg-white p-7">
            <div className="h-full w-full" dangerouslySetInnerHTML={{ __html: svg }} aria-label="QR code to the PrintBar website" role="img" />
          </div>
          <p className="mt-6 text-[22px] text-white/75">Then come back with your 4-digit PIN</p>
          <Act id="scan" actions={actions} onAction={onAction} look="light" className="mt-6 h-[84px] w-full px-6 text-[28px]" />
        </div>
      </div>
    </Shell>
  );
}

function useQrSvg(url: string): string {
  const [svg, setSvg] = useState("");
  useEffect(() => {
    let alive = true;
    QRCode.toString(url, { type: "svg", margin: 0, color: { dark: INK, light: "#0000" } })
      .then((v) => alive && setSvg(v))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [url]);
  return svg;
}

/* ---------- 02 Scan QR ---------- */

export function ScanScreen({ printer, online, url, actions, onAction }: Common & { url: string }) {
  const svg = useQrSvg(url);
  const steps = ["Scan the code with your phone", "Upload your file and pay online", "Come back here with your 4-digit PIN"];
  return (
    <Shell printer={printer} online={online}>
      <div className="grid h-full grid-cols-[1fr_500px] gap-14 pb-10 pl-12 pr-10">
        <div className="flex flex-col">
          <BackPill actions={actions} onAction={onAction} />
          <div className="flex flex-1 flex-col justify-center">
            <h1 className="text-[64px] font-semibold leading-[1.02] tracking-tight">Upload from your phone</h1>
            <ol className="mt-9 space-y-6">
              {steps.map((t, i) => (
                <li key={t} className="flex items-center gap-6 text-[30px] font-medium">
                  <span className="flex h-[60px] w-[60px] shrink-0 items-center justify-center rounded-full border-2 border-[#d4d7dc] bg-white text-[28px] font-semibold tabular-nums">{i + 1}</span>
                  {t}
                </li>
              ))}
            </ol>
            <Act id="continue" actions={actions} onAction={onAction} look="accent" icon="arrow" className="mt-11 h-[108px] w-fit min-w-[400px] px-12 text-[36px]" />
          </div>
        </div>
        <div className="flex flex-col items-center justify-center rounded-[40px] bg-[#0f1217] p-10 text-center text-white">
          <div className="h-[390px] w-[390px] rounded-[36px] bg-white p-9">
            <div className="h-full w-full" dangerouslySetInnerHTML={{ __html: svg }} aria-label="QR code to the PrintBar website" role="img" />
          </div>
          <p className="mt-8 text-[30px] font-semibold">Point your camera here</p>
          <p className="mt-2 text-[24px] text-white/75">No app needed</p>
        </div>
      </div>
    </Shell>
  );
}

/* ---------- 03 PIN entry and check ---------- */

export type PinUiNotice = null | "invalid" | "locked" | "unavailable";

/** Keeps focus where it is, so Enter on a physical keyboard never re-presses the last touched digit. */
const keepFocus = (e: React.MouseEvent) => e.preventDefault();

export function PinScreen({
  digits,
  notice = null,
  checking,
  attemptsLeft,
  printer,
  online,
  onKey,
  onBackspace,
  onClear,
  actions,
  onAction,
}: Common & {
  digits: string;
  notice?: PinUiNotice;
  /** The PIN was submitted and is being checked: the keypad is disabled. */
  checking?: boolean;
  attemptsLeft?: number;
  onKey?: (d: string) => void;
  onBackspace?: () => void;
  onClear?: () => void;
}) {
  const bad = notice === "invalid";
  const locked = checking || notice === "locked";
  const keyCls =
    "flex h-[108px] items-center justify-center rounded-[24px] bg-[#f1f3f6] font-semibold transition active:scale-[0.96] active:bg-[#dfe2e7] disabled:opacity-40";
  const digitKey = (d: string) => (
    <button key={d} type="button" tabIndex={-1} disabled={locked} onMouseDown={keepFocus} onClick={() => onKey?.(d)} className={`${keyCls} text-[48px] tabular-nums`}>
      {d}
    </button>
  );
  return (
    <Shell printer={printer} online={online} step={0}>
      <div className="grid h-full grid-cols-[1fr_560px] gap-14 pb-10 pl-12 pr-10">
        <div className="flex flex-col">
          <BackPill actions={actions} onAction={onAction} />
          <div className="flex flex-1 flex-col justify-center">
            <h1 className="text-[64px] font-semibold leading-[1.02] tracking-tight">Enter Your Collection PIN</h1>
            <p className="mt-4 text-[26px]" style={{ color: MUTED }}>
              Use the 4-digit PIN shown on your phone after payment.
            </p>
            <div className={`mt-10 flex gap-5 ${bad ? "animate-shake" : ""}`} key={bad ? "bad" : "ok"} role="group" aria-label="PIN, 4 digits">
              {[0, 1, 2, 3].map((i) => {
                const filled = i < digits.length;
                const current = i === digits.length && !locked;
                return (
                  <div
                    key={i}
                    className="relative flex h-[148px] w-[118px] items-center justify-center rounded-[26px] border-[3px] transition-colors"
                    style={{ borderColor: bad ? "#d6342c" : current ? "#f2542d" : filled ? INK : "#d4d7dc", background: bad ? "#fdf1f0" : "#ffffff" }}
                  >
                    {filled && <span className="animate-pop block h-[30px] w-[30px] rounded-full" style={{ background: INK }} />}
                    {current && <span className="absolute bottom-7 h-[4px] w-9 rounded bg-[#f2542d]" style={{ animation: "blink 1s infinite" }} />}
                  </div>
                );
              })}
            </div>
            <div className="mt-8 h-[84px] text-[28px] font-medium" role="status" aria-live="polite">
              {checking && (
                <p className="flex items-center gap-3" style={{ color: MUTED }}>
                  <span className="h-7 w-7 animate-spin-slow rounded-full border-[3px] border-[#d4d7dc] border-t-[#0f1217]" /> Checking your PIN...
                </p>
              )}
              {bad && (
                <p className="flex items-center gap-3 text-[#c22d25]">
                  <Icon name="alert" size={32} className="shrink-0" /> PIN not recognised.{attemptsLeft != null && attemptsLeft > 0 ? ` ${attemptsLeft} ${attemptsLeft === 1 ? "try" : "tries"} left.` : ""}
                </p>
              )}
              {notice === "locked" && (
                <p className="flex items-center gap-3 text-[#c22d25]">
                  <Icon name="lock" size={30} className="shrink-0" /> Too many attempts. Please wait a few minutes.
                </p>
              )}
              {notice === "unavailable" && (
                <p className="flex items-center gap-3 text-[#8a5300]">
                  <Icon name="alert" size={32} className="shrink-0" /> We could not check your PIN. Please try again.
                </p>
              )}
            </div>
          </div>
        </div>
        <div className={`flex flex-col justify-center self-center p-7 ${CARD}`}>
          <div className="grid grid-cols-3 gap-3.5" role="group" aria-label="Keypad">
            {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(digitKey)}
            <button type="button" tabIndex={-1} disabled={locked || !digits} onMouseDown={keepFocus} onClick={onClear} className={`${keyCls} text-[28px]`}>
              Clear
            </button>
            {digitKey("0")}
            <button type="button" tabIndex={-1} disabled={locked || !digits} onMouseDown={keepFocus} onClick={onBackspace} className={keyCls} aria-label="Backspace">
              <Icon name="backspace" size={44} strokeWidth={2} />
            </button>
          </div>
          <Act id="continue" actions={actions} onAction={onAction} look="accent" icon={checking ? undefined : "check"} className="mt-4 h-[108px] w-full text-[36px]" />
        </div>
      </div>
    </Shell>
  );
}

/* ---------- 05 Order summary ---------- */

export function SummaryScreen({ order, printer, online, actions, onAction }: Common & { order: KOrder }) {
  const docs = order.docs.slice(0, 3);
  const more = order.docs.length - docs.length;
  const rows: [string, React.ReactNode][] = [
    ["Order ID", <span key="o" className="tabular-nums">{order.orderId}</span>],
    ["Total pages", `${order.pagesPerCopy}`],
    ["Copies", `${order.copies}`],
    [
      "Print mode",
      <span key="m" className="inline-flex items-center gap-3">
        <span className={`h-6 w-6 rounded-full ${order.colorMode === "color" ? "cmy-gradient" : "bg-gradient-to-r from-black to-white ring-2 ring-[#0f1217]/20"}`} />
        {order.colorMode === "bw" ? "Black & White" : "Colour"}
      </span>,
    ],
    ["Paper size", order.paperSize],
    ["Printing sides", order.sides === "single" ? "Single-sided" : "Double-sided"],
  ];
  return (
    <Shell printer={printer} online={online} step={1}>
      <div className="grid h-full grid-cols-[1fr_420px] gap-10 pb-10 pl-12 pr-10">
        <div className="flex min-w-0 flex-col justify-center">
          <p className="flex w-fit items-center gap-2.5 text-[24px] font-semibold text-[#0b6b45]">
            <Icon name="check" size={24} strokeWidth={3} /> PIN verified
          </p>
          <h1 className="mt-4 text-[60px] font-semibold leading-none tracking-tight">We found your print job</h1>
          <div className={`mt-8 ${CARD}`}>
            <div className="border-b border-[#e4e7eb] px-9 py-6">
              <p className="text-[22px] font-semibold" style={{ color: MUTED }}>
                {order.docs.length === 1 ? "Document" : `${order.docs.length} documents`}
              </p>
              {docs.map((d) => (
                <div key={d.name} className="mt-2.5 flex items-center justify-between gap-6 text-[28px] font-semibold leading-tight">
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon name="file" size={30} className="shrink-0" />
                    <span className="truncate">{d.name}</span>
                  </span>
                  <span className="shrink-0 text-[24px] font-medium" style={{ color: MUTED }}>
                    {d.selected} pages
                  </span>
                </div>
              ))}
              {more > 0 && (
                <p className="mt-2 text-[24px] font-medium" style={{ color: MUTED }}>
                  and {more} more {more === 1 ? "document" : "documents"}
                </p>
              )}
            </div>
            <dl className="grid grid-cols-[auto_auto_auto] justify-between gap-x-6 gap-y-5 px-9 py-6">
              {rows.map(([k, v]) => (
                <div key={k} className="min-w-0">
                  <dt className="text-[22px] leading-tight" style={{ color: MUTED }}>
                    {k}
                  </dt>
                  <dd className="mt-1 whitespace-nowrap text-[27px] font-semibold">{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        <div className="flex flex-col justify-center gap-5">
          <div className="rounded-[36px] bg-[#0f1217] p-9 text-white">
            <p className="text-[24px] font-medium text-white/75">Price paid</p>
            <p className="mt-3 text-[92px] font-semibold leading-none tabular-nums tracking-tight">{rupees(order.amount)}</p>
            <p className="mt-5 flex items-center gap-2.5 text-[22px] text-white/75">
              <Icon name="check" size={24} strokeWidth={3} /> Nothing more to pay
            </p>
          </div>
          <p className="px-2 py-1 text-[24px] leading-snug" style={{ color: MUTED }}>
            Your job is already with this kiosk&apos;s printer. Continue to follow it.
          </p>
          <Act id="continue" actions={actions} onAction={onAction} look="accent" icon="arrow" className="h-[112px] w-full text-[36px]" />
          <Act id="home" actions={actions} onAction={onAction} look="ghost" className="h-[84px] w-full text-[28px]" />
        </div>
      </div>
    </Shell>
  );
}

/* ---------- 06 Print confirmation (checking the printer; nothing can be pressed) ---------- */

export function ConfirmScreen({ order, printer, online }: Common & { order: KOrder }) {
  return (
    <Shell printer={printer} online={online} step={2}>
      <Centered>
        <Spinner />
        <h1 className="mt-9 text-[64px] font-semibold tracking-tight">Sending to the printer</h1>
        <p className="mt-4 text-[30px]" style={{ color: MUTED }}>
          Checking the printer is ready for order <span className="font-semibold tabular-nums text-[#0f1217]">{order.orderId}</span>.
        </p>
      </Centered>
    </Shell>
  );
}

/* ---------- 07 Printer preparation ---------- */

const PREP_TEXT: Record<string, string> = {
  pin_accepted: "Waiting for the printer to take your job",
  queued: "Your job is in the print queue",
  claimed: "The printer has your job",
  processing: "Preparing your pages",
  fallback_pending: "Switching to a backup printer",
};

export function PreparingScreen({ order, printer, online = true, actions, onAction }: Common & { order: KOrder }) {
  return (
    <Shell printer={printer} online={online} step={2}>
      <Centered>
        <Spinner />
        <h1 className="mt-9 text-[64px] font-semibold tracking-tight">Preparing your print</h1>
        <p className="mt-4 text-[32px] font-medium">{PREP_TEXT[order.status] ?? "Getting your job ready"}</p>
        <p className="mt-3 text-[26px]" style={{ color: MUTED }}>
          Order <span className="font-semibold tabular-nums text-[#0f1217]">{order.orderId}</span>
        </p>
        {!online && <OfflineNote />}
        <ActionRow actions={actions} onAction={onAction} />
      </Centered>
    </Shell>
  );
}

/* ---------- 08 Printing progress ---------- */

/** `percent` is the smoothed bar position (usePrintProgress); page counts are the ones the printer confirmed. */

export function PrintingScreen({ order, printer = "ready", online = true, actions, onAction, percent = order.progress }: Common & { order: KOrder; percent?: number }) {
  const bar = Math.max(0, Math.min(100, percent));
  const progress = Math.floor(bar);
  const finished = order.status === "completed";
  return (
    <Shell printer={printer} printing online={online} step={2}>
      <div className="grid h-full grid-cols-[1fr_380px] gap-12 pb-10 pl-12 pr-10">
        <div className="flex min-w-0 flex-col justify-center">
          <p className="text-[24px] font-medium" style={{ color: MUTED }}>
            Order <span className="font-semibold tabular-nums text-[#0f1217]">{order.orderId}</span>
          </p>
          <h1 className="mt-3 flex items-center gap-4 text-[44px] font-semibold tracking-tight">
            <Icon name="file" size={42} className="shrink-0" />
            <span className="truncate">{order.currentDocument ?? order.docs[0]?.name}</span>
          </h1>
          <div className="mt-8 flex items-end gap-3">
            <span className="text-[190px] font-semibold leading-[0.85] tabular-nums tracking-tighter">{progress}</span>
            <span className="pb-2 text-[72px] font-semibold text-[#9aa0a9]">%</span>
            <span className="mb-4 ml-4 text-[28px] font-medium" style={{ color: MUTED }}>completed</span>
          </div>
          <div className="mt-9 h-[36px] overflow-hidden rounded-[12px] bg-[#dfe2e7]" role="progressbar" aria-label="Print progress" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
            <div
              className={`h-full rounded-[12px] bg-[#f2542d] transition-[width] duration-200 ease-linear ${online && !finished ? "bar-moving" : ""}`}
              style={{ width: `${bar}%` }}
            />
          </div>
          <div className="mt-8 flex items-baseline justify-between">
            {order.pagesPrinted > 0 ? (
              <>
                <p className="text-[40px] font-semibold tabular-nums">
                  {order.pagesPrinted} / {order.totalPages} <span className="text-[30px] font-medium" style={{ color: MUTED }}>pages printed</span>
                </p>
                <p className="text-[28px] tabular-nums" style={{ color: MUTED }}>
                  {order.pagesRemaining} {order.pagesRemaining === 1 ? "page" : "pages"} remaining
                </p>
              </>
            ) : (
              <p className="text-[40px] font-semibold tabular-nums">
                {order.totalPages} <span className="text-[30px] font-medium" style={{ color: MUTED }}>{order.totalPages === 1 ? "page" : "pages"} to print</span>
              </p>
            )}
          </div>
          {online ? (
            <p className="mt-6 flex items-center gap-3 text-[24px]" style={{ color: MUTED }}>
              <span className="h-3.5 w-3.5 rounded-full bg-[#f2542d]" style={{ animation: "blink 1s infinite" }} /> Please wait. Do not touch the paper while printing.
            </p>
          ) : (
            <OfflineNote />
          )}
        </div>
        <div className="flex min-h-0 flex-col gap-5">
          <div className={`flex min-h-0 flex-1 items-center justify-center ${CARD}`}>
            <MachineSVG progress={bar / 100} printing state={printer} height={520} />
          </div>
          <Act id="home" actions={actions} onAction={onAction} look="ghost" className="h-[84px] w-full text-[28px]" />
        </div>
      </div>
    </Shell>
  );
}

function OfflineNote() {
  return (
    <p className="mt-5 flex items-center gap-3 text-[26px] font-semibold text-[#8a5300]" role="status">
      <Icon name="wifi" size={30} className="shrink-0" /> Connection lost. Your print continues; progress returns when we reconnect.
    </p>
  );
}

/* ---------- 09 Completed ---------- */

export function CompletedScreen({
  order,
  rating,
  onRate,
  secondsLeft,
  printer,
  online,
  actions,
  onAction,
}: Common & { order: KOrder; rating?: Rating | null; onRate?: (stars: number) => void; secondsLeft?: number }) {
  return (
    <Shell printer={printer} online={online} step={3}>
      <div className="flex h-full flex-col gap-5 px-12 pb-8">
        <section className="shrink-0 rounded-[36px] bg-[#0f1217] px-11 pb-7 pt-8 text-white shadow-[0_24px_50px_-26px_rgba(15,18,23,0.7)]">
          <div className="flex items-center gap-8">
            <div className="flex h-[100px] w-[100px] shrink-0 items-center justify-center rounded-full bg-[#14925f]" style={{ animation: "pop .5s cubic-bezier(.2,1.4,.4,1) both, pulse-ring 1.6s ease-out 2" }}>
              <Icon name="check" size={58} strokeWidth={2.8} />
            </div>
            <div>
              <h1 className="text-[62px] font-semibold leading-none tracking-tight">Your documents are ready!</h1>
              <p className="mt-3 text-[28px] leading-tight text-white/75">Please collect your prints from the output tray.</p>
            </div>
          </div>
          <dl className="mt-7 flex gap-14 border-t-2 border-white/15 pt-5">
            {[
              ["Document", order.docs.length > 1 ? `${order.docs.length} files` : (order.docs[0]?.name ?? "-")],
              ["Total pages", String(order.totalPages)],
              ["Copies", String(order.copies)],
              ["Order", order.orderId],
            ].map(([k, v], i) => (
              <div key={k} className={i === 0 ? "min-w-0 flex-1" : "shrink-0"}>
                <dt className="text-[22px] text-white/65">{k}</dt>
                <dd className="mt-0.5 truncate text-[30px] font-semibold leading-tight tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
        <RatingCard rating={rating ?? null} onRate={onRate} />
        <div className="relative shrink-0">
          <Act id="home" actions={actions} onAction={onAction} look="accent" className="h-[88px] w-full text-[32px]" />
          {secondsLeft != null && (
            <p className="pointer-events-none absolute inset-y-0 right-10 flex items-center text-[24px] font-medium tabular-nums text-white">
              Closes in {secondsLeft}s
            </p>
          )}
        </div>
      </div>
    </Shell>
  );
}

/** Five stars, by touch or with the keys 1 to 5. One tap saves; tapping other stars changes it. */
function RatingCard({ rating, onRate }: { rating: Rating | null; onRate?: (stars: number) => void }) {
  const stars = rating?.stars ?? 0;
  const failed = rating?.status === "failed";
  return (
    <section className={`flex min-h-0 flex-1 flex-col items-center justify-center text-center ${CARD}`} aria-labelledby="rating-title">
      <h2 id="rating-title" className="text-[36px] font-semibold leading-tight tracking-tight">
        How was your print?
      </h2>
      <div className="mt-2 flex gap-7" role="group" aria-label="Rate from 1 to 5 stars">
        {RATING_LABELS.map((label, i) => {
          const n = i + 1;
          const on = n <= stars;
          return (
            <button
              key={label}
              type="button"
              data-kiosk-action={`star-${n}`}
              aria-label={`${n} ${n === 1 ? "star" : "stars"}, ${label}`}
              aria-pressed={n === stars}
              onClick={() => onRate?.(n)}
              className={`flex h-[124px] w-[124px] items-center justify-center rounded-[28px] transition-transform active:scale-90 ${on ? "text-[#f5a312]" : "text-[#b3b8c0]"}`}
            >
              <Icon name="star" size={118} strokeWidth={1.1} fill={on ? "currentColor" : "#f4f5f7"} />
            </button>
          );
        })}
      </div>
      <p className="mt-2 flex h-[40px] items-center gap-4 text-[26px]" style={{ color: failed ? "#c22d25" : MUTED }} role="status">
        {!rating ? (
          <>
            Choose 1 to 5 stars <Keycap>1 - 5</Keycap>
          </>
        ) : failed ? (
          "Not saved. Please choose your stars again."
        ) : (
          <>
            <span className="font-semibold text-[#0f1217]">{RATING_LABELS[stars - 1]}</span>
            {rating.status === "saved" ? "Thank you for your rating." : "Saving your rating..."}
          </>
        )}
      </p>
    </section>
  );
}

/* ---------- 10 Problem screens (failed / printer / network / not found / staff) ---------- */

type Problem = { icon: IconName; title: string; msg: string; tone: string; soft: string; printer?: PrinterState };

const PROBLEMS: Record<ErrorKind, Problem> = {
  invalid_pin: { icon: "x", title: "PIN not recognised", msg: "Please check the PIN on your phone, then try again.", tone: "#d6342c", soft: "#fdecea" },
  expired_pin: { icon: "clock", title: "This PIN has expired", msg: "Collection PINs are valid for 24 hours. Please create a new print job on the PrintBar website.", tone: "#d98a00", soft: "#fff4dc" },
  printer_offline: { icon: "ban", title: "Printer is offline", msg: "This kiosk can't print right now. Please try another PrintBar kiosk, or ask a member of staff.", tone: "#d6342c", soft: "#fdecea", printer: "offline" },
  paper_out: { icon: "file", title: "Out of paper", msg: "This kiosk has run out of paper. Staff will refill it soon. Your job is saved and will not be lost.", tone: "#d98a00", soft: "#fff4dc", printer: "paper_out" },
  paper_jam: { icon: "alert", title: "Paper jam", msg: "Please don't pull the paper. Staff have been alerted. Your job is saved and will continue once it's cleared.", tone: "#d6342c", soft: "#fdecea", printer: "paper_jam" },
  printer_error: { icon: "alert", title: "Printer problem", msg: "The printer reported a problem. Please try another PrintBar kiosk, or ask a member of staff.", tone: "#d6342c", soft: "#fdecea", printer: "error" },
  network: { icon: "wifi", title: "No connection", msg: "We can't reach PrintBar right now. Reconnecting automatically...", tone: "#6b717c", soft: "#eef0f3" },
  print_failed: { icon: "alert", title: "Printing failed", msg: "Something went wrong while printing. Your payment is safe and your job is saved.", tone: "#d6342c", soft: "#fdecea", printer: "error" },
  needs_staff: { icon: "alert", title: "Please ask a member of staff", msg: "We couldn't confirm that your print finished. Please don't print it again. Show your order number to a member of staff; your payment is safe.", tone: "#d98a00", soft: "#fff4dc" },
  order_not_found: { icon: "help", title: "We can't find that order", msg: "This order or payment isn't available on this kiosk. Please check your PIN, or ask a member of staff.", tone: "#d98a00", soft: "#fff4dc" },
};

export function ProblemScreen({
  kind,
  order,
  message,
  printer,
  online = true,
  busy,
  actions,
  onAction,
}: Common & {
  kind: ErrorKind;
  order?: KOrder | null;
  message?: string | null;
  busy?: boolean;
}) {
  const e = PROBLEMS[kind];
  const showJob = order && (kind === "paper_out" || kind === "paper_jam" || kind === "printer_offline" || kind === "printer_error" || kind === "print_failed");
  return (
    <Shell printer={printer ?? e.printer ?? "ready"} online={kind === "network" ? false : online}>
      <Centered>
        <div className="flex h-[112px] w-[112px] shrink-0 items-center justify-center rounded-full" style={{ background: e.soft, color: e.tone }}>
          {kind === "network" || busy ? <Spinner small /> : <Icon name={e.icon} size={58} strokeWidth={2.2} />}
        </div>
        <h1 className="mt-7 text-[72px] font-semibold leading-none tracking-tight">{e.title}</h1>
        <p className="mt-5 max-w-[1040px] text-balance text-[30px] leading-snug" style={{ color: MUTED }}>
          {message ?? e.msg}
        </p>
        {order && kind === "needs_staff" && <Pill>Order {order.orderId}</Pill>}
        {showJob && (
          <Pill>
            Job {order.orderId} saved, {order.pagesPrinted} of {order.totalPages} pages printed
          </Pill>
        )}
        <ActionRow actions={actions} onAction={onAction} className="mt-8" />
        <StaffContact />
      </Centered>
    </Shell>
  );
}

/** How to reach staff, under every problem. */
function StaffContact() {
  return (
    <div className={`mt-9 flex items-center divide-x-2 divide-[#e4e7eb] py-5 text-[28px] ${CARD}`}>
      <p className="px-8 text-[26px] font-medium" style={{ color: MUTED }}>
        Need help? Contact staff
      </p>
      <p className="flex items-center gap-3 px-8 font-semibold tabular-nums">
        <Icon name="phone" size={30} strokeWidth={2} /> {STAFF_CONTACT.phone}
      </p>
      <p className="flex items-center gap-3 px-8 font-semibold">
        <Icon name="mail" size={30} strokeWidth={2} /> {STAFF_CONTACT.email}
      </p>
    </div>
  );
}

/* ---------- shared bits ---------- */

/** Message screens: optically centred, a little above the middle. */
function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center px-20 pb-9 text-center">{children}</div>;
}

function Pill({ children }: { children: React.ReactNode }) {
  return <p className="mt-6 rounded-full bg-[#e4e7eb] px-7 py-3 text-[26px] font-medium tabular-nums text-[#2a2e36]">{children}</p>;
}

function Spinner({ small }: { small?: boolean }) {
  const d = small ? 64 : 104;
  return <span className="block animate-spin-slow rounded-full border-[8px] border-[#d4d7dc] border-t-[#f2542d]" style={{ width: d, height: d }} role="img" aria-label="Please wait" />;
}

/* ---------- modal + idle warning (rendered by KioskApp inside the stage) ---------- */

export function LeaveModal({ orderId, actions, onAction }: { orderId?: string; actions: ActionSpec[]; onAction: (a: ActionSpec) => void }) {
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-[#0f1217]/70" role="dialog" aria-modal="true" aria-labelledby="leave-title">
      <div data-kiosk-modal className="w-[860px] rounded-[40px] bg-white p-12 shadow-2xl">
        <h2 id="leave-title" className="text-[52px] font-semibold leading-tight tracking-tight">
          Leave this screen?
        </h2>
        <p className="mt-5 text-[30px] leading-snug" style={{ color: MUTED }}>
          Leaving does not cancel your paid job. It stays with the printer{orderId ? <> (order <span className="font-semibold tabular-nums text-[#0f1217]">{orderId}</span>)</> : null}. Ask a member of staff if you need it changed.
        </p>
        <div className="mt-10 flex flex-col gap-4">
          <Act id="cancel" actions={actions} onAction={onAction} look="ink" className="h-[100px] w-full text-[32px]" />
          <Act id="confirm" actions={actions} onAction={onAction} look="ghost" className="h-[92px] w-full text-[30px]" />
        </div>
      </div>
    </div>
  );
}

export function IdleWarning({ seconds }: { seconds: number }) {
  return (
    <div className="absolute inset-x-12 top-5 z-40 flex items-center justify-between rounded-[22px] bg-[#fff4dc] px-8 py-4 text-[28px] font-semibold text-[#5a3600] shadow-lg" role="alert">
      <span className="flex items-center gap-3">
        <Icon name="clock" size={32} /> Still there? This screen resets in {seconds}s.
      </span>
      <span className="flex items-center gap-3 text-[24px] font-medium">
        Touch the screen or press any key to stay
      </span>
    </div>
  );
}
