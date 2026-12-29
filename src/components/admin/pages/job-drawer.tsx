"use client";

import { useMemo, useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, inr, relTime } from "@/lib/format";
import { JobBadge, ModeText, PayBadge, pagesText, paymentBadge, RefundBadge, type Row } from "../domain";
import { Badge, Button, Drawer, ErrorState, Field, Icon, Input, KV, MoreDetails, Notice, Skeleton, Textarea, useUi } from "../ui";
import { failureText, isManualReviewJob, toMs } from "../logic";

type TimelineItem = { at: number; label: string; detail?: string; tone: "good" | "bad" | "warn" | "info" | "neutral"; kind: string };

function buildTimeline(data: Row): TimelineItem[] {
  const items: TimelineItem[] = [];
  const add = (at: unknown, kind: string, label: string, tone: TimelineItem["tone"], detail?: string) => {
    const t = toMs(at as string);
    if (t !== null) items.push({ at: t, kind, label, tone, detail });
  };
  add(data.job.createdAt, "job", "Order started", "neutral");
  if (data.payment) {
    add(data.payment.createdAt, "payment", "Payment opened", "neutral", data.payment.orderId);
    add(data.payment.paidAt, "payment", "Customer paid", "good", data.payment.method ? `by ${String(data.payment.method).toUpperCase()}` : undefined);
    add(data.payment.reconciledAt, "payment", "Payment checked with Cashfree", "info");
    if (data.payment.status === "failed") add(data.payment.createdAt, "payment", "Payment failed", "bad", data.payment.failureReason ?? undefined);
  }
  for (const a of data.attempts as Row[]) {
    add(a.startedAt, "attempt", `Printing started${a.attemptNo > 1 ? ` (try ${a.attemptNo})` : ""}`, "info", `${a.printerId ?? "no printer"}${a.cupsJobId ? ` · CUPS ${a.cupsJobId}` : ""}`);
    if (a.endedAt) add(a.endedAt, "attempt", `${a.status === "succeeded" ? "Printing finished" : a.status === "failed" ? "Printing failed" : a.status === "partial" ? "Only some pages printed" : `Printing ${a.status}`}${a.attemptNo > 1 ? ` (try ${a.attemptNo})` : ""}`, a.status === "succeeded" ? "good" : a.status === "failed" ? "bad" : "warn", `${a.pagesPrinted} pages printed${a.error ? ` · ${a.error}` : ""}`);
  }
  for (const r of data.refunds as Row[]) {
    add(r.createdAt, "refund", "Refund started", "warn", `${inr(r.amountPaise)}, ${r.refundRef}, by ${r.initiatedBy ?? "unknown"}`);
    if (r.status === "success") add(r.updatedAt ?? r.createdAt, "refund", "Money returned to the customer", "good", r.refundRef);
    if (r.status === "failed") add(r.updatedAt ?? r.createdAt, "refund", "Refund failed", "bad", r.gatewayMessage ?? r.refundRef);
  }
  for (const l of data.logs as Row[]) add(l.createdAt, "log", l.message, l.level === "error" ? "bad" : l.level === "warn" ? "warn" : "neutral");
  return items.sort((a, b) => a.at - b.at);
}

