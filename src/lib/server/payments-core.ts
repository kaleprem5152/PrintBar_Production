/**
 * Payments core: dependency-free helpers shared by the Cashfree client, the
 * webhook route, the verify/poll routes and the reconciliation worker.
 *
 * Kept free of framework, `server-only`, `@/` aliases and DB imports so that
 * tests can import this exact file (tests/payments_*.test.js) and exercise
 * the real code with injected fetch / clock / stores.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

// ─── Configuration (single place that reads Cashfree env vars) ────────────────

export type Env = Record<string, string | undefined>;

export type CashfreeConfig = {
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  env: "sandbox" | "production";
  baseUrl: string;
  apiVersion: string;
  appBaseUrl: string;
  /** True when credentials came from the deprecated CASHFREE_APP_ID / CASHFREE_SECRET_KEY names. */
  usingLegacyNames: boolean;
};

const clean = (v: string | undefined) => (v ?? "").trim();

/**
 * Canonical names: CASHFREE_CLIENT_ID + CASHFREE_CLIENT_SECRET (README / .env.example).
 * Fallbacks: CASHFREE_APP_ID + CASHFREE_SECRET_KEY (the admin UI and src/lib/cashfree.ts
 * used these). The canonical name always wins when both are set.
 */
export function resolveCashfreeConfig(env: Env = process.env): CashfreeConfig {
  const canonicalId = clean(env.CASHFREE_CLIENT_ID);
  const canonicalSecret = clean(env.CASHFREE_CLIENT_SECRET);
  const clientId = canonicalId || clean(env.CASHFREE_APP_ID);
  const clientSecret = canonicalSecret || clean(env.CASHFREE_SECRET_KEY);
  const usingLegacyNames = (!canonicalId && !!clean(env.CASHFREE_APP_ID)) || (!canonicalSecret && !!clean(env.CASHFREE_SECRET_KEY));

  const rawEnv = clean(env.CASHFREE_ENV).toLowerCase();
  let mode: "sandbox" | "production" = "sandbox";
  if (clientSecret.includes("_prod_")) mode = "production";
  else if (clientSecret.includes("_test_")) mode = "sandbox";
  else if (rawEnv === "production" || rawEnv === "prod") mode = "production";

  return {
    clientId,
    clientSecret,
    webhookSecret: clean(env.CASHFREE_WEBHOOK_SECRET) || clientSecret,
    env: mode,
    baseUrl: mode === "production" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg",
    apiVersion: clean(env.CASHFREE_API_VERSION) || "2023-08-01",
    appBaseUrl: (clean(env.APP_BASE_URL) || "http://localhost:3000").replace(/\/$/, ""),
    usingLegacyNames,
  };
}

// ─── Amounts ──────────────────────────────────────────────────────────────────

/** Rupees (possibly fractional, from Cashfree JSON) -> integer paise. NaN/negative -> -1 (never matches). */
export function toPaise(rupees: unknown): number {
  const n = typeof rupees === "string" ? Number(rupees) : (rupees as number);
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return -1;
  return Math.round(n * 100);
}

/** The amount we expect Cashfree to have collected, in paise. */
export function expectedPaise(order: { amount: number; amountPaise?: number | null }): number {
  return order.amountPaise && order.amountPaise > 0 ? order.amountPaise : Math.round(order.amount * 100);
}

/** Exact paise comparison (the old check rounded to whole rupees and accepted 10.40 for 10). */
export function amountMatches(cashfreeRupees: unknown, order: { amount: number; amountPaise?: number | null }): boolean {
  const got = toPaise(cashfreeRupees);
  return got >= 0 && got === expectedPaise(order);
}

// ─── Refund ids ───────────────────────────────────────────────────────────────

