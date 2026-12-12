"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Icon, type IconName } from "@/components/ui/Icon";
import { rupees } from "@/lib/config";
import { formatPaise, type PriceCard } from "./api";
import { MachineSVG } from "./Machine";
import type { ActionSpec } from "./state";
import type { ErrorKind, KOrder, PrinterState } from "./types";

/*
 * Kiosk screens: a 1280x800 landscape terminal with a keyboard only (no touch).
 * Layout budget: header 72px + content 616px + action bar 112px = 800px.
 * Smallest text is 22px; secondary text is #4b5160 or darker (>= 7:1 on white).
 */

const INK = "#0f1217";
const MUTED = "#4b5160";

/* ---------- Shell ---------- */

const PRINTER_CHIP: Record<PrinterState | "printing", { text: string; dot: string; bg: string }> = {
  ready: { text: "Printer ready", dot: "#14925f", bg: "#e8f6ef" },
  printing: { text: "Printing", dot: "#f2542d", bg: "#fff0ea" },
  paper_out: { text: "Out of paper", dot: "#b26f00", bg: "#fff4dc" },
  paper_jam: { text: "Paper jam", dot: "#d6342c", bg: "#fdecea" },
  offline: { text: "Printer offline", dot: "#d6342c", bg: "#fdecea" },
  error: { text: "Printer error", dot: "#d6342c", bg: "#fdecea" },
};

export function Shell({
  printer = "ready",
  printing,
  online = true,
  bar,
  children,
}: {
  printer?: PrinterState;
  printing?: boolean;
  online?: boolean;
  bar?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [time, setTime] = useState("");
  useEffect(() => {
    const on = () => setTime(new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false }));
    on();
    const id = setInterval(on, 15000);
    return () => clearInterval(id);
  }, []);
  const chip = online ? PRINTER_CHIP[printing && printer === "ready" ? "printing" : printer] : { text: "Reconnecting", dot: "#b26f00", bg: "#fff4dc" };
  return (
    <div className="flex h-[800px] w-[1280px] flex-col overflow-hidden bg-white text-[#0f1217]" style={{ fontFamily: "var(--font-sans)" }}>
      <header className="flex h-[72px] shrink-0 items-center justify-between border-b-2 border-[#e3e5e9] px-12">
        <div className="flex items-center gap-4">
          <svg width="38" height="38" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="9" fill="#101216" />
            <rect x="8" y="9" width="11" height="3" rx="1.5" fill="#fff" />
            <rect x="8" y="15" width="16" height="3" rx="1.5" fill="#fff" />
            <rect x="8" y="21" width="8" height="3" rx="1.5" fill="#fff" />
            <circle cx="24" cy="10.5" r="2.6" fill="#f2542d" />
          </svg>
          <span className="text-[30px] font-semibold tracking-tight">PrintBar</span>
        </div>
        <div className="flex items-center gap-5">
          <span className="flex items-center gap-3 rounded-full px-5 py-2 text-[24px] font-semibold" style={{ background: chip.bg }} role="status">
            <span className="h-3.5 w-3.5 rounded-full" style={{ background: chip.dot, animation: chip.text === "Printing" ? "blink 1s infinite" : undefined }} />
            {chip.text}
          </span>
          <span className="w-[84px] text-right text-[24px] font-medium tabular-nums" style={{ color: MUTED }}>
            {time}
          </span>
        </div>
      </header>
      <div className="relative min-h-0 flex-1 overflow-hidden">{children}</div>
      <footer className="flex h-[112px] shrink-0 items-center border-t-2 border-[#e3e5e9] bg-[#f6f7f9] px-12">{bar}</footer>
    </div>
  );
}

/* ---------- Action bar ---------- */

export function Keycap({ children, dark }: { children: React.ReactNode; dark?: boolean }) {
  return (
    <span className={`inline-flex min-w-[44px] items-center justify-center rounded-lg border-2 px-2.5 py-0.5 text-[22px] font-semibold leading-none ${dark ? "border-white/50 text-white" : "border-[#9aa0a9] text-[#2a2e36]"}`}>
      {children}
    </span>
  );
}

