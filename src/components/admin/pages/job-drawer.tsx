"use client";

import { useMemo, useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, inr, relTime } from "@/lib/format";
import { JobBadge, ModeText, PayBadge, RefundBadge, type Row } from "../domain";
import { Badge, Button, Drawer, ErrorState, Field, Input, KV, Notice, Skeleton, useUi } from "../ui";
import { toMs } from "../logic";

type TimelineItem = { at: number; label: string; detail?: string; tone: "good" | "bad" | "warn" | "info" | "neutral"; kind: string };

function buildTimeline(data: Row): TimelineItem[] {
  const items: TimelineItem[] = [];
  const add = (at: unknown, kind: string, label: string, tone: TimelineItem["tone"], detail?: string) => {
    const t = toMs(at as string);
    if (t !== null) items.push({ at: t, kind, label, tone, detail });
  };
  add(data.job.createdAt, "job", "Job created", "neutral");
  if (data.payment) {
    add(data.payment.createdAt, "payment", "Payment order created", "neutral", data.payment.orderId);
    add(data.payment.paidAt, "payment", "Payment confirmed", "good", data.payment.method ? `via ${String(data.payment.method).toUpperCase()}` : undefined);
    add(data.payment.reconciledAt, "payment", "Payment reconciled with gateway", "info");
    if (data.payment.status === "failed") add(data.payment.createdAt, "payment", "Payment failed", "bad", data.payment.failureReason ?? undefined);
  }
  for (const a of data.attempts as Row[]) {
    add(a.startedAt, "attempt", `Print attempt #${a.attemptNo} started`, "info", `${a.printerId ?? "no printer"}${a.cupsJobId ? ` · CUPS ${a.cupsJobId}` : ""}`);
    if (a.endedAt) add(a.endedAt, "attempt", `Attempt #${a.attemptNo} ${a.status}`, a.status === "succeeded" ? "good" : a.status === "failed" ? "bad" : "warn", `${a.pagesPrinted} pages printed${a.error ? ` · ${a.error}` : ""}`);
  }
  for (const r of data.refunds as Row[]) {
    add(r.createdAt, "refund", `Refund ${r.refundRef} requested`, "warn", `${inr(r.amountPaise)} by ${r.initiatedBy ?? "unknown"}`);
    if (r.status === "success") add(r.updatedAt ?? r.createdAt, "refund", `Refund ${r.refundRef} confirmed by gateway`, "good");
    if (r.status === "failed") add(r.updatedAt ?? r.createdAt, "refund", `Refund ${r.refundRef} failed`, "bad", r.gatewayMessage ?? undefined);
  }
  for (const l of data.logs as Row[]) add(l.createdAt, "log", l.message, l.level === "error" ? "bad" : l.level === "warn" ? "warn" : "neutral");
  return items.sort((a, b) => a.at - b.at);
}

const DOT = { good: "bg-emerald-500", bad: "bg-red-500", warn: "bg-amber-500", info: "bg-sky-500", neutral: "bg-slate-400" };