/**
 * Deterministic refund id for (order, attempt). Cashfree de-duplicates on refund_id
 * per order, so retrying the same logical refund with the same `attempt` can never
 * pay out twice. Cashfree allows [A-Za-z0-9_-], max 40 chars.
 * `attempt` is 1-based and must come from durable state (e.g. count of existing
 * refund rows for the order + 1), never from a random value.
 */
export function deriveRefundId(orderId: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error("refund attempt must be a positive integer");
  const safe = orderId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `ref_${safe}_${attempt}`.slice(0, 40);
}

// ─── Webhook signature + freshness ────────────────────────────────────────────

/**
 * Cashfree signs: base64(HMAC-SHA256(secret, timestamp + rawBody)).
 * Docs: https://www.cashfree.com/docs/payments/online/webhooks/signature-verification
 * (the page's pseudocode shows a "." separator but its worked examples concatenate
 * with no separator; this code keeps the existing no-separator form, which is what
 * was live. Confirm with the Dev Studio verification tool before go-live).
 */
export function verifyWebhookSignature(rawBody: string, timestamp: string, signature: string, secret: string): boolean {
  if (!secret || !timestamp || !signature) return false;
  try {
    const expected = createHmac("sha256", secret).update(timestamp + rawBody).digest("base64");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(signature, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Default replay window. Cashfree's docs state no tolerance, so this is our own conservative choice. */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 15 * 60;

/** x-webhook-timestamp is epoch milliseconds in Cashfree's sample (13 digits); seconds are also accepted. */
export function parseWebhookTimestampMs(ts: string): number | null {
  if (!/^\d{9,14}$/.test(ts)) return null;
  const n = Number(ts);
  return n < 1e11 ? n * 1000 : n;
}

export function isWebhookTimestampFresh(ts: string, nowMs: number, toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS): boolean {
  const t = parseWebhookTimestampMs(ts);
  if (t === null) return false;
  return Math.abs(nowMs - t) <= toleranceSeconds * 1000;
}

export function webhookToleranceFromEnv(env: Env = process.env): number {
  const n = Number(clean(env.CASHFREE_WEBHOOK_TOLERANCE_SECONDS));
  return Number.isFinite(n) && n >= 30 ? n : DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
}

// ─── Postgres error helpers ───────────────────────────────────────────────────

type PgErr = { code?: string; constraint?: string; constraint_name?: string; message?: string; cause?: PgErr };

export function isPgUniqueViolation(err: unknown): boolean {
  const e = err as PgErr;
  return e?.code === "23505" || e?.cause?.code === "23505";
}

/** Unique violation on the active-PIN index (see drizzle/manual/payments-001-active-pin-unique.sql). */
export const ACTIVE_PIN_INDEX = "orders_active_pin_uidx";
export function isActivePinUniqueViolation(err: unknown): boolean {
  if (!isPgUniqueViolation(err)) return false;
  const e = err as PgErr;
  const text = [e.constraint, e.constraint_name, e.cause?.constraint, e.cause?.constraint_name, e.message, e.cause?.message].filter(Boolean).join(" ");
  return text.includes(ACTIVE_PIN_INDEX);
}

// ─── HTTP client: timeout + bounded retry for idempotent GETs ─────────────────

export class CashfreeNetworkError extends Error {
  timedOut: boolean;
  attempts: number;
  constructor(message: string, timedOut: boolean, attempts: number) {
    super(message);
    this.name = "CashfreeNetworkError";
    this.timedOut = timedOut;
    this.attempts = attempts;
  }
}

export type HttpDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  timeoutMs?: number;
  /** Retries after the first attempt. Applies to GET only; POST is never retried. */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
};

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** Exponential backoff with jitter: delay in [exp/2, exp], exp = min(max, base * 2^attempt). */
export function backoffDelayMs(attempt: number, base: number, max: number, random: () => number): number {
  const exp = Math.min(max, base * 2 ** attempt);
  return Math.round(exp / 2 + (random() * exp) / 2);
}

export async function cashfreeHttp<T>(
  cfg: Pick<CashfreeConfig, "clientId" | "clientSecret" | "baseUrl" | "apiVersion">,
  path: string,
  options: { method: "GET" | "POST"; body?: unknown; idempotencyKey?: string },
  deps: HttpDeps = {},
): Promise<{ ok: boolean; data: T; status: number; error?: string }> {
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error("Cashfree credentials not configured. Set CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET.");
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const maxRetries = options.method === "GET" ? Math.max(0, deps.maxRetries ?? 2) : 0;
  const baseDelay = deps.baseDelayMs ?? 300;
  const maxDelay = deps.maxDelayMs ?? 3_000;

  const headers: Record<string, string> = {
    "x-client-id": cfg.clientId,
    "x-client-secret": cfg.clientSecret,
    "x-api-version": cfg.apiVersion,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options.idempotencyKey) headers["x-idempotency-key"] = options.idempotencyKey;

  let lastErr: CashfreeNetworkError | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${cfg.baseUrl}${path}`, {
        method: options.method,
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: ac.signal,
      });
      const data = (await res.json().catch(() => ({}))) as T;
      if (!res.ok && attempt < maxRetries && RETRYABLE_STATUS.has(res.status)) {
        lastErr = new CashfreeNetworkError(`Cashfree HTTP ${res.status}`, false, attempt + 1);
      } else if (!res.ok) {
        const e = data as { message?: string };
        return { ok: false, data, status: res.status, error: e?.message ?? `Cashfree API error ${res.status}` };
      } else {
        return { ok: true, data, status: res.status };
      }
    } catch (err) {
      const timedOut = ac.signal.aborted;
      lastErr = new CashfreeNetworkError(
        timedOut ? `Cashfree request timed out after ${timeoutMs}ms` : `Cashfree request failed: ${(err as Error).message}`,
        timedOut,
        attempt + 1,
      );
      if (attempt >= maxRetries) throw lastErr;
    } finally {
      clearTimeout(timer);
    }
    await sleep(backoffDelayMs(attempt, baseDelay, maxDelay, random));
  }
  throw lastErr ?? new CashfreeNetworkError("Cashfree request failed", false, maxRetries + 1);
}

// ─── Cashfree payment-list interpretation ─────────────────────────────────────

export type CfPaymentRow = {
  cf_payment_id?: string | number;
  payment_status?: string;
  payment_amount?: number;
  payment_currency?: string;
  payment_method?: Record<string, unknown>;
  payment_time?: string;
};

/** GET /orders/{id}/payments returns a bare array in API 2023-08-01; tolerate `{payments: []}` too. */
export function normalisePaymentList(data: unknown): CfPaymentRow[] {
  if (Array.isArray(data)) return data as CfPaymentRow[];
  const p = (data as { payments?: unknown } | null)?.payments;
  return Array.isArray(p) ? (p as CfPaymentRow[]) : [];
}

// ─── Webhook handler (framework-free; route wires real stores) ────────────────

export type WebhookOrder = {
  id: number;
  orderId: string;
  status: string;
  amount: number;
  amountPaise?: number | null;
};

export type WebhookDeps = {
  secret: string;
  now: () => number;
  toleranceSeconds: number;
  isPayable: (status: string) => boolean;
  loadOrder: (orderId: string) => Promise<WebhookOrder | null>;
  /** Must be atomic + idempotent: only a payable order transitions; duplicates return {transitioned:false}. */
  settlePaid: (a: { order: WebhookOrder; cfPaymentId: string; paymentMethod: string; paymentAmount: number; eventType: string; paymentTime: string }) => Promise<{ transitioned: boolean }>;
  settleFailed: (a: { order: WebhookOrder; cfPaymentId: string; paymentStatus: string }) => Promise<void>;
  recordRejected: (a: { orderId: string; reason: string; details: Record<string, unknown> }) => Promise<void>;
  applyRefundEvent: (a: { eventType: string; data: Record<string, any>; orderId: string }) => Promise<void>;
  log?: (msg: string) => void;
};

export type WebhookResult = { status: number; body: string };

const ack = (body = "ok"): WebhookResult => ({ status: 200, body });

export function extractMethodName(method: Record<string, unknown> | undefined): string {
  const m = method ?? {};
  if (m.upi) return "upi";
  if (m.card) return "card";
  if (m.netbanking) return "netbanking";
  if (m.wallet) return "wallet";
  if (m.emi) return "emi";
  return "unknown";
}

/**
 * Status contract (so Cashfree retries only what is worth retrying):
 *  - 401 bad/missing signature or stale/unparseable timestamp (never reveals which)
 *  - 503 webhook secret not configured on our side
 *  - 400 signed body is not JSON
 *  - 200 unknown event, unknown order, already-processed order, amount/currency
 *        mismatch (recorded, never marked paid), missing ids (a retry cannot fix them)
 *  - 500 any thrown error from the stores (DB down, deadlock...) -> Cashfree retries
 */
export async function processCashfreeWebhook(
  input: { rawBody: string; timestamp: string; signature: string },
  deps: WebhookDeps,
): Promise<WebhookResult> {
  const log = deps.log ?? (() => {});
  if (!deps.secret) return { status: 503, body: "webhook secret not configured" };

  if (!verifyWebhookSignature(input.rawBody, input.timestamp, input.signature, deps.secret)) {
    return { status: 401, body: "invalid signature" };
  }
  if (!isWebhookTimestampFresh(input.timestamp, deps.now(), deps.toleranceSeconds)) {
    return { status: 401, body: "stale or invalid timestamp" };
  }

  let payload: any;
  try {
    payload = JSON.parse(input.rawBody);
  } catch {
    return { status: 400, body: "invalid json" };
  }
  if (!payload || typeof payload !== "object") return { status: 400, body: "invalid json" };

  const eventType: string = typeof payload.type === "string" ? payload.type : "";
  const data = payload.data ?? {};
  const orderId: string = data.order?.order_id ?? "";

  try {
    if (eventType.startsWith("REFUND_")) {
      const refOrderId = data.refund?.order_id || orderId;
      if (refOrderId) await deps.applyRefundEvent({ eventType, data, orderId: refOrderId });
      return ack();
    }
    if (!eventType.startsWith("PAYMENT_")) return ack();
    if (!orderId) {
      log("missing order_id");
      return ack();
    }

    const order = await deps.loadOrder(orderId);
    if (!order) {
      log(`order ${orderId} not found`);
      return ack();
    }

    const pay = data.payment ?? {};
    const status: string = String(pay.payment_status ?? "").toUpperCase();
    const cfPaymentId = pay.cf_payment_id != null ? String(pay.cf_payment_id) : "";

    if (status === "SUCCESS") {
      if (!deps.isPayable(order.status)) return ack(); // duplicate / late event: idempotent no-op
      if (!cfPaymentId) {
        await deps.recordRejected({ orderId, reason: "missing_payment_id", details: { eventType } });
        return ack();
      }
      const currency = pay.payment_currency ?? data.order?.order_currency ?? "INR";
      const orderAmountOk = data.order?.order_amount === undefined || amountMatches(data.order.order_amount, order);
      if (!amountMatches(pay.payment_amount, order) || !orderAmountOk || currency !== "INR") {
        await deps.recordRejected({
          orderId,
          reason: "amount_mismatch",
          details: { expectedPaise: expectedPaise(order), receivedAmount: pay.payment_amount ?? null, orderAmount: data.order?.order_amount ?? null, currency, cfPaymentId },
        });
        return ack();
      }
      const r = await deps.settlePaid({
        order,
        cfPaymentId,
        paymentMethod: extractMethodName(pay.payment_method),
        paymentAmount: Number(pay.payment_amount),
        eventType,
        paymentTime: String(pay.payment_time ?? ""),
      });
      log(`payment success ${orderId} transitioned=${r.transitioned}`);
      return ack();
    }

    if (status === "FAILED" || status === "USER_DROPPED" || status === "CANCELLED") {
      if (!deps.isPayable(order.status)) return ack();
      await deps.settleFailed({ order, cfPaymentId, paymentStatus: status });
      return ack();
    }
    return ack(); // PENDING / NOT_ATTEMPTED / FLAGGED / VOID: nothing to do
  } catch (err) {
    log(`processing error for ${orderId}: ${(err as Error).message}`);
    return { status: 500, body: "processing error" };
  }
}

// ─── Reconciliation of one order (framework-free; wired in reconciliation.ts) ─

export type ReconcileOutcome =
  | { status: "reconciled"; message: string; paymentId: string }
  | { status: "already_paid"; message: string; paymentId?: string }
  | { status: "not_paid"; message: string }
  | { status: "marked_failed"; message: string }
  | { status: "amount_mismatch"; message: string };

export type ReconcileDeps = {
  /** Authoritative Cashfree state for the merchant order id. `orderStatus` is Cashfree's order_status, only needed when not paid. */
  fetchState: (orderId: string) => Promise<{
    paid: boolean;
    paymentId: string;
    amount: number;
    currency: string;
    paymentMethod: string;
    orderStatus?: string;
  }>;
  settlePaid: (a: { orderId: string; paymentId: string; paymentMethod: string; amountPaise: number }) => Promise<{ transitioned: boolean }>;
  markFailed: (a: { orderId: string; paymentStatus: string }) => Promise<boolean>;
  recordMismatch: (a: { orderId: string; details: Record<string, unknown> }) => Promise<void>;
};

const CF_DEAD_ORDER_STATES = new Set(["EXPIRED", "TERMINATED", "TERMINATION_REQUESTED"]);

/**
 * Settles one stuck order from Cashfree's authoritative state.
 * Throws on Cashfree/DB errors (caller records it and moves on; nothing is changed).
 */
export async function reconcileOrderState(
  order: { orderId: string; amount: number; amountPaise?: number | null },
  deps: ReconcileDeps,
): Promise<ReconcileOutcome> {
  const st = await deps.fetchState(order.orderId);

  if (st.paid && st.paymentId) {
    if (!amountMatches(st.amount, order) || st.currency !== "INR") {
      await deps.recordMismatch({
        orderId: order.orderId,
        details: { expectedPaise: expectedPaise(order), receivedAmount: st.amount, currency: st.currency, paymentId: st.paymentId },
      });
      return { status: "amount_mismatch", message: `Amount mismatch: expected ${expectedPaise(order)} paise, Cashfree reported ${st.amount} ${st.currency}. Not marked paid.` };
    }
    const r = await deps.settlePaid({
      orderId: order.orderId,
      paymentId: st.paymentId,
      paymentMethod: st.paymentMethod,
      amountPaise: toPaise(st.amount),
    });
    return r.transitioned
      ? { status: "reconciled", message: "Payment confirmed by Cashfree; order marked paid.", paymentId: st.paymentId }
      : { status: "already_paid", message: "Order was already settled by another path.", paymentId: st.paymentId };
  }

  if (st.orderStatus && CF_DEAD_ORDER_STATES.has(st.orderStatus.toUpperCase())) {
    const moved = await deps.markFailed({ orderId: order.orderId, paymentStatus: st.orderStatus.toUpperCase() });
    return moved
      ? { status: "marked_failed", message: `Cashfree order is ${st.orderStatus}; marked payment_failed.` }
      : { status: "not_paid", message: `Cashfree order is ${st.orderStatus}; local order was not in a pending state.` };
  }
  return { status: "not_paid", message: "Cashfree reports the order is still awaiting payment." };
}
