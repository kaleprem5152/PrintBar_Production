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
 * Main way to pay: PrintBar's own UPI controls (UpiPay.tsx): app buttons on a phone, a QR code on a computer.
 * The gateway session is prepared as soon as the sheet opens, so a tap opens the UPI app at once (iPhones also
 * require the app to be opened directly from the tap).
 * Everything else (cards, netbanking) and the fallback: Cashfree's window, https://www.cashfree.com/docs/payments/online/web/redirect
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { closeCashfreeOverlay, customerPayError, loadCashfreeSdk, type CashfreeMode, type CashfreePayResult } from "@/lib/cashfree-sdk";
import { rupees } from "@/lib/config";
import { planPoll } from "@/lib/payment-poll";
import { PaymentSummary, type PaymentQuote } from "./PaymentSummary";
import { UpiApps, UpiQr, type Payable } from "./UpiPay";

type UiState = "pending" | "success" | "failed" | "cancelled" | "expired" | "refunded";

type PayStatus = {
  state: UiState;
  amount: number;
  quote: PaymentQuote;
  session: { status: string; expiresAt: string | null } | null;
  gatewayPaymentStatus: string;
  gatewayUnreachable: boolean;
  gatewayEnv: CashfreeMode | null;
};

/** `payment` comes with the new order, so the sheet opens complete instead of waiting for its first status request. */
export type PayableOrder = {
  orderId: string;
  token: string;
  amount: number;
  payment?: { quote: PaymentQuote; gatewayEnv: CashfreeMode | null };
};

type Session = {
  sessionId: string;
  env: CashfreeMode;
  checkoutUrl?: string;
  expiresAt?: string;
  isSimulation: boolean;
};

type Busy = null | "starting" | "checkout" | "app" | "checking";