function barButtonClass(a: ActionSpec): string {
  const base = "flex h-[76px] min-w-[240px] items-center justify-center gap-4 rounded-[20px] px-9 text-[30px] font-semibold";
  if (a.variant === "primary") return `${base} bg-[#0f1217] text-white ${a.disabled ? "opacity-40" : ""}`;
  return `${base} border-[3px] border-[#9aa0a9] bg-white text-[#0f1217] ${a.disabled ? "opacity-40" : ""}`;
}

/** Bottom action bar: secondary actions on the left, the primary (Enter) action on the right. */
export function ActionBar({ actions, onAction }: { actions: ActionSpec[]; onAction?: (a: ActionSpec) => void }) {
  const left = actions.filter((a) => a.variant !== "primary");
  const right = actions.filter((a) => a.variant === "primary");
  const render = (a: ActionSpec) => (
    <button
      key={a.id + a.label}
      type="button"
      disabled={a.disabled}
      data-kiosk-action={a.id}
      data-kiosk-primary={a.variant === "primary" ? "true" : undefined}
      onClick={() => onAction?.(a)}
      className={barButtonClass(a)}
    >
      {a.label}
      {a.hint && !a.disabled && <Keycap dark={a.variant === "primary"}>{a.hint}</Keycap>}
    </button>
  );
  return (
    <div data-kiosk-actions className="flex w-full items-center justify-between" role="toolbar" aria-label="Actions">
      <div className="flex gap-5">{left.map(render)}</div>
      <div className="flex gap-5">{right.map(render)}</div>
    </div>
  );
}

/* ---------- 01 Welcome ---------- */

/** `prices` comes from /api/public/pricing; null/undefined (not loaded or fetch failed) shows no price at all. */
export function WelcomeScreen({ printer = "ready", online = true, url, prices, bar }: { printer?: PrinterState; online?: boolean; url: string; prices?: PriceCard | null; bar?: React.ReactNode }) {
  const svg = useQrSvg(url);
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <div className="grid h-full grid-cols-[1.2fr_0.8fr] gap-12 px-12 py-8">
        <div className="flex flex-col justify-center">
          <p className="text-[24px] font-semibold uppercase tracking-[0.16em] text-[#c23a15]">Self-service printing</p>
          <h1 className="mt-4 text-[88px] font-semibold leading-[1] tracking-tight">Welcome to PrintBar</h1>
          <p className="mt-6 max-w-[640px] text-[32px] leading-snug" style={{ color: MUTED }}>
            Already paid online? Press <Keycap>Enter</Keycap> and type your 4-digit collection PIN.
          </p>
          {prices && (
            <p className="mt-8 text-[26px]" style={{ color: MUTED }}>
              <span className="font-semibold text-[#0f1217]">{formatPaise(prices.bwPaise)}</span> black &amp; white <span className="mx-2">|</span>
              <span className="font-semibold text-[#0f1217]">{formatPaise(prices.colorPaise)}</span> colour <span>per page</span>
            </p>
          )}
        </div>
        <div className="flex items-center justify-center">
          <div className="w-full rounded-[32px] border-2 border-[#d4d7dc] bg-[#f6f7f9] p-8 text-center">
            <p className="text-[24px] font-semibold uppercase tracking-[0.1em]" style={{ color: MUTED }}>
              No file yet?
            </p>
            <div className="mx-auto mt-5 h-[230px] w-[230px] rounded-[20px] bg-white p-4">
              <div className="h-full w-full" dangerouslySetInnerHTML={{ __html: svg }} aria-label="QR code to the PrintBar website" role="img" />
            </div>
            <p className="mt-5 text-[30px] font-semibold leading-tight">Scan to upload &amp; pay</p>
          </div>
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

export function ScanScreen({ printer = "ready", online = true, url, bar }: { printer?: PrinterState; online?: boolean; url: string; bar?: React.ReactNode }) {
  const svg = useQrSvg(url);
  const steps = ["Scan the code with your phone", "Upload your file and pay online", "Come back here with your 4-digit PIN"];
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <div className="grid h-full grid-cols-[1fr_420px] items-center gap-14 px-12 py-8">
        <div>
          <h1 className="text-[60px] font-semibold leading-[1.05] tracking-tight">Upload from your phone</h1>
          <ol className="mt-8 space-y-5">
            {steps.map((t, i) => (
              <li key={t} className="flex items-center gap-5 text-[32px] font-medium">
                <span className="flex h-[56px] w-[56px] shrink-0 items-center justify-center rounded-full bg-[#0f1217] text-[30px] font-semibold text-white">{i + 1}</span>
                {t}
              </li>
            ))}
          </ol>
        </div>
        <div className="rounded-[32px] border-2 border-[#d4d7dc] bg-[#f6f7f9] p-8">
          <div className="mx-auto h-[330px] w-[330px] rounded-[20px] bg-white p-5">
            <div className="h-full w-full" dangerouslySetInnerHTML={{ __html: svg }} aria-label="QR code to the PrintBar website" role="img" />
          </div>
        </div>
      </div>
    </Shell>
  );
}

