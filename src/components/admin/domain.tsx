"use client";

import type { ReactNode } from "react";
import { ALERT_TYPES, PAYMENT_STATUS, REFUND_STATUS, SEVERITY, type Severity } from "@/lib/constants";
import { relTime } from "@/lib/format";
import { Badge, cx, Icon, LevelBar, toTone, type Tone } from "./ui";
import { isManualReviewJob, jobStatusLabel, paperConfidence, paperPercent, paperState } from "./logic";

export type Row = Record<string, any>;

const JOB_TONE: Record<string, Tone> = {
  completed: "good", failed: "bad", partially_completed: "warn", refund_pending: "warn", refunded: "neutral", cancelled: "neutral",
  printing: "info", processing: "info", claimed: "info", queued: "info", payment_successful: "info",
  awaiting_payment: "neutral", uploaded: "neutral", created: "neutral", requires_manual_review: "warn", manual_review: "warn",
};
/** Pass the whole job where possible: an order that needs checking is stored as "failed" plus a code. */
export const JobBadge = ({ s, job }: { s?: string; job?: Row }) => {
  const st = job ? (isManualReviewJob(job as { status: string }) ? "manual_review" : (job.status as string)) : s ?? "";
  return <Badge tone={JOB_TONE[st] ?? "neutral"} status>{jobStatusLabel(st)}</Badge>;
};
const PAY: Record<string, string> = { pending: "Not paid", success: "Paid", failed: "Payment failed", refunded: "Money returned", partially_refunded: "Part returned" };
export const PayBadge = ({ s }: { s: string }) => <Badge tone={toTone(PAYMENT_STATUS[s]?.tone)}>{PAY[s] ?? s}</Badge>;
/** Payment rows keep status `success` after a partial refund; the badge shows it. */
export const paymentBadge = (p: Row) => (p.status === "success" && p.refundedPaise > 0 ? (p.refundedPaise >= p.amountPaise ? "refunded" : "partially_refunded") : p.status);
const REFUND: Record<string, string> = { requested: "Asked", processing: "On the way", success: "Returned", failed: "Failed" };
export const RefundBadge = ({ s }: { s: string }) => <Badge tone={toTone(REFUND_STATUS[s]?.tone)} status>{REFUND[s] ?? s}</Badge>;
const SEV: Record<string, string> = { critical: "Urgent", warning: "Soon", info: "For information" };
export const SeverityBadge = ({ s }: { s: string }) => <Badge tone={toTone(SEVERITY[s as Severity]?.tone)}>{SEV[s] ?? s}</Badge>;
export const ModeText = ({ mode }: { mode: string }) => <>{mode === "color" ? "Colour" : "Black & white"}</>;
export const pagesText = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;
/** Refunds list "full" / "partial" */
export const refundKind = (t: string) => (t === "full" ? "all of it" : t === "partial" ? "part of it" : t);

const KIOSK: Record<string, { label: string; tone: Tone }> = {
  online: { label: "Working", tone: "good" },
  offline: { label: "Not connected", tone: "bad" },
  maintenance: { label: "Closed for repair", tone: "warn" },
  paused: { label: "Printing stopped", tone: "warn" },
  disabled: { label: "Switched off", tone: "neutral" },
};
export const KioskBadge = ({ s }: { s: string }) => <Badge tone={KIOSK[s]?.tone ?? "neutral"} status>{KIOSK[s]?.label ?? s}</Badge>;

const PRINTER: Record<string, { label: string; tone: Tone }> = {
  idle: { label: "Ready", tone: "good" },
  printing: { label: "Printing now", tone: "info" },
  error: { label: "Has a problem", tone: "bad" },
  paused: { label: "Stopped", tone: "warn" },
  disabled: { label: "Switched off", tone: "neutral" },
  disconnected: { label: "Not connected", tone: "bad" },
  unreachable: { label: "Not known", tone: "neutral" },
};
export const PrinterBadge = ({ s }: { s: string }) => <Badge tone={PRINTER[s]?.tone ?? "neutral"} status>{PRINTER[s]?.label ?? s}</Badge>;
export const printerKind = (p: Row) => (p.supportsColor ? "Prints colour" : "Prints black & white");