/** While the sheet waits, the kiosk's paper / maintenance state and the session are checked again this often. */
const SESSION_REFRESH_MS = 60_000;
/** After a failed preparation (network, kiosk out of paper) it is tried again this often. */
const SESSION_RETRY_MS = 6_000;
/** The tapped UPI app did not open (not installed), or the customer came back without a result: let them choose again. */
const APP_OPEN_TIMEOUT_MS = 8_000;
const APP_RETURN_GRACE_MS = 6_000;

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export function PaymentSheet({
  order,
  onClose,
  onPaid,
}: {
  order: PayableOrder;
  onClose: () => void;
  onPaid: () => void;
}) {
  const [status, setStatus] = useState<PayStatus | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState("");
  const [attempted, setAttempted] = useState(false); // the customer started paying at least once
  const [session, setSession] = useState<Session | null>(null);
  const [blocked, setBlocked] = useState(false); // the server says this order cannot be paid right now
  const [upiDown, setUpiDown] = useState(false); // our own UPI controls cannot run in this browser
  const [appLabel, setAppLabel] = useState("");
  const [qr, setQr] = useState<Payable | null>(null);
  const [qrState, setQrState] = useState<"loading" | "shown" | "ended">("loading");
  const [now, setNow] = useState(() => Date.now());
  const [isMobile] = useState(() => typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));

  const dialogRef = useRef<HTMLDivElement>(null);
  const attemptAtRef = useRef<number | null>(null);
  const qrAtRef = useRef<number | null>(null);
  const kickRef = useRef<() => void>(() => {});
  const sessionRef = useRef<Session | null>(null); // null while this order must not be paid
  const preparedAtRef = useRef(0);
  const startingRef = useRef<Promise<Session | null> | null>(null);
  const appAttemptRef = useRef(0);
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
          closeCashfreeOverlay();
          onPaidRef.current();
        }
        return data;
      } catch {
        return null; // offline: keep polling, show nothing false
      }
    },
    [order.orderId, order.token],
  );

  // Live polling until the order reaches a final state. kick() asks again right now.
  useEffect(() => {
    let run = 0; // only the newest loop keeps going
    let timer: ReturnType<typeof setTimeout> | undefined;
    const plan = () => {
      const t = Date.now();
      return planPoll({
        sinceAttemptMs: attemptAtRef.current === null ? null : t - attemptAtRef.current,
        sinceQrMs: qrAtRef.current === null ? null : t - qrAtRef.current,
        pastExpiry: expiryRef.current > 0 && t > expiryRef.current,
      });
    };
    const tick = async (id: number) => {
      const data = await poll(plan().gateway);
      if (id !== run || (data && data.state !== "pending" && data.state !== "failed")) return;
      timer = setTimeout(() => void tick(id), plan().delayMs);
    };
    const kick = () => {
      if (settledRef.current) return;
      clearTimeout(timer);
      run += 1;
      void tick(run);
    };
    kickRef.current = kick;
    kick();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (attemptAtRef.current !== null) attemptAtRef.current = Date.now(); // back from a UPI app: ask often again
      kick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      run += 1;
      clearTimeout(timer);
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
      closeCashfreeOverlay();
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
    attemptAtRef.current = Date.now();
    setAttempted(true);
    kickRef.current();
  }

  /** One request at a time: a tap while the session is still being prepared waits for that one. */
  function startSession(): Promise<Session | null> {
    startingRef.current ??= requestSession().finally(() => {
      startingRef.current = null;
    });
    return startingRef.current;
  }

  /** Create or REUSE the gateway session on the server. Returns null when the flow ended (message set). */
  async function requestSession(): Promise<Session | null> {
    const wasBlocked = preparedAtRef.current > 0 && !sessionRef.current;
    const block = () => {
      sessionRef.current = null;
      preparedAtRef.current = Date.now();
      setBlocked(true);
    };
    const res = await fetch("/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: order.orderId, token: order.token }),
    }).catch(() => null);
    if (!res) {
      block();
      throw new Error("Could not reach PrintBar. Check your connection. We keep trying.");
    }
    const data = await res.json().catch(() => ({}));
    if (data.paid) {
      block();
      await poll(true);
      return null;
    }
    if (res.status === 202 || data.confirming) {
      block();
      markAttempted();
      setMessage(data.error ?? "");
      await poll(true);
      return null;
    }
    if (res.status === 410 || data.state === "expired") {
      block();
      await poll(true);
      setMessage(data.error ?? "This payment session has expired.");
      return null;
    }
    if (!res.ok) {
      block();
      throw new Error(data.error ?? "Could not start payment. Please try again.");
    }
    const s: Session = {
      sessionId: data.sessionId,
      env: data.env === "production" ? "production" : "sandbox",
      checkoutUrl: data.checkoutUrl,
      expiresAt: data.expiresAt || undefined,
      isSimulation: !!data.isSimulation,
    };
    sessionRef.current = s;
    preparedAtRef.current = Date.now();
    setSession(s);
    setBlocked(false);
    if (wasBlocked) setMessage("");
    return s;
  }

  // Prepare the session as soon as the sheet opens, and keep it (and the kiosk check behind it) fresh while it waits.
  const prepareRef = useRef<() => void>(() => {});
  useEffect(() => {
    prepareRef.current = () => {
      if (settledRef.current || terminal || busy !== null || document.visibilityState !== "visible") return;
      if (Date.now() - preparedAtRef.current < (sessionRef.current ? SESSION_REFRESH_MS : SESSION_RETRY_MS)) return;
      startSession().catch((err) => setMessage(err instanceof Error ? err.message : "Could not start payment. Please try again."));
    };
  });
  useEffect(() => {
    prepareRef.current();
    const id = setInterval(() => prepareRef.current(), 2_000);
    return () => clearInterval(id);
  }, []);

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
    setMessage("");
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

  /** Cashfree rejects with the same { error } it sometimes resolves with, so both come back as a result. */
  function pay({ sdk, component }: Payable, s: Session): Promise<CashfreePayResult> {
    const failed = (e: unknown): CashfreePayResult => ({ error: (e as { error?: { type?: string; message?: string } } | null)?.error ?? {} });
    try {
      return startPay(sdk, component, s).catch(failed);
    } catch (e) {
      return Promise.resolve(failed(e));
    }
  }

  function startPay(sdk: Payable["sdk"], component: Payable["component"], s: Session) {
    return sdk.pay({
      paymentMethod: component,
      paymentSessionId: s.sessionId,
      returnUrl: `${window.location.origin}/track/${order.orderId}?k=${encodeURIComponent(order.token)}&new=1`,
      redirect: "if_required",
    });
  }

  /** Runs inside the tap, with nothing awaited before pay(): phones only open another app straight from a tap. */
  async function payWithApp(payable: Payable, label: string) {
    const s = sessionRef.current;
    if (!s) return;
    const attempt = ++appAttemptRef.current;
    setMessage("");
    setAppLabel(label);
    setBusy("app");
    const started = pay(payable, s);
    markAttempted();
    const result = await started;
    if (attempt !== appAttemptRef.current) return; // the customer has moved on; polling decides
    if (result?.error) {
      const told = customerPayError(result.error);
      setAttempted(false); // hides "do not pay again"; the frequent checks go on in case it was paid after all
      setMessage(told ? `${told.replace(/[.\s]+$/, "")}. If money was deducted, do not pay again.` : `${label} could not be opened. Choose another way to pay.`);
    }
    setBusy("checking");
    await verifyOnce();
    if (attempt === appAttemptRef.current) setBusy(null);
  }

  // Cashfree may never report back (app not installed, customer returned by hand), so the buttons free themselves.
  useEffect(() => {
    if (busy !== "app") return;
    const release = (note: string) => {
      appAttemptRef.current += 1;
      closeCashfreeOverlay();
      setBusy(null);
      setMessage(note);
    };
    let timer = setTimeout(() => {
      if (document.visibilityState === "visible") release(`If ${appLabel} did not open, choose another way to pay.`);
    }, APP_OPEN_TIMEOUT_MS);
    const onVisible = () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") timer = setTimeout(() => release(""), APP_RETURN_GRACE_MS);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [busy, appLabel]);

  /** Puts the QR on screen; the promise ends when it is paid or runs out. */
  async function showQr(payable: Payable) {
    const s = sessionRef.current;
    if (!s) return;
    setQrState("shown");
    qrAtRef.current = Date.now();
    kickRef.current();
    const result = await pay(payable, s);
    if (result?.error && !customerPayError(result.error)) setUpiDown(true);
    qrAtRef.current = null;
    setQrState("ended");
    await verifyOnce();
  }
  const showQrRef = useRef(showQr);
  useEffect(() => {
    showQrRef.current = showQr;
  });
  const sessionReady = !!session && !session.isSimulation && !blocked;
  useEffect(() => {
    if (qr && sessionReady && qrState === "loading") void showQrRef.current(qr);
  }, [qr, sessionReady, qrState]);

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
  const mode = (status ?? order.payment)?.gatewayEnv ?? null;
  const ownUpi = canPay && mode !== null && !upiDown;
  const closeDisabled = busy === "checkout";

  const busyText: Record<Exclude<Busy, null>, string> = {
    starting: "Preparing your secure payment…",
    checkout: "Complete the payment in the Cashfree window.",
    app: `Finish the payment in ${appLabel}, then come back here.`,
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
          {ownUpi && !isMobile && (
            <section className="flex flex-col items-center rounded-2xl border border-line bg-white p-5" aria-label="Pay by QR code">
              <p className="text-[16px] font-semibold text-ink">Scan to pay {rupees(amount)}</p>
              <div className="relative mt-3">
                <UpiQr mode={mode} onReady={setQr} onUnavailable={() => setUpiDown(true)} />
                {qrState !== "shown" && (
                  <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-paper-2">
                    {qrState === "ended" ? (
                      <button
                        type="button"
                        onClick={() => qr && void showQr(qr)}
                        disabled={!sessionReady || busy !== null}
                        className="h-12 rounded-full bg-ink px-5 text-[15px] font-semibold text-paper disabled:opacity-50"
                      >
                        Show a new code
                      </button>
                    ) : (
                      <p className="text-[13px] text-mute">Preparing QR code…</p>
                    )}
                  </div>
                )}
              </div>
              <p className="mt-3 text-center text-[13px] text-mute">Use any UPI app on your phone. This page updates by itself.</p>
            </section>
          )}

          <PaymentSummary orderId={order.orderId} amount={amount} quote={(status ?? order.payment)?.quote ?? null} />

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
            {busy && !terminal && (
              <div className="flex items-center gap-3 rounded-xl border border-line bg-white px-3.5 py-3 text-[13.5px] text-ink">
                <span className="h-5 w-5 animate-spin-slow rounded-full border-2 border-ink/15 border-t-signal" aria-hidden="true" />
                {busyText[busy]}
              </div>
            )}
          </div>

          {canPay && (
            <div className="space-y-3 empty:hidden">
              {/* Holds its place until the time is known, so the sheet does not jump. */}
              {state === "pending" && (remaining !== null || mode !== null) && (
                <p className={`flex items-center gap-2 text-[13px] text-ink/80 ${remaining === null ? "invisible" : ""}`}>
                  <Icon name="clock" size={16} className="text-mute" />
                  <span>Session valid for</span>
                  <span role="timer" className="font-semibold tabular-nums">{fmt(remaining ?? 0)}</span>
                </p>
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
            {ownUpi && isMobile && (
              <div className="mb-3">
                <p className="mb-2.5 text-[16px] font-semibold text-ink">Pay {rupees(amount)} with</p>
                <UpiApps mode={mode} disabled={busy !== null || !sessionReady} onPay={payWithApp} onUnavailable={() => setUpiDown(true)} />
              </div>
            )}
            <button
              type="button"
              onClick={payWithCheckout}
              disabled={busy !== null}
              className={`flex w-full items-center justify-center gap-2.5 rounded-2xl font-semibold transition active:scale-[0.98] disabled:opacity-50 ${
                ownUpi
                  ? "h-[52px] border border-line bg-white text-[16px] text-ink"
                  : "h-[60px] bg-signal-strong text-[18px] text-white hover:bg-signal-strong/90"
              }`}
            >
              <Icon name="lock" size={19} strokeWidth={2.1} />
              {ownUpi ? "Card or another way" : state === "failed" ? `Try again, ${rupees(amount)}` : `Pay ${rupees(amount)}`}
            </button>
            <p className="mt-3 text-center text-[13px] leading-relaxed text-mute">
              Payments are handled by Cashfree. PrintBar never sees your card or UPI PIN.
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
