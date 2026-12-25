"use client";

import type { ReactNode } from "react";
import { ALERT_TYPES, PAYMENT_STATUS, REFUND_STATUS, SEVERITY, type Severity } from "@/lib/constants";
import { relTime } from "@/lib/format";
import { Badge, cx, Icon, LevelBar, toTone, type Tone } from "./ui";
import { jobStatusLabel, paperConfidence, paperPercent, paperState } from "./logic";

export type Row = Record<string, any>;

const JOB_TONE: Record<string, Tone> = {
  completed: "good", failed: "bad", partially_completed: "warn", refund_pending: "warn", refunded: "neutral", cancelled: "neutral",
  printing: "info", processing: "info", claimed: "info", queued: "info", payment_successful: "info",
  awaiting_payment: "warn", uploaded: "neutral", created: "neutral", requires_manual_review: "warn", manual_review: "warn",
};
export const JobBadge = ({ s }: { s: string }) => <Badge tone={JOB_TONE[s] ?? "neutral"} dot>{jobStatusLabel(s)}</Badge>;
export const PayBadge = ({ s }: { s: string }) => <Badge tone={toTone(PAYMENT_STATUS[s]?.tone)}>{PAYMENT_STATUS[s]?.label ?? s}</Badge>;
/** Payment rows keep status `success` after a partial refund; the badge shows it. */
export const paymentBadge = (p: Row) => (p.status === "success" && p.refundedPaise > 0 ? (p.refundedPaise >= p.amountPaise ? "refunded" : "partially_refunded") : p.status);
export const RefundBadge = ({ s }: { s: string }) => <Badge tone={toTone(REFUND_STATUS[s]?.tone)} dot>{REFUND_STATUS[s]?.label ?? s}</Badge>;
export const SeverityBadge = ({ s }: { s: string }) => <Badge tone={toTone(SEVERITY[s as Severity]?.tone)} dot>{SEVERITY[s as Severity]?.label ?? s}</Badge>;
export const ModeText = ({ mode }: { mode: string }) => <span className="text-[13px]">{mode === "color" ? "Colour" : "B&W"}</span>;

const KIOSK: Record<string, { label: string; tone: Tone }> = {
  online: { label: "Online", tone: "good" },
  offline: { label: "Offline", tone: "bad" },
  maintenance: { label: "Maintenance", tone: "warn" },
  paused: { label: "Printing paused", tone: "warn" },
  disabled: { label: "Disabled", tone: "neutral" },
};
export const KioskBadge = ({ s }: { s: string }) => <Badge tone={KIOSK[s]?.tone ?? "neutral"} dot>{KIOSK[s]?.label ?? s}</Badge>;

const PRINTER: Record<string, { label: string; tone: Tone }> = {
  idle: { label: "Idle", tone: "good" },
  printing: { label: "Printing", tone: "info" },
  error: { label: "Error", tone: "bad" },
  paused: { label: "Paused", tone: "warn" },
  disabled: { label: "Disabled", tone: "neutral" },
  disconnected: { label: "Disconnected", tone: "bad" },
  unreachable: { label: "Unreachable", tone: "neutral" },
};
export const PrinterBadge = ({ s }: { s: string }) => <Badge tone={PRINTER[s]?.tone ?? "neutral"} dot>{PRINTER[s]?.label ?? s}</Badge>;
export const RoleBadge = ({ role }: { role: string }) => <Badge tone={role === "primary" ? "info" : "neutral"}>{role === "primary" ? "Primary" : "Backup"}</Badge>;

export function AlertRow({ a, children }: { a: Row; children?: ReactNode }) {
  const meta = ALERT_TYPES[a.type];
  return (
    <div className={cx("flex gap-3 rounded-md border p-3", a.severity === "critical" ? "border-red-200 bg-red-50/60" : a.severity === "warning" ? "border-amber-200 bg-amber-50/60" : "border-slate-200 bg-slate-50")}>
      <Icon name={a.type?.startsWith("paper") ? "file" : a.type === "kiosk_offline" || a.type === "pi_offline" ? "wifiOff" : "alert"} className={cx("mt-0.5 h-4 w-4", a.severity === "critical" ? "text-red-600" : a.severity === "warning" ? "text-amber-700" : "text-slate-500")} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="text-[13px] font-medium text-slate-900">{a.title}</p>
          <SeverityBadge s={a.severity} />
          {a.status === "acknowledged" && <Badge tone="info">Acknowledged</Badge>}
        </div>
        <p className="mt-0.5 text-xs text-slate-600">{a.details ?? meta?.label}</p>
        <p className="mt-0.5 text-xs text-slate-400">{relTime(a.createdAt)}</p>
        {children}
      </div>
    </div>
  );
}

/** Paper tray gauge: count out of capacity plus an explicit Measured / Estimated / Manual entry label. */
export function PaperGauge({ remaining, capacity, source, compact }: { remaining: number | null | undefined; capacity: number; source: string | null | undefined; compact?: boolean }) {
  const conf = paperConfidence(source, remaining);
  const state = paperState(remaining, capacity);
  const pct = paperPercent(remaining, capacity);
  const tone: Tone = state === "out" ? "bad" : state === "low" ? "warn" : state === "ok" ? "good" : "neutral";
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-slate-700">Paper <Badge tone={conf.kind === "measured" ? "good" : conf.kind === "unavailable" ? "neutral" : "warn"} title={conf.hint}>{conf.label}</Badge></span>
        <span className="tabular text-slate-700">{remaining == null ? "Unavailable" : `${remaining} / ${capacity}`}{!compact && remaining != null && state !== "ok" && <span className={cx("ml-1.5 font-medium", state === "out" ? "text-red-700" : "text-amber-800")}>{state === "out" ? "Empty" : "Low"}</span>}</span>
      </div>
      <LevelBar label="Paper tray level" pct={pct} tone={tone} />
    </div>
  );
}