/* ---------- 03 PIN entry ---------- */

export type PinUiNotice = null | "invalid" | "locked" | "unavailable";

export function PinScreen({
  digits,
  notice = null,
  attemptsLeft,
  printer = "ready",
  online = true,
  bar,
}: {
  digits: string;
  notice?: PinUiNotice;
  attemptsLeft?: number;
  printer?: PrinterState;
  online?: boolean;
  bar?: React.ReactNode;
}) {
  const bad = notice === "invalid";
  const locked = notice === "locked";
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <div className="grid h-full grid-cols-[1fr_400px] gap-12 px-12 py-8">
        <div className="flex flex-col justify-center">
          <h1 className="text-[56px] font-semibold leading-[1.05] tracking-tight">Enter your collection PIN</h1>
          <p className="mt-3 text-[28px]" style={{ color: MUTED }}>
            The 4-digit PIN shown on your phone after payment.
          </p>
          <div className={`mt-8 flex gap-6 ${bad ? "animate-shake" : ""}`} key={bad ? "bad" : "ok"} role="group" aria-label="PIN, 4 digits">
            {[0, 1, 2, 3].map((i) => {
              const filled = i < digits.length;
              const current = i === digits.length && !locked;
              return (
                <div
                  key={i}
                  className="relative flex h-[168px] w-[132px] items-center justify-center rounded-[26px] border-[4px]"
                  style={{ borderColor: bad ? "#d6342c" : locked ? "#9aa0a9" : current ? "#c23a15" : filled ? INK : "#9aa0a9", background: bad ? "#fdf1f0" : "#f6f7f9" }}
                >
                  {filled && <span className="text-[104px] font-semibold leading-none tabular-nums" style={{ color: bad ? "#b3261e" : INK }}>{digits[i]}</span>}
                  {current && <span className="absolute bottom-6 h-[5px] w-10 rounded bg-[#c23a15]" style={{ animation: "blink 1s infinite" }} />}
                </div>
              );
            })}
          </div>
          <div className="mt-6 min-h-[48px] text-[28px] font-semibold" role="status" aria-live="polite">
            {bad && (
              <p className="flex items-center gap-3 text-[#b3261e]">
                <Icon name="alert" size={32} /> PIN not recognised.{attemptsLeft != null && attemptsLeft > 0 ? ` ${attemptsLeft} ${attemptsLeft === 1 ? "try" : "tries"} left.` : ""}
              </p>
            )}
            {locked && (
              <p className="flex items-center gap-3 text-[#b3261e]">
                <Icon name="lock" size={32} /> Too many attempts. Please wait a few minutes.
              </p>
            )}
            {notice === "unavailable" && (
              <p className="flex items-center gap-3 text-[#8a5300]">
                <Icon name="alert" size={32} /> We could not check your PIN. Please try again.
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-col justify-center">
          <div className="rounded-[28px] border-2 border-[#d4d7dc] bg-[#f6f7f9] p-8">
            <p className="flex items-center gap-3 text-[24px] font-semibold uppercase tracking-[0.1em]" style={{ color: MUTED }}>
              <Icon name="keypad" size={30} /> Keyboard
            </p>
            <ul className="mt-5 space-y-4 text-[26px] font-medium">
              <li className="flex items-center justify-between gap-4">Type digits <Keycap>0-9</Keycap></li>
              <li className="flex items-center justify-between gap-4">Delete last <Keycap>Backspace</Keycap></li>
              <li className="flex items-center justify-between gap-4">Continue <Keycap>Enter</Keycap></li>
              <li className="flex items-center justify-between gap-4">Back <Keycap>Esc</Keycap></li>
            </ul>
          </div>
        </div>
      </div>
    </Shell>
  );
}

/* ---------- 04 Verifying ---------- */

export function VerifyingScreen({ printer = "ready", online = true, bar }: { printer?: PrinterState; online?: boolean; bar?: React.ReactNode }) {
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <Centered>
        <Spinner />
        <h1 className="mt-8 text-[64px] font-semibold tracking-tight">Checking your PIN</h1>
        <p className="mt-4 text-[30px]" style={{ color: MUTED }}>
          This takes a moment. Please wait.
        </p>
      </Centered>
    </Shell>
  );
}

