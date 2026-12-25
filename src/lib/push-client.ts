// Browser side of Web Push. Every wait has a limit: `serviceWorker.ready` never settles when nothing is registered,
// and a phone that cannot reach its push service can leave subscribe() pending.

export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(message)), ms); })]).finally(() => clearTimeout(t));
}

/** Registers the admin service worker (a no-op when it already is) and waits until it can receive pushes. */
export function pushRegistration(): Promise<ServiceWorkerRegistration> {
  return withTimeout(
    navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready),
    15_000,
    "The browser did not start the notification service. Reload the page and try again.",
  );
}

export function b64ToU8(b64: string) {
  const s = b64.trim();
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => {
  const x = a ? new Uint8Array(a) : null;
  return !!x && x.length === b.length && x.every((v, i) => v === b[i]);
};

/** This device's subscription for the server's current key; one made for an older key is replaced. */
export async function subscribeDevice(vapidPublicKey: string): Promise<PushSubscription> {
  const key = b64ToU8(vapidPublicKey);
  const reg = await pushRegistration();
  const old = await reg.pushManager.getSubscription();
  if (old && sameKey(old.options.applicationServerKey, key)) return old;
  if (old) await old.unsubscribe();
  return withTimeout(
    reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key as BufferSource }),
    30_000,
    "The phone's push service did not answer. Check the internet connection and try again.",
  );
}