const COMMAND: Record<string, string> = {
  test_print: "Print a test page", fetch_cups_queue: "Read the printer queue", clear_queue: "Remove stuck orders", restart_agent: "Restart kiosk software",
  restart_print_service: "Restart printing service", run_diagnostics: "Check for problems", fan_override: "Change the fan", fan_auto: "Fan back to automatic",
};
/** What was sent to a kiosk and what came back. */
export function CommandList({ rows }: { rows: Row[] }) {
  if (!rows.length) return <p className="text-[15px] text-mute">Nothing sent yet.</p>;
  return (
    <ul className="divide-y divide-line/70">
      {rows.map((c) => (
        <li key={c.id} className="py-3 text-[15px]">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="font-medium text-ink">{COMMAND[c.command] ?? String(c.command).replace(/_/g, " ")}{c.printerId ? ` (${c.printerId})` : ""}</span>
            <Badge status tone={c.status === "succeeded" ? "good" : c.status === "failed" ? "bad" : c.status === "queued" ? "warn" : "info"}>{c.status === "queued" ? "Waiting for kiosk" : c.status === "succeeded" ? "Done" : c.status === "failed" ? "Failed" : String(c.status).replace(/_/g, " ")}</Badge>
          </div>
          <p className="mt-0.5 break-words text-[14px] text-mute">{c.requestedBy}, {relTime(c.createdAt)}{c.result ? `. ${c.result}` : ""}</p>
        </li>
      ))}
    </ul>
  );
}

export function AlertRow({ a, children }: { a: Row; children?: ReactNode }) {
  const meta = ALERT_TYPES[a.type];
  return (
    <div className="flex gap-4">
      <span className={cx("grid h-11 w-11 shrink-0 place-items-center rounded-2xl", a.severity === "critical" ? "bg-bad-soft text-bad" : a.severity === "warning" ? "bg-warn-soft text-warn-strong" : "bg-paper-2 text-ink/70")}>
        <Icon name={a.type?.startsWith("paper") ? "sheets" : a.type === "kiosk_offline" || a.type === "pi_offline" ? "wifiOff" : a.type?.startsWith("printer") ? "printer" : "alert"} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[17px] font-semibold leading-snug text-ink">{a.title}</p>
        <p className="mt-1 text-[15px] leading-relaxed text-ink/70">{a.details ?? meta?.label}</p>
        <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[14px] text-mute"><SeverityBadge s={a.severity} />{relTime(a.createdAt)}{a.status === "acknowledged" && <span>Someone is on it</span>}</p>
        {children}
      </div>
    </div>
  );
}

const PAPER_SOURCE = { measured: "Measured by the printer", manual: "Entered by staff", estimated: "Counted from pages printed", unavailable: "Nobody has entered the paper yet" };
/** Paper left in the tray, and where that number comes from (a sensor, a count, or a person). */
export function PaperGauge({ remaining, capacity, source }: { remaining: number | null | undefined; capacity: number; source: string | null | undefined }) {
  const conf = paperConfidence(source, remaining);
  const state = paperState(remaining, capacity);
  const pct = paperPercent(remaining, capacity);
  const tone: Tone = state === "out" ? "bad" : state === "low" ? "warn" : state === "ok" ? "good" : "neutral";
  return (
    <div className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <span className="text-[15px] font-medium text-ink">{state === "out" ? "No paper" : state === "low" ? "Paper is low" : "Paper"}</span>
        <span className="text-[15px] tabular text-ink/75">{remaining == null ? "Not known" : <><b className="text-[17px] font-semibold text-ink">{remaining}</b> of {capacity} sheets</>}</span>
      </div>
      <LevelBar label="Paper left" pct={pct} tone={tone} />
      <p className="mt-1.5 text-[14px] text-mute">{PAPER_SOURCE[conf.kind]}</p>
    </div>
  );
}
