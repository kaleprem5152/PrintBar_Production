/**
 * Payments core: dependency-free helpers shared by the Cashfree client, the
 * webhook route, the verify/poll routes and the reconciliation worker.
 *
 * Kept free of framework, `server-only`, `@/` aliases and DB imports so that
 * tests can import this exact file (tests/payments_*.test.js) and exercise
 * the real code with injected fetch / clock / stores.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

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

/**
 * Order bearer token for GET /api/payments/status. Preferred: `Authorization: Bearer <token>` (or `x-order-token`),
 * which stays out of access logs, browser history and Referer. The legacy `?k=` query form still works for one release.
 */
export function extractOrderToken(
  headers: { get(name: string): string | null },
  queryToken: string | null,
): { token: string | null; via: "header" | "query" | "none" } {
  const auth = headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (m) return { token: m[1], via: "header" };
  const x = (headers.get("x-order-token") ?? "").trim();
  if (x) return { token: x, via: "header" };
  if (queryToken) return { token: queryToken, via: "query" };
  return { token: null, via: "none" };
}

/**
 * The webhook secret, or "" when it cannot be read (missing / broken config). An empty secret makes
 * processCashfreeWebhook answer the documented structured 503 instead of the route crashing with a bare 500.
 */
export function resolveWebhookSecret(read: () => string): string {
  try {
    return read() || "";
  } catch {
    return "";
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
  options: { method: "GET" | "POST" | "PATCH"; body?: unknown; idempotencyKey?: string },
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
  /** Stored cf_order_id (or "sim_..."); used to bind a webhook to the gateway order we created. */
  cashfreeOrderId?: string | null;
  /** Payment id that settled the order, if any (used to spot a second, different payment). */
  cashfreePaymentId?: string | null;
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
      if (!deps.isPayable(order.status)) {
        // Duplicate / late event for the same payment: idempotent no-op. A DIFFERENT
        // successful payment id on an order that is already settled (or no longer
        // payable) means the customer was charged twice or paid a dead order: record it
        // so an operator can refund it. Never settles, never issues a second PIN.
        if (cfPaymentId && order.cashfreePaymentId !== cfPaymentId) {
          await deps.recordRejected({
            orderId,
            reason: "duplicate_or_late_payment",
            details: { orderStatus: order.status, cfPaymentId, settledPaymentId: order.cashfreePaymentId ?? null, receivedAmount: pay.payment_amount ?? null },
          });
        }
        return ack();
      }
      if (!cfPaymentId) {
        await deps.recordRejected({ orderId, reason: "missing_payment_id", details: { eventType } });
        return ack();
      }
      // Order-id binding: when the payload names Cashfree's own order id it must be the
      // one we stored for THIS order (payment for gateway order A can never settle order B).
      const payloadCfOrderId = data.order?.cf_order_id != null ? String(data.order.cf_order_id) : "";
      if (payloadCfOrderId && order.cashfreeOrderId && !order.cashfreeOrderId.startsWith("sim_") && payloadCfOrderId !== order.cashfreeOrderId) {
        await deps.recordRejected({ orderId, reason: "gateway_order_mismatch", details: { cfPaymentId, payloadCfOrderId } });
        return ack();
      }
      // Currency must be PRESENT and INR (a missing currency used to default to INR).
      const currency = pay.payment_currency ?? data.order?.order_currency ?? "";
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

// ─── Simulation gate ──────────────────────────────────────────────────────────

/**
 * Fake payments are possible ONLY outside production AND with an explicit flag.
 * Nothing the browser sends (isSimulation, method, ...) can switch this on.
 */
export function isSimulationEnabled(env: Env = process.env): boolean {
  return env.NODE_ENV !== "production" && clean(env.ALLOW_PAYMENT_SIMULATION) === "true";
}

// ─── Gateway ids / idempotency ────────────────────────────────────────────────

/**
 * Deterministic UUID-shaped string from a key. Cashfree documents x-idempotency-key
 * as a UUID (https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create),
 * so a human key like "idemp_ref_PB-1_1" is converted rather than sent verbatim.
 * Same key -> same UUID, which is what makes a retry idempotent.
 */
export function uuidFromKey(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

// ─── Gateway order interpretation (create-order reuse) ────────────────────────

export type GatewayOrderSnapshot = {
  cfOrderId?: string;
  orderStatus?: string;
  /** Rupees, as Cashfree reports it. */
  orderAmount?: number;
  sessionId?: string;
  /** ISO string from Cashfree (order_expiry_time). */
  expiresAt?: string;
};

export type SessionDecision =
  | { action: "reuse"; sessionId: string; expiresAt: string }
  | { action: "check_paid" } // gateway says PAID: settle through confirmAndSettleOrder, never create another order
  /** `terminate`: the gateway order is still ACTIVE although PrintBar's payable window is over, so close it at the gateway. */
  | { action: "expired"; terminate?: boolean }
  | { action: "amount_mismatch" }
  | { action: "unusable" };

// ─── Payable window (privacy promise: unpaid documents are deleted within 30 minutes) ─────────

/** An unpaid order may be paid for at most this long after orders.created_at. */
export const PAYABLE_WINDOW_MS = 30 * 60_000;
/** Length of one checkout session (the gateway order expiry used when the window allows it). */
export const GATEWAY_SESSION_MS = 20 * 60_000;
/**
 * Below this much remaining window we refuse to open a gateway order (a customer cannot realistically pay).
 * This is PrintBar policy, NOT a documented Cashfree minimum (the Create Order doc states none; unchecked in sandbox).
 */
export const MIN_GATEWAY_EXPIRY_MS = 2 * 60_000;

const toMs = (d: Date | string | number | null | undefined): number => {
  if (d == null) return NaN;
  return d instanceof Date ? d.getTime() : typeof d === "number" ? d : Date.parse(d);
};

/**
 * order_expiry_time for a NEW gateway order: min(now + 20 min, created_at + 30 min).
 * Never in the past; `{ expired: true }` when less than MIN_GATEWAY_EXPIRY_MS of the window is left.
 * Unknown created_at falls back to a plain 20-minute session.
 */
export function gatewayExpiryFor(
  createdAt: Date | string | number | null | undefined,
  nowMs: number,
): { expired: false; expiresAt: Date } | { expired: true } {
  const created = toMs(createdAt);
  const sessionEnd = nowMs + GATEWAY_SESSION_MS;
  if (!Number.isFinite(created)) return { expired: false, expiresAt: new Date(sessionEnd) };
  const end = Math.min(sessionEnd, created + PAYABLE_WINDOW_MS);
  if (end - nowMs < MIN_GATEWAY_EXPIRY_MS) return { expired: true };
  return { expired: false, expiresAt: new Date(end) };
}

/** True once created_at + 30 min has passed (unknown created_at is never "past"). */
export function isPastPayableWindow(createdAt: Date | string | number | null | undefined, nowMs: number): boolean {
  const created = toMs(createdAt);
  return Number.isFinite(created) && nowMs >= created + PAYABLE_WINDOW_MS;
}

/**
 * What to do with a gateway order that already exists for this internal order
 * (refresh, retry, double click, 409 order_already_exists, create timeout).
 * Docs: Get Order returns order_status ACTIVE|PAID|EXPIRED|TERMINATION_REQUESTED|TERMINATED
 * and payment_session_id: https://www.cashfree.com/docs/api-reference/payments/latest/orders/get
 * One internal order maps to exactly one gateway order (order_id = internal id).
 */
export function decideSessionAction(
  g: GatewayOrderSnapshot,
  order: { amount: number; amountPaise?: number | null; createdAt?: Date | string | null },
  nowMs: number,
): SessionDecision {
  const st = (g.orderStatus ?? "").toUpperCase();
  if (st === "PAID") return { action: "check_paid" };
  if (st === "EXPIRED" || st === "TERMINATED" || st === "TERMINATION_REQUESTED") return { action: "expired" };
  if (st !== "ACTIVE") return { action: "unusable" };
  if (g.orderAmount !== undefined && !amountMatches(g.orderAmount, order)) return { action: "amount_mismatch" };
  const exp = g.expiresAt ? Date.parse(g.expiresAt) : NaN;
  if (Number.isFinite(exp) && exp <= nowMs) return { action: "expired" };
  // Gateway order still ACTIVE but PrintBar's 30-minute payable window is over (an order created long ago
  // whose gateway session was opened late): never hand out the session, and ask the caller to terminate it.
  if (isPastPayableWindow(order.createdAt, nowMs)) return { action: "expired", terminate: true };
  if (!g.sessionId) return { action: "unusable" };
  return { action: "reuse", sessionId: g.sessionId, expiresAt: g.expiresAt ?? "" };
}

// ─── Customer-facing payment state ────────────────────────────────────────────

export type PaymentUiState = "pending" | "success" | "failed" | "cancelled" | "expired" | "refunded";

const SUCCESS_FAMILY = new Set(["paid", "pin_accepted", "queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing", "completed", "failed", "requires_manual_review"]);

/**
 * Local order status (+ optional live gateway order status) -> the state the sheet shows.
 * `failed` as an ORDER status is a failed PRINT after payment, so money-wise it is "success".
 * A payment_failed order stays payable (a later success can still settle it), so the UI
 * offers retry/check rather than treating it as final.
 */
export function derivePaymentUiState(localStatus: string, gatewayOrderStatus?: string): PaymentUiState {
  if (SUCCESS_FAMILY.has(localStatus)) return "success";
  if (localStatus === "refund_pending" || localStatus === "refunded") return "refunded";
  if (localStatus === "cancelled") return "cancelled";
  const g = (gatewayOrderStatus ?? "").toUpperCase();
  if (g === "EXPIRED" || g === "TERMINATED" || g === "TERMINATION_REQUESTED") return "expired";
  if (localStatus === "payment_failed") return "failed";
  return "pending";
}

// ─── Refund status handling ───────────────────────────────────────────────────

export type NormalisedRefundStatus = "SUCCESS" | "FAILED" | "PROCESSING";

/**
 * Cashfree refund_status values: SUCCESS, PENDING, PENDING_APPROVAL, CANCELLED, ONHOLD, REJECTED
 * (https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create). Older code
 * also saw FAILED. Anything unknown is "still processing" (never success).
 */
export function normaliseRefundStatus(s: unknown): NormalisedRefundStatus {
  switch (String(s ?? "").toUpperCase()) {
    case "SUCCESS":
      return "SUCCESS";
    case "FAILED":
    case "CANCELLED":
    case "REJECTED":
      return "FAILED";
    default:
      return "PROCESSING";
  }
}

/**
 * Refund vocabulary (refund_transactions.status and orders.refund_status):
 *   REFUND_REQUESTED | REFUND_PROCESSING | REFUNDED | REFUND_FAILED | REFUND_REQUIRES_REVIEW
 *   (orders.refund_status additionally: NOT_REQUIRED | PARTIALLY_REFUNDED).
 * ACTIVE (in flight, blocks a second refund) MUST equal the WHERE list of the partial unique index
 * rt_one_active_per_order_uidx (drizzle/0003_constraints_guarded.sql, src/db/schema.ts).
 * "PENDING" / "SUCCESS" are legacy values written by pre-hotfix code: still read (treated as live / done) but
 * NOT covered by that index.
 */
export const ACTIVE_REFUND_STATUSES = ["REFUND_REQUESTED", "REFUND_PROCESSING", "REFUND_REQUIRES_REVIEW"] as const;
export const LEGACY_LIVE_REFUND_STATUSES = ["PENDING"] as const;
/** Admin console ledger (refunds.status, lower case): in flight. Mirrors index refunds_one_active. */
export const ADMIN_ACTIVE_REFUND_STATUSES = ["requested", "processing"] as const;

export function isActiveRefundStatus(s: string): boolean {
  return (ACTIVE_REFUND_STATUSES as readonly string[]).includes(s) || (LEGACY_LIVE_REFUND_STATUSES as readonly string[]).includes(s);
}

/**
 * One active refund per order across BOTH ledgers. A live refund_transactions row of a DIFFERENT amount, or any in-flight
 * admin `refunds` row, blocks a new payments-ledger refund (a same-amount live row is the idempotent retry case and is
 * handled by the caller). Returns what blocks, or null.
 */
export function crossLedgerRefundBlock(
  rtRows: Array<{ status: string; requestedAmount: number; cashfreeRefundId: string }>,
  adminActiveRows: Array<{ refundRef: string }>,
  amountRupees: number,
): { ledger: "refund_transactions"; status: string; refundId: string } | { ledger: "admin_refunds"; status: "REFUND_PROCESSING"; refundId: string } | null {
  const other = rtRows.find((r) => r.requestedAmount !== amountRupees && isActiveRefundStatus(r.status));
  if (other) return { ledger: "refund_transactions", status: other.status, refundId: other.cashfreeRefundId };
  if (adminActiveRows.length > 0) return { ledger: "admin_refunds", status: "REFUND_PROCESSING", refundId: adminActiveRows[0].refundRef };
  return null;
}

/** What Cashfree actually collected, in paise: the verified paid amount, else the quoted amount_paise, else rupees * 100. */
export function paidPaiseOf(order: { amount: number; amountPaise?: number | null; paidAmountPaise?: number | null }): number {
  if (order.paidAmountPaise && order.paidAmountPaise > 0) return order.paidAmountPaise;
  return expectedPaise(order);
}

/**
 * Whole rupees that can ever be refunded for an order. refund_transactions.requested_amount is an integer of rupees
 * and `orders.amount` is round(amount_paise / 100), which can exceed what was collected (10.50 -> 11), so the
 * ceiling is floor(paid paise / 100): a refund can never exceed the payment.
 */
export function refundCeilingRupees(order: { amount: number; amountPaise?: number | null; paidAmountPaise?: number | null }): number {
  return Math.floor(paidPaiseOf(order) / 100);
}

/** Everything refundable (in whole rupees) is back. */
export function isFullyRefunded(totalRefundedRupees: number, order: { amount: number; amountPaise?: number | null; paidAmountPaise?: number | null }): boolean {
  return totalRefundedRupees >= refundCeilingRupees(order);
}

/**
 * Proration for a partly printed order, from the PAID amount in paise (never from orders.rate_applied, an integer of
 * rupees that rounds a non-whole-rupee admin price). earned = round(paid * printed / expected), capped at paid;
 * the refundable rupee figure is floored so it never exceeds the unearned paise.
 */
export function prorateRefundPaise(paidPaise: number, sheetsExpected: number, sheetsPrinted: number): {
  earnedPaise: number;
  refundablePaise: number;
  refundableRupees: number;
  earnedRupees: number;
} {
  const paid = Math.max(0, Math.round(paidPaise));
  const expected = Math.max(1, Math.floor(sheetsExpected));
  const printed = Math.max(0, Math.min(expected, Math.floor(sheetsPrinted)));
  const earnedPaise = Math.min(paid, Math.round((paid * printed) / expected));
  const refundablePaise = paid - earnedPaise;
  return {
    earnedPaise,
    refundablePaise,
    refundableRupees: Math.floor(refundablePaise / 100),
    earnedRupees: Math.ceil(earnedPaise / 100),
  };
}

const REFUND_DONE = new Set(["REFUNDED", "SUCCESS"]);

/** Refund state only moves forward: a done refund is never downgraded; failed -> success is allowed (gateway is the authority). */
export function planRefundTransition(current: string, gateway: NormalisedRefundStatus): "apply_success" | "apply_failed" | "ignore" {
  if (REFUND_DONE.has(current)) return "ignore";
  if (gateway === "SUCCESS") return "apply_success";
  if (gateway === "FAILED") return current === "REFUND_FAILED" ? "ignore" : "apply_failed";
  return "ignore";
}

export type RefundRowLite = { cashfreeRefundId: string; idempotencyKey: string; status: string; completedAmount?: number | null };

/** Find our refund row for a gateway refund: stored cf_refund_id, or merchant refund_id (stored as id or inside the idempotency key). */
export function matchRefundRow<T extends RefundRowLite>(rows: T[], refund: { cf_refund_id?: unknown; refund_id?: unknown }): T | undefined {
  const cf = refund.cf_refund_id != null ? String(refund.cf_refund_id) : "";
  const mid = refund.refund_id != null ? String(refund.refund_id) : "";
  return rows.find(
    (r) => (cf && r.cashfreeRefundId === cf) || (mid && (r.cashfreeRefundId === mid || r.idempotencyKey === `idemp_${mid}`)),
  );
}

/**
 * A refund of a DIFFERENT payment than the one that settled the order (customer charged twice, second charge returned).
 * It must not mark the order as refunded. Unknown ids on either side are treated as "same payment".
 */
export function isForeignPaymentRefund(orderPaymentId: string | null | undefined, refundPaymentId: unknown): boolean {
  const mine = orderPaymentId ?? "";
  const theirs = refundPaymentId == null ? "" : String(refundPaymentId);
  return !!mine && !!theirs && mine !== theirs;
}

/** Total refunded (rupees) = sum of completed rows, so duplicates and partial refunds never over/under count. */
export function sumCompletedRefunds(rows: Array<{ status: string; completedAmount?: number | null }>): number {
  return Math.round(rows.filter((r) => REFUND_DONE.has(r.status)).reduce((a, r) => a + (r.completedAmount ?? 0), 0));
}

/** The merchant refund_id used with Cashfree for a stored row (cashfree_refund_id may hold Cashfree's own numeric id). */
export function merchantRefundIdOf(row: { cashfreeRefundId: string; idempotencyKey: string; cfResponse?: unknown }): string {
  const fromResponse = (row.cfResponse as { refundId?: unknown } | null | undefined)?.refundId;
  if (typeof fromResponse === "string" && fromResponse) return fromResponse;
  if (row.idempotencyKey.startsWith("idemp_")) return row.idempotencyKey.slice("idemp_".length);
  return row.cashfreeRefundId;
}

// ─── Order Pay (UPI) response handling ────────────────────────────────────────

const INTENT_SCHEMES = ["upi:", "tez:", "gpay:", "phonepe:", "paytmmp:", "paytm:", "bhim:", "credpay:"];

/**
 * Cashfree Order Pay UPI intent ("link" channel) returns links under data.payload
 * (keys such as default, gpay, phonepe, paytm, bhim, web). Only known UPI app schemes
 * (or https for `web`) are ever allowed through to an href, so a malformed or hostile
 * value can never become a javascript:/data: link.
 * Doc: https://www.cashfree.com/docs/api-reference/payments/latest/payments/order-pay
 */
export function sanitiseUpiIntentLinks(payload: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!payload || typeof payload !== "object") return out;
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (typeof v !== "string" || v.length > 2048 || !/^[a-z]+$/i.test(k)) continue;
    const lower = v.trim().toLowerCase();
    const ok = INTENT_SCHEMES.some((s) => lower.startsWith(s)) || (k === "web" && lower.startsWith("https://"));
    if (ok) out[k] = v.trim();
  }
  return out;
}

/** QR image from the Order Pay `qrcode` channel; accepts a data:image URL or bare base64, rejects everything else. */
export function sanitiseQrImage(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200_000) return null;
  const v = value.trim();
  if (/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v)) return v;
  if (/^[A-Za-z0-9+/=]{100,}$/.test(v)) return `data:image/png;base64,${v}`;
  return null;
}
