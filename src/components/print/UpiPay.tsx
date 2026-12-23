"use client";

/**
 * PrintBar's own UPI payment controls, drawn with Cashfree Elements (see src/lib/cashfree-sdk.ts).
 *  - UpiApps: one tap opens the customer's UPI app with the amount filled in (phones only).
 *  - UpiQr: a QR code to scan with any UPI app (computers).
 * Neither decides that a payment succeeded; the sheet asks the server for that.
 */
import { useEffect, useRef, useState } from "react";
import { loadCashfreeSdk, type CashfreeComponent, type CashfreeMode, type CashfreeSdk } from "@/lib/cashfree-sdk";

/** A mounted Cashfree component together with the SDK instance that made it: what cashfree.pay() needs. */
export type Payable = { sdk: CashfreeSdk; component: CashfreeComponent };

type App = { key: string; label: string };
const NAMED_APPS: App[] = [
  { key: "gpay", label: "Google Pay" },
  { key: "phonepe", label: "PhonePe" },
  { key: "paytm", label: "Paytm" },
];
// On Android "default" opens the phone's own list of installed UPI apps. On iPhone it opens WhatsApp, so it is left out.
const ANDROID_APPS: App[] = [...NAMED_APPS, { key: "default", label: "Other apps" }];

/** Nothing ready by then (blocked script, unsupported in-app browser): the sheet offers Cashfree's window instead. */
const LOAD_TIMEOUT_MS = 14_000;

const unmount = (c: CashfreeComponent) => {
  try {
    c.unmount?.();
  } catch {
    /* its container is already gone */
  }
};

export function UpiApps({
  mode,
  disabled,
  onPay,
  onUnavailable,
}: {
  mode: CashfreeMode;
  disabled: boolean;
  onPay: (payable: Payable, appLabel: string) => void;
  onUnavailable: () => void;
}) {
  const [apps] = useState(() => (/Android/i.test(navigator.userAgent) ? ANDROID_APPS : NAMED_APPS));
  const [state, setState] = useState<Record<string, "ready" | "error">>({});
  const payables = useRef<Record<string, Payable>>({});
  const unavailableRef = useRef(onUnavailable);
  useEffect(() => {
    unavailableRef.current = onUnavailable;
  });

  useEffect(() => {
    let alive = true;
    const made: CashfreeComponent[] = [];
    const settled: Record<string, "ready" | "error"> = {};
    const mark = (key: string, value: "ready" | "error") => {
      if (!alive) return;
      settled[key] = value;
      setState({ ...settled });
      if (apps.every((a) => settled[a.key] === "error")) unavailableRef.current();
    };
    const timer = setTimeout(() => {
      if (alive && !Object.values(settled).includes("ready")) unavailableRef.current();
    }, LOAD_TIMEOUT_MS);

    void loadCashfreeSdk().then((Cashfree) => {
      if (!alive) return;
      if (!Cashfree) return unavailableRef.current();
      const sdk = Cashfree({ mode });
      for (const a of apps) {
        try {
          const component = sdk.create("upiApp", { values: { upiApp: a.key, buttonIcon: true }, style: { base: { fontSize: "28px" } } });
          made.push(component);
          component.on("loaderror", () => mark(a.key, "error"));
          component.mount(`#upi-app-${a.key}`);
          component.on("ready", () => mark(a.key, "ready"));
          payables.current[a.key] = { sdk, component };
        } catch {
          mark(a.key, "error");
        }
      }
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      made.forEach(unmount);
    };
  }, [apps, mode]);

  return (
    <ul className="flex gap-2" aria-label="Pay with your UPI app">
      {apps.map((a) => (
        <li key={a.key} className={`min-w-0 flex-1 ${state[a.key] === "error" ? "hidden" : ""}`}>
          <button
            type="button"
            disabled={disabled || state[a.key] !== "ready"}
            onClick={() => onPay(payables.current[a.key], a.label)}
            className="flex h-[88px] w-full flex-col items-center justify-center gap-2 rounded-2xl border border-line bg-white text-ink transition active:scale-[0.97] disabled:opacity-60"
          >
            {/* Cashfree draws the app's logo here. Taps go to our button, so one tap is always one attempt. */}
            <span id={`upi-app-${a.key}`} aria-hidden="true" className={`pointer-events-none block h-7 w-7 overflow-hidden rounded-lg ${state[a.key] ? "" : "animate-pulse bg-ink/10"}`} />
            <span className="text-[13px] font-semibold leading-none">{a.label}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function UpiQr({ mode, onReady, onUnavailable }: { mode: CashfreeMode; onReady: (payable: Payable) => void; onUnavailable: () => void }) {
  const cb = useRef({ onReady, onUnavailable });
  useEffect(() => {
    cb.current = { onReady, onUnavailable };
  });

  useEffect(() => {
    let alive = true;
    let ready = false;
    let component: CashfreeComponent | null = null;
    const fail = () => {
      if (alive && !ready) cb.current.onUnavailable();
    };
    const timer = setTimeout(fail, LOAD_TIMEOUT_MS);
    void loadCashfreeSdk().then((Cashfree) => {
      if (!alive) return;
      if (!Cashfree) return fail();
      try {
        const sdk = Cashfree({ mode });
        const c = sdk.create("upiQr", { values: { size: "208px" } });
        component = c;
        c.on("loaderror", fail);
        c.mount("#upi-qr");
        c.on("ready", () => {
          if (!alive || ready) return;
          ready = true;
          cb.current.onReady({ sdk, component: c });
        });
      } catch {
        fail();
      }
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      if (component) unmount(component);
    };
  }, [mode]);

  return <div id="upi-qr" role="img" aria-label="UPI QR code" className="flex h-52 w-52 items-center justify-center overflow-hidden" />;
}