const DOT = { good: "bg-ok", bad: "bg-bad", warn: "bg-warn", info: "bg-ink", neutral: "bg-ink/30" };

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

  const [resolution, setResolution] = useState<"" | "printed" | "not_printed">("");
  const [note, setNote] = useState("");
  const [resolveError, setResolveError] = useState<string | null>(null);

  const act = async (action: string, extra: Row = {}, onError?: (m: string) => void): Promise<boolean> => {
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
      onError?.((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const close = () => { setFindings(null); setRefundOpen(false); setReason(""); setResolution(""); setNote(""); setResolveError(null); onClose(); };
  const job = data?.job;
  const inReview = isManualReviewJob(job);
  const noteOk = note.trim().length >= 10;
  // Server rule: "printed" is blocked while any non-failed refund exists. Mirrors it so the option is disabled up front.
  const printedBlocked = ((data?.refunds ?? []) as Row[]).some((r) => !["failed", "REFUND_FAILED"].includes(String(r.status)));
  const total = job ? job.pages * job.copies : 0;
  const reasonOk = reason.trim().length >= 5;

  const h3 = "mb-3 text-[19px] font-semibold tracking-tight text-ink";
  const canRefund = !!data?.refund.ok && can("refunds.manage");
  const choose = (v: "printed" | "not_printed") => {
    setResolution(v);
    // A ready note the person can change; the server needs a reason for the history.
    if (!note.trim() || note === NOTES.printed || note === NOTES.not_printed) setNote(NOTES[v]);
  };

  return (
    <Drawer open={!!id} onClose={close} title={job ? <>{pagesText(total)}, <ModeText mode={job.colorMode} /></> : "Order"}
      subtitle={job && <p className="text-[15px] text-mute">Order {job.id}, {dateTime(job.createdAt)}</p>}>
      {error && !data ? <ErrorState error={error} retry={reload} /> : loading || !job ? (
        <div className="space-y-3"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-32" /><Skeleton className="h-32" /></div>
      ) : (
        <div className="space-y-8 pb-6">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 rounded-[22px] bg-paper p-5">
            <div><p className="text-[15px] text-ink/70">{job.paymentStatus === "pending" ? "Price" : "Customer paid"}</p><p className="mt-1 text-[40px] font-semibold leading-none tracking-tight tabular">{inr(job.amountPaise)}</p></div>
            <div className="flex flex-col items-start gap-1.5 sm:items-end"><JobBadge job={job} /><PayBadge s={data.payment ? paymentBadge(data.payment) : job.paymentStatus} /></div>
          </div>

          {job.errorMessage && !inReview && <Notice tone="bad" title="What went wrong">{failureText(job.errorMessage)}</Notice>}

          {inReview && (
            <section aria-label="Did it print?" className="rounded-[22px] bg-warn-soft p-5">
              <h3 className="text-[19px] font-semibold tracking-tight text-ink">Did this order print?</h3>
              <p className="mt-1 text-[15px] leading-relaxed text-ink/75">The kiosk is not sure. Look in the tray or ask the customer, then choose. It will not print again on its own.</p>
              {!can("jobs.manage") ? <p className="mt-3 text-[15px] text-ink/75">Your account cannot answer this. Ask an admin.</p> : (
                <>
                  <div role="group" aria-label="Answer" className="mt-4 grid gap-2 sm:grid-cols-2">
                    <Button variant={resolution === "printed" ? "primary" : "secondary"} aria-pressed={resolution === "printed"} disabled={printedBlocked} icon="check" onClick={() => choose("printed")}>It printed</Button>
                    <Button variant={resolution === "not_printed" ? "primary" : "secondary"} aria-pressed={resolution === "not_printed"} icon="x" onClick={() => choose("not_printed")}>It did not print</Button>
                  </div>
                  {printedBlocked && <p className="mt-2 text-[14px] text-ink/70">&quot;It printed&quot; is locked because money is already being returned for this order.</p>}
                  {resolution && (
                    <div className="mt-4 space-y-3">
                      <Field label="Note for the history" error={!noteOk ? "Write at least 10 letters" : undefined}><Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} /></Field>
                      {resolveError && <p role="alert" className="text-[15px] text-bad">{resolveError}</p>}
                      <Button variant="primary" loading={busy === "resolve_review"} disabled={!noteOk} onClick={async () => {
                        const printed = resolution === "printed";
                        const ok = await confirm({
                          title: printed ? "Save as printed?" : "Save as not printed?",
                          message: printed ? "The order is finished and no money is returned. You cannot change this later." : "You can then return the money to the customer. You cannot change this later.",
                          confirmLabel: printed ? "Yes, it printed" : "Yes, it did not print", tone: "danger",
                        });
                        if (!ok) return;
                        setResolveError(null);
                        if (await act("resolve_review", { resolution, note: note.trim() }, setResolveError)) { setResolution(""); setNote(""); }
                      }}>Save answer</Button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          <section aria-label="What you can do">
            <h3 className={h3}>What you can do</h3>
            <div className="flex flex-wrap gap-2">
              <Button variant={canRefund && !refundOpen ? "primary" : "secondary"} icon="undo" disabled={!canRefund} aria-expanded={refundOpen}
                onClick={() => { setAmount((data.refund.eligiblePaise / 100).toFixed(2)); setReason("Print failed: refund for unprinted pages"); setRefundOpen((o) => !o); }}>Return the money</Button>
              <Button icon="ban" disabled={!data.cancel.ok || !can("jobs.manage")} loading={busy === "cancel"}
                onClick={async () => { if (await confirm({ title: "Cancel this order?", message: "It will not print. If the customer has paid, you can then return the money.", confirmLabel: "Cancel order", tone: "danger" })) void act("cancel"); }}>Cancel order</Button>
              <Button icon="refresh" disabled={!can("jobs.manage")} loading={busy === "reconcile"}
                onClick={async () => { if (await confirm({ title: "Check this order again?", message: "PrintBar compares the print and payment records and fixes what is safe to fix. You see the result here.", confirmLabel: "Check again", tone: "primary" })) void act("reconcile"); }}>Check again</Button>
            </div>
            <ul className="mt-3 space-y-1 text-[14.5px] text-mute">
              {!data.refund.ok && data.refund.blockers?.[0] && <li>Money cannot be returned: {lower(data.refund.blockers[0])}.</li>}
              {data.refund.ok && !can("refunds.manage") && <li>Your account cannot return money. Ask an admin.</li>}
              {!data.cancel.ok && data.cancel.reason && <li>Cannot cancel: {lower(data.cancel.reason)}.</li>}
            </ul>

            {refundOpen && data.refund.ok && (
              <div className="mt-5 space-y-4 rounded-[22px] border border-line p-5">
                <h4 className="text-[17px] font-semibold text-ink">Return money to the customer</h4>
                <p className="text-[15px] leading-relaxed text-ink/75">
                  The customer paid {inr(data.refund.paidPaise)}. {data.refund.printedPages} of {data.refund.totalPages} pages printed, so you can return up to <b className="font-semibold text-ink">{inr(data.refund.eligiblePaise)}</b>.
                </p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="How much (₹)"><Input type="number" inputMode="decimal" step="0.01" min="1" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
                  <Field label="Why" error={reason && !reasonOk ? "Write at least 5 letters" : undefined}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} /></Field>
                </div>
                {!data.gateway && <Notice tone="warn" title="Cashfree is not connected">The refund is only written down. No money moves until Cashfree is connected.</Notice>}
                <Button variant="primary" loading={busy === "refund"} disabled={!reasonOk} onClick={async () => {
                  const paise = Math.round(Number(amount) * 100);
                  if (!(paise >= 100)) return toast("error", "Enter at least ₹1");
                  if (paise > data.refund.eligiblePaise) return toast("error", `You can return at most ${inr(data.refund.eligiblePaise)}`);
                  if (await confirm({ title: `Return ${inr(paise)}?`, message: "The money goes back to the customer through Cashfree. You cannot take it back.", confirmLabel: `Return ${inr(paise)}`, tone: "danger" })) {
                    if (await act("refund", { amountPaise: paise, reason: reason.trim() })) setRefundOpen(false);
                  }
                }}>Return the money</Button>
              </div>
            )}

            {findings && (
              <div className="mt-5 rounded-[22px] bg-paper p-5">
                <h4 className="mb-2 text-[17px] font-semibold text-ink">Result of the check</h4>
                <ul className="space-y-2 text-[15px]">{findings.map((f, i) => <li key={i} className="flex gap-3"><Badge tone={f.level === "ok" ? "good" : f.level === "warn" ? "warn" : "info"}>{f.level === "ok" ? "Fine" : f.level === "warn" ? "Look" : f.level === "fixed" ? "Fixed" : "Note"}</Badge><span className="min-w-0 text-ink/80">{f.text}</span></li>)}</ul>
              </div>
            )}
          </section>

          <section aria-label="Order details">
            <h3 className={h3}>Order details</h3>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
              <KV label="File">{job.fileName}</KV>
              <KV label="Pages printed">{job.pagesPrinted} of {total}</KV>
              <KV label="Copies">{job.copies}</KV>
              <KV label="Sides">{job.sided === "double" ? "Both sides" : "One side"}{job.pagesPerSheet > 1 ? `, ${job.pagesPerSheet} pages on each` : ""}</KV>
              {data.payment && <KV label="Paid by">{data.payment.method ? String(data.payment.method).toUpperCase() : "Not recorded"}</KV>}
              {data.payment && <KV label="Paid on">{data.payment.paidAt ? dateTime(data.payment.paidAt) : "Not paid"}</KV>}
            </dl>
            <p className="mt-4 flex gap-2 text-[14.5px] leading-relaxed text-mute"><Icon name="lock" className="mt-0.5 h-[17px] w-[17px]" />
              {data.documentPolicy.deleted ? "The customer's file has been deleted. Nobody can open it." : `Nobody can open the customer's file. It is deleted ${data.documentPolicy.deleteAfterMin} minutes after printing.`}
            </p>
          </section>

          {data.refunds.length > 0 && (
            <section aria-label="Money returned">
              <h3 className={h3}>Money returned</h3>
              <ul className="divide-y divide-line/70">
                {data.refunds.map((r: Row) => (
                  <li key={r.key} className="py-3 text-[15px] first:pt-0">
                    <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-[17px] font-semibold tabular">{inr(r.amountPaise)}</span><RefundBadge s={r.status} /></div>
                    <p className="mt-0.5 text-ink/70">{r.reason}</p>
                    <p className="text-[14px] text-mute">{r.refundRef}, by {r.initiatedBy ?? "unknown"}, {relTime(r.createdAt)}{r.gatewayMessage ? `. Cashfree says: ${r.gatewayMessage}` : ""}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section aria-label="What happened">
            <h3 className={h3}>What happened</h3>
            {timeline.length === 0 ? <p className="text-[15px] text-mute">Nothing recorded yet.</p> : (
              <ol className="relative ml-1.5 space-y-4 border-l-2 border-line pl-5">
                {timeline.map((t, i) => (
                  <li key={i} className="relative">
                    <span className={`absolute -left-[27px] top-1.5 h-3 w-3 rounded-full ring-4 ring-white ${DOT[t.tone]}`} aria-hidden />
                    <p className="break-words text-[15.5px] font-medium text-ink">{t.label}</p>
                    <p className="break-words text-[14px] text-mute">{dateTime(new Date(t.at))}{t.detail ? `, ${t.detail}` : ""}</p>
                  </li>
                ))}
              </ol>
            )}
            {data.logs.length >= 200 && <p className="mt-2 text-[14px] text-mute">Only the first 200 entries are shown.</p>}
          </section>

          <MoreDetails>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
              <KV label="Customer code" mono>{job.customerRef}</KV>
              <KV label="Kiosk">{job.kioskId ?? "Not known"}</KV>
              <KV label="Printer">{job.printerId ?? "Not chosen yet"}</KV>
              {job.errorCode && <KV label="Problem code" mono>{job.errorCode}</KV>}
              {data.payment && <>
                <KV label="Cashfree order" mono>{data.payment.orderId}</KV>
                <KV label="Cashfree payment" mono>{data.payment.transactionId ?? "Not recorded"}</KV>
                <KV label="Cashfree fee">{inr(data.payment.feePaise)}</KV>
                <KV label="Last checked with Cashfree">{data.payment.reconciledAt ? dateTime(data.payment.reconciledAt) : "Never"}</KV>
                {data.payment.failureReason && <KV label="Payment problem">{data.payment.failureReason}</KV>}
              </>}
            </dl>
            {!data.payment && <p className="mt-3 text-[14.5px] text-mute">{can("payments.view") ? "There is no payment record for this order." : "Your account cannot see payment details."}</p>}
            {data.attempts.length > 0 && (
              <ul className="mt-5 divide-y divide-line/70 border-t border-line/70">
                {data.attempts.map((a: Row) => (
                  <li key={a.id} className="py-3 text-[14.5px]">
                    <p className="font-medium text-ink">Print try {a.attemptNo} on {a.printerId ?? "no printer"}: {String(a.status).replace(/_/g, " ")}</p>
                    <p className="text-mute">{pagesText(a.pagesPrinted)} printed, printer job {a.cupsJobId ?? "none"}, {dateTime(a.startedAt)}{a.endedAt ? ` to ${dateTime(a.endedAt)}` : ", still running"}</p>
                    {a.error && <p className="text-bad">{a.error}</p>}
                  </li>
                ))}
              </ul>
            )}
          </MoreDetails>
        </div>
      )}
    </Drawer>
  );
}

const NOTES = { printed: "Checked by hand: the pages came out.", not_printed: "Checked by hand: the pages did not come out." };
/** Server reasons start with a capital; they follow a colon here. */
const lower = (t: string) => t.charAt(0).toLowerCase() + t.slice(1).replace(/\.$/, "");
