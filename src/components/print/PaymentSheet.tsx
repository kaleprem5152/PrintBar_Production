"use client";

/**
 * PrintBar payment sheet.
 *
 * Money rules (see docs/PAYMENT_FLOW.md):
 *  - Prices, page counts and the amount come from the server (GET /api/payments/status).
 *  - The browser never decides that a payment succeeded. Success is shown only when the
 *    server reports state "success" (signed webhook or server-side Cashfree verification).
 *  - A closed checkout, a redirect or a client-side result is never proof either way.
 *  - Retry re-uses the existing gateway order/session (server side); it never starts a
 *    second payment while the first may still complete.
 *
 * Browser integration (hosted checkout modal): https://www.cashfree.com/docs/payments/online/web/redirect
 * Direct UPI app / QR (optional, server-enabled): https://www.cashfree.com/docs/api-reference/payments/latest/payments/order-pay
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { rupees } from "@/lib/config";
import { PaymentSummary, type PaymentQuote } from "./PaymentSummary";

type UiState = "pending" | "success" | "failed" | "cancelled" | "expired" | "refunded";

type PayStatus = {
  state: UiState;
  amount: number;
  quote: PaymentQuote;
  session: { status: string; expiresAt: string | null } | null;
  gatewayPaymentStatus: string;
  gatewayUnreachable: boolean;
  upiDirect: boolean;
};

type Session = {
  sessionId: string;
  env: "sandbox" | "production";
  checkoutUrl?: string;
  expiresAt?: string;
  isSimulation: boolean;
};

type Busy = null | "starting" | "checkout" | "upi" | "checking";

type CashfreeCtor = (o: { mode: "sandbox" | "production" }) => {
  checkout: (o: { paymentSessionId: string; redirectTarget: string }) => Promise<unknown>;
};

const POLL_MS = 3000;
const GATEWAY_CHECK_EVERY = 3; // every 3rd poll (9 s) also asks Cashfree through our server

function loadCashfreeSdk(): Promise<CashfreeCtor | null> {
  return new Promise((resolve) => {
    const w = window as unknown as { Cashfree?: CashfreeCtor };
    if (w.Cashfree) return resolve(w.Cashfree);
    const existing = document.querySelector('script[src*="cashfree.js"]') as HTMLScriptElement | null;
    const done = () => resolve(w.Cashfree ?? null);
    if (existing) {
      existing.addEventListener("load", done);
      existing.addEventListener("error", () => resolve(null));
      return;
    }
    const script = document.createElement("script");
    script.src = "https://sdk.cashfree.com/js/v3/cashfree.js";
    script.async = true;
    script.onload = done;
    script.onerror = () => resolve(null);
    document.body.appendChild(script);
  });
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

const UPI_APPS: { key: string; label: string }[] = [
  { key: "gpay", label: "Google Pay" },
  { key: "phonepe", label: "PhonePe" },
  { key: "paytm", label: "Paytm" },
  { key: "bhim", label: "BHIM" },
  { key: "default", label: "Other UPI app" },
];

export function PaymentSheet({
  order,
  onClose,
  onPaid,
}: {
  order: { orderId: string; token: string; amount: number };
  onClose: () => void;
  onPaid: () => void;
}) {
  const [status, setStatus] = useState<PayStatus | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState("");
  const [attempted, setAttempted] = useState(false); // the customer started paying at least once
  const [session, setSession] = useState<Session | null>(null);
  const [qrImage, setQrImage] = useState<string | null>(null);
  const [intentLinks, setIntentLinks] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const [isMobile] = useState(() => typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));

  const dialogRef = useRef<HTMLDivElement>(null);
  const attemptedRef = useRef(false);
  const expiryRef = useRef(0);
  const settledRef = useRef(false);
  const onPaidRef = useRef(onPaid);
  const closeRef = useRef(onClose);
  useEffect(() => {
    onPaidRef.current = onPaid;
    closeRef.current = onClose;
  });

  const state: UiState = status?.state ?? "pending";
  const terminal = state !== "pending" && state !== "failed";
  const amount = status?.amount ?? order.amount;

  // Local-state poll; `gateway` also asks Cashfree (server-throttled).
  const poll = useCallback(
    async (gateway: boolean) => {
      try {
        // Token in a header, not the URL (URLs end up in logs and Referer).
        const q = new URLSearchParams({ orderId: order.orderId });
        if (gateway) q.set("refresh", "1");
        const res = await fetch(`/api/payments/status?${q.toString()}`, {
          cache: "no-store",
          headers: { Authorization: `Bearer ${order.token}` },
        });
        if (!res.ok) return null;
        const data = (await res.json()) as PayStatus;
        setStatus(data);
        if (data.state === "success" && !settledRef.current) {
          settledRef.current = true;
          onPaidRef.current();
        }
        return data;
      } catch {
        return null; // offline: keep polling, show nothing false
      }
    },
    [order.orderId, order.token],
  );

  // Live polling until the order reaches a final state.
  useEffect(() => {
    let stop = false;
    let n = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stop) return;
      n += 1;
      const pastExpiry = expiryRef.current > 0 && Date.now() > expiryRef.current;
      const data = await poll((attemptedRef.current || pastExpiry) && n % GATEWAY_CHECK_EVERY === 0);
      if (stop || (data && data.state !== "pending" && data.state !== "failed")) return;
      timer = setTimeout(tick, POLL_MS);
    };
    void tick();
    const onVisible = () => {
      if (document.visibilityState === "visible") void poll(attemptedRef.current); // back from a UPI app
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll]);

  // Countdown ticker + page chrome (scroll lock, focus, Escape).
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const opener = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    void loadCashfreeSdk();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      clearInterval(id);
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, []);

  const expiresAt = status?.session?.expiresAt || session?.expiresAt || "";
  const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const remaining = Number.isFinite(expMs) ? Math.max(0, Math.floor((expMs - now) / 1000)) : null;

  // Once the shown countdown reaches zero the poll loop asks the server (and Cashfree) for the real state.
  useEffect(() => {
    expiryRef.current = Number.isFinite(expMs) ? expMs : 0;
  }, [expMs]);

  function markAttempted() {
    attemptedRef.current = true;
    setAttempted(true);
  }

  /** Create or REUSE the gateway session on the server. Returns null when the flow ended (message set). */
  async function startSession(): Promise<Session | null> {
    setMessage("");
    const res = await fetch("/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: order.orderId, token: order.token }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.paid) {
      await poll(true);
      return null;
    }
    if (res.status === 202 || data.confirming) {
      markAttempted();
      setMessage(data.error ?? "");
      await poll(true);
      return null;
    }
    if (res.status === 410 || data.state === "expired") {
      await poll(true);
      setMessage(data.error ?? "This payment session has expired.");
      return null;
    }
    if (!res.ok) throw new Error(data.error ?? "Could not start payment. Please try again.");
    const s: Session = {
      sessionId: data.sessionId,
      env: data.env === "production" ? "production" : "sandbox",
      checkoutUrl: data.checkoutUrl,
      expiresAt: data.expiresAt || undefined,
      isSimulation: !!data.isSimulation,
    };
    setSession(s);
    return s;
  }

  async function verifyOnce() {
    try {
      await fetch("/api/payments/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.orderId, token: order.token }),
      });
    } catch {
      /* the poll below decides */
    }
    await poll(true);
  }

  async function payWithCheckout() {
    setBusy("starting");
    try {
      const s = await startSession();
      if (!s) return;
      if (s.isSimulation) {
        // Development only: the server accepts this solely when simulation is enabled there.
        await verifyOnce();
        return;
      }
      const Cashfree = await loadCashfreeSdk();
      if (!Cashfree) {
        if (s.checkoutUrl) {
          markAttempted();
          window.location.href = s.checkoutUrl;
          return;
        }
        throw new Error("Secure checkout could not load. Check your connection and try again.");
      }
      setBusy("checkout");
      markAttempted();
      try {
        await Cashfree({ mode: s.env }).checkout({ paymentSessionId: s.sessionId, redirectTarget: "_modal" });
      } catch {
        /* closing the window is not a failure; the server tells us the truth */
      }
      setBusy("checking");
      await verifyOnce();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not start payment. Please try again.");
    } finally {
      setBusy(null);
    }
  }

  async function startUpi(channel: "link" | "qrcode") {
    setBusy("upi");
    try {
      const s = await startSession();
      if (!s) return;
      const res = await fetch("/api/payments/upi-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.orderId, token: order.token, channel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(data.error ?? "Could not start UPI payment.");
        return;
      }
      if (channel === "qrcode") setQrImage(data.qrImage ?? null);
      else setIntentLinks(data.intentLinks ?? {});
      markAttempted();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not start UPI payment.");
    } finally {
      setBusy(null);
    }
  }

  async function checkStatus() {
    setBusy("checking");
    setMessage("");
    const data = await poll(true);
    setBusy(null);
    if (!data) setMessage("Could not reach PrintBar. Check your connection and try again. If money was deducted, do not pay again.");
    else if (data.state === "pending" || data.state === "failed") setMessage("Not confirmed yet. We will keep checking automatically.");
  }

  const gwPending = status?.gatewayPaymentStatus === "PENDING";
  const checking = state === "pending" && attempted && busy === null;
  const canPay = state === "pending" || state === "failed";
  const links = UPI_APPS.filter((a) => intentLinks[a.key]);
  const closeDisabled = busy === "checkout";

  const busyText: Record<Exclude<Busy, null>, string> = {
    starting: "Preparing your secure payment…",
    checkout: "Complete the payment in the Cashfree window.",
    upi: "Preparing UPI…",
    checking: "Checking your payment…",
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pay-title"
        className="flex max-h-[94svh] w-full max-w-lg animate-fade-up flex-col overflow-hidden rounded-t-[28px] bg-paper shadow-2xl outline-none sm:rounded-[28px]"
      >
        <div className="flex items-center justify-between px-5 pb-1 pt-5">
          <h2 id="pay-title" className="text-[24px] font-semibold tracking-tight text-ink">
            {state === "success" ? "Payment received" : "Pay for your print"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={closeDisabled}
            aria-label="Close payment"
            className="flex h-11 w-11 items-center justify-center rounded-full border border-line bg-white/70 text-ink/80 transition hover:bg-white active:scale-95 disabled:opacity-40"
          >
            <Icon name="x" size={18} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 pb-5 pt-3">
          <PaymentSummary orderId={order.orderId} amount={amount} quote={status?.quote ?? null} />

          {/* Live status region: every state below is real server state. */}
          <div aria-live="polite" className="space-y-3">
            {state === "success" && (
              <Banner tone="ok" icon="check" title="Payment confirmed">
                Taking you to your collection PIN…
              </Banner>
            )}
            {state === "refunded" && (
              <Banner tone="info" icon="refresh" title="This order has been refunded">
                The refund goes back to your original payment method.
              </Banner>
            )}
            {state === "cancelled" && (
              <Banner tone="bad" icon="ban" title="This order was cancelled">
                No payment is needed. Go back to start a new print.
              </Banner>
            )}
            {state === "expired" && (
              <Banner tone="bad" icon="clock" title="Payment session expired">
                Nothing was charged for this session. Go back and place the order again. If money was deducted, it is checked automatically and refunded if needed.
              </Banner>
            )}
            {state === "failed" && (
              <Banner tone="bad" icon="alert" title="That payment attempt did not go through">
                You can try again below. We re-use the same order, so you will not be charged twice for it.
              </Banner>
            )}
            {checking && (
              <Banner tone="warn" icon="clock" title="We are checking your payment">
                {gwPending
                  ? "Your bank is still confirming this payment. "
                  : "If you completed the payment, confirmation can take a minute. "}
                <strong>Do not pay again.</strong> This screen updates by itself, and your order is safe.
              </Banner>
            )}
            {status?.gatewayUnreachable && state === "pending" && (
              <Banner tone="warn" icon="wifi" title="Payment gateway is slow to respond">
                We could not reach the payment gateway just now. We keep retrying. If money was deducted, do not pay again.
              </Banner>
            )}
            {message && (
              <p role="status" className="rounded-xl bg-paper-2 px-3.5 py-2.5 text-[13px] text-ink/80">
                {message}
              </p>
            )}
            {busy && (
              <div className="flex items-center gap-3 rounded-xl border border-line bg-white px-3.5 py-3 text-[13.5px] text-ink">
                <span className="h-5 w-5 animate-spin-slow rounded-full border-2 border-ink/15 border-t-signal" aria-hidden="true" />
                {busyText[busy]}
              </div>
            )}
          </div>

          {canPay && (
            <div className="space-y-3 empty:hidden">
              {remaining !== null && state === "pending" && (
                <p className="flex items-center gap-2 text-[13px] text-ink/80">
                  <Icon name="clock" size={16} className="text-mute" />
                  <span>Session valid for</span>
                  <span role="timer" className="font-semibold tabular-nums">{fmt(remaining)}</span>
                </p>
              )}

              {status?.upiDirect && isMobile && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => startUpi("link")}
                    disabled={busy !== null}
                    className="flex h-14 w-full items-center justify-center gap-2 rounded-full bg-ink text-[16px] font-semibold text-paper shadow-md transition hover:bg-ink-2 active:scale-[0.98] disabled:opacity-50"
                  >
                    <Icon name="phone" size={18} />
                    Pay with a UPI app
                  </button>
                  {links.length > 0 && (
                    <ul className="grid grid-cols-2 gap-2" aria-label="Choose your UPI app">
                      {links.map((a) => (
                        <li key={a.key}>
                          <a
                            href={intentLinks[a.key]}
                            onClick={markAttempted}
                            className="flex h-12 items-center justify-center rounded-2xl border border-line bg-white text-[14px] font-semibold text-ink active:scale-[0.98]"
                          >
                            {a.label}
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {status?.upiDirect && !isMobile && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => startUpi("qrcode")}
                    disabled={busy !== null}
                    className="flex h-14 w-full items-center justify-center gap-2 rounded-full bg-ink text-[16px] font-semibold text-paper shadow-md transition hover:bg-ink-2 active:scale-[0.98] disabled:opacity-50"
                  >
                    <Icon name="qr" size={18} />
                    Show UPI QR code
                  </button>
                  {qrImage && (
                    <div className="flex flex-col items-center rounded-2xl border border-line bg-white p-4">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={qrImage} alt={`UPI QR code to pay ${amount} rupees`} width={208} height={208} className="h-52 w-52" />
                      <p className="mt-2 text-center text-[12.5px] text-mute">Open any UPI app, tap Scan, and pay exactly this amount.</p>
                    </div>
                  )}
                </div>
              )}

              {session?.isSimulation && (
                <p className="rounded-xl border border-dashed border-line px-3 py-2 text-[12px] text-mute">Test mode (development only): no real money is used.</p>
              )}
            </div>
          )}

          {terminal && state !== "success" && (
            <button
              type="button"
              onClick={onClose}
              className="flex h-12 w-full items-center justify-center rounded-full bg-ink text-[15px] font-semibold text-paper"
            >
              Back
            </button>
          )}
        </div>

        {/* Always in view, so nobody has to scroll to find the pay button. */}
        {canPay && (
          <div className="border-t border-line bg-white px-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-4">
            <button
              type="button"
              onClick={payWithCheckout}
              disabled={busy !== null}
              className={`flex h-[60px] w-full items-center justify-center gap-2.5 rounded-2xl text-[18px] font-semibold transition active:scale-[0.98] disabled:opacity-50 ${
                status?.upiDirect ? "border border-line bg-white text-ink" : "bg-signal-strong text-white hover:bg-signal-strong/90"
              }`}
            >
              <Icon name="lock" size={19} strokeWidth={2.1} />
              {state === "failed" ? `Try again, ${rupees(amount)}` : status?.upiDirect ? "Pay another way" : `Pay ${rupees(amount)}`}
            </button>
            <p className="mt-3 text-center text-[13px] leading-relaxed text-mute">
              UPI or other methods, in Cashfree&apos;s secure window. PrintBar never sees your card or UPI PIN.
            </p>
            <button
              type="button"
              onClick={checkStatus}
              disabled={busy !== null}
              className="mx-auto mt-1 flex h-11 items-center gap-2 px-3 text-[14px] font-semibold text-ink underline decoration-line decoration-2 underline-offset-4 disabled:opacity-50"
            >
              <Icon name="refresh" size={15} />
              Already paid? Check payment status
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Banner({
  tone,
  icon,
  title,
  children,
}: {
  tone: "ok" | "warn" | "bad" | "info";
  icon: "check" | "clock" | "alert" | "ban" | "refresh" | "wifi";
  title: string;
  children: React.ReactNode;
}) {
  const cls =
    tone === "ok"
      ? "border-ok/30 bg-ok-soft"
      : tone === "bad"
        ? "border-bad/25 bg-red-50"
        : tone === "warn"
          ? "border-amber-300 bg-amber-50"
          : "border-line bg-paper-2";
  return (
    <div className={`flex gap-3 rounded-2xl border p-4 text-sm ${cls}`} role={tone === "bad" || tone === "warn" ? "alert" : "status"}>
      <Icon name={icon} size={20} className="mt-0.5 shrink-0 text-ink/70" />
      <div>
        <p className="font-semibold text-ink">{title}</p>
        <p className="mt-0.5 leading-relaxed text-ink/75">{children}</p>
      </div>
    </div>
  );
}
