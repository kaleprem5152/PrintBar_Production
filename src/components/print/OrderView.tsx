"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Icon, Logo } from "@/components/ui/Icon";
import type { PublicOrder } from "@/lib/server/orders";
import { usePrintProgress } from "@/lib/use-print-progress";
import { STAFF_CONTACT } from "@/lib/staff-contact";
import { JobTicket } from "./JobTicket";

type O = Omit<PublicOrder, "paidAt" | "expiresAt" | "completedAt"> & { paidAt: string | null; expiresAt: string | null; completedAt: string | null };

const FAIL_TEXT: Record<string, string> = {
  paper_out: "The kiosk is out of paper.",
  paper_jam: "The kiosk reported a paper jam.",
  offline: "The kiosk printer went offline.",
  error: "The printer reported an error.",
};

/** The order is with the printer (claimed by the kiosk agent, printing, or falling back). */
const PRINTING_STATUSES: string[] = ["queued", "processing", "printing", "fallback_pending", "fallback_printing"];
/** Nothing can happen to the order after these, so polling stops. */
const FINAL_STATUSES: string[] = ["completed", "refunded", "cancelled"];

export function OrderView({ orderId, token, isNew, embed }: { orderId: string; token: string; isNew: boolean; embed: boolean }) {
  const [o, setO] = useState<O | null>(null);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const [revealed, setRevealed] = useState(isNew ? 0 : 4);
  const lastStatus = useRef("");

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await fetch(`/api/orders/${orderId}?k=${encodeURIComponent(token)}`, { cache: "no-store" });
        if (!r.ok) throw new Error("Order not found");
        const j = (await r.json()) as O;
        if (!alive) return;
        setO(j);
        setErr("");
        lastStatus.current = j.status;
        // Stop only on states nothing can move on from. requires_manual_review can still
        // become completed (CUPS reconciliation), so keep polling it, just more slowly.
        if (!FINAL_STATUSES.includes(j.status)) {
          timer = setTimeout(
            tick,
            PRINTING_STATUSES.includes(j.status) ? 900 : j.status === "requires_manual_review" || j.status === "refund_pending" ? 8000 : 1800
          );
        }
      } catch {
        if (!alive) return;
        setErr("We couldn't load this order. Check your link or connection.");
        timer = setTimeout(tick, 4000);
      }
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [orderId, token]);

  useEffect(() => {
    if (!isNew || !o?.pin) return;
    if (revealed >= 4) return;
    const id = setTimeout(() => setRevealed((r) => r + 1), revealed === 0 ? 500 : 320);
    return () => clearTimeout(id);
  }, [isNew, o?.pin, revealed]);

  async function copy() {
    if (!o?.pin) return;
    try {
      await navigator.clipboard.writeText(o.pin);
    } catch {
      const t = document.createElement("textarea");
      t.value = o.pin;
      document.body.appendChild(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  // A job that finishes while the customer is watching first runs its bar to 100, then shows "ready".
  const { percent, filling } = usePrintProgress(o);
  const status = filling ? "printing" : (o?.status ?? "");
  const expired = o?.status === "paid" && o.expiresAt && new Date(o.expiresAt).getTime() < Date.now();

  return (
    <div className="min-h-svh bg-paper">
      {!embed && (
        <header>
          <div className="mx-auto flex h-16 max-w-xl items-center justify-between px-4">
            <Link href="/" aria-label="PrintBar home">
              <Logo />
            </Link>
            <Link href="/print" className="flex h-11 items-center gap-1.5 text-[14.5px] font-semibold text-ink">
              <Icon name="plus" size={17} strokeWidth={2.2} /> New print
            </Link>
          </div>
        </header>
      )}
      <main className={`mx-auto max-w-xl px-4 ${embed ? "pb-8 pt-4" : "pb-16 pt-2"}`}>
        {err && !o && (
          <div className="rounded-[22px] border border-line bg-white p-6 text-center">
            <Icon name="alert" size={28} className="mx-auto text-warn" />
            <p className="mt-3 font-semibold">{err}</p>
          </div>
        )}
        {!o && !err && <div className="h-72 animate-pulse rounded-[28px] bg-paper-2" />}

        {o && (
          <div className="space-y-4">
            <section className="overflow-hidden rounded-[28px] bg-ink text-paper" aria-label="Order status">
              <div className="px-6 pt-6">
                <Heading o={o} status={status} expired={!!expired} />
              </div>
              {o.pin && !expired ? (
                <div className="px-6 pb-6 pt-5">
                  <div className="flex gap-2.5" aria-live="polite" aria-label={`Your collection PIN is ${o.pin.split("").join(" ")}`}>
                    {o.pin.split("").map((d, i) => (
                      <div
                        key={i}
                        className={`flex h-[88px] flex-1 items-center justify-center rounded-2xl text-[52px] font-semibold tabular-nums transition-colors duration-300 ${
                          i < revealed ? "bg-paper text-ink" : "bg-paper/10 text-paper/40"
                        }`}
                      >
                        {i < revealed ? <span className="animate-pop">{d}</span> : "•"}
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={copy}
                    className="mt-4 flex h-[52px] w-full items-center justify-center gap-2 rounded-2xl border border-paper/25 text-[16px] font-semibold text-paper transition active:scale-[0.98]"
                  >
                    <Icon name={copied ? "check" : "copy"} size={18} />
                    {copied ? "Copied" : "Copy PIN"}
                  </button>
                </div>
              ) : PRINTING_STATUSES.includes(status) || ["pin_accepted", "failed", "requires_manual_review", "completed"].includes(status) ? (
                <PrintOutput o={o} status={status} percent={percent} />
              ) : (
                <div className="h-6" />
              )}
              <Steps o={o} status={status} percent={percent} />
            </section>

            {o.status === "failed" && (
              <Notice title={FAIL_TEXT[o.failureReason ?? "error"] ?? FAIL_TEXT.error}>
                Your job is saved and will resume from page {o.pagesPrinted + 1} when the kiosk is ready.
                <StaffContact />
              </Notice>
            )}
            {o.status === "requires_manual_review" && (
              <Notice title="Staff are checking your print">
                The kiosk couldn&apos;t confirm that it finished. Please don&apos;t print it again. Your payment is safe, and this page updates by itself.
                <StaffContact />
              </Notice>
            )}
            {expired && (
              <Notice title="Need these prints?">
                Collection PINs are valid for 24 hours. Please contact PrintBar support for help with this order.
                <StaffContact />
              </Notice>
            )}

            {o.refundStatus && o.refundStatus !== "NOT_REQUIRED" && (
              <Notice
                done={o.refundStatus === "REFUNDED"}
                title={
                  o.refundStatus === "REFUNDED"
                    ? "Refund completed via Cashfree"
                    : o.refundStatus === "REFUND_REQUIRES_REVIEW"
                      ? "Refund under review"
                      : "Refund in progress"
                }
              >
                {o.refundStatus === "REFUNDED"
                  ? `₹${o.refundedAmount || o.amount} has been returned to your original payment method.`
                  : o.refundStatus === "REFUND_REQUIRES_REVIEW"
                    ? "Our team is checking how many pages were printed, so you are refunded for the right number of unprinted pages."
                    : `₹${o.refundableAmount || o.amount} is being processed by Cashfree back to your account.`}
              </Notice>
            )}

            <JobTicket
              orderId={o.orderId}
              amountLabel={["pending_payment", "payment_pending", "payment_failed"].includes(o.status) ? "Amount to pay" : "Paid"}
              amount={o.amount}
              job={{
                documents: o.docs,
                totalPages: o.totalPages,
                copies: o.copies,
                sheets: o.physicalSheets,
                pagesPerSheet: o.pagesPerSheet,
                paperSize: o.paperSize,
                sides: o.sides,
                colorMode: o.colorMode,
              }}
            />

            {status === "completed" && (
              <>
                {!embed && (
                  <Link href="/print" className="flex h-[60px] items-center justify-center gap-2.5 rounded-2xl bg-ink text-[17px] font-semibold text-paper transition active:scale-[0.98]">
                    Print another file <Icon name="arrow" size={19} />
                  </Link>
                )}
                {o.filesDeleted && (
                  <p className="flex items-start gap-2.5 px-1 text-[14px] leading-relaxed text-mute">
                    <Icon name="shield" size={18} className="mt-0.5 shrink-0" />
                    Your document files have been deleted from PrintBar storage.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

const clock = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }) : "");
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function Heading({ o, status, expired }: { o: O; status: string; expired: boolean }) {
  const until = o.expiresAt
    ? new Date(o.expiresAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
    : "";
  const printing: [string, string] = ["Printing now", "Please wait at the kiosk until every sheet is out."];
  const map: Record<string, [string, string]> = {
    paid: ["Ready to print", `Enter this PIN at the PrintBar kiosk${until ? `. It works until ${until}` : ""}.`],
    pin_accepted: ["PIN accepted", "The kiosk is getting your job ready."],
    queued: ["PIN accepted", "The kiosk is getting your job ready."],
    failed: ["Printing is paused", "Your job and your payment are safe."],
    completed: ["Your prints are ready", `Collect ${plural(o.physicalSheets, "sheet")} from the output tray.`],
    requires_manual_review: ["We're checking your print", "Please ask a member of staff at the kiosk."],
    refund_pending: ["Your refund is on its way", "It goes back to your original payment method."],
    refunded: ["This order was refunded", "The money went back to your original payment method."],
    cancelled: ["This order was cancelled", "Nothing will be printed for it."],
    pending_payment: ["Waiting for your payment", "Your PIN appears here as soon as it is confirmed."],
    payment_pending: ["Waiting for your payment", "Your PIN appears here as soon as it is confirmed."],
    payment_failed: ["Your payment didn't go through", "Go back and try again. Your PIN appears after payment."],
  };
  const [title, sub] = expired ? ["This PIN has expired", "It was valid for 24 hours."] : (map[status] ?? (PRINTING_STATUSES.includes(status) ? printing : map.paid));
  return (
    <div role="status">
      <h1 className="text-[32px] font-semibold leading-[1.1] tracking-tight">{title}</h1>
      <p className="mt-2 text-[15.5px] leading-relaxed text-paper/70">{sub}</p>
    </div>
  );
}

/** The printer's slot with the customer's page coming out of it as far as the print has got. */
function PrintOutput({ o, status, percent }: { o: O; status: string; percent: number }) {
  const done = status === "completed";
  const stopped = status === "failed" || status === "requires_manual_review";
  const running = status === "printing" || status === "fallback_printing";
  const shown = Math.floor(percent);
  return (
    <div className="pt-6">
      <div className="relative mx-6 h-[150px] overflow-hidden" aria-hidden="true">
        <div className="absolute inset-x-0 top-0 z-10 h-4 rounded-full bg-[#2b2f38] shadow-[0_6px_10px_rgba(0,0,0,0.45)]">
          <div className="absolute inset-x-5 top-[7px] h-[3px] rounded-full bg-black" />
        </div>
        <div
          className="absolute left-1/2 top-3 h-[190px] w-[170px] -translate-x-1/2 rounded-b-[4px] bg-white px-5 pb-4 transition-transform duration-200 ease-linear"
          style={{ transform: `translateY(${1.28 * percent - 184}px)` }}
        >
          <div className="flex h-full flex-col justify-end gap-[9px]">
            {["w-full", "w-11/12", "w-full", "w-4/5"].map((w, i) => (
              <span key={i} className={`h-[5px] rounded-full bg-ink/15 ${w}`} />
            ))}
            <span className="mt-1 truncate text-[12px] font-semibold text-ink">{o.currentDocument ?? o.docs[0]?.name}</span>
          </div>
        </div>
        {done && (
          <span className="absolute left-1/2 top-[34px] flex h-14 w-14 -translate-x-1/2 animate-pop items-center justify-center rounded-full bg-ok text-white">
            <Icon name="check" size={30} strokeWidth={2.8} />
          </span>
        )}
      </div>
      {!done && (
        <div className="px-6 pt-5">
          <div className="flex items-end justify-between gap-4">
            <p className="text-[56px] font-semibold leading-[0.8] tabular-nums tracking-tighter">
              {shown}
              <span className="ml-0.5 text-[28px] text-paper/60">%</span>
            </p>
            <p className="text-right text-[14.5px] tabular-nums text-paper/70">
              {o.pagesPrinted > 0 && (o.pagesPrinted < o.totalPages || o.status === "completed") ? `${o.pagesPrinted} of ${plural(o.totalPages, "page")} printed` : `${plural(o.totalPages, "page")} to print`}
            </p>
          </div>
          <div className="mt-5 h-2.5 overflow-hidden rounded-full bg-paper/15" role="progressbar" aria-label="Print progress" aria-valuenow={shown} aria-valuemin={0} aria-valuemax={100}>
            <div
              className={`h-full rounded-full transition-[width] duration-200 ease-linear ${stopped ? "bg-warn" : "bg-signal"} ${running && percent < 100 ? "bar-moving" : ""}`}
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
      )}
      <div className="h-6" />
    </div>
  );
}

const STAGES = ["Paid", "At kiosk", "Printing", "Ready"];

/** Payment to collection in one line, with the times we know. */
function Steps({ o, status, percent }: { o: O; status: string; percent: number }) {
  if (["cancelled", "refunded", "refund_pending"].includes(status)) return null;
  const stopped = status === "failed" || status === "requires_manual_review";
  const current = ["pending_payment", "payment_pending", "payment_failed"].includes(status)
    ? 0
    : status === "paid"
      ? 1
      : status === "completed"
        ? STAGES.length
        : 2;
  const times = [clock(o.paidAt), "", "", status === "completed" ? clock(o.completedAt) : ""];
  return (
    <ol className="grid grid-cols-4 border-t border-paper/10 bg-ink-2 px-2 pb-4 pt-5" aria-label="Order steps">
      {STAGES.map((label, i) => {
        const done = i < current;
        const now = i === current;
        // The line into a step fills once the step before it is done; the last one follows the print.
        const fill = i === 3 && current === 2 ? percent : i <= current ? 100 : 0;
        return (
          <li key={label} className="relative flex flex-col items-center text-center" aria-current={now ? "step" : undefined}>
            {i > 0 && (
              <span className="absolute right-[calc(50%+18px)] top-[12px] h-[3px] w-[calc(100%-36px)] overflow-hidden rounded-full bg-paper/15">
                <span className={`block h-full transition-[width] duration-200 ease-linear ${stopped && i > current ? "bg-warn" : "bg-signal"}`} style={{ width: `${fill}%` }} />
              </span>
            )}
            <span
              className={`flex h-[27px] w-[27px] items-center justify-center rounded-full text-[13px] font-semibold tabular-nums ${
                done ? "bg-signal text-ink" : now ? (stopped ? "bg-warn text-ink" : "bg-paper text-ink") : "bg-paper/15 text-paper/70"
              }`}
            >
              {done ? <Icon name="check" size={15} strokeWidth={3} /> : now && stopped ? "!" : i + 1}
            </span>
            <span className={`mt-2 text-[13px] leading-tight ${done || now ? "font-semibold text-paper" : "text-paper/65"}`}>{label}</span>
            <span className="mt-0.5 min-h-[16px] text-[12px] tabular-nums text-paper/65">{times[i]}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Call or email staff, inside a notice about a problem. */
function StaffContact() {
  const link = "flex min-h-11 items-center gap-2.5 break-all font-semibold text-ink underline-offset-4 hover:underline";
  return (
    <div className="mt-3 border-t border-line pt-1.5">
      <a href={`tel:+91${STAFF_CONTACT.phone}`} className={link}>
        <Icon name="phone" size={18} className="shrink-0" /> {STAFF_CONTACT.phone}
      </a>
      <a href={`mailto:${STAFF_CONTACT.email}`} className={link}>
        <Icon name="mail" size={18} className="shrink-0" /> {STAFF_CONTACT.email}
      </a>
    </div>
  );
}

function Notice({ title, done, children }: { title: string; done?: boolean; children: React.ReactNode }) {
  return (
    <section className="flex gap-3.5 rounded-[22px] border border-line bg-white p-5" role="status">
      <Icon name={done ? "check" : "alert"} size={22} strokeWidth={2} className={`mt-0.5 shrink-0 ${done ? "text-ok" : "text-warn"}`} />
      <div>
        <h2 className="text-[16px] font-semibold">{title}</h2>
        <div className="mt-1 text-[14.5px] leading-relaxed text-ink/75">{children}</div>
      </div>
    </section>
  );
}