export function JobDrawer({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged?: () => void }) {
  const { data, error, loading, reload } = useApi<Row>(id ? `/api/admin/jobs/${encodeURIComponent(id)}` : null);
  const { toast, confirm } = useUi();
  const can = useCan();
  const [busy, setBusy] = useState<string | null>(null);
  const [findings, setFindings] = useState<Row[] | null>(null);
  const [refundOpen, setRefundOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const timeline = useMemo(() => (data ? buildTimeline(data) : []), [data]);

  const act = async (action: string, extra: Row = {}): Promise<boolean> => {
    if (!id) return false;
    setBusy(action);
    try {
      const r = await api<Row>(`/api/admin/jobs/${encodeURIComponent(id)}`, { method: "POST", body: { action, ...extra } });
      toast("success", r.message);
      if (r.findings) setFindings(r.findings);
      await reload();
      onChanged?.();
      return true;
    } catch (e) {
      toast("error", (e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const close = () => { setFindings(null); setRefundOpen(false); setReason(""); onClose(); };
  const job = data?.job;
  const total = job ? job.pages * job.copies : 0;
  const reasonOk = reason.trim().length >= 5;

  return (
    <Drawer open={!!id} onClose={close} title={job ? <span className="font-mono">{job.id}</span> : "Job"}
      subtitle={job && <div className="flex flex-wrap items-center gap-2"><JobBadge s={job.status} /><PayBadge s={job.paymentStatus} /><span className="text-xs text-slate-500">{dateTime(job.createdAt)} ({relTime(job.createdAt)})</span></div>}>
      {error && !data ? <ErrorState error={error} retry={reload} /> : loading || !job ? (
        <div className="space-y-3"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-32" /><Skeleton className="h-32" /></div>
      ) : (
        <div className="space-y-6">
          {job.errorMessage && <Notice tone="bad" title={`Failure reason: ${job.errorCode ?? "print_error"}`}>{job.errorMessage}</Notice>}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-3">
            <KV label="Customer ref" mono>{job.customerRef}</KV>
            <KV label="File">{job.fileName}</KV>
            <KV label="Mode"><ModeText mode={job.colorMode} /></KV>
            <KV label="Pages x copies">{job.pages} x {job.copies} = {total}</KV>
            <KV label="Verified printed">{job.pagesPrinted} of {total}</KV>
            <KV label="Layout">{job.sided === "double" ? "Double-sided" : "Single-sided"}, {job.pagesPerSheet}-up</KV>
            <KV label="Assigned printer">{job.printerId ?? "Not assigned"}</KV>
            <KV label="Kiosk">{job.kioskId ?? "Unknown"}</KV>
            <KV label="Amount">{inr(job.amountPaise)}</KV>
          </dl>

          <Notice tone="neutral" title="Customer document">
            {data.documentPolicy.deleted ? "The uploaded file has been deleted under the retention policy." : `The uploaded file is auto-deleted ${data.documentPolicy.deleteAfterMin} min after processing.`} Admins cannot open customer documents; only metadata is shown.
          </Notice>

          <section aria-label="Actions">
            <h3 className="mb-2 text-sm font-semibold text-slate-900">Actions</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <Button variant="secondary" icon="ban" disabled={!data.cancel.ok || !can("jobs.manage")} loading={busy === "cancel"}
                onClick={async () => { if (await confirm({ title: "Cancel this job?", message: "The job will not be printed. If it was paid, the customer becomes eligible for a refund.", confirmLabel: "Cancel job", tone: "danger" })) void act("cancel"); }}>Cancel job</Button>
              <Button variant="secondary" icon="refresh" disabled={!can("jobs.manage")} loading={busy === "reconcile"}
                onClick={async () => { if (await confirm({ title: "Reconcile this job?", message: "Re-checks the job, print attempts and payment records for inconsistencies and applies safe fixes. Findings are shown afterwards.", confirmLabel: "Reconcile", tone: "primary" })) void act("reconcile"); }}>Reconcile records</Button>
              <Button variant="secondary" icon="undo" disabled={!data.refund.ok || !can("refunds.manage")}
                onClick={() => { setAmount((data.refund.eligiblePaise / 100).toFixed(2)); setReason("Print failed: refund for unprinted pages"); setRefundOpen((o) => !o); }} aria-expanded={refundOpen}>Refund...</Button>
              <Button variant="secondary" icon="retry" disabled>Retry print</Button>
            </div>
            <ul className="mt-2 space-y-1 text-xs text-slate-500">
              {!data.retry.ok && <li>Retry unavailable: {data.retry.reason}</li>}
              {!data.cancel.ok && data.cancel.reason && <li>Cancel unavailable: {data.cancel.reason}</li>}
              {!data.refund.ok && data.refund.blockers?.[0] && <li>Refund unavailable: {data.refund.blockers[0]}</li>}
              {!can("jobs.manage") && <li>Your role cannot manage jobs (jobs.manage).</li>}
              {!can("refunds.manage") && <li>Your role cannot issue refunds (refunds.manage).</li>}
            </ul>
          </section>

          {refundOpen && data.refund.ok && (
            <section aria-label="Refund" className="space-y-3 rounded-lg border border-amber-200 bg-amber-50/50 p-4">
              <h3 className="text-sm font-semibold text-slate-900">Refund calculation</h3>
              <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <KV label="Paid">{inr(data.refund.paidPaise)}</KV>
                <KV label="Verified printed">{data.refund.printedPages} / {data.refund.totalPages} pages</KV>
                <KV label="Unprinted pages">{data.refund.unprintedPages}</KV>
                <KV label="Eligible refund"><b>{inr(data.refund.eligiblePaise)}</b></KV>
              </dl>
              <p className="text-xs text-slate-600">Printed pages come from the attempt records below. Eligible = amount x unprinted / total, minus refunds already made or in flight.</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Refund amount (INR)" hint={`Maximum ${inr(data.refund.eligiblePaise)}. Partial refunds are allowed.`}><Input type="number" inputMode="decimal" step="0.01" min="1" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
                <Field label="Reason (recorded in the audit trail)" error={reason && !reasonOk ? "At least 5 characters" : undefined}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} /></Field>
              </div>
              {!data.gateway && <Notice tone="warn" title="Cashfree is not configured on this backend">The refund is recorded as Requested and is not sent or marked successful until gateway credentials are set and it is reconciled.</Notice>}
              <Button variant="primary" icon="undo" loading={busy === "refund"} disabled={!reasonOk} onClick={async () => {
                const paise = Math.round(Number(amount) * 100);
                if (!(paise >= 100)) return toast("error", "Enter a valid amount (minimum INR 1)");
                if (paise > data.refund.eligiblePaise) return toast("error", `Amount exceeds the eligible ${inr(data.refund.eligiblePaise)}`);
                if (await confirm({ title: `Refund ${inr(paise)}?`, message: <>Creates a {paise === data.refund.paidPaise ? "full" : "partial"} refund through Cashfree. It cannot be duplicated and shows as Refunded only after gateway confirmation. Reason: <i>{reason}</i></>, confirmLabel: "Initiate refund", tone: "danger" })) {
                  if (await act("refund", { amountPaise: paise, reason: reason.trim() })) setRefundOpen(false);
                }
              }}>Initiate refund</Button>
            </section>
          )}

          {findings && (
            <section aria-label="Reconciliation result" className="rounded-lg border border-slate-200 p-4">
              <h3 className="mb-2 text-sm font-semibold text-slate-900">Reconciliation result</h3>
              <ul className="space-y-1.5 text-[13px]">{findings.map((f, i) => <li key={i} className="flex gap-2"><Badge tone={f.level === "ok" ? "good" : f.level === "warn" ? "warn" : f.level === "fixed" ? "info" : "neutral"}>{f.level}</Badge><span className="min-w-0">{f.text}</span></li>)}</ul>
            </section>
          )}

          <section aria-label="Payment">
            <h3 className="mb-2 text-sm font-semibold text-slate-900">Payment</h3>
            {data.payment ? (
              <>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-slate-200 p-3 md:grid-cols-3">
                  <KV label="Order reference" mono>{data.payment.orderId}</KV>
                  <KV label="Gateway transaction" mono>{data.payment.transactionId ?? "Not recorded"}</KV>
                  <KV label="Status"><PayBadge s={data.payment.status} /></KV>
                  <KV label="Method">{data.payment.method ? String(data.payment.method).toUpperCase() : "Not recorded"}</KV>
                  <KV label="Amount">{inr(data.payment.amountPaise)}</KV>
                  <KV label="Gateway fee">{inr(data.payment.feePaise)}</KV>
                  <KV label="Refunded">{inr(data.payment.refundedPaise)}</KV>
                  <KV label="Paid at">{data.payment.paidAt ? dateTime(data.payment.paidAt) : "Not paid"}</KV>
                  <KV label="Last reconciled">{data.payment.reconciledAt ? dateTime(data.payment.reconciledAt) : "Never"}</KV>
                  {data.payment.failureReason && <KV label="Gateway failure">{data.payment.failureReason}</KV>}
                </dl>
                {data.refunds.length > 0 && (
                  <ul className="mt-2 space-y-2">
                    {data.refunds.map((r: Row) => (
                      <li key={r.id} className="rounded-md border border-slate-200 p-3 text-[13px]">
                        <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-mono text-xs">{r.refundRef}</span><RefundBadge s={r.status} /></div>
                        <p className="mt-1 text-slate-600">{inr(r.amountPaise)} ({r.type}) by {r.initiatedBy ?? "unknown"}, {relTime(r.createdAt)}</p>
                        <p className="text-xs text-slate-500">{r.reason}{r.gatewayMessage ? `. Gateway: ${r.gatewayMessage}` : ""}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : can("payments.view") ? <p className="text-[13px] text-slate-500">No payment record exists for this job.</p> : <p className="text-[13px] text-slate-500">Payment details are hidden: your role lacks payments.view.</p>}
          </section>

          <section aria-label="Print attempts">
            <h3 className="mb-2 text-sm font-semibold text-slate-900">Print attempts</h3>
            {data.attempts.length === 0 ? <p className="text-[13px] text-slate-500">No print attempt has started yet.</p> : (
              <ul className="space-y-2">
                {data.attempts.map((a: Row) => (
                  <li key={a.id} className="rounded-md border border-slate-200 p-3 text-[13px]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-slate-900">Attempt #{a.attemptNo} on {a.printerId ?? "unassigned printer"}</span>
                      <Badge tone={a.status === "succeeded" ? "good" : a.status === "failed" ? "bad" : a.status === "partial" ? "warn" : "info"} dot>{a.status}</Badge>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">{a.pagesPrinted} pages printed. CUPS job {a.cupsJobId ?? "none"}. {dateTime(a.startedAt)}{a.endedAt ? ` to ${dateTime(a.endedAt)}` : ", still running"}</p>
                    {a.error && <p className="mt-1 text-xs text-red-700">{a.error}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Timeline">
            <h3 className="mb-2 text-sm font-semibold text-slate-900">Timeline</h3>
            {timeline.length === 0 ? <p className="text-[13px] text-slate-500">No events recorded.</p> : (
              <ol className="relative space-y-3 border-l border-slate-200 pl-4">
                {timeline.map((t, i) => (
                  <li key={i} className="relative">
                    <span className={`absolute -left-[21px] top-1.5 h-2 w-2 rounded-full ring-2 ring-white ${DOT[t.tone]}`} aria-hidden />
                    <p className="text-[13px] text-slate-800">{t.label}</p>
                    <p className="text-xs text-slate-500">{dateTime(new Date(t.at))}{t.detail ? ` · ${t.detail}` : ""}</p>
                  </li>
                ))}
              </ol>
            )}
            {data.logs.length >= 200 && <p className="mt-2 text-xs text-slate-500">Showing the first 200 log entries only.</p>}
          </section>
        </div>
      )}
    </Drawer>
  );
}