/* ---------- 05 Order summary ---------- */

export function SummaryScreen({ order, printer = "ready", online = true, bar }: { order: KOrder; printer?: PrinterState; online?: boolean; bar?: React.ReactNode }) {
  const docs = order.docs.slice(0, 3);
  const more = order.docs.length - docs.length;
  const rows: [string, React.ReactNode][] = [
    ["Pages", `${order.pagesPerCopy}`],
    ["Copies", `${order.copies}`],
    ["Print mode", order.colorMode === "bw" ? "Black & White" : "Colour"],
    ["Paper", order.paperSize],
    ["Sides", order.sides === "single" ? "Single-sided" : "Double-sided"],
    ["Order", <span key="o" className="tabular-nums">{order.orderId}</span>],
  ];
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <div className="grid h-full grid-cols-[1fr_380px] gap-10 px-12 py-8">
        <div className="flex min-w-0 flex-col justify-center">
          <p className="mb-3 flex w-fit items-center gap-3 rounded-full bg-[#e8f6ef] px-5 py-2 text-[26px] font-semibold text-[#0b6b45]">
            <Icon name="check" size={28} strokeWidth={3} /> PIN verified
          </p>
          <h1 className="text-[56px] font-semibold leading-none tracking-tight">We found your print job</h1>
          <div className="mt-6 rounded-[26px] border-2 border-[#d4d7dc] bg-[#f8f9fa]">
            <div className="space-y-2 border-b-2 border-[#d4d7dc] px-7 py-4">
              {docs.map((d) => (
                <div key={d.name} className="flex items-center justify-between gap-6 text-[28px] font-semibold">
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon name="file" size={30} className="shrink-0" />
                    <span className="truncate">{d.name}</span>
                  </span>
                  <span className="shrink-0 text-[26px] font-medium" style={{ color: MUTED }}>
                    {d.selected} pages
                  </span>
                </div>
              ))}
              {more > 0 && (
                <p className="text-[24px] font-medium" style={{ color: MUTED }}>
                  and {more} more {more === 1 ? "document" : "documents"}
                </p>
              )}
            </div>
            <dl className="grid grid-cols-3 gap-x-6 gap-y-4 px-7 py-5">
              {rows.map(([k, v]) => (
                <div key={k} className="min-w-0">
                  <dt className="text-[22px]" style={{ color: MUTED }}>
                    {k}
                  </dt>
                  <dd className="mt-0.5 truncate text-[28px] font-semibold">{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        <div className="flex flex-col justify-center gap-5">
          <div className="rounded-[28px] bg-[#0f1217] p-8 text-white">
            <p className="text-[24px] font-semibold uppercase tracking-[0.12em] text-white/80">Paid</p>
            <p className="mt-2 text-[84px] font-semibold leading-none tabular-nums tracking-tight">{rupees(order.amount)}</p>
            <p className="mt-3 text-[24px] text-white/80">Nothing more to pay</p>
          </div>
          <p className="text-[26px] leading-snug" style={{ color: MUTED }}>
            Your job is with this kiosk&apos;s printer. Press <span className="font-semibold text-[#0f1217]">Continue</span> to follow it.
          </p>
        </div>
      </div>
    </Shell>
  );
}

/* ---------- 06 Print confirmation (checking the printer) ---------- */

export function ConfirmScreen({ order, printer = "ready", online = true, bar }: { order: KOrder; printer?: PrinterState; online?: boolean; bar?: React.ReactNode }) {
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <Centered>
        <Spinner />
        <h1 className="mt-8 text-[60px] font-semibold tracking-tight">Sending to the printer</h1>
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

export function PreparingScreen({ order, printer = "ready", online = true, bar }: { order: KOrder; printer?: PrinterState; online?: boolean; bar?: React.ReactNode }) {
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <Centered>
        <Spinner />
        <h1 className="mt-8 text-[64px] font-semibold tracking-tight">Preparing your print</h1>
        <p className="mt-4 text-[32px] font-medium">{PREP_TEXT[order.status] ?? "Getting your job ready"}</p>
        <p className="mt-3 text-[26px]" style={{ color: MUTED }}>
          Order <span className="font-semibold tabular-nums text-[#0f1217]">{order.orderId}</span>
        </p>
        {!online && <OfflineNote />}
      </Centered>
    </Shell>
  );
}

/* ---------- 08 Printing progress (values straight from the job API) ---------- */

export function PrintingScreen({ order, printer = "ready", online = true, bar }: { order: KOrder; printer?: PrinterState; online?: boolean; bar?: React.ReactNode }) {
  const segs = 25;
  const progress = Math.max(0, Math.min(100, order.progress));
  const on = Math.round((progress / 100) * segs);
  return (
    <Shell printer={printer} printing online={online} bar={bar}>
      <div className="grid h-full grid-cols-[1fr_340px] gap-8 px-12 py-6">
        <div className="flex min-w-0 flex-col justify-center">
          <p className="text-[24px] font-semibold uppercase tracking-[0.12em]" style={{ color: MUTED }}>
            Order <span className="tabular-nums text-[#0f1217]">{order.orderId}</span>
          </p>
          <h1 className="mt-2 flex items-center gap-4 text-[40px] font-semibold tracking-tight">
            <Icon name="file" size={40} className="shrink-0" />
            <span className="truncate">{order.currentDocument ?? order.docs[0]?.name}</span>
          </h1>
          <div className="mt-4 flex items-end gap-3">
            <span className="text-[150px] font-semibold leading-[0.85] tabular-nums tracking-tighter">{progress}</span>
            <span className="pb-2 text-[64px] font-semibold" style={{ color: MUTED }}>%</span>
          </div>
          <div className="mt-6 flex gap-[5px]" role="progressbar" aria-label="Print progress" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
            {Array.from({ length: segs }).map((_, i) => (
              <span key={i} className="h-[32px] flex-1 rounded-[5px] transition-colors duration-500" style={{ background: i < on ? "#d9441c" : "#dfe2e7" }} />
            ))}
          </div>
          <p className="mt-6 text-[40px] font-semibold tabular-nums">
            {order.pagesPrinted} / {order.totalPages} <span className="text-[30px] font-medium" style={{ color: MUTED }}>pages printed</span>
          </p>
          <p className="mt-1 text-[30px] tabular-nums" style={{ color: MUTED }}>
            {order.pagesRemaining} pages remaining
          </p>
          {online ? (
            <p className="mt-4 text-[24px]" style={{ color: MUTED }}>
              Please wait. Do not pull the paper while it prints.
            </p>
          ) : (
            <OfflineNote />
          )}
        </div>
        <div className="flex items-center justify-center rounded-[32px] bg-gradient-to-b from-[#f6f7f9] to-[#e9ebee]">
          <MachineSVG progress={progress / 100} printing state={printer} height={440} />
        </div>
      </div>
    </Shell>
  );
}

function OfflineNote() {
  return (
    <p className="mt-4 flex items-center gap-3 text-[26px] font-semibold text-[#8a5300]" role="status">
      <Icon name="wifi" size={30} /> Connection lost. Your print continues; progress returns when we reconnect.
    </p>
  );
}

/* ---------- 09 Completed ---------- */

export function CompletedScreen({ order, secondsLeft, printer = "ready", online = true, bar }: { order: KOrder; secondsLeft?: number; printer?: PrinterState; online?: boolean; bar?: React.ReactNode }) {
  return (
    <Shell printer={printer} online={online} bar={bar}>
      <Centered>
        <div className="flex h-[112px] w-[112px] items-center justify-center rounded-full bg-[#0b7a4d] text-white" style={{ animation: "pop .5s cubic-bezier(.2,1.4,.4,1) both" }}>
          <Icon name="check" size={64} strokeWidth={2.8} />
        </div>
        <h1 className="mt-6 text-[72px] font-semibold leading-none tracking-tight">Your documents are ready</h1>
        <p className="mt-4 text-[32px]" style={{ color: MUTED }}>
          Please collect your prints from the output tray.
        </p>
        <div className="mt-7 flex gap-5">
          {[
            ["Pages", String(order.totalPages)],
            ["Copies", String(order.copies)],
            ["Order", order.orderId],
          ].map(([k, v]) => (
            <div key={k} className="min-w-[200px] rounded-[20px] border-2 border-[#d4d7dc] bg-[#f8f9fa] px-7 py-3 text-left">
              <p className="text-[22px] font-semibold uppercase tracking-[0.08em]" style={{ color: MUTED }}>
                {k}
              </p>
              <p className="mt-0.5 text-[34px] font-semibold tabular-nums">{v}</p>
            </div>
          ))}
        </div>
        {secondsLeft != null && (
          <p className="mt-6 text-[24px]" style={{ color: MUTED }}>
            Returning to start in {secondsLeft}s
          </p>
        )}
      </Centered>
    </Shell>
  );
}

/* ---------- 10 Problem screens (failed / printer / network / not found / staff) ---------- */

type Problem = { icon: IconName; title: string; msg: string; tone: string; soft: string; printer?: PrinterState };

const PROBLEMS: Record<ErrorKind, Problem> = {
  invalid_pin: { icon: "x", title: "PIN not recognised", msg: "Please check the PIN on your phone, then try again.", tone: "#b3261e", soft: "#fdecea" },
  expired_pin: { icon: "clock", title: "This PIN has expired", msg: "Collection PINs are valid for 24 hours. Please create a new print job on the PrintBar website.", tone: "#8a5300", soft: "#fff4dc" },
  printer_offline: { icon: "ban", title: "Printer is offline", msg: "This kiosk can't print right now. Please try another PrintBar kiosk, or ask a member of staff.", tone: "#b3261e", soft: "#fdecea", printer: "offline" },
  paper_out: { icon: "file", title: "Out of paper", msg: "This kiosk has run out of paper. Staff will refill it soon. Your job is saved and will not be lost.", tone: "#8a5300", soft: "#fff4dc", printer: "paper_out" },
  paper_jam: { icon: "alert", title: "Paper jam", msg: "Please don't pull the paper. Staff have been alerted. Your job is saved and will continue once it's cleared.", tone: "#b3261e", soft: "#fdecea", printer: "paper_jam" },
  printer_error: { icon: "alert", title: "Printer problem", msg: "The printer reported a problem. Please try another PrintBar kiosk, or ask a member of staff.", tone: "#b3261e", soft: "#fdecea", printer: "error" },
  network: { icon: "wifi", title: "No connection", msg: "We can't reach PrintBar right now. Reconnecting automatically...", tone: "#4b5160", soft: "#eef0f3" },
  print_failed: { icon: "alert", title: "Printing failed", msg: "Something went wrong while printing. Your payment is safe and your job is saved.", tone: "#b3261e", soft: "#fdecea", printer: "error" },
  needs_staff: { icon: "alert", title: "Please ask a member of staff", msg: "We couldn't confirm that your print finished. Please don't print it again. Show your order number to a member of staff; your payment is safe.", tone: "#8a5300", soft: "#fff4dc" },
  order_not_found: { icon: "help", title: "We can't find that order", msg: "This order or payment isn't available on this kiosk. Please check your PIN, or ask a member of staff.", tone: "#8a5300", soft: "#fff4dc" },
};

export function ProblemScreen({
  kind,
  order,
  message,
  printer,
  online = true,
  busy,
  bar,
}: {
  kind: ErrorKind;
  order?: KOrder | null;
  message?: string | null;
  printer?: PrinterState;
  online?: boolean;
  busy?: boolean;
  bar?: React.ReactNode;
}) {
  const e = PROBLEMS[kind];
  const showJob = order && (kind === "paper_out" || kind === "paper_jam" || kind === "printer_offline" || kind === "printer_error" || kind === "print_failed");
  return (
    <Shell printer={printer ?? e.printer ?? "ready"} online={kind === "network" ? false : online} bar={bar}>
      <Centered>
        <div className="flex h-[140px] w-[140px] items-center justify-center rounded-full" style={{ background: e.soft, color: e.tone }}>
          {kind === "network" || busy ? <Spinner small /> : <Icon name={e.icon} size={72} strokeWidth={2.2} />}
        </div>
        <h1 className="mt-7 text-[68px] font-semibold leading-none tracking-tight">{e.title}</h1>
        <p className="mt-5 max-w-[900px] text-[30px] leading-snug" style={{ color: MUTED }}>
          {message ?? e.msg}
        </p>
        {order && kind === "needs_staff" && <Pill>Order {order.orderId}</Pill>}
        {showJob && (
          <Pill>
            Job {order.orderId} saved, {order.pagesPrinted} of {order.totalPages} pages printed
          </Pill>
        )}
        <p className="mt-7 text-[24px]" style={{ color: MUTED }}>
          Need help? Please ask a member of staff.
        </p>
      </Centered>
    </Shell>
  );
}

/* ---------- shared bits ---------- */

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center px-20 text-center">{children}</div>;
}

function Pill({ children }: { children: React.ReactNode }) {
  return <p className="mt-5 rounded-full bg-[#eef0f3] px-7 py-3 text-[26px] font-medium tabular-nums text-[#2a2e36]">{children}</p>;
}

function Spinner({ small }: { small?: boolean }) {
  const d = small ? 64 : 96;
  return <span className="block animate-spin-slow rounded-full border-[8px] border-[#d4d7dc] border-t-[#0f1217]" style={{ width: d, height: d }} role="img" aria-label="Please wait" />;
}

/* ---------- modal + idle warning (rendered by KioskApp inside the stage) ---------- */

export function LeaveModal({ orderId, actions, onAction }: { orderId?: string; actions: ActionSpec[]; onAction: (a: ActionSpec) => void }) {
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-[#0f1217]/70" role="dialog" aria-modal="true" aria-labelledby="leave-title">
      <div data-kiosk-modal className="w-[840px] rounded-[32px] bg-white p-12 shadow-2xl">
        <h2 id="leave-title" className="text-[52px] font-semibold leading-tight tracking-tight">
          Leave this screen?
        </h2>
        <p className="mt-5 text-[30px] leading-snug" style={{ color: MUTED }}>
          Leaving does not cancel your paid job. It stays with the printer{orderId ? <> (order <span className="font-semibold tabular-nums text-[#0f1217]">{orderId}</span>)</> : null}. Ask a member of staff if you need it changed.
        </p>
        <div className="mt-10 flex justify-end gap-5">
          {actions.map((a) => (
            <button
              key={a.id}
              type="button"
              disabled={a.disabled}
              data-kiosk-primary={a.variant === "primary" ? "true" : undefined}
              onClick={() => onAction(a)}
              className={barButtonClass(a)}
            >
              {a.label}
              {a.hint && <Keycap dark={a.variant === "primary"}>{a.hint}</Keycap>}
            </button>
          ))}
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
        Press any key to stay
      </span>
    </div>
  );
}
