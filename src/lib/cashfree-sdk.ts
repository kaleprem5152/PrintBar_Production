/**
 * Browser loader and types for Cashfree's JS SDK v3 (the only supported way to use it is from their CDN).
 *
 * PrintBar draws its own payment screen with "Cashfree Elements": UPI app buttons on phones, a UPI QR on computers.
 * Elements need no S2S approval on the Cashfree account, only the domain whitelisting the checkout window needs too.
 *   Components:   https://www.cashfree.com/docs/payments/online/element/upi
 *   App names:    https://www.cashfree.com/docs/payments/online/element/appendix
 *   pay() options: https://www.cashfree.com/docs/payments/online/element/payment-options
 */
export type CashfreeMode = "sandbox" | "production";

export type CashfreeComponent = {
  mount: (selector: string) => void;
  unmount?: () => void;
  on: (event: string, fn: (data?: { error?: { message?: string } }) => void) => void;
};

/** Never proof of payment: only the server decides that. */
export type CashfreePayResult = {
  error?: { type?: string; code?: string; message?: string };
  redirect?: boolean;
  paymentDetails?: { paymentMessage?: string };
} | undefined;

export type CashfreeSdk = {
  checkout: (o: { paymentSessionId: string; redirectTarget: string }) => Promise<unknown>;
  create: (type: "upiApp" | "upiQr", o: { values: Record<string, unknown>; style?: Record<string, unknown> }) => CashfreeComponent;
  pay: (o: { paymentMethod: CashfreeComponent; paymentSessionId: string; returnUrl: string; redirect: "if_required" }) => Promise<CashfreePayResult>;
};

type CashfreeCtor = (o: { mode: CashfreeMode }) => CashfreeSdk;

let loading: Promise<CashfreeCtor | null> | null = null;

/** Safe to call early and often. A failed load is forgotten, so the next call tries again. */
export function loadCashfreeSdk(): Promise<CashfreeCtor | null> {
  const w = window as unknown as { Cashfree?: CashfreeCtor };
  if (w.Cashfree) return Promise.resolve(w.Cashfree);
  loading ??= new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "https://sdk.cashfree.com/js/v3/cashfree.js";
    script.async = true;
    const finish = () => {
      if (!w.Cashfree) {
        loading = null;
        script.remove();
      }
      resolve(w.Cashfree ?? null);
    };
    script.onload = finish;
    script.onerror = finish;
    document.head.appendChild(script);
  });
  return loading;
}

/** Errors the docs allow showing to the customer as they are; the rest are about our setup. */
const CUSTOMER_ERRORS = ["validation_error", "failed_payment_error", "incomplete_request_error"];

export function customerPayError(error: { type?: string; message?: string }): string | null {
  return error.type && CUSTOMER_ERRORS.includes(error.type) && error.message ? error.message : null;
}

/**
 * After a tap Cashfree covers the page with its own "check your UPI app" frame, and only removes it when IT sees a result.
 * Our server often knows first, so the sheet takes the frame away itself.
 */
export function closeCashfreeOverlay(): void {
  const frames = document.querySelectorAll('iframe[name^="framemodal-"]');
  if (frames.length === 0) return;
  frames.forEach((f) => f.remove());
  document.body.style.removeProperty("overflow");
  document.documentElement.style.removeProperty("overflow");
}
